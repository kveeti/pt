use std::time::Duration;

use rumqttc::{AsyncClient, Event, MqttOptions, Packet, QoS};
use serde::Deserialize;
use serde::de::IgnoredAny;
use tokio::sync::mpsc;

use crate::live::Input;

pub struct Vehicle {
    pub id: String,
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
    pub route_keys: Vec<String>,
    pub trip_key: Option<String>,
    pub stop_sequence: Option<u32>,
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
    stop: Option<IgnoredAny>,
    start: Option<String>,
    oday: Option<String>,
}

#[derive(Clone, PartialEq, prost::Message)]
struct FeedMessage {
    #[prost(message, repeated, tag = "2")]
    entity: Vec<FeedEntity>,
}

#[derive(Clone, PartialEq, prost::Message)]
struct FeedEntity {
    #[prost(message, optional, tag = "4")]
    vehicle: Option<VehiclePosition>,
}

#[derive(Clone, PartialEq, prost::Message)]
struct VehiclePosition {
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
enum VehicleStopStatus {
    IncomingAt = 0,
    StoppedAt = 1,
    InTransitTo = 2,
}

#[derive(Clone, PartialEq, prost::Message)]
struct Position {
    #[prost(float, tag = "1")]
    latitude: f32,
    #[prost(float, tag = "2")]
    longitude: f32,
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

pub fn parse_hsl(topic: &str, payload: &[u8]) -> Option<Vehicle> {
    let parts: Vec<&str> = topic.split('/').skip(6).collect();
    let [mode, operator, vehicle, route_id, direction, ..] = parts.as_slice() else {
        return None;
    };
    let message: HslMessage = serde_json::from_slice(payload).ok()?;
    let direction = direction
        .parse::<u8>()
        .ok()
        .and_then(|direction| direction.checked_sub(1));
    let trip_key = match (direction, &message.vp.oday, &message.vp.start) {
        (Some(direction), Some(oday), Some(start)) => {
            Some(format!("hsl:{route_id}:{direction}:{oday}:{start}"))
        }
        _ => None,
    };
    let route_keys = match direction {
        Some(direction) => message
            .vp
            .start
            .iter()
            .map(|start| {
                format!(
                    "hsl:start:{route_id}:{direction}:{}",
                    start.replace(':', "")
                )
            })
            .chain([format!("hsl:route:{route_id}:{direction}")])
            .collect(),
        None => Vec::new(),
    };

    Some(Vehicle {
        id: format!("hsl:{operator}/{vehicle}"),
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
        route_keys,
        trip_key,
        stop_sequence: None,
    })
}

pub fn parse_oulu(topic: &str, payload: &[u8]) -> Option<Vehicle> {
    let parts: Vec<&str> = topic.split('/').skip(6).collect();
    let [mode, route_id, direction, _, trip_id, .., route, _, _] = parts.as_slice() else {
        return None;
    };
    let message = <FeedMessage as prost::Message>::decode(payload).ok()?;
    let vehicle = message.entity.into_iter().next()?.vehicle?;
    let position = vehicle.position?;
    let time = vehicle.timestamp?;

    Some(Vehicle {
        id: format!("oulu:{}", vehicle.vehicle?.id?),
        mode: mode.to_lowercase(),
        route: route.to_string(),
        lat: position.latitude.into(),
        lon: position.longitude.into(),
        time,
        speed: position.speed.map(f64::from),
        heading: position.bearing.map(f64::from),
        acceleration: None,
        is_door_open: None,
        is_at_stop: Some(matches!(
            vehicle
                .current_status
                .and_then(|status| VehicleStopStatus::try_from(status).ok()),
            Some(VehicleStopStatus::IncomingAt | VehicleStopStatus::StoppedAt)
        )),
        route_keys: vec![
            format!("oulu:trip:{trip_id}"),
            format!("oulu:route:{route_id}:{direction}"),
        ],
        trip_key: Some(format!("oulu:{trip_id}")),
        stop_sequence: vehicle.current_stop_sequence,
    })
}

pub async fn follow(
    name: &str,
    host: &str,
    topic: &str,
    parse: fn(&str, &[u8]) -> Option<Vehicle>,
    inputs: mpsc::UnboundedSender<Input>,
) {
    let mut options = MqttOptions::new(
        format!("publictransit-{name}-{}", std::process::id()),
        host,
        1883,
    );
    options.set_keep_alive(Duration::from_secs(30));
    let (client, mut event_loop) = AsyncClient::new(options, 100);

    loop {
        match event_loop.poll().await {
            Ok(Event::Incoming(Packet::ConnAck(_))) => {
                eprintln!("{name}: connected");
                if let Err(error) = client.subscribe(topic, QoS::AtMostOnce).await {
                    eprintln!("{name}: subscribe failed: {error}");
                }
            }
            Ok(Event::Incoming(Packet::Publish(publish))) => {
                let Some(vehicle) = parse(&publish.topic, &publish.payload) else {
                    continue;
                };
                let is_valid_position = (-90.0..=90.0).contains(&vehicle.lat)
                    && (-180.0..=180.0).contains(&vehicle.lon);
                if is_valid_position {
                    let _ = inputs.send(Input::Vehicle(vehicle));
                }
            }
            Ok(_) => {}
            Err(error) => {
                eprintln!("{name}: {error}, reconnecting");
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        }
    }
}
