use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::{Duration, Instant};

use chrono::Utc;
use opentelemetry::KeyValue;
use reqwest::StatusCode;
use reqwest::header::{ETAG, HeaderValue, IF_NONE_MATCH};
use tokio::sync::mpsc;

use crate::feed_health::{FeedHealth, FeedKind, FeedState};
use crate::feeds::{self, Vehicle, VehiclePosition};
use crate::gtfs::Network;
use crate::live::Input;
use crate::metrics::METRICS;
use crate::timetable::{StopTime, TripIndex};
use crate::tracker::Prediction;
use crate::{MAX_FEED_RESPONSE_BYTES, read_bounded_bytes};

const POLL_TIMEOUT: Duration = Duration::from_secs(10);
pub const MAX_VEHICLE_AGE_SECONDS: i64 = 90;
const SEEN_KEEP_SECONDS: i64 = 5 * 60;
const MQTT_STALE_SECONDS: i64 = 30;
const MQTT_STALL_WARN_SECONDS: i64 = 20;
const MQTT_RECENTLY_ACTIVE_SECONDS: i64 = 5 * 60;
const MQTT_STARTUP_GRACE_SECONDS: i64 = 15;
const MQTT_FRESH_VEHICLE_AGE_SECONDS: i64 = 45;
const MQTT_RECOVERY_GAP_SECONDS: i64 = 5;
const MQTT_RECOVERY_LAG_SECONDS: i64 = 15;
const MAX_FRESH_CLOCK_LEAD_SECONDS: i64 = 30;
const MQTT_CHECK_EVERY: Duration = Duration::from_secs(5);
const VERIFY_IDLE_EVERY: Duration = Duration::from_secs(30);
pub const WALTTI_VEHICLE_POSITIONS_EVERY: Duration = Duration::from_secs(2);
pub const WALTTI_TRIP_UPDATES_EVERY: Duration = Duration::from_secs(30);

pub const WALTTI_VEHICLE_POSITIONS: &[(&str, &str)] = &[
    (
        "tampere",
        "https://data.waltti.fi/tampere/api/gtfsrealtime/v1.0/feed/vehicleposition",
    ),
    (
        "oulu",
        "https://data.waltti.fi/oulu/api/gtfsrealtime/v1.0/feed/vehicleposition",
    ),
    (
        "linkki",
        "https://data.waltti.fi/jyvaskyla/api/gtfsrealtime/v1.0/feed/vehicleposition",
    ),
    (
        "lahti",
        "https://data.waltti.fi/lahti/api/gtfsrealtime/v1.0/feed/vehicleposition",
    ),
    (
        "joensuu",
        "https://data.waltti.fi/joensuu/api/gtfsrealtime/v1.0/feed/vehicleposition",
    ),
];

pub const WALTTI_TRIP_UPDATES: &[(&str, &str)] = &[
    (
        "oulu",
        "https://data.waltti.fi/oulu/api/gtfsrealtime/v1.0/feed/tripupdate",
    ),
    (
        "linkki",
        "https://data.waltti.fi/jyvaskyla/api/gtfsrealtime/v1.0/feed/tripupdate",
    ),
    (
        "lahti",
        "https://data.waltti.fi/lahti/api/gtfsrealtime/v1.0/feed/tripupdate",
    ),
    (
        "joensuu",
        "https://data.waltti.fi/joensuu/api/gtfsrealtime/v1.0/feed/tripupdate",
    ),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, prost::Enumeration)]
#[repr(i32)]
pub enum TripRelationship {
    Scheduled = 0,
    Canceled = 3,
    Deleted = 7,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, prost::Enumeration)]
