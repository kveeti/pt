use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::{broadcast, mpsc, oneshot, watch};
use wtransport::Connection;

use crate::feeds::Vehicle;
use crate::gtfs::{Located, Network};
use crate::realtime::{self, TripUpdate};
use crate::tiles;
use crate::timetable::{LiveTrip, TripIndex};
use crate::tracker::{Observation, TrackedTrip};

const TICK_INTERVAL: Duration = Duration::from_millis(100);
const TRIP_TICKS: u64 = 10;
const OVERVIEW_TICKS: u64 = 25;
const FORGET_TICKS: u64 = 600;
const TILE_ZOOM: u8 = 10;
const MAX_DATAGRAM_BYTES: usize = 1000;
const QUEUED_TICKS: usize = 32;
const VEHICLE_KEEP: Duration = Duration::from_secs(2 * 60);
const OVERVIEW_FRESH: Duration = Duration::from_secs(5);
const TRIP_KEEP_SECONDS: i64 = 30 * 60;
const OVERVIEW_KIND: u8 = 0;
const DETAIL_KIND: u8 = 1;

pub enum Input {
    Vehicle(Vehicle),
    TripUpdates(Vec<TripUpdate>),
    Join(oneshot::Sender<Joined>),
}

pub struct Joined {
    vehicles: String,
    ticks: broadcast::Receiver<Arc<Tick>>,
    trips: Arc<TileTrips>,
}

#[derive(PartialEq)]
struct Info {
    mode: String,
    route: String,
    shape: Option<String>,
    trip: Option<String>,
}

struct TrackedVehicle {
    id: String,
    info: Info,
    trip: Option<TripIndex>,
    located: Option<Located>,
    lon: f64,
    lat: f64,
    time: u64,
    seen_at: Instant,
}

struct TileTrip {
    id: String,
    live: LiveTrip,
    json: String,
    tiles: Vec<String>,
}

type TileTrips = HashMap<String, Arc<TileTrip>>;

#[derive(Serialize)]
struct TiledTrip<'a> {
    #[serde(flatten)]
    trip: &'a LiveTrip,
    tiles: &'a [String],
}

#[derive(Deserialize, Default)]
struct Wanted {
    tiles: HashSet<String>,
    trips: HashSet<String>,
}

impl Wanted {
    fn covers(&self, trip: &TileTrip) -> bool {
        self.trips.contains(&trip.id) || trip.tiles.iter().any(|tile| self.tiles.contains(tile))
    }
}

pub struct Tick {
    vehicles: Option<String>,
    overview: Vec<Vec<u8>>,
    details: HashMap<String, Vec<Vec<u8>>>,
    set: Vec<Arc<TileTrip>>,
    removed: Vec<Arc<TileTrip>>,
    trips: Arc<TileTrips>,
}

struct Live {
    network: Arc<Network>,
    tracked: HashMap<TripIndex, TrackedTrip>,
    numbers: HashMap<String, u32>,
    vehicles: HashMap<u32, TrackedVehicle>,
    infos: Vec<String>,
    details: HashMap<String, Vec<Vec<u8>>>,
    trips: Arc<TileTrips>,
    tick: u64,
    sender: broadcast::Sender<Arc<Tick>>,
}

