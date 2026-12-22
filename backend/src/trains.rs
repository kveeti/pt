use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use opentelemetry::KeyValue;
use serde::Deserialize;
use tokio::sync::{Notify, mpsc};

use crate::feeds::Vehicle;
use crate::gtfs::Network;
use crate::live::Input;
use crate::metrics::METRICS;
use crate::realtime::TripDescriptor;
use crate::timetable::TripIndex;
use crate::tracker::{Prediction, StopEvent, StopEventKind};
use crate::{MAX_FEED_RESPONSE_BYTES, read_bounded_bytes};

pub const MQTT_HOST: &str = "rata-mqtt.digitraffic.fi";
pub const MQTT_TOPICS: &[&str] = &[
    "trains/+/+/Commuter/#",
    "trains/+/+/Long-distance/#",
    "train-locations/#",
];
pub const MAX_PACKET_SIZE: usize = 1024 * 1024;
const LIVE_TRAINS_URL: &str = "https://rata.digitraffic.fi/api/v1/live-trains";
const TRAIN_LOCATIONS_URL: &str = "https://rata.digitraffic.fi/api/v1/train-locations/latest/";
const SNAPSHOT_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrainLocation {
    pub train_number: u32,
    pub departure_date: String,
    pub timestamp: String,
    #[serde(default)]
    pub speed: Option<f64>,
    pub location: GeoPoint,
}

