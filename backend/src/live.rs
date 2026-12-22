use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use chrono::Utc;
use opentelemetry::KeyValue;
use tokio::io::{AsyncReadExt, BufReader};
use tokio::sync::{Semaphore, broadcast, mpsc, oneshot, watch};
use wtransport::error::SendDatagramError;
use wtransport::{Connection, RecvStream, SendStream};

use crate::alerts::{Alerts, FeedAlert};
use crate::feeds::{Vehicle, VehicleStopStatus};
use crate::gtfs::{Located, Network};
use crate::metrics::METRICS;
use crate::protocol::{
    DETAIL_KIND, DETAIL_RECORD_BYTES, Info, MAX_DATAGRAM_BYTES, MAX_WANTED_LINE_BYTES,
    METERS_PER_DEGREE, OVERVIEW_KIND, OVERVIEW_RECORD_BYTES, PanelSnapshot, REGIONAL_OVERVIEW_ZOOM,
    RateLimiter, SnapshotPayload, Status, TILE_ZOOM, TRIP_TILE_ZOOM, VehicleMeta, VehicleMetas,
    WIDE_OVERVIEW_KIND, WIDE_OVERVIEW_ZOOM, WIDE_WILDCARD, Wanted, collect_infos,
    collect_infos_staged, detail_record, info_json, overview_record, pack, panel_watch_key,
    read_bounded_line, render_panel, tile_of, vehicles_json_line,
};
use crate::realtime::{self, TripDescriptor, TripUpdate};
use crate::tiles;
use crate::timetable::{LiveTrip, TripIndex};
use crate::tracker::{Observation, StopEvent, StopEventKind, TrackedTrip};
use crate::trains::{self, Train, TrainLocation};

const TICK_INTERVAL: Duration = Duration::from_millis(100);
const TRIP_TICKS: u64 = 10;
const REGIONAL_OVERVIEW_TICKS: u64 = 25;
const WIDE_OVERVIEW_TICKS: u64 = 80;
const FORGET_TICKS: u64 = 600;
const ALERT_CHECK_TICKS: u64 = 100;
const WIDE_TILE_PIXELS: f64 = 512.0;
const WIDE_CELL_PIXELS: f64 = 4.0;
const MAX_SHAPE_BATCH_KEYS: usize = 64;
const MAX_SHAPE_REQUEST_BYTES: usize = 16 * 1024;
const MAX_CONCURRENT_SHAPE_STREAMS: usize = 8;
const STREAM_IO_TIMEOUT: Duration = Duration::from_secs(15);
const SHAPE_READ_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_FUTURE_VEHICLE_SECONDS: i64 = 5 * 60;
const MAX_STALE_VEHICLE_SECONDS: i64 = 2 * 60;
const QUEUED_TICKS: usize = 32;
const VEHICLE_KEEP: Duration = Duration::from_secs(2 * 60);
const OVERVIEW_FRESH: Duration = Duration::from_secs(30);
const COUPLED_METERS: f64 = 500.0;
const WIDE_OVERVIEW_FRESH: Duration = Duration::from_secs(45);
const METRO_FRESH: Duration = Duration::from_secs(30);
const TRAIN_FRESH: Duration = Duration::from_secs(90);
const TRIP_KEEP_SECONDS: i64 = 30 * 60;
const OFF_ROUTE_METERS: f64 = 100.0;
const SHOW_BEFORE_START_SECONDS: i64 = 5 * 60;
const START_WAIT_METERS: f64 = 200.0;
const EARLY_DEPARTURE_METERS: f64 = 2000.0;
const ENDED_AFTER_SECONDS: i64 = 2 * 60;
const HIDE_ENDED_AFTER_SECONDS: i64 = 5 * 60;
const MAX_TRANSITION_GAP_SECONDS: i64 = 30;
const WANTED_RATE_BURST: f64 = 25.0;
const WANTED_RATE_PER_SEC: f64 = 12.0;

pub enum Input {
    Vehicle(Vehicle),
    Vehicles(Vec<Vehicle>),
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
    Join(oneshot::Sender<Joined>),
}

type TileDatagrams = HashMap<String, Vec<Vec<u8>>>;
type TileRecords = HashMap<String, Vec<u8>>;

struct DetailEntry {
    id: String,
    mode: String,
    detail_tile: String,
    seen_at: Instant,
    last_detail: Vec<u8>,
    meta: VehicleMeta,
}

struct ChangedTrip {
    trip: TripIndex,
    live: Arc<LiveTrip>,
    seq: u64,
    tiles: Vec<(u32, u32)>,
}

struct RemovedTrip {
    trip: TripIndex,
    seq: u64,
    tiles: Vec<(u32, u32)>,
}

#[derive(Default)]
struct DetailIndex {
    entries: HashMap<u32, DetailEntry>,
    by_id: HashMap<String, u32>,
    by_tile: HashMap<String, HashSet<u32>>,
}

impl DetailIndex {
    fn upsert(&mut self, number: u32, entry: DetailEntry) {
        if let Some(prev) = self.entries.get(&number) {
            if prev.detail_tile != entry.detail_tile
                && let Some(tile_set) = self.by_tile.get_mut(&prev.detail_tile)
            {
                tile_set.remove(&number);
                if tile_set.is_empty() {
                    self.by_tile.remove(&prev.detail_tile);
                }
            }
            if prev.id != entry.id {
                self.by_id.remove(&prev.id);
            }
        }
        self.by_id.insert(entry.id.clone(), number);
        self.by_tile
            .entry(entry.detail_tile.clone())
            .or_default()
            .insert(number);
        self.entries.insert(number, entry);
    }

    fn remove(&mut self, number: u32) {
        if let Some(removed) = self.entries.remove(&number) {
            if self.by_id.get(&removed.id) == Some(&number) {
                self.by_id.remove(&removed.id);
            }
            if let Some(tile_set) = self.by_tile.get_mut(&removed.detail_tile) {
                tile_set.remove(&number);
                if tile_set.is_empty() {
                    self.by_tile.remove(&removed.detail_tile);
                }
            }
        }
    }

    fn snapshot(&self, ids: &[String], tiles: &[String]) -> SnapshotPayload {
        let mut included = HashSet::new();
        let mut records = Vec::new();
        let mut metas = Vec::new();
        let mut push_entry = |number: u32, entry: &DetailEntry| {
            if !included.insert(number) {
                return;
            }
            if !entry.last_detail.is_empty() {
                records.push(entry.last_detail.clone());
            }
            metas.push((number, entry.meta.clone()));
        };
        for id in ids {
            if let Some(&number) = self.by_id.get(id)
                && let Some(entry) = self.entries.get(&number)
            {
                push_entry(number, entry);
            }
        }
        if !tiles.is_empty() {
            let now = Instant::now();
            for tile in tiles {
                let Some(numbers) = self.by_tile.get(tile) else {
                    continue;
                };
                for &number in numbers {
                    let Some(entry) = self.entries.get(&number) else {
                        continue;
                    };
                    if !is_mode_fresh(&entry.mode, entry.seen_at, now, OVERVIEW_FRESH) {
                        continue;
                    }
                    push_entry(number, entry);
                }
            }
        }
        (pack(DETAIL_KIND, records.into_iter()), metas)
    }
}

