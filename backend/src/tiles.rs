use std::collections::{HashMap, HashSet};
use std::f64::consts::PI;

use crate::gtfs::{Place, Stop};
use crate::prepared::Prepared;

pub const STOP_ZOOM: u8 = 14;
pub const DOT_ZOOMS: [u8; 2] = [12, 13];
const TILE_PIXELS: f64 = 512.0;
const DOT_CELL_PIXELS: f64 = 10.0;

pub type Tiles = HashMap<(u8, u32, u32), Prepared>;

#[derive(serde::Serialize)]
struct StopTile<'a> {
    stops: Vec<&'a Stop>,
    places: Vec<&'a Place>,
}

fn world_of(lon: f64, lat: f64) -> (f64, f64) {
    let latitude = lat.to_radians();
    (
        (lon + 180.0) / 360.0,
        (1.0 - (latitude.tan() + 1.0 / latitude.cos()).ln() / PI) / 2.0,
    )
}

pub fn tile_of(zoom: u8, lon: f64, lat: f64) -> (u32, u32) {
    let (x, y) = world_of(lon, lat);
    let scale = 2f64.powi(zoom as i32);
    ((x * scale).floor() as u32, (y * scale).floor() as u32)
}

pub fn build(stops: &[Stop], places: &[Place]) -> Tiles {
    let places_by_id: HashMap<&str, &Place> = places
        .iter()
        .map(|place| (place.id.as_str(), place))
        .collect();
    let mut stop_tiles: HashMap<(u32, u32), StopTile> = HashMap::new();
    for stop in stops {
        let tile = stop_tiles
            .entry(tile_of(STOP_ZOOM, stop.lon, stop.lat))
            .or_insert_with(|| StopTile {
                stops: Vec::new(),
                places: Vec::new(),
            });
        tile.stops.push(stop);
        let place = places_by_id[stop.place.as_str()];
        if !tile.places.iter().any(|added| added.id == place.id) {
            tile.places.push(place);
        }
    }
    let mut tiles: Tiles = stop_tiles
        .into_iter()
        .map(|((x, y), tile)| ((STOP_ZOOM, x, y), Prepared::new(&tile)))
        .collect();

    for zoom in DOT_ZOOMS {
        let cells_per_world = TILE_PIXELS * 2f64.powi(zoom as i32) / DOT_CELL_PIXELS;
        let mut taken = HashSet::new();
        let mut dot_tiles: HashMap<(u32, u32), Vec<u8>> = HashMap::new();
        for stop in stops {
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
            tiles.insert((zoom, x, y), Prepared::binary(bytes));
        }
    }
    tiles
}
