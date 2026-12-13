use std::collections::{HashMap, HashSet};
use std::f64::consts::PI;

use crate::gtfs::{Place, Stop};
use crate::prepared::Prepared;

pub const STOP_ZOOM: u8 = 13;
pub const DOT_ZOOMS: [u8; 2] = [12, 13];
const TILE_PIXELS: f64 = 512.0;
const DOT_CELL_PIXELS: f64 = 10.0;

#[derive(Default)]
pub struct Tiles {
    pub stops: HashMap<(u32, u32), Prepared>,
    pub dots: HashMap<(u8, u32, u32), Prepared>,
}

#[derive(serde::Serialize)]
struct StopTile<'a> {
    stops: Vec<&'a Stop>,
    places: Vec<&'a Place>,
}

const MAX_MERCATOR_LAT: f64 = 85.05112878;

pub fn world_of(lon: f64, lat: f64) -> (f64, f64) {
    let lon = if lon.is_finite() {
        lon.clamp(-180.0, 180.0)
    } else {
        0.0
    };
    let lat = if lat.is_finite() {
        lat.clamp(-MAX_MERCATOR_LAT, MAX_MERCATOR_LAT)
    } else {
        0.0
    };
    let latitude = lat.to_radians();
    (
        ((lon + 180.0) / 360.0).clamp(0.0, 1.0),
        ((1.0 - (latitude.tan() + 1.0 / latitude.cos()).ln() / PI) / 2.0).clamp(0.0, 1.0),
    )
}

pub fn tile_of(zoom: u8, lon: f64, lat: f64) -> (u32, u32) {
    let (x, y) = world_of(lon, lat);
    let max_coord = (1u32 << zoom) - 1;
    let scale = (1u32 << zoom) as f64;
    (
        ((x * scale).floor() as u32).min(max_coord),
        ((y * scale).floor() as u32).min(max_coord),
    )
}

pub fn build(stops_slice: &[Stop], has_departures: &[bool], places: &[Place]) -> Tiles {
    let places_by_id: HashMap<&str, &Place> = places
        .iter()
        .map(|place| (place.id.as_str(), place))
        .collect();
    let mut stop_tiles: HashMap<(u32, u32), StopTile> = HashMap::new();
    for (index, stop) in stops_slice.iter().enumerate() {
        if !has_departures.get(index).copied().unwrap_or(true) {
            continue;
        }
        let tile = stop_tiles
            .entry(tile_of(STOP_ZOOM, stop.lon, stop.lat))
            .or_insert_with(|| StopTile {
                stops: Vec::new(),
                places: Vec::new(),
            });
        tile.stops.push(stop);
        if let Some(&place) = places_by_id.get(stop.place.as_str())
            && !tile.places.iter().any(|added| added.id == place.id)
        {
            tile.places.push(place);
        }
    }
    let stops: HashMap<(u32, u32), Prepared> = stop_tiles
        .into_iter()
        .map(|(coord, tile)| (coord, Prepared::new(&tile)))
        .collect();

    let mut dots: HashMap<(u8, u32, u32), Prepared> = HashMap::new();
    for zoom in DOT_ZOOMS {
        let cells_per_world = TILE_PIXELS * 2f64.powi(zoom as i32) / DOT_CELL_PIXELS;
        let mut taken = HashSet::new();
        let mut dot_tiles: HashMap<(u32, u32), Vec<u8>> = HashMap::new();
        for (index, stop) in stops_slice.iter().enumerate() {
            if !has_departures.get(index).copied().unwrap_or(true) {
                continue;
            }
            let (x, y) = world_of(stop.lon, stop.lat);
            let cell = (
                (x * cells_per_world).floor() as u64,
                (y * cells_per_world).floor() as u64,
            );
            if !taken.insert(cell) {
                continue;
            }
            let bytes = dot_tiles
                .entry(tile_of(zoom, stop.lon, stop.lat))
                .or_default();
            bytes.extend((stop.lon as f32).to_le_bytes());
            bytes.extend((stop.lat as f32).to_le_bytes());
        }
        for ((x, y), bytes) in dot_tiles {
            dots.insert((zoom, x, y), Prepared::binary(bytes));
        }
    }
    Tiles { stops, dots }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tile_of_clamps_extreme_and_non_finite_coords() {
        let max_z13 = (1u32 << 13) - 1;
        for (lon, lat) in [
            (f64::NAN, f64::NAN),
            (f64::INFINITY, f64::NEG_INFINITY),
            (180.0, 90.0),
            (-180.0, -90.0),
            (1000.0, -1000.0),
        ] {
            let (x, y) = tile_of(13, lon, lat);
            assert!(x <= max_z13, "x={x} exceeded {max_z13}");
            assert!(y <= max_z13, "y={y} exceeded {max_z13}");
        }
    }
}