impl Live {
    fn see(&mut self, vehicle: Vehicle) {
        let number = match self.numbers.get(&vehicle.id) {
            Some(number) => *number,
            None => {
                let number = self.numbers.len() as u32;
                self.numbers.insert(vehicle.id.clone(), number);
                number
            }
        };
        let previous = self.vehicles.get(&number);

        let timetable = &self.network.timetable;
        let trip = vehicle
            .trip_key
            .as_deref()
            .and_then(|key| timetable.trip_for(key, vehicle.time as i64));
        let pattern = trip.and_then(|trip| timetable.pattern(trip));
        let located = self.network.locate(
            pattern.map(|pattern| &pattern.shape),
            &vehicle.route_keys,
            vehicle.lon,
            vehicle.lat,
            previous.and_then(|previous| previous.located.as_ref()),
        );
        let distance = located.as_ref().map(|located| located.distance);
        if let Some(trip) = trip {
            self.tracked.entry(trip).or_default().observe(
                timetable.stop_times(trip),
                pattern,
                Observation {
                    time: vehicle.time as i64,
                    distance,
                    stop_sequence: vehicle.stop_sequence,
                },
            );
        }

        let mut detail = Vec::with_capacity(33);
        detail.extend(number.to_le_bytes());
        let flags = vehicle.is_door_open.is_some() as u8
            | ((vehicle.is_door_open == Some(true)) as u8) << 1
            | (vehicle.is_at_stop.is_some() as u8) << 2
            | ((vehicle.is_at_stop == Some(true)) as u8) << 3;
        detail.push(flags);
        detail.extend(((vehicle.lat * 1e7).round() as i32).to_le_bytes());
        detail.extend(((vehicle.lon * 1e7).round() as i32).to_le_bytes());
        detail.extend((vehicle.time as u32).to_le_bytes());
        for value in [
            vehicle.speed,
            vehicle.heading,
            vehicle.acceleration,
            distance,
        ] {
            detail.extend((value.unwrap_or(f64::NAN) as f32).to_le_bytes());
        }
        self.details
            .entry(tile_of(vehicle.lon, vehicle.lat))
            .or_default()
            .push(detail);

        let info = Info {
            mode: vehicle.mode,
            route: vehicle.route,
            shape: located.as_ref().map(|located| located.shape.clone()),
            trip: trip.map(|trip| timetable.trip_id(trip).to_string()),
        };
        if previous.is_none_or(|previous| previous.info != info) {
            self.infos.push(info_json(number, &vehicle.id, &info));
        }
        self.vehicles.insert(
            number,
            TrackedVehicle {
                id: vehicle.id,
                info,
                trip,
                located,
                lon: vehicle.lon,
                lat: vehicle.lat,
                time: vehicle.time,
                seen_at: Instant::now(),
            },
        );
    }

    fn update_trips(&mut self, updates: Vec<TripUpdate>) {
        let now = Utc::now().timestamp();
        for update in updates {
            let Some((trip, is_canceled, predictions)) =
                realtime::match_trip(&self.network, update, now)
            else {
                continue;
            };
            let tracked = self.tracked.entry(trip).or_default();
            tracked.is_canceled = is_canceled;
            tracked.predictions = predictions;
            tracked.updated_at = tracked.updated_at.max(now);
        }
    }

    fn reset(&mut self, network: Arc<Network>) {
        self.network = network;
        self.tracked.clear();
        for vehicle in self.vehicles.values_mut() {
            vehicle.trip = None;
        }
    }

    fn join(&self) -> Joined {
        Joined {
            vehicles: self.vehicles_line(),
            ticks: self.sender.subscribe(),
            trips: self.trips.clone(),
        }
    }

    fn vehicles_line(&self) -> String {
        let infos: Vec<String> = self
            .vehicles
            .iter()
            .map(|(number, vehicle)| info_json(*number, &vehicle.id, &vehicle.info))
            .collect();
        format!("{{\"vehicles\":[{}]}}\n", infos.join(","))
    }

    fn tile_trips(&self) -> TileTrips {
        let mut vehicles: HashMap<TripIndex, &String> = HashMap::new();
        for vehicle in self.vehicles.values() {
            let Some(trip) = vehicle.trip else {
                continue;
            };
            let id = vehicles.entry(trip).or_insert(&vehicle.id);
            *id = (*id).min(&vehicle.id);
        }
        let now = Utc::now().timestamp();
        let timetable = &self.network.timetable;
        self.tracked
            .iter()
            .map(|(trip, tracked)| {
                let vehicle = vehicles.get(trip).map(|vehicle| (*vehicle).clone());
                let live = timetable.live_trip(*trip, tracked, vehicle, now);
                let old = self.trips.get(&live.trip);
                if let Some(old) = old
                    && old.live == live
                {
                    return (live.trip, old.clone());
                }
                let tiles = match old {
                    Some(old) => old.tiles.clone(),
                    None => {
                        let mut tiles: Vec<String> = timetable
                            .stop_positions(*trip)
                            .map(|[lon, lat]| tile_of(lon, lat))
                            .collect();
                        tiles.sort_unstable();
                        tiles.dedup();
                        tiles
                    }
                };
                let json = serde_json::to_string(&TiledTrip {
                    trip: &live,
                    tiles: &tiles,
                })
                .unwrap();
                let id = live.trip.clone();
                (
                    id.clone(),
                    Arc::new(TileTrip {
                        id,
                        live,
                        json,
                        tiles,
                    }),
                )
            })
            .collect()
    }

