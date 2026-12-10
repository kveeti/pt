use std::collections::HashMap;
use std::fmt;
use std::fs::File;

use anyhow::Context;
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use crate::prepared::Prepared;
use crate::tiles::{self, Tiles};
use crate::timetable::Timetable;

const METERS_PER_DEGREE: f64 = 111_320.0;
const MAX_OFFSET_METERS: f64 = 100.0;
const STICKY_METERS: f64 = 20.0;
const JUMP_COST: f64 = 0.1;
const WINDOW_BEHIND_METERS: f64 = 200.0;
const WINDOW_AHEAD_METERS: f64 = 2000.0;
const PLACE_RADIUS_METERS: f64 = 150.0;
pub const BYTE_ORDER_MARK: &[u8] = b"\xef\xbb\xbf";

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum City {
    Hsl,
    Oulu,
}

impl City {
    pub const ALL: [City; 2] = [City::Hsl, City::Oulu];

    pub fn gtfs_path(self) -> &'static str {
        match self {
            City::Hsl => "gtfs/hsl.zip",
            City::Oulu => "gtfs/oulu.zip",
        }
    }

    pub fn gtfs_url(self) -> &'static str {
        match self {
            City::Hsl => "https://infopalvelut.storage.hsldev.com/gtfs/hsl.zip",
            City::Oulu => "https://tvv.fra1.digitaloceanspaces.com/229.zip",
        }
    }

    fn exact_key(self, trip: &Trip) -> Option<String> {
        match self {
            City::Hsl => {
                let start = trip.trip_id.rsplit('_').next()?;
                Some(format!(
                    "hsl:start:{}:{}:{start}",
                    trip.route_id, trip.direction_id?
                ))
            }
            City::Oulu => Some(format!("oulu:trip:{}", trip.trip_id)),
        }
    }
}

impl fmt::Display for City {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str(match self {
            City::Hsl => "hsl",
            City::Oulu => "oulu",
        })
    }
}

pub struct Shape {
    coordinates: Vec<[f64; 2]>,
    distances: Vec<f64>,
}

#[derive(Serialize)]
pub struct Stop {
    pub id: String,
    pub name: String,
    pub code: String,
    pub lon: f64,
    pub lat: f64,
    pub place: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    #[serde(skip)]
    pub parent: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Place {
    pub id: String,
    name: String,
    lon: f64,
    lat: f64,
    is_hub: bool,
}

#[derive(Clone)]
pub struct Located {
    pub shape: String,
    pub distance: f64,
}

#[derive(Default)]
pub struct Network {
    pub timetable: Timetable,
    pub tiles: Tiles,
    pub prepared_shapes: HashMap<String, Prepared>,
    pub fresh_until: i64,
    shapes: HashMap<String, Shape>,
    candidates: HashMap<String, Vec<String>>,
}

#[derive(Deserialize)]
pub struct Trip {
    pub route_id: String,
    pub service_id: String,
    pub trip_id: String,
    #[serde(default)]
    pub trip_headsign: String,
    pub direction_id: Option<u8>,
    pub shape_id: Option<String>,
}

#[derive(Deserialize)]
struct ShapePoint {
    shape_id: String,
    shape_pt_lat: f64,
    shape_pt_lon: f64,
    shape_pt_sequence: u32,
}

impl Shape {
    fn new(mut points: Vec<ShapePoint>) -> Shape {
        points.sort_by_key(|point| point.shape_pt_sequence);
        let coordinates: Vec<[f64; 2]> = points
            .iter()
            .map(|point| [point.shape_pt_lon, point.shape_pt_lat])
            .collect();

        let mut distances = vec![0.0];
        let mut total = 0.0;
        for pair in coordinates.windows(2) {
            let cos = pair[0][1].to_radians().cos();
            let dx = (pair[1][0] - pair[0][0]) * cos * METERS_PER_DEGREE;
            let dy = (pair[1][1] - pair[0][1]) * METERS_PER_DEGREE;
            total += (dx * dx + dy * dy).sqrt();
            distances.push((total * 100.0).round() / 100.0);
        }

        Shape {
            coordinates,
            distances,
        }
    }

    fn bytes(&self) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(4 + self.distances.len() * 12);
        bytes.extend((self.distances.len() as u32).to_le_bytes());
        for ([lon, lat], distance) in self.coordinates.iter().zip(&self.distances) {
            bytes.extend(((lon * 1e6).round() as i32).to_le_bytes());
            bytes.extend(((lat * 1e6).round() as i32).to_le_bytes());
            bytes.extend((*distance as f32).to_le_bytes());
        }
        bytes
    }

