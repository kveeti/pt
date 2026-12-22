use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use crate::tiles::{self, Tiles};
use crate::timetable::{LoadContext, Mode, Timetable};

const METERS_PER_DEGREE: f64 = 111_320.0;
const MAX_OFFSET_METERS: f64 = 40.0;
const TRAIN_MAX_OFFSET_METERS: f64 = 120.0;
const METRO_MAX_OFFSET_METERS: f64 = 60.0;
const STICKY_METERS: f64 = 20.0;
const JUMP_COST: f64 = 0.1;
const WINDOW_BEHIND_METERS: f64 = 200.0;
const WINDOW_AHEAD_METERS: f64 = 2000.0;
const PLACE_RADIUS_METERS: f64 = 150.0;
const MAX_GTFS_ENTRY_BYTES: u64 = 1024 * 1024 * 1024;
pub const DIGITRANSIT_DATA_URL: &str = "https://api.digitransit.fi/routing-data/";
pub const BYTE_ORDER_MARK: &[u8] = b"\xef\xbb\xbf";

static NEXT_NETWORK_GENERATION: AtomicU64 = AtomicU64::new(1);

pub struct LimitedReader<R> {
    inner: R,
    remaining: u64,
}

impl<R: Read> Read for LimitedReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let cap = (buf.len() as u64).min(self.remaining.saturating_add(1)) as usize;
        let read = self.inner.read(&mut buf[..cap])?;
        if (read as u64) > self.remaining {
            return Err(std::io::Error::other(format!(
                "GTFS entry exceeds {MAX_GTFS_ENTRY_BYTES} byte limit"
            )));
        }
        self.remaining -= read as u64;
        Ok(read)
    }
}

pub fn read_csv<R: Read>(reader: R) -> csv::Reader<LimitedReader<R>> {
    csv::ReaderBuilder::new()
        .trim(csv::Trim::All)
        .from_reader(LimitedReader {
            inner: reader,
            remaining: MAX_GTFS_ENTRY_BYTES,
        })
}