    fn advance(&mut self) {
        self.tick += 1;
        let now = Instant::now();
        self.vehicles
            .retain(|_, vehicle| now - vehicle.seen_at < VEHICLE_KEEP);
        if self.tick % FORGET_TICKS == 0 {
            let cutoff = Utc::now().timestamp() - TRIP_KEEP_SECONDS;
            self.tracked.retain(|_, trip| trip.updated_at >= cutoff);
        }

        let overview = if self.tick % OVERVIEW_TICKS == 0 {
            pack(
                OVERVIEW_KIND,
                self.vehicles
                    .iter()
                    .filter(|(_, vehicle)| now - vehicle.seen_at < OVERVIEW_FRESH)
                    .map(|(number, vehicle)| {
                        let mut record = number.to_le_bytes().to_vec();
                        record.extend(((vehicle.lat * 1e7).round() as i32).to_le_bytes());
                        record.extend(((vehicle.lon * 1e7).round() as i32).to_le_bytes());
                        record.extend((vehicle.time as u32).to_le_bytes());
                        record
                    }),
            )
        } else {
            Vec::new()
        };

        let mut set = Vec::new();
        let mut removed = Vec::new();
        if self.tick % TRIP_TICKS == 0 {
            let trips = self.tile_trips();
            for (id, trip) in &trips {
                if self.trips.get(id).is_none_or(|old| !Arc::ptr_eq(old, trip)) {
                    set.push(trip.clone());
                }
            }
            for (id, old) in self.trips.iter() {
                if !trips.contains_key(id) {
                    removed.push(old.clone());
                }
            }
            self.trips = Arc::new(trips);
        }

        let infos = std::mem::take(&mut self.infos);
        let tick = Tick {
            vehicles: (!infos.is_empty())
                .then(|| format!("{{\"vehicles\":[{}]}}\n", infos.join(","))),
            overview,
            details: std::mem::take(&mut self.details)
                .into_iter()
                .map(|(tile, records)| (tile, pack(DETAIL_KIND, records.into_iter())))
                .collect(),
            set,
            removed,
            trips: self.trips.clone(),
        };
        let _ = self.sender.send(Arc::new(tick));
    }
}

fn info_json(number: u32, id: &str, info: &Info) -> String {
    serde_json::to_string(&(number, id, &info.mode, &info.route, &info.shape, &info.trip)).unwrap()
}

fn trips_line<'a>(
    set: impl Iterator<Item = &'a Arc<TileTrip>>,
    removed: impl Iterator<Item = &'a Arc<TileTrip>>,
) -> Option<String> {
    let set: Vec<&str> = set.map(|trip| trip.json.as_str()).collect();
    let removed: Vec<&str> = removed.map(|trip| trip.id.as_str()).collect();
    if set.is_empty() && removed.is_empty() {
        return None;
    }
    Some(format!(
        "{{\"set\":[{}],\"removed\":{}}}\n",
        set.join(","),
        serde_json::to_string(&removed).unwrap()
    ))
}

fn pack(kind: u8, records: impl Iterator<Item = Vec<u8>>) -> Vec<Vec<u8>> {
    let mut datagrams = Vec::new();
    let mut current = vec![kind];
    for record in records {
        if current.len() + record.len() > MAX_DATAGRAM_BYTES {
            datagrams.push(std::mem::replace(&mut current, vec![kind]));
        }
        current.extend(record);
    }
    if current.len() > 1 {
        datagrams.push(current);
    }
    datagrams
}

