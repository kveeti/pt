use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::Path;

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use crate::tiles::{self, Tiles};
use crate::timetable::{Mode, StopIndex, Timetable};

const METERS_PER_DEGREE: f64 = 111_320.0;
const MAX_OFFSET_METERS: f64 = 40.0;
const TRAIN_MAX_OFFSET_METERS: f64 = 20.0;
const STICKY_METERS: f64 = 20.0;
const JUMP_COST: f64 = 0.1;
const WINDOW_BEHIND_METERS: f64 = 200.0;
const WINDOW_AHEAD_METERS: f64 = 2000.0;
const PLACE_RADIUS_METERS: f64 = 150.0;
pub const BYTE_ORDER_MARK: &[u8] = b"\xef\xbb\xbf";

pub fn read_csv<R: Read>(reader: R) -> csv::Reader<R> {
    csv::ReaderBuilder::new()
        .trim(csv::Trim::All)
        .from_reader(reader)
}

pub struct Source {
    pub id: &'static str,
    pub gtfs_url: &'static str,
    pub is_without_trains: bool,
}

impl Source {
    pub fn gtfs_path(&self) -> String {
        format!("gtfs/{}.zip", self.id)
    }
}

pub const SOURCES: [Source; 23] = [
    Source {
        id: "hsl",
        gtfs_url: "https://infopalvelut.storage.hsldev.com/gtfs/hsl.zip",
        is_without_trains: true,
    },
    Source {
        id: "oulu",
        gtfs_url: "https://tvv.fra1.digitaloceanspaces.com/229.zip",
        is_without_trains: false,
    },
    Source {
        id: "tampere",
        gtfs_url: "https://ekstrat.tampere.fi/ekstrat/ptdata/tamperefeed_deprecated.zip",
        is_without_trains: false,
    },
    Source {
        id: "linkki",
        gtfs_url: "https://tvv.fra1.digitaloceanspaces.com/209.zip",
        is_without_trains: false,
    },
    Source {
        id: "lappeenranta",
        gtfs_url: "https://tvv.fra1.digitaloceanspaces.com/225.zip",
        is_without_trains: false,
    },
    Source {
        id: "joensuu",
        gtfs_url: "https://tvv.fra1.digitaloceanspaces.com/207.zip",
        is_without_trains: false,
    },
    Source {
        id: "kuopio",
        gtfs_url: "https://tvv.fra1.digitaloceanspaces.com/221.zip",
        is_without_trains: false,
    },
    Source {
        id: "foli",
        gtfs_url: "http://data.foli.fi/gtfs/gtfs.zip",
        is_without_trains: false,
    },
    Source {
        id: "hameenlinna",
        gtfs_url: "https://tvv.fra1.digitaloceanspaces.com/203.zip",
        is_without_trains: false,
    },
    Source {
        id: "lahti",
        gtfs_url: "https://tvv.fra1.digitaloceanspaces.com/223.zip",
        is_without_trains: false,
    },
    Source {
        id: "vaasa",
        gtfs_url: "https://tvv.fra1.digitaloceanspaces.com/249.zip",
        is_without_trains: false,
    },
    Source {
        id: "mikkeli",
        gtfs_url: "https://tvv.fra1.digitaloceanspaces.com/227.zip",
        is_without_trains: false,
    },
    Source {
        id: "pori",
        gtfs_url: "https://tvv.fra1.digitaloceanspaces.com/231.zip",
        is_without_trains: false,
    },
    Source {
        id: "kouvola",
        gtfs_url: "https://tvv.fra1.digitaloceanspaces.com/219.zip",
        is_without_trains: false,
    },
    Source {
        id: "kotka",
        gtfs_url: "https://tvv.fra1.digitaloceanspaces.com/217.zip",
        is_without_trains: false,
    },
    Source {
        id: "rovaniemi",
        gtfs_url: "https://tvv.fra1.digitaloceanspaces.com/237.zip",
        is_without_trains: false,
    },
    Source {
        id: "salo",
        gtfs_url: "https://tvv.fra1.digitaloceanspaces.com/239.zip",
        is_without_trains: false,
    },
    Source {
        id: "kajaani",
        gtfs_url: "https://tvv.fra1.digitaloceanspaces.com/211.zip",
        is_without_trains: false,
    },
    Source {
        id: "digitraffic",
        gtfs_url: "https://rata.digitraffic.fi/api/v1/trains/gtfs-passenger-stops.zip",
        is_without_trains: false,
    },
    Source {
        id: "harma",
        gtfs_url: "https://harmanliikenne.bussikaista.fi/sites/harma/files/gtfs/export/latest.zip",
        is_without_trains: false,
    },
    Source {
        id: "korsisaari",
        gtfs_url: "https://minfoapi.matkahuolto.fi/gtfs/036/gtfs.zip",
        is_without_trains: false,
    },
    Source {
        id: "ingvessvanback",
        gtfs_url: "https://minfoapi.matkahuolto.fi/gtfs/177/gtfs.zip",
        is_without_trains: false,
    },
    Source {
        id: "pahkakankaanliikenne",
        gtfs_url: "https://minfoapi.matkahuolto.fi/gtfs/198/gtfs.zip",
        is_without_trains: false,
    },
];

