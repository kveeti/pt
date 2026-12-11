use std::collections::{HashMap, HashSet};
use std::fs::File;

use anyhow::Context;
use chrono::{Datelike, NaiveDate, NaiveTime, TimeDelta, TimeZone};
use chrono_tz::Europe::Helsinki;
use serde::{Deserialize, Serialize};

use crate::gtfs::{
    BYTE_ORDER_MARK, Shape, Source, Stop, Trip, meters_between_coords, read_csv, split_side,
};
use crate::realtime::TripDescriptor;
use crate::tiles::{STOP_ZOOM, tile_of};
use crate::tracker::TrackedTrip;

const SERVICE_DAYS: [i64; 3] = [-1, 0, 1];
const HOUR_SECONDS: i64 = 60 * 60;
const MIN_HOURS: i64 = 3;
const MAX_HOURS: i64 = 24;
const FILL_DEPARTURES: usize = 60;
const CROSS_FEED_MERGE_RADIUS_METERS: f64 = 300.0;

#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct TripIndex(u32);

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct StopIndex(u32);

#[derive(Clone, Copy)]
struct PatternIndex(u32);

#[derive(Clone, Copy, PartialEq, Serialize)]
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

#[derive(Default)]
pub struct Timetable {
    trips: Vec<ScheduledTrip>,
    pub stops: Vec<Stop>,
    stop_indexes: HashMap<String, StopIndex>,
    tile_stops: HashMap<(u32, u32), Vec<StopIndex>>,
    trip_ids: HashMap<String, TripIndex>,
    train_trips: HashMap<(String, u32), TripIndex>,
    departures: Vec<Vec<(i64, TripIndex, u32)>>,
    start_keys: HashMap<String, Vec<TripIndex>>,
    patterns: Vec<Pattern>,
}