fn tile_of(lon: f64, lat: f64) -> String {
    let (x, y) = tiles::tile_of(TILE_ZOOM, lon, lat);
    format!("{TILE_ZOOM}/{x}/{y}")
}

pub async fn run(
    mut network: watch::Receiver<Arc<Network>>,
    mut inputs: mpsc::UnboundedReceiver<Input>,
) {
    let mut live = Live {
        network: network.borrow_and_update().clone(),
        tracked: HashMap::new(),
        numbers: HashMap::new(),
        vehicles: HashMap::new(),
        infos: Vec::new(),
        details: HashMap::new(),
        trips: Arc::default(),
        tick: 0,
        sender: broadcast::channel(QUEUED_TICKS).0,
    };
    let mut interval = tokio::time::interval(TICK_INTERVAL);
    loop {
        tokio::select! {
            _ = interval.tick() => live.advance(),
            Some(input) = inputs.recv() => match input {
                Input::Vehicle(vehicle) => live.see(vehicle),
                Input::TripUpdates(updates) => live.update_trips(updates),
                Input::Join(reply) => {
                    let _ = reply.send(live.join());
                }
            },
            Ok(()) = network.changed() => live.reset(network.borrow_and_update().clone()),
        }
    }
}

async fn join(inputs: &mpsc::UnboundedSender<Input>) -> anyhow::Result<Joined> {
    let (reply, joined) = oneshot::channel();
    inputs.send(Input::Join(reply))?;
    Ok(joined.await?)
}

pub async fn serve(
    connection: Connection,
    inputs: mpsc::UnboundedSender<Input>,
) -> anyhow::Result<()> {
    let (mut stream, requests) = connection.accept_bi().await?;
    let mut requests = BufReader::new(requests).lines();
    let Joined {
        vehicles,
        mut ticks,
        mut trips,
    } = join(&inputs).await?;
    stream.write_all(vehicles.as_bytes()).await?;
    let mut wanted = Wanted::default();

    loop {
        tokio::select! {
            request = requests.next_line() => {
                let Some(request) = request? else {
                    return Ok(());
                };
                let request: Wanted = serde_json::from_str(&request)?;
                let added = trips
                    .values()
                    .filter(|trip| request.covers(trip) && !wanted.covers(trip));
                let line = trips_line(added, std::iter::empty());
                wanted = request;
                if let Some(line) = line {
                    stream.write_all(line.as_bytes()).await?;
                }
            }
            tick = ticks.recv() => {
                let tick = match tick {
                    Ok(tick) => tick,
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        let joined = join(&inputs).await?;
                        let covered = joined.trips.values().filter(|trip| wanted.covers(trip));
                        let removed = trips
                            .values()
                            .filter(|trip| wanted.covers(trip) && !joined.trips.contains_key(&trip.id));
                        let lines = [Some(joined.vehicles), trips_line(covered, removed)];
                        for line in lines.into_iter().flatten() {
                            stream.write_all(line.as_bytes()).await?;
                        }
                        (ticks, trips) = (joined.ticks, joined.trips);
                        continue;
                    }
                    Err(error) => return Err(error.into()),
                };
                for datagram in &tick.overview {
                    connection.send_datagram(datagram)?;
                }
                for tile in &wanted.tiles {
                    for datagram in tick.details.get(tile).into_iter().flatten() {
                        connection.send_datagram(datagram)?;
                    }
                }
                trips = tick.trips.clone();
                if let Some(vehicles) = &tick.vehicles {
                    stream.write_all(vehicles.as_bytes()).await?;
                }
                let is_wanted = |trip: &&Arc<TileTrip>| wanted.covers(trip);
                let line = trips_line(
                    tick.set.iter().filter(is_wanted),
                    tick.removed.iter().filter(is_wanted),
                );
                if let Some(line) = line {
                    stream.write_all(line.as_bytes()).await?;
                }
            }
        }
    }
}
