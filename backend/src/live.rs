use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::sync::{Semaphore, broadcast, mpsc, oneshot, watch};
use wtransport::error::SendDatagramError;
use wtransport::{Connection, RecvStream, SendStream};

use crate::alerts::{Alerts, FeedAlert};
use crate::feeds::{Vehicle, VehicleStopStatus};
use crate::gtfs::{Located, Network};
use crate::realtime::{self, TripDescriptor, TripUpdate};
use crate::tiles;
use crate::timetable::{
    AreaPayload, LiveTrip, MAX_AREA_RADIUS_METERS, Mode, StopIndex, StopPayload, TripIndex,
    TripPayload,
};
use crate::tracker::{Observation, StopEvent, StopEventKind, TrackedTrip};
use crate::trains::{self, Train, TrainLocation};

const TICK_INTERVAL: Duration = Duration::from_millis(100);
const TRIP_TICKS: u64 = 10;
const REGIONAL_OVERVIEW_TICKS: u64 = 25;
const WIDE_OVERVIEW_TICKS: u64 = 80;
const FORGET_TICKS: u64 = 600;
const ALERT_CHECK_TICKS: u64 = 100;
const TILE_ZOOM: u8 = 10;
const TRIP_TILE_ZOOM: u8 = 12;
const REGIONAL_OVERVIEW_ZOOM: u8 = 8;
const WIDE_OVERVIEW_ZOOM: u8 = 6;
const WIDE_WILDCARD: &str = "6/*";
const WIDE_TILE_PIXELS: f64 = 512.0;
const WIDE_CELL_PIXELS: f64 = 4.0;
const MAX_DATAGRAM_BYTES: usize = 1000;
const DETAIL_RECORD_BYTES: usize = 37;
const OVERVIEW_RECORD_BYTES: usize = 24;
const MAX_SHAPE_BATCH_KEYS: usize = 64;
const MAX_SHAPE_REQUEST_BYTES: usize = 16 * 1024;
const MAX_CONCURRENT_SHAPE_STREAMS: usize = 8;
const MAX_WANTED_LINE_BYTES: usize = 16 * 1024;
const MAX_WANTED_TILES: usize = 128;
const MAX_WANTED_OVERVIEW: usize = 128;
const MAX_WANTED_VEHICLES: usize = 64;
const MAX_KEY_BYTES: usize = 256;
const STREAM_IO_TIMEOUT: Duration = Duration::from_secs(15);
const SHAPE_READ_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_FUTURE_VEHICLE_SECONDS: i64 = 5 * 60;
const PANEL_TIME_BUCKET_SECONDS: i64 = 15;
const QUEUED_TICKS: usize = 32;
const VEHICLE_KEEP: Duration = Duration::from_secs(2 * 60);
const OVERVIEW_FRESH: Duration = Duration::from_secs(12);
const COUPLED_METERS: f64 = 500.0;
const WIDE_OVERVIEW_FRESH: Duration = Duration::from_secs(45);
const TRAIN_FRESH: Duration = Duration::from_secs(90);
const TRIP_KEEP_SECONDS: i64 = 30 * 60;
const OVERVIEW_KIND: u8 = 0;
const DETAIL_KIND: u8 = 1;
const WIDE_OVERVIEW_KIND: u8 = 2;
const OFF_ROUTE_METERS: f64 = 100.0;
const SHOW_BEFORE_START_SECONDS: i64 = 5 * 60;
const START_WAIT_METERS: f64 = 200.0;
const EARLY_DEPARTURE_METERS: f64 = 2000.0;
const ENDED_AFTER_SECONDS: i64 = 2 * 60;
const HIDE_ENDED_AFTER_SECONDS: i64 = 5 * 60;
const MAX_TRANSITION_GAP_SECONDS: i64 = 30;
const METERS_PER_DEGREE: f64 = 111_320.0;

pub enum Input {
    Vehicle(Vehicle),
    StopEvent {
        city: &'static str,
        trip: TripDescriptor,
        stop_id: String,
        kind: StopEventKind,
        time: i64,
        infer_skipped: bool,
    },
    TripUpdates {
        city: &'static str,
        updates: Vec<TripUpdate>,
    },
    Alerts {
        city: &'static str,
        alerts: Vec<FeedAlert>,
    },
    TrainUpdate(Train),
    TrainSnapshot(Vec<Train>),
    TrainLocation(TrainLocation),
    Reset(Arc<Network>),
    Join(oneshot::Sender<Joined>),
    Snapshot {
        ids: Vec<String>,
        tiles: Vec<String>,
        reply: oneshot::Sender<(Vec<Vec<u8>>, Vec<(u32, VehicleMeta)>)>,
    },
}

type TileDatagrams = HashMap<String, Vec<Vec<u8>>>;
type TileRecords = HashMap<String, Vec<u8>>;

#[derive(Clone)]
pub struct VehicleMeta {
    version: u64,
    json: Arc<str>,
}

type VehicleMetas = HashMap<u32, VehicleMeta>;

#[derive(Default)]
struct PanelSnapshot {
    network: Arc<Network>,
    live_trips: HashMap<TripIndex, Arc<LiveTrip>>,
    tile_versions: HashMap<(u32, u32), u64>,
    trip_versions: HashMap<TripIndex, u64>,
    vehicle_trips: HashMap<String, TripIndex>,
    alerts: Arc<Alerts>,
}

pub struct Joined {
    ticks: broadcast::Receiver<Arc<Tick>>,
    panel_snapshot: Arc<PanelSnapshot>,
    regional_overview: Arc<TileRecords>,
    wide_overview: Arc<TileRecords>,
    vehicle_metas: Arc<VehicleMetas>,
}

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Status {
    Running,
    OffRoute,
    Ended,
}

#[derive(PartialEq)]
struct Info {
    mode: String,
    route: String,
    shape: Option<String>,
    trip: Option<String>,
    status: Status,
}

struct TrackedVehicle {
    id: String,
    info: Info,
    info_version: u64,
    info_json: Arc<str>,
    detail_tile: String,
    trip: Option<TripIndex>,
    stop_state: Option<(TripIndex, u32, VehicleStopStatus, i64)>,
    located: Option<Located>,
    lon: f64,
    lat: f64,
    speed: Option<f64>,
    time: u64,
    seen_at: Instant,
    last_detail: Vec<u8>,
}

#[derive(Deserialize, Clone, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum WantedPanel {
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
struct Wanted {
    #[serde(default)]
    tiles: HashSet<String>,
    #[serde(default)]
    overview: HashSet<String>,
    #[serde(default)]
    vehicles: HashSet<String>,
    #[serde(default)]
    panel: Option<WantedPanel>,
}

