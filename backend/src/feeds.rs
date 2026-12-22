use std::hash::{BuildHasher, RandomState};
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use opentelemetry::KeyValue;
use rumqttc::{AsyncClient, Event, MqttOptions, Packet, QoS, Transport};
use serde::Deserialize;
use serde::de::IgnoredAny;
use tokio::sync::mpsc;

use crate::CLIENT_NAME;
use crate::feed_health::{FeedHealth, FeedKind};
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

fn vehicle_from_gtfs_rt(
    city: String,
    mode: String,
    route: String,
    entity_id: Option<&str>,
    vehicle: VehiclePosition,
    sent_at: Option<u64>,
) -> Option<Vehicle> {
    let position = vehicle.position?;
    let lat: f64 = position.latitude?.into();
    let lon: f64 = position.longitude?.into();
    let number = vehicle
        .vehicle
        .and_then(|descriptor| descriptor.id)
        .filter(|id| !id.is_empty())
        .or_else(|| entity_id.filter(|id| !id.is_empty()).map(str::to_string))?;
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

    Some(Vehicle {
        id,
        city,
        mode,
        route,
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
    })
}

pub fn vehicle_positions(city: &str, feed: FeedMessage) -> Vec<Vehicle> {
    let sent_at = feed
        .header
        .and_then(|header| header.timestamp)
        .filter(|&t| t > 0);
    feed.entity
        .into_iter()
        .filter_map(|entity| {
            let vehicle = entity.vehicle?;
            vehicle_from_gtfs_rt(
                city.to_string(),
                String::new(),
                String::new(),
                entity.id.as_deref(),
                vehicle,
                sent_at,
            )
        })
        .collect()
}

pub fn parse_digitransit(topic: &str, payload: &[u8], ignored_cities: &[&str]) -> Option<Input> {
    let parts: Vec<&str> = topic.split('/').collect();
    if parts.len() < 10 {
        return None;
    }
    let city = parts.get(3)?.to_lowercase();
    if ignored_cities.contains(&city.as_str()) {
        return None;
    }
    let mode = match *parts.get(6)? {
        "" => "bus".to_string(),
        "RAIL" => "train".to_string(),
        mode => mode.to_lowercase(),
    };
    let route = parts
        .get(parts.len().checked_sub(3)?)?
        .replace("%2F", "/")
        .replace("%2f", "/");
    let message = <FeedMessage as prost::Message>::decode(payload).ok()?;
    let sent_at = message
        .header
        .and_then(|header| header.timestamp)
        .filter(|&t| t > 0);
    let (entity_id, vehicle) = message
        .entity
        .into_iter()
        .find_map(|entity| Some((entity.id, entity.vehicle?)))?;
    Some(Input::Vehicle(vehicle_from_gtfs_rt(
        city,
        mode,
        route,
        entity_id.as_deref(),
        vehicle,
        sent_at,
    )?))
}

pub struct MqttFeed {
    pub name: &'static str,
    pub host: &'static str,
    pub use_tls: bool,
    pub topics: &'static [&'static str],
    pub max_packet_size: usize,
    pub health_city: &'static str,
    pub health_kind: FeedKind,
}