pub struct Joined {
    ticks: broadcast::Receiver<Arc<Tick>>,
    panel_state: Arc<RwLock<PanelSnapshot>>,
    detail_index: Arc<RwLock<DetailIndex>>,
    alerts: Arc<Alerts>,
    regional_overview: Arc<TileRecords>,
    wide_overview: Arc<TileRecords>,
    vehicle_metas: Arc<VehicleMetas>,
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
    heading: Option<f64>,
    time: u64,
    seen_at: Instant,
    last_detail: Vec<u8>,
}

pub struct Tick {
    info_updates: Vec<(u32, VehicleMeta)>,
    vehicle_metas: Arc<VehicleMetas>,
    regional_updated: bool,
    wide_updated: bool,
    panel_updated: bool,
    alerts: Arc<Alerts>,
    regional_overview: Arc<TileRecords>,
    wide_overview: Arc<TileRecords>,
    details: TileDatagrams,
    vehicle_details: HashMap<String, (String, Vec<u8>)>,
}

struct Live {
    network: Arc<Network>,
    tracked: HashMap<TripIndex, TrackedTrip>,
    numbers: HashMap<String, u32>,
    next_number: u32,
    vehicles: HashMap<u32, TrackedVehicle>,
    detail_dirty_upserts: HashSet<u32>,
    detail_dirty_removals: Vec<u32>,
    detail_index: Arc<RwLock<DetailIndex>>,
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
    panel_state: Arc<RwLock<PanelSnapshot>>,
    feed_alerts: BTreeMap<&'static str, Vec<FeedAlert>>,
    alerts: Arc<Alerts>,
    vehicle_counts: HashMap<(String, String, &'static str), u64>,
    tick: u64,
    sender: broadcast::Sender<Arc<Tick>>,
    unmatched: mpsc::UnboundedSender<String>,
    unmatched_cities: HashSet<String>,
}

impl Live {
    fn remove_vehicle(&mut self, number: u32) {
        if let Some(removed) = self.vehicles.remove(&number) {
            self.vehicle_details.remove(&removed.id);
            self.detail_dirty_upserts.remove(&number);
            self.detail_dirty_removals.push(number);
            self.infos_dirty = true;
            if let Some(old_trip) = removed.trip {
                self.panel_dirty_trips.insert(old_trip);
            }
        }
    }

