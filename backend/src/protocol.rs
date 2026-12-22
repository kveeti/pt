use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufRead, AsyncBufReadExt};

use crate::alerts::Alerts;
use crate::gtfs::Network;
use crate::tiles;
use crate::timetable::{
    AreaPayload, LiveTrip, MAX_AREA_RADIUS_METERS, Mode, StopIndex, StopPayload, TripIndex,
    TripPayload,
};

pub const TILE_ZOOM: u8 = 10;
pub const TRIP_TILE_ZOOM: u8 = 12;
pub const REGIONAL_OVERVIEW_ZOOM: u8 = 8;
pub const WIDE_OVERVIEW_ZOOM: u8 = 6;
pub const WIDE_WILDCARD: &str = "6/*";
pub const MAX_DATAGRAM_BYTES: usize = 1000;
pub const DETAIL_RECORD_BYTES: usize = 37;
pub const OVERVIEW_RECORD_BYTES: usize = 26;
pub const OVERVIEW_KIND: u8 = 0;
pub const DETAIL_KIND: u8 = 1;
pub const WIDE_OVERVIEW_KIND: u8 = 2;
pub const MAX_WANTED_LINE_BYTES: usize = 16 * 1024;
pub const MAX_WANTED_TILES: usize = 128;
pub const MAX_WANTED_OVERVIEW: usize = 128;
pub const MAX_WANTED_VEHICLES: usize = 64;
pub const MAX_KEY_BYTES: usize = 256;
pub const PANEL_TIME_BUCKET_SECONDS: i64 = 15;
pub const METERS_PER_DEGREE: f64 = 111_320.0;

#[derive(Clone)]
pub struct VehicleMeta {
    pub version: u64,
    pub json: Arc<str>,
}

pub type VehicleMetas = HashMap<u32, VehicleMeta>;
pub type SnapshotPayload = (Vec<Vec<u8>>, Vec<(u32, VehicleMeta)>);

#[derive(Default)]
pub struct PanelSnapshot {
    pub network: Arc<Network>,
    pub live_trips: HashMap<TripIndex, Arc<LiveTrip>>,
    pub tile_versions: HashMap<(u32, u32), u64>,
    pub trip_versions: HashMap<TripIndex, u64>,
    pub vehicle_trips: HashMap<String, TripIndex>,
    pub alerts: Arc<Alerts>,
}

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Running,
    OffRoute,
    Ended,
}

#[derive(PartialEq)]
pub struct Info {
    pub mode: String,
    pub route: String,
    pub shape: Option<String>,
    pub trip: Option<String>,
    pub status: Status,
}

#[derive(Deserialize, Clone, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum WantedPanel {
    Area {
        lon: f64,
        lat: f64,
        radius: f64,
        modes: Vec<Mode>,
    },
    Stop {
        id: String,
        key: String,
    },
    Trip {
        id: String,
        key: String,
    },
    Vehicle {
        id: String,
        key: String,
    },
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Wanted {
    #[serde(default)]
    pub tiles: HashSet<String>,
    #[serde(default)]
    pub overview: HashSet<String>,
    #[serde(default)]
    pub vehicles: HashSet<String>,
    #[serde(default)]
    pub panel: Option<WantedPanel>,
}

impl Wanted {
    pub fn validate(&mut self) -> anyhow::Result<()> {
        if self.tiles.len() > MAX_WANTED_TILES
            || self.overview.len() > MAX_WANTED_OVERVIEW
            || self.vehicles.len() > MAX_WANTED_VEHICLES
        {
            anyhow::bail!("wanted set exceeds limit");
        }
        if self
            .tiles
            .iter()
            .chain(self.overview.iter())
            .chain(self.vehicles.iter())
            .any(|k| k.len() > MAX_KEY_BYTES)
        {
            anyhow::bail!("wanted key too long");
        }
        if let Some(panel) = &mut self.panel {
            match panel {
                WantedPanel::Area {
                    lon,
                    lat,
                    radius,
                    modes,
                } => {
                    if !lon.is_finite()
                        || !lat.is_finite()
                        || !radius.is_finite()
                        || !(-180.0..=180.0).contains(lon)
                        || !(-85.05112878..=85.05112878).contains(lat)
                        || *radius < 0.0
                    {
                        anyhow::bail!("invalid area panel parameters");
                    }
                    *radius = radius.min(MAX_AREA_RADIUS_METERS);
                    if modes.len() > 8 {
                        anyhow::bail!("too many area modes");
                    }
                    let mut deduped = Vec::with_capacity(modes.len());
                    for &mode in modes.iter() {
                        if !deduped.contains(&mode) {
                            deduped.push(mode);
                        }
                    }
                    *modes = deduped;
                }
                WantedPanel::Stop { id, key }
                | WantedPanel::Trip { id, key }
                | WantedPanel::Vehicle { id, key } => {
                    if id.len() > MAX_KEY_BYTES || key.len() > MAX_KEY_BYTES {
                        anyhow::bail!("panel key too long");
                    }
                }
            }
        }
        Ok(())
    }
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum PanelContent {
    Area {
        lines: Vec<crate::timetable::PanelLine>,
    },
    Stop {
        key: String,
        value: Option<StopPayload>,
    },
    Trip {
        key: String,
        value: Option<TripPayload>,
    },
}

/// Simple token-bucket rate limiter to prevent a single client from flooding the actor.
pub struct RateLimiter {
    capacity: f64,
    tokens: f64,
    refill_per_sec: f64,
    last: Instant,
}

impl RateLimiter {
    pub fn new(capacity: f64, refill_per_sec: f64) -> Self {
        Self {
            capacity,
            tokens: capacity,
            refill_per_sec,
            last: Instant::now(),
        }
    }