#[repr(i32)]
pub enum StopRelationship {
    Scheduled = 0,
    Skipped = 1,
    NoData = 2,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct FeedMessage {
    #[prost(message, optional, tag = "1")]
    pub header: Option<FeedHeader>,
    #[prost(message, repeated, tag = "2")]
    pub entity: Vec<FeedEntity>,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct FeedHeader {
    #[prost(uint64, optional, tag = "3")]
    pub timestamp: Option<u64>,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct FeedEntity {
    #[prost(string, optional, tag = "1")]
    pub id: Option<String>,
    #[prost(message, optional, tag = "3")]
    pub trip_update: Option<TripUpdate>,
    #[prost(message, optional, tag = "4")]
    pub vehicle: Option<VehiclePosition>,
    #[prost(message, optional, tag = "5")]
    pub alert: Option<crate::alerts::GtfsAlert>,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct TripUpdate {
    #[prost(message, optional, tag = "1")]
    pub trip: Option<TripDescriptor>,
    #[prost(message, repeated, tag = "2")]
    pub stop_time_update: Vec<StopTimeUpdate>,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct TripDescriptor {
    #[prost(string, optional, tag = "1")]
    pub trip_id: Option<String>,
    #[prost(string, optional, tag = "2")]
    pub start_time: Option<String>,
    #[prost(string, optional, tag = "3")]
    pub start_date: Option<String>,
    #[prost(enumeration = "TripRelationship", optional, tag = "4")]
    pub schedule_relationship: Option<i32>,
    #[prost(string, optional, tag = "5")]
    pub route_id: Option<String>,
    #[prost(uint32, optional, tag = "6")]
    pub direction_id: Option<u32>,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct StopTimeUpdate {
    #[prost(uint32, optional, tag = "1")]
    pub stop_sequence: Option<u32>,
    #[prost(message, optional, tag = "2")]
    pub arrival: Option<StopTimeEvent>,
    #[prost(message, optional, tag = "3")]
    pub departure: Option<StopTimeEvent>,
    #[prost(string, optional, tag = "4")]
    pub stop_id: Option<String>,
    #[prost(enumeration = "StopRelationship", optional, tag = "5")]
    pub schedule_relationship: Option<i32>,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct StopTimeEvent {
    #[prost(int32, optional, tag = "1")]
    pub delay: Option<i32>,
    #[prost(int64, optional, tag = "2")]
    pub time: Option<i64>,
}

pub fn trip_updates(city: &'static str, feed: FeedMessage) -> Input {
    Input::TripUpdates {
        city,
        updates: feed
            .entity
            .into_iter()
            .filter_map(|entity| entity.trip_update)
            .collect(),
    }
}

pub fn parse_hsl_trip_updates(_topic: &str, payload: &[u8]) -> Option<Input> {
    let feed = <FeedMessage as prost::Message>::decode(payload).ok()?;
    Some(trip_updates("hsl", feed))
}

#[derive(Clone)]
pub struct Login {
    pub id: String,
    pub secret: String,
}

pub struct Poll {
    pub city: &'static str,
    pub kind: &'static str,
    pub health_kind: FeedKind,
    pub url: &'static str,
    pub every: Duration,
    pub login: Option<Login>,
    pub to_input: fn(&'static str, FeedMessage) -> Input,
}

pub fn poll_backoff(every: Duration, failures: u32) -> Duration {
    every
        .saturating_mul(1u32 << failures.min(4))
        .min(Duration::from_secs(60))
}

struct CityMqtt {
    received_at: AtomicI64,
    latest_vehicle_time: AtomicI64,
}

pub struct MqttFreshness {
    cities: HashMap<&'static str, CityMqtt>,
}

impl MqttFreshness {
    pub fn new(cities: impl IntoIterator<Item = &'static str>, started_at: i64) -> Self {
        let initial_received = started_at - (MQTT_STALE_SECONDS - MQTT_STARTUP_GRACE_SECONDS);
        let cities = cities
            .into_iter()
            .map(|city| {
                (
                    city,
                    CityMqtt {
                        received_at: AtomicI64::new(initial_received),
                        latest_vehicle_time: AtomicI64::new(0),
                    },
                )
            })
            .collect();
        Self { cities }
    }

    pub fn record(&self, city: &str, vehicle_time: u64, now: i64) {
        let Some(state) = self.cities.get(city) else {
            return;
        };
        let Ok(vehicle_time) = i64::try_from(vehicle_time) else {
            return;
        };
        if now - vehicle_time > MQTT_FRESH_VEHICLE_AGE_SECONDS
            || vehicle_time > now + MAX_FRESH_CLOCK_LEAD_SECONDS
        {
            return;
        }
        state.received_at.store(now, Ordering::Relaxed);
        state
            .latest_vehicle_time
            .fetch_max(vehicle_time, Ordering::Relaxed);
    }

    pub(crate) fn snapshot(&self, city: &str) -> (i64, i64) {
        match self.cities.get(city) {
            Some(state) => (
                state.received_at.load(Ordering::Relaxed),
                state.latest_vehicle_time.load(Ordering::Relaxed),
            ),
            None => (0, 0),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BeforePoll {
    TrustMqtt(Duration),
    RecoveredToMqtt(Duration),
    Fetch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PollResult {
    Updated { max_live_time: Option<i64> },
    NotModified,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AfterPoll {
    EnteredFallback(Duration),
    StayFallback(Duration),
    PausedFallback(Duration),
    StayMqtt(Duration),
}

struct FallbackState {
    is_fallback: bool,
    recovery_first_at: Option<i64>,
    last_http_live_at: i64,
    every: Duration,
}

impl FallbackState {
    fn new(every: Duration) -> Self {
        Self {
            is_fallback: false,
            recovery_first_at: None,
            last_http_live_at: 0,
            every,
        }
    }

    fn before_poll(&mut self, now: i64, mqtt_received_at: i64, mqtt_vehicle_time: i64) -> BeforePoll {
        let is_mqtt_recent = now - mqtt_received_at < MQTT_STALE_SECONDS;
        if !self.is_fallback {
            if is_mqtt_recent {
                return BeforePoll::TrustMqtt(MQTT_CHECK_EVERY);
            }
            return BeforePoll::Fetch;
        }

        let is_mqtt_caught_up = is_mqtt_recent
            && mqtt_vehicle_time + MQTT_RECOVERY_LAG_SECONDS >= self.last_http_live_at;
        if is_mqtt_caught_up {
            match self.recovery_first_at {
                None => self.recovery_first_at = Some(mqtt_received_at),
                Some(first_at) if mqtt_received_at - first_at >= MQTT_RECOVERY_GAP_SECONDS => {
                    self.is_fallback = false;
                    self.recovery_first_at = None;
                    self.last_http_live_at = 0;
                    return BeforePoll::RecoveredToMqtt(MQTT_CHECK_EVERY);
                }
                Some(_) => {}
            }
        } else {
            self.recovery_first_at = None;
        }
        BeforePoll::Fetch
    }

    fn after_poll(&mut self, now: i64, mqtt_vehicle_time: i64, result: PollResult) -> AfterPoll {
        match result {
            PollResult::Updated {
                max_live_time: Some(max_live_time),
            } => {
                self.last_http_live_at = self.last_http_live_at.max(max_live_time);
                if self.is_fallback {
                    AfterPoll::StayFallback(self.every)
                } else if max_live_time > mqtt_vehicle_time {
                    self.is_fallback = true;
                    self.recovery_first_at = None;
                    AfterPoll::EnteredFallback(self.every)
                } else {
                    AfterPoll::StayMqtt(VERIFY_IDLE_EVERY)
                }
            }
            PollResult::Updated {
                max_live_time: None,
            } => {
                if self.is_fallback {
                    self.is_fallback = false;
                    self.recovery_first_at = None;
                    self.last_http_live_at = 0;
                    AfterPoll::PausedFallback(VERIFY_IDLE_EVERY)
                } else {
                    AfterPoll::StayMqtt(VERIFY_IDLE_EVERY)
                }
            }
            PollResult::NotModified => {
                if self.is_fallback {
                    if now - self.last_http_live_at <= MAX_VEHICLE_AGE_SECONDS {
                        AfterPoll::StayFallback(self.every)
                    } else {
                        self.is_fallback = false;
                        self.recovery_first_at = None;
                        self.last_http_live_at = 0;
                        AfterPoll::PausedFallback(VERIFY_IDLE_EVERY)
                    }
                } else {
                    AfterPoll::StayMqtt(VERIFY_IDLE_EVERY)
                }
            }
        }
    }
}

pub async fn poll(
    spec: Poll,
    client: reqwest::Client,
    inputs: mpsc::UnboundedSender<Input>,
    health: Arc<FeedHealth>,
) {
    let Poll {
        city,
        kind,
        health_kind,
        url,
        every,
        login,
        to_input,
    } = spec;
    let mut etag = None;
    let mut failures = 0u32;
    let feed = [KeyValue::new("feed", format!("{city}-{kind}"))];

    loop {
        if inputs.is_closed() {
            return;
        }
        let started_at = Instant::now();
        let result = fetch(&client, url, login.as_ref(), &mut etag).await;
        let outcome = match &result {
            Ok(Some(_)) => "updated",
            Ok(None) => "not_modified",
            Err(_) => "error",
        };
        METRICS.feed_poll_duration.record(
            started_at.elapsed().as_secs_f64(),
            &[
                KeyValue::new("url.full", url),
                KeyValue::new("outcome", outcome),
            ],
        );
        if result.is_ok() {
            let now = Utc::now().timestamp();
            METRICS.feed_last_received_at.record(now, &feed);
            health.report_poll_ok(city, health_kind, now);
        }
        let wait = match result {
            Ok(Some(message)) => {
                failures = 0;
                if inputs.send(to_input(city, message)).is_err() {
                    return;
                }
                every
            }
            Ok(None) => {
                failures = 0;
                every
            }
            Err(error) => {
                failures = failures.saturating_add(1);
                let backoff = poll_backoff(every, failures);
                health.report_poll_error(city, health_kind, failures, backoff, Utc::now().timestamp());
                tracing::warn!(url, %error, retry_in = ?backoff, "fetch failed");
                backoff
            }
        };
        tokio::time::sleep(wait).await;
    }
}

pub fn filter_fresh_vehicles(
    seen: &mut HashMap<String, u64>,
    vehicles: Vec<Vehicle>,
    now: i64,
) -> Vec<Vehicle> {
    let min_time = now.saturating_sub(MAX_VEHICLE_AGE_SECONDS);
    let keep_since = now.saturating_sub(SEEN_KEEP_SECONDS);
    seen.retain(|_, &mut last_time| i64::try_from(last_time).is_ok_and(|time| time >= keep_since));

    let mut fresh = Vec::with_capacity(vehicles.len());
    for vehicle in vehicles {
        let Ok(time) = i64::try_from(vehicle.time) else {
            continue;
        };
        if time < min_time {
            continue;
        }
        if seen.get(&vehicle.id).is_some_and(|&last| vehicle.time <= last) {
            continue;
        }
        seen.insert(vehicle.id.clone(), vehicle.time);
        fresh.push(vehicle);
    }
    fresh
}

fn fallback_trust_health(
    now: i64,
    mqtt_received_at: i64,
    mqtt_vehicle_time: i64,
    is_broker_down: bool,
) -> (FeedState, Option<i64>) {
    if mqtt_vehicle_time == 0 {
        return (FeedState::Idle, None);
    }
    let is_recently_active = now - mqtt_received_at <= MQTT_RECENTLY_ACTIVE_SECONDS;
    if is_recently_active
        && (is_broker_down || now - mqtt_received_at >= MQTT_STALL_WARN_SECONDS)
    {
        let next_at = (mqtt_received_at + MQTT_STALE_SECONDS).max(now + 1);
        (FeedState::Checking, Some(next_at))
    } else if is_recently_active {
        (FeedState::Ok, None)
    } else {
        (FeedState::Idle, None)
    }
}

pub struct VehiclePoll {
    pub city: &'static str,
    pub url: &'static str,
    pub every: Duration,
    pub login: Option<Login>,
}

pub async fn poll_vehicles(
    spec: VehiclePoll,
    mqtt: Arc<MqttFreshness>,
    client: reqwest::Client,
    inputs: mpsc::UnboundedSender<Input>,
    health: Arc<FeedHealth>,
) {
    let VehiclePoll {
        city,
        url,
        every,
        login,
    } = spec;
    let mut etag = None;
    let mut failures = 0u32;
    let mut seen = HashMap::new();
    let mut state = FallbackState::new(every);
    let feed = [KeyValue::new("feed", format!("{city}-vehicle-positions"))];

    loop {
        if inputs.is_closed() {
            return;
        }
        let now = Utc::now().timestamp();
        let (mqtt_received_at, mqtt_vehicle_time) = mqtt.snapshot(city);
        let is_recently_active =
            mqtt_vehicle_time > 0 && now - mqtt_received_at <= MQTT_RECENTLY_ACTIVE_SECONDS;
        match state.before_poll(now, mqtt_received_at, mqtt_vehicle_time) {
            BeforePoll::TrustMqtt(wait) => {
                let is_broker_down = health.is_digitransit_down();
                let (next_state, next_at) =
                    fallback_trust_health(now, mqtt_received_at, mqtt_vehicle_time, is_broker_down);
                health.set(city, FeedKind::Vehicles, next_state, next_at, now);
                etag = None;
                failures = 0;
                seen.clear();
                tokio::time::sleep(wait).await;
                continue;
            }
            BeforePoll::RecoveredToMqtt(wait) => {
                tracing::info!(city, "mqtt recovered, stopping http fallback");
                health.set(city, FeedKind::Vehicles, FeedState::Ok, None, now);
                etag = None;
                failures = 0;
                seen.clear();
                tokio::time::sleep(wait).await;
                continue;
            }
            BeforePoll::Fetch => {
                if !state.is_fallback && is_recently_active {
                    health.set(city, FeedKind::Vehicles, FeedState::Checking, None, now);
                }
            }
        }

        let started_at = Instant::now();
        let result = fetch(&client, url, login.as_ref(), &mut etag).await;
        let outcome = match &result {
            Ok(Some(_)) => "updated",
            Ok(None) => "not_modified",
            Err(_) => "error",
        };
        METRICS.feed_poll_duration.record(
            started_at.elapsed().as_secs_f64(),
            &[
                KeyValue::new("url.full", url),
                KeyValue::new("outcome", outcome),
            ],
        );
        if result.is_ok() {
            METRICS
                .feed_last_received_at
                .record(Utc::now().timestamp(), &feed);
        }

        let now = Utc::now().timestamp();
        let (_, mqtt_vehicle_time) = mqtt.snapshot(city);
        let wait = match result {
            Ok(Some(message)) => {
                failures = 0;
                let vehicles = feeds::vehicle_positions(city, message);
                let min_time = now.saturating_sub(MAX_VEHICLE_AGE_SECONDS);
                let max_time = now.saturating_add(MAX_FRESH_CLOCK_LEAD_SECONDS);
                let max_live_time = vehicles
                    .iter()
                    .filter_map(|vehicle| i64::try_from(vehicle.time).ok())
                    .filter(|&time| time >= min_time && time <= max_time)
                    .max();
                let transition =
                    state.after_poll(now, mqtt_vehicle_time, PollResult::Updated { max_live_time });
                let wait = match transition {
                    AfterPoll::EnteredFallback(wait) => {
                        tracing::warn!(city, "mqtt stale, falling back to http polling");
                        health.set(city, FeedKind::Vehicles, FeedState::Fallback, None, now);
                        wait
                    }
                    AfterPoll::StayFallback(wait) => {
                        health.set(city, FeedKind::Vehicles, FeedState::Fallback, None, now);
                        wait
                    }
                    AfterPoll::PausedFallback(wait) => {
                        tracing::info!(city, "no active vehicles, pausing http fallback");
                        health.set(city, FeedKind::Vehicles, FeedState::Idle, None, now);
                        seen.clear();
                        wait
                    }
                    AfterPoll::StayMqtt(wait) => {
                        health.set(city, FeedKind::Vehicles, FeedState::Idle, None, now);
                        wait
                    }
                };
                if state.is_fallback {
                    let fresh = filter_fresh_vehicles(&mut seen, vehicles, now);
                    if !fresh.is_empty() && inputs.send(Input::Vehicles(fresh)).is_err() {
                        return;
                    }
                }
                wait
            }
            Ok(None) => {
                failures = 0;
                match state.after_poll(now, mqtt_vehicle_time, PollResult::NotModified) {
                    AfterPoll::PausedFallback(wait) => {
                        tracing::info!(city, "no active vehicles, pausing http fallback");
                        health.set(city, FeedKind::Vehicles, FeedState::Idle, None, now);
                        seen.clear();
                        wait
                    }
                    AfterPoll::StayFallback(wait) | AfterPoll::EnteredFallback(wait) => {
                        health.set(city, FeedKind::Vehicles, FeedState::Fallback, None, now);
                        wait
                    }
                    AfterPoll::StayMqtt(wait) => {
                        health.set(city, FeedKind::Vehicles, FeedState::Idle, None, now);
                        wait
                    }
                }
            }
            Err(error) => {
                failures = failures.saturating_add(1);
                let backoff = poll_backoff(every, failures);
                let retry_at = now + i64::try_from(backoff.as_secs().max(1)).unwrap_or(60);
                if failures >= 2 {
                    health.set(city, FeedKind::Vehicles, FeedState::Down, Some(retry_at), now);
                } else if !state.is_fallback && is_recently_active {
                    health.set(city, FeedKind::Vehicles, FeedState::Checking, Some(retry_at), now);
                }
                tracing::warn!(url, %error, retry_in = ?backoff, "fetch failed");
                backoff
            }
        };
        tokio::time::sleep(wait).await;
    }
}

async fn fetch(
    client: &reqwest::Client,
    url: &str,
    login: Option<&Login>,
    etag: &mut Option<HeaderValue>,
) -> anyhow::Result<Option<FeedMessage>> {
    let mut request = client.get(url).timeout(POLL_TIMEOUT);
    if let Some(login) = login {
        request = request.basic_auth(&login.id, Some(&login.secret));
    }
    if let Some(etag) = etag.as_ref() {
        request = request.header(IF_NONE_MATCH, etag);
    }
    let response = request.send().await?.error_for_status()?;
    if response.status() == StatusCode::NOT_MODIFIED {
        return Ok(None);
    }
    let next_etag = response.headers().get(ETAG).cloned();
    if next_etag.is_some() && next_etag == *etag {
        let _ = response.bytes().await;
        return Ok(None);
    }
    let bytes = read_bounded_bytes(response, MAX_FEED_RESPONSE_BYTES).await?;
    let feed = <FeedMessage as prost::Message>::decode(bytes.as_slice())?;
    *etag = next_etag;
    Ok(Some(feed))
}

pub fn match_trip(
    network: &Network,
    city: &str,
    update: TripUpdate,
    now: i64,
) -> Option<(TripIndex, bool, Vec<Option<Prediction>>)> {
    let descriptor = update.trip?;
    let is_canceled = matches!(
        descriptor.schedule_relationship(),
        TripRelationship::Canceled | TripRelationship::Deleted
    );
    let trip = network.timetable.find(city, &descriptor, now)?;

    let stop_times = network.timetable.stop_times(trip);
    let delayed = |stop_time: &StopTime, arrival: i64, departure: i64| Prediction {
        arrival: Some(stop_time.arrival() + arrival),
        departure: Some(stop_time.departure() + departure),
        is_skipped: false,
    };
    let propagate_stop = |stop_time: &StopTime, delay: &mut Option<i64>| -> Option<Prediction> {
        let d = (*delay)?;
        if stop_time.is_timepoint {
            let arrival = stop_time.arrival() + d;
            let departure = arrival.max(stop_time.departure());
            *delay = Some((departure - stop_time.departure()).max(0));
            Some(Prediction {
                arrival: Some(arrival),
                departure: Some(departure),
                is_skipped: false,
            })
        } else {
            Some(delayed(stop_time, d, d))
        }
    };
    let mut stops: Vec<Option<Prediction>> = vec![None; stop_times.len()];
    let mut position = 0;
    let mut delay = None;
    for stop_update in &update.stop_time_update {
        let by_sequence = stop_update.stop_sequence.and_then(|sequence| {
            stop_times[position..]
                .iter()
                .position(|stop_time| stop_time.sequence == sequence)
        });
        let by_stop_id = || {
            let stop_id = stop_update.stop_id.as_deref()?;
            let target = network.timetable.stop_index(&format!("{city}:{stop_id}"))?;
            stop_times[position..]
                .iter()
                .position(|stop_time| stop_time.stop() == target)
        };
        let Some(offset) = by_sequence.or_else(by_stop_id) else {
            continue;
        };
        for index in position..position + offset {
            stops[index] = propagate_stop(&stop_times[index], &mut delay);
        }
        position += offset;

        let stop_time = &stop_times[position];
        match stop_update.schedule_relationship() {
            StopRelationship::NoData => delay = None,
            StopRelationship::Skipped => {
                stops[position] = Some(Prediction {
                    arrival: None,
                    departure: None,
                    is_skipped: true,
                });
            }
            StopRelationship::Scheduled => {
                let event_delay = |event: &Option<StopTimeEvent>, scheduled: i64| {
                    let event = event.as_ref()?;
                    event
                        .delay
                        .map(i64::from)
                        .or(event.time.map(|time| time - scheduled))
                };
                let raw_arrival = event_delay(&stop_update.arrival, stop_time.arrival());
                let raw_departure = event_delay(&stop_update.departure, stop_time.departure());
                let arrival = raw_arrival.or(raw_departure).or(delay);
                let departure = match (raw_departure, arrival) {
                    (Some(dep), _) => Some(dep),
                    (None, Some(arr)) if stop_time.is_timepoint => {
                        let predicted_arr = stop_time.arrival() + arr;
                        let clamped_dep = predicted_arr.max(stop_time.departure());
                        Some(clamped_dep - stop_time.departure())
                    }
                    (None, Some(arr)) => Some(arr),
                    (None, None) => None,
                };
                stops[position] = arrival
                    .zip(departure)
                    .map(|(arrival, departure)| delayed(stop_time, arrival, departure));
                delay = departure;
            }
        }
        position += 1;
    }
    for index in position..stops.len() {
        stops[index] = propagate_stop(&stop_times[index], &mut delay);
    }

    Some((trip, is_canceled, stops))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_vehicle(id: &str, time: u64) -> Vehicle {
        Vehicle {
            id: id.to_string(),
            city: "oulu".to_string(),
            mode: String::new(),
            route: String::new(),
            lat: 65.01,
            lon: 25.47,
            time,
            speed: None,
            heading: None,
            acceleration: None,
            is_door_open: None,
            is_at_stop: None,
            trip: None,
            stop_sequence: None,
            stop_status: None,
            is_dead_reckoned: false,
        }
    }

    #[test]
    fn filter_fresh_vehicles_dedupes_unchanged_and_drops_stale() {
        let mut seen = HashMap::new();
        let now = 1_797_888_500i64;

        let first = filter_fresh_vehicles(
            &mut seen,
            vec![
                sample_vehicle("oulu:1", (now - 2) as u64),
                sample_vehicle("oulu:stale", (now - MAX_VEHICLE_AGE_SECONDS - 1) as u64),
            ],
            now,
        );
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].id, "oulu:1");

        let unchanged = filter_fresh_vehicles(
            &mut seen,
            vec![sample_vehicle("oulu:1", (now - 2) as u64)],
            now + 2,
        );
        assert!(unchanged.is_empty());

        let updated = filter_fresh_vehicles(
            &mut seen,
            vec![sample_vehicle("oulu:1", (now + 1) as u64)],
            now + 2,
        );
        assert_eq!(updated.len(), 1);
        assert_eq!(updated[0].time, (now + 1) as u64);

        let after_eviction = filter_fresh_vehicles(&mut seen, Vec::new(), now + SEEN_KEEP_SECONDS + 10);
        assert!(after_eviction.is_empty());
        assert!(seen.is_empty());
    }

    #[test]
    fn mqtt_freshness_rejects_lagging_and_future_clocks() {
        let now = 1_797_888_500i64;
        let mqtt = MqttFreshness::new(["oulu"], now);
        let (initial_received, initial_vehicle) = mqtt.snapshot("oulu");
        assert_eq!(
            initial_received,
            now - (MQTT_STALE_SECONDS - MQTT_STARTUP_GRACE_SECONDS)
        );
        assert_eq!(initial_vehicle, 0);

        mqtt.record("oulu", (now - MQTT_FRESH_VEHICLE_AGE_SECONDS - 1) as u64, now + 5);
        assert_eq!(mqtt.snapshot("oulu"), (initial_received, 0));

        mqtt.record(
            "oulu",
            (now + 5 + MAX_FRESH_CLOCK_LEAD_SECONDS + 1) as u64,
            now + 5,
        );
        assert_eq!(mqtt.snapshot("oulu"), (initial_received, 0));

        mqtt.record("oulu", (now + 3) as u64, now + 5);
        assert_eq!(mqtt.snapshot("oulu"), (now + 5, now + 3));

        mqtt.record("oulu", (now + 1) as u64, now + 8);
        assert_eq!(mqtt.snapshot("oulu"), (now + 8, now + 3));
    }

    #[test]
    fn fallback_verifies_quiet_cities_without_entering_fast_polling() {
        let start = 1_797_888_500i64;
        let mqtt = MqttFreshness::new(["joensuu"], start);
        let mut state = FallbackState::new(WALTTI_VEHICLE_POSITIONS_EVERY);

        let (rec, veh) = mqtt.snapshot("joensuu");
        assert_eq!(
            state.before_poll(start + 10, rec, veh),
            BeforePoll::TrustMqtt(MQTT_CHECK_EVERY)
        );

        assert_eq!(
            state.before_poll(start + MQTT_STARTUP_GRACE_SECONDS, rec, veh),
            BeforePoll::Fetch
        );
        assert_eq!(
            state.after_poll(
                start + MQTT_STARTUP_GRACE_SECONDS,
                veh,
                PollResult::Updated {
                    max_live_time: None
                }
            ),
            AfterPoll::StayMqtt(VERIFY_IDLE_EVERY)
        );
        assert!(!state.is_fallback);

        mqtt.record("joensuu", (start + 20) as u64, start + 20);
        let (rec, veh) = mqtt.snapshot("joensuu");
        assert_eq!(
            state.before_poll(start + 20 + MQTT_STALE_SECONDS, rec, veh),
            BeforePoll::Fetch
        );
        assert_eq!(
            state.after_poll(
                start + 20 + MQTT_STALE_SECONDS,
                veh,
                PollResult::Updated {
                    max_live_time: Some(start + 20)
                }
            ),
            AfterPoll::StayMqtt(VERIFY_IDLE_EVERY)
        );
        assert!(!state.is_fallback);
    }

    #[test]
    fn fallback_enters_on_stale_mqtt_and_requires_sustained_recovery() {
        let start = 1_797_888_500i64;
        let mqtt = MqttFreshness::new(["tampere"], start);
        let mut state = FallbackState::new(WALTTI_VEHICLE_POSITIONS_EVERY);

        mqtt.record("tampere", start as u64, start);
        let t_stale = start + MQTT_STALE_SECONDS;
        let (rec, veh) = mqtt.snapshot("tampere");
        assert_eq!(state.before_poll(t_stale, rec, veh), BeforePoll::Fetch);
        assert_eq!(
            state.after_poll(
                t_stale,
                veh,
                PollResult::Updated {
                    max_live_time: Some(t_stale - 1)
                }
            ),
            AfterPoll::EnteredFallback(WALTTI_VEHICLE_POSITIONS_EVERY)
        );
        assert!(state.is_fallback);

        mqtt.record("tampere", (t_stale + 1) as u64, t_stale + 2);
        let (rec, veh) = mqtt.snapshot("tampere");
        assert_eq!(state.before_poll(t_stale + 2, rec, veh), BeforePoll::Fetch);
        assert_eq!(state.before_poll(t_stale + 10, rec, veh), BeforePoll::Fetch);
        assert!(state.is_fallback);

        mqtt.record(
            "tampere",
            (t_stale + 11) as u64,
            t_stale + 2 + MQTT_RECOVERY_GAP_SECONDS,
        );
        let (rec, veh) = mqtt.snapshot("tampere");
        assert_eq!(
            state.before_poll(t_stale + 2 + MQTT_RECOVERY_GAP_SECONDS, rec, veh),
            BeforePoll::RecoveredToMqtt(MQTT_CHECK_EVERY)
        );
        assert!(!state.is_fallback);
    }

    #[test]
    fn fallback_pauses_when_http_feed_goes_empty_or_stale() {
        let start = 1_797_888_500i64;
        let mut state = FallbackState::new(WALTTI_VEHICLE_POSITIONS_EVERY);

        assert_eq!(
            state.after_poll(
                start,
                0,
                PollResult::Updated {
                    max_live_time: Some(start - 2)
                }
            ),
            AfterPoll::EnteredFallback(WALTTI_VEHICLE_POSITIONS_EVERY)
        );
        assert_eq!(
            state.after_poll(start + 10, 0, PollResult::NotModified),
            AfterPoll::StayFallback(WALTTI_VEHICLE_POSITIONS_EVERY)
        );
        assert_eq!(
            state.after_poll(
                start + MAX_VEHICLE_AGE_SECONDS + 1,
                0,
                PollResult::NotModified
            ),
            AfterPoll::PausedFallback(VERIFY_IDLE_EVERY)
        );
        assert!(!state.is_fallback);
    }

    #[test]
    fn trust_health_warns_only_for_active_cities_stalling_or_when_broker_down() {
        let t = 1_797_888_500i64;
        assert_eq!(fallback_trust_health(t, t - 25, 0, true), (FeedState::Idle, None));
        assert_eq!(fallback_trust_health(t, t - 10, t - 12, false), (FeedState::Ok, None));
        assert_eq!(
            fallback_trust_health(t, t - 20, t - 22, false),
            (FeedState::Checking, Some(t - 20 + MQTT_STALE_SECONDS))
        );
        assert_eq!(
            fallback_trust_health(t, t - 5, t - 6, true),
            (FeedState::Checking, Some(t - 5 + MQTT_STALE_SECONDS))
        );
    }
}