    fn see(&mut self, mut vehicle: Vehicle) {
        let is_valid_position = vehicle.lat.is_finite()
            && vehicle.lon.is_finite()
            && (-90.0..=90.0).contains(&vehicle.lat)
            && (-180.0..=180.0).contains(&vehicle.lon);
        if !is_valid_position {
            reject_position("invalid_position");
            return;
        }
        let Ok(vehicle_time) = i64::try_from(vehicle.time) else {
            reject_position("invalid_time");
            return;
        };
        let wall_now = Utc::now().timestamp();
        if vehicle_time > wall_now + MAX_FUTURE_VEHICLE_SECONDS {
            reject_position("future");
            return;
        }
        if vehicle_time < wall_now - MAX_STALE_VEHICLE_SECONDS {
            reject_position("stale");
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
            reject_position("out_of_order");
            return;
        }
        let mut vehicle_time = vehicle_time;
        let timetable = &self.network.timetable;
        let trip = vehicle
            .trip
            .as_ref()
            .and_then(|trip| timetable.find(&vehicle.city, trip, vehicle_time));
        if vehicle.route.is_empty() || vehicle.mode.is_empty() {
            let resolved = trip
                .map(|trip| timetable.trip_route_info(trip))
                .or_else(|| {
                    let route_id = vehicle.trip.as_ref()?.route_id.as_deref()?;
                    timetable.route_info(&vehicle.city, route_id)
                });
            if let Some((route, mode)) = resolved {
                if vehicle.route.is_empty() {
                    vehicle.route = route.to_string();
                }
                if vehicle.mode.is_empty() {
                    vehicle.mode = mode.as_str().to_string();
                }
            }
            if vehicle.mode.is_empty() {
                vehicle.mode = "bus".to_string();
            }
        }
        let has_trip_id = vehicle
            .trip
            .as_ref()
            .is_some_and(|trip| trip.trip_id.is_some());
        if trip.is_none() && has_trip_id && self.unmatched_cities.insert(vehicle.city.clone()) {
            METRICS
                .live_unmatched_reloads
                .add(1, &[KeyValue::new("city", vehicle.city.clone())]);
            let _ = self.unmatched.send(vehicle.city.clone());
        }
        let route_key = vehicle.trip.as_ref().and_then(|trip| {
            Some(format!(
                "{}:route:{}:{}",
                vehicle.city,
                trip.route_id.as_deref()?,
                trip.direction_id?
            ))
        });
        let pattern = trip.and_then(|trip| timetable.pattern(trip));
        let (mut located, trip_offset) = self.network.locate(
            pattern.map(|pattern| &pattern.shape),
            route_key.as_deref(),
            vehicle.lon,
            vehicle.lat,
            previous
                .filter(|previous| previous.trip == trip)
                .and_then(|previous| previous.located.as_ref()),
            &vehicle.mode,
        );
        if vehicle.is_dead_reckoned
            && located.is_none()
            && let Some(previous) = previous
            && previous.trip == trip
            && previous.located.is_some()
            && let Ok(previous_time) = i64::try_from(previous.time)
        {
            vehicle.lat = previous.lat;
            vehicle.lon = previous.lon;
            vehicle.time = previous.time;
            vehicle.speed = previous.speed;
            vehicle.heading = None;
            vehicle_time = previous_time;
            located = previous.located.clone();
        }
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
                    self.remove_vehicle(number);
                    return;
                }
            }
            if let Some(existing_tracked) = self.tracked.get(&trip)
                && existing_tracked.has_ended(stop_times)
                && existing_tracked
                    .expected_end(stop_times)
                    .is_some_and(|ends_at| now > ends_at + HIDE_ENDED_AFTER_SECONDS)
            {
                self.remove_vehicle(number);
                return;
            }
            if vehicle.mode == "metro" {
                let now_instant = Instant::now();
                let is_coupled_double = self.metro_trips.get(&trip).is_some_and(|&shown| {
                    shown != number
                        && self.vehicles.get(&shown).is_some_and(|other| {
                            other.trip == Some(trip)
                                && now_instant.saturating_duration_since(other.seen_at)
                                    < OVERVIEW_FRESH
                                && meters_between([other.lon, other.lat], [vehicle.lon, vehicle.lat])
                                    <= COUPLED_METERS
                        })
                });
                if is_coupled_double {
                    self.remove_vehicle(number);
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
                    self.remove_vehicle(number);
                    return;
                }
                let is_before_start = stop_times
                    .first()
                    .is_some_and(|first| now < first.departure());
                let is_off_route = !is_before_start
                    && located.is_none()
                    && trip_offset.is_some_and(|offset| offset > OFF_ROUTE_METERS);
                if has_ended || ends_at.is_some_and(|ends_at| now > ends_at + ENDED_AFTER_SECONDS) {
                    Status::Ended
                } else if is_off_route {
                    Status::OffRoute
                } else {
                    Status::Running
                }
            }
        };

        let (effective_is_at_stop, stop_distance) = if matches!(vehicle.mode.as_str(), "train" | "metro")
            && let (Some(trip), Some(pattern), Some(cur_dist)) = (trip, pattern, distance)
        {
            resolve_stop_target(
                self.tracked.get(&trip),
                &pattern.distances,
                cur_dist,
                vehicle.speed,
                vehicle.is_at_stop,
            )
        } else {
            (vehicle.is_at_stop, None)
        };

        let heading = vehicle
            .heading
            .filter(|h| h.is_finite())
            .or_else(|| located.as_ref().and_then(|loc| self.network.heading_at(loc)));

        let detail = detail_record(
            number,
            vehicle.is_door_open,
            effective_is_at_stop,
            vehicle.lat,
            vehicle.lon,
            vehicle.time,
            [
                vehicle.speed,
                heading,
                vehicle.acceleration,
                distance,
                stop_distance,
            ],
        );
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
                heading,
                time: vehicle.time,
                seen_at: Instant::now(),
                last_detail: detail,
            },
        );
        self.detail_dirty_upserts.insert(number);
    }

    fn record_stop_event(
        &mut self,
        city: &'static str,
        trip: TripDescriptor,
        stop_id: String,
        kind: StopEventKind,
        time: i64,
        infer_skipped: bool,
    ) {
        let record = |outcome: &'static str| {
            METRICS.live_stop_events.add(
                1,
                &[
                    KeyValue::new("city", city),
                    KeyValue::new("outcome", outcome),
                ],
            );
        };
        let timetable = &self.network.timetable;
        let Some(trip) = timetable.find(city, &trip, time) else {
            record("trip_not_found");
            return;
        };
        let Some(target) = timetable.stop_index(&format!("{city}:{stop_id}")) else {
            record("stop_not_found");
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
            record("position_not_found");
            return;
        };
        record("matched");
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
        METRICS
            .live_alerts
            .record(alerts.len() as u64, &[KeyValue::new("city", city)]);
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

    fn update_trips(&mut self, city: &'static str, updates: Vec<TripUpdate>) {
        let now = Utc::now().timestamp();
        let total = updates.len() as u64;
        let mut matched = 0;
        for update in updates {
            let Some((trip, is_canceled, predictions)) =
                realtime::match_trip(&self.network, city, update, now)
            else {
                continue;
            };
            matched += 1;
            let tracked = self.tracked.entry(trip).or_default();
            if tracked.is_canceled != is_canceled {
                self.panel_dirty_trips.insert(trip);
            }
            tracked.is_canceled = is_canceled;
            tracked.predictions = predictions;
            tracked.updated_at = tracked.updated_at.max(now);
        }
        METRICS.live_trip_updates.add(
            matched,
            &[KeyValue::new("city", city), KeyValue::new("is_matched", true)],
        );
        METRICS.live_trip_updates.add(
            total - matched,
            &[KeyValue::new("city", city), KeyValue::new("is_matched", false)],
        );
    }

    fn update_train(&mut self, train: Train) {
        let Some(matched) = trains::match_train(&self.network, train) else {
            METRICS
                .live_train_updates
                .add(1, &[KeyValue::new("is_matched", false)]);
            return;
        };
        METRICS
            .live_train_updates
            .add(1, &[KeyValue::new("is_matched", true)]);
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
        let previous = std::mem::replace(&mut self.network, network.clone());
        let translate = |trip: TripIndex| previous.timetable.same_trip_in(trip, &network.timetable);
        self.rebuild_alerts();
        self.tracked = std::mem::take(&mut self.tracked)
            .into_iter()
            .filter_map(|(trip, tracked)| Some((translate(trip)?, tracked)))
            .collect();
        self.metro_trips = std::mem::take(&mut self.metro_trips)
            .into_iter()
            .filter_map(|(trip, number)| Some((translate(trip)?, number)))
            .collect();
        self.unmatched_cities.clear();
        self.panel_dirty_trips.clear();
        self.trip_tiles_cache.clear();
        self.panel_seq += 1;
        self.panel_reset_dirty = true;
        self.numbers
            .retain(|_, number| self.vehicles.contains_key(number));
        for (&number, vehicle) in &mut self.vehicles {
            vehicle.trip = vehicle.trip.and_then(translate);
            vehicle.stop_state = vehicle.stop_state.and_then(|(trip, sequence, status, time)| {
                Some((translate(trip)?, sequence, status, time))
            });
            if vehicle.trip.is_some() {
                continue;
            }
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
                self.detail_dirty_upserts.insert(number);
            }
        }
        {
            let mut panel = self.panel_state.write().unwrap_or_else(|e| e.into_inner());
            *panel = PanelSnapshot {
                network: self.network.clone(),
                alerts: self.alerts.clone(),
                ..PanelSnapshot::default()
            };
        }
        self.update_panel_snapshot_full();
    }

    fn join(&self) -> Joined {
        Joined {
            ticks: self.sender.subscribe(),
            panel_state: self.panel_state.clone(),
            detail_index: self.detail_index.clone(),
            alerts: self.alerts.clone(),
            regional_overview: self.regional_overview.clone(),
            wide_overview: self.wide_overview.clone(),
            vehicle_metas: self.vehicle_metas.clone(),
        }
    }

    fn flush_detail_index(&mut self) {
        if self.detail_dirty_upserts.is_empty() && self.detail_dirty_removals.is_empty() {
            return;
        }
        let removals = std::mem::take(&mut self.detail_dirty_removals);
        let upserts: Vec<(u32, DetailEntry)> = self
            .detail_dirty_upserts
            .drain()
            .filter_map(|number| {
                let vehicle = self.vehicles.get(&number)?;
                Some((
                    number,
                    DetailEntry {
                        id: vehicle.id.clone(),
                        mode: vehicle.info.mode.clone(),
                        detail_tile: vehicle.detail_tile.clone(),
                        seen_at: vehicle.seen_at,
                        last_detail: vehicle.last_detail.clone(),
                        meta: VehicleMeta {
                            version: vehicle.info_version,
                            json: vehicle.info_json.clone(),
                        },
                    },
                ))
            })
            .collect();
        let mut index = self.detail_index.write().unwrap_or_else(|e| e.into_inner());
        for number in removals {
            if !self.vehicles.contains_key(&number) {
                index.remove(number);
            }
        }
        for (number, entry) in upserts {
            index.upsert(number, entry);
        }
    }

    fn update_panel_snapshot_full(&mut self) {
        let mut vehicles_by_trip: HashMap<TripIndex, &String> = HashMap::new();
        let mut vehicle_trips: HashMap<String, TripIndex> =
            HashMap::with_capacity(self.vehicles.len());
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

        let mut changed_trips: Vec<ChangedTrip> = Vec::new();
        let mut removed_trips: Vec<RemovedTrip> = Vec::new();
        let mut panel_seq = self.panel_seq;
        {
            let prev = self.panel_state.read().unwrap_or_else(|e| e.into_inner());
            for (&trip, tracked) in &self.tracked {
                let vehicle = vehicles_by_trip.get(&trip).map(|id| (*id).clone());
                let stop_times = timetable.stop_times(trip);
                if vehicle.is_none()
                    && tracked.has_ended(stop_times)
                    && let Some(old) = prev.live_trips.get(&trip)
                    && old.vehicle.is_none()
                    && old.passed_count >= stop_times.len()
                    && old.is_canceled == tracked.is_canceled
                    && old.tracks == tracked.tracks
                {
                    continue;
                }
                let live = timetable.live_trip(trip, tracked, vehicle, now);
                if prev.live_trips.get(&trip).is_some_and(|old| **old == live) {
                    continue;
                }
                panel_seq += 1;
                let trip_tiles = self
                    .trip_tiles_cache
                    .entry(trip)
                    .or_insert_with(|| {
                        let mut list: Vec<(u32, u32)> = timetable
                            .stop_positions(trip)
                            .map(|[lon, lat]| tiles::tile_of(TRIP_TILE_ZOOM, lon, lat))
                            .collect();
                        list.sort_unstable();
                        list.dedup();
                        list
                    })
                    .clone();
                changed_trips.push(ChangedTrip {
                    trip,
                    live: Arc::new(live),
                    seq: panel_seq,
                    tiles: trip_tiles,
                });
            }
            for &old_trip in prev.live_trips.keys() {
                if !self.tracked.contains_key(&old_trip) {
                    panel_seq += 1;
                    let trip_tiles = self
                        .trip_tiles_cache
                        .remove(&old_trip)
                        .unwrap_or_default();
                    removed_trips.push(RemovedTrip {
                        trip: old_trip,
                        seq: panel_seq,
                        tiles: trip_tiles,
                    });
                }
            }
        }
        self.panel_seq = panel_seq;

        let mut panel = self.panel_state.write().unwrap_or_else(|e| e.into_inner());
        panel.network = self.network.clone();
        panel.alerts = self.alerts.clone();
        panel.vehicle_trips = vehicle_trips;
        for change in changed_trips {
            panel.live_trips.insert(change.trip, change.live);
            panel.trip_versions.insert(change.trip, change.seq);
            for tile in change.tiles {
                panel.tile_versions.insert(tile, change.seq);
            }
        }
        for removed in removed_trips {
            panel.live_trips.remove(&removed.trip);
            panel.trip_versions.remove(&removed.trip);
            for tile in removed.tiles {
                panel.tile_versions.insert(tile, removed.seq);
            }
        }
    }

    fn apply_dirty_panel_snapshot(&mut self) -> bool {
        if self.panel_dirty_trips.is_empty() {
            return false;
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

        let mut changed_trips: Vec<ChangedTrip> = Vec::new();
        let mut panel_seq = self.panel_seq;
        let is_vehicles_changed;
        {
            let prev = self.panel_state.read().unwrap_or_else(|e| e.into_inner());
            is_vehicles_changed = vehicle_trips != prev.vehicle_trips;
            for trip in dirty {
                let Some(tracked) = self.tracked.get(&trip) else {
                    continue;
                };
                let vehicle = vehicles_by_trip.get(&trip).map(|id| (*id).clone());
                let live = timetable.live_trip(trip, tracked, vehicle, now);
                if prev.live_trips.get(&trip).is_some_and(|old| **old == live) {
                    continue;
                }
                panel_seq += 1;
                let trip_tiles = self
                    .trip_tiles_cache
                    .entry(trip)
                    .or_insert_with(|| {
                        let mut list: Vec<(u32, u32)> = timetable
                            .stop_positions(trip)
                            .map(|[lon, lat]| tiles::tile_of(TRIP_TILE_ZOOM, lon, lat))
                            .collect();
                        list.sort_unstable();
                        list.dedup();
                        list
                    })
                    .clone();
                changed_trips.push(ChangedTrip {
                    trip,
                    live: Arc::new(live),
                    seq: panel_seq,
                    tiles: trip_tiles,
                });
            }
        }
        if !is_vehicles_changed && changed_trips.is_empty() {
            return false;
        }
        self.panel_seq = panel_seq;

        let mut panel = self.panel_state.write().unwrap_or_else(|e| e.into_inner());
        panel.vehicle_trips = vehicle_trips;
        for change in changed_trips {
            panel.live_trips.insert(change.trip, change.live);
            panel.trip_versions.insert(change.trip, change.seq);
            for tile in change.tiles {
                panel.tile_versions.insert(tile, change.seq);
            }
        }
        true
    }

    fn record_counts(&mut self) {
        for count in self.vehicle_counts.values_mut() {
            *count = 0;
        }
        for vehicle in self.vehicles.values() {
            let city = vehicle.id.split(':').next().unwrap_or_default();
            let status = match (vehicle.trip, &vehicle.info.status) {
                (None, _) => "unmatched",
                (Some(_), Status::Running) => "running",
                (Some(_), Status::OffRoute) => "off_route",
                (Some(_), Status::Ended) => "ended",
            };
            *self
                .vehicle_counts
                .entry((city.to_owned(), vehicle.info.mode.clone(), status))
                .or_default() += 1;
        }
        for ((city, mode, status), &count) in &self.vehicle_counts {
            METRICS.live_vehicles.record(
                count,
                &[
                    KeyValue::new("city", city.clone()),
                    KeyValue::new("mode", mode.clone()),
                    KeyValue::new("status", *status),
                ],
            );
        }
        METRICS.live_trips.record(self.tracked.len() as u64, &[]);
    }

    fn advance(&mut self) {
        self.tick += 1;
        let now = Instant::now();
        let before_count = self.vehicles.len();
        self.vehicles.retain(|&number, vehicle| {
            let keep = now.saturating_duration_since(vehicle.seen_at) < VEHICLE_KEEP;
            if !keep {
                self.detail_dirty_upserts.remove(&number);
                self.detail_dirty_removals.push(number);
                if let Some(trip) = vehicle.trip {
                    self.panel_dirty_trips.insert(trip);
                }
            }
            keep
        });
        if self.vehicles.len() != before_count {
            self.infos_dirty = true;
        }
        self.flush_detail_index();
        if self.tick.is_multiple_of(ALERT_CHECK_TICKS)
            && self.alerts.is_outdated(Utc::now().timestamp())
        {
            self.rebuild_alerts();
        }
        if self.tick.is_multiple_of(FORGET_TICKS) {
            let cutoff = Utc::now().timestamp() - TRIP_KEEP_SECONDS;
            self.tracked.retain(|_, trip| trip.updated_at >= cutoff);
            self.metro_trips
                .retain(|_, number| self.vehicles.contains_key(number));
            self.numbers
                .retain(|_, number| self.vehicles.contains_key(number));
        }

        let regional_updated = self.tick.is_multiple_of(REGIONAL_OVERVIEW_TICKS);
        if regional_updated {
            self.regional_overview = Arc::new(build_regional_overview(&self.vehicles, now));
            self.record_counts();
        }
        let wide_updated =
            self.tick == REGIONAL_OVERVIEW_TICKS || self.tick.is_multiple_of(WIDE_OVERVIEW_TICKS);
        if wide_updated {
            self.wide_overview = Arc::new(build_wide_overview(&self.vehicles, now));
        }

        let panel_updated = if self.panel_reset_dirty || self.tick.is_multiple_of(TRIP_TICKS) {
            self.panel_reset_dirty = false;
            self.panel_dirty_trips.clear();
            self.update_panel_snapshot_full();
            METRICS
                .live_panel_rebuilds
                .add(1, &[KeyValue::new("kind", "full")]);
            true
        } else if self.apply_dirty_panel_snapshot() {
            METRICS
                .live_panel_rebuilds
                .add(1, &[KeyValue::new("kind", "incremental")]);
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
            alerts: self.alerts.clone(),
            regional_overview: self.regional_overview.clone(),
            wide_overview: self.wide_overview.clone(),
            details: std::mem::take(&mut self.details)
                .into_iter()
                .map(|(tile, records)| (tile, pack(DETAIL_KIND, records.into_iter())))
                .collect(),
            vehicle_details: std::mem::take(&mut self.vehicle_details),
        };
        let _ = self.sender.send(Arc::new(tick));
    }
}