    pub fn allow(&mut self, now: Instant) -> bool {
        let elapsed = now.saturating_duration_since(self.last).as_secs_f64();
        self.last = now;
        self.tokens = (self.tokens + elapsed * self.refill_per_sec).min(self.capacity);
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            true
        } else {
            false
        }
    }

    pub fn wait_duration(&self) -> Duration {
        if self.tokens >= 1.0 {
            Duration::ZERO
        } else {
            Duration::from_secs_f64((1.0 - self.tokens) / self.refill_per_sec)
        }
    }
}

pub fn detail_record(
    number: u32,
    is_door_open: Option<bool>,
    is_at_stop: Option<bool>,
    lat: f64,
    lon: f64,
    time: u64,
    values: [Option<f64>; 5],
) -> Vec<u8> {
    let mut detail = Vec::with_capacity(DETAIL_RECORD_BYTES);
    detail.extend(number.to_le_bytes());
    let flags = is_door_open.is_some() as u8
        | ((is_door_open == Some(true)) as u8) << 1
        | (is_at_stop.is_some() as u8) << 2
        | ((is_at_stop == Some(true)) as u8) << 3;
    detail.push(flags);
    detail.extend(((lat * 1e7).round() as i32).to_le_bytes());
    detail.extend(((lon * 1e7).round() as i32).to_le_bytes());
    detail.extend((time as u32).to_le_bytes());
    for value in values {
        let clean = value.filter(|v| v.is_finite()).unwrap_or(f64::NAN);
        detail.extend((clean as f32).to_le_bytes());
    }
    detail
}

pub fn overview_record(
    number: u32,
    lat: f64,
    lon: f64,
    time: u64,
    distance: Option<f64>,
    speed: Option<f64>,
    heading: Option<f64>,
) -> Vec<u8> {
    let mut record = Vec::with_capacity(OVERVIEW_RECORD_BYTES);
    record.extend(number.to_le_bytes());
    record.extend(((lat * 1e7).round() as i32).to_le_bytes());
    record.extend(((lon * 1e7).round() as i32).to_le_bytes());
    record.extend((time as u32).to_le_bytes());
    for value in [distance, speed] {
        let clean = value.filter(|v| v.is_finite()).unwrap_or(f64::NAN);
        record.extend((clean as f32).to_le_bytes());
    }
    let encoded_heading = heading
        .filter(|h| h.is_finite())
        .map(|h| ((h.rem_euclid(360.0) * 10.0).round() as u16) % 3600)
        .unwrap_or(u16::MAX);
    record.extend(encoded_heading.to_le_bytes());
    record
}

pub fn info_json(number: u32, id: &str, info: &Info) -> String {
    serde_json::to_string(&(
        number,
        id,
        &info.mode,
        &info.route,
        &info.shape,
        &info.trip,
        info.status,
    ))
    .unwrap()
}

pub fn collect_infos(
    records: &[u8],
    record_len: usize,
    metas: &VehicleMetas,
    known: &mut HashMap<u32, u64>,
    out: &mut Vec<Arc<str>>,
) {
    for chunk in records.chunks_exact(record_len) {
        let number = u32::from_le_bytes(chunk[0..4].try_into().unwrap());
        if let Some(meta) = metas.get(&number)
            && known.get(&number).copied().unwrap_or(0) < meta.version
        {
            known.insert(number, meta.version);
            out.push(meta.json.clone());
        }
    }
}

