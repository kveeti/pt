use std::path::Path as FilePath;
use std::sync::{Arc, LazyLock};
use std::time::Instant;

use axum::extract::{MatchedPath, Path, Request, State};
use axum::http::header::{
    CACHE_CONTROL, CONTENT_TYPE, REFERRER_POLICY, X_CONTENT_TYPE_OPTIONS,
};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::{Json, Router};
use chrono::Utc;
use opentelemetry::KeyValue;
use tokio::sync::watch;
use tower_http::compression::CompressionLayer;
use tower_http::services::{ServeDir, ServeFile};

use crate::gtfs::Network;
use crate::metrics::METRICS;
use crate::prepared::Prepared;
use crate::tiles;

const MAX_TILE_CACHE_SECONDS: i64 = 5 * 60;
const TILE_STALE_WHILE_REVALIDATE: i64 = 60;

static EMPTY_STOP_TILE: LazyLock<Prepared> = LazyLock::new(|| {
    Prepared::new(&serde_json::json!({ "stops": [], "places": [] }))
});
static EMPTY_DOT_TILE: LazyLock<Prepared> = LazyLock::new(|| Prepared::binary(Vec::new()));
#[derive(Clone)]
pub struct App {
    pub network: watch::Receiver<Arc<Network>>,
    pub webtransport: watch::Receiver<String>,
}

impl App {
    fn network(&self) -> Arc<Network> {
        self.network.borrow().clone()
    }
}

pub fn router(app: App, frontend: Option<String>) -> Router {
    let api = Router::new()
        .route("/healthz", get(healthz))
        .route("/api/meta", get(meta))
        .route("/api/webtransport", get(webtransport))
        .route("/api/tiles/stops/{x}/{y}", get(stop_tile))
        .route("/api/tiles/{z}/{x}/{y}", get(dot_tile))
        .route("/api/{*rest}", any(|| async { StatusCode::NOT_FOUND }))
        .route_layer(middleware::from_fn(record_request))
        .with_state(app);

    let router = match frontend {
        Some(frontend) => {
            let index = FilePath::new(&frontend).join("index.html");
            let static_service = ServeDir::new(&frontend).fallback(ServeFile::new(index));
            api.fallback_service(
                Router::new()
                    .fallback_service(static_service)
                    .layer(middleware::from_fn(static_cache_headers))
                    .layer(CompressionLayer::new()),
            )
        }
        None => api,
    };

    router.layer(middleware::from_fn(security_headers))
}

async fn security_headers(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(
        REFERRER_POLICY,
        HeaderValue::from_static("strict-origin-when-cross-origin"),
    );
    response
}

async fn static_cache_headers(request: Request, next: Next) -> Response {
    let path = request.uri().path().to_string();
    let mut response = next.run(request).await;
    if response.status().is_success() && !response.headers().contains_key(CACHE_CONTROL) {
        let value = if path.starts_with("/assets/") {
            HeaderValue::from_static("public, max-age=31536000, immutable")
        } else {
            HeaderValue::from_static("no-cache")
        };
        response.headers_mut().insert(CACHE_CONTROL, value);
    }
    response
}

async fn healthz(State(app): State<App>) -> impl IntoResponse {
    let network = app.network();
    (
        [(CACHE_CONTROL, HeaderValue::from_static("no-store"))],
        Json(serde_json::json!({
            "status": "ok",
            "generation": network.generation,
            "shapes": network.delta_shapes.len(),
            "stops": network.timetable.stops.len(),
        })),
    )
}

async fn meta(State(app): State<App>) -> impl IntoResponse {
    let network = app.network();
    (
        [(CACHE_CONTROL, HeaderValue::from_static("no-store"))],
        Json(serde_json::json!({
            "digitransitReceivedAt": network.digitransit_received_at,
        })),
    )
}

async fn record_request(request: Request, next: Next) -> Response {
    let route = request
        .extensions()
        .get::<MatchedPath>()
        .map(|path| path.as_str().to_owned());
    let method = request.method().to_string();
    let started_at = Instant::now();
    let response = next.run(request).await;
    if let Some(route) = route {
        METRICS.http_request_duration.record(
            started_at.elapsed().as_secs_f64(),
            &[
                KeyValue::new("http.route", route),
                KeyValue::new("http.request.method", method),
                KeyValue::new(
                    "http.response.status_code",
                    i64::from(response.status().as_u16()),
                ),
            ],
        );
    }
    response
}

async fn webtransport(State(app): State<App>) -> impl IntoResponse {
    let details = app.webtransport.borrow().clone();
    (
        [
            (CONTENT_TYPE, HeaderValue::from_static("application/json")),
            (CACHE_CONTROL, HeaderValue::from_static("no-store")),
        ],
        details,
    )
}

fn with_tile_cache(fresh_until: i64, mut response: Response) -> Response {
    let status = response.status();
    if status.is_success() || status == StatusCode::NOT_MODIFIED {
        let remaining = (fresh_until - Utc::now().timestamp()).max(0);
        let max_age = remaining.min(MAX_TILE_CACHE_SECONDS);
        let header = format!(
            "public, max-age={max_age}, stale-while-revalidate={TILE_STALE_WHILE_REVALIDATE}"
        );
        if let Ok(value) = HeaderValue::from_str(&header) {
            response.headers_mut().insert(CACHE_CONTROL, value);
        }
    }
    response
}

async fn stop_tile(
    State(app): State<App>,
    Path((x, y)): Path<(u32, u32)>,
    headers: HeaderMap,
) -> Response {
    let limit = 1u32 << tiles::STOP_ZOOM;
    if x >= limit || y >= limit {
        return StatusCode::NOT_FOUND.into_response();
    }
    let network = app.network();
    let tile = network.tiles.stops.get(&(x, y)).unwrap_or(&EMPTY_STOP_TILE);
    with_tile_cache(network.fresh_until, tile.response(&headers))
}

async fn dot_tile(
    State(app): State<App>,
    Path((z, x, y)): Path<(u8, u32, u32)>,
    headers: HeaderMap,
) -> Response {
    if !tiles::DOT_ZOOMS.contains(&z) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let limit = 1u32 << z;
    if x >= limit || y >= limit {
        return StatusCode::NOT_FOUND.into_response();
    }
    let network = app.network();
    let tile = network.tiles.dots.get(&(z, x, y)).unwrap_or(&EMPTY_DOT_TILE);
    with_tile_cache(network.fresh_until, tile.response(&headers))
}