struct ScheduledTrip {
    id: String,
    route: String,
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

#[derive(Serialize)]
pub struct TileDepartures {
    trips: Vec<SquareTrip>,
    stops: Vec<SquareStop>,
}

#[derive(Serialize)]
struct SquareTrip {
    id: String,
    route: String,
    mode: Mode,
    headsign: String,
}

#[derive(Serialize)]
struct SquareStop {
    id: String,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    platform: Option<String>,
    lon: f64,
    lat: f64,
    departures: Vec<(usize, i64, u32)>,
}

#[derive(Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiveTrip {
    pub trip: String,
    vehicle: Option<String>,
    is_canceled: bool,
    passed_count: usize,
    arrivals: Vec<Option<i64>>,
    departures: Vec<Option<i64>>,
    skipped: Vec<usize>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TripSchedule {
    route: String,
    mode: Mode,
    shape: Option<String>,
    headsign: String,
    stops: Vec<TripStop>,
}

#[derive(Serialize)]
struct TripStop {
    id: String,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    platform: Option<String>,
    position: [f64; 2],
    arrival: i64,
    departure: i64,
}

#[derive(Serialize)]
pub struct StopSchedule {
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    platform: Option<String>,
    code: String,
    position: [f64; 2],
    trips: Vec<SquareTrip>,
    departures: Vec<(usize, i64, u32)>,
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

impl Timetable {
    pub fn load(
        &mut self,
        source: &Source,
        archive: &mut zip::ZipArchive<File>,
        today: NaiveDate,
        shapes: &HashMap<String, Shape>,
        national_stops: &mut HashMap<String, Vec<StopIndex>>,
        mut on_trip: impl FnMut(&Trip),
    ) -> anyhow::Result<()> {
        let city = source.id;
        let dates: Vec<NaiveDate> = SERVICE_DAYS
            .iter()
            .filter_map(|offset| today.checked_add_signed(TimeDelta::days(*offset)))
            .collect();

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
                        active
                            .entry(row.service_id.clone())
                            .or_default()
                            .push(*date);
                    }
                }
            }
        }
        for row in read_csv(archive.by_name("calendar_dates.txt")?).deserialize() {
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

        let mut routes = HashMap::new();
        for row in read_csv(archive.by_name("routes.txt")?).deserialize() {
            let row: RouteRow = row?;
            routes.insert(
                row.route_id,
                (row.route_short_name, Mode::from_route_type(row.route_type)),
            );
        }

        let mut instances: Vec<Instance> = Vec::new();
        let mut instances_by_trip: HashMap<String, Vec<usize>> = HashMap::new();
        for row in read_csv(archive.by_name("trips.txt")?).deserialize() {
            let row: Trip = row?;
            let (route, mode) = routes
                .get(&row.route_id)
                .cloned()
                .unwrap_or((String::new(), Mode::Bus));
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
                    midnight: service_midnight(*date)?,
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
                    let mode = self.trips[instances[trip_instances[0]].trip.0 as usize].mode;
                    let national_id = if row.digistop_id.is_empty() {
                        stop_id
                    } else {
                        row.digistop_id.as_str()
                    };
                    let merged = national_stops
                        .get(national_id)
                        .and_then(|candidates| {
                            candidates.iter().copied().find(|&candidate| {
                                let index = candidate.0 as usize;
                                let existing = &self.stops[index];
                                index < first_stop
                                    && existing.mode == mode
                                    && meters_between_coords(existing.lon, existing.lat, lon, lat)
                                        <= CROSS_FEED_MERGE_RADIUS_METERS
                            })
                        });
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
                                let (base, side) = split_side(&row.stop_name);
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
                                parent: Some(parent_station)
                                    .filter(|parent| !parent.is_empty())
                                    .map(|parent| format!("{city}:{parent}")),
                            });
                            national_stops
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
                self.trips[instance.trip.0 as usize]
                    .stop_times
                    .push(StopTime {
                        sequence,
                        stop,
                        arrival: (instance.midnight + arrival) as u32,
                        departure: (instance.midnight + departure) as u32,
                        is_timepoint,
                    });
            }
        }

        self.departures.resize_with(self.stops.len(), Vec::new);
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
                        self.patterns.push(Pattern {
                            shape: shape_key.clone(),
                            distances: shape.place(&points),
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
                let start_minutes = (first.departure() - instance.midnight) / 60 % (24 * 60);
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
        for departures in &mut self.departures {
            departures.sort_unstable();
            departures.shrink_to_fit();
        }

        Ok(())
    }

    pub fn find(&self, city: &str, trip: &TripDescriptor, now: i64) -> Option<TripIndex> {
        let date = trip.start_date.as_deref();
        if let Some(trip_id) = &trip.trip_id {
            let on_date = |date: &str| {
                self.trip_ids
                    .get(&format!("{city}:{date}:{trip_id}"))
                    .copied()
            };
            if let Some(matched) = date.and_then(on_date)
                && self.distance_to_now(matched, now) <= 6 * HOUR_SECONDS
            {
                return Some(matched);
            }
            let today = Helsinki.timestamp_opt(now, 0).single()?.date_naive();
            let nearby = SERVICE_DAYS
                .iter()
                .filter_map(|offset| today.checked_add_signed(TimeDelta::days(*offset)))
                .filter_map(|date| on_date(&date.format("%Y%m%d").to_string()))
                .chain(date.and_then(on_date));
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
        let start = stop_times
            .first()
            .map_or(i64::MAX, |stop_time| stop_time.departure());
        let end = stop_times
            .last()
            .map_or(i64::MIN, |stop_time| stop_time.arrival());
        (start - now).max(now - end).max(0)
    }

    fn closest(&self, trips: impl Iterator<Item = TripIndex>, now: i64) -> Option<TripIndex> {
        trips.min_by_key(|&trip| self.distance_to_now(trip, now))
    }

    pub fn stop_times(&self, trip: TripIndex) -> &[StopTime] {
        &self.trips[trip.0 as usize].stop_times
    }

    pub fn pattern(&self, trip: TripIndex) -> Option<&Pattern> {
        let pattern = self.trips[trip.0 as usize].pattern?;
        Some(&self.patterns[pattern.0 as usize])
    }

    pub fn stop_index(&self, id: &str) -> Option<StopIndex> {
        self.stop_indexes.get(id).copied()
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

    pub fn tile_departures(&self, x: u32, y: u32, hour: i64) -> TileDepartures {
        let tile_stops = self.tile_stops.get(&(x, y)).map_or(&[][..], Vec::as_slice);
        let between = |stop: &StopIndex, from: i64, to: i64| {
            let departures = &self.departures[stop.0 as usize];
            let start = departures.partition_point(|(time, ..)| *time < from);
            let end = departures.partition_point(|(time, ..)| *time < to);
            &departures[start..end]
        };
        let from = hour * HOUR_SECONDS;
        let mut until = hour + MIN_HOURS;
        while until < hour + MAX_HOURS {
            let count: usize = tile_stops
                .iter()
                .map(|stop| between(stop, from + HOUR_SECONDS, until * HOUR_SECONDS).len())
                .sum();
            if count >= FILL_DEPARTURES {
                break;
            }
            until += 1;
        }
        let mut trips = Vec::new();
        let mut trip_slots = HashMap::new();
        let stops = tile_stops
            .iter()
            .map(|stop_index| {
                let stop = &self.stops[stop_index.0 as usize];
                SquareStop {
                    id: stop.id.clone(),
                    name: stop.name.clone(),
                    platform: stop.platform.clone(),
                    lon: stop.lon,
                    lat: stop.lat,
                    departures: self.slotted(
                        between(stop_index, from, until * HOUR_SECONDS),
                        &mut trips,
                        &mut trip_slots,
                    ),
                }
            })
            .collect();
        TileDepartures { trips, stops }
    }

    fn slotted(
        &self,
        departures: &[(i64, TripIndex, u32)],
        trips: &mut Vec<SquareTrip>,
        trip_slots: &mut HashMap<TripIndex, usize>,
    ) -> Vec<(usize, i64, u32)> {
        departures
            .iter()
            .map(|(time, trip, position)| {
                let slot = *trip_slots.entry(*trip).or_insert_with(|| {
                    let scheduled = &self.trips[trip.0 as usize];
                    trips.push(SquareTrip {
                        id: scheduled.id.clone(),
                        route: scheduled.route.clone(),
                        mode: scheduled.mode,
                        headsign: scheduled.headsign.clone(),
                    });
                    trips.len() - 1
                });
                (slot, *time, *position)
            })
            .collect()
    }

    pub fn live_trip(
        &self,
        trip: TripIndex,
        tracked: &TrackedTrip,
        vehicle: Option<String>,
        now: i64,
    ) -> LiveTrip {
        let scheduled = &self.trips[trip.0 as usize];
        let statuses = tracked.stops(&scheduled.stop_times, now);
        let passed_count = statuses
            .iter()
            .take_while(|status| status.is_passed)
            .count();
        LiveTrip {
            trip: scheduled.id.clone(),
            vehicle,
            is_canceled: tracked.is_canceled,
            passed_count,
            arrivals: scheduled
                .stop_times
                .iter()
                .zip(&statuses)
                .map(|(stop_time, status)| {
                    status
                        .arrival
                        .map(|live_time| (live_time - stop_time.arrival() + 30).div_euclid(60))
                })
                .collect(),
            departures: scheduled
                .stop_times
                .iter()
                .zip(&statuses)
                .map(|(stop_time, status)| {
                    status
                        .departure
                        .map(|live_time| (live_time - stop_time.departure() + 30).div_euclid(60))
                })
                .collect(),
            skipped: statuses
                .iter()
                .enumerate()
                .filter(|(_, status)| status.is_skipped)
                .map(|(position, _)| position)
                .collect(),
        }
    }

    pub fn stop_schedule(&self, id: &str) -> Option<StopSchedule> {
        let index = self.stop_indexes.get(id)?.0 as usize;
        let stop = &self.stops[index];
        let mut trips = Vec::new();
        let departures = self.slotted(&self.departures[index], &mut trips, &mut HashMap::new());
        Some(StopSchedule {
            name: stop.name.clone(),
            platform: stop.platform.clone(),
            code: stop.code.clone(),
            position: [stop.lon, stop.lat],
            trips,
            departures,
        })
    }

    pub fn trip_id(&self, trip: TripIndex) -> &str {
        &self.trips[trip.0 as usize].id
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

    pub fn schedule(&self, trip: TripIndex) -> TripSchedule {
        let scheduled = &self.trips[trip.0 as usize];
        TripSchedule {
            route: scheduled.route.clone(),
            mode: scheduled.mode,
            shape: self.pattern(trip).map(|pattern| pattern.shape.clone()),
            headsign: scheduled.headsign.clone(),
            stops: scheduled
                .stop_times
                .iter()
                .map(|stop_time| {
                    let stop = &self.stops[stop_time.stop.0 as usize];
                    TripStop {
                        id: stop.id.clone(),
                        name: stop.name.clone(),
                        platform: stop.platform.clone(),
                        position: [stop.lon, stop.lat],
                        arrival: stop_time.arrival(),
                        departure: stop_time.departure(),
                    }
                })
                .collect(),
        }
    }
}

fn parse_date(text: &str) -> anyhow::Result<NaiveDate> {
    Ok(NaiveDate::parse_from_str(text, "%Y%m%d")?)
}

fn parse_seconds(text: &[u8]) -> Option<i64> {
    let text = std::str::from_utf8(text).ok()?;
    let mut parts = text.trim().split(':').map(|part| part.parse::<i64>().ok());
    let (hours, minutes, seconds) = (parts.next()??, parts.next()??, parts.next()??);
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