impl Wanted {
    fn validate(&mut self) -> anyhow::Result<()> {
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

pub struct Tick {
    info_updates: Vec<(u32, VehicleMeta)>,
    vehicle_metas: Arc<VehicleMetas>,
    regional_updated: bool,
    wide_updated: bool,
    panel_updated: bool,
    regional_overview: Arc<TileRecords>,
    wide_overview: Arc<TileRecords>,
    details: TileDatagrams,
    vehicle_details: HashMap<String, (String, Vec<u8>)>,
    panel_snapshot: Arc<PanelSnapshot>,
}

struct Live {
    network: Arc<Network>,
    tracked: HashMap<TripIndex, TrackedTrip>,
    numbers: HashMap<String, u32>,
    next_number: u32,
    vehicles: HashMap<u32, TrackedVehicle>,
    metro_trips: HashMap<TripIndex, u32>,
    info_seq: u64,
    infos_dirty: bool,
    info_updates: Vec<(u32, VehicleMeta)>,
    vehicle_metas: Arc<VehicleMetas>,
    details: HashMap<String, Vec<Vec<u8>>>,
    vehicle_details: HashMap<String, (String, Vec<u8>)>,
    regional_overview: Arc<TileRecords>,
    wide_overview: Arc<TileRecords>,
    panel_seq: u64,
    panel_reset_dirty: bool,
    panel_dirty_trips: HashSet<TripIndex>,
    trip_tiles_cache: HashMap<TripIndex, Vec<(u32, u32)>>,
    panel_snapshot: Arc<PanelSnapshot>,
    feed_alerts: BTreeMap<&'static str, Vec<FeedAlert>>,
    alerts: Arc<Alerts>,
    tick: u64,
    sender: broadcast::Sender<Arc<Tick>>,
}

impl Live {
    fn see(&mut self, mut vehicle: Vehicle) {
        let is_valid_position = vehicle.lat.is_finite()
            && vehicle.lon.is_finite()
            && (-90.0..=90.0).contains(&vehicle.lat)
            && (-180.0..=180.0).contains(&vehicle.lon);
        if !is_valid_position {
            return;
        }
        let Ok(vehicle_time) = i64::try_from(vehicle.time) else {
            return;
        };
        let wall_now = Utc::now().timestamp();
        if vehicle_time > wall_now + MAX_FUTURE_VEHICLE_SECONDS {
            return;
        }
        let number = match self.numbers.get(&vehicle.id) {
            Some(number) => *number,
            None => {
                while self.vehicles.contains_key(&self.next_number) {
                    self.next_number = self.next_number.wrapping_add(1);
                }
                let number = self.next_number;
                self.next_number = self.next_number.wrapping_add(1);
                self.numbers.insert(vehicle.id.clone(), number);
                number
            }
        };
        let previous = self.vehicles.get(&number);
        if previous.is_some_and(|previous| previous.time > vehicle.time) {
            return;
        }
        let mut vehicle_time = vehicle_time;
        if vehicle.is_dead_reckoned
            && let Some(previous) = previous
            && let Ok(previous_time) = i64::try_from(previous.time)
        {
            vehicle.lat = previous.lat;
            vehicle.lon = previous.lon;
            vehicle.time = previous.time;
            vehicle.speed = previous.speed;
            vehicle.heading = None;
            vehicle_time = previous_time;
        }

        let timetable = &self.network.timetable;
        let trip = vehicle
            .trip
            .as_ref()
            .and_then(|trip| timetable.find(&vehicle.city, trip, vehicle_time));
        let route_key = vehicle.trip.as_ref().and_then(|trip| {
            Some(format!(
                "{}:route:{}:{}",
                vehicle.city,
                trip.route_id.as_deref()?,
                trip.direction_id?
            ))
        });
        let pattern = trip.and_then(|trip| timetable.pattern(trip));
        let located = self.network.locate(
            pattern.map(|pattern| &pattern.shape),
            route_key.as_deref(),
            vehicle.lon,
            vehicle.lat,
            previous
                .filter(|previous| previous.trip == trip)
                .and_then(|previous| previous.located.as_ref()),
            &vehicle.mode,
        );
        let now = vehicle_time.max(wall_now);
        if let Some(trip) = trip {
            let stop_times = timetable.stop_times(trip);
            if let Some(first) = stop_times.first()
                && now < first.departure()
            {
                let is_too_early = first.departure() - now > SHOW_BEFORE_START_SECONDS;
                let distance_to_start = timetable
                    .stop_positions(trip)
                    .next()
                    .map(|start| meters_between([vehicle.lon, vehicle.lat], start));
                let is_at_start =
                    distance_to_start.is_some_and(|distance| distance <= START_WAIT_METERS);
                let is_early_departure = located.is_some()
                    && distance_to_start.is_some_and(|distance| distance <= EARLY_DEPARTURE_METERS);
                if is_too_early || (!is_at_start && !is_early_departure) {
                    if let Some(removed) = self.vehicles.remove(&number) {
                        self.vehicle_details.remove(&removed.id);
                        self.infos_dirty = true;
                        if let Some(old_trip) = removed.trip {
                            self.panel_dirty_trips.insert(old_trip);
                        }
                    }
                    return;
                }
            }
            if let Some(existing_tracked) = self.tracked.get(&trip)
                && existing_tracked.has_ended(stop_times)
                && existing_tracked
                    .expected_end(stop_times)
                    .is_some_and(|ends_at| now > ends_at + HIDE_ENDED_AFTER_SECONDS)
            {
                if let Some(removed) = self.vehicles.remove(&number) {
                    self.vehicle_details.remove(&removed.id);
                    self.infos_dirty = true;
                    if let Some(old_trip) = removed.trip {
                        self.panel_dirty_trips.insert(old_trip);
                    }
                }
                return;
            }
            if vehicle.mode == "metro" {
                let is_coupled_double = self.metro_trips.get(&trip).is_some_and(|&shown| {
                    shown != number
                        && self.vehicles.get(&shown).is_some_and(|other| {
                            other.trip == Some(trip)
                                && is_vehicle_fresh(other, Instant::now(), OVERVIEW_FRESH)
                                && meters_between([other.lon, other.lat], [vehicle.lon, vehicle.lat])
                                    <= COUPLED_METERS
                        })
                });
                if is_coupled_double {
                    if let Some(removed) = self.vehicles.remove(&number) {
                        self.vehicle_details.remove(&removed.id);
                        self.infos_dirty = true;
                        if let Some(old_trip) = removed.trip {
                            self.panel_dirty_trips.insert(old_trip);
                        }
                    }
                    return;
                }
                self.metro_trips.insert(trip, number);
            }
        }
        let distance = located.as_ref().map(|located| located.distance);
        let next_stop_state = trip
            .zip(vehicle.stop_sequence)
            .zip(vehicle.stop_status)
            .map(|((trip, sequence), status)| (trip, sequence, status, vehicle_time));
        let prev_trip = previous.and_then(|previous| previous.trip);
        if prev_trip != trip {
            if let Some(old_trip) = prev_trip {
                self.panel_dirty_trips.insert(old_trip);
            }
            if let Some(new_trip) = trip {
                self.panel_dirty_trips.insert(new_trip);
            }
        }
        if let Some(trip) = trip {
            let stop_times = timetable.stop_times(trip);
            let tracked = self.tracked.entry(trip).or_default();
            let before_passed = tracked.passed_count();
            let time = vehicle_time;
            if !tracked.is_authoritative_stops()
                && let Some((prev_trip, prev_seq, prev_status, prev_time)) =
                    previous.and_then(|previous| previous.stop_state)
                && prev_trip == trip
                && time >= prev_time
                && time.saturating_sub(prev_time) <= MAX_TRANSITION_GAP_SECONDS
                && let Some(seq) = vehicle.stop_sequence
                && let Some(status) = vehicle.stop_status
            {
                let prev_pos = stop_times
                    .iter()
                    .position(|stop_time| stop_time.sequence == prev_seq);
                let cur_pos = stop_times
                    .iter()
                    .position(|stop_time| stop_time.sequence == seq);
                if prev_status == VehicleStopStatus::StoppedAt
                    && (seq != prev_seq || status != VehicleStopStatus::StoppedAt)
                    && let Some(position) = prev_pos
                {
                    tracked.record_event(
                        stop_times,
                        StopEvent {
                            position,
                            kind: StopEventKind::Departed,
                            time,
                        },
                        false,
                    );
                }
                if let (Some(prev_pos), Some(cur_pos)) = (prev_pos, cur_pos)
                    && cur_pos == prev_pos + 1
                    && prev_status != VehicleStopStatus::StoppedAt
                {
                    tracked.record_event(
                        stop_times,
                        StopEvent {
                            position: prev_pos,
                            kind: StopEventKind::Passed,
                            time,
                        },
                        false,
                    );
                }
                if status == VehicleStopStatus::StoppedAt
                    && (seq != prev_seq || prev_status != VehicleStopStatus::StoppedAt)
                    && let Some(position) = cur_pos
                {
                    tracked.record_event(
                        stop_times,
                        StopEvent {
                            position,
                            kind: StopEventKind::Arrived,
                            time,
                        },
                        false,
                    );
                }
            }
            tracked.observe(
                stop_times,
                pattern,
                Observation {
                    time,
                    distance,
                    stop_sequence: vehicle.stop_sequence,
                    is_stopped_at_sequence: vehicle.stop_status
                        == Some(VehicleStopStatus::StoppedAt),
                },
            );
            if tracked.passed_count() != before_passed {
                self.panel_dirty_trips.insert(trip);
            }
        }

        let status = match trip {
            None => Status::Running,
            Some(trip) => {
                let stop_times = timetable.stop_times(trip);
                let tracked_trip = self.tracked.get(&trip);
                let has_ended = tracked_trip.is_some_and(|tracked| tracked.has_ended(stop_times));
                let ends_at = tracked_trip
                    .and_then(|tracked| tracked.expected_end(stop_times))
                    .or(stop_times.last().map(|stop_time| stop_time.arrival()));
                if ends_at.is_some_and(|ends_at| now > ends_at + HIDE_ENDED_AFTER_SECONDS) {
                    if let Some(removed) = self.vehicles.remove(&number) {
                        self.vehicle_details.remove(&removed.id);
                        self.infos_dirty = true;
                        if let Some(old_trip) = removed.trip {
                            self.panel_dirty_trips.insert(old_trip);
                        }
                    }
                    return;
                }
                let is_before_start = stop_times
                    .first()
                    .is_some_and(|first| now < first.departure());
                let is_off_route = !is_before_start
                    && located.is_none()
                    && pattern
                        .and_then(|pattern| {
                            self.network
                                .offset(&pattern.shape, vehicle.lon, vehicle.lat)
                        })
                        .is_some_and(|offset| offset > OFF_ROUTE_METERS);
                if has_ended || ends_at.is_some_and(|ends_at| now > ends_at + ENDED_AFTER_SECONDS) {
                    Status::Ended
                } else if is_off_route {
                    Status::OffRoute
                } else {
                    Status::Running
                }
            }
        };

        let mut effective_is_at_stop = vehicle.is_at_stop;
        let mut stop_distance: Option<f64> = None;
        if matches!(vehicle.mode.as_str(), "train" | "metro")
            && let (Some(trip), Some(pattern), Some(cur_dist)) = (trip, pattern, distance)
        {
            let tracked_trip = self.tracked.get(&trip);
            let start_pos = tracked_trip.map_or(0, |t| t.passed_count());
            for pos in start_pos..pattern.distances.len() {
                if tracked_trip.is_some_and(|t| t.is_skipped(pos)) {
                    continue;
                }
                let target_dist = pattern.distances[pos];
                if tracked_trip.is_some_and(|t| t.is_arrived_at(pos)) {
                    effective_is_at_stop = Some(true);
                    stop_distance = Some(target_dist);
                    break;
                }
                if target_dist >= cur_dist - 20.0 {
                    stop_distance = Some(target_dist);
                    break;
                }
            }
        }

        let mut detail = Vec::with_capacity(DETAIL_RECORD_BYTES);
        detail.extend(number.to_le_bytes());
        let flags = vehicle.is_door_open.is_some() as u8
            | ((vehicle.is_door_open == Some(true)) as u8) << 1
            | (effective_is_at_stop.is_some() as u8) << 2
            | ((effective_is_at_stop == Some(true)) as u8) << 3;
        detail.push(flags);
        detail.extend(((vehicle.lat * 1e7).round() as i32).to_le_bytes());
        detail.extend(((vehicle.lon * 1e7).round() as i32).to_le_bytes());
        detail.extend((vehicle.time as u32).to_le_bytes());
        for value in [
            vehicle.speed,
            vehicle.heading,
            vehicle.acceleration,
            distance,
            stop_distance,
        ] {
            detail.extend((value.unwrap_or(f64::NAN) as f32).to_le_bytes());
        }
        let detail_tile = tile_of(TILE_ZOOM, vehicle.lon, vehicle.lat);
        self.details
            .entry(detail_tile.clone())
            .or_default()
            .push(detail.clone());
        self.vehicle_details
            .insert(vehicle.id.clone(), (detail_tile.clone(), detail.clone()));

        let info = Info {
            mode: vehicle.mode,
            route: vehicle.route,
            shape: located.as_ref().map(|located| located.shape.clone()),
            trip: trip.map(|trip| timetable.trip_id(trip).to_string()),
            status,
        };
        let (info_version, info_json) = match previous {
            Some(previous) if previous.info == info => {
                (previous.info_version, previous.info_json.clone())
            }
            _ => {
                self.info_seq += 1;
                let json: Arc<str> = Arc::from(info_json(number, &vehicle.id, &info));
                let meta = VehicleMeta {
                    version: self.info_seq,
                    json: json.clone(),
                };
                self.info_updates.push((number, meta));
                self.infos_dirty = true;
                (self.info_seq, json)
            }
        };
        self.vehicles.insert(
            number,
            TrackedVehicle {
                id: vehicle.id,
                info,
                info_version,
                info_json,
                detail_tile,
                trip,
                stop_state: next_stop_state,
                located,
                lon: vehicle.lon,
                lat: vehicle.lat,
                speed: vehicle.speed,
                time: vehicle.time,
                seen_at: Instant::now(),
                last_detail: detail,
            },
        );
    }

    fn record_stop_event(
        &mut self,
        city: &str,
        trip: TripDescriptor,
        stop_id: String,
        kind: StopEventKind,
        time: i64,
        infer_skipped: bool,
    ) {
        let timetable = &self.network.timetable;
        let Some(trip) = timetable.find(city, &trip, time) else {
            return;
        };
        let Some(target) = timetable.stop_index(&format!("{city}:{stop_id}")) else {
            return;
        };
        let start = self
            .tracked
            .get(&trip)
            .and_then(|tracked| tracked.last_event_stop())
            .unwrap_or(0);
        let stop_times = timetable.stop_times(trip);
        let position = stop_times[start..]
            .iter()
            .position(|stop_time| stop_time.stop() == target)
            .map(|offset| start + offset)
            .or_else(|| {
                stop_times
                    .iter()
                    .position(|stop_time| stop_time.stop() == target)
            });
        let Some(position) = position else {
            return;
        };
        let tracked = self.tracked.entry(trip).or_default();
        tracked.record_event(
            stop_times,
            StopEvent {
                position,
                kind,
                time,
            },
            infer_skipped,
        );
        self.panel_dirty_trips.insert(trip);
    }

    fn update_alerts(&mut self, city: &'static str, alerts: Vec<FeedAlert>) {
        if self.feed_alerts.get(city) == Some(&alerts) {
            return;
        }
        self.feed_alerts.insert(city, alerts);
        self.rebuild_alerts();
    }

    fn rebuild_alerts(&mut self) {
        let now = Utc::now().timestamp();
        self.alerts = Arc::new(Alerts::new(&self.feed_alerts, &self.network.timetable, now));
        self.panel_reset_dirty = true;
    }

    fn update_trips(&mut self, city: &str, updates: Vec<TripUpdate>) {
        let now = Utc::now().timestamp();
        for update in updates {
            let Some((trip, is_canceled, predictions)) =
                realtime::match_trip(&self.network, city, update, now)
            else {
                continue;
            };
            let tracked = self.tracked.entry(trip).or_default();
            if tracked.is_canceled != is_canceled {
                self.panel_dirty_trips.insert(trip);
            }
            tracked.is_canceled = is_canceled;
            tracked.predictions = predictions;
            tracked.updated_at = tracked.updated_at.max(now);
        }
    }

    fn update_train(&mut self, train: Train) {
        let Some(matched) = trains::match_train(&self.network, train) else {
            return;
        };
        let now = Utc::now().timestamp();
        let stop_times = self.network.timetable.stop_times(matched.trip);
        let tracked = self.tracked.entry(matched.trip).or_default();
        let before_passed = tracked.passed_count();
        let before_canceled = tracked.is_canceled;
        let is_tracks_changed = tracked.tracks != matched.tracks;
        tracked.tracks = matched.tracks;
        tracked.apply_authoritative_stops(
            stop_times,
            matched.is_canceled,
            &matched.events,
            matched.predictions,
            now,
        );
        if tracked.passed_count() != before_passed
            || tracked.is_canceled != before_canceled
            || is_tracks_changed
        {
            self.panel_dirty_trips.insert(matched.trip);
        }
    }

    fn reset(&mut self, network: Arc<Network>) {
        self.network = network;
        self.rebuild_alerts();
        self.tracked.clear();
        self.panel_dirty_trips.clear();
        self.metro_trips.clear();
        self.trip_tiles_cache.clear();
        self.panel_seq += 1;
        self.panel_reset_dirty = true;
        self.numbers
            .retain(|_, number| self.vehicles.contains_key(number));
        for (&number, vehicle) in &mut self.vehicles {
            vehicle.trip = None;
            vehicle.stop_state = None;
            vehicle.located = None;
            if vehicle.info.trip.is_some()
                || vehicle.info.shape.is_some()
                || vehicle.info.status != Status::Running
            {
                vehicle.info.trip = None;
                vehicle.info.shape = None;
                vehicle.info.status = Status::Running;
                self.info_seq += 1;
                let json: Arc<str> = Arc::from(info_json(number, &vehicle.id, &vehicle.info));
                vehicle.info_version = self.info_seq;
                vehicle.info_json = json.clone();
                self.info_updates.push((
                    number,
                    VehicleMeta {
                        version: self.info_seq,
                        json,
                    },
                ));
                self.infos_dirty = true;
            }
        }
        self.panel_snapshot = Arc::new(PanelSnapshot {
            network: self.network.clone(),
            alerts: self.alerts.clone(),
            ..PanelSnapshot::default()
        });
    }

    fn join(&self) -> Joined {
        Joined {
            ticks: self.sender.subscribe(),
            panel_snapshot: self.panel_snapshot.clone(),
            regional_overview: self.regional_overview.clone(),
            wide_overview: self.wide_overview.clone(),
            vehicle_metas: self.vehicle_metas.clone(),
        }
    }

    fn snapshot(
        &self,
        ids: &[String],
        tiles: &[String],
    ) -> (Vec<Vec<u8>>, Vec<(u32, VehicleMeta)>) {
        let mut included = HashSet::new();
        let mut records = Vec::new();
        let mut metas = Vec::new();
        let mut push_vehicle = |number: u32, vehicle: &TrackedVehicle| {
            if !included.insert(number) {
                return;
            }
            if !vehicle.last_detail.is_empty() {
                records.push(vehicle.last_detail.clone());
            }
            metas.push((
                number,
                VehicleMeta {
                    version: vehicle.info_version,
                    json: vehicle.info_json.clone(),
                },
            ));
        };
        for id in ids {
            if let Some(&number) = self.numbers.get(id)
                && let Some(vehicle) = self.vehicles.get(&number)
            {
                push_vehicle(number, vehicle);
            }
        }
        if !tiles.is_empty() {
            let now = Instant::now();
            let wanted_tiles: HashSet<&str> = tiles.iter().map(String::as_str).collect();
            for (&number, vehicle) in &self.vehicles {
                if !is_vehicle_fresh(vehicle, now, WIDE_OVERVIEW_FRESH) {
                    continue;
                }
                if wanted_tiles.contains(vehicle.detail_tile.as_str()) {
                    push_vehicle(number, vehicle);
                }
            }
        }
        (pack(DETAIL_KIND, records.into_iter()), metas)
    }

    fn build_panel_snapshot(&mut self) -> Arc<PanelSnapshot> {
        let mut vehicles_by_trip: HashMap<TripIndex, &String> = HashMap::new();
        let mut vehicle_trips: HashMap<String, TripIndex> = HashMap::new();
        for vehicle in self.vehicles.values() {
            let Some(trip) = vehicle.trip else {
                continue;
            };
            let id = vehicles_by_trip.entry(trip).or_insert(&vehicle.id);
            *id = (*id).min(&vehicle.id);
            vehicle_trips.insert(vehicle.id.clone(), trip);
        }
        let now = Utc::now().timestamp();
        let timetable = &self.network.timetable;
        let prev = &self.panel_snapshot;
        let mut live_trips: HashMap<TripIndex, Arc<LiveTrip>> =
            HashMap::with_capacity(self.tracked.len());
        let mut trip_versions: HashMap<TripIndex, u64> =
            HashMap::with_capacity(self.tracked.len());
        let mut tile_versions = prev.tile_versions.clone();

        for (&trip, tracked) in &self.tracked {
            let vehicle = vehicles_by_trip.get(&trip).map(|id| (*id).clone());
            let live = timetable.live_trip(trip, tracked, vehicle, now);
            let is_unchanged = prev
                .live_trips
                .get(&trip)
                .is_some_and(|old| **old == live);
            if is_unchanged {
                live_trips.insert(trip, prev.live_trips[&trip].clone());
                trip_versions.insert(trip, prev.trip_versions.get(&trip).copied().unwrap_or(0));
            } else {
                self.panel_seq += 1;
                let seq = self.panel_seq;
                live_trips.insert(trip, Arc::new(live));
                trip_versions.insert(trip, seq);
                let trip_tiles = self.trip_tiles_cache.entry(trip).or_insert_with(|| {
                    let mut list: Vec<(u32, u32)> = timetable
                        .stop_positions(trip)
                        .map(|[lon, lat]| tiles::tile_of(TRIP_TILE_ZOOM, lon, lat))
                        .collect();
                    list.sort_unstable();
                    list.dedup();
                    list
                });
                for &tile in trip_tiles.iter() {
                    tile_versions.insert(tile, seq);
                }
            }
        }
        for &old_trip in prev.live_trips.keys() {
            if !live_trips.contains_key(&old_trip) {
                self.panel_seq += 1;
                let seq = self.panel_seq;
                if let Some(trip_tiles) = self.trip_tiles_cache.remove(&old_trip) {
                    for tile in trip_tiles {
                        tile_versions.insert(tile, seq);
                    }
                }
            }
        }
        Arc::new(PanelSnapshot {
            network: self.network.clone(),
            live_trips,
            tile_versions,
            trip_versions,
            vehicle_trips,
            alerts: self.alerts.clone(),
        })
    }

    fn apply_dirty_panel_snapshot(&mut self) -> Option<Arc<PanelSnapshot>> {
        if self.panel_dirty_trips.is_empty() {
            return None;
        }
        let dirty: Vec<TripIndex> = self.panel_dirty_trips.drain().collect();
        let mut vehicles_by_trip: HashMap<TripIndex, &String> = HashMap::new();
        let mut vehicle_trips: HashMap<String, TripIndex> =
            HashMap::with_capacity(self.vehicles.len());
        for vehicle in self.vehicles.values() {
            let Some(trip) = vehicle.trip else {
                continue;
            };
            vehicle_trips.insert(vehicle.id.clone(), trip);
            let id = vehicles_by_trip.entry(trip).or_insert(&vehicle.id);
            *id = (*id).min(&vehicle.id);
        }
        let now = Utc::now().timestamp();
        let timetable = &self.network.timetable;
        let prev = &self.panel_snapshot;
        let mut live_trips = prev.live_trips.clone();
        let mut trip_versions = prev.trip_versions.clone();
        let mut tile_versions = prev.tile_versions.clone();
        let vehicles_changed = vehicle_trips != prev.vehicle_trips;
        let mut any_changed = vehicles_changed;

        for trip in dirty {
            let Some(tracked) = self.tracked.get(&trip) else {
                continue;
            };
            let vehicle = vehicles_by_trip.get(&trip).map(|id| (*id).clone());
            let live = timetable.live_trip(trip, tracked, vehicle, now);
            let is_unchanged = prev
                .live_trips
                .get(&trip)
                .is_some_and(|old| **old == live);
            if is_unchanged {
                continue;
            }
            any_changed = true;
            self.panel_seq += 1;
            let seq = self.panel_seq;
            live_trips.insert(trip, Arc::new(live));
            trip_versions.insert(trip, seq);
            let trip_tiles = self.trip_tiles_cache.entry(trip).or_insert_with(|| {
                let mut list: Vec<(u32, u32)> = timetable
                    .stop_positions(trip)
                    .map(|[lon, lat]| tiles::tile_of(TRIP_TILE_ZOOM, lon, lat))
                    .collect();
                list.sort_unstable();
                list.dedup();
                list
            });
            for &tile in trip_tiles.iter() {
                tile_versions.insert(tile, seq);
            }
        }
        if !any_changed {
            return None;
        }
        Some(Arc::new(PanelSnapshot {
            network: self.network.clone(),
            live_trips,
            tile_versions,
            trip_versions,
            vehicle_trips,
            alerts: self.alerts.clone(),
        }))
    }

    fn advance(&mut self) {
        self.tick += 1;
        let now = Instant::now();
        let before_count = self.vehicles.len();
        self.vehicles.retain(|_, vehicle| {
            let keep = now - vehicle.seen_at < VEHICLE_KEEP;
            if !keep
                && let Some(trip) = vehicle.trip
            {
                self.panel_dirty_trips.insert(trip);
            }
            keep
        });
        if self.vehicles.len() != before_count {
            self.infos_dirty = true;
        }
        if self.tick % ALERT_CHECK_TICKS == 0 && self.alerts.is_outdated(Utc::now().timestamp()) {
            self.rebuild_alerts();
        }
        if self.tick % FORGET_TICKS == 0 {
            let cutoff = Utc::now().timestamp() - TRIP_KEEP_SECONDS;
            self.tracked.retain(|_, trip| trip.updated_at >= cutoff);
            self.metro_trips
                .retain(|_, number| self.vehicles.contains_key(number));
        }

        let regional_updated = self.tick % REGIONAL_OVERVIEW_TICKS == 0;
        if regional_updated {
            self.regional_overview = Arc::new(build_regional_overview(&self.vehicles, now));
        }
        let wide_updated =
            self.tick == REGIONAL_OVERVIEW_TICKS || self.tick % WIDE_OVERVIEW_TICKS == 0;
        if wide_updated {
            self.wide_overview = Arc::new(build_wide_overview(&self.vehicles, now));
        }

        let panel_updated = if self.panel_reset_dirty || self.tick % TRIP_TICKS == 0 {
            self.panel_reset_dirty = false;
            self.panel_dirty_trips.clear();
            self.panel_snapshot = self.build_panel_snapshot();
            true
        } else if let Some(snapshot) = self.apply_dirty_panel_snapshot() {
            self.panel_snapshot = snapshot;
            true
        } else {
            false
        };

        if self.infos_dirty {
            self.infos_dirty = false;
            self.vehicle_metas = Arc::new(
                self.vehicles
                    .iter()
                    .map(|(&number, vehicle)| {
                        (
                            number,
                            VehicleMeta {
                                version: vehicle.info_version,
                                json: vehicle.info_json.clone(),
                            },
                        )
                    })
                    .collect(),
            );
        }

        let info_updates = std::mem::take(&mut self.info_updates);
        let tick = Tick {
            info_updates,
            vehicle_metas: self.vehicle_metas.clone(),
            regional_updated,
            wide_updated,
            panel_updated,
            regional_overview: self.regional_overview.clone(),
            wide_overview: self.wide_overview.clone(),
            details: std::mem::take(&mut self.details)
                .into_iter()
                .map(|(tile, records)| (tile, pack(DETAIL_KIND, records.into_iter())))
                .collect(),
            vehicle_details: std::mem::take(&mut self.vehicle_details),
            panel_snapshot: self.panel_snapshot.clone(),
        };
        let _ = self.sender.send(Arc::new(tick));
    }
}

fn overview_record(number: u32, vehicle: &TrackedVehicle) -> Vec<u8> {
    let mut record = Vec::with_capacity(24);
    record.extend(number.to_le_bytes());
    record.extend(((vehicle.lat * 1e7).round() as i32).to_le_bytes());
    record.extend(((vehicle.lon * 1e7).round() as i32).to_le_bytes());
    record.extend((vehicle.time as u32).to_le_bytes());
    let distance = vehicle.located.as_ref().map(|located| located.distance);
    for value in [distance, vehicle.speed] {
        record.extend((value.unwrap_or(f64::NAN) as f32).to_le_bytes());
    }
    record
}

fn is_vehicle_fresh(vehicle: &TrackedVehicle, now: Instant, default_fresh: Duration) -> bool {
    let limit = if vehicle.info.mode == "train" {
        TRAIN_FRESH
    } else {
        default_fresh
    };
    now.saturating_duration_since(vehicle.seen_at) < limit
}

fn build_regional_overview(
    vehicles: &HashMap<u32, TrackedVehicle>,
    now: Instant,
) -> TileRecords {
    let mut by_tile = TileRecords::new();
    for (number, vehicle) in vehicles {
        if !is_vehicle_fresh(vehicle, now, OVERVIEW_FRESH) {
            continue;
        }
        by_tile
            .entry(tile_of(REGIONAL_OVERVIEW_ZOOM, vehicle.lon, vehicle.lat))
            .or_default()
            .extend(overview_record(*number, vehicle));
    }
    by_tile
}

fn build_wide_overview(vehicles: &HashMap<u32, TrackedVehicle>, now: Instant) -> TileRecords {
    let cells_per_world =
        WIDE_TILE_PIXELS * 2f64.powi(WIDE_OVERVIEW_ZOOM as i32) / WIDE_CELL_PIXELS;
    let mut best: HashMap<(u64, u64, &str), (u32, &TrackedVehicle)> = HashMap::new();
    for (number, vehicle) in vehicles {
        if !is_vehicle_fresh(vehicle, now, WIDE_OVERVIEW_FRESH) {
            continue;
        }
        let (wx, wy) = tiles::world_of(vehicle.lon, vehicle.lat);
        let cell = (
            (wx * cells_per_world).max(0.0).floor() as u64,
            (wy * cells_per_world).max(0.0).floor() as u64,
            vehicle.info.mode.as_str(),
        );
        best.entry(cell)
            .and_modify(|current| {
                if *number < current.0 {
                    *current = (*number, vehicle);
                }
            })
            .or_insert((*number, vehicle));
    }
    let mut by_tile = TileRecords::new();
    for (number, vehicle) in best.into_values() {
        by_tile
            .entry(tile_of(WIDE_OVERVIEW_ZOOM, vehicle.lon, vehicle.lat))
            .or_default()
            .extend(overview_record(number, vehicle));
    }
    by_tile
}

fn info_json(number: u32, id: &str, info: &Info) -> String {
    serde_json::to_string(&(number, id, &info.mode, &info.route, &info.shape, &info.trip, info.status)).unwrap()
}

fn collect_infos(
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

fn vehicles_json_line(infos: &[Arc<str>]) -> String {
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

fn panel_watch_key(panel: &WantedPanel, snapshot: &PanelSnapshot, now: i64) -> u64 {
    let mut hasher = DefaultHasher::new();
    (Arc::as_ptr(&snapshot.network) as usize).hash(&mut hasher);
    (Arc::as_ptr(&snapshot.alerts) as usize).hash(&mut hasher);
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
                    snapshot.tile_versions.get(&(x, y)).copied().unwrap_or(0).hash(&mut hasher);
                }
            }
        }
        WantedPanel::Stop { id, key } => {
            1u8.hash(&mut hasher);
            id.hash(&mut hasher);
            key.hash(&mut hasher);
            (now / PANEL_TIME_BUCKET_SECONDS).hash(&mut hasher);
            for tile in snapshot.network.timetable.stop_tiles(id, TRIP_TILE_ZOOM) {
                snapshot.tile_versions.get(&tile).copied().unwrap_or(0).hash(&mut hasher);
            }
        }
        WantedPanel::Trip { id, key } => {
            2u8.hash(&mut hasher);
            id.hash(&mut hasher);
            key.hash(&mut hasher);
            (now / PANEL_TIME_BUCKET_SECONDS).hash(&mut hasher);
            if let Some(trip_idx) = snapshot.network.timetable.trip_index(id) {
                snapshot.trip_versions.get(&trip_idx).copied().unwrap_or(0).hash(&mut hasher);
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
                snapshot.trip_versions.get(&trip_idx).copied().unwrap_or(0).hash(&mut hasher);
            }
        }
    }
    hasher.finish()
}

