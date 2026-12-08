use std::sync::Arc;
use std::time::Duration;

use chrono::{NaiveDate, Utc};

use crate::gtfs::Network;
use crate::timetable::TripIndex;
use crate::tracker::{Prediction, SharedState};

const TRIP_UPDATES_URL: &str = "https://realtime.hsl.fi/realtime/trip-updates/v2/hsl";
const POLL_INTERVAL: Duration = Duration::from_secs(10);

#[derive(Clone, Copy, Debug, PartialEq, Eq, prost::Enumeration)]
#[repr(i32)]
enum TripRelationship {
    Scheduled = 0,
    Canceled = 3,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, prost::Enumeration)]
#[repr(i32)]
enum StopRelationship {
    Scheduled = 0,
    Skipped = 1,
    NoData = 2,
}

#[derive(Clone, PartialEq, prost::Message)]
struct FeedMessage {
    #[prost(message, repeated, tag = "2")]
    entity: Vec<FeedEntity>,
}

#[derive(Clone, PartialEq, prost::Message)]
struct FeedEntity {
    #[prost(message, optional, tag = "3")]
    trip_update: Option<TripUpdate>,
}

#[derive(Clone, PartialEq, prost::Message)]
struct TripUpdate {
    #[prost(message, optional, tag = "1")]
    trip: Option<TripDescriptor>,
    #[prost(message, repeated, tag = "2")]
    stop_time_update: Vec<StopTimeUpdate>,
}

#[derive(Clone, PartialEq, prost::Message)]
struct TripDescriptor {
    #[prost(string, optional, tag = "2")]
    start_time: Option<String>,
    #[prost(string, optional, tag = "3")]
    start_date: Option<String>,
    #[prost(enumeration = "TripRelationship", optional, tag = "4")]
    schedule_relationship: Option<i32>,
    #[prost(string, optional, tag = "5")]
    route_id: Option<String>,
    #[prost(uint32, optional, tag = "6")]
    direction_id: Option<u32>,
}

#[derive(Clone, PartialEq, prost::Message)]
struct StopTimeUpdate {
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
    #[prost(int64, optional, tag = "2")]
    time: Option<i64>,
}

pub async fn follow_trip_updates(state: SharedState) {
    let client = reqwest::Client::new();
    let mut interval = tokio::time::interval(POLL_INTERVAL);

    loop {
        interval.tick().await;
        let feed = match fetch(&client).await {
            Ok(feed) => feed,
            Err(error) => {
                eprintln!("trip updates: {error}");
                continue;
            }
        };
        let now = Utc::now().timestamp();
        let network = state.lock().unwrap().network.clone();
        let updates: Vec<(TripIndex, bool, Vec<Option<Prediction>>)> = feed
            .entity
            .into_iter()
            .filter_map(|entity| match_trip(&network, entity.trip_update?, now))
            .collect();
        let mut state = state.lock().unwrap();
        if !Arc::ptr_eq(&state.network, &network) {
            continue;
        }
        for (trip, is_canceled, predictions) in updates {
            let tracked = state.trips.entry(trip).or_default();
            tracked.is_canceled = is_canceled;
            tracked.predictions = predictions;
            tracked.updated_at = tracked.updated_at.max(now);
        }
    }
}

async fn fetch(client: &reqwest::Client) -> anyhow::Result<FeedMessage> {
    let bytes = client
        .get(TRIP_UPDATES_URL)
        .send()
        .await?
        .error_for_status()?
        .bytes()
        .await?;
    Ok(<FeedMessage as prost::Message>::decode(bytes)?)
}

fn match_trip(
    network: &Network,
    update: TripUpdate,
    now: i64,
) -> Option<(TripIndex, bool, Vec<Option<Prediction>>)> {
    let descriptor = update.trip?;
    let is_canceled = descriptor.schedule_relationship() == TripRelationship::Canceled;
    let date = NaiveDate::parse_from_str(descriptor.start_date.as_deref()?, "%Y%m%d").ok()?;
    let mut start = descriptor.start_time.as_deref()?.split(':');
    let hours: u32 = start.next()?.parse().ok()?;
    let minutes: u32 = start.next()?.parse().ok()?;
    let key = format!(
        "hsl:{}:{}:{}:{:02}:{minutes:02}",
        descriptor.route_id?,
        descriptor.direction_id?,
        date.format("%Y-%m-%d"),
        hours % 24
    );
    let trip = network.timetable.trip_for(&key, now)?;

    let stop_ids: Vec<&str> = network.timetable.stop_ids(trip).collect();
    let mut stops: Vec<Option<Prediction>> = vec![None; stop_ids.len()];
    let mut position = 0;
    for stop_update in &update.stop_time_update {
        let Some(stop_id) = stop_update.stop_id.as_deref() else {
            continue;
        };
        let Some(offset) = stop_ids[position..]
            .iter()
            .position(|candidate| candidate.strip_prefix("hsl:") == Some(stop_id))
        else {
            continue;
        };
        position += offset;
        let relationship = stop_update.schedule_relationship();
        if relationship != StopRelationship::NoData {
            stops[position] = Some(Prediction {
                arrival: stop_update.arrival.as_ref().and_then(|event| event.time),
                departure: stop_update.departure.as_ref().and_then(|event| event.time),
                is_skipped: relationship == StopRelationship::Skipped,
            });
        }
        position += 1;
    }

    Some((trip, is_canceled, stops))
}
