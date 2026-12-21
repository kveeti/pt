use std::hash::{BuildHasher, RandomState};
use std::time::Duration;

use chrono::Utc;
use opentelemetry::KeyValue;
use rumqttc::{AsyncClient, Event, MqttOptions, Packet, QoS, Transport};
use serde::Deserialize;
use serde::de::IgnoredAny;
use tokio::sync::mpsc;

use crate::CLIENT_NAME;
use crate::live::Input;
use crate::metrics::METRICS;
use crate::realtime::{FeedMessage, TripDescriptor};
use crate::tracker::StopEventKind;

pub const DEFAULT_MAX_PACKET_SIZE: usize = 64 * 1024;

pub struct Vehicle {
    pub id: String,
    pub city: String,
    pub mode: String,
    pub route: String,
    pub lat: f64,
    pub lon: f64,
    pub time: u64,
    pub speed: Option<f64>,
    pub heading: Option<f64>,
    pub acceleration: Option<f64>,
    pub is_door_open: Option<bool>,
    pub is_at_stop: Option<bool>,
    pub trip: Option<TripDescriptor>,
    pub stop_sequence: Option<u32>,
    pub stop_status: Option<VehicleStopStatus>,
    pub is_dead_reckoned: bool,
}

#[derive(Deserialize)]
struct HslMessage {
    #[serde(rename = "VP")]
    vp: HslPosition,
}

#[derive(Deserialize)]
struct HslPosition {
    desi: Option<String>,
    lat: Option<f64>,
    long: Option<f64>,
    tsi: Option<u64>,
    spd: Option<f64>,
    hdg: Option<f64>,
    acc: Option<f64>,
    drst: Option<u8>,
    loc: Option<String>,
    stop: Option<IgnoredAny>,
    start: Option<String>,
    oday: Option<String>,
}

#[derive(Deserialize)]
struct HslEventMessage {
    #[serde(rename = "ARS", alias = "DEP", alias = "PAS")]
    event: HslEvent,
}

#[derive(Deserialize)]
struct HslEvent {
    tsi: Option<i64>,
    stop: Option<serde_json::Value>,
    start: Option<String>,
    oday: Option<String>,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct VehiclePosition {
    #[prost(message, optional, tag = "1")]
    trip: Option<TripDescriptor>,
    #[prost(message, optional, tag = "2")]
    position: Option<Position>,
    #[prost(uint32, optional, tag = "3")]
    current_stop_sequence: Option<u32>,
    #[prost(enumeration = "VehicleStopStatus", optional, tag = "4")]
    current_status: Option<i32>,
    #[prost(uint64, optional, tag = "5")]
    timestamp: Option<u64>,
    #[prost(message, optional, tag = "8")]
    vehicle: Option<VehicleDescriptor>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, prost::Enumeration)]
#[repr(i32)]
pub enum VehicleStopStatus {
    IncomingAt = 0,
    StoppedAt = 1,
    InTransitTo = 2,
}

#[derive(Clone, PartialEq, prost::Message)]
struct Position {
    #[prost(float, optional, tag = "1")]
    latitude: Option<f32>,
    #[prost(float, optional, tag = "2")]
    longitude: Option<f32>,
    #[prost(float, optional, tag = "3")]
    bearing: Option<f32>,
    #[prost(float, optional, tag = "5")]
    speed: Option<f32>,
}

#[derive(Clone, PartialEq, prost::Message)]
struct VehicleDescriptor {
    #[prost(string, optional, tag = "1")]
    id: Option<String>,
}

fn hsl_trip(
    start: Option<String>,
    oday: Option<String>,
    route_id: &str,
    direction: &str,
) -> TripDescriptor {
    TripDescriptor {
        start_time: start,
        start_date: oday.map(|oday| oday.replace('-', "")),
        route_id: Some(route_id.to_string()),
        direction_id: direction
            .parse::<u32>()
            .ok()
            .and_then(|direction| direction.checked_sub(1)),
        ..TripDescriptor::default()
    }
}

pub fn parse_hsl(topic: &str, payload: &[u8]) -> Option<Input> {
    let parts: Vec<&str> = topic.split('/').skip(5).collect();
    let [event, mode, operator, vehicle, route_id, direction, ..] = parts.as_slice() else {
        return None;
    };
    if *mode == "train" {
        return None;
    }

    if *event == "vp" {
        let message: HslMessage = serde_json::from_slice(payload).ok()?;
        let trip = hsl_trip(message.vp.start, message.vp.oday, route_id, direction);

        return Some(Input::Vehicle(Vehicle {
            id: format!("hsl:{operator}/{vehicle}"),
            city: "hsl".to_string(),
            mode: mode.to_string(),
            route: message.vp.desi.unwrap_or_default(),
            lat: message.vp.lat?,
            lon: message.vp.long?,
            time: message.vp.tsi?,
            speed: message.vp.spd,
            heading: message.vp.hdg,
            acceleration: message.vp.acc,
            is_door_open: message.vp.drst.map(|status| status == 1),
            is_at_stop: Some(message.vp.stop.is_some()),
            trip: Some(trip),
            stop_sequence: None,
            stop_status: None,
            is_dead_reckoned: message.vp.loc.as_deref() == Some("DR"),
        }));
    }

    let kind = match *event {
        "ars" => StopEventKind::Arrived,
        "dep" => StopEventKind::Departed,
        "pas" => StopEventKind::Passed,
        _ => return None,
    };
    let message: HslEventMessage = serde_json::from_slice(payload).ok()?;
    let stop_id = match message.event.stop? {
        serde_json::Value::Number(number) => number.to_string(),
        serde_json::Value::String(text) => text,
        _ => return None,
    };
    let trip = hsl_trip(message.event.start, message.event.oday, route_id, direction);
    Some(Input::StopEvent {
        city: "hsl",
        trip,
        stop_id,
        kind,
        time: message.event.tsi?,
        infer_skipped: true,
    })
}

