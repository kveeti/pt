use std::time::Duration;

use chrono::DateTime;
use serde::Deserialize;
use tokio::sync::mpsc;

use crate::gtfs::Network;
use crate::live::Input;
use crate::timetable::TripIndex;
use crate::tracker::{Prediction, StopEvent, StopEventKind};

pub const MQTT_HOST: &str = "rata-mqtt.digitraffic.fi";
pub const MQTT_TOPICS: &[&str] = &["trains/+/+/Commuter/#", "trains/+/+/Long-distance/#"];
pub const MAX_PACKET_SIZE: usize = 1024 * 1024;
const LIVE_TRAINS_URL: &str = "https://rata.digitraffic.fi/api/v1/live-trains";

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
}

pub struct MatchedTrain {
    pub trip: TripIndex,
    pub is_canceled: bool,
    pub events: Vec<StopEvent>,
    pub predictions: Vec<Option<Prediction>>,
}

pub fn parse_mqtt(_topic: &str, payload: &[u8]) -> Option<Input> {
    let train: Train = serde_json::from_slice(payload).ok()?;
    Some(Input::TrainUpdate(train))
}

pub async fn load_snapshot(client: reqwest::Client, inputs: mpsc::UnboundedSender<Input>) {
    let mut attempt = 0u32;
    loop {
        if attempt > 0 {
            let wait = match attempt {
                1 => 2,
                2 => 5,
                3 => 15,
                4 => 30,
                _ => 60,
            };
            tokio::time::sleep(Duration::from_secs(wait)).await;
        }
        match fetch_live_trains(&client).await {
            Ok(trains) => {
                let passenger: Vec<Train> = trains
                    .into_iter()
                    .filter(|train| {
                        matches!(
                            train.train_category.as_str(),
                            "Commuter" | "Long-distance"
                        )
                    })
                    .collect();
                eprintln!("digitraffic-trains: loaded {} live trains", passenger.len());
                let _ = inputs.send(Input::TrainSnapshot(passenger));
                return;
            }
            Err(error) => {
                attempt = attempt.saturating_add(1);
                eprintln!("digitraffic-trains snapshot: {error}");
            }
        }
    }
}

async fn fetch_live_trains(client: &reqwest::Client) -> anyhow::Result<Vec<Train>> {
    let bytes = client
        .get(LIVE_TRAINS_URL)
        .send()
        .await?
        .error_for_status()?
        .bytes()
        .await?;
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
    let (events, predictions) = match_rows(&stations, &train.time_table_rows);

    Some(MatchedTrain {
        trip,
        is_canceled: train.cancelled,
        events,
        predictions,
    })
}

fn match_rows(stations: &[&str], rows: &[Row]) -> (Vec<StopEvent>, Vec<Option<Prediction>>) {
    let mut events = Vec::new();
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

    (events, predictions)
}

fn station_code(stop_id: &str) -> &str {
    stop_id
        .strip_prefix("digitraffic:")
        .unwrap_or(stop_id)
        .split('_')
        .next()
        .unwrap_or("")
}

fn parse_time(text: &str) -> Option<i64> {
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
            },
            Row {
                station_short_code: "PSL".into(),
                kind: "ARRIVAL".into(),
                commercial_stop: Some(true),
                cancelled: false,
                live_estimate_time: None,
                actual_time: Some("2026-12-10T10:04:00.000Z".into()),
            },
            Row {
                station_short_code: "PSL".into(),
                kind: "DEPARTURE".into(),
                commercial_stop: Some(true),
                cancelled: false,
                live_estimate_time: None,
                actual_time: Some("2026-12-10T10:04:30.000Z".into()),
            },
            Row {
                station_short_code: "PAU".into(),
                kind: "ARRIVAL".into(),
                commercial_stop: None,
                cancelled: false,
                live_estimate_time: None,
                actual_time: Some("2026-12-10T10:06:00.000Z".into()),
            },
            Row {
                station_short_code: "LEN".into(),
                kind: "ARRIVAL".into(),
                commercial_stop: Some(true),
                cancelled: false,
                live_estimate_time: Some("2026-12-10T10:25:00.000Z".into()),
                actual_time: None,
            },
            Row {
                station_short_code: "LEN".into(),
                kind: "DEPARTURE".into(),
                commercial_stop: Some(true),
                cancelled: false,
                live_estimate_time: Some("2026-12-10T10:25:30.000Z".into()),
                actual_time: None,
            },
            Row {
                station_short_code: "PSL".into(),
                kind: "ARRIVAL".into(),
                commercial_stop: Some(true),
                cancelled: false,
                live_estimate_time: Some("2026-12-10T10:50:00.000Z".into()),
                actual_time: None,
            },
            Row {
                station_short_code: "PSL".into(),
                kind: "DEPARTURE".into(),
                commercial_stop: Some(true),
                cancelled: false,
                live_estimate_time: Some("2026-12-10T10:50:30.000Z".into()),
                actual_time: None,
            },
            Row {
                station_short_code: "HKI".into(),
                kind: "ARRIVAL".into(),
                commercial_stop: Some(true),
                cancelled: false,
                live_estimate_time: Some("2026-12-10T10:55:00.000Z".into()),
                actual_time: None,
            },
        ];

        let (events, predictions) = match_rows(&stations, &rows);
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
}
