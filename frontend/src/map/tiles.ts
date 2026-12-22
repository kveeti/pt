import { METERS_PER_DEGREE } from "./protocol.ts"

export const REGIONAL_OVERVIEW_ZOOM = 8
export const WIDE_OVERVIEW_ZOOM = 6
export const WIDE_WILDCARD = "6/*"
export const MAX_WANTED_TILES = 128
export const MAX_WANTED_OVERVIEW = 128
const WIDE_WILDCARD_THRESHOLD = 64

export interface TileRange {
  zoom: number
  minX: number
  maxX: number
  minY: number
  maxY: number
  keys: Array<string>
}

export const emptyTileRange = (): TileRange => ({ zoom: -1, minX: 0, maxX: -1, minY: 0, maxY: -1, keys: [] })

export const metersBetween = (lonA: number, latA: number, lonB: number, latB: number) => {
  const cos = Math.cos(((latA + latB) * 0.5) * Math.PI / 180)
  return Math.hypot((lonA - lonB) * cos, latA - latB) * METERS_PER_DEGREE
}

export const tileBoundsFeature = (key: string, kind: "detail" | "regional" | "wide") => {
  if (key === WIDE_WILDCARD) return null
  const [zoomText, xText, yText] = key.split("/")
  const scale = 2 ** Number(zoomText)
  const x = Number(xText)
  const y = Number(yText)
  const west = x / scale * 360 - 180
  const east = (x + 1) / scale * 360 - 180
  const north = Math.atan(Math.sinh(Math.PI * (1 - 2 * y / scale))) * 180 / Math.PI
  const south = Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + 1) / scale))) * 180 / Math.PI
  return {
    type: "Feature" as const,
    geometry: {
      type: "LineString" as const,
      coordinates: [[west, north], [east, north], [east, south], [west, south], [west, north]]
    },
    properties: { kind }
  }
}

export const updateTileRange = (
  range: TileRange,
  west: number,
  south: number,
  east: number,
  north: number,
  zoom: number,
  margin: number
): boolean => {
  const scale = 2 ** zoom
  const northLat = Math.max(-85.0511, Math.min(85.0511, north)) * Math.PI / 180
  const southLat = Math.max(-85.0511, Math.min(85.0511, south)) * Math.PI / 180
  const northY = Math.floor((1 - Math.log(Math.tan(northLat) + 1 / Math.cos(northLat)) / Math.PI) / 2 * scale)
  const southY = Math.floor((1 - Math.log(Math.tan(southLat) + 1 / Math.cos(southLat)) / Math.PI) / 2 * scale)
  const minX = Math.max(0, Math.min(scale - 1, Math.floor((west + 180) / 360 * scale) - margin))
  const maxX = Math.max(0, Math.min(scale - 1, Math.floor((east + 180) / 360 * scale) + margin))
  const minY = Math.max(0, Math.min(scale - 1, northY - margin))
  const maxY = Math.max(0, Math.min(scale - 1, southY + margin))
  if (zoom === range.zoom && minX === range.minX && maxX === range.maxX && minY === range.minY && maxY === range.maxY) {
    return false
  }
  const keys: Array<string> = []
  for (let x = minX; x <= maxX; x++) {
    for (let y = minY; y <= maxY; y++) {
      keys.push(`${zoom}/${x}/${y}`)
    }
  }
  range.zoom = zoom
  range.minX = minX
  range.maxX = maxX
  range.minY = minY
  range.maxY = maxY
  range.keys = keys
  return true
}

export const tileKeys = (west: number, south: number, east: number, north: number, zoom: number, margin: number) => {
  const range = emptyTileRange()
  updateTileRange(range, west, south, east, north, zoom, margin)
  return range.keys
}