fn resolve_stop_target(
    tracked_trip: Option<&TrackedTrip>,
    pattern_distances: &[f64],
    cur_dist: f64,
    speed: Option<f64>,
    is_at_stop: Option<bool>,
) -> (Option<bool>, Option<f64>) {
    let start_pos = tracked_trip.map_or(0, |t| t.passed_count());
    for (pos, &target_dist) in pattern_distances.iter().enumerate().skip(start_pos) {
        if tracked_trip.is_some_and(|t| t.is_skipped(pos)) {
            continue;
        }
        if tracked_trip.is_some_and(|t| t.is_arrived_at(pos)) {
            let is_near_and_slow =
                (cur_dist - target_dist).abs() <= 150.0 && speed.is_none_or(|s| s < 2.0);
            if is_near_and_slow {
                return (Some(true), Some(target_dist));
            }
            if target_dist < cur_dist - 20.0 {
                continue;
            }
        }
        if target_dist >= cur_dist - 20.0 {
            return (is_at_stop, Some(target_dist));
        }
    }
    (is_at_stop, None)
}

fn reject_position(reason: &'static str) {
    METRICS
        .live_rejected_positions
        .add(1, &[KeyValue::new("reason", reason)]);
}
fn is_mode_fresh(mode: &str, seen_at: Instant, now: Instant, default_fresh: Duration) -> bool {
    let limit = match mode {
        "train" => TRAIN_FRESH.max(default_fresh),
        "metro" => METRO_FRESH.max(default_fresh),
        _ => default_fresh,
    };
    now.saturating_duration_since(seen_at) < limit
}