fn render_panel(
    panel: &WantedPanel,
    snapshot: &PanelSnapshot,
    now: i64,
) -> (u64, String) {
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
            let value = timetable.stop_panel(id, &snapshot.live_trips, now).map(|mut value| {
                value.alerts = snapshot.alerts.matching(None, None, &timetable.panel_stops(id));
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
            value: timetable.trip_index(id).map(|trip| trip_panel(snapshot, trip, now)),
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
    payload.alerts = snapshot
        .alerts
        .matching(Some(trip), Some(timetable.trip_route_id(trip)), &stops);
    payload
}

async fn serve_shape_batch(
    mut send: SendStream,
    recv: RecvStream,
    network: watch::Receiver<Arc<Network>>,
) -> anyhow::Result<()> {
    let mut request = Vec::new();
    tokio::time::timeout(
        SHAPE_READ_TIMEOUT,
        recv.take(MAX_SHAPE_REQUEST_BYTES as u64)
            .read_to_end(&mut request),
    )
    .await
    .map_err(|_| anyhow::anyhow!("shape batch read timed out"))??;
    let text = std::str::from_utf8(&request)?;
    let out = {
        let net = network.borrow().clone();
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for key in text
            .lines()
            .filter(|line| !line.is_empty())
            .take(MAX_SHAPE_BATCH_KEYS)
        {
            if !seen.insert(key) {
                continue;
            }
            let Some(bytes) = net.delta_shapes.get(key) else {
                continue;
            };
            let key_bytes = key.as_bytes();
            let Ok(key_len) = u16::try_from(key_bytes.len()) else {
                continue;
            };
            out.extend(key_len.to_le_bytes());
            out.extend(key_bytes);
            out.extend((bytes.len() as u32).to_le_bytes());
            out.extend(bytes);
        }
        out
    };
    tokio::time::timeout(STREAM_IO_TIMEOUT, async {
        send.write_all(&out).await?;
        send.finish().await?;
        Ok::<(), anyhow::Error>(())
    })
    .await
    .map_err(|_| anyhow::anyhow!("shape batch write timed out"))??;
    Ok(())
}

async fn read_bounded_line(
    reader: &mut BufReader<RecvStream>,
    max_bytes: usize,
) -> anyhow::Result<Option<String>> {
    let mut buf = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            return Ok(Some(String::from_utf8(buf)?));
        }
        if let Some(newline) = available.iter().position(|&b| b == b'\n') {
            let take = newline;
            if buf.len() + take > max_bytes {
                anyhow::bail!("control line exceeds limit");
            }
            buf.extend_from_slice(&available[..take]);
            reader.consume(newline + 1);
            if buf.last() == Some(&b'\r') {
                buf.pop();
            }
            return Ok(Some(String::from_utf8(buf)?));
        }
        if buf.len() + available.len() > max_bytes {
            anyhow::bail!("control line exceeds limit");
        }
        let len = available.len();
        buf.extend_from_slice(available);
        reader.consume(len);
    }
}

