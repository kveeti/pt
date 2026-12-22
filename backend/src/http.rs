use std::path::Path as FilePath;
use std::sync::{Arc, LazyLock};
use std::time::Instant;

use axum::extract::{MatchedPath, Path, Request, State};
use axum::http::header::{
    CACHE_CONTROL, CONTENT_SECURITY_POLICY, CONTENT_TYPE, REFERRER_POLICY, X_CONTENT_TYPE_OPTIONS,
    X_FRAME_OPTIONS,
};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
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
const PERMISSIONS_POLICY: HeaderName = HeaderName::from_static("permissions-policy");
const CSP_VALUE: HeaderValue = HeaderValue::from_static(
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://tiles.openfreemap.org; font-src 'self' https://tiles.openfreemap.org; worker-src 'self' blob:; child-src 'self' blob:; connect-src 'self' https: data: blob:; frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
);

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
            let frontend_path = FilePath::new(&frontend);
            let assets_dir = frontend_path.join("assets");
            let index = frontend_path.join("index.html");
            let assets_service = Router::new()
                .fallback_service(ServeDir::new(assets_dir))
                .layer(middleware::from_fn(immutable_asset_cache_headers))
                .layer(CompressionLayer::new());
            let static_service = ServeDir::new(&frontend).fallback(ServeFile::new(index));
            api.nest_service("/assets", assets_service).fallback_service(
                Router::new()
                    .fallback_service(static_service)
                    .layer(middleware::from_fn(spa_cache_headers))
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
    headers.insert(X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        PERMISSIONS_POLICY,
        HeaderValue::from_static("camera=(), microphone=(), payment=(), usb=()"),
    );
    headers.insert(CONTENT_SECURITY_POLICY, CSP_VALUE);
    response
}

async fn immutable_asset_cache_headers(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    if response.status().is_success() && !response.headers().contains_key(CACHE_CONTROL) {
        response.headers_mut().insert(
            CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=31536000, immutable"),
        );
    }
    response
}

async fn spa_cache_headers(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    if response.status().is_success() && !response.headers().contains_key(CACHE_CONTROL) {
        response
            .headers_mut()
            .insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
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
    let method = match *request.method() {
        Method::GET => "GET",
        Method::HEAD => "HEAD",
        Method::POST => "POST",
        Method::PUT => "PUT",
        Method::DELETE => "DELETE",
        Method::CONNECT => "CONNECT",
        Method::OPTIONS => "OPTIONS",
        Method::TRACE => "TRACE",
        Method::PATCH => "PATCH",
        _ => "_OTHER",
    };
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

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn missing_assets_return_404_instead_of_immutable_index_html() {
        crate::install_crypto_provider();
        let dir = std::env::temp_dir().join(format!(
            "publictransit-http-test-{}",
            std::process::id()
        ));
        let assets = dir.join("assets");
        std::fs::create_dir_all(&assets).unwrap();
        std::fs::write(dir.join("index.html"), "<!doctype html><html></html>").unwrap();
        std::fs::write(assets.join("app.js"), "console.log(1)").unwrap();

        let (_net_tx, network) = watch::channel(Arc::new(Network::default()));
        let (_wt_tx, webtransport) = watch::channel("{}".to_string());
        let app = router(App { network, webtransport }, Some(dir.to_string_lossy().into_owned()));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = reqwest::Client::new();
        let missing_asset = client
            .get(format!("http://{addr}/assets/old-chunk.js"))
            .send()
            .await
            .unwrap();
        assert_eq!(missing_asset.status(), StatusCode::NOT_FOUND);
        assert!(missing_asset.headers().get(CACHE_CONTROL).is_none());

        let ok_asset = client
            .get(format!("http://{addr}/assets/app.js"))
            .send()
            .await
            .unwrap();
        assert_eq!(ok_asset.status(), StatusCode::OK);
        assert_eq!(
            ok_asset.headers().get(CACHE_CONTROL).unwrap(),
            "public, max-age=31536000, immutable"
        );

        let spa_route = client
            .get(format!("http://{addr}/stops/hsl:123"))
            .send()
            .await
            .unwrap();
        assert_eq!(spa_route.status(), StatusCode::OK);
        assert_eq!(spa_route.headers().get(CACHE_CONTROL).unwrap(), "no-cache");
        assert_eq!(spa_route.headers().get(X_FRAME_OPTIONS).unwrap(), "DENY");
        assert!(spa_route.headers().get(CONTENT_SECURITY_POLICY).is_some());

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