pub fn collect_infos_staged(
    records: &[u8],
    record_len: usize,
    metas: &VehicleMetas,
    base_known: &HashMap<u32, u64>,
    round_known: &mut HashMap<u32, u64>,
    out: &mut Vec<Arc<str>>,
) {
    for chunk in records.chunks_exact(record_len) {
        let number = u32::from_le_bytes(chunk[0..4].try_into().unwrap());
        if let Some(meta) = metas.get(&number) {
            let known_ver = base_known
                .get(&number)
                .copied()
                .unwrap_or(0)
                .max(round_known.get(&number).copied().unwrap_or(0));
            if known_ver < meta.version {
                round_known.insert(number, meta.version);
                out.push(meta.json.clone());
            }
        }
    }
}

pub fn vehicles_json_line(infos: &[Arc<str>]) -> String {
    let mut line = String::from("{\"vehicles\":[");
    for (index, item) in infos.iter().enumerate() {
        if index > 0 {
            line.push(',');
        }
        line.push_str(item);
    }
    line.push_str("]}\n");
    line
}

pub fn pack(kind: u8, records: impl Iterator<Item = Vec<u8>>) -> Vec<Vec<u8>> {
    let mut datagrams = Vec::new();
    let mut current = vec![kind];
    for record in records {
        if current.len() + record.len() > MAX_DATAGRAM_BYTES {
            datagrams.push(std::mem::replace(&mut current, vec![kind]));
        }
        current.extend(record);
    }
    if current.len() > 1 {
        datagrams.push(current);
    }
    datagrams
}

pub fn tile_of(zoom: u8, lon: f64, lat: f64) -> String {
    let (x, y) = tiles::tile_of(zoom, lon, lat);
    format!("{zoom}/{x}/{y}")
}

/// Cancel-safe bounded line reader: caller owns `buf` outside `tokio::select!` so
/// cancellation between chunks never discards already-consumed bytes.
pub async fn read_bounded_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max_bytes: usize,
) -> anyhow::Result<Option<String>> {
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            let bytes = std::mem::take(buf);
            return Ok(Some(String::from_utf8(bytes)?));
        }
        if let Some(newline) = available.iter().position(|&b| b == b'\n') {
            if buf.len() + newline > max_bytes {
                buf.clear();
                anyhow::bail!("control line exceeds limit");
            }
            buf.extend_from_slice(&available[..newline]);
            reader.consume(newline + 1);
            if buf.last() == Some(&b'\r') {
                buf.pop();
            }
            let bytes = std::mem::take(buf);
            return Ok(Some(String::from_utf8(bytes)?));
        }
        if buf.len() + available.len() > max_bytes {
            buf.clear();
            anyhow::bail!("control line exceeds limit");
        }
        let len = available.len();
        buf.extend_from_slice(available);
        reader.consume(len);
    }
}

fn hash_bytes(bytes: &[u8]) -> u64 {
    let mut hasher = DefaultHasher::new();
    bytes.hash(&mut hasher);
    hasher.finish()
}

fn area_z12_tiles(lon: f64, lat: f64, radius: f64) -> ((u32, u32), (u32, u32)) {
    let cos_lat = lat.to_radians().cos().max(0.1);
    let lon_reach = radius / (METERS_PER_DEGREE * cos_lat);
    let lat_reach = radius / METERS_PER_DEGREE;
    (
        tiles::tile_of(TRIP_TILE_ZOOM, lon - lon_reach, lat + lat_reach),
        tiles::tile_of(TRIP_TILE_ZOOM, lon + lon_reach, lat - lat_reach),
    )
}

