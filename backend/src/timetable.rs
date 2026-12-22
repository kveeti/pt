use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::sync::Arc;

use anyhow::Context;
use chrono::{Datelike, NaiveDate, NaiveTime, TimeDelta, TimeZone};
use chrono_tz::Europe::Helsinki;
use serde::{Deserialize, Serialize};

use crate::alerts::AlertPayload;
use crate::gtfs::{
    BYTE_ORDER_MARK, Shape, Source, Stop, Trip, meters_between_coords, read_csv, split_side,
};
use crate::realtime::TripDescriptor;
use crate::tiles::{STOP_ZOOM, tile_of};
use crate::tracker::TrackedTrip;

const SERVICE_DAYS: [i64; 3] = [-1, 0, 1];
const HOUR_SECONDS: i64 = 60 * 60;
const RECENT_SECONDS: i64 = 60;
const DISPLAY_SNAP_SECONDS: i64 = 30;
const MAX_DELAY_SECONDS: i64 = 3 * 60 * 60;
const HISTORY_SECONDS: i64 = 10 * 60;
const LINE_DEPARTURE_COUNT: usize = 2;
const DEPARTURE_COUNT: usize = 20;
const PLACE_DEPARTURE_COUNT: usize = 40;
const PLACE_PASSED_LIMIT: usize = 10;
const AREA_LOOKAHEAD_SECONDS: i64 = 12 * 60 * 60;
const AREA_MAX_LINES: usize = 15;
pub const MAX_AREA_RADIUS_METERS: f64 = 2_000.0;
const METERS_PER_DEGREE: f64 = 111_320.0;
const CROSS_FEED_MERGE_RADIUS_METERS: f64 = 300.0;

#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct TripIndex(u32);

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct StopIndex(u32);

#[derive(Clone, Copy)]
struct PatternIndex(u32);

#[derive(Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Bus,
    Tram,
    Metro,
    Train,
    Ferry,
}

impl Mode {
    fn from_route_type(route_type: u16) -> Mode {
        match route_type {
            0 | 900..=999 => Mode::Tram,
            1 | 400..=499 => Mode::Metro,
            2 | 100..=199 => Mode::Train,
            4 | 1000..=1099 | 1200..=1299 => Mode::Ferry,
            _ => Mode::Bus,
        }
    }

    pub fn is_bus(&self) -> bool {
        *self == Mode::Bus
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Bus => "bus",
            Mode::Tram => "tram",
            Mode::Metro => "metro",
            Mode::Train => "train",
            Mode::Ferry => "ferry",
        }
    }

    pub fn priority(self) -> u8 {
        match self {
            Mode::Bus => 0,
            Mode::Tram => 1,
            Mode::Ferry => 2,
            Mode::Metro => 3,
            Mode::Train => 4,
        }
    }
}

struct PlaceInfo {
    name: String,
    lon: f64,
    lat: f64,
    stops: Vec<StopIndex>,
}

#[derive(Default)]
pub struct Timetable {
    trips: Vec<ScheduledTrip>,
    pub stops: Vec<Stop>,
    stop_indexes: HashMap<String, StopIndex>,
    places: HashMap<String, PlaceInfo>,
    tile_stops: HashMap<(u32, u32), Vec<StopIndex>>,
    trip_ids: HashMap<String, TripIndex>,
    train_trips: HashMap<(String, u32), TripIndex>,
    departures: Vec<Vec<(i64, TripIndex, u32)>>,
    start_keys: HashMap<String, Vec<TripIndex>>,
    routes: HashMap<String, (String, Mode)>,
    patterns: Vec<Pattern>,
}

struct ScheduledTrip {
    id: String,
    route: String,
    route_id: Arc<str>,
    mode: Mode,
    headsign: String,
    stop_times: Vec<StopTime>,
    pattern: Option<PatternIndex>,
}

pub struct StopTime {
    pub sequence: u32,
    stop: StopIndex,
    arrival: u32,
    departure: u32,
    pub is_timepoint: bool,
}

impl StopTime {
    #[cfg(test)]
    pub fn test(sequence: u32, arrival: u32, departure: u32, is_timepoint: bool) -> StopTime {
        StopTime {
            sequence,
            stop: StopIndex(0),
            arrival,
            departure,
            is_timepoint,
        }
    }

    pub fn stop(&self) -> StopIndex {
        self.stop
    }

    pub fn arrival(&self) -> i64 {
        self.arrival.into()
    }

    pub fn departure(&self) -> i64 {
        self.departure.into()
    }
}

pub struct Pattern {
    pub shape: String,
    pub distances: Vec<f64>,
}

#[derive(PartialEq)]
pub struct LiveTrip {
    pub vehicle: Option<String>,
    pub is_tracked: bool,
    pub is_canceled: bool,
    pub passed_count: usize,
    pub arrivals: Vec<Option<i64>>,
    pub departures: Vec<Option<i64>>,
    pub skipped: Vec<usize>,
    pub tracks: Vec<Option<String>>,
}

fn live_platform(live: Option<&Arc<LiveTrip>>, position: usize, stop: &Stop) -> Option<String> {
    live.and_then(|l| l.tracks.get(position).cloned().flatten())
        .or_else(|| stop.platform.clone())
}

fn live_departure_time(
    live: Option<&Arc<LiveTrip>>,
    position: usize,
    scheduled_arrival: i64,
    scheduled_departure: i64,
) -> Option<i64> {
    let live = live?;
    if let Some(departure) = live.departures.get(position).copied().flatten() {
        return Some(departure);
    }
    let arrival = live.arrivals.get(position).copied().flatten()?;
    if scheduled_departure > scheduled_arrival {
        Some(arrival.max(scheduled_departure))
    } else {
        Some(arrival)
    }
}

fn snap_display(time: i64) -> i64 {
    (time + DISPLAY_SNAP_SECONDS / 2).div_euclid(DISPLAY_SNAP_SECONDS) * DISPLAY_SNAP_SECONDS
}