fn file_modified_unix(path: &str) -> Option<i64> {
    let modified = std::fs::metadata(path).ok()?.modified().ok()?;
    let secs = modified.duration_since(std::time::UNIX_EPOCH).ok()?.as_secs();
    i64::try_from(secs).ok()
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

pub const SOURCES: [Source; 25] = [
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
        gtfs_url: "https://data.foli.fi/gtfs/gtfs.zip",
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
    Source {
        id: "rauma",
        gtfs_url: "https://api.digitransit.fi/routing-data/v3/finland/Rauma-gtfs.zip",
        is_without_trains: false,
    },
    Source {
        id: "varely",
        gtfs_url: "https://api.digitransit.fi/routing-data/v3/finland/VARELY-gtfs.zip",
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
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub is_detached: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub heading: Option<u16>,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    expand_zoom: Option<f32>,
    #[serde(skip_serializing_if = "Mode::is_bus")]
    mode: Mode,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    modes: Vec<Mode>,
}

#[derive(Clone)]
pub struct Located {
    pub shape: String,
    pub distance: f64,
}

#[derive(Default)]
pub struct Network {
    pub generation: u64,
    pub timetable: Timetable,
    pub tiles: Tiles,
    pub city_bounds: HashMap<String, [f64; 4]>,
    pub delta_shapes: HashMap<String, Vec<u8>>,
    pub fresh_until: i64,
    pub digitransit_received_at: Option<i64>,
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

    fn point_at(&self, distance: f64) -> Option<[f64; 2]> {
        if self.coordinates.is_empty() {
            return None;
        }
        if distance <= 0.0 || self.coordinates.len() == 1 {
            return Some(self.coordinates[0]);
        }
        let last = self.coordinates.len() - 1;
        if distance >= self.distances[last] {
            return Some(self.coordinates[last]);
        }
        let idx = self
            .distances
            .partition_point(|&d| d < distance)
            .saturating_sub(1)
            .min(last - 1);
        let d0 = self.distances[idx];
        let d1 = self.distances[idx + 1];
        let t = if d1 > d0 {
            ((distance - d0) / (d1 - d0)).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let a = self.coordinates[idx];
        let b = self.coordinates[idx + 1];
        Some([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t])
    }

    pub fn heading_at(&self, distance: f64) -> Option<f64> {
        let total = *self.distances.last()?;
        let ahead = (distance + 25.0).min(total);
        let start = if ahead - distance < 5.0 {
            (ahead - 25.0).max(0.0)
        } else {
            distance
        };
        if ahead - start < 5.0 {
            return None;
        }
        let p0 = self.point_at(start)?;
        let p1 = self.point_at(ahead)?;
        let cos = p0[1].to_radians().cos();
        let dx = (p1[0] - p0[0]) * cos * METERS_PER_DEGREE;
        let dy = (p1[1] - p0[1]) * METERS_PER_DEGREE;
        if dx * dx + dy * dy < 1.0 {
            return None;
        }
        Some(dx.atan2(dy))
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
        let mut network = Network {
            generation: NEXT_NETWORK_GENERATION.fetch_add(1, Ordering::Relaxed),
            ..Network::default()
        };
        let mut ctx = LoadContext::default();
        for source in &SOURCES {
            if !Path::new(&source.gtfs_path()).exists() {
                tracing::warn!(source = source.id, "no timetable");
                continue;
            }
            let started_at = Instant::now();
            let stops_before = network.timetable.stops.len();
            let shapes_before = network.shapes.len();
            match network.load(source, today, &mut ctx) {
                Ok(()) => {
                    if source.gtfs_url.starts_with(DIGITRANSIT_DATA_URL)
                        && let Some(mtime) = file_modified_unix(&source.gtfs_path())
                    {
                        network.digitransit_received_at = Some(
                            network
                                .digitransit_received_at
                                .map_or(mtime, |prev| prev.max(mtime)),
                        );
                    }
                    tracing::info!(
                        source = source.id,
                        stops = network.timetable.stops.len() - stops_before,
                        shapes = network.shapes.len() - shapes_before,
                        elapsed_s = started_at.elapsed().as_secs_f64(),
                        "loaded source"
                    );
                }
                Err(error) => tracing::error!(
                    source = source.id,
                    error = format!("{error:#}"),
                    "loading failed"
                ),
            }
        }
        tracing::info!("building stop tiles and shapes");
        network.timetable.finalize_departures();
        for (i, &(sin_sum, cos_sum, count)) in ctx.heading_sums.iter().enumerate() {
            if count > 0 && network.timetable.stops[i].mode != Mode::Train {
                let resultant = sin_sum.hypot(cos_sum) / count as f64;
                if resultant >= 0.7 {
                    let deg = sin_sum.atan2(cos_sum).to_degrees().rem_euclid(360.0).round() as u16;
                    network.timetable.stops[i].heading = Some(deg % 360);
                }
            }
        }
        let places = network.group_places();
        let mut places_with_numbered_track: std::collections::HashSet<&str> =
            std::collections::HashSet::new();
        for (i, stop) in network.timetable.stops.iter().enumerate() {
            if network.timetable.stop_has_departures(i)
                && stop.mode == Mode::Train
                && stop.platform.is_some()
            {
                places_with_numbered_track.insert(stop.place.as_str());
            }
        }
        let visible_on_map: Vec<bool> = network
            .timetable
            .stops
            .iter()
            .enumerate()
            .map(|(i, stop)| {
                if !network.timetable.stop_has_departures(i) {
                    return false;
                }
                let is_unassigned_train_track = is_unassigned_digitraffic_track(stop)
                    && places_with_numbered_track.contains(stop.place.as_str());
                !is_unassigned_train_track
            })
            .collect();
        network.tiles = tiles::build(&network.timetable.stops, &visible_on_map, &places);
        for (i, stop) in network.timetable.stops.iter().enumerate() {
            if !network.timetable.stop_has_departures(i)
                || !stop.lon.is_finite()
                || !stop.lat.is_finite()
            {
                continue;
            }
            let Some((city, _)) = stop.id.split_once(':') else {
                continue;
            };
            network
                .city_bounds
                .entry(city.to_string())
                .and_modify(|bounds| {
                    bounds[0] = bounds[0].min(stop.lon);
                    bounds[1] = bounds[1].min(stop.lat);
                    bounds[2] = bounds[2].max(stop.lon);
                    bounds[3] = bounds[3].max(stop.lat);
                })
                .or_insert([stop.lon, stop.lat, stop.lon, stop.lat]);
        }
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
        ctx: &mut LoadContext,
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
        self.timetable.load(
            source,
            &mut archive,
            today,
            &self.shapes,
            ctx,
            |trip| {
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
            },
        )
    }

    fn group_places(&mut self) -> Vec<Place> {
        let consecutive = self.timetable.consecutive_stop_pairs();
        let has_departures: Vec<bool> = (0..self.timetable.stops.len())
            .map(|i| self.timetable.stop_has_departures(i))
            .collect();
        let stops = &mut self.timetable.stops;
        let mut hubs: HashMap<String, Vec<usize>> = HashMap::new();
        let mut clusters: HashMap<String, Vec<Vec<usize>>> = HashMap::new();
        let mut is_numbered = vec![false; stops.len()];

        for (index, stop) in stops.iter().enumerate() {
            if !has_departures[index] {
                continue;
            }
            if let Some(parent) = &stop.parent {
                hubs.entry(parent.clone()).or_default().push(index);
                continue;
            }
            let city = stop.id.split(':').next().unwrap_or_default();
            let (side_base, side) = split_side(city, &stop.name);
            let side_base = strip_place_suffix(city, side_base);
            let base = if side.is_some() {
                side_base
            } else if let Some((num_base, _)) = split_number(side_base) {
                is_numbered[index] = true;
                num_base
            } else {
                side_base
            };
            let key = place_cluster_key(city, base);
            let name_clusters = clusters.entry(key.to_string()).or_default();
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

        let mut groups: Vec<(Option<String>, String, Vec<usize>)> = Vec::new();
        for (parent, members) in hubs {
            let city = stops[members[0]]
                .id
                .split(':')
                .next()
                .unwrap_or_default();
            let base = place_cluster_key(city, place_base_name(city, &stops[members[0]].name))
                .to_string();
            groups.push((Some(parent), base, members));
        }
        for (base, name_clusters) in clusters {
            for members in name_clusters {
                groups.push((None, base.clone(), members));
            }
        }
        groups.sort_by(|a, b| {
            a.1.cmp(&b.1)
                .then_with(|| a.0.is_none().cmp(&b.0.is_none()))
                .then_with(|| a.0.cmp(&b.0))
                .then_with(|| stops[a.2[0]].id.cmp(&stops[b.2[0]].id))
        });

        // Merge nearby groups with the same normalized name (within and across feeds,
        // e.g. Kamppi metro + bus + street stops, or HSL + Korsisaari stops at Ooppera).
        // `groups` is sorted by `base`, so only entries in the current `base` slice can match.
        let mut merged_groups: Vec<(Option<String>, String, Vec<usize>)> = Vec::new();
        let mut base_start = 0usize;
        for (parent, base, members) in groups {
            if merged_groups
                .get(base_start)
                .is_some_and(|(_, existing_base, _)| *existing_base != base)
            {
                base_start = merged_groups.len();
            }
            let target = merged_groups[base_start..]
                .iter_mut()
                .find(|(_, _, existing_members)| {
                    members.iter().any(|&a| {
                        existing_members
                            .iter()
                            .any(|&b| meters_between(&stops[a], &stops[b]) < PLACE_RADIUS_METERS)
                    })
                });
            match target {
                Some((existing_parent, _, existing_members)) => {
                    if existing_parent.is_none() {
                        *existing_parent = parent;
                    }
                    existing_members.extend(members);
                }
                None => merged_groups.push((parent, base, members)),
            }
        }

        let mut places = Vec::new();
        let mut registered_places: Vec<(String, String, f64, f64, Vec<usize>)> = Vec::new();
        for (parent, _, members) in merged_groups {
            let strip_numbers = parent.is_none()
                && members.len() > 1
                && members.iter().any(|&member| is_numbered[member])
                && members
                    .iter()
                    .any(|&member| stops[member].name != stops[members[0]].name);

            let mut name_counts: Vec<(&str, usize)> = Vec::new();
            for &member in &members {
                let member_city = stops[member].id.split(':').next().unwrap_or_default();
                let side_base =
                    strip_place_suffix(member_city, split_side(member_city, &stops[member].name).0);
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
            let mut nn_distances: Vec<f64> = Vec::with_capacity(members.len());
            for (i, &a) in members.iter().enumerate() {
                let mut best = f64::INFINITY;
                for (j, &b) in members.iter().enumerate() {
                    if i == j {
                        continue;
                    }
                    let d = meters_between(&stops[a], &stops[b]);
                    if d < best {
                        best = d;
                    }
                }
                nn_distances.push(best);
            }
            let raw_mode = members
                .iter()
                .map(|&member| stops[member].mode)
                .max_by_key(|mode| mode.priority())
                .unwrap_or(Mode::Bus);
            let hub_threshold = if parent.is_some() { 6 } else { 8 };
            let is_hub_candidate = members.len() >= hub_threshold || raw_mode == Mode::Train;
            let core_members: Vec<usize> = if is_hub_candidate {
                let has_real_track = members
                    .iter()
                    .any(|&m| stops[m].mode == Mode::Train && stops[m].platform.is_some());
                let core: Vec<usize> = members
                    .iter()
                    .enumerate()
                    .filter(|&(i, &m)| {
                        nn_distances[i] <= 50.0
                            && !(has_real_track && is_unassigned_digitraffic_track(&stops[m]))
                    })
                    .map(|(_, &m)| m)
                    .collect();
                if core.is_empty() {
                    members.clone()
                } else {
                    core
                }
            } else {
                members.clone()
            };
            let core_mode = core_members
                .iter()
                .map(|&member| stops[member].mode)
                .max_by_key(|mode| mode.priority())
                .unwrap_or(Mode::Bus);
            let is_hub = core_members.len() >= hub_threshold || core_mode == Mode::Train;
            let count = core_members.len() as f64;
            let lon = core_members.iter().map(|&member| stops[member].lon).sum::<f64>() / count;
            let lat = core_members.iter().map(|&member| stops[member].lat).sum::<f64>() / count;
            let mut hub_modes: Vec<Mode> = Vec::new();
            if is_hub {
                for &member in &core_members {
                    let m = stops[member].mode;
                    if !hub_modes.contains(&m) {
                        hub_modes.push(m);
                    }
                }
                hub_modes.sort_by_key(|m| std::cmp::Reverse(m.priority()));
                if hub_modes.len() <= 1 {
                    hub_modes.clear();
                }
            }
            let is_place = parent.is_some() || members.len() > 1 || is_hub;
            let place_id = match &parent {
                Some(parent) => format!("place:{parent}"),
                None if is_place => format!("place:{}", stops[members[0]].id),
                None => stops[members[0]].id.clone(),
            };
            let expand_zoom = is_hub.then(|| {
                let mut nearest: Vec<f64> = Vec::with_capacity(core_members.len());
                for (i, &a) in core_members.iter().enumerate() {
                    let mut best = f64::INFINITY;
                    for (j, &b) in core_members.iter().enumerate() {
                        if i == j {
                            continue;
                        }
                        let d = meters_between(&stops[a], &stops[b]);
                        if d >= 2.0 && d < best {
                            best = d;
                        }
                    }
                    if best.is_finite() {
                        nearest.push(best);
                    }
                }
                if nearest.is_empty() {
                    return 18.0;
                }
                nearest.sort_by(|a, b| a.total_cmp(b));
                let spacing = nearest[nearest.len() / 4];
                let mpp_z0 = 40_075_016.686 * lat.to_radians().cos().max(0.1) / 512.0;
                let zoom = (36.0 * mpp_z0 / spacing).log2().clamp(15.5, 18.0);
                (zoom * 10.0).round() as f32 / 10.0
            });
            let name = most_common.0.to_string();
            places.push(Place {
                id: place_id.clone(),
                name: name.clone(),
                lon,
                lat,
                is_hub,
                expand_zoom,
                mode: core_mode,
                modes: hub_modes,
            });
            for (i, &member) in members.iter().enumerate() {
                stops[member].place = place_id.clone();
                if is_hub
                    && nn_distances[i] > 50.0
                    && !(stops[member].mode == Mode::Train && stops[member].platform.is_none())
                {
                    stops[member].is_detached = true;
                }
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
            if is_place {
                registered_places.push((place_id, name, lon, lat, members));
            }
        }
        for (place_id, name, lon, lat, members) in registered_places {
            self.timetable
                .register_place(place_id, name, lon, lat, members);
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
        mode: &str,
    ) -> (Option<Located>, Option<f64>) {
        let max_offset = match mode {
            "train" => TRAIN_MAX_OFFSET_METERS,
            "metro" => METRO_MAX_OFFSET_METERS,
            _ => MAX_OFFSET_METERS,
        };
        let candidates = match trip_shape {
            Some(shape) => std::slice::from_ref(shape),
            None => match route_key.and_then(|key| self.candidates.get(key)) {
                Some(list) => list.as_slice(),
                None => return (None, None),
            },
        };
        let mut best: Option<(f64, Located)> = None;
        let mut trip_offset: Option<f64> = None;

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
                    .or_else(|| shape.project(lon, lat, None, None)),
                None => shape.project(lon, lat, None, None),
            }) else {
                continue;
            };
            if trip_shape == Some(shape_key) {
                trip_offset = Some(offset);
            }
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

        (best.map(|(_, located)| located), trip_offset)
    }

    pub fn heading_at(&self, located: &Located) -> Option<f64> {
        self.shapes
            .get(&located.shape)?
            .heading_at(located.distance)
            .map(|rad| rad.to_degrees().rem_euclid(360.0))
    }
}

fn is_unassigned_digitraffic_track(stop: &Stop) -> bool {
    stop.id.starts_with("digitraffic:")
        && stop.mode == Mode::Train
        && stop.platform.is_none()
        && stop.id.ends_with("_0")
}

pub fn split_side<'a>(city: &str, name: &'a str) -> (&'a str, Option<&'a str>) {
    let trimmed = name.trim();
    match city {
        "harma" => {
            if let Some(parsed) = split_leading_lahtoalue(trimmed) {
                return parsed;
            }
            if let Some(parsed) = split_trailing_laituri(trimmed) {
                return parsed;
            }
        }
        "foli" | "hameenlinna" | "korsisaari" | "mikkeli" | "pori" | "varely" => {
            if let Some(parsed) = split_trailing_laituri(trimmed) {
                return parsed;
            }
        }
        "tampere" => {
            if let Some(parsed) = split_ordinal_laituri(trimmed) {
                return parsed;
            }
        }
        "kotka" => {
            if let Some(parsed) = split_paren_direction(trimmed) {
                return parsed;
            }
        }
        _ => {}
    }
    split_trailing_side(trimmed)
}

fn split_leading_lahtoalue(trimmed: &str) -> Option<(&str, Option<&str>)> {
    // e.g. "Lähtöalue A Koulukatu, Mannerheiminpuisto" -> ("Koulukatu", Some("A"))
    let rest = strip_prefix_case_insensitive(trimmed, "lähtöalue ")?;
    let (area, after) = rest.trim_start().split_once(' ')?;
    if area.is_empty() || area.len() > 2 || !area.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return None;
    }
    let after = after.trim();
    if after.is_empty() {
        return None;
    }
    let base = after
        .split_once(',')
        .map_or(after, |(before, _)| before.trim_end());
    (!base.is_empty()).then_some((base, Some(area)))
}

fn split_trailing_laituri(trimmed: &str) -> Option<(&str, Option<&str>)> {
    // e.g. "Seinäjoen matkakeskus, laituri 1" / "Leppävaaran asema, lait. 42"
    let (before_word, platform) = trimmed.rsplit_once(' ')?;
    if platform.is_empty()
        || platform.len() > 4
        || !platform
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return None;
    }
    let before_word = before_word.trim_end();
    for keyword in ["laituri", "lait."] {
        if let Some(before_kw) = strip_suffix_case_insensitive(before_word, keyword) {
            let base = before_kw.trim_end().trim_end_matches(',').trim_end();
            if !base.is_empty() && (before_kw.is_empty() || before_kw.ends_with([' ', ','])) {
                return Some((base, Some(platform)));
            }
        }
    }
    None
}

fn split_paren_direction(trimmed: &str) -> Option<(&str, Option<&str>)> {
    // e.g. "Muurahaistie ( L)" -> ("Muurahaistie", Some("L"))
    let inside = trimmed.strip_suffix(')')?;
    let (base, paren) = inside.rsplit_once('(')?;
    let side = paren.trim();
    let base = base.trim_end();
    if !base.is_empty() && matches!(side, "E" | "P" | "L" | "I") {
        Some((base, Some(side)))
    } else {
        None
    }
}

fn split_ordinal_laituri(trimmed: &str) -> Option<(&str, Option<&str>)> {
    let before_kw = strip_suffix_case_insensitive(trimmed, "laiturit")
        .or_else(|| strip_suffix_case_insensitive(trimmed, "laituri"))?;
    let before_dot = before_kw.trim_end().strip_suffix('.')?;
    let (base, platform) = before_dot.rsplit_once(' ')?;
    let base = base.trim_end();
    if base.is_empty()
        || platform.is_empty()
        || platform.len() > 6
        || !platform
            .bytes()
            .all(|b| b.is_ascii_digit() || b == b'.' || b == b'-')
        || !platform.bytes().any(|b| b.is_ascii_digit())
    {
        return None;
    }
    Some((base, Some(platform)))
}

fn split_trailing_side(trimmed: &str) -> (&str, Option<&str>) {
    match trimmed.rsplit_once(' ') {
        Some((base, side))
            if !base.trim_end().is_empty()
                && ((side.len() == 1 && side.as_bytes()[0].is_ascii_uppercase())
                    || (side.len() == 2
                        && side.as_bytes()[0].is_ascii_uppercase()
                        && side.as_bytes()[1].is_ascii_digit())) =>
        {
            (base.trim_end(), Some(side))
        }
        _ => (trimmed, None),
    }
}

fn strip_prefix_case_insensitive<'a>(text: &'a str, prefix_lower: &str) -> Option<&'a str> {
    let mut text_chars = text.char_indices();
    for expected in prefix_lower.chars() {
        let (_, ch) = text_chars.next()?;
        let mut lowered = ch.to_lowercase();
        if lowered.next() != Some(expected) || lowered.next().is_some() {
            return None;
        }
    }
    let next_byte = text_chars.next().map_or(text.len(), |(idx, _)| idx);
    Some(&text[next_byte..])
}