export const regionalOverviewTiles = (west: number, south: number, east: number, north: number, radiusMeters: number) => {
  const scale = 2 ** REGIONAL_OVERVIEW_ZOOM
  const clamp = (value: number) => Math.max(0, Math.min(scale - 1, value))
  const tileX = (lon: number) => Math.floor((lon + 180) / 360 * scale)
  const tileY = (lat: number) => {
    const clampedLat = Math.max(-85.0511, Math.min(85.0511, lat))
    const radians = clampedLat * Math.PI / 180
    return Math.floor((1 - Math.log(Math.tan(radians) + 1 / Math.cos(radians)) / Math.PI) / 2 * scale)
  }
  const tileLat = (y: number) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / scale))) * 180 / Math.PI
  const centerLat = (south + north) / 2
  const cosLat = Math.max(0.1, Math.cos(centerLat * Math.PI / 180))
  const latPad = radiusMeters / METERS_PER_DEGREE
  const lonPad = radiusMeters / (METERS_PER_DEGREE * cosLat)
  const minX = clamp(tileX(west - lonPad))
  const maxX = clamp(tileX(east + lonPad))
  const minY = clamp(tileY(north + latPad))
  const maxY = clamp(tileY(south - latPad))
  const keys: Array<string> = []
  for (let x = minX; x <= maxX; x++) {
    const tileWest = x / scale * 360 - 180
    const tileEast = (x + 1) / scale * 360 - 180
    const tileCenterLon = (tileWest + tileEast) / 2
    for (let y = minY; y <= maxY; y++) {
      const tileNorth = tileLat(y)
      const tileSouth = tileLat(y + 1)
      const isOverlapping = tileWest <= east && tileEast >= west && tileSouth <= north && tileNorth >= south
      if (!isOverlapping) {
        const tileCenterLat = (tileNorth + tileSouth) / 2
        const dLon = Math.max(0, west - tileCenterLon, tileCenterLon - east)
        const dLat = Math.max(0, south - tileCenterLat, tileCenterLat - north)
        const distance = Math.hypot(dLon * cosLat, dLat) * METERS_PER_DEGREE
        if (distance > radiusMeters) continue
      }
      keys.push(`${REGIONAL_OVERVIEW_ZOOM}/${x}/${y}`)
    }
  }
  return keys
}

export interface WantedTilesOptions {
  readonly detailTileZoom: number
  readonly detailMinZoom: number
  readonly detailMinPadMeters: number
  readonly offscreenMargin: number
  readonly regionalMinZoom: number
  readonly regionalMaxZoom: number
  readonly regionalRadiusMeters: number
  readonly regionalMidRadiusMeters: number
}

export interface WantedTileSelection {
  readonly tiles: Array<string>
  readonly overview: Array<string>
  readonly overviewTier: "regional" | "wide"
}

export const selectWantedTiles = (
  west: number,
  south: number,
  east: number,
  north: number,
  zoom: number,
  options: WantedTilesOptions
): WantedTileSelection => {
  const cosLat = Math.max(0.1, Math.cos((south + north) / 2 * Math.PI / 180))
  const detailPadLon = Math.max(
    (east - west) * options.offscreenMargin,
    options.detailMinPadMeters / (METERS_PER_DEGREE * cosLat)
  )
  const detailPadLat = Math.max(
    (north - south) * options.offscreenMargin,
    options.detailMinPadMeters / METERS_PER_DEGREE
  )

  let tiles: Array<string> = []
  if (zoom >= options.detailMinZoom) {
    const padded = tileKeys(
      west - detailPadLon,
      south - detailPadLat,
      east + detailPadLon,
      north + detailPadLat,
      options.detailTileZoom,
      0
    )
    if (padded.length <= MAX_WANTED_TILES) {
      tiles = padded
    } else {
      const unpadded = tileKeys(west, south, east, north, options.detailTileZoom, 0)
      if (unpadded.length <= MAX_WANTED_TILES) {
        tiles = unpadded
      }
    }
  }

  const wideTiles = (): Array<string> => {
    const wide = tileKeys(west, south, east, north, WIDE_OVERVIEW_ZOOM, 0)
    return wide.length > WIDE_WILDCARD_THRESHOLD ? [WIDE_WILDCARD] : wide
  }

  if (zoom >= options.regionalMaxZoom && tiles.length > 0) {
    return { tiles, overview: [], overviewTier: "regional" }
  }
  if (zoom >= options.regionalMinZoom) {
    const radius = zoom >= 10 ? options.regionalMidRadiusMeters : options.regionalRadiusMeters
    const regional = regionalOverviewTiles(west, south, east, north, radius)
    if (regional.length <= MAX_WANTED_OVERVIEW) {
      return { tiles, overview: regional, overviewTier: "regional" }
    }
    const tightRegional = tileKeys(west, south, east, north, REGIONAL_OVERVIEW_ZOOM, 0)
    if (tightRegional.length <= MAX_WANTED_OVERVIEW) {
      return { tiles, overview: tightRegional, overviewTier: "regional" }
    }
    return { tiles, overview: wideTiles(), overviewTier: "wide" }
  }
  return { tiles, overview: wideTiles(), overviewTier: "wide" }
}