pub struct Shape {
    coordinates: Vec<[f64; 2]>,
    distances: Vec<f64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stop {
    pub id: String,
    pub name: String,
    pub code: String,
    pub lon: f64,
    pub lat: f64,
    pub place: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    #[serde(skip_serializing_if = "Mode::is_bus")]
    pub mode: Mode,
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
    #[serde(skip_serializing_if = "Mode::is_bus")]
    mode: Mode,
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
    pub delta_shapes: HashMap<String, Vec<u8>>,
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

impl Trip {
    pub fn route_variant(&self) -> Option<&str> {
        let (prefix, _) = self.trip_id.split_once('_')?;
        (prefix != self.route_id && prefix.starts_with(&self.route_id)).then_some(prefix)
    }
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
            .filter(|point| {
                point.shape_pt_lon.is_finite()
                    && point.shape_pt_lat.is_finite()
                    && (-180.0..=180.0).contains(&point.shape_pt_lon)
                    && (-90.0..=90.0).contains(&point.shape_pt_lat)
            })
            .map(|point| [point.shape_pt_lon, point.shape_pt_lat])
            .collect();

        if coordinates.is_empty() {
            return Shape {
                coordinates,
                distances: Vec::new(),
            };
        }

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

    fn delta_bytes(&self) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(8 + self.coordinates.len() * 4);
        write_varint(&mut bytes, self.coordinates.len() as u64);
        let mut prev_lon: i64 = 0;
        let mut prev_lat: i64 = 0;
        for &[lon, lat] in &self.coordinates {
            let q_lon = (lon * 1e6).round() as i64;
            let q_lat = (lat * 1e6).round() as i64;
            write_varint(&mut bytes, zigzag_i64(q_lon - prev_lon));
            write_varint(&mut bytes, zigzag_i64(q_lat - prev_lat));
            prev_lon = q_lon;
            prev_lat = q_lat;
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
        const PLACE_JUMP_COST: f64 = 0.02;
        let segments = self.coordinates.len().saturating_sub(1);
        let mut start = 0;
        let mut previous = 0.0;

        points
            .iter()
            .map(|&[lon, lat]| {
                let mut best: Option<(f64, usize, f64)> = None;
                for index in start..segments {
                    let is_past_best = best.is_some_and(|(best_score, _, _)| {
                        (self.distances[index] - previous) * PLACE_JUMP_COST > best_score
                    });
                    if is_past_best {
                        break;
                    }
                    let (offset, distance) = self.closest(index, lon, lat);
                    let distance = distance.max(previous);
                    let score =
                        offset * (1.0 + offset * 0.05) + (distance - previous) * PLACE_JUMP_COST;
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
        let mut national_stops: HashMap<String, Vec<StopIndex>> = HashMap::new();
        for source in &SOURCES {
            if !Path::new(&source.gtfs_path()).exists() {
                eprintln!("{}: no timetable", source.id);
                continue;
            }
            if let Err(error) = network.load(source, today, &mut national_stops) {
                eprintln!("loading {}: {error:#}", source.id);
            }
        }
        let places = network.group_places();
        network.tiles = tiles::build(&network.timetable.stops, &places);
        network.delta_shapes = network
            .shapes
            .iter()
            .map(|(key, shape)| (key.clone(), shape.delta_bytes()))
            .collect();
        network.fresh_until = fresh_until;
        Ok(network)
    }

    fn load(
        &mut self,
        source: &Source,
        today: NaiveDate,
        national_stops: &mut HashMap<String, Vec<StopIndex>>,
    ) -> anyhow::Result<()> {
        let city = source.id;
        let mut archive = zip::ZipArchive::new(File::open(source.gtfs_path())?)?;

        let mut points: HashMap<String, Vec<ShapePoint>> = HashMap::new();
        if let Ok(shapes_file) = archive.by_name("shapes.txt") {
            for point in read_csv(shapes_file).deserialize::<ShapePoint>() {
                let point = point?;
                points
                    .entry(format!("{city}:{}", point.shape_id))
                    .or_default()
                    .push(point);
            }
        }
        for (key, points) in points {
            let shape = Shape::new(points);
            if !shape.coordinates.is_empty() {
                self.shapes.insert(key, shape);
            }
        }

        let candidates = &mut self.candidates;
        self.timetable
            .load(source, &mut archive, today, &self.shapes, national_stops, |trip| {
                let (Some(shape_id), Some(direction_id)) = (&trip.shape_id, trip.direction_id)
                else {
                    return;
                };
                let shape = format!("{city}:{shape_id}");
                for route in std::iter::once(trip.route_id.as_str()).chain(trip.route_variant()) {
                    let shapes = candidates
                        .entry(format!("{city}:route:{route}:{direction_id}"))
                        .or_default();
                    if !shapes.contains(&shape) {
                        shapes.push(shape.clone());
                    }
                }
            })
    }

    fn group_places(&mut self) -> Vec<Place> {
        let consecutive = self.timetable.consecutive_stop_pairs();
        let stops = &mut self.timetable.stops;
        let mut hubs: HashMap<String, Vec<usize>> = HashMap::new();
        let mut clusters: HashMap<String, Vec<Vec<usize>>> = HashMap::new();
        let mut is_numbered = vec![false; stops.len()];

        for (index, stop) in stops.iter().enumerate() {
            if let Some(parent) = &stop.parent {
                hubs.entry(parent.clone()).or_default().push(index);
                continue;
            }
            let city = stop.id.split(':').next().unwrap_or_default();
            let (side_base, side) = split_side(&stop.name);
            let base = if side.is_some() {
                side_base
            } else if let Some((num_base, _)) = split_number(side_base) {
                is_numbered[index] = true;
                num_base
            } else {
                side_base
            };
            let name_key = format!("{city} {base}");
            let name_clusters = clusters.entry(name_key).or_default();
            let cluster = name_clusters.iter_mut().find(|members| {
                let is_near = members
                    .iter()
                    .any(|&member| meters_between(&stops[member], stop) < PLACE_RADIUS_METERS);
                if !is_near {
                    return false;
                }
                let check_consecutive =
                    is_numbered[index] || members.iter().any(|&member| is_numbered[member]);
                if check_consecutive
                    && members
                        .iter()
                        .any(|&member| consecutive.contains(&(member.min(index), member.max(index))))
                {
                    return false;
                }
                true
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
            let strip_numbers = parent.is_none()
                && members.len() > 1
                && members.iter().any(|&member| is_numbered[member])
                && members
                    .iter()
                    .any(|&member| stops[member].name != stops[members[0]].name);

            let mut name_counts: Vec<(&str, usize)> = Vec::new();
            for &member in &members {
                let (side_base, _) = split_side(&stops[member].name);
                let name = if strip_numbers {
                    split_number(side_base).map_or(side_base, |(base, _)| base)
                } else {
                    side_base
                };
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
            let mode = members
                .iter()
                .map(|&member| stops[member].mode)
                .max_by_key(|mode| mode.priority())
                .unwrap_or(Mode::Bus);
            let is_hub = parent.is_some() || members.len() >= 5;
            let place_id = parent.clone().unwrap_or_else(|| {
                if is_hub {
                    format!("hub:{}", stops[members[0]].id)
                } else {
                    stops[members[0]].id.clone()
                }
            });
            places.push(Place {
                id: place_id,
                name: most_common.0.to_string(),
                lon: members.iter().map(|&member| stops[member].lon).sum::<f64>() / count,
                lat: members.iter().map(|&member| stops[member].lat).sum::<f64>() / count,
                is_hub,
                mode,
            });
            let id = &places.last().unwrap().id;
            for &member in &members {
                stops[member].place = id.clone();
                if strip_numbers
                    && stops[member].platform.is_none()
                    && let Some((base, number)) = split_number(&stops[member].name)
                    && number.len() <= 2
                {
                    let (base, number) = (base.to_string(), number.to_string());
                    stops[member].name = base;
                    stops[member].platform = Some(number);
                }
            }
        }
        places.sort_by(|a, b| a.id.cmp(&b.id));
        places
    }

    pub fn locate(
        &self,
        trip_shape: Option<&String>,
        route_key: Option<&str>,
        lon: f64,
        lat: f64,
        previous: Option<&Located>,
        is_train: bool,
    ) -> Option<Located> {
        let max_offset = if is_train {
            TRAIN_MAX_OFFSET_METERS
        } else {
            MAX_OFFSET_METERS
        };
        let candidates = match trip_shape {
            Some(shape) => std::slice::from_ref(shape),
            None => self.candidates.get(route_key?)?,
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
            let Some((offset, distance)) = (match window {
                Some(window) => shape
                    .project(lon, lat, Some(window), previous_distance)
                    .filter(|(offset, _)| *offset <= max_offset)
                    .or_else(|| {
                        trip_shape
                            .is_none()
                            .then(|| shape.project(lon, lat, None, None))
                            .flatten()
                    }),
                None => shape.project(lon, lat, None, None),
            }) else {
                continue;
            };
            let score = if previous_distance.is_some() {
                offset - STICKY_METERS
            } else {
                offset
            };

            if offset <= max_offset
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

    pub fn offset(&self, shape_key: &str, lon: f64, lat: f64) -> Option<f64> {
        let (offset, _) = self.shapes.get(shape_key)?.project(lon, lat, None, None)?;
        Some(offset)
    }
}

pub fn split_side(name: &str) -> (&str, Option<&str>) {
    let trimmed = name.trim_end();
    if let Some(inside) = trimmed.strip_suffix(')')
        && let Some((base, paren)) = inside.rsplit_once('(')
    {
        let side = paren.trim();
        let base = base.trim_end();
        if !base.is_empty() && matches!(side, "E" | "P" | "L" | "I") {
            return (base, Some(side));
        }
    }
    match trimmed.rsplit_once(' ') {
        Some((base, side))
            if !base.trim_end().is_empty()
                && ((side.len() == 1 && side.as_bytes()[0].is_ascii_uppercase())
                    || matches!(side, "E1" | "E2" | "P1" | "P2")) =>
        {
            (base.trim_end(), Some(side))
        }
        _ => (trimmed, None),
    }
}

fn split_number(name: &str) -> Option<(&str, &str)> {
    let trimmed = name.trim_end();
    let (base, number) = trimmed.rsplit_once(' ')?;
    if number.is_empty() || !number.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let base = base.trim_end();
    if base.is_empty() {
        return None;
    }
    Some((base, number))
}

pub fn meters_between_coords(lon_a: f64, lat_a: f64, lon_b: f64, lat_b: f64) -> f64 {
    ((lon_a - lon_b) * lat_b.to_radians().cos()).hypot(lat_a - lat_b) * METERS_PER_DEGREE
}

fn meters_between(a: &Stop, b: &Stop) -> f64 {
    meters_between_coords(a.lon, a.lat, b.lon, b.lat)
}

fn zigzag_i64(value: i64) -> u64 {
    ((value << 1) ^ (value >> 63)) as u64
}

fn write_varint(out: &mut Vec<u8>, mut value: u64) {
    while value >= 0x80 {
        out.push((value as u8 & 0x7f) | 0x80);
        value >>= 7;
    }
    out.push(value as u8);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_varint(bytes: &[u8], offset: &mut usize) -> u64 {
        let mut result = 0u64;
        let mut shift = 0;
        loop {
            let b = bytes[*offset];
            *offset += 1;
            result |= ((b & 0x7f) as u64) << shift;
            if b & 0x80 == 0 {
                return result;
            }
            shift += 7;
        }
    }

    fn unzigzag(value: u64) -> i32 {
        let v = value as u32;
        ((v >> 1) as i32) ^ -((v & 1) as i32)
    }

    #[test]
    fn delta_bytes_round_trips_coordinates() {
        let shape = Shape {
            coordinates: vec![
                [24.941234, 60.171234],
                [24.941500, 60.171100],
                [24.940900, 60.170500],
            ],
            distances: vec![0.0, 20.0, 95.0],
        };
        let encoded = shape.delta_bytes();
        assert!(encoded.len() < 4 + shape.coordinates.len() * 12);
        let mut offset = 0;
        let count = read_varint(&encoded, &mut offset) as usize;
        assert_eq!(count, 3);
        let mut lon = 0i32;
        let mut lat = 0i32;
        for expected in &shape.coordinates {
            lon += unzigzag(read_varint(&encoded, &mut offset));
            lat += unzigzag(read_varint(&encoded, &mut offset));
            assert!((lon as f64 / 1e6 - expected[0]).abs() < 1e-6);
            assert!((lat as f64 / 1e6 - expected[1]).abs() < 1e-6);
        }
        assert_eq!(offset, encoded.len());
    }

    #[test]
    fn splits_explicit_sides_and_parens() {
        assert_eq!(split_side("Kaartintie E"), ("Kaartintie", Some("E")));
        assert_eq!(split_side("Ainola L"), ("Ainola", Some("L")));
        assert_eq!(split_side("Ainola I"), ("Ainola", Some("I")));
        assert_eq!(split_side("Hakametsä B"), ("Hakametsä", Some("B")));
        assert_eq!(split_side("Sorin aukio G"), ("Sorin aukio", Some("G")));
        assert_eq!(split_side("Keskustori K"), ("Keskustori", Some("K")));
        assert_eq!(
            split_side("Kaakkurin ramppi P2"),
            ("Kaakkurin ramppi", Some("P2"))
        );
        assert_eq!(split_side("Muurahaistie ( L)"), ("Muurahaistie", Some("L")));
        assert_eq!(
            split_side("Mullinkoskentie (Hevoshaka) ( P)"),
            ("Mullinkoskentie (Hevoshaka)", Some("P"))
        );
        assert_eq!(
            split_side("Turun satama (Viking)"),
            ("Turun satama (Viking)", None)
        );
        assert_eq!(split_side("Kaakkurin th"), ("Kaakkurin th", None));
    }

    #[test]
    fn splits_trailing_numbers() {
        assert_eq!(split_number("Tervala 1"), Some(("Tervala", "1")));
        assert_eq!(
            split_number("Leppävaaran asema, lait. 42"),
            Some(("Leppävaaran asema, lait.", "42"))
        );
        assert_eq!(split_number("Kemintie 2423"), Some(("Kemintie", "2423")));
        assert_eq!(split_number("Kaartintie"), None);
        assert_eq!(split_number("Kaartintie 2A"), None);
    }
}