    fn closest(&self, index: usize, lon: f64, lat: f64) -> (f64, f64) {
        let cos = lat.to_radians().cos();
        let local = |point: [f64; 2]| {
            (
                (point[0] - lon) * cos * METERS_PER_DEGREE,
                (point[1] - lat) * METERS_PER_DEGREE,
            )
        };
        let (from_distance, to_distance) = (self.distances[index], self.distances[index + 1]);
        let (ax, ay) = local(self.coordinates[index]);
        let (bx, by) = local(self.coordinates[index + 1]);
        let (dx, dy) = (bx - ax, by - ay);
        let length_squared = dx * dx + dy * dy;
        let progress = if length_squared == 0.0 {
            0.0
        } else {
            (-(ax * dx + ay * dy) / length_squared).clamp(0.0, 1.0)
        };
        let (px, py) = (ax + progress * dx, ay + progress * dy);
        let offset = (px * px + py * py).sqrt();
        let distance = from_distance + progress * (to_distance - from_distance);
        (offset, distance)
    }

    pub fn place(&self, points: &[[f64; 2]]) -> Vec<f64> {
        let segments = self.coordinates.len().saturating_sub(1);
        let mut start = 0;
        let mut previous = 0.0;

        points
            .iter()
            .map(|&[lon, lat]| {
                let mut best: Option<(f64, usize, f64)> = None;
                for index in start..segments {
                    let is_past_best = best.is_some_and(|(best_score, _, _)| {
                        (self.distances[index] - previous) * JUMP_COST > best_score
                    });
                    if is_past_best {
                        break;
                    }
                    let (offset, distance) = self.closest(index, lon, lat);
                    let distance = distance.max(previous);
                    let score = offset + (distance - previous) * JUMP_COST;
                    if best.is_none_or(|(best_score, _, _)| score < best_score) {
                        best = Some((score, index, distance));
                    }
                }
                if let Some((_, index, distance)) = best {
                    start = index;
                    previous = distance;
                }
                previous
            })
            .collect()
    }

    fn project(
        &self,
        lon: f64,
        lat: f64,
        window: Option<(f64, f64)>,
        around: Option<f64>,
    ) -> Option<(f64, f64)> {
        let segments = self.coordinates.len().saturating_sub(1);
        let (first, last) = match window {
            Some((start, end)) => (
                self.distances
                    .partition_point(|distance| *distance < start)
                    .saturating_sub(1),
                self.distances
                    .partition_point(|distance| *distance <= end)
                    .min(segments),
            ),
            None => (0, segments),
        };
        let mut best: Option<(f64, f64, f64)> = None;

        for index in first..last {
            let (offset, distance) = self.closest(index, lon, lat);
            let score = offset + around.map_or(0.0, |around| (distance - around).abs() * JUMP_COST);

            if best.is_none_or(|(best_score, _, _)| score < best_score) {
                best = Some((score, offset, distance));
            }
        }

        best.map(|(_, offset, distance)| (offset, distance))
    }
}

impl Network {
    pub fn new(today: NaiveDate, fresh_until: i64) -> anyhow::Result<Network> {
        let mut network = Network::default();
        for city in City::ALL {
            network.load(city, today)?;
        }
        let places = network.group_places();
        network.tiles = tiles::build(&network.timetable.stops, &places);
        network.prepared_shapes = network
            .shapes
            .iter()
            .map(|(key, shape)| (key.clone(), Prepared::binary(shape.bytes())))
            .collect();
        network.fresh_until = fresh_until;
        Ok(network)
    }

    fn load(&mut self, city: City, today: NaiveDate) -> anyhow::Result<()> {
        let path = city.gtfs_path();
        let file = File::open(path).with_context(|| format!("{path} missing, run make gtfs"))?;
        let mut archive = zip::ZipArchive::new(file)?;

        let mut points: HashMap<String, Vec<ShapePoint>> = HashMap::new();
        for point in
            csv::Reader::from_reader(archive.by_name("shapes.txt")?).deserialize::<ShapePoint>()
        {
            let point = point?;
            points
                .entry(format!("{city}:{}", point.shape_id))
                .or_default()
                .push(point);
        }
        for (key, points) in points {
            self.shapes.insert(key, Shape::new(points));
        }

        let candidates = &mut self.candidates;
        self.timetable
            .load(city, &mut archive, path, today, &self.shapes, |trip| {
                let (Some(shape_id), Some(direction_id)) = (&trip.shape_id, trip.direction_id)
                else {
                    return;
                };
                let shape = format!("{city}:{shape_id}");
                let route_key = format!("{city}:route:{}:{direction_id}", trip.route_id);
                for key in city.exact_key(trip).into_iter().chain([route_key]) {
                    let shapes = candidates.entry(key).or_default();
                    if !shapes.contains(&shape) {
                        shapes.push(shape.clone());
                    }
                }
            })
    }