pub async fn follow(
    feed: MqttFeed,
    parse: impl Fn(&str, &[u8]) -> Option<Input>,
    inputs: mpsc::UnboundedSender<Input>,
    health: Arc<FeedHealth>,
) {
    let MqttFeed {
        name,
        host,
        use_tls,
        topics,
        max_packet_size,
        health_city,
        health_kind,
    } = feed;
    let random = RandomState::new().hash_one(name) & 0xffffff;
    let port = if use_tls { 8883 } else { 1883 };
    let mut options = MqttOptions::new(format!("{CLIENT_NAME}-{random:06x}"), host, port);
    if use_tls {
        options.set_transport(Transport::tls_with_default_config());
    }
    options.set_keep_alive(Duration::from_secs(30));
    options.set_max_packet_size(max_packet_size, max_packet_size);
    let (client, mut event_loop) = AsyncClient::new(options, 100);
    let mut failures = 0u32;
    let mut last_recorded_at = 0i64;
    let mut last_health_at = 0i64;
    let attributes = [KeyValue::new("feed", name.to_owned())];

    loop {
        if inputs.is_closed() {
            return;
        }
        match event_loop.poll().await {
            Ok(Event::Incoming(Packet::ConnAck(_))) => {
                tracing::info!(feed = name, "connected");
                failures = 0;
                health.report_mqtt_connected(health_city, health_kind, Utc::now().timestamp());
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
                if let Some(input) = parse(&publish.topic, &publish.payload) {
                    if now != last_health_at {
                        last_health_at = now;
                        health.report_mqtt_message(health_city, health_kind, now);
                    }
                    if inputs.send(input).is_err() {
                        return;
                    }
                }
            }
            Ok(_) => {
                if health_city == "digitransit" && health_kind == FeedKind::Vehicles {
                    health.report_digitransit_silent(Utc::now().timestamp());
                }
            }
            Err(error) => {
                METRICS.feed_reconnects.add(1, &attributes);
                failures = failures.saturating_add(1);
                let wait = match failures {
                    1 | 2 => 1,
                    3 => 5,
                    _ => 30,
                };
                health.report_mqtt_error(
                    health_city,
                    health_kind,
                    failures,
                    wait,
                    Utc::now().timestamp(),
                );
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

    #[test]
    fn parses_gtfs_rt_vehicle_positions_and_skips_ignored_mqtt_cities() {
        use crate::realtime::{FeedEntity, FeedHeader, FeedMessage};
        use prost::Message;

        let feed = FeedMessage {
            header: Some(FeedHeader {
                timestamp: Some(1_797_888_468),
            }),
            entity: vec![FeedEntity {
                id: Some("6990_179".to_string()),
                vehicle: Some(VehiclePosition {
                    trip: Some(TripDescriptor {
                        trip_id: Some("142_22583_19718974".to_string()),
                        route_id: Some("306990".to_string()),
                        direction_id: Some(0),
                        start_date: Some("20261221".to_string()),
                        ..TripDescriptor::default()
                    }),
                    position: Some(Position {
                        latitude: Some(61.49786),
                        longitude: Some(23.74313),
                        bearing: Some(278.0),
                        speed: Some(7.5),
                    }),
                    current_stop_sequence: Some(27),
                    current_status: Some(VehicleStopStatus::InTransitTo as i32),
                    timestamp: Some(1_797_888_467),
                    vehicle: Some(VehicleDescriptor {
                        id: Some("6990_179".to_string()),
                    }),
                }),
                ..FeedEntity::default()
            }],
        };

        let vehicles = vehicle_positions("tampere", feed.clone());
        assert_eq!(vehicles.len(), 1);
        assert_eq!(vehicles[0].id, "tampere:6990_179");
        assert_eq!(vehicles[0].city, "tampere");
        assert_eq!(vehicles[0].mode, "");
        assert_eq!(vehicles[0].route, "");
        assert_eq!(vehicles[0].time, 1_797_888_467);
        assert_eq!(vehicles[0].stop_sequence, Some(27));
        assert_eq!(vehicles[0].is_at_stop, Some(false));

        let bytes = feed.encode_to_vec();
        let topic = "/gtfsrt/vp/tampere/1/2/BUS/306990/0/30/61;23/6990_179";
        assert!(parse_digitransit(topic, &bytes, &["digitraffic", "tampere"]).is_none());
        let Some(Input::Vehicle(parsed)) =
            parse_digitransit(topic, &bytes, &["digitraffic", "foli"])
        else {
            panic!("expected Vehicle");
        };
        assert_eq!(parsed.city, "tampere");
        assert_eq!(parsed.mode, "bus");
        assert_eq!(parsed.route, "30");

        let slash_topic = "/gtfsrt/vp/tampere/1/2/BUS/306990/0/10%2F11/61;23/6990_179";
        let Some(Input::Vehicle(parsed_slash)) =
            parse_digitransit(slash_topic, &bytes, &["digitraffic", "foli"])
        else {
            panic!("expected Vehicle");
        };
        assert_eq!(parsed_slash.route, "10/11");
    }
}
