use std::sync::LazyLock;

use opentelemetry::global;
use opentelemetry::metrics::{Counter, Gauge, Histogram, UpDownCounter};

const REQUEST_SECONDS: [f64; 14] = [
    0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1.0, 2.5, 5.0, 7.5, 10.0,
];
const TICK_SECONDS: [f64; 10] = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0];
const SESSION_SECONDS: [f64; 9] = [
    1.0, 10.0, 60.0, 300.0, 900.0, 1800.0, 3600.0, 7200.0, 14400.0,
];

pub struct Metrics {
    pub http_request_duration: Histogram<f64>,
    pub feed_messages: Counter<u64>,
    pub feed_reconnects: Counter<u64>,
    pub feed_poll_duration: Histogram<f64>,
    pub feed_last_received_at: Gauge<i64>,
    pub live_queue_length: Gauge<u64>,
    pub live_advance_duration: Histogram<f64>,
    pub live_vehicles: Gauge<u64>,
    pub live_trips: Gauge<u64>,
    pub live_alerts: Gauge<u64>,
    pub live_rejected_positions: Counter<u64>,
    pub live_trip_updates: Counter<u64>,
    pub live_train_updates: Counter<u64>,
    pub live_stop_events: Counter<u64>,
    pub live_unmatched_reloads: Counter<u64>,
    pub live_panel_rebuilds: Counter<u64>,
    pub client_sessions_active: UpDownCounter<i64>,
    pub client_sessions_rejected: Counter<u64>,
    pub client_handshakes_failed: Counter<u64>,
    pub client_session_duration: Histogram<f64>,
    pub client_datagrams_sent: Counter<u64>,
    pub client_streams_sent: Counter<u64>,
    pub client_bytes_sent: Counter<u64>,
    pub client_shape_keys: Counter<u64>,
    pub client_lagged: Counter<u64>,
    pub gtfs_loaded_at: Gauge<i64>,
    pub gtfs_digitransit_received_at: Gauge<i64>,
    pub gtfs_stops: Gauge<u64>,
    pub gtfs_shapes: Gauge<u64>,
    pub gtfs_downloads: Counter<u64>,
    pub gtfs_reloads: Counter<u64>,
}

pub static METRICS: LazyLock<Metrics> = LazyLock::new(|| {
    let meter = global::meter("publictransit");
    Metrics {
        http_request_duration: meter
            .f64_histogram("http.server.request.duration")
            .with_unit("s")
            .with_boundaries(REQUEST_SECONDS.to_vec())
            .build(),
        feed_messages: meter.u64_counter("feed.messages").build(),
        feed_reconnects: meter.u64_counter("feed.reconnects").build(),
        feed_poll_duration: meter
            .f64_histogram("feed.poll.duration")
            .with_unit("s")
            .with_boundaries(REQUEST_SECONDS.to_vec())
            .build(),
        feed_last_received_at: meter
            .i64_gauge("feed.last_received_at")
            .with_unit("s")
            .build(),
        live_queue_length: meter.u64_gauge("live.queue.length").build(),
        live_advance_duration: meter
            .f64_histogram("live.advance.duration")
            .with_unit("s")
            .with_boundaries(TICK_SECONDS.to_vec())
            .build(),
        live_vehicles: meter.u64_gauge("live.vehicles").build(),
        live_trips: meter.u64_gauge("live.trips").build(),
        live_alerts: meter.u64_gauge("live.alerts").build(),
        live_rejected_positions: meter.u64_counter("live.positions.rejected").build(),
        live_trip_updates: meter.u64_counter("live.trip_updates").build(),
        live_train_updates: meter.u64_counter("live.train_updates").build(),
        live_stop_events: meter.u64_counter("live.stop_events").build(),
        live_unmatched_reloads: meter.u64_counter("live.unmatched_reloads").build(),
        live_panel_rebuilds: meter.u64_counter("live.panel_rebuilds").build(),
        client_sessions_active: meter.i64_up_down_counter("client.sessions.active").build(),
        client_sessions_rejected: meter.u64_counter("client.sessions.rejected").build(),
        client_handshakes_failed: meter.u64_counter("client.handshakes.failed").build(),
        client_session_duration: meter
            .f64_histogram("client.session.duration")
            .with_unit("s")
            .with_boundaries(SESSION_SECONDS.to_vec())
            .build(),
        client_datagrams_sent: meter.u64_counter("client.datagrams.sent").build(),
        client_streams_sent: meter.u64_counter("client.streams.sent").build(),
        client_bytes_sent: meter
            .u64_counter("client.bytes.sent")
            .with_unit("By")
            .build(),
        client_shape_keys: meter.u64_counter("client.shape_keys").build(),
        client_lagged: meter.u64_counter("client.lagged").build(),
        gtfs_loaded_at: meter.i64_gauge("gtfs.loaded_at").with_unit("s").build(),
        gtfs_digitransit_received_at: meter
            .i64_gauge("gtfs.digitransit_received_at")
            .with_unit("s")
            .build(),
        gtfs_stops: meter.u64_gauge("gtfs.stops").build(),
        gtfs_shapes: meter.u64_gauge("gtfs.shapes").build(),
        gtfs_downloads: meter.u64_counter("gtfs.downloads").build(),
        gtfs_reloads: meter.u64_counter("gtfs.reloads").build(),
    }
});
