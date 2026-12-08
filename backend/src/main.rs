mod gtfs;
mod realtime;
mod timetable;
mod tracker;

use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::Path;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::sse::{self, Sse};
use axum::{Json, Router, routing::get};
use chrono::Utc;
use chrono_tz::Europe::Helsinki;
use gtfs::{City, Located, Network, Trip};
use rumqttc::{AsyncClient, Event, MqttOptions, Packet, QoS};
use serde::de::IgnoredAny;
use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, mpsc};
use tokio_stream::wrappers::IntervalStream;
use tokio_stream::{Stream, StreamExt};
use tracker::{Observation, SharedState};
use wtransport::endpoint::IncomingSession;
use wtransport::tls::Sha256DigestFmt;
use wtransport::{Endpoint, Identity, ServerConfig};

const WEBTRANSPORT_PORT: u16 = 4433;
const HTTP_ADDRESS: &str = "127.0.0.1:8000";
const MAX_DATAGRAM_BYTES: usize = 1000;
const BATCH_INTERVAL: Duration = Duration::from_millis(100);
const QUEUED_BATCHES: usize = 16;
const PUSH_INTERVAL: Duration = Duration::from_secs(1);
const RESEND_INTERVAL: Duration = Duration::from_secs(15);

#[derive(Serialize)]
struct Vehicle {
    id: String,
    city: City,
    mode: String,
    route: String,
    lat: f64,
    lon: f64,
    time: u64,
    speed: Option<f64>,
    heading: Option<f64>,
    acceleration: Option<f64>,
    shape: Option<String>,
    distance: Option<f64>,
    #[serde(rename = "isDoorOpen")]
    is_door_open: Option<bool>,
    #[serde(rename = "isAtStop")]
    is_at_stop: Option<bool>,
    #[serde(skip)]
    route_keys: Vec<String>,
    #[serde(skip)]
    trip_key: Option<String>,
    #[serde(skip)]
    stop_sequence: Option<u32>,
}

type Datagrams = Arc<Vec<Vec<u8>>>;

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

fn parse_hsl(topic: &str, payload: &[u8]) -> Option<Vehicle> {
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
        city: City::Hsl,
        mode: mode.to_string(),
        route: message.vp.desi.unwrap_or_default(),
        lat: message.vp.lat?,
        lon: message.vp.long?,
        time: message.vp.tsi?,
        speed: message.vp.spd,
        heading: message.vp.hdg,
        acceleration: message.vp.acc,
        shape: None,
        distance: None,
        is_door_open: message.vp.drst.map(|status| status == 1),
        is_at_stop: Some(message.vp.stop.is_some()),
        route_keys,
        trip_key,
        stop_sequence: None,
    })
}

fn parse_oulu(topic: &str, payload: &[u8]) -> Option<Vehicle> {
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
        city: City::Oulu,
        mode: mode.to_lowercase(),
        route: route.to_string(),
        lat: position.latitude.into(),
        lon: position.longitude.into(),
        time,
        speed: position.speed.map(f64::from),
        heading: position.bearing.map(f64::from),
        acceleration: None,
        shape: None,
        distance: None,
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

async fn follow_feed(
    name: &str,
    host: &str,
    topic: &str,
    parse: fn(&str, &[u8]) -> Option<Vehicle>,
    network: Arc<Network>,
    vehicles: mpsc::UnboundedSender<Vehicle>,
    state: SharedState,
) {
    let mut located: HashMap<String, Located> = HashMap::new();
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
                let Some(mut vehicle) = parse(&publish.topic, &publish.payload) else {
                    continue;
                };
                let is_valid_position = (-90.0..=90.0).contains(&vehicle.lat)
                    && (-180.0..=180.0).contains(&vehicle.lon);
                if !is_valid_position {
                    continue;
                }
                let trip = vehicle
                    .trip_key
                    .as_deref()
                    .and_then(|key| network.timetable.trip_for(key, vehicle.time as i64));
                let pattern = trip.and_then(|trip| network.timetable.pattern(trip));
                match network.locate(
                    pattern.map(|pattern| &pattern.shape),
                    &vehicle.route_keys,
                    vehicle.lon,
                    vehicle.lat,
                    located.get(&vehicle.id),
                ) {
                    Some(location) => {
                        vehicle.shape = Some(location.shape.clone());
                        vehicle.distance = Some(location.distance);
                        located.insert(vehicle.id.clone(), location);
                    }
                    None => {
                        located.remove(&vehicle.id);
                    }
                }
                {
                    let mut state = state.lock().unwrap();
                    match trip {
                        Some(trip) => {
                            state.vehicle_trips.insert(vehicle.id.clone(), trip);
                            state.trips.entry(trip).or_default().observe(
                                network.timetable.stop_times(trip),
                                pattern,
                                Observation {
                                    time: vehicle.time as i64,
                                    distance: vehicle.distance,
                                    stop_sequence: vehicle.stop_sequence,
                                },
                            );
                        }
                        None => {
                            state.vehicle_trips.remove(&vehicle.id);
                        }
                    }
                }
                let _ = vehicles.send(vehicle);
            }
            Ok(_) => {}
            Err(error) => {
                eprintln!("{name}: {error}, reconnecting");
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        }
    }
}