fn is_vehicle_fresh(vehicle: &TrackedVehicle, now: Instant, default_fresh: Duration) -> bool {
    is_mode_fresh(&vehicle.info.mode, vehicle.seen_at, now, default_fresh)
}

fn build_regional_overview(
    vehicles: &HashMap<u32, TrackedVehicle>,
    now: Instant,
) -> TileRecords {
    let mut by_tile = TileRecords::new();
    for (&number, vehicle) in vehicles {
        if !is_vehicle_fresh(vehicle, now, OVERVIEW_FRESH) {
            continue;
        }
        let distance = vehicle.located.as_ref().map(|located| located.distance);
        by_tile
            .entry(tile_of(REGIONAL_OVERVIEW_ZOOM, vehicle.lon, vehicle.lat))
            .or_default()
            .extend(overview_record(
                number,
                vehicle.lat,
                vehicle.lon,
                vehicle.time,
                distance,
                vehicle.speed,
                vehicle.heading,
            ));
    }
    by_tile
}

fn build_wide_overview(vehicles: &HashMap<u32, TrackedVehicle>, now: Instant) -> TileRecords {
    let cells_per_world =
        WIDE_TILE_PIXELS * 2f64.powi(WIDE_OVERVIEW_ZOOM as i32) / WIDE_CELL_PIXELS;
    let mut best: HashMap<(u64, u64, &str), (u32, &TrackedVehicle)> = HashMap::new();
    for (&number, vehicle) in vehicles {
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
                if number < current.0 {
                    *current = (number, vehicle);
                }
            })
            .or_insert((number, vehicle));
    }
    let mut by_tile = TileRecords::new();
    for (number, vehicle) in best.into_values() {
        let distance = vehicle.located.as_ref().map(|located| located.distance);
        by_tile
            .entry(tile_of(WIDE_OVERVIEW_ZOOM, vehicle.lon, vehicle.lat))
            .or_default()
            .extend(overview_record(
                number,
                vehicle.lat,
                vehicle.lon,
                vehicle.time,
                distance,
                vehicle.speed,
                vehicle.heading,
            ));
    }
    by_tile
}