fn strip_suffix_case_insensitive<'a>(text: &'a str, suffix_lower: &str) -> Option<&'a str> {
    let mut text_chars = text.char_indices().rev();
    let mut start_byte = text.len();
    for expected in suffix_lower.chars().rev() {
        let (idx, ch) = text_chars.next()?;
        let mut lowered = ch.to_lowercase();
        if lowered.next() != Some(expected) || lowered.next().is_some() {
            return None;
        }
        start_byte = idx;
    }
    Some(&text[..start_byte])
}

fn strip_word_suffix<'a>(trimmed: &'a str, suffixes: &[&str]) -> &'a str {
    for suffix in suffixes {
        if let Some(before) = strip_suffix_case_insensitive(trimmed, suffix)
            && before.ends_with([' ', ','])
        {
            let base = before.trim_end().trim_end_matches(',').trim_end();
            if !base.is_empty() {
                return base;
            }
        }
    }
    trimmed
}

fn strip_place_suffix<'a>(city: &str, name: &'a str) -> &'a str {
    let trimmed = name.trim_end();
    match city {
        "hsl" => {
            let trimmed = strip_word_suffix(trimmed, &["tulo"]);
            if let Some(base) = trimmed
                .strip_suffix("(M)")
                .or_else(|| trimmed.strip_suffix("(m)"))
                .map(str::trim_end)
                .filter(|base| !base.is_empty())
            {
                return base;
            }
            trimmed
        }
        "harma" => strip_word_suffix(trimmed, &["päätepysäkki", "lähtöalueet"]),
        "kotka" | "linkki" => strip_word_suffix(trimmed, &["päätepysäkki"]),
        "tampere" => strip_word_suffix(trimmed, &["saapuvat"]),
        "foli" | "hameenlinna" => strip_word_suffix(trimmed, &["tulolaituri"]),
        _ => trimmed,
    }
}

