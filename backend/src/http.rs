use std::path::Path as FilePath;
use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::header::CACHE_CONTROL;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::middleware::map_response_with_state;
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::{Json, Router};
use chrono::Utc;
use tokio::sync::watch;
use tower_http::compression::CompressionLayer;
use tower_http::services::{ServeDir, ServeFile};

use crate::gtfs::Network;
use crate::tiles;
use crate::timetable::{StopSchedule, TileDepartures, TripSchedule};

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
    let fixed = Router::new()
        .route("/api/tiles/{z}/{x}/{y}", get(tile))
        .route(
            "/api/tiles/14/{x}/{y}/departures/{hour}",
            get(tile_departures),
        )
        .route("/api/stops/{id}/schedule", get(stop_schedule))
        .route("/api/trips/{id}", get(trip))
        .route("/api/shapes/{key}", get(shape))
        .layer(CompressionLayer::new())
        .layer(map_response_with_state(app.clone(), cache_until_reload));

    let router = Router::new()
        .route("/api/webtransport", get(webtransport))
        .route("/api/{*rest}", any(|| async { StatusCode::NOT_FOUND }))
        .merge(fixed)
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
    ([("content-type", "application/json")], details)
}

async fn tile(
    State(app): State<App>,
    Path((z, x, y)): Path<(u8, u32, u32)>,
    headers: HeaderMap,
) -> Response {
    let network = app.network();
    match network.tiles.get(&(z, x, y)) {
        Some(tile) => tile.response(&headers),
        None if z == tiles::STOP_ZOOM => {
            Json(serde_json::json!({ "stops": [], "places": [] })).into_response()
        }
        None if tiles::DOT_ZOOMS.contains(&z) => {
            ([("content-type", "application/octet-stream")], Vec::new()).into_response()
        }
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn tile_departures(
    State(app): State<App>,
    Path((x, y, hour)): Path<(u32, u32, i64)>,
) -> Json<TileDepartures> {
    Json(app.network().timetable.tile_departures(x, y, hour))
}

async fn stop_schedule(
    State(app): State<App>,
    Path(id): Path<String>,
) -> Result<Json<StopSchedule>, StatusCode> {
    app.network()
        .timetable
        .stop_schedule(&id)
        .map(Json)
        .ok_or(StatusCode::NOT_FOUND)
}

async fn trip(
    State(app): State<App>,
    Path(id): Path<String>,
) -> Result<Json<TripSchedule>, StatusCode> {
    let network = app.network();
    let trip = network
        .timetable
        .trip_index(&id)
        .ok_or(StatusCode::NOT_FOUND)?;
    Ok(Json(network.timetable.schedule(trip)))
}

async fn shape(State(app): State<App>, Path(key): Path<String>, headers: HeaderMap) -> Response {
    match app.network().prepared_shapes.get(&key) {
        Some(shape) => shape.response(&headers),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn cache_until_reload(State(app): State<App>, mut response: Response) -> Response {
    let status = response.status();
    if status.is_success() || status == StatusCode::NOT_MODIFIED {
        let fresh_until = app.network.borrow().fresh_until;
        let max_age = (fresh_until - Utc::now().timestamp()).max(0);
        response.headers_mut().insert(
            CACHE_CONTROL,
            HeaderValue::from_str(&format!("public, max-age={max_age}")).unwrap(),
        );
    }
    response
}