async fn send_changed_alerts(
    stream: &mut SendStream,
    sent: &mut Arc<Alerts>,
    alerts: &Arc<Alerts>,
) -> anyhow::Result<()> {
    if !Arc::ptr_eq(sent, alerts) {
        *sent = alerts.clone();
        write_control_line(stream, alerts.line.as_bytes()).await?;
    }
    Ok(())
}

async fn write_control_line(stream: &mut SendStream, bytes: &[u8]) -> anyhow::Result<()> {
    tokio::time::timeout(STREAM_IO_TIMEOUT, stream.write_all(bytes))
        .await
        .map_err(|_| anyhow::anyhow!("control stream write timed out"))??;
    Ok(())
}

struct OverviewRound {
    infos: Vec<Arc<str>>,
    records: Vec<u8>,
}

impl OverviewRound {
    fn new(kind: u8) -> Self {
        Self {
            infos: Vec::new(),
            records: vec![kind],
        }
    }

    fn add(&mut self, records: &[u8], metas: &VehicleMetas, known: &mut HashMap<u32, u64>) {
        collect_infos(records, OVERVIEW_RECORD_BYTES, metas, known, &mut self.infos);
        self.records.extend_from_slice(records);
    }

    async fn send(&self, connection: &Connection) -> anyhow::Result<()> {
        if self.records.len() <= 1 {
            return Ok(());
        }
        tokio::time::timeout(STREAM_IO_TIMEOUT, async {
            let mut send = connection.open_uni().await?.await?;
            send.write_all(vehicles_json_line(&self.infos).as_bytes()).await?;
            send.write_all(&self.records).await?;
            send.finish().await?;
            anyhow::Ok(())
        })
        .await
        .map_err(|_| anyhow::anyhow!("overview stream write timed out"))?
    }
}

