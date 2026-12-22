use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::Utc;
use opentelemetry::KeyValue;
use serde::Deserialize;
use tokio::sync::mpsc;

use crate::feed_health::{FeedHealth, FeedKind};
use crate::feeds::{Vehicle, VehicleStopStatus};
use crate::live::Input;
use crate::metrics::METRICS;
use crate::realtime::{
    MAX_VEHICLE_AGE_SECONDS, StopRelationship, StopTimeEvent, StopTimeUpdate, TripDescriptor,
    TripRelationship, TripUpdate, filter_fresh_vehicles, poll_backoff,
};
use crate::{MAX_FEED_RESPONSE_BYTES, read_bounded_bytes};

const URL: &str = "https://data.foli.fi/siri/vm";
const EVERY: Duration = Duration::from_secs(3);
const TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Deserialize)]
struct Response {
    #[serde(default)]
    result: Option<ResultBody>,
}

#[derive(Deserialize)]
struct ResultBody {
    #[serde(default)]
    vehicles: Option<HashMap<String, FoliVehicle>>,
}

#[derive(Deserialize)]
struct FoliVehicle {
    #[serde(default)]
    monitored: Option<bool>,
    #[serde(default)]
    recordedattime: Option<u64>,
    #[serde(default)]
    latitude: Option<f64>,
    #[serde(default)]
    longitude: Option<f64>,
    #[serde(default)]
    vehicleref: Option<String>,
    #[serde(default)]
    publishedlinename: Option<String>,
    #[serde(default)]
    lineref: Option<String>,
    #[serde(default)]
    vehicleatstop: Option<bool>,
    #[serde(default)]
    next_stoppointref: Option<String>,
    #[serde(default)]
    next_visitnumber: Option<u32>,
    #[serde(default)]
    next_expectedarrivaltime: Option<i64>,
    #[serde(default)]
    next_expecteddeparturetime: Option<i64>,
    #[serde(default)]
    onwardcalls: Option<Vec<FoliCall>>,
    #[serde(default, rename = "__tripref")]
    trip_ref: Option<String>,
    #[serde(default, rename = "__routeref")]
    route_ref: Option<String>,
    #[serde(default, rename = "__directionid")]
    direction_id: Option<serde_json::Value>,
}

#[derive(Deserialize)]
struct FoliCall {
    #[serde(default)]
    stoppointref: Option<String>,
    #[serde(default)]
    visitnumber: Option<u32>,
    #[serde(default)]
    expectedarrivaltime: Option<i64>,
    #[serde(default)]
    expecteddeparturetime: Option<i64>,
}

fn parse_direction(value: Option<&serde_json::Value>) -> Option<u32> {
    match value? {
        serde_json::Value::Number(number) => number.as_u64().and_then(|n| u32::try_from(n).ok()),
        serde_json::Value::String(text) => text.parse().ok(),
        _ => None,
    }
}

fn stop_time_update(
    stop_id: Option<String>,
    visit_number: Option<u32>,
    arrival: Option<i64>,
    departure: Option<i64>,
) -> Option<StopTimeUpdate> {
    let arrival = arrival.filter(|&time| time > 0);
    let departure = departure.filter(|&time| time > 0);
    if arrival.is_none() && departure.is_none() {
        return None;
    }
    let stop_sequence = visit_number.and_then(|number| number.checked_sub(1));
    let stop_id = stop_id.filter(|id| !id.is_empty());
    if stop_sequence.is_none() && stop_id.is_none() {
        return None;
    }
    Some(StopTimeUpdate {
        stop_sequence,
        arrival: arrival.map(|time| StopTimeEvent {
            delay: None,
            time: Some(time),
        }),
        departure: departure.map(|time| StopTimeEvent {
            delay: None,
            time: Some(time),
        }),
        stop_id,
        schedule_relationship: Some(StopRelationship::Scheduled as i32),
    })
}