pub fn panel_watch_key(panel: &WantedPanel, snapshot: &PanelSnapshot, now: i64) -> u64 {
    let mut hasher = DefaultHasher::new();
    snapshot.network.generation.hash(&mut hasher);
    snapshot.alerts.generation.hash(&mut hasher);
    match panel {
        WantedPanel::Area {
            lon,
            lat,
            radius,
            modes,
        } => {
            0u8.hash(&mut hasher);
            lon.to_bits().hash(&mut hasher);
            lat.to_bits().hash(&mut hasher);
            radius.to_bits().hash(&mut hasher);
            (now / PANEL_TIME_BUCKET_SECONDS).hash(&mut hasher);
            modes.hash(&mut hasher);
            let ((min_x, min_y), (max_x, max_y)) = area_z12_tiles(*lon, *lat, *radius);
            for x in min_x..=max_x {
                for y in min_y..=max_y {
                    snapshot
                        .tile_versions
                        .get(&(x, y))
                        .copied()
                        .unwrap_or(0)
                        .hash(&mut hasher);
                }
            }
        }
        WantedPanel::Stop { id, key } => {
            1u8.hash(&mut hasher);
            id.hash(&mut hasher);
            key.hash(&mut hasher);
            (now / PANEL_TIME_BUCKET_SECONDS).hash(&mut hasher);
            for tile in snapshot.network.timetable.stop_tiles(id, TRIP_TILE_ZOOM) {
                snapshot
                    .tile_versions
                    .get(&tile)
                    .copied()
                    .unwrap_or(0)
                    .hash(&mut hasher);
            }
        }
        WantedPanel::Trip { id, key } => {
            2u8.hash(&mut hasher);
            id.hash(&mut hasher);
            key.hash(&mut hasher);
            (now / PANEL_TIME_BUCKET_SECONDS).hash(&mut hasher);
            if let Some(trip_idx) = snapshot.network.timetable.trip_index(id) {
                snapshot
                    .trip_versions
                    .get(&trip_idx)
                    .copied()
                    .unwrap_or(0)
                    .hash(&mut hasher);
            }
        }
        WantedPanel::Vehicle { id, key } => {
            3u8.hash(&mut hasher);
            id.hash(&mut hasher);
            key.hash(&mut hasher);
            (now / PANEL_TIME_BUCKET_SECONDS).hash(&mut hasher);
            let trip_idx = snapshot.vehicle_trips.get(id).copied();
            trip_idx.hash(&mut hasher);
            if let Some(trip_idx) = trip_idx {
                snapshot
                    .trip_versions
                    .get(&trip_idx)
                    .copied()
                    .unwrap_or(0)
                    .hash(&mut hasher);
            }
        }
    }
    hasher.finish()
}

pub fn render_panel(panel: &WantedPanel, snapshot: &PanelSnapshot, now: i64) -> (u64, String) {
    let timetable = &snapshot.network.timetable;
    let content = match panel {
        WantedPanel::Area {
            lon,
            lat,
            radius,
            modes,
        } => {
            let AreaPayload { lines, .. } =
                timetable.area_panel(*lon, *lat, *radius, modes, &snapshot.live_trips, now);
            PanelContent::Area { lines }
        }
        WantedPanel::Stop { id, key } => {
            let value = timetable
                .stop_panel(id, &snapshot.live_trips, now)
                .map(|mut value| {
                    value.alerts = snapshot
                        .alerts
                        .matching(None, None, &timetable.panel_stops(id));
                    for departure in &mut value.departures {
                        departure.has_alert = timetable
                            .trip_index(&departure.trip)
                            .is_some_and(|trip| snapshot.alerts.has_trip_alert(trip));
                    }
                    value
                });
            PanelContent::Stop {
                key: key.clone(),
                value,
            }
        }
        WantedPanel::Trip { id, key } => PanelContent::Trip {
            key: key.clone(),
            value: timetable
                .trip_index(id)
                .map(|trip| trip_panel(snapshot, trip, now)),
        },
        WantedPanel::Vehicle { id, key } => PanelContent::Trip {
            key: key.clone(),
            value: snapshot
                .vehicle_trips
                .get(id)
                .map(|&trip| trip_panel(snapshot, trip, now)),
        },
    };
    let content_json = serde_json::to_string(&content).unwrap();
    let hash = hash_bytes(content_json.as_bytes());
    let now_ms = now * 1000;
    let line = format!("{{\"panel\":{content_json},\"now\":{now_ms}}}\n");
    (hash, line)
}