pub fn parse_digitransit(topic: &str, payload: &[u8]) -> Option<Input> {
    let parts: Vec<&str> = topic.split('/').collect();
    if parts.len() < 10 {
        return None;
    }
    let city = parts.get(3)?.to_lowercase();
    if city == "digitraffic" {
        return None;
    }
    let mode = match *parts.get(6)? {
        "" => "bus".to_string(),
        "RAIL" => "train".to_string(),
        mode => mode.to_lowercase(),
    };
    let route = parts.get(parts.len().checked_sub(3)?)?;
    let message = <FeedMessage as prost::Message>::decode(payload).ok()?;
    let sent_at = message
        .header
        .and_then(|header| header.timestamp)
        .filter(|&t| t > 0);
    let vehicle = message
        .entity
        .into_iter()
        .find_map(|entity| entity.vehicle)?;
    let position = vehicle.position?;
    let lat: f64 = position.latitude?.into();
    let lon: f64 = position.longitude?.into();
    let number = vehicle.vehicle?.id?;
    let start_date = vehicle
        .trip
        .as_ref()
        .and_then(|trip| trip.start_date.as_deref());
    let id = match start_date {
        Some(date) if mode == "train" => format!("{city}:{number}:{date}"),
        _ => format!("{city}:{number}"),
    };
    let stop_status = vehicle
        .current_status
        .and_then(|status| VehicleStopStatus::try_from(status).ok());

    Some(Input::Vehicle(Vehicle {
        id,
        city,
        mode,
        route: route.to_string(),
        lat,
        lon,
        time: vehicle.timestamp.filter(|&t| t > 0).or(sent_at)?,
        speed: position.speed.map(f64::from),
        heading: position.bearing.map(f64::from),
        acceleration: None,
        is_door_open: None,
        is_at_stop: stop_status.map(|status| {
            matches!(
                status,
                VehicleStopStatus::IncomingAt | VehicleStopStatus::StoppedAt
            )
        }),
        trip: vehicle.trip,
        stop_sequence: vehicle.current_stop_sequence,
        stop_status,
        is_dead_reckoned: false,
    }))
}

pub async fn follow(
    name: &str,
    host: &str,
    use_tls: bool,
    topics: &'static [&'static str],
    max_packet_size: usize,
    parse: fn(&str, &[u8]) -> Option<Input>,
    inputs: mpsc::UnboundedSender<Input>,
) {
    let random = RandomState::new().hash_one(name) & 0xffffff;
    let port = if use_tls { 8883 } else { 1883 };
    let mut options = MqttOptions::new(format!("{CLIENT_NAME}-{random:06x}"), host, port);
    if use_tls {
        options.set_transport(Transport::tls_with_default_config());
    }
    options.set_keep_alive(Duration::from_secs(30));
    options.set_max_packet_size(max_packet_size, max_packet_size);
    let (client, mut event_loop) = AsyncClient::new(options, 100);
    let mut failures = 0;
    let mut last_recorded_at = 0i64;
    let attributes = [KeyValue::new("feed", name.to_owned())];

    loop {
        if inputs.is_closed() {
            return;
        }
        match event_loop.poll().await {
            Ok(Event::Incoming(Packet::ConnAck(_))) => {
                tracing::info!(feed = name, "connected");
                failures = 0;
                for &topic in topics {
                    if let Err(error) = client.subscribe(topic, QoS::AtMostOnce).await {
                        tracing::warn!(feed = name, topic, %error, "subscribe failed");
                        let _ = client.disconnect().await;
                        break;
                    }
                }
            }
            Ok(Event::Incoming(Packet::Publish(publish))) => {
                METRICS.feed_messages.add(1, &attributes);
                let now = Utc::now().timestamp();
                if now != last_recorded_at {
                    last_recorded_at = now;
                    METRICS.feed_last_received_at.record(now, &attributes);
                }
                if let Some(input) = parse(&publish.topic, &publish.payload)
                    && inputs.send(input).is_err()
                {
                    return;
                }
            }
            Ok(_) => {}
            Err(error) => {
                METRICS.feed_reconnects.add(1, &attributes);
                failures += 1;
                let wait = match failures {
                    1 | 2 => 1,
                    3 => 5,
                    _ => 30,
                };
                tracing::warn!(feed = name, %error, "reconnecting in {wait} s");
                tokio::time::sleep(Duration::from_secs(wait)).await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_hsl_stop_events() {
        let topic = "/hfp/v2/journey/ongoing/dep/bus/0022/01385/1079/1/Puistola as./23:29/1402150/4/60;25/20/73/82";
        let payload = br#"{"DEP":{"tsi":1796940757,"oday":"2026-12-10","start":"23:29","stop":1402122}}"#;
        let Some(Input::StopEvent {
            city,
            trip,
            stop_id,
            kind,
            time,
            infer_skipped,
        }) = parse_hsl(topic, payload)
        else {
            panic!("expected StopEvent");
        };
        assert_eq!(city, "hsl");
        assert_eq!(stop_id, "1402122");
        assert_eq!(kind, StopEventKind::Departed);
        assert_eq!(time, 1796940757);
        assert!(infer_skipped);
        assert_eq!(trip.route_id.as_deref(), Some("1079"));
        assert_eq!(trip.direction_id, Some(0));
        assert_eq!(trip.start_date.as_deref(), Some("20261210"));
        assert_eq!(trip.start_time.as_deref(), Some("23:29"));
    }
}