#[derive(Deserialize)]
pub struct GeoPoint {
    pub coordinates: [f64; 2],
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Train {
    pub train_number: u32,
    pub departure_date: String,
    #[serde(default)]
    pub cancelled: bool,
    #[serde(default)]
    pub train_category: String,
    #[serde(default)]
    pub time_table_rows: Vec<Row>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub station_short_code: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub commercial_stop: Option<bool>,
    #[serde(default)]
    pub cancelled: bool,
    pub live_estimate_time: Option<String>,
    pub actual_time: Option<String>,
    #[serde(default)]
    pub commercial_track: Option<String>,
}

pub struct MatchedTrain {
    pub trip: TripIndex,
    pub is_canceled: bool,
    pub events: Vec<StopEvent>,
    pub predictions: Vec<Option<Prediction>>,
    pub tracks: Vec<Option<String>>,
}

pub fn parse_mqtt(topic: &str, payload: &[u8]) -> Option<Input> {
    if topic.starts_with("train-locations/") {
        let location: TrainLocation = serde_json::from_slice(payload).ok()?;
        return Some(Input::TrainLocation(location));
    }
    let train: Train = serde_json::from_slice(payload).ok()?;
    Some(Input::TrainUpdate(train))
}

pub fn to_vehicle(network: &Network, location: TrainLocation) -> Option<Vehicle> {
    let trip = network
        .timetable
        .find_train(&location.departure_date, location.train_number)?;
    let time = parse_time(&location.timestamp).and_then(|t| u64::try_from(t).ok())?;
    let day = location.departure_date.replace('-', "");
    let full_trip_id = network.timetable.trip_id(trip);
    let prefix = format!("digitraffic:{day}:");
    let raw_trip_id = full_trip_id
        .strip_prefix(&prefix)
        .unwrap_or(full_trip_id)
        .to_string();
    let route = network.timetable.trip_route(trip).to_string();
    let [lon, lat] = location.location.coordinates;
    let speed = location
        .speed
        .filter(|s| s.is_finite() && *s >= 0.0)
        .map(|kmh| kmh / 3.6);

    Some(Vehicle {
        id: format!("digitraffic:{}:{day}", location.train_number),
        city: "digitraffic".to_string(),
        mode: "train".to_string(),
        route,
        lat,
        lon,
        time,
        speed,
        heading: None,
        acceleration: None,
        is_door_open: None,
        is_at_stop: None,
        trip: Some(TripDescriptor {
            trip_id: Some(raw_trip_id),
            start_date: Some(day),
            ..Default::default()
        }),
        stop_sequence: None,
        stop_status: None,
        is_dead_reckoned: false,
    })
}

fn snapshot_retry_wait(attempt: u32) -> Duration {
    let secs = match attempt {
        1 => 2,
        2 => 5,
        3 => 15,
        4 => 30,
        _ => 60,
    };
    Duration::from_secs(secs)
}

pub async fn run_snapshots(
    client: reqwest::Client,
    inputs: mpsc::UnboundedSender<Input>,
    trigger: Arc<Notify>,
) {
    loop {
        if inputs.is_closed() {
            return;
        }
        tokio::select! {
            biased;
            _ = trigger.notified() => continue,
            _ = load_snapshot(&client, &inputs) => {}
        }
        if inputs.is_closed() {
            return;
        }
        trigger.notified().await;
    }
}

#[tracing::instrument(skip_all)]
async fn load_snapshot(client: &reqwest::Client, inputs: &mpsc::UnboundedSender<Input>) {
    let mut attempt = 0u32;
    loop {
        if inputs.is_closed() {
            return;
        }
        if attempt > 0 {
            tokio::time::sleep(snapshot_retry_wait(attempt)).await;
        }
        match fetch_live_trains(client).await {
            Ok(trains) => {
                METRICS.feed_last_received_at.record(
                    Utc::now().timestamp(),
                    &[KeyValue::new("feed", "digitraffic-trains-snapshot")],
                );
                let passenger: Vec<Train> = trains
                    .into_iter()
                    .filter(|train| {
                        matches!(
                            train.train_category.as_str(),
                            "Commuter" | "Long-distance"
                        )
                    })
                    .collect();
                tracing::info!(
                    trains = passenger.len(),
                    "digitraffic-trains: loaded live trains"
                );
                if inputs.send(Input::TrainSnapshot(passenger)).is_err() {
                    return;
                }
                break;
            }
            Err(error) => {
                attempt = attempt.saturating_add(1);
                tracing::warn!(%error, "digitraffic-trains: snapshot failed");
            }
        }
    }

    let mut loc_attempt = 0u32;
    loop {
        if inputs.is_closed() {
            return;
        }
        if loc_attempt > 0 {
            tokio::time::sleep(snapshot_retry_wait(loc_attempt)).await;
        }
        match fetch_train_locations(client).await {
            Ok(locations) => {
                tracing::info!(
                    locations = locations.len(),
                    "digitraffic-trains: loaded train locations"
                );
                for location in locations {
                    if inputs.send(Input::TrainLocation(location)).is_err() {
                        return;
                    }
                }
                return;
            }
            Err(error) => {
                loc_attempt = loc_attempt.saturating_add(1);
                tracing::warn!(%error, "digitraffic-trains: locations snapshot failed");
            }
        }
    }
}

async fn fetch_live_trains(client: &reqwest::Client) -> anyhow::Result<Vec<Train>> {
    let response = client
        .get(LIVE_TRAINS_URL)
        .timeout(SNAPSHOT_TIMEOUT)
        .send()
        .await?
        .error_for_status()?;
    let bytes = read_bounded_bytes(response, MAX_FEED_RESPONSE_BYTES).await?;
    Ok(serde_json::from_slice(&bytes)?)
}

async fn fetch_train_locations(client: &reqwest::Client) -> anyhow::Result<Vec<TrainLocation>> {
    let response = client
        .get(TRAIN_LOCATIONS_URL)
        .timeout(SNAPSHOT_TIMEOUT)
        .send()
        .await?
        .error_for_status()?;
    let bytes = read_bounded_bytes(response, MAX_FEED_RESPONSE_BYTES).await?;
    Ok(serde_json::from_slice(&bytes)?)
}

pub fn match_train(network: &Network, train: Train) -> Option<MatchedTrain> {
    let trip = network
        .timetable
        .find_train(&train.departure_date, train.train_number)?;
    let stations: Vec<&str> = network
        .timetable
        .stop_ids(trip)
        .map(station_code)
        .collect();
    let (events, predictions, tracks) = match_rows(&stations, &train.time_table_rows);

    Some(MatchedTrain {
        trip,
        is_canceled: train.cancelled,
        events,
        predictions,
        tracks,
    })
}

fn match_rows(
    stations: &[&str],
    rows: &[Row],
) -> (Vec<StopEvent>, Vec<Option<Prediction>>, Vec<Option<String>>) {
    let mut events = Vec::new();
    let mut tracks: Vec<Option<String>> = vec![None; stations.len()];
    let mut predictions: Vec<Option<Prediction>> = vec![None; stations.len()];
    let mut has_departure = vec![false; stations.len()];
    let mut cancelled_rows = vec![0u8; stations.len()];
    let mut active_rows = vec![0u8; stations.len()];
    let mut cursor = 0;

    for row in rows {
        let is_departure = match row.kind.as_str() {
            "ARRIVAL" => false,
            "DEPARTURE" => true,
            _ => continue,
        };
        let is_matching_previous_departure = is_departure
            && cursor > 0
            && !has_departure[cursor - 1]
            && stations[cursor - 1] == row.station_short_code;
        if row.commercial_stop != Some(true) && !is_matching_previous_departure {
            continue;
        }
        let position = if is_matching_previous_departure {
            cursor - 1
        } else {
            let Some(offset) = stations[cursor..]
                .iter()
                .position(|&code| code == row.station_short_code)
            else {
                continue;
            };
            let position = cursor + offset;
            cursor = position + 1;
            position
        };
        if is_departure {
            has_departure[position] = true;
        }

        if row.cancelled {
            cancelled_rows[position] = cancelled_rows[position].saturating_add(1);
            continue;
        }
        active_rows[position] = active_rows[position].saturating_add(1);
        if let Some(track) = row.commercial_track.as_deref().filter(|track| !track.is_empty()) {
            tracks[position] = Some(track.to_string());
        }
        if let Some(actual) = row.actual_time.as_deref().and_then(parse_time) {
            events.push(StopEvent {
                position,
                kind: if is_departure {
                    StopEventKind::Departed
                } else {
                    StopEventKind::Arrived
                },
                time: actual,
            });
        } else if let Some(estimate) = row.live_estimate_time.as_deref().and_then(parse_time) {
            let entry = predictions[position].get_or_insert_with(Prediction::default);
            if is_departure {
                entry.departure = Some(estimate);
            } else {
                entry.arrival = Some(estimate);
            }
        }
    }

    for position in 0..stations.len() {
        if cancelled_rows[position] > 0 && active_rows[position] == 0 {
            let entry = predictions[position].get_or_insert_with(Prediction::default);
            entry.is_skipped = true;
        }
    }

    (events, predictions, tracks)
}

pub fn station_code(stop_id: &str) -> &str {
    stop_id
        .strip_prefix("digitraffic:")
        .unwrap_or(stop_id)
        .split('_')
        .next()
        .unwrap_or("")
}

pub fn parse_time(text: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|time| time.timestamp())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_loop_train_stations_in_order() {
        let stations = ["HKI", "PSL", "LEN", "PSL", "HKI"];
        let rows = vec![
            Row {
                station_short_code: "HKI".into(),
                kind: "DEPARTURE".into(),
                commercial_stop: Some(true),
                cancelled: false,
                live_estimate_time: None,
                actual_time: Some("2026-12-10T10:00:10.000Z".into()),
                commercial_track: None,
            },
            Row {
                station_short_code: "PSL".into(),
                kind: "ARRIVAL".into(),
                commercial_stop: Some(true),
                cancelled: false,
                live_estimate_time: None,
                actual_time: Some("2026-12-10T10:04:00.000Z".into()),
                commercial_track: None,
            },
            Row {
                station_short_code: "PSL".into(),
                kind: "DEPARTURE".into(),
                commercial_stop: Some(true),
                cancelled: false,
                live_estimate_time: None,
                actual_time: Some("2026-12-10T10:04:30.000Z".into()),
                commercial_track: None,
            },
            Row {
                station_short_code: "PAU".into(),
                kind: "ARRIVAL".into(),
                commercial_stop: None,
                cancelled: false,
                live_estimate_time: None,
                actual_time: Some("2026-12-10T10:06:00.000Z".into()),
                commercial_track: None,
            },
            Row {
                station_short_code: "LEN".into(),
                kind: "ARRIVAL".into(),
                commercial_stop: Some(true),
                cancelled: false,
                live_estimate_time: Some("2026-12-10T10:25:00.000Z".into()),
                actual_time: None,
                commercial_track: None,
            },
            Row {
                station_short_code: "LEN".into(),
                kind: "DEPARTURE".into(),
                commercial_stop: Some(true),
                cancelled: false,
                live_estimate_time: Some("2026-12-10T10:25:30.000Z".into()),
                actual_time: None,
                commercial_track: None,
            },
            Row {
                station_short_code: "PSL".into(),
                kind: "ARRIVAL".into(),
                commercial_stop: Some(true),
                cancelled: false,
                live_estimate_time: Some("2026-12-10T10:50:00.000Z".into()),
                actual_time: None,
                commercial_track: None,
            },
            Row {
                station_short_code: "PSL".into(),
                kind: "DEPARTURE".into(),
                commercial_stop: Some(true),
                cancelled: false,
                live_estimate_time: Some("2026-12-10T10:50:30.000Z".into()),
                actual_time: None,
                commercial_track: None,
            },
            Row {
                station_short_code: "HKI".into(),
                kind: "ARRIVAL".into(),
                commercial_stop: Some(true),
                cancelled: false,
                live_estimate_time: Some("2026-12-10T10:55:00.000Z".into()),
                actual_time: None,
                commercial_track: None,
            },
        ];

        let (events, predictions, _) = match_rows(&stations, &rows);
        assert_eq!(events.len(), 3);
        assert_eq!(events[0].position, 0);
        assert_eq!(events[0].kind, StopEventKind::Departed);
        assert_eq!(events[1].position, 1);
        assert_eq!(events[1].kind, StopEventKind::Arrived);
        assert_eq!(events[2].position, 1);
        assert_eq!(events[2].kind, StopEventKind::Departed);
        assert!(predictions[2].unwrap().arrival.is_some());
        assert!(predictions[2].unwrap().departure.is_some());
        assert!(predictions[3].unwrap().arrival.is_some());
        assert!(predictions[3].unwrap().departure.is_some());
        assert!(predictions[4].unwrap().arrival.is_some());
        assert!(predictions[4].unwrap().departure.is_none());
    }

    #[test]
    fn parses_train_location_mqtt_payload() {
        let payload = br#"{"accuracy":0,"isGpsLocation":true,"location":{"type":"Point","coordinates":[25.513308,64.909143]},"speed":91,"trainNumber":265,"departureDate":"2026-12-12","timestamp":"2026-12-13T02:33:53Z"}"#;
        let Some(Input::TrainLocation(loc)) = parse_mqtt("train-locations/2026-12-12/265", payload)
        else {
            panic!("expected TrainLocation");
        };
        assert_eq!(loc.train_number, 265);
        assert_eq!(loc.departure_date, "2026-12-12");
        assert_eq!(loc.speed, Some(91.0));
        assert!((loc.location.coordinates[0] - 25.513308).abs() < 1e-6);
        assert!((loc.location.coordinates[1] - 64.909143).abs() < 1e-6);
    }
}