fn parse_snapshot(bytes: &[u8], now: i64) -> anyhow::Result<(Vec<Vehicle>, Vec<TripUpdate>)> {
    let response: Response = serde_json::from_slice(bytes)?;
    let Some(raw_vehicles) = response.result.and_then(|result| result.vehicles) else {
        return Ok((Vec::new(), Vec::new()));
    };
    let min_time = now.saturating_sub(MAX_VEHICLE_AGE_SECONDS);
    let mut vehicles = Vec::with_capacity(raw_vehicles.len());
    let mut updates_by_trip: BTreeMap<String, (u64, TripUpdate)> = BTreeMap::new();

    for (key, item) in raw_vehicles {
        if item.monitored != Some(true) {
            continue;
        }
        let Some(time) = item.recordedattime.filter(|&time| time > 0) else {
            continue;
        };
        let Ok(time_i64) = i64::try_from(time) else {
            continue;
        };
        if time_i64 < min_time {
            continue;
        }
        let (Some(lat), Some(lon)) = (item.latitude, item.longitude) else {
            continue;
        };
        let vehicle_id = item
            .vehicleref
            .filter(|id| !id.is_empty())
            .unwrap_or(key);
        if vehicle_id.is_empty() {
            continue;
        }
        let route = item
            .publishedlinename
            .filter(|name| !name.is_empty())
            .or_else(|| item.lineref.filter(|name| !name.is_empty()))
            .unwrap_or_default();
        let trip_id = item.trip_ref.filter(|id| !id.is_empty());
        let route_id = item.route_ref.filter(|id| !id.is_empty());
        let direction_id = parse_direction(item.direction_id.as_ref());
        let trip = trip_id.as_ref().map(|trip_id| TripDescriptor {
            trip_id: Some(trip_id.clone()),
            route_id: route_id.clone(),
            direction_id,
            schedule_relationship: Some(TripRelationship::Scheduled as i32),
            ..TripDescriptor::default()
        });

        let stop_status = item.vehicleatstop.map(|is_at_stop| {
            if is_at_stop {
                VehicleStopStatus::StoppedAt
            } else {
                VehicleStopStatus::InTransitTo
            }
        });

        vehicles.push(Vehicle {
            id: format!("foli:{vehicle_id}"),
            city: "foli".to_string(),
            mode: String::new(),
            route,
            lat,
            lon,
            time,
            speed: None,
            heading: None,
            acceleration: None,
            is_door_open: None,
            is_at_stop: item.vehicleatstop,
            trip: trip.clone(),
            stop_sequence: item.next_visitnumber.and_then(|number| number.checked_sub(1)),
            stop_status,
            is_dead_reckoned: false,
        });

        if let (Some(trip_id), Some(trip_descriptor)) = (trip_id, trip) {
            let onward = item.onwardcalls.unwrap_or_default();
            let mut stop_time_updates = Vec::with_capacity(1 + onward.len());
            if let Some(next_update) = stop_time_update(
                item.next_stoppointref,
                item.next_visitnumber,
                item.next_expectedarrivaltime,
                item.next_expecteddeparturetime,
            ) {
                stop_time_updates.push(next_update);
            }
            for call in onward {
                if item.next_visitnumber.is_some() && call.visitnumber == item.next_visitnumber {
                    continue;
                }
                if let Some(update) = stop_time_update(
                    call.stoppointref,
                    call.visitnumber,
                    call.expectedarrivaltime,
                    call.expecteddeparturetime,
                ) {
                    stop_time_updates.push(update);
                }
            }
            if !stop_time_updates.is_empty() {
                stop_time_updates.sort_by_key(|stop| stop.stop_sequence.unwrap_or(u32::MAX));
                let should_replace = updates_by_trip
                    .get(&trip_id)
                    .is_none_or(|(prev_time, _)| time >= *prev_time);
                if should_replace {
                    updates_by_trip.insert(
                        trip_id,
                        (
                            time,
                            TripUpdate {
                                trip: Some(trip_descriptor),
                                stop_time_update: stop_time_updates,
                            },
                        ),
                    );
                }
            }
        }
    }

    let updates = updates_by_trip
        .into_values()
        .map(|(_, update)| update)
        .collect();

    Ok((vehicles, updates))
}

async fn fetch(client: &reqwest::Client, now: i64) -> anyhow::Result<(Vec<Vehicle>, Vec<TripUpdate>)> {
    let response = client
        .get(URL)
        .timeout(TIMEOUT)
        .send()
        .await?
        .error_for_status()?;
    let bytes = read_bounded_bytes(response, MAX_FEED_RESPONSE_BYTES).await?;
    parse_snapshot(&bytes, now)
}