async fn serve_shape_batch(
    mut send: SendStream,
    recv: RecvStream,
    network: watch::Receiver<Arc<Network>>,
) -> anyhow::Result<()> {
    let mut request = Vec::new();
    tokio::time::timeout(
        SHAPE_READ_TIMEOUT,
        recv.take((MAX_SHAPE_REQUEST_BYTES + 1) as u64)
            .read_to_end(&mut request),
    )
    .await
    .map_err(|_| anyhow::anyhow!("shape batch read timed out"))??;
    if request.len() > MAX_SHAPE_REQUEST_BYTES {
        anyhow::bail!("shape batch request exceeds {MAX_SHAPE_REQUEST_BYTES} byte limit");
    }
    let text = std::str::from_utf8(&request)?;
    let (out, found, missing) = {
        let net = network.borrow().clone();
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        let mut found = 0u64;
        let mut missing = 0u64;
        for key in text
            .lines()
            .filter(|line| !line.is_empty())
            .take(MAX_SHAPE_BATCH_KEYS)
        {
            if !seen.insert(key) {
                continue;
            }
            let Some(bytes) = net.delta_shapes.get(key) else {
                missing += 1;
                continue;
            };
            let key_bytes = key.as_bytes();
            let Ok(key_len) = u16::try_from(key_bytes.len()) else {
                continue;
            };
            found += 1;
            out.extend(key_len.to_le_bytes());
            out.extend(key_bytes);
            out.extend((bytes.len() as u32).to_le_bytes());
            out.extend(bytes);
        }
        (out, found, missing)
    };
    if found > 0 {
        METRICS
            .client_shape_keys
            .add(found, &[KeyValue::new("outcome", "found")]);
    }
    if missing > 0 {
        METRICS
            .client_shape_keys
            .add(missing, &[KeyValue::new("outcome", "missing")]);
    }
    let out_bytes = out.len() as u64;
    tokio::time::timeout(STREAM_IO_TIMEOUT, async {
        send.write_all(&out).await?;
        send.finish().await?;
        METRICS
            .client_streams_sent
            .add(1, &[KeyValue::new("kind", "shapes")]);
        METRICS
            .client_bytes_sent
            .add(out_bytes, &[KeyValue::new("transport", "shapes")]);
        Ok::<(), anyhow::Error>(())
    })
    .await
    .map_err(|_| anyhow::anyhow!("shape batch write timed out"))??;
    Ok(())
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
    METRICS.client_bytes_sent.add(
        bytes.len() as u64,
        &[KeyValue::new("transport", "control")],
    );
    Ok(())
}

struct OverviewRound {
    infos: Vec<Arc<str>>,
    records: Vec<u8>,
    staged_known: HashMap<u32, u64>,
}

impl OverviewRound {
    fn new(kind: u8) -> Self {
        Self {
            infos: Vec::new(),
            records: vec![kind],
            staged_known: HashMap::new(),
        }
    }

    fn add(&mut self, records: &[u8], metas: &VehicleMetas, base_known: &HashMap<u32, u64>) {
        collect_infos_staged(
            records,
            OVERVIEW_RECORD_BYTES,
            metas,
            base_known,
            &mut self.staged_known,
            &mut self.infos,
        );
        self.records.extend_from_slice(records);
    }

    fn commit_known(self, known: &mut HashMap<u32, u64>) {
        for (number, version) in self.staged_known {
            known
                .entry(number)
                .and_modify(|existing| *existing = (*existing).max(version))
                .or_insert(version);
        }
    }