fn platform_sort_key(stop: &Stop) -> (u8, &str, u32, &str) {
    match stop.platform.as_deref() {
        Some(p) => {
            let split = p.find(|c: char| c.is_ascii_digit()).unwrap_or(p.len());
            let prefix = &p[..split];
            let num = p[split..].parse::<u32>().unwrap_or(u32::MAX);
            (0, prefix, num, p)
        }
        None => (1, "", u32::MAX, stop.code.as_str()),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PanelDeparture {
    pub trip: String,
    pub stop: String,
    pub route: String,
    pub mode: Mode,
    pub headsign: String,
    pub platform: Option<String>,
    pub time: i64,
    pub live_time: Option<i64>,
    pub vehicle: Option<String>,
    pub is_passed: bool,
    pub is_canceled: bool,
    pub has_alert: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaceStop {
    pub id: String,
    pub platform: Option<String>,
    pub code: String,
    pub mode: Mode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub heading: Option<u16>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PanelLine {
    pub route: String,
    pub mode: Mode,
    pub headsign: String,
    pub stop: String,
    pub stop_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_heading: Option<u16>,
    pub departures: Vec<PanelDeparture>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AreaPayload {
    pub lines: Vec<PanelLine>,
    pub now: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StopPayload {
    pub name: String,
    pub platform: Option<String>,
    pub code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub heading: Option<u16>,
    pub position: [f64; 2],
    pub place: Option<String>,
    pub stops: Vec<PlaceStop>,
    pub departures: Vec<PanelDeparture>,
    pub alerts: Vec<AlertPayload>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PanelTripStop {
    pub id: String,
    pub name: String,
    pub platform: Option<String>,
    pub position: [f64; 2],
    pub arrival: i64,
    pub departure: i64,
    pub live_arrival: Option<i64>,
    pub live_departure: Option<i64>,
    pub time: i64,
    pub live_time: Option<i64>,
    pub is_passed: bool,
    pub is_skipped: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TripPayload {
    pub route: String,
    pub mode: Mode,
    pub vehicle: Option<String>,
    pub shape: Option<String>,
    pub headsign: String,
    pub is_canceled: bool,
    pub stops: Vec<PanelTripStop>,
    pub alerts: Vec<AlertPayload>,
}

#[derive(Deserialize)]
struct CalendarRow {
    service_id: String,
    monday: u8,
    tuesday: u8,
    wednesday: u8,
    thursday: u8,
    friday: u8,
    saturday: u8,
    sunday: u8,
    start_date: String,
    end_date: String,
}

#[derive(Deserialize)]
struct CalendarDateRow {
    service_id: String,
    date: String,
    exception_type: u8,
}

#[derive(Deserialize)]
struct RouteRow {
    route_id: String,
    route_short_name: String,
    route_type: u16,
}

#[derive(Deserialize)]
struct StopRow {
    stop_id: String,
    #[serde(default)]
    stop_name: String,
    #[serde(default)]
    stop_code: String,
    stop_lat: Option<f64>,
    stop_lon: Option<f64>,
    #[serde(default)]
    parent_station: String,
    #[serde(default)]
    platform_code: String,
    #[serde(default)]
    digistop_id: String,
}

struct Instance {
    trip: TripIndex,
    date: NaiveDate,
    midnight: i64,
    route_id: String,
    route_variant: Option<String>,
    direction: Option<u8>,
    shape: Option<String>,
}

#[derive(Default)]
pub struct LoadContext {
    pub national_stops: HashMap<String, Vec<StopIndex>>,
    pub heading_sums: Vec<(f64, f64, u32)>,
}

impl Timetable {
    pub fn load(
        &mut self,
        source: &Source,
        archive: &mut zip::ZipArchive<File>,
        today: NaiveDate,
        shapes: &HashMap<String, Shape>,
        ctx: &mut LoadContext,
        mut on_trip: impl FnMut(&Trip),
    ) -> anyhow::Result<()> {
        let city = source.id;
        let dates: Vec<NaiveDate> = SERVICE_DAYS
            .iter()
            .filter_map(|offset| today.checked_add_signed(TimeDelta::days(*offset)))
            .collect();
        let mut midnights: HashMap<NaiveDate, i64> = HashMap::with_capacity(dates.len());
        for &date in &dates {
            midnights.insert(date, service_midnight(date)?);
        }

        let mut active: HashMap<String, Vec<NaiveDate>> = HashMap::new();
        if let Ok(calendar) = archive.by_name("calendar.txt") {
            for row in read_csv(calendar).deserialize() {
                let row: CalendarRow = row?;
                let flags = [
                    row.monday,
                    row.tuesday,
                    row.wednesday,
                    row.thursday,
                    row.friday,
                    row.saturday,
                    row.sunday,
                ];
                let (start, end) = (parse_date(&row.start_date)?, parse_date(&row.end_date)?);
                for date in &dates {
                    let weekday = date.weekday().num_days_from_monday() as usize;
                    let is_running = (start..=end).contains(date) && flags[weekday] == 1;
                    if is_running {
                        let running = active.entry(row.service_id.clone()).or_default();
                        if !running.contains(date) {
                            running.push(*date);
                        }
                    }
                }
            }
        }
        if let Ok(calendar_dates) = archive.by_name("calendar_dates.txt") {
            for row in read_csv(calendar_dates).deserialize() {
                let row: CalendarDateRow = row?;
                let date = parse_date(&row.date)?;
                if !dates.contains(&date) {
                    continue;
                }
                let running = active.entry(row.service_id).or_default();
                running.retain(|running_date| *running_date != date);
                if row.exception_type == 1 {
                    running.push(date);
                }
            }
        }

        let mut routes = HashMap::new();
        for row in read_csv(archive.by_name("routes.txt")?).deserialize() {
            let row: RouteRow = row?;
            let mode = Mode::from_route_type(row.route_type);
            let route_id: Arc<str> = Arc::from(format!("{city}:{}", row.route_id));
            self.routes
                .insert(route_id.to_string(), (row.route_short_name.clone(), mode));
            routes.insert(row.route_id, (row.route_short_name, mode, route_id));
        }

        let mut instances: Vec<Instance> = Vec::new();
        let mut instances_by_trip: HashMap<String, Vec<usize>> = HashMap::new();
        for row in read_csv(archive.by_name("trips.txt")?).deserialize() {
            let row: Trip = row?;
            let (route, mode, route_id) = routes.get(&row.route_id).cloned().unwrap_or_else(|| {
                (
                    String::new(),
                    Mode::Bus,
                    Arc::from(format!("{city}:{}", row.route_id)),
                )
            });
            if source.is_without_trains && mode == Mode::Train {
                continue;
            }
            on_trip(&row);
            let Some(running) = active.get(&row.service_id) else {
                continue;
            };
            for date in running {
                let trip = TripIndex(self.trips.len() as u32);
                let day = date.format("%Y%m%d").to_string();
                let id = format!("{city}:{day}:{}", row.trip_id);
                self.trip_ids.insert(id.clone(), trip);
                if city == "digitraffic"
                    && let Some(number) = row
                        .trip_id
                        .split('_')
                        .next()
                        .and_then(|part| part.parse::<u32>().ok())
                {
                    self.train_trips.insert((day, number), trip);
                }
                self.trips.push(ScheduledTrip {
                    id,
                    route: route.clone(),
                    route_id: route_id.clone(),
                    mode,
                    headsign: row.trip_headsign.clone(),
                    stop_times: Vec::new(),
                    pattern: None,
                });
                instances_by_trip
                    .entry(row.trip_id.clone())
                    .or_default()
                    .push(instances.len());
                instances.push(Instance {
                    trip,
                    date: *date,
                    midnight: midnights[date],
                    route_id: row.route_id.clone(),
                    route_variant: row.route_variant().map(str::to_string),
                    direction: row.direction_id,
                    shape: row
                        .shape_id
                        .as_ref()
                        .map(|shape_id| format!("{city}:{shape_id}")),
                });
            }
        }

        let mut stop_rows = HashMap::new();
        for row in read_csv(archive.by_name("stops.txt")?).deserialize() {
            let row: StopRow = row?;
            stop_rows.insert(row.stop_id.clone(), row);
        }

        let mut reader = read_csv(archive.by_name("stop_times.txt")?);
        let headers = reader.byte_headers()?.clone();
        let column = |name: &str| {
            headers
                .iter()
                .position(|header| {
                    header.strip_prefix(BYTE_ORDER_MARK).unwrap_or(header) == name.as_bytes()
                })
                .with_context(|| format!("stop_times.txt has no {name}"))
        };
        let (trip_column, arrival_column, departure_column, stop_column, sequence_column) = (
            column("trip_id")?,
            column("arrival_time")?,
            column("departure_time")?,
            column("stop_id")?,
            column("stop_sequence")?,
        );
        let timepoint_column = column("timepoint").ok();

        let first_stop = self.stops.len();
        let mut city_stops: HashMap<String, StopIndex> = HashMap::new();
        let mut record = csv::ByteRecord::new();
        while reader.read_byte_record(&mut record)? {
            let Some(trip_instances) = std::str::from_utf8(&record[trip_column])
                .ok()
                .and_then(|trip| instances_by_trip.get(trip))
            else {
                continue;
            };
            let stop_id = std::str::from_utf8(&record[stop_column])?;
            let stop = match city_stops.get(stop_id) {
                Some(stop) => *stop,
                None => {
                    let Some(row) = stop_rows.get(stop_id) else {
                        continue;
                    };
                    let (Some(lon), Some(lat)) = (row.stop_lon, row.stop_lat) else {
                        continue;
                    };
                    if !lon.is_finite()
                        || !lat.is_finite()
                        || !(-180.0..=180.0).contains(&lon)
                        || !(-90.0..=90.0).contains(&lat)
                    {
                        continue;
                    }
                    let mode = self.trips[instances[trip_instances[0]].trip.0 as usize].mode;
                    let national_id = if row.digistop_id.is_empty() {
                        stop_id
                    } else {
                        row.digistop_id.as_str()
                    };
                    let merged = if city == "digitraffic" {
                        None
                    } else {
                        ctx.national_stops
                            .get(national_id)
                            .and_then(|candidates| {
                                candidates.iter().copied().find(|&candidate| {
                                    let index = candidate.0 as usize;
                                    let existing = &self.stops[index];
                                    index < first_stop
                                        && !existing.id.starts_with("digitraffic:")
                                        && (existing.mode == Mode::Train) == (mode == Mode::Train)
                                        && meters_between_coords(existing.lon, existing.lat, lon, lat)
                                            <= CROSS_FEED_MERGE_RADIUS_METERS
                                })
                            })
                    };
                    let id = format!("{city}:{stop_id}");
                    let stop = match merged {
                        Some(existing) => existing,
                        None => {
                            let stop = StopIndex(self.stops.len() as u32);
                            self.tile_stops
                                .entry(tile_of(STOP_ZOOM, lon, lat))
                                .or_default()
                                .push(stop);
                            let parent_station = row.parent_station.trim();
                            let platform_code = row.platform_code.trim();
                            let (name, platform) = if !platform_code.is_empty() {
                                if row.stop_name == platform_code {
                                    let parent_name = stop_rows
                                        .get(parent_station)
                                        .map(|parent| parent.stop_name.as_str())
                                        .filter(|name| !name.is_empty());
                                    match parent_name {
                                        Some(parent_name) if parent_name.ends_with(platform_code) => {
                                            (parent_name.to_string(), None)
                                        }
                                        Some(parent_name) => (
                                            parent_name.to_string(),
                                            Some(platform_code.to_string()),
                                        ),
                                        None => (
                                            row.stop_name.clone(),
                                            Some(platform_code.to_string()),
                                        ),
                                    }
                                } else if let Some(prefix) = row.stop_name.strip_suffix(platform_code)
                                    && let Some(base) = prefix.strip_suffix(' ')
                                    && !base.trim_end().is_empty()
                                {
                                    (base.trim_end().to_string(), Some(platform_code.to_string()))
                                } else {
                                    (row.stop_name.clone(), Some(platform_code.to_string()))
                                }
                            } else {
                                let (base, side) = split_side(city, &row.stop_name);
                                (base.to_string(), side.map(str::to_string))
                            };
                            self.stops.push(Stop {
                                id: id.clone(),
                                name,
                                code: row.stop_code.clone(),
                                lon,
                                lat,
                                place: id.clone(),
                                platform,
                                mode: Mode::Bus,
                                is_detached: false,
                                heading: None,
                                parent: Some(parent_station)
                                    .filter(|parent| !parent.is_empty())
                                    .map(|parent| format!("{city}:{parent}")),
                            });
                            ctx.national_stops
                                .entry(national_id.to_string())
                                .or_default()
                                .push(stop);
                            stop
                        }
                    };
                    self.stop_indexes.insert(id, stop);
                    city_stops.insert(stop_id.to_string(), stop);
                    stop
                }
            };
            let sequence = std::str::from_utf8(&record[sequence_column])?.parse()?;
            let arrival = parse_seconds(&record[arrival_column]);
            let departure = parse_seconds(&record[departure_column]).or(arrival);
            let (Some(arrival), Some(departure)) = (arrival.or(departure), departure) else {
                continue;
            };
            let is_timepoint = timepoint_column.is_some_and(|column| &record[column] == b"1");
            for index in trip_instances {
                let instance = &instances[*index];
                let (Ok(arrival_u32), Ok(departure_u32)) = (
                    u32::try_from(instance.midnight + arrival),
                    u32::try_from(instance.midnight + departure),
                ) else {
                    continue;
                };
                self.trips[instance.trip.0 as usize]
                    .stop_times
                    .push(StopTime {
                        sequence,
                        stop,
                        arrival: arrival_u32,
                        departure: departure_u32,
                        is_timepoint,
                    });
            }
        }

        self.departures.resize_with(self.stops.len(), Vec::new);
        ctx.heading_sums.resize(self.stops.len(), (0.0, 0.0, 0));
        let mut patterns: HashMap<(String, Vec<StopIndex>), PatternIndex> = HashMap::new();
        for instance in &instances {
            let trip = &mut self.trips[instance.trip.0 as usize];
            trip.stop_times.sort_by_key(|stop_time| stop_time.sequence);
            trip.stop_times.shrink_to_fit();
            let Some(first) = trip.stop_times.first() else {
                continue;
            };

            if let Some((shape_key, shape)) = instance
                .shape
                .as_ref()
                .and_then(|shape_key| Some((shape_key, shapes.get(shape_key)?)))
            {
                let stops: Vec<StopIndex> = trip
                    .stop_times
                    .iter()
                    .map(|stop_time| stop_time.stop)
                    .collect();
                let pattern = *patterns
                    .entry((shape_key.clone(), stops))
                    .or_insert_with_key(|(_, stops)| {
                        let points: Vec<[f64; 2]> = stops
                            .iter()
                            .map(|stop| {
                                let stop = &self.stops[stop.0 as usize];
                                [stop.lon, stop.lat]
                            })
                            .collect();
                        let distances = shape.place(&points);
                        let boarding = stops.len().saturating_sub(1);
                        for i in 0..boarding {
                            if let Some(rad) = shape.heading_at(distances[i]) {
                                let sum = &mut ctx.heading_sums[stops[i].0 as usize];
                                sum.0 += rad.sin();
                                sum.1 += rad.cos();
                                sum.2 += 1;
                            }
                        }
                        self.patterns.push(Pattern {
                            shape: shape_key.clone(),
                            distances,
                        });
                        PatternIndex(self.patterns.len() as u32 - 1)
                    });
                trip.pattern = Some(pattern);
            }
            if trip.headsign.is_empty() {
                let last = trip.stop_times.last().map(|stop_time| stop_time.stop);
                trip.headsign = last
                    .map(|stop| self.stops[stop.0 as usize].name.clone())
                    .unwrap_or_default();
            }

            if let Some(direction) = instance.direction {
                let start_minutes = (first.departure() - instance.midnight).div_euclid(60).rem_euclid(24 * 60);
                let day = instance.date.format("%Y%m%d");
                let (hour, minute) = (start_minutes / 60, start_minutes % 60);
                for route in std::iter::once(instance.route_id.as_str())
                    .chain(instance.route_variant.as_deref())
                {
                    let key = format!("{city}:{route}:{direction}:{day}:{hour:02}:{minute:02}");
                    self.start_keys.entry(key).or_default().push(instance.trip);
                }
            }

            for stop_time in &trip.stop_times {
                let stop = &mut self.stops[stop_time.stop.0 as usize];
                if trip.mode.priority() > stop.mode.priority() {
                    stop.mode = trip.mode;
                }
            }
            let boarding_stops = trip.stop_times.len().saturating_sub(1);
            for (position, stop_time) in trip.stop_times[..boarding_stops].iter().enumerate() {
                self.departures[stop_time.stop.0 as usize].push((
                    stop_time.departure(),
                    instance.trip,
                    position as u32,
                ));
            }
        }

        Ok(())
    }

    pub fn finalize_departures(&mut self) {
        for departures in &mut self.departures {
            departures.sort_unstable();
            departures.shrink_to_fit();
        }
    }

    pub fn city_stop_positions<'a>(&'a self, prefix: &'a str) -> impl Iterator<Item = [f64; 2]> + 'a {
        self.stop_indexes
            .iter()
            .filter(move |(id, _)| id.starts_with(prefix))
            .map(|(_, idx)| {
                let stop = &self.stops[idx.0 as usize];
                [stop.lon, stop.lat]
            })
    }

    pub fn find(&self, city: &str, trip: &TripDescriptor, now: i64) -> Option<TripIndex> {
        let date = trip.start_date.as_deref();
        if let Some(trip_id) = &trip.trip_id {
            let on_date = |date: &str| {
                self.trip_ids
                    .get(&format!("{city}:{date}:{trip_id}"))
                    .copied()
            };
            if let Some(matched) = date.and_then(on_date) {
                let matched_distance = self.distance_to_now(matched, now);
                if matched_distance <= 12 * HOUR_SECONDS {
                    return Some(matched);
                }
                let today = Helsinki.timestamp_opt(now, 0).single()?.date_naive();
                let imminent = SERVICE_DAYS
                    .iter()
                    .filter_map(|offset| today.checked_add_signed(TimeDelta::days(*offset)))
                    .filter_map(|date| on_date(&date.format("%Y%m%d").to_string()))
                    .min_by_key(|&trip| self.distance_to_now(trip, now));
                if let Some(alt) = imminent
                    && self.distance_to_now(alt, now) <= 2 * HOUR_SECONDS
                {
                    return Some(alt);
                }
                return Some(matched);
            }
            let today = Helsinki.timestamp_opt(now, 0).single()?.date_naive();
            let nearby = SERVICE_DAYS
                .iter()
                .filter_map(|offset| today.checked_add_signed(TimeDelta::days(*offset)))
                .filter_map(|date| on_date(&date.format("%Y%m%d").to_string()));
            return self.closest(nearby, now);
        }

        let mut start = trip.start_time.as_deref()?.split(':');
        let hours: u32 = start.next()?.parse().ok()?;
        let minutes: u32 = start.next()?.parse().ok()?;
        let key = format!(
            "{city}:{}:{}:{}:{:02}:{minutes:02}",
            trip.route_id.as_deref()?,
            trip.direction_id?,
            date?,
            hours % 24
        );
        self.closest(self.start_keys.get(&key)?.iter().copied(), now)
    }

    pub fn find_train(&self, departure_date: &str, train_number: u32) -> Option<TripIndex> {
        let day = departure_date.replace('-', "");
        self.train_trips.get(&(day, train_number)).copied()
    }

    fn distance_to_now(&self, trip: TripIndex, now: i64) -> i64 {
        let stop_times = &self.trips[trip.0 as usize].stop_times;
        let (Some(first), Some(last)) = (stop_times.first(), stop_times.last()) else {
            return i64::MAX;
        };
        let start = first.departure();
        let end = last.arrival();
        start.saturating_sub(now).max(now.saturating_sub(end)).max(0)
    }

    fn closest(&self, trips: impl Iterator<Item = TripIndex>, now: i64) -> Option<TripIndex> {
        trips.min_by_key(|&trip| self.distance_to_now(trip, now))
    }

    pub fn stop_times(&self, trip: TripIndex) -> &[StopTime] {
        &self.trips[trip.0 as usize].stop_times
    }

    pub fn trip_route_info(&self, trip: TripIndex) -> (&str, Mode) {
        let scheduled = &self.trips[trip.0 as usize];
        (&scheduled.route, scheduled.mode)
    }

    pub fn route_info(&self, city: &str, route_id: &str) -> Option<(&str, Mode)> {
        let (route, mode) = self.routes.get(&format!("{city}:{route_id}"))?;
        Some((route.as_str(), *mode))
    }

    pub fn pattern(&self, trip: TripIndex) -> Option<&Pattern> {
        let pattern = self.trips[trip.0 as usize].pattern?;
        Some(&self.patterns[pattern.0 as usize])
    }

    pub fn stop_has_departures(&self, index: usize) -> bool {
        self.departures
            .get(index)
            .is_some_and(|departures| !departures.is_empty())
    }

    pub fn stop_index(&self, id: &str) -> Option<StopIndex> {
        self.stop_indexes.get(id).copied()
    }

    pub fn stop_position(&self, index: StopIndex) -> [f64; 2] {
        let stop = &self.stops[index.0 as usize];
        [stop.lon, stop.lat]
    }

    pub fn stop_ids(&self, trip: TripIndex) -> impl Iterator<Item = &str> {
        self.trips[trip.0 as usize]
            .stop_times
            .iter()
            .map(|stop_time| self.stops[stop_time.stop.0 as usize].id.as_str())
    }

    pub fn consecutive_stop_pairs(&self) -> HashSet<(usize, usize)> {
        let mut pairs = HashSet::new();
        for trip in &self.trips {
            for pair in trip.stop_times.windows(2) {
                let (a, b) = (pair[0].stop.0 as usize, pair[1].stop.0 as usize);
                if a != b {
                    pairs.insert((a.min(b), a.max(b)));
                }
            }
        }
        pairs
    }

    pub fn live_trip(
        &self,
        trip: TripIndex,
        tracked: &TrackedTrip,
        vehicle: Option<String>,
        now: i64,
    ) -> LiveTrip {
        let scheduled = &self.trips[trip.0 as usize];
        let has_active_vehicle = vehicle.is_some();
        let is_tracked = has_active_vehicle || tracked.is_authoritative_stops();
        let statuses = tracked.stops(&scheduled.stop_times, now, has_active_vehicle);
        let passed_count = statuses
            .iter()
            .take_while(|status| status.is_passed)
            .count();
        LiveTrip {
            vehicle,
            is_tracked,
            is_canceled: tracked.is_canceled,
            passed_count,
            arrivals: statuses
                .iter()
                .map(|status| status.arrival.map(snap_display))
                .collect(),
            departures: statuses
                .iter()
                .map(|status| status.departure.map(snap_display))
                .collect(),
            skipped: statuses
                .iter()
                .enumerate()
                .filter(|(_, status)| status.is_skipped)
                .map(|(position, _)| position)
                .collect(),
            tracks: tracked.tracks.clone(),
        }
    }

    pub fn register_place(
        &mut self,
        id: String,
        name: String,
        lon: f64,
        lat: f64,
        stop_positions: Vec<usize>,
    ) {
        let mut stops: Vec<StopIndex> = stop_positions
            .into_iter()
            .map(|index| StopIndex(index as u32))
            .collect();
        stops.sort_by(|a, b| {
            let sa = &self.stops[a.0 as usize];
            let sb = &self.stops[b.0 as usize];
            sb.mode
                .priority()
                .cmp(&sa.mode.priority())
                .then_with(|| platform_sort_key(sa).cmp(&platform_sort_key(sb)))
                .then_with(|| sa.id.cmp(&sb.id))
        });
        self.places.insert(id, PlaceInfo { name, lon, lat, stops });
    }

    pub fn stop_tiles(&self, id: &str, zoom: u8) -> Vec<(u32, u32)> {
        if let Some(place) = self.places.get(id) {
            let mut tiles: Vec<(u32, u32)> = place
                .stops
                .iter()
                .map(|s| {
                    let stop = &self.stops[s.0 as usize];
                    tile_of(zoom, stop.lon, stop.lat)
                })
                .collect();
            tiles.sort_unstable();
            tiles.dedup();
            return tiles;
        }
        match self.stop_indexes.get(id) {
            Some(idx) => {
                let stop = &self.stops[idx.0 as usize];
                vec![tile_of(zoom, stop.lon, stop.lat)]
            }
            None => Vec::new(),
        }
    }

    pub fn area_panel(
        &self,
        lon: f64,
        lat: f64,
        radius: f64,
        modes: &[Mode],
        live_trips: &HashMap<TripIndex, Arc<LiveTrip>>,
        now: i64,
    ) -> AreaPayload {
        if !lon.is_finite() || !lat.is_finite() || !radius.is_finite() || radius <= 0.0 {
            return AreaPayload {
                lines: Vec::new(),
                now: now * 1000,
            };
        }
        let lon = lon.clamp(-180.0, 180.0);
        let lat = lat.clamp(-85.05112878, 85.05112878);
        let radius = radius.min(MAX_AREA_RADIUS_METERS);
        let cos_lat = lat.to_radians().cos().max(0.1);
        let lon_reach = radius / (METERS_PER_DEGREE * cos_lat);
        let lat_reach = radius / METERS_PER_DEGREE;
        let (min_x, min_y) = tile_of(STOP_ZOOM, lon - lon_reach, lat + lat_reach);
        let (max_x, max_y) = tile_of(STOP_ZOOM, lon + lon_reach, lat - lat_reach);

        let mut nearby: Vec<(StopIndex, f64)> = Vec::new();
        for x in min_x..=max_x {
            for y in min_y..=max_y {
                let Some(tile_stops) = self.tile_stops.get(&(x, y)) else {
                    continue;
                };
                for &stop_idx in tile_stops {
                    let stop = &self.stops[stop_idx.0 as usize];
                    let distance = meters_between_coords(stop.lon, stop.lat, lon, lat);
                    if distance <= radius {
                        nearby.push((stop_idx, distance));
                    }
                }
            }
        }
        nearby.sort_by(|a, b| a.1.total_cmp(&b.1));

        let from = now - RECENT_SECONDS - MAX_DELAY_SECONDS;
        let until = now + AREA_LOOKAHEAD_SECONDS;
        let mut lines: Vec<PanelLine> = Vec::new();
        let mut line_index: HashMap<(Mode, String, String), usize> = HashMap::new();
        let mut upcoming: Vec<PanelDeparture> = Vec::new();

        for (stop_idx, _) in nearby {
            let stop = &self.stops[stop_idx.0 as usize];
            let departures = &self.departures[stop_idx.0 as usize];
            let start = departures.partition_point(|(time, ..)| *time < from);
            let end = departures.partition_point(|(time, ..)| *time < until);
            upcoming.clear();
            for &(time, trip_idx, pos_u32) in &departures[start..end] {
                let scheduled = &self.trips[trip_idx.0 as usize];
                if !modes.contains(&scheduled.mode) {
                    continue;
                }
                let position = pos_u32 as usize;
                let live = live_trips.get(&trip_idx);
                let live_time = live_departure_time(
                    live,
                    position,
                    scheduled.stop_times[position].arrival(),
                    time,
                );
                let is_passed = match live {
                    Some(l) if l.is_tracked => position < l.passed_count,
                    Some(l) if position < l.passed_count => true,
                    _ => live_time.unwrap_or(time) < now - RECENT_SECONDS,
                };
                if is_passed {
                    continue;
                }
                let is_canceled =
                    live.is_some_and(|l| l.is_canceled || l.skipped.contains(&position));
                upcoming.push(PanelDeparture {
                    trip: scheduled.id.clone(),
                    stop: stop.id.clone(),
                    route: scheduled.route.clone(),
                    mode: scheduled.mode,
                    headsign: scheduled.headsign.clone(),
                    platform: live_platform(live, position, stop),
                    time,
                    live_time,
                    vehicle: live.and_then(|l| l.vehicle.clone()),
                    is_passed: false,
                    is_canceled,
                    has_alert: false,
                });
            }
            upcoming.sort_by_key(|d| d.live_time.unwrap_or(d.time));
            for departure in upcoming.drain(..) {
                let key = (departure.mode, departure.route.clone(), departure.headsign.clone());
                match line_index.get(&key).copied() {
                    None => {
                        if lines.len() >= AREA_MAX_LINES {
                            continue;
                        }
                        let idx = lines.len();
                        line_index.insert(key, idx);
                        lines.push(PanelLine {
                            route: departure.route.clone(),
                            mode: departure.mode,
                            headsign: departure.headsign.clone(),
                            stop: stop.id.clone(),
                            stop_name: stop.name.clone(),
                            stop_heading: stop.heading,
                            departures: vec![departure],
                        });
                    }
                    Some(idx) => {
                        let line = &mut lines[idx];
                        if line.stop == stop.id && line.departures.len() < LINE_DEPARTURE_COUNT {
                            line.departures.push(departure);
                        }
                    }
                }
            }
            if lines.len() >= AREA_MAX_LINES {
                break;
            }
        }

        AreaPayload {
            lines,
            now: now * 1000,
        }
    }

    pub fn stop_panel(
        &self,
        id: &str,
        live_trips: &HashMap<TripIndex, Arc<LiveTrip>>,
        now: i64,
    ) -> Option<StopPayload> {
        let (name, platform, code, heading, position, place_id, stop_indices, limit, is_place_view) =
            if let Some(place) = self.places.get(id) {
                (
                    place.name.clone(),
                    None,
                    String::new(),
                    None,
                    [place.lon, place.lat],
                    Some(id.to_string()),
                    place.stops.as_slice(),
                    PLACE_DEPARTURE_COUNT,
                    true,
                )
            } else {
                let stop_idx = *self.stop_indexes.get(id)?;
                let stop = &self.stops[stop_idx.0 as usize];
                let place_id = self
                    .places
                    .contains_key(&stop.place)
                    .then(|| stop.place.clone());
                (
                    stop.name.clone(),
                    stop.platform.clone(),
                    stop.code.clone(),
                    stop.heading,
                    [stop.lon, stop.lat],
                    place_id,
                    std::slice::from_ref(self.stop_indexes.get(id)?),
                    DEPARTURE_COUNT,
                    false,
                )
            };

        let since = now - RECENT_SECONDS;
        let mut departures: Vec<PanelDeparture> = Vec::new();
        for &stop_idx in stop_indices {
            let index = stop_idx.0 as usize;
            let stop = &self.stops[index];
            let scheduled = &self.departures[index];
            let late_start =
                scheduled.partition_point(|(time, ..)| *time < since - MAX_DELAY_SECONDS);
            let upcoming_start = scheduled.partition_point(|(time, ..)| *time < since);
            let mut upcoming_after_start = 0usize;
            for (idx, &(time, trip_idx, pos_u32)) in scheduled[late_start..].iter().enumerate() {
                let trip = &self.trips[trip_idx.0 as usize];
                let position = pos_u32 as usize;
                let live = live_trips.get(&trip_idx);
                let live_time = live_departure_time(
                    live,
                    position,
                    trip.stop_times[position].arrival(),
                    time,
                );
                let is_passed = match live {
                    Some(l) if l.is_tracked => position < l.passed_count,
                    Some(l) if position < l.passed_count => true,
                    _ => live_time.unwrap_or(time) < since,
                };
                if is_passed && live_time.unwrap_or(time) < since - HISTORY_SECONDS {
                    continue;
                }
                let is_canceled =
                    live.is_some_and(|l| l.is_canceled || l.skipped.contains(&position));
                departures.push(PanelDeparture {
                    trip: trip.id.clone(),
                    stop: stop.id.clone(),
                    route: trip.route.clone(),
                    mode: trip.mode,
                    headsign: trip.headsign.clone(),
                    platform: live_platform(live, position, stop),
                    time,
                    live_time,
                    vehicle: live.and_then(|l| l.vehicle.clone()),
                    is_passed,
                    is_canceled,
                    has_alert: false,
                });
                if !is_passed && late_start + idx >= upcoming_start {
                    upcoming_after_start += 1;
                    if upcoming_after_start >= limit {
                        break;
                    }
                }
            }
        }
        departures.sort_by_key(|d| d.live_time.unwrap_or(d.time));

        let mut passed: Vec<PanelDeparture> = Vec::new();
        let mut upcoming: Vec<PanelDeparture> = Vec::new();
        for d in departures {
            if d.is_passed {
                passed.push(d);
            } else if upcoming.len() < limit {
                upcoming.push(d);
            }
        }
        if is_place_view && passed.len() > PLACE_PASSED_LIMIT {
            let drain_end = passed.len() - PLACE_PASSED_LIMIT;
            passed.drain(..drain_end);
        }
        passed.extend(upcoming);

        let departure_stops: std::collections::HashSet<&str> =
            passed.iter().map(|d| d.stop.as_str()).collect();
        let sibling_stops: Vec<PlaceStop> = place_id
            .as_deref()
            .and_then(|pid| self.places.get(pid))
            .filter(|place| place.stops.len() > 1)
            .map(|place| {
                place
                    .stops
                    .iter()
                    .filter(|&&s| {
                        let idx = s.0 as usize;
                        let stop_id = self.stops[idx].id.as_str();
                        if stop_id == id || departure_stops.contains(stop_id) {
                            return true;
                        }
                        let scheduled = &self.departures[idx];
                        let pos =
                            scheduled.partition_point(|(time, ..)| *time < since - HISTORY_SECONDS);
                        pos < scheduled.len()
                    })
                    .map(|&s| {
                        let stop = &self.stops[s.0 as usize];
                        PlaceStop {
                            id: stop.id.clone(),
                            platform: stop.platform.clone(),
                            code: stop.code.clone(),
                            mode: stop.mode,
                            heading: stop.heading,
                        }
                    })
                    .collect()
            })
            .unwrap_or_default();

        Some(StopPayload {
            name,
            platform,
            code,
            heading,
            position,
            place: place_id,
            stops: sibling_stops,
            departures: passed,
            alerts: Vec::new(),
        })
    }

    pub fn trip_panel(
        &self,
        trip: TripIndex,
        live_trips: &HashMap<TripIndex, Arc<LiveTrip>>,
        now: i64,
    ) -> TripPayload {
        let scheduled = &self.trips[trip.0 as usize];
        let live = live_trips.get(&trip);
        let stop_count = scheduled.stop_times.len();
        let stops = scheduled
            .stop_times
            .iter()
            .enumerate()
            .map(|(position, stop_time)| {
                let stop = &self.stops[stop_time.stop.0 as usize];
                let arrival = stop_time.arrival();
                let departure = stop_time.departure();
                let live_arrival = live.and_then(|l| l.arrivals.get(position).copied().flatten());
                let live_departure =
                    live.and_then(|l| l.departures.get(position).copied().flatten());
                let is_last = position + 1 == stop_count;
                let time = if is_last { arrival } else { departure };
                let live_time = if is_last {
                    live_arrival.or(live_departure)
                } else {
                    live_departure_time(live, position, arrival, departure)
                };
                let is_passed = match live {
                    Some(l) if l.is_tracked => position < l.passed_count,
                    Some(l) if position < l.passed_count => true,
                    _ => live_time.unwrap_or(time) < now - RECENT_SECONDS,
                };
                PanelTripStop {
                    id: stop.id.clone(),
                    name: stop.name.clone(),
                    platform: live_platform(live, position, stop),
                    position: [stop.lon, stop.lat],
                    arrival,
                    departure,
                    live_arrival,
                    live_departure,
                    time,
                    live_time,
                    is_passed,
                    is_skipped: live.is_some_and(|l| l.skipped.contains(&position)),
                }
            })
            .collect();
        TripPayload {
            route: scheduled.route.clone(),
            mode: scheduled.mode,
            vehicle: live.and_then(|l| l.vehicle.clone()),
            shape: self.pattern(trip).map(|pattern| pattern.shape.clone()),
            headsign: scheduled.headsign.clone(),
            is_canceled: live.is_some_and(|l| l.is_canceled),
            stops,
            alerts: Vec::new(),
        }
    }

    pub fn trip_id(&self, trip: TripIndex) -> &str {
        &self.trips[trip.0 as usize].id
    }

    pub fn trip_route(&self, trip: TripIndex) -> &str {
        &self.trips[trip.0 as usize].route
    }

    pub fn trip_route_id(&self, trip: TripIndex) -> &str {
        &self.trips[trip.0 as usize].route_id
    }

    pub fn route_ids(&self) -> HashSet<&str> {
        self.trips.iter().map(|trip| &*trip.route_id).collect()
    }

    pub fn panel_stops(&self, id: &str) -> Vec<StopIndex> {
        match self.places.get(id) {
            Some(place) => place.stops.clone(),
            None => self.stop_indexes.get(id).copied().into_iter().collect(),
        }
    }

    pub fn stop_positions(&self, trip: TripIndex) -> impl Iterator<Item = [f64; 2]> {
        self.trips[trip.0 as usize]
            .stop_times
            .iter()
            .map(|stop_time| {
                let stop = &self.stops[stop_time.stop.0 as usize];
                [stop.lon, stop.lat]
            })
    }

    pub fn trip_index(&self, id: &str) -> Option<TripIndex> {
        self.trip_ids.get(id).copied()
    }

    #[cfg(test)]
    pub fn insert_test_stop(&mut self, stop: Stop) -> StopIndex {
        let index = StopIndex(self.stops.len() as u32);
        self.stop_indexes.insert(stop.id.clone(), index);
        self.stops.push(stop);
        index
    }

    pub fn same_trip_in(&self, trip: TripIndex, next: &Timetable) -> Option<TripIndex> {
        let next_trip = next.trip_index(self.trip_id(trip))?;
        let stop_times = self.stop_times(trip);
        let next_stop_times = next.stop_times(next_trip);
        let is_same = stop_times.len() == next_stop_times.len()
            && stop_times.iter().zip(next_stop_times).all(|(old, new)| {
                old.sequence == new.sequence
                    && old.arrival == new.arrival
                    && old.departure == new.departure
                    && self.stops[old.stop.0 as usize].id == next.stops[new.stop.0 as usize].id
            });
        is_same.then_some(next_trip)
    }
}

fn parse_date(text: &str) -> anyhow::Result<NaiveDate> {
    Ok(NaiveDate::parse_from_str(text, "%Y%m%d")?)
}

fn parse_seconds(text: &[u8]) -> Option<i64> {
    let text = std::str::from_utf8(text).ok()?;
    let mut parts = text.trim().split(':').map(|part| part.parse::<i64>().ok());
    let (hours, minutes, seconds) = (parts.next()??, parts.next()??, parts.next()??);
    if parts.next().is_some()
        || hours < 0
        || !(0..60).contains(&minutes)
        || !(0..60).contains(&seconds)
    {
        return None;
    }
    Some(hours * 3600 + minutes * 60 + seconds)
}

fn service_midnight(date: NaiveDate) -> anyhow::Result<i64> {
    let noon = date.and_time(NaiveTime::from_hms_opt(12, 0, 0).context("noon")?);
    let noon = Helsinki
        .from_local_datetime(&noon)
        .single()
        .context("ambiguous noon")?;
    Ok(noon.timestamp() - 12 * 3600)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tracker::{Prediction, StopEvent, StopEventKind};

    fn test_timetable() -> (Timetable, TripIndex) {
        let mut tt = Timetable::default();
        let stop0 = StopIndex(0);
        let stop1 = StopIndex(1);
        for (i, id) in [(0, "hsl:s0"), (1, "hsl:s1")] {
            tt.stops.push(Stop {
                id: id.to_string(),
                name: format!("Stop {i}"),
                code: format!("S{i}"),
                lon: 24.94 + i as f64 * 0.001,
                lat: 60.17,
                place: id.to_string(),
                platform: None,
                mode: Mode::Bus,
                is_detached: false,
                heading: None,
                parent: None,
            });
            tt.stop_indexes.insert(id.to_string(), StopIndex(i));
            tt.tile_stops
                .entry(tile_of(STOP_ZOOM, 24.94 + i as f64 * 0.001, 60.17))
                .or_default()
                .push(StopIndex(i));
        }
        let trip = TripIndex(0);
        tt.trips.push(ScheduledTrip {
            id: "hsl:t0".to_string(),
            route: "114".to_string(),
            route_id: Arc::from("hsl:114"),
            mode: Mode::Bus,
            headsign: "Terminus".to_string(),
            stop_times: vec![
                StopTime {
                    sequence: 1,
                    stop: stop0,
                    arrival: 1000,
                    departure: 1000,
                    is_timepoint: true,
                },
                StopTime {
                    sequence: 2,
                    stop: stop1,
                    arrival: 1600,
                    departure: 1600,
                    is_timepoint: true,
                },
            ],
            pattern: None,
        });
        tt.trip_ids.insert("hsl:t0".to_string(), trip);
        tt.departures = vec![vec![(1000, trip, 0)], Vec::new()];
        (tt, trip)
    }

    #[test]
    fn finds_the_same_trip_at_its_new_position_unless_its_times_changed() {
        let (previous, trip) = test_timetable();
        let (mut next, _) = test_timetable();
        next.trips.insert(
            0,
            ScheduledTrip {
                id: "hsl:t1".to_string(),
                route: "550".to_string(),
                route_id: Arc::from("hsl:550"),
                mode: Mode::Bus,
                headsign: "Elsewhere".to_string(),
                stop_times: Vec::new(),
                pattern: None,
            },
        );
        next.trip_ids.insert("hsl:t1".to_string(), TripIndex(0));
        next.trip_ids.insert("hsl:t0".to_string(), TripIndex(1));
        assert!(previous.same_trip_in(trip, &next) == Some(TripIndex(1)));

        next.trips[1].stop_times[1].arrival = 1660;
        next.trips[1].stop_times[1].departure = 1660;
        assert!(previous.same_trip_in(trip, &next).is_none());
    }

    #[test]
    fn tracked_late_bus_never_flickers_passed_and_untracked_ages_out() {
        assert_eq!(snap_display(1604), 1590);
        assert_eq!(snap_display(1605), 1620);

        let (tt, trip) = test_timetable();
        let mut tracked = TrackedTrip::default();
        // Departed stop 0 late, stale prediction for terminus is 1700, now is 1814 (snaps to 1800, 14s behind now).
        tracked.record_event(
            tt.stop_times(trip),
            StopEvent {
                position: 0,
                kind: StopEventKind::Departed,
                time: 1200,
            },
            false,
        );
        tracked.predictions = vec![
            None,
            Some(Prediction {
                arrival: Some(1700),
                departure: None,
                is_skipped: false,
            }),
        ];

        // Active vehicle: terminus stays unpassed even when snapped live_time (1800) < now (1814)
        // and even if checked at now = 1829 before the next tick.
        let live_active = Arc::new(tt.live_trip(trip, &tracked, Some("hsl:114".into()), 1814));
        let mut map = HashMap::new();
        map.insert(trip, live_active);
        let panel = tt.trip_panel(trip, &map, 1829);
        assert!(panel.stops[0].is_passed);
        assert!(!panel.stops[1].is_passed);
        assert_eq!(panel.stops[1].live_time, Some(1800));

        // Untracked prediction-only (vehicle = None): prediction is not kept ahead and ages out past 60s.
        let live_untracked = Arc::new(tt.live_trip(trip, &tracked, None, 1814));
        map.insert(trip, live_untracked);
        let panel = tt.trip_panel(trip, &map, 1814);
        assert!(panel.stops[1].is_passed);
    }

    #[test]
    fn parse_seconds_rejects_negative_and_out_of_range_times() {
        assert_eq!(parse_seconds(b"00:00:00"), Some(0));
        assert_eq!(parse_seconds(b"25:30:15"), Some(25 * 3600 + 30 * 60 + 15));
        assert_eq!(parse_seconds(b"-01:00:00"), None);
        assert_eq!(parse_seconds(b"10:60:00"), None);
        assert_eq!(parse_seconds(b"10:00:60"), None);
        assert_eq!(parse_seconds(b"10:00:00:00"), None);
    }

    #[test]
    fn live_departure_time_clamps_arrival_fallback_to_scheduled_departure_on_dwell() {
        let live = Arc::new(LiveTrip {
            vehicle: None,
            is_tracked: false,
            is_canceled: false,
            passed_count: 0,
            arrivals: vec![Some(1020), Some(1500), Some(2000)],
            departures: vec![None, None, Some(2100)],
            skipped: Vec::new(),
            tracks: Vec::new(),
        });
        // Dwell 1000..1400 with only arrival 1020 -> stays at scheduled departure 1400.
        assert_eq!(live_departure_time(Some(&live), 0, 1000, 1400), Some(1400));
        // Dwell 1000..1400 with late arrival 1500 -> uses 1500.
        assert_eq!(live_departure_time(Some(&live), 1, 1000, 1400), Some(1500));
        // Explicit live departure always wins.
        assert_eq!(live_departure_time(Some(&live), 2, 1900, 2000), Some(2100));
    }

    #[test]
    fn area_panel_stops_early_at_max_lines_and_keeps_two_departures_from_nearest_stop() {
        let mut tt = Timetable::default();
        for s in 0..20u32 {
            let lon = 24.94 + s as f64 * 0.0002;
            let lat = 60.17;
            let id = format!("hsl:s{s}");
            tt.stops.push(Stop {
                id: id.clone(),
                name: format!("Stop {s}"),
                code: format!("S{s}"),
                lon,
                lat,
                place: id.clone(),
                platform: None,
                mode: Mode::Bus,
                is_detached: false,
                heading: None,
                parent: None,
            });
            tt.stop_indexes.insert(id, StopIndex(s));
            tt.tile_stops
                .entry(tile_of(STOP_ZOOM, lon, lat))
                .or_default()
                .push(StopIndex(s));
            tt.departures.push(Vec::new());

            for d in 0..3u32 {
                let trip = TripIndex(tt.trips.len() as u32);
                let dep = 2000 + d * 300;
                tt.trips.push(ScheduledTrip {
                    id: format!("hsl:t{s}_{d}"),
                    route: format!("R{s}"),
                    route_id: Arc::from(format!("hsl:R{s}")),
                    mode: Mode::Bus,
                    headsign: format!("Dest {s}"),
                    stop_times: vec![StopTime {
                        sequence: 1,
                        stop: StopIndex(s),
                        arrival: dep,
                        departure: dep,
                        is_timepoint: true,
                    }],
                    pattern: None,
                });
                tt.departures[s as usize].push((i64::from(dep), trip, 0));
            }
        }
        let payload = tt.area_panel(24.94, 60.17, 1000.0, &[Mode::Bus], &HashMap::new(), 1900);
        assert_eq!(payload.lines.len(), AREA_MAX_LINES);
        assert_eq!(payload.lines[0].route, "R0");
        assert_eq!(payload.lines[0].departures.len(), LINE_DEPARTURE_COUNT);
        assert_eq!(payload.lines[AREA_MAX_LINES - 1].route, format!("R{}", AREA_MAX_LINES - 1));
    }
}