fn trip_panel(snapshot: &PanelSnapshot, trip: TripIndex, now: i64) -> TripPayload {
    let timetable = &snapshot.network.timetable;
    let mut payload = timetable.trip_panel(trip, &snapshot.live_trips, now);
    let stops: Vec<StopIndex> = timetable
        .stop_times(trip)
        .iter()
        .map(|stop_time| stop_time.stop())
        .collect();
    payload.alerts =
        snapshot
            .alerts
            .matching(Some(trip), Some(timetable.trip_route_id(trip)), &stops);
    payload
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;

    #[test]
    fn collect_infos_sends_once_and_updates_on_version_bump() {
        let mut metas = VehicleMetas::new();
        metas.insert(
            7,
            VehicleMeta {
                version: 1,
                json: Arc::from("[7,\"v7\"]"),
            },
        );
        let mut record = vec![0u8; OVERVIEW_RECORD_BYTES];
        record[0..4].copy_from_slice(&7u32.to_le_bytes());

        let mut known = HashMap::new();
        let mut out = Vec::new();
        collect_infos(&record, OVERVIEW_RECORD_BYTES, &metas, &mut known, &mut out);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].as_ref(), "[7,\"v7\"]");

        out.clear();
        collect_infos(&record, OVERVIEW_RECORD_BYTES, &metas, &mut known, &mut out);
        assert!(out.is_empty());

        metas.get_mut(&7).unwrap().version = 2;
        metas.get_mut(&7).unwrap().json = Arc::from("[7,\"v7-v2\"]");
        collect_infos(&record, OVERVIEW_RECORD_BYTES, &metas, &mut known, &mut out);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].as_ref(), "[7,\"v7-v2\"]");
    }

    #[test]
    fn panel_watch_key_changes_when_tile_version_bumps() {
        let mut snap = PanelSnapshot::default();
        let panel = WantedPanel::Area {
            lon: 24.94,
            lat: 60.17,
            radius: 300.0,
            modes: vec![Mode::Bus, Mode::Tram],
        };
        let k1 = panel_watch_key(&panel, &snap, 1_700_000_000);
        let k2 = panel_watch_key(&panel, &snap, 1_700_000_005);
        assert_eq!(k1, k2);
        let tile = tiles::tile_of(TRIP_TILE_ZOOM, 24.94, 60.17);
        snap.tile_versions.insert(tile, 42);
        let k3 = panel_watch_key(&panel, &snap, 1_700_000_005);
        assert_ne!(k1, k3);
    }

    #[test]
    fn wanted_validate_rejects_oversized_and_sanitizes_area() {
        let mut oversized = Wanted {
            overview: (0..2000).map(|i| format!("o:{i}")).collect(),
            ..Wanted::default()
        };
        assert!(oversized.validate().is_err());

        let mut valid = Wanted {
            panel: Some(WantedPanel::Area {
                lon: 24.94,
                lat: 60.17,
                radius: 1_000_000.0,
                modes: vec![Mode::Bus, Mode::Bus, Mode::Tram],
            }),
            ..Wanted::default()
        };
        assert!(valid.validate().is_ok());
        match valid.panel {
            Some(WantedPanel::Area { radius, modes, .. }) => {
                assert_eq!(radius, crate::timetable::MAX_AREA_RADIUS_METERS);
                assert!(modes == vec![Mode::Bus, Mode::Tram]);
            }
            _ => panic!("expected Area panel"),
        }

        let mut bad = Wanted {
            panel: Some(WantedPanel::Area {
                lon: f64::NAN,
                lat: 60.17,
                radius: 300.0,
                modes: vec![],
            }),
            ..Wanted::default()
        };
        assert!(bad.validate().is_err());
    }

    #[tokio::test]
    async fn read_bounded_line_preserves_partial_bytes_across_select_cancellation() {
        let (mut writer, reader) = tokio::io::duplex(64);
        let mut reader = tokio::io::BufReader::new(reader);
        let mut buf = Vec::new();

        // Send first half of a JSON line without a newline.
        writer.write_all(b"{\"tiles\":[\"10/583/296\"]").await.unwrap();
        writer.flush().await.unwrap();

        // Simulate a 100ms tick cancelling read_bounded_line mid-line.
        let timed_out = tokio::time::timeout(
            Duration::from_millis(20),
            read_bounded_line(&mut reader, &mut buf, 1024),
        )
        .await;
        assert!(timed_out.is_err());
        assert!(!buf.is_empty());

        // Now send the rest of the line and resume reading.
        writer.write_all(b",\"overview\":[]}\n").await.unwrap();
        writer.flush().await.unwrap();

        let line = read_bounded_line(&mut reader, &mut buf, 1024)
            .await
            .unwrap();
        assert_eq!(
            line.as_deref(),
            Some("{\"tiles\":[\"10/583/296\"],\"overview\":[]}")
        );
        assert!(buf.is_empty());
    }

    #[test]
    fn rate_limiter_enforces_burst_and_refills() {
        let mut limiter = RateLimiter::new(2.0, 10.0);
        let t0 = Instant::now();
        assert!(limiter.allow(t0));
        assert!(limiter.allow(t0));
        assert!(!limiter.allow(t0));
        assert!(limiter.allow(t0 + Duration::from_millis(120)));
    }
}