    async fn send(&self, connection: &Connection) -> anyhow::Result<()> {
        if self.records.len() <= 1 {
            return Ok(());
        }
        let infos_line = vehicles_json_line(&self.infos);
        let bytes = (infos_line.len() + self.records.len()) as u64;
        tokio::time::timeout(STREAM_IO_TIMEOUT, async {
            let mut send = connection.open_uni().await?.await?;
            send.write_all(infos_line.as_bytes()).await?;
            send.write_all(&self.records).await?;
            send.finish().await?;
            METRICS
                .client_streams_sent
                .add(1, &[KeyValue::new("kind", "overview")]);
            METRICS
                .client_bytes_sent
                .add(bytes, &[KeyValue::new("transport", "overview")]);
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
            Ok(()) => {
                METRICS.client_datagrams_sent.add(1, &[]);
                METRICS.client_bytes_sent.add(
                    datagram.len() as u64,
                    &[KeyValue::new("transport", "datagram")],
                );
                Ok(())
            }
            Err(SendDatagramError::TooLarge) | Err(SendDatagramError::UnsupportedByPeer) => Ok(()),
            Err(error) => Err(error.into()),
        };
    }
    if datagram.len() <= 1 {
        return Ok(());
    }
    let kind = datagram[0];
    debug_assert_eq!(kind, DETAIL_KIND);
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
            Ok(()) => {
                METRICS.client_datagrams_sent.add(1, &[]);
                METRICS.client_bytes_sent.add(
                    piece.len() as u64,
                    &[KeyValue::new("transport", "datagram")],
                );
            }
            Err(SendDatagramError::TooLarge) | Err(SendDatagramError::UnsupportedByPeer) => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

fn meters_between(a: [f64; 2], b: [f64; 2]) -> f64 {
    ((a[0] - b[0]) * b[1].to_radians().cos()).hypot(a[1] - b[1]) * METERS_PER_DEGREE
}

pub async fn run(
    mut network: watch::Receiver<Arc<Network>>,
    mut inputs: mpsc::UnboundedReceiver<Input>,
    unmatched: mpsc::UnboundedSender<String>,
) {
    let initial_network = network.borrow_and_update().clone();
    let initial_alerts = Arc::new(Alerts::default());
    let initial_panel = Arc::new(RwLock::new(PanelSnapshot {
        network: initial_network.clone(),
        alerts: initial_alerts.clone(),
        ..PanelSnapshot::default()
    }));
    let mut live = Live {
        network: initial_network,
        tracked: HashMap::new(),
        numbers: HashMap::new(),
        next_number: 0,
        metro_trips: HashMap::new(),
        vehicles: HashMap::new(),
        detail_dirty_upserts: HashSet::new(),
        detail_dirty_removals: Vec::new(),
        detail_index: Arc::new(RwLock::new(DetailIndex::default())),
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
        alerts: initial_alerts,
        panel_state: initial_panel,
        vehicle_counts: HashMap::new(),
        tick: 0,
        sender: broadcast::channel(QUEUED_TICKS).0,
        unmatched,
        unmatched_cities: HashSet::new(),
    };
    let mut interval = tokio::time::interval(TICK_INTERVAL);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut network_open = true;
    loop {
        // Fair select (not biased) guarantees 100ms ticks cannot be starved by input bursts.
        tokio::select! {
            changed = network.changed(), if network_open => match changed {
                Ok(()) => {
                    let next = network.borrow_and_update().clone();
                    if next.generation != live.network.generation {
                        live.reset(next);
                    }
                }
                Err(_) => network_open = false,
            },
            _ = interval.tick() => {
                let started_at = Instant::now();
                live.advance();
                METRICS
                    .live_advance_duration
                    .record(started_at.elapsed().as_secs_f64(), &[]);
                METRICS.live_queue_length.record(inputs.len() as u64, &[]);
            }
            input = inputs.recv() => match input {
                None => break,
                Some(Input::Vehicle(vehicle)) => live.see(vehicle),
                Some(Input::Vehicles(vehicles)) => {
                    for vehicle in vehicles {
                        live.see(vehicle);
                    }
                }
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
                Some(Input::Join(reply)) => {
                    let _ = reply.send(live.join());
                }
            },
        }
    }
}

async fn join(inputs: &mpsc::UnboundedSender<Input>) -> anyhow::Result<Joined> {
    let (reply, joined) = oneshot::channel();
    inputs.send(Input::Join(reply))?;
    Ok(joined.await?)
}

fn render_panel_if_changed(
    panel: &crate::protocol::WantedPanel,
    panel_state: &RwLock<PanelSnapshot>,
    last_watch: &mut Option<u64>,
    last_hash: &mut Option<u64>,
    is_forced: bool,
) -> Option<String> {
    let now = Utc::now().timestamp();
    let snapshot = panel_state.read().unwrap_or_else(|e| e.into_inner());
    let watch = panel_watch_key(panel, &snapshot, now);
    if !is_forced && *last_watch == Some(watch) {
        return None;
    }
    *last_watch = Some(watch);
    let (hash, line) = render_panel(panel, &snapshot, now);
    if !is_forced && *last_hash == Some(hash) {
        return None;
    }
    *last_hash = Some(hash);
    Some(line)
}

pub async fn serve(
    connection: Connection,
    inputs: mpsc::UnboundedSender<Input>,
    network: watch::Receiver<Arc<Network>>,
    mut feeds: watch::Receiver<Arc<str>>,
) -> anyhow::Result<()> {
    let (mut stream, requests) = tokio::time::timeout(STREAM_IO_TIMEOUT, connection.accept_bi())
        .await
        .map_err(|_| anyhow::anyhow!("control stream accept timed out"))??;
    let mut requests = BufReader::new(requests);
    let mut line_buf = Vec::new();
    let mut wanted_limiter = RateLimiter::new(WANTED_RATE_BURST, WANTED_RATE_PER_SEC);
    let shape_limit = Arc::new(Semaphore::new(MAX_CONCURRENT_SHAPE_STREAMS));
    let Joined {
        mut ticks,
        panel_state,
        detail_index,
        alerts: initial_alerts,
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
    let mut sent_alerts = initial_alerts;
    write_control_line(&mut stream, sent_alerts.line.as_bytes()).await?;
    let initial_feeds = feeds.borrow_and_update().clone();
    write_control_line(&mut stream, initial_feeds.as_bytes()).await?;
    let mut is_feeds_open = true;

    loop {
        tokio::select! {
            changed = feeds.changed(), if is_feeds_open => match changed {
                Ok(()) => {
                    let line = feeds.borrow_and_update().clone();
                    write_control_line(&mut stream, line.as_bytes()).await?;
                }
                Err(_) => is_feeds_open = false,
            },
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
            request = read_bounded_line(&mut requests, &mut line_buf, MAX_WANTED_LINE_BYTES) => {
                let Some(request) = request? else {
                    return Ok(());
                };
                if !wanted_limiter.allow(Instant::now()) {
                    tokio::time::sleep(wanted_limiter.wait_duration()).await;
                    let _ = wanted_limiter.allow(Instant::now());
                }
                let mut request: Wanted = serde_json::from_str(&request)?;
                request.validate()?;
                let panel_changed = request.panel != wanted.panel;

                let mut pending_infos: Vec<Arc<str>> = Vec::new();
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
                    let (datagrams, metas) = {
                        let index = detail_index.read().unwrap_or_else(|e| e.into_inner());
                        index.snapshot(&added_vehicles, &added_tiles)
                    };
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

                let mut regional = OverviewRound::new(OVERVIEW_KIND);
                let mut wide = OverviewRound::new(WIDE_OVERVIEW_KIND);
                if request.overview.contains(WIDE_WILDCARD)
                    && !wanted.overview.contains(WIDE_WILDCARD)
                {
                    for records in wide_overview.values() {
                        wide.add(records, &vehicle_metas, &known_infos);
                    }
                }
                for tile in request.overview.difference(&wanted.overview) {
                    if let Some(records) = regional_overview.get(tile) {
                        regional.add(records, &vehicle_metas, &known_infos);
                    }
                    if let Some(records) = wide_overview.get(tile) {
                        wide.add(records, &vehicle_metas, &known_infos);
                    }
                }

                if !pending_infos.is_empty() || !has_sent_vehicles {
                    has_sent_vehicles = true;
                    let vehicles_line = vehicles_json_line(&pending_infos);
                    write_control_line(&mut stream, vehicles_line.as_bytes()).await?;
                }
                regional.send(&connection).await?;
                wide.send(&connection).await?;
                regional.commit_known(&mut known_infos);
                wide.commit_known(&mut known_infos);
                for datagram in &snapshot_datagrams {
                    send_datagram_safe(&connection, datagram)?;
                }
                wanted = request;
                if panel_changed {
                    last_panel_watch = None;
                    last_panel_hash = None;
                    if let Some(panel) = &wanted.panel
                        && let Some(line) = render_panel_if_changed(
                            panel,
                            &panel_state,
                            &mut last_panel_watch,
                            &mut last_panel_hash,
                            true,
                        )
                    {
                        write_control_line(&mut stream, line.as_bytes()).await?;
                    }
                }
            }
            tick = ticks.recv() => {
                let tick = match tick {
                    Ok(tick) => tick,
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        METRICS.client_lagged.add(1, &[]);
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
                                wide.add(records, &joined.vehicle_metas, &known_infos);
                            }
                        }
                        for tile in &wanted.overview {
                            if let Some(records) = joined.regional_overview.get(tile) {
                                regional.add(records, &joined.vehicle_metas, &known_infos);
                            }
                            if !wanted.overview.contains(WIDE_WILDCARD)
                                && let Some(records) = joined.wide_overview.get(tile)
                            {
                                wide.add(records, &joined.vehicle_metas, &known_infos);
                            }
                        }
                        if !pending_infos.is_empty() {
                            let vehicles_line = vehicles_json_line(&pending_infos);
                            write_control_line(&mut stream, vehicles_line.as_bytes()).await?;
                        }
                        regional.send(&connection).await?;
                        wide.send(&connection).await?;
                        regional.commit_known(&mut known_infos);
                        wide.commit_known(&mut known_infos);
                        (
                            ticks,
                            regional_overview,
                            wide_overview,
                            vehicle_metas,
                        ) = (
                            joined.ticks,
                            joined.regional_overview,
                            joined.wide_overview,
                            joined.vehicle_metas,
                        );
                        send_changed_alerts(&mut stream, &mut sent_alerts, &joined.alerts).await?;
                        if let Some(panel) = &wanted.panel
                            && let Some(line) = render_panel_if_changed(
                                panel,
                                &panel_state,
                                &mut last_panel_watch,
                                &mut last_panel_hash,
                                false,
                            )
                        {
                            write_control_line(&mut stream, line.as_bytes()).await?;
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

                let mut regional = OverviewRound::new(OVERVIEW_KIND);
                if tick.regional_updated {
                    for tile in &wanted.overview {
                        if let Some(records) = tick.regional_overview.get(tile) {
                            regional.add(records, &tick.vehicle_metas, &known_infos);
                        }
                    }
                }
                let mut wide = OverviewRound::new(WIDE_OVERVIEW_KIND);
                if tick.wide_updated {
                    if wanted.overview.contains(WIDE_WILDCARD) {
                        for records in tick.wide_overview.values() {
                            wide.add(records, &tick.vehicle_metas, &known_infos);
                        }
                    } else {
                        for tile in &wanted.overview {
                            if let Some(records) = tick.wide_overview.get(tile) {
                                wide.add(records, &tick.vehicle_metas, &known_infos);
                            }
                        }
                    }
                }

                if !pending_infos.is_empty() {
                    let vehicles_line = vehicles_json_line(&pending_infos);
                    write_control_line(&mut stream, vehicles_line.as_bytes()).await?;
                }
                regional.send(&connection).await?;
                wide.send(&connection).await?;
                regional.commit_known(&mut known_infos);
                wide.commit_known(&mut known_infos);
                for datagram in outgoing_refs {
                    send_datagram_safe(&connection, datagram)?;
                }
                for datagram in &extra_datagrams {
                    send_datagram_safe(&connection, datagram)?;
                }

                send_changed_alerts(&mut stream, &mut sent_alerts, &tick.alerts).await?;
                regional_overview = tick.regional_overview.clone();
                wide_overview = tick.wide_overview.clone();
                vehicle_metas = tick.vehicle_metas.clone();

                if tick.panel_updated
                    && let Some(panel) = &wanted.panel
                    && let Some(line) = render_panel_if_changed(
                        panel,
                        &panel_state,
                        &mut last_panel_watch,
                        &mut last_panel_hash,
                        false,
                    )
                {
                    write_control_line(&mut stream, line.as_bytes()).await?;
                }

                tick_count += 1;
                if tick_count.is_multiple_of(FORGET_TICKS) {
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
            heading: None,
            time: 1_700_000_000,
            seen_at,
            last_detail: Vec::new(),
        }
    }

    fn decoded_numbers(records: &[u8]) -> Vec<u32> {
        records
            .as_chunks::<OVERVIEW_RECORD_BYTES>()
            .0
            .iter()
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
        vehicles.insert(12, test_vehicle("hsl:12", "bus", 24.941, 60.171, now));
        vehicles.insert(5, test_vehicle("hsl:5", "bus", 24.942, 60.171, now));
        vehicles.insert(20, test_vehicle("vr:20", "train", 24.941, 60.171, now));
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
    fn detail_index_tracks_tile_moves_and_serves_tile_scoped_snapshots() {
        let now = Instant::now();
        let mut index = DetailIndex::default();
        let detail = detail_record(7, None, None, 60.17, 24.94, 1_700_000_000, [None; 5]);
        let meta = VehicleMeta {
            version: 1,
            json: Arc::from("[7,\"hsl:7\"]"),
        };
        index.upsert(
            7,
            DetailEntry {
                id: "hsl:7".into(),
                mode: "bus".into(),
                detail_tile: "10/583/296".into(),
                seen_at: now,
                last_detail: detail.clone(),
                meta: meta.clone(),
            },
        );
        index.upsert(
            7,
            DetailEntry {
                id: "hsl:7".into(),
                mode: "bus".into(),
                detail_tile: "10/584/296".into(),
                seen_at: now,
                last_detail: detail.clone(),
                meta: meta.clone(),
            },
        );
        let (old_dgrams, old_metas) = index.snapshot(&[], &["10/583/296".into()]);
        assert!(old_dgrams.is_empty());
        assert!(old_metas.is_empty());

        index.upsert(
            8,
            DetailEntry {
                id: "hsl:stale".into(),
                mode: "bus".into(),
                detail_tile: "10/584/296".into(),
                seen_at: now - OVERVIEW_FRESH,
                last_detail: detail,
                meta,
            },
        );
        let (new_dgrams, new_metas) = index.snapshot(&[], &["10/584/296".into()]);
        assert_eq!(new_dgrams.len(), 1);
        assert_eq!(new_metas.len(), 1);
        assert_eq!(new_metas[0].0, 7);

        index.remove(7);
        let (after_dgrams, after_metas) = index.snapshot(&["hsl:7".into()], &["10/584/296".into()]);
        assert!(after_dgrams.is_empty());
        assert!(after_metas.is_empty());
    }

    #[test]
    fn staged_overview_rounds_both_include_new_vehicle_info_before_commit() {
        let mut metas = VehicleMetas::new();
        metas.insert(
            42,
            VehicleMeta {
                version: 1,
                json: Arc::from("[42,\"hsl:42\"]"),
            },
        );
        let rec = overview_record(42, 60.17, 24.94, 1_700_000_000, None, None, None);
        let mut known = HashMap::new();

        let mut regional = OverviewRound::new(OVERVIEW_KIND);
        let mut wide = OverviewRound::new(WIDE_OVERVIEW_KIND);
        regional.add(&rec, &metas, &known);
        wide.add(&rec, &metas, &known);
        assert_eq!(regional.infos.len(), 1);
        assert_eq!(wide.infos.len(), 1);

        regional.commit_known(&mut known);
        wide.commit_known(&mut known);
        assert_eq!(known.get(&42), Some(&1));

        let mut regional_next = OverviewRound::new(OVERVIEW_KIND);
        regional_next.add(&rec, &metas, &known);
        assert!(regional_next.infos.is_empty());
    }

    #[test]
    fn resolve_stop_target_ignores_early_arrival_and_stale_departure_for_moving_trains() {
        use crate::timetable::StopTime;

        let stop_times = [
            StopTime::test(1, 1000, 1000, true),
            StopTime::test(2, 1300, 1360, true),
            StopTime::test(3, 1700, 1700, true),
        ];
        let distances = [0.0, 5000.0, 10_000.0];
        let mut tracked = TrackedTrip::default();
        tracked.apply_authoritative_stops(
            &stop_times,
            false,
            &[
                StopEvent {
                    position: 0,
                    kind: StopEventKind::Departed,
                    time: 1000,
                },
                StopEvent {
                    position: 1,
                    kind: StopEventKind::Arrived,
                    time: 1300,
                },
            ],
            vec![None; 3],
            1300,
        );

        assert_eq!(
            resolve_stop_target(Some(&tracked), &distances, 4500.0, Some(19.0), None),
            (None, Some(5000.0))
        );
        assert_eq!(
            resolve_stop_target(Some(&tracked), &distances, 4980.0, Some(0.0), None),
            (Some(true), Some(5000.0))
        );
        assert_eq!(
            resolve_stop_target(Some(&tracked), &distances, 5400.0, Some(21.0), None),
            (None, Some(10_000.0))
        );
    }
}