fn pack_datagrams(vehicles: &[Vehicle]) -> Vec<Vec<u8>> {
    let mut datagrams = Vec::new();
    let mut current = b"[".to_vec();

    for vehicle in vehicles {
        let json = serde_json::to_vec(vehicle).unwrap();
        if current.len() + json.len() + 1 > MAX_DATAGRAM_BYTES {
            current.pop();
            current.push(b']');
            datagrams.push(std::mem::replace(&mut current, b"[".to_vec()));
        }
        current.extend_from_slice(&json);
        current.push(b',');
    }

    if current.len() > 1 {
        current.pop();
        current.push(b']');
        datagrams.push(current);
    }

    datagrams
}

async fn send_batches(
    mut receiver: mpsc::UnboundedReceiver<Vehicle>,
    sender: broadcast::Sender<Datagrams>,
) {
    let mut interval = tokio::time::interval(BATCH_INTERVAL);

    loop {
        interval.tick().await;
        let mut vehicles = Vec::new();
        while let Ok(vehicle) = receiver.try_recv() {
            vehicles.push(vehicle);
        }
        if !vehicles.is_empty() {
            let _ = sender.send(Arc::new(pack_datagrams(&vehicles)));
        }
    }
}

async fn serve_client(
    incoming: IncomingSession,
    mut receiver: broadcast::Receiver<Datagrams>,
) -> anyhow::Result<()> {
    let connection = incoming.await?.accept().await?;

    loop {
        let datagrams = match receiver.recv().await {
            Ok(datagrams) => datagrams,
            Err(broadcast::error::RecvError::Lagged(_)) => continue,
            Err(error) => return Err(error.into()),
        };
        for datagram in datagrams.iter() {
            connection.send_datagram(datagram)?;
        }
    }
}

