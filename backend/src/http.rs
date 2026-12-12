use std::path::Path as FilePath;
use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::{Json, Router};
use chrono::Utc;
use tokio::sync::watch;
use tower_http::services::{ServeDir, ServeFile};

use crate::gtfs::Network;
use crate::tiles;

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
    let router = Router::new()
        .route("/api/webtransport", get(webtransport))
        .route("/api/tiles/stops/{x}/{y}", get(stop_tile))
        .route("/api/tiles/{z}/{x}/{y}", get(dot_tile))
        .route("/api/{*rest}", any(|| async { StatusCode::NOT_FOUND }))
        .with_state(app);
    match frontend {
        Some(frontend) => {
            let index = FilePath::new(&frontend).join("index.html");
            router.fallback_service(ServeDir::new(&frontend).fallback(ServeFile::new(index)))
        }
        None => router,
    }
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

fn with_cache_until_reload(fresh_until: i64, mut response: Response) -> Response {
    let status = response.status();
    if status.is_success() || status == StatusCode::NOT_MODIFIED {
        let max_age = (fresh_until - Utc::now().timestamp()).max(0);
        if let Ok(value) = HeaderValue::from_str(&format!("public, max-age={max_age}")) {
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
    let response = match network.tiles.stops.get(&(x, y)) {
        Some(tile) => tile.response(&headers),
        None => Json(serde_json::json!({ "stops": [], "places": [] })).into_response(),
    };
    with_cache_until_reload(network.fresh_until, response)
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
    let response = match network.tiles.dots.get(&(z, x, y)) {
        Some(tile) => tile.response(&headers),
        None => (
            [(
                CONTENT_TYPE,
                HeaderValue::from_static("application/octet-stream"),
            )],
            Vec::new(),
        )
            .into_response(),
    };
    with_cache_until_reload(network.fresh_until, response)
}