pub async fn poll(
    client: reqwest::Client,
    inputs: mpsc::UnboundedSender<Input>,
    health: Arc<FeedHealth>,
) {
    let mut failures = 0u32;
    let mut seen = HashMap::new();
    let mut last_updates: Vec<TripUpdate> = Vec::new();
    let feed = [KeyValue::new("feed", "foli-vehicle-positions")];

    loop {
        if inputs.is_closed() {
            return;
        }
        let started_at = Instant::now();
        let now = Utc::now().timestamp();
        let result = fetch(&client, now).await;
        let outcome = if result.is_ok() { "updated" } else { "error" };
        METRICS.feed_poll_duration.record(
            started_at.elapsed().as_secs_f64(),
            &[
                KeyValue::new("url.full", URL),
                KeyValue::new("outcome", outcome),
            ],
        );
        let wait = match result {
            Ok((vehicles, updates)) => {
                failures = 0;
                let recorded_at = Utc::now().timestamp();
                METRICS.feed_last_received_at.record(recorded_at, &feed);
                health.report_poll_ok("foli", FeedKind::Vehicles, recorded_at);
                let fresh = filter_fresh_vehicles(&mut seen, vehicles, now);
                if !fresh.is_empty() && inputs.send(Input::Vehicles(fresh)).is_err() {
                    return;
                }
                if !updates.is_empty() && updates != last_updates {
                    last_updates = updates.clone();
                    if inputs
                        .send(Input::TripUpdates {
                            city: "foli",
                            updates,
                        })
                        .is_err()
                    {
                        return;
                    }
                }
                EVERY
            }
            Err(error) => {
                failures = failures.saturating_add(1);
                let backoff = poll_backoff(EVERY, failures);
                health.report_poll_error(
                    "foli",
                    FeedKind::Vehicles,
                    failures,
                    backoff,
                    Utc::now().timestamp(),
                );
                tracing::warn!(url = URL, %error, retry_in = ?backoff, "foli fetch failed");
                backoff
            }
        };
        tokio::time::sleep(wait).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_monitored_vehicles_and_onward_calls() {
        let now = 1_797_888_470i64;
        let payload = br#"{
            "status": "OK",
            "result": {
                "vehicles": {
                    "20056": {
                        "recordedattime": 1797888467,
                        "publishedlinename": "801",
                        "monitored": true,
                        "longitude": 22.35598,
                        "latitude": 60.4072,
                        "vehicleref": "20056",
                        "next_stoppointref": "6020",
                        "next_visitnumber": 31,
                        "vehicleatstop": false,
                        "next_expectedarrivaltime": 1797888442,
                        "next_expecteddeparturetime": 1797888451,
                        "onwardcalls": [
                            {
                                "stoppointref": "6202",
                                "visitnumber": 32,
                                "expectedarrivaltime": 1797888487,
                                "expecteddeparturetime": 1797888487
                            }
                        ],
                        "__tripref": "00010163__2801050100",
                        "__routeref": "801",
                        "__directionid": "0"
                    },
                    "unmonitored": {
                        "recordedattime": 1797888467,
                        "monitored": false,
                        "longitude": 22.26,
                        "latitude": 60.45,
                        "vehicleref": "99999"
                    },
                    "stale": {
                        "recordedattime": 1797888000,
                        "monitored": true,
                        "longitude": 22.26,
                        "latitude": 60.45,
                        "vehicleref": "88888"
                    },
                    "null_onward": {
                        "recordedattime": 1797888468,
                        "monitored": true,
                        "longitude": 22.27,
                        "latitude": 60.46,
                        "vehicleref": "77777",
                        "onwardcalls": null
                    }
                }
            }
        }"#;

        let (vehicles, updates) = parse_snapshot(payload, now).unwrap();
        assert_eq!(vehicles.len(), 2);
        let vehicle = vehicles.iter().find(|v| v.id == "foli:20056").unwrap();
        assert_eq!(vehicle.id, "foli:20056");
        assert_eq!(vehicle.city, "foli");
        assert_eq!(vehicle.route, "801");
        assert_eq!(vehicle.mode, "");
        assert_eq!(vehicle.stop_sequence, Some(30));
        assert_eq!(vehicle.stop_status, Some(VehicleStopStatus::InTransitTo));
        assert_eq!(vehicle.is_at_stop, Some(false));
        let trip = vehicle.trip.as_ref().unwrap();
        assert_eq!(trip.trip_id.as_deref(), Some("00010163__2801050100"));
        assert_eq!(trip.route_id.as_deref(), Some("801"));
        assert_eq!(trip.direction_id, Some(0));

        assert_eq!(updates.len(), 1);
        let stops = &updates[0].stop_time_update;
        assert_eq!(stops.len(), 2);
        assert_eq!(stops[0].stop_sequence, Some(30));
        assert_eq!(stops[0].stop_id.as_deref(), Some("6020"));
        assert_eq!(stops[0].arrival.as_ref().and_then(|e| e.time), Some(1_797_888_442));
        assert_eq!(stops[0].departure.as_ref().and_then(|e| e.time), Some(1_797_888_451));
        assert_eq!(stops[1].stop_sequence, Some(31));
        assert_eq!(stops[1].stop_id.as_deref(), Some("6202"));
        assert_eq!(stops[1].arrival.as_ref().and_then(|e| e.time), Some(1_797_888_487));
    }
}
