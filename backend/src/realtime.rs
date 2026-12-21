use std::time::{Duration, Instant};

use chrono::Utc;
use opentelemetry::KeyValue;
use reqwest::StatusCode;
use reqwest::header::{ETAG, HeaderValue, IF_NONE_MATCH};
use tokio::sync::mpsc;

use crate::feeds::VehiclePosition;
use crate::gtfs::Network;
use crate::live::Input;
use crate::metrics::METRICS;
use crate::timetable::{StopTime, TripIndex};
use crate::tracker::Prediction;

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
enum TripRelationship {
    Scheduled = 0,
    Canceled = 3,
    Deleted = 7,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, prost::Enumeration)]
#[repr(i32)]
enum StopRelationship {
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
    #[prost(message, optional, tag = "3")]
    trip_update: Option<TripUpdate>,
    #[prost(message, optional, tag = "4")]
    pub vehicle: Option<VehiclePosition>,
    #[prost(message, optional, tag = "5")]
    pub alert: Option<crate::alerts::GtfsAlert>,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct TripUpdate {
    #[prost(message, optional, tag = "1")]
    trip: Option<TripDescriptor>,
    #[prost(message, repeated, tag = "2")]
    stop_time_update: Vec<StopTimeUpdate>,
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
struct StopTimeUpdate {
    #[prost(uint32, optional, tag = "1")]
    stop_sequence: Option<u32>,
    #[prost(message, optional, tag = "2")]
    arrival: Option<StopTimeEvent>,
    #[prost(message, optional, tag = "3")]
    departure: Option<StopTimeEvent>,
    #[prost(string, optional, tag = "4")]
    stop_id: Option<String>,
    #[prost(enumeration = "StopRelationship", optional, tag = "5")]
    schedule_relationship: Option<i32>,
}

#[derive(Clone, PartialEq, prost::Message)]
struct StopTimeEvent {
    #[prost(int32, optional, tag = "1")]
    delay: Option<i32>,
    #[prost(int64, optional, tag = "2")]
    time: Option<i64>,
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
    pub url: &'static str,
    pub every: Duration,
    pub login: Option<Login>,
    pub to_input: fn(&'static str, FeedMessage) -> Input,
}

pub async fn poll(
    spec: Poll,
    client: reqwest::Client,
    inputs: mpsc::UnboundedSender<Input>,
) {
    let Poll {
        city,
        kind,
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
            METRICS
                .feed_last_received_at
                .record(Utc::now().timestamp(), &feed);
        }
        let wait = match result {
            Ok(Some(feed)) => {
                failures = 0;
                if inputs.send(to_input(city, feed)).is_err() {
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
                let backoff = every
                    .saturating_mul(1u32 << failures.min(4))
                    .min(Duration::from_secs(60));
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
    let mut request = client.get(url);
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
    let bytes = response.bytes().await?;
    let feed = <FeedMessage as prost::Message>::decode(bytes)?;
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