fn send_datagram_safe(connection: &Connection, datagram: &[u8]) -> anyhow::Result<()> {
    let max_size = connection.max_datagram_size().unwrap_or(MAX_DATAGRAM_BYTES);
    if datagram.len() <= max_size {
        return match connection.send_datagram(datagram) {
            Ok(()) | Err(SendDatagramError::TooLarge) | Err(SendDatagramError::UnsupportedByPeer) => {
                Ok(())
            }
            Err(error) => Err(error.into()),
        };
    }
    if datagram.len() <= 1 {
        return Ok(());
    }
    let kind = datagram[0];
    let max_records = max_size.saturating_sub(1) / DETAIL_RECORD_BYTES;
    if max_records == 0 {
        return Ok(());
    }
    let chunk_bytes = max_records * DETAIL_RECORD_BYTES;
    for chunk in datagram[1..].chunks(chunk_bytes) {
        let mut piece = Vec::with_capacity(1 + chunk.len());
        piece.push(kind);
        piece.extend_from_slice(chunk);
        match connection.send_datagram(&piece) {
            Ok(()) | Err(SendDatagramError::TooLarge) | Err(SendDatagramError::UnsupportedByPeer) => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

fn pack(kind: u8, records: impl Iterator<Item = Vec<u8>>) -> Vec<Vec<u8>> {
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

fn tile_of(zoom: u8, lon: f64, lat: f64) -> String {
    let (x, y) = tiles::tile_of(zoom, lon, lat);
    format!("{zoom}/{x}/{y}")
}

fn meters_between(a: [f64; 2], b: [f64; 2]) -> f64 {
    ((a[0] - b[0]) * b[1].to_radians().cos()).hypot(a[1] - b[1]) * METERS_PER_DEGREE
}

pub async fn run(
    mut network: watch::Receiver<Arc<Network>>,
    mut inputs: mpsc::UnboundedReceiver<Input>,
) {
    let initial_network = network.borrow_and_update().clone();
    let initial_panel = Arc::new(PanelSnapshot {
        network: initial_network.clone(),
        ..PanelSnapshot::default()
    });
    let mut live = Live {
        network: initial_network,
        tracked: HashMap::new(),
        numbers: HashMap::new(),
        next_number: 0,
        metro_trips: HashMap::new(),
        vehicles: HashMap::new(),
        info_seq: 0,
        infos_dirty: false,
        info_updates: Vec::new(),
        vehicle_metas: Arc::default(),
        details: HashMap::new(),
        vehicle_details: HashMap::new(),
        regional_overview: Arc::default(),
        wide_overview: Arc::default(),
        panel_seq: 0,
        panel_reset_dirty: false,
        panel_dirty_trips: HashSet::new(),
        trip_tiles_cache: HashMap::new(),
        feed_alerts: BTreeMap::new(),
        alerts: initial_panel.alerts.clone(),
        panel_snapshot: initial_panel,
        tick: 0,
        sender: broadcast::channel(QUEUED_TICKS).0,
    };
    let mut interval = tokio::time::interval(TICK_INTERVAL);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut network_open = true;
    loop {
        tokio::select! {
            biased;
            changed = network.changed(), if network_open => match changed {
                Ok(()) => {
                    let next = network.borrow_and_update().clone();
                    if !Arc::ptr_eq(&live.network, &next) {
                        live.reset(next);
                    }
                }
                Err(_) => network_open = false,
            },
            input = inputs.recv() => match input {
                None => break,
                Some(Input::Vehicle(vehicle)) => live.see(vehicle),
                Some(Input::StopEvent {
                    city,
                    trip,
                    stop_id,
                    kind,
                    time,
                    infer_skipped,
                }) => live.record_stop_event(city, trip, stop_id, kind, time, infer_skipped),
                Some(Input::TripUpdates { city, updates }) => live.update_trips(city, updates),
                Some(Input::Alerts { city, alerts }) => live.update_alerts(city, alerts),
                Some(Input::TrainUpdate(train)) => live.update_train(train),
                Some(Input::TrainSnapshot(trains)) => {
                    for train in trains {
                        live.update_train(train);
                    }
                }
                Some(Input::TrainLocation(location)) => {
                    if let Some(vehicle) = trains::to_vehicle(&live.network, location) {
                        live.see(vehicle);
                    }
                }
                Some(Input::Reset(next)) => {
                    if !Arc::ptr_eq(&live.network, &next) {
                        live.reset(next);
                    }
                }
                Some(Input::Join(reply)) => {
                    let _ = reply.send(live.join());
                }
                Some(Input::Snapshot { ids, tiles, reply }) => {
                    let _ = reply.send(live.snapshot(&ids, &tiles));
                }
            },
            _ = interval.tick() => live.advance(),
        }
    }
}

async fn join(inputs: &mpsc::UnboundedSender<Input>) -> anyhow::Result<Joined> {
    let (reply, joined) = oneshot::channel();
    inputs.send(Input::Join(reply))?;
    Ok(joined.await?)
}

async fn snapshot(
    inputs: &mpsc::UnboundedSender<Input>,
    ids: Vec<String>,
    tiles: Vec<String>,
) -> anyhow::Result<(Vec<Vec<u8>>, Vec<(u32, VehicleMeta)>)> {
    let (reply, snapshot) = oneshot::channel();
    inputs.send(Input::Snapshot { ids, tiles, reply })?;
    Ok(snapshot.await?)
}

pub async fn serve(
    connection: Connection,
    inputs: mpsc::UnboundedSender<Input>,
    network: watch::Receiver<Arc<Network>>,
) -> anyhow::Result<()> {
    let (mut stream, requests) = tokio::time::timeout(STREAM_IO_TIMEOUT, connection.accept_bi())
        .await
        .map_err(|_| anyhow::anyhow!("control stream accept timed out"))??;
    let mut requests = BufReader::new(requests);
    let shape_limit = Arc::new(Semaphore::new(MAX_CONCURRENT_SHAPE_STREAMS));
    let Joined {
        mut ticks,
        mut panel_snapshot,
        mut regional_overview,
        mut wide_overview,
        mut vehicle_metas,
    } = join(&inputs).await?;
    let mut wanted = Wanted::default();
    let mut known_infos: HashMap<u32, u64> = HashMap::new();
    let mut has_sent_vehicles = false;
    let mut last_panel_watch: Option<u64> = None;
    let mut last_panel_hash: Option<u64> = None;
    let mut tick_count: u64 = 0;
    let mut sent_alerts = panel_snapshot.alerts.clone();
    write_control_line(&mut stream, sent_alerts.line.as_bytes()).await?;

    loop {
        tokio::select! {
            bi = connection.accept_bi() => {
                let (send, recv) = bi?;
                let Ok(permit) = shape_limit.clone().try_acquire_owned() else {
                    continue;
                };
                let net = network.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    let _ = serve_shape_batch(send, recv, net).await;
                });
            }
            request = read_bounded_line(&mut requests, MAX_WANTED_LINE_BYTES) => {
                let Some(request) = request? else {
                    return Ok(());
                };
                let mut request: Wanted = serde_json::from_str(&request)?;
                request.validate()?;
                let panel_changed = request.panel != wanted.panel;

                let mut pending_infos: Vec<Arc<str>> = Vec::new();
                let mut regional = OverviewRound::new(OVERVIEW_KIND);
                let mut wide = OverviewRound::new(WIDE_OVERVIEW_KIND);
                if request.overview.contains(WIDE_WILDCARD)
                    && !wanted.overview.contains(WIDE_WILDCARD)
                {
                    for records in wide_overview.values() {
                        wide.add(records, &vehicle_metas, &mut known_infos);
                    }
                }
                for tile in request.overview.difference(&wanted.overview) {
                    if let Some(records) = regional_overview.get(tile) {
                        regional.add(records, &vehicle_metas, &mut known_infos);
                    }
                    if let Some(records) = wide_overview.get(tile) {
                        wide.add(records, &vehicle_metas, &mut known_infos);
                    }
                }

                let added_vehicles: Vec<String> = request
                    .vehicles
                    .difference(&wanted.vehicles)
                    .cloned()
                    .collect();
                let added_tiles: Vec<String> = request
                    .tiles
                    .difference(&wanted.tiles)
                    .cloned()
                    .collect();
                let snapshot_datagrams = if !added_vehicles.is_empty() || !added_tiles.is_empty() {
                    let (datagrams, metas) = snapshot(&inputs, added_vehicles, added_tiles).await?;
                    for (number, meta) in metas {
                        if known_infos.get(&number).copied().unwrap_or(0) < meta.version {
                            known_infos.insert(number, meta.version);
                            pending_infos.push(meta.json);
                        }
                    }
                    datagrams
                } else {
                    Vec::new()
                };

                if !pending_infos.is_empty() || !has_sent_vehicles {
                    has_sent_vehicles = true;
                    let vehicles_line = vehicles_json_line(&pending_infos);
                    write_control_line(&mut stream, vehicles_line.as_bytes()).await?;
                }
                regional.send(&connection).await?;
                wide.send(&connection).await?;
                for datagram in &snapshot_datagrams {
                    send_datagram_safe(&connection, datagram)?;
                }
                wanted = request;
                if panel_changed {
                    last_panel_watch = None;
                    last_panel_hash = None;
                    if let Some(panel) = &wanted.panel {
                        let now = Utc::now().timestamp();
                        let watch = panel_watch_key(panel, &panel_snapshot, now);
                        let (hash, line) = render_panel(panel, &panel_snapshot, now);
                        last_panel_watch = Some(watch);
                        last_panel_hash = Some(hash);
                        write_control_line(&mut stream, line.as_bytes()).await?;
                    }
                }
            }
            tick = ticks.recv() => {
                let tick = match tick {
                    Ok(tick) => tick,
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        let joined = join(&inputs).await?;
                        known_infos.retain(|number, _| joined.vehicle_metas.contains_key(number));
                        let mut pending_infos: Vec<Arc<str>> = Vec::new();
                        for (&number, version) in &mut known_infos {
                            if let Some(meta) = joined.vehicle_metas.get(&number)
                                && *version < meta.version
                            {
                                *version = meta.version;
                                pending_infos.push(meta.json.clone());
                            }
                        }
                        let mut regional = OverviewRound::new(OVERVIEW_KIND);
                        let mut wide = OverviewRound::new(WIDE_OVERVIEW_KIND);
                        if wanted.overview.contains(WIDE_WILDCARD) {
                            for records in joined.wide_overview.values() {
                                wide.add(records, &joined.vehicle_metas, &mut known_infos);
                            }
                        }
                        for tile in &wanted.overview {
                            if let Some(records) = joined.regional_overview.get(tile) {
                                regional.add(records, &joined.vehicle_metas, &mut known_infos);
                            }
                            if let Some(records) = joined.wide_overview.get(tile) {
                                wide.add(records, &joined.vehicle_metas, &mut known_infos);
                            }
                        }
                        if !pending_infos.is_empty() {
                            let vehicles_line = vehicles_json_line(&pending_infos);
                            write_control_line(&mut stream, vehicles_line.as_bytes()).await?;
                        }
                        regional.send(&connection).await?;
                        wide.send(&connection).await?;
                        (
                            ticks,
                            panel_snapshot,
                            regional_overview,
                            wide_overview,
                            vehicle_metas,
                        ) = (
                            joined.ticks,
                            joined.panel_snapshot,
                            joined.regional_overview,
                            joined.wide_overview,
                            joined.vehicle_metas,
                        );
                        send_changed_alerts(&mut stream, &mut sent_alerts, &panel_snapshot.alerts).await?;
                        if let Some(panel) = &wanted.panel {
                            let now = Utc::now().timestamp();
                            let watch = panel_watch_key(panel, &panel_snapshot, now);
                            if last_panel_watch != Some(watch) {
                                last_panel_watch = Some(watch);
                                let (hash, line) = render_panel(panel, &panel_snapshot, now);
                                if last_panel_hash != Some(hash) {
                                    last_panel_hash = Some(hash);
                                    write_control_line(&mut stream, line.as_bytes()).await?;
                                }
                            }
                        }
                        continue;
                    }
                    Err(error) => return Err(error.into()),
                };

                let mut pending_infos: Vec<Arc<str>> = Vec::new();
                for (number, meta) in &tick.info_updates {
                    if let Some(version) = known_infos.get_mut(number)
                        && *version < meta.version
                    {
                        *version = meta.version;
                        pending_infos.push(meta.json.clone());
                    }
                }

                let mut regional = OverviewRound::new(OVERVIEW_KIND);
                if tick.regional_updated {
                    for tile in &wanted.overview {
                        if let Some(records) = tick.regional_overview.get(tile) {
                            regional.add(records, &tick.vehicle_metas, &mut known_infos);
                        }
                    }
                }
                let mut wide = OverviewRound::new(WIDE_OVERVIEW_KIND);
                if tick.wide_updated {
                    if wanted.overview.contains(WIDE_WILDCARD) {
                        for records in tick.wide_overview.values() {
                            wide.add(records, &tick.vehicle_metas, &mut known_infos);
                        }
                    } else {
                        for tile in &wanted.overview {
                            if let Some(records) = tick.wide_overview.get(tile) {
                                wide.add(records, &tick.vehicle_metas, &mut known_infos);
                            }
                        }
                    }
                }
                let mut outgoing_refs: Vec<&[u8]> = Vec::new();
                for tile in &wanted.tiles {
                    for datagram in tick.details.get(tile).into_iter().flatten() {
                        collect_infos(
                            &datagram[1..],
                            DETAIL_RECORD_BYTES,
                            &tick.vehicle_metas,
                            &mut known_infos,
                            &mut pending_infos,
                        );
                        outgoing_refs.push(datagram.as_slice());
                    }
                }
                let extra_datagrams = if !wanted.vehicles.is_empty() {
                    let extra = wanted.vehicles.iter().filter_map(|id| {
                        let (tile, record) = tick.vehicle_details.get(id)?;
                        (!wanted.tiles.contains(tile)).then(|| record.clone())
                    });
                    let packed = pack(DETAIL_KIND, extra);
                    for datagram in &packed {
                        collect_infos(
                            &datagram[1..],
                            DETAIL_RECORD_BYTES,
                            &tick.vehicle_metas,
                            &mut known_infos,
                            &mut pending_infos,
                        );
                    }
                    packed
                } else {
                    Vec::new()
                };

                if !pending_infos.is_empty() {
                    let vehicles_line = vehicles_json_line(&pending_infos);
                    write_control_line(&mut stream, vehicles_line.as_bytes()).await?;
                }
                regional.send(&connection).await?;
                wide.send(&connection).await?;
                for datagram in outgoing_refs {
                    send_datagram_safe(&connection, datagram)?;
                }
                for datagram in &extra_datagrams {
                    send_datagram_safe(&connection, datagram)?;
                }

                panel_snapshot = tick.panel_snapshot.clone();
                send_changed_alerts(&mut stream, &mut sent_alerts, &panel_snapshot.alerts).await?;
                regional_overview = tick.regional_overview.clone();
                wide_overview = tick.wide_overview.clone();
                vehicle_metas = tick.vehicle_metas.clone();

                if tick.panel_updated
                    && let Some(panel) = &wanted.panel
                {
                    let now = Utc::now().timestamp();
                    let watch = panel_watch_key(panel, &panel_snapshot, now);
                    if last_panel_watch != Some(watch) {
                        last_panel_watch = Some(watch);
                        let (hash, line) = render_panel(panel, &panel_snapshot, now);
                        if last_panel_hash != Some(hash) {
                            last_panel_hash = Some(hash);
                            write_control_line(&mut stream, line.as_bytes()).await?;
                        }
                    }
                }

                tick_count += 1;
                if tick_count % FORGET_TICKS == 0 {
                    known_infos.retain(|number, _| vehicle_metas.contains_key(number));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_vehicle(id: &str, mode: &str, lon: f64, lat: f64, seen_at: Instant) -> TrackedVehicle {
        let info = Info {
            mode: mode.to_string(),
            route: "1".to_string(),
            shape: None,
            trip: None,
            status: Status::Running,
        };
        let json: Arc<str> = Arc::from(info_json(0, id, &info));
        TrackedVehicle {
            id: id.to_string(),
            info,
            info_version: 1,
            info_json: json,
            detail_tile: tile_of(TILE_ZOOM, lon, lat),
            trip: None,
            stop_state: None,
            located: None,
            lon,
            lat,
            speed: Some(10.0),
            time: 1_700_000_000,
            seen_at,
            last_detail: Vec::new(),
        }
    }

    fn decoded_numbers(records: &[u8]) -> Vec<u32> {
        records
            .chunks_exact(OVERVIEW_RECORD_BYTES)
            .map(|chunk| u32::from_le_bytes(chunk[0..4].try_into().unwrap()))
            .collect()
    }

    #[test]
    fn regional_overview_groups_by_tile_and_skips_stale() {
        let now = Instant::now();
        let mut vehicles = HashMap::new();
        vehicles.insert(1, test_vehicle("oulu:1", "bus", 25.47, 65.01, now));
        vehicles.insert(2, test_vehicle("hsl:1", "bus", 24.94, 60.17, now));
        vehicles.insert(
            3,
            test_vehicle("hsl:stale", "bus", 24.94, 60.17, now - OVERVIEW_FRESH),
        );

        let regional = build_regional_overview(&vehicles, now);
        let oulu_tile = tile_of(REGIONAL_OVERVIEW_ZOOM, 25.47, 65.01);
        let helsinki_tile = tile_of(REGIONAL_OVERVIEW_ZOOM, 24.94, 60.17);
        assert_ne!(oulu_tile, helsinki_tile);
        assert_eq!(decoded_numbers(&regional[&oulu_tile]), vec![1]);
        assert_eq!(decoded_numbers(&regional[&helsinki_tile]), vec![2]);
    }

    #[test]
    fn wide_overview_thins_per_cell_and_mode_deterministically() {
        let now = Instant::now();
        let mut vehicles = HashMap::new();
        // Two buses in the exact same cell in central Helsinki -> lowest number (5) wins.
        vehicles.insert(12, test_vehicle("hsl:12", "bus", 24.941, 60.171, now));
        vehicles.insert(5, test_vehicle("hsl:5", "bus", 24.942, 60.171, now));
        // A train in the exact same cell -> preserved because thinning is per (cell, mode).
        vehicles.insert(20, test_vehicle("vr:20", "train", 24.941, 60.171, now));
        // Another bus far away in Oulu -> preserved in its own tile/cell.
        vehicles.insert(30, test_vehicle("oulu:30", "bus", 25.47, 65.01, now));

        let wide = build_wide_overview(&vehicles, now);
        let helsinki_tile = tile_of(WIDE_OVERVIEW_ZOOM, 24.941, 60.171);
        let oulu_tile = tile_of(WIDE_OVERVIEW_ZOOM, 25.47, 65.01);
        let mut helsinki_numbers = decoded_numbers(&wide[&helsinki_tile]);
        helsinki_numbers.sort_unstable();
        assert_eq!(helsinki_numbers, vec![5, 20]);
        assert_eq!(decoded_numbers(&wide[&oulu_tile]), vec![30]);
    }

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
}