    fn group_places(&mut self) -> Vec<Place> {
        let stops = &mut self.timetable.stops;
        let mut hubs: HashMap<String, Vec<usize>> = HashMap::new();
        let mut clusters: HashMap<String, Vec<Vec<usize>>> = HashMap::new();
        for (index, stop) in stops.iter().enumerate() {
            if let Some(parent) = &stop.parent {
                hubs.entry(parent.clone()).or_default().push(index);
                continue;
            }
            let city = stop.id.split(':').next().unwrap_or_default();
            let name_key = format!("{city} {}", split_side(&stop.name).0);
            let name_clusters = clusters.entry(name_key).or_default();
            let cluster = name_clusters.iter_mut().find(|members| {
                members
                    .iter()
                    .any(|&member| meters_between(&stops[member], stop) < PLACE_RADIUS_METERS)
            });
            match cluster {
                Some(members) => members.push(index),
                None => name_clusters.push(vec![index]),
            }
        }

        let groups = hubs
            .into_iter()
            .map(|(parent, members)| (Some(parent), members))
            .chain(
                clusters
                    .into_values()
                    .flatten()
                    .map(|members| (None, members)),
            );
        let mut places = Vec::new();
        for (parent, members) in groups {
            let mut name_counts: Vec<(&str, usize)> = Vec::new();
            for &member in &members {
                let name = stops[member].name.as_str();
                match name_counts.iter_mut().find(|(counted, _)| *counted == name) {
                    Some((_, count)) => *count += 1,
                    None => name_counts.push((name, 1)),
                }
            }
            let mut most_common = name_counts[0];
            for counted in name_counts {
                if counted.1 > most_common.1 {
                    most_common = counted;
                }
            }
            let count = members.len() as f64;
            places.push(Place {
                id: parent
                    .clone()
                    .unwrap_or_else(|| stops[members[0]].id.clone()),
                name: split_side(most_common.0).0.to_string(),
                lon: members.iter().map(|&member| stops[member].lon).sum::<f64>() / count,
                lat: members.iter().map(|&member| stops[member].lat).sum::<f64>() / count,
                is_hub: parent.is_some(),
            });
            let id = &places.last().unwrap().id;
            for &member in &members {
                stops[member].place = id.clone();
            }
        }
        places.sort_by(|a, b| a.id.cmp(&b.id));
        places
    }

    pub fn locate(
        &self,
        trip_shape: Option<&String>,
        keys: &[String],
        lon: f64,
        lat: f64,
        previous: Option<&Located>,
    ) -> Option<Located> {
        let candidates = match trip_shape {
            Some(shape) => std::slice::from_ref(shape),
            None => keys.iter().find_map(|key| self.candidates.get(key))?,
        };
        let mut best: Option<(f64, Located)> = None;

        for shape_key in candidates {
            let Some(shape) = self.shapes.get(shape_key) else {
                continue;
            };
            let previous_distance = previous
                .filter(|previous| &previous.shape == shape_key)
                .map(|previous| previous.distance);
            let window = previous_distance.map(|distance| {
                (
                    distance - WINDOW_BEHIND_METERS,
                    distance + WINDOW_AHEAD_METERS,
                )
            });
            let Some((offset, distance)) = window
                .and_then(|window| shape.project(lon, lat, Some(window), previous_distance))
                .filter(|(offset, _)| *offset <= MAX_OFFSET_METERS)
                .or_else(|| shape.project(lon, lat, None, None))
            else {
                continue;
            };
            let score = if previous_distance.is_some() {
                offset - STICKY_METERS
            } else {
                offset
            };

            if offset <= MAX_OFFSET_METERS
                && best
                    .as_ref()
                    .is_none_or(|(best_score, _)| score < *best_score)
            {
                best = Some((
                    score,
                    Located {
                        shape: shape_key.clone(),
                        distance,
                    },
                ));
            }
        }

        best.map(|(_, located)| located)
    }
}

pub fn split_side(name: &str) -> (&str, Option<&str>) {
    match name.rsplit_once(' ') {
        Some((base, side @ ("E" | "P"))) => (base, Some(side)),
        _ => (name, None),
    }
}

fn meters_between(a: &Stop, b: &Stop) -> f64 {
    ((a.lon - b.lon) * b.lat.to_radians().cos()).hypot(a.lat - b.lat) * METERS_PER_DEGREE
}