fn place_cluster_key<'a>(city: &str, base: &'a str) -> &'a str {
    if matches!(city, "foli" | "hameenlinna" | "salo" | "tampere" | "varely")
        && let Some(before) = strip_suffix_case_insensitive(base, "linja-autoasema")
        && (before.is_empty() || before.ends_with([' ', ',']))
    {
        return "Linja-autoasema";
    }
    base
}

fn place_base_name<'a>(city: &str, name: &'a str) -> &'a str {
    let (side_base, side) = split_side(city, name);
    let side_base = strip_place_suffix(city, side_base);
    if side.is_some() {
        side_base
    } else if let Some((num_base, _)) = split_number(side_base) {
        num_base
    } else {
        side_base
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
    fn splits_explicit_sides_and_feed_rules() {
        // Universal trailing side letters
        assert_eq!(split_side("oulu", "Kaartintie E"), ("Kaartintie", Some("E")));
        assert_eq!(split_side("oulu", "Ainola L"), ("Ainola", Some("L")));
        assert_eq!(split_side("oulu", "Ainola I"), ("Ainola", Some("I")));
        assert_eq!(split_side("tampere", "Hakametsä B"), ("Hakametsä", Some("B")));
        assert_eq!(
            split_side("tampere", "Sorin aukio G"),
            ("Sorin aukio", Some("G"))
        );
        assert_eq!(
            split_side("tampere", "Keskustori K"),
            ("Keskustori", Some("K"))
        );
        assert_eq!(
            split_side("oulu", "Kaakkurin ramppi P2"),
            ("Kaakkurin ramppi", Some("P2"))
        );
        assert_eq!(
            split_side("foli", "Turun satama (Viking)"),
            ("Turun satama (Viking)", None)
        );
        assert_eq!(split_side("oulu", "Kaakkurin th"), ("Kaakkurin th", None));

        // Kotka parenthesized directions (scoped to kotka)
        assert_eq!(
            split_side("kotka", "Muurahaistie ( L)"),
            ("Muurahaistie", Some("L"))
        );
        assert_eq!(
            split_side("kotka", "Mullinkoskentie (Hevoshaka) ( P)"),
            ("Mullinkoskentie (Hevoshaka)", Some("P"))
        );
        assert_eq!(
            split_side("hsl", "Muurahaistie ( L)"),
            ("Muurahaistie ( L)", None)
        );

        // Harma Lähtöalue & laituri (scoped per feed)
        assert_eq!(
            split_side("harma", "Seinäjoen matkakeskus, laituri 1"),
            ("Seinäjoen matkakeskus", Some("1"))
        );
        assert_eq!(
            split_side("harma", "Seinäjoen matkakeskus laituri 2"),
            ("Seinäjoen matkakeskus", Some("2"))
        );
        assert_eq!(
            split_side("korsisaari", "Leppävaaran asema, lait. 42"),
            ("Leppävaaran asema", Some("42"))
        );
        assert_eq!(
            split_side("harma", "Lähtöalue A Koulukatu, Mannerheiminpuisto"),
            ("Koulukatu", Some("A"))
        );
        assert_eq!(
            split_side("harma", "Lähtöalue C Koulukatu, Kauppatori"),
            ("Koulukatu", Some("C"))
        );
        assert_eq!(
            split_side("hsl", "Lähtöalue A Koulukatu, Mannerheiminpuisto"),
            ("Lähtöalue A Koulukatu, Mannerheiminpuisto", None)
        );
        assert_eq!(
            split_side("oulu", "Keskusta, laituri 1"),
            ("Keskusta, laituri 1", None)
        );
        assert_eq!(
            split_side("foli", "Kompassisairaala A1"),
            ("Kompassisairaala", Some("A1"))
        );
        assert_eq!(
            split_side("foli", "Kompassisairaala B4"),
            ("Kompassisairaala", Some("B4"))
        );
        assert_eq!(
            split_side("tampere", "Linja-autoasema L2"),
            ("Linja-autoasema", Some("L2"))
        );
        assert_eq!(
            split_side("tampere", "Linja-autoasema 3.laituri"),
            ("Linja-autoasema", Some("3"))
        );
        assert_eq!(
            split_side("tampere", "Linja-autoasema 4.-7.laiturit"),
            ("Linja-autoasema", Some("4.-7"))
        );
        assert_eq!(
            split_side("varely", "Salon linja-autoasema, laituri 3"),
            ("Salon linja-autoasema", Some("3"))
        );
        assert_eq!(
            strip_place_suffix("tampere", "Linja-autoasema saapuvat"),
            "Linja-autoasema"
        );
        assert_eq!(
            strip_place_suffix("foli", "Linja-autoasema, tulolaituri"),
            "Linja-autoasema"
        );
        assert_eq!(
            place_cluster_key("varely", "Tampereen Linja-autoasema"),
            "Linja-autoasema"
        );
        assert_eq!(
            place_cluster_key("foli", "Turun linja-autoasema"),
            "Linja-autoasema"
        );
    }

    #[test]
    fn strips_feed_specific_place_suffixes() {
        assert_eq!(strip_place_suffix("hsl", "Kamppi (M)"), "Kamppi");
        assert_eq!(strip_place_suffix("hsl", "Kamppi, tulo"), "Kamppi");
        assert_eq!(strip_place_suffix("hsl", "Kamppi (M), tulo"), "Kamppi");
        assert_eq!(strip_place_suffix("oulu", "Kamppi (M)"), "Kamppi (M)");
        assert_eq!(
            strip_place_suffix("harma", "Koulukatu, lähtöalueet"),
            "Koulukatu"
        );
        assert_eq!(
            strip_place_suffix("harma", "Seinäjoen matkakeskus, päätepysäkki"),
            "Seinäjoen matkakeskus"
        );
        assert_eq!(
            strip_place_suffix("hsl", "Koulukatu, lähtöalueet"),
            "Koulukatu, lähtöalueet"
        );
        assert_eq!(
            strip_place_suffix("kotka", "Tiutinen päätepysäkki"),
            "Tiutinen"
        );
        assert_eq!(
            strip_place_suffix("linkki", "Haapaniemi päätepysäkki"),
            "Haapaniemi"
        );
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

    #[test]
    fn limited_reader_errors_explicitly_when_exceeded() {
        let mut exact = LimitedReader {
            inner: &b"hello"[..],
            remaining: 5,
        };
        let mut out = String::new();
        exact.read_to_string(&mut out).unwrap();
        assert_eq!(out, "hello");

        let mut over = LimitedReader {
            inner: &b"hello!"[..],
            remaining: 5,
        };
        let mut out = String::new();
        let err = over.read_to_string(&mut out).unwrap_err();
        assert!(err.to_string().contains("exceeds"));
    }
}