fn push_changes(
    mut render: impl FnMut() -> String + Send + 'static,
) -> Sse<impl Stream<Item = Result<sse::Event, Infallible>>> {
    let mut last_sent = String::new();
    let mut last_sent_at = Instant::now();
    let changes = IntervalStream::new(tokio::time::interval(PUSH_INTERVAL)).filter_map(move |_| {
        let json = render();
        let is_due = json != last_sent || last_sent_at.elapsed() >= RESEND_INTERVAL;
        if !is_due {
            return None;
        }
        last_sent_at = Instant::now();
        last_sent.clone_from(&json);
        Some(Ok(sse::Event::default().data(json)))
    });
    Sse::new(changes)
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let started_at = Instant::now();
    let network = tokio::task::spawn_blocking(|| -> anyhow::Result<Network> {
        let mut network = Network::default();
        network.load(City::Hsl, "gtfs/hsl.zip", |trip: &Trip| {
            let start = trip.trip_id.rsplit('_').next()?;
            Some(format!(
                "hsl:start:{}:{}:{start}",
                trip.route_id, trip.direction_id?
            ))
        })?;
        network.load(City::Oulu, "gtfs/oulu.zip", |trip: &Trip| {
            Some(format!("oulu:trip:{}", trip.trip_id))
        })?;
        let today = Utc::now().with_timezone(&Helsinki).date_naive();
        let timetable_started_at = Instant::now();
        network
            .timetable
            .load(City::Hsl, "gtfs/hsl.zip", today, &network.shapes)?;
        network
            .timetable
            .load(City::Oulu, "gtfs/oulu.zip", today, &network.shapes)?;
        eprintln!("loaded timetable in {:?}", timetable_started_at.elapsed());
        Ok(network)
    })
    .await??;
    eprintln!(
        "loaded {} shapes in {:?}",
        network.shapes.len(),
        started_at.elapsed()
    );
    let stops = serde_json::to_string(&network.stops)?;
    let network = Arc::new(network);

    let state: SharedState = Arc::default();
    let (vehicle_sender, vehicle_receiver) = mpsc::unbounded_channel();
    let (sender, _) = broadcast::channel(QUEUED_BATCHES);

    tokio::spawn(follow_feed(
        "hsl",
        "mqtt.hsl.fi",
        "/hfp/v2/journey/ongoing/vp/#",
        parse_hsl,
        network.clone(),
        vehicle_sender.clone(),
        state.clone(),
    ));
    tokio::spawn(follow_feed(
        "oulu",
        "mqtt.digitransit.fi",
        "/gtfsrt/vp/OULU/#",
        parse_oulu,
        network.clone(),
        vehicle_sender.clone(),
        state.clone(),
    ));
    tokio::spawn(realtime::follow_trip_updates(
        network.clone(),
        state.clone(),
    ));
    tokio::spawn(tracker::forget_finished(state.clone()));
    tokio::spawn(send_batches(vehicle_receiver, sender.clone()));
    let departures_network = network.clone();
    let departures_state = state.clone();
    let trip_network = network.clone();
    let trip_state = state.clone();
    let trips_network = network.clone();
    let trips_state = state;

    let identity = Identity::self_signed(["localhost", "127.0.0.1", "::1"])?;
    let certificate_hash = identity.certificate_chain().as_slice()[0]
        .hash()
        .fmt(Sha256DigestFmt::BytesArray);

    let config = ServerConfig::builder()
        .with_bind_default(WEBTRANSPORT_PORT)
        .with_identity(identity)
        .keep_alive_interval(Some(Duration::from_secs(3)))
        .build();
    let endpoint = Endpoint::server(config)?;

    tokio::spawn(async move {
        loop {
            let incoming = endpoint.accept().await;
            let receiver = sender.subscribe();
            tokio::spawn(async move {
                if let Err(error) = serve_client(incoming, receiver).await {
                    eprintln!("client: {error}");
                }
            });
        }
    });

    let app = Router::new()
        .route(
            "/api/cert-hash",
            get(|| async move { ([("content-type", "application/json")], certificate_hash) }),
        )
        .route(
            "/api/stops",
            get(|| async move { ([("content-type", "application/json")], stops) }),
        )
        .route(
            "/api/stops/{id}/departures",
            get(move |Path(id): Path<String>| async move {
                push_changes(move || {
                    let departures = departures_network.timetable.departures(
                        &id,
                        Utc::now().timestamp(),
                        &departures_state.lock().unwrap().trips,
                    );
                    serde_json::to_string(&departures).unwrap()
                })
            }),
        )
        .route(
            "/api/vehicles/{id}/trip",
            get(move |Path(id): Path<String>| async move {
                push_changes(move || {
                    let state = trip_state.lock().unwrap();
                    let view = state.vehicle_trips.get(&id).map(|trip| {
                        trip_network.timetable.trip(
                            *trip,
                            state.trips.get(trip),
                            Some(id.clone()),
                            Utc::now().timestamp(),
                        )
                    });
                    serde_json::to_string(&view).unwrap()
                })
            }),
        )
        .route(
            "/api/trips/{id}",
            get(move |Path(id): Path<String>| async move {
                let trip = trips_network.timetable.trip_index(&id);
                push_changes(move || {
                    let state = trips_state.lock().unwrap();
                    let view = trip.map(|trip| {
                        let vehicle = state
                            .vehicle_trips
                            .iter()
                            .find(|(_, vehicle_trip)| **vehicle_trip == trip)
                            .map(|(vehicle, _)| vehicle.clone());
                        trips_network.timetable.trip(
                            trip,
                            state.trips.get(&trip),
                            vehicle,
                            Utc::now().timestamp(),
                        )
                    });
                    serde_json::to_string(&view).unwrap()
                })
            }),
        )
        .route(
            "/api/shapes/{key}",
            get(move |Path(key): Path<String>| async move {
                match network.shapes.get(&key) {
                    Some(shape) => Json(shape).into_response(),
                    None => StatusCode::NOT_FOUND.into_response(),
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind(HTTP_ADDRESS).await?;
    eprintln!("http on {HTTP_ADDRESS}, webtransport on udp {WEBTRANSPORT_PORT}");
    axum::serve(listener, app).await?;

    Ok(())
}
