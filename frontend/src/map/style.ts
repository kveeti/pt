import { Effect } from "effect"
import type maplibregl from "maplibre-gl"
import type { ExpressionSpecification, VectorTileSource } from "maplibre-gl"

export type Color = [number, number, number]
export type StopColors = Record<
  "text" | "outline" | "fill" | "border" | "passed" | "selectedText" | "selectedFill" | "selectedBorder",
  Color
>

const DARK_STOP_MODE_MIX = 0.55

export const LIGHT_STOP_COLORS: StopColors = {
  text: [51, 51, 51],
  outline: [255, 255, 255],
  fill: [255, 255, 255],
  border: [80, 80, 80],
  passed: [170, 170, 170],
  selectedText: [255, 255, 255],
  selectedFill: [34, 34, 34],
  selectedBorder: [255, 255, 255]
}

export const DARK_STOP_COLORS: StopColors = {
  text: [220, 220, 220],
  outline: [24, 24, 26],
  fill: [44, 44, 46],
  border: [150, 150, 150],
  passed: [90, 90, 90],
  selectedText: [24, 24, 26],
  selectedFill: [235, 235, 235],
  selectedBorder: [24, 24, 26]
}

export const MODE_COLORS: Record<string, Color> = {
  bus: [111, 66, 193],
  tram: [201, 42, 106],
  metro: [255, 99, 25],
  train: [22, 155, 77],
  ferry: [0, 139, 148]
}

export const LIGHT_STOP_MODE_COLORS: Record<string, Color> = {
  bus: [138, 99, 210],
  tram: [214, 78, 132],
  metro: [248, 126, 68],
  train: [48, 176, 102],
  ferry: [38, 166, 174]
}

export const OTHER_COLOR: Color = [102, 102, 102]
export const ENDED_COLOR: Color = [170, 170, 170]

const mixColor = (a: Color, b: Color, amount: number): Color => [
  Math.round(a[0] + (b[0] - a[0]) * amount),
  Math.round(a[1] + (b[1] - a[1]) * amount),
  Math.round(a[2] + (b[2] - a[2]) * amount)
]

const LIGHT_PASSED_MIX: Color = [200, 202, 206]
const DARK_PASSED_MIX: Color = [78, 80, 88]

export const mutedRouteColor = (color: Color, isDark: boolean): Color =>
  mixColor(color, isDark ? DARK_PASSED_MIX : LIGHT_PASSED_MIX, isDark ? 0.68 : 0.65)

export const DARK_STOP_MODE_COLORS: Record<string, Color> = Object.fromEntries(
  Object.entries(MODE_COLORS).map(([mode, color]) => [mode, mixColor(DARK_STOP_COLORS.border, color, DARK_STOP_MODE_MIX)])
)

export const TILE_LIST_URL = "https://tiles.openfreemap.org/planet"
const TILE_STOP_KINDS = ["bus_stop", "tram_stop"]
const HIDDEN_STYLE_LAYERS = new Set([
  "water_name_point_label",
  "water_name_line_label",
  "highway-shield-us-interstate",
  "road_shield_us"
])
const PLACE_DISTRICT_CLASSES = ["suburb", "quarter"]
const DARK_ROAD = "rgb(92, 94, 102)"
export const DARK_CASING = "rgb(30, 31, 35)"
const DARK_MOTORWAY = "rgb(156, 126, 70)"
const DARK_LABEL_HALO = "rgba(20, 21, 24, 0.85)"

export const DARK_MAP_COLORS: Record<string, Record<string, string | ExpressionSpecification>> = {
  background: { "background-color": "rgb(40, 41, 45)" },
  park: { "fill-color": "rgb(36, 54, 42)" },
  water: { "fill-color": "rgb(24, 40, 64)" },
  landcover_ice_shelf: { "fill-color": "rgb(62, 64, 70)" },
  landcover_glacier: { "fill-color": "rgb(62, 64, 70)" },
  landuse_residential: { "fill-color": "rgb(44, 45, 50)" },
  landcover_wood: { "fill-color": "rgb(37, 51, 42)" },
  waterway: { "line-color": "rgb(32, 54, 84)" },
  building: { "fill-color": "rgb(54, 55, 61)", "fill-outline-color": "rgb(64, 65, 72)" },
  tunnel_motorway_casing: { "line-color": DARK_CASING },
  tunnel_motorway_inner: { "line-color": "rgb(90, 80, 62)" },
  "aeroway-taxiway": { "line-color": "rgb(66, 67, 74)" },
  "aeroway-runway-casing": { "line-color": "rgb(66, 67, 74)" },
  "aeroway-area": { "fill-color": "rgb(52, 53, 59)" },
  "aeroway-runway": { "line-color": "rgb(78, 79, 86)" },
  road_area_pier: { "fill-color": "rgb(40, 41, 45)" },
  road_pier: { "line-color": "rgb(40, 41, 45)" },
  highway_path: { "line-color": "rgb(66, 68, 74)" },
  highway_minor: { "line-color": "rgb(76, 78, 85)" },
  highway_major_casing: { "line-color": DARK_CASING },
  highway_major_inner: { "line-color": DARK_ROAD },
  highway_major_subtle: { "line-color": "rgba(92, 94, 102, 0.7)" },
  highway_motorway_casing: { "line-color": DARK_CASING },
  highway_motorway_inner: {
    "line-color": ["interpolate", ["linear"], ["zoom"], 5.8, "rgba(156, 126, 70, 0.5)", 6, DARK_MOTORWAY]
  },
  highway_motorway_subtle: { "line-color": "rgba(156, 126, 70, 0.5)" },
  railway_transit: { "line-color": "rgb(70, 72, 78)" },
  railway_transit_dashline: { "line-color": "rgb(48, 49, 54)" },
  railway_service: { "line-color": "rgb(70, 72, 78)" },
  railway_service_dashline: { "line-color": "rgb(48, 49, 54)" },
  railway: { "line-color": "rgb(70, 72, 78)" },
  railway_dashline: { "line-color": "rgb(48, 49, 54)" },
  highway_motorway_bridge_casing: { "line-color": DARK_CASING },
  highway_motorway_bridge_inner: {
    "line-color": ["interpolate", ["linear"], ["zoom"], 5.8, "rgba(156, 126, 70, 0.5)", 6, DARK_MOTORWAY]
  },
  boundary_3: { "line-color": "rgb(96, 97, 104)" },
  boundary_2: { "line-color": "rgb(96, 97, 104)" },
  boundary_disputed: { "line-color": "rgb(96, 97, 104)" },
  waterway_line_label: { "text-color": "rgb(110, 140, 180)", "text-halo-color": DARK_LABEL_HALO },
  water_name_point_label: { "text-color": "rgb(120, 150, 196)", "text-halo-color": DARK_LABEL_HALO },
  water_name_line_label: { "text-color": "rgb(120, 150, 196)", "text-halo-color": DARK_LABEL_HALO },
  "highway-name-path": { "text-color": "rgb(140, 142, 150)", "text-halo-color": DARK_LABEL_HALO },
  "highway-name-minor": { "text-color": "rgb(176, 178, 186)", "text-halo-color": DARK_LABEL_HALO },
  "highway-name-major": { "text-color": "rgb(196, 198, 206)", "text-halo-color": DARK_LABEL_HALO },
  airport: { "text-color": "rgb(176, 178, 186)", "text-halo-color": DARK_LABEL_HALO },
  label_other: { "text-color": "rgb(176, 178, 186)", "text-halo-color": DARK_LABEL_HALO },
  label_village: { "text-color": "rgb(226, 228, 234)", "text-halo-color": DARK_LABEL_HALO },
  label_town: { "text-color": "rgb(226, 228, 234)", "text-halo-color": DARK_LABEL_HALO },
  label_state: { "text-color": "rgb(176, 178, 186)", "text-halo-color": DARK_LABEL_HALO },
  label_city: { "text-color": "rgb(236, 238, 242)", "text-halo-color": DARK_LABEL_HALO },
  label_city_capital: { "text-color": "rgb(236, 238, 242)", "text-halo-color": DARK_LABEL_HALO },
  label_country_3: { "text-color": "rgb(236, 238, 242)", "text-halo-color": DARK_LABEL_HALO },
  label_country_2: { "text-color": "rgb(236, 238, 242)", "text-halo-color": DARK_LABEL_HALO },
  label_country_1: { "text-color": "rgb(236, 238, 242)", "text-halo-color": DARK_LABEL_HALO }
}

type TileList = {
  readonly tiles: Array<string>
  readonly minzoom: number
  readonly maxzoom: number
  readonly bounds: [number, number, number, number]
  readonly attribution: string
}

const POSITRON_STYLE_URL = "https://tiles.openfreemap.org/styles/positron"

const fallbackStyle = (isDark: boolean): maplibregl.StyleSpecification => ({
  version: 8,
  sources: {},
  layers: [
    {
      id: "background",
      type: "background",
      paint: { "background-color": isDark ? "rgb(40, 41, 45)" : "#f2f3f0" }
    }
  ]
})

export const loadInitialStyle = (isDark: boolean) =>
  Effect.gen(function*() {
    const [fetched, savedTileList] = yield* Effect.all([
      Effect.tryPromise(() =>
        fetch(POSITRON_STYLE_URL).then((r) => (r.ok ? (r.json() as Promise<maplibregl.StyleSpecification>) : Promise.reject()))
      ).pipe(Effect.option),
      Effect.tryPromise(() =>
        caches.match(TILE_LIST_URL).then((r) => (r ? (r.json() as Promise<TileList>) : Promise.reject()))
      ).pipe(Effect.option)
    ], { concurrency: "unbounded" })

    if (fetched._tag !== "Some" || !Array.isArray(fetched.value.layers)) {
      return {
        style: fallbackStyle(isDark),
        lightColors: { background: { "background-color": "#f2f3f0" } } as Record<string, Record<string, unknown>>
      }
    }

    const spec = fetched.value
    if (
      savedTileList._tag === "Some" &&
      Array.isArray(savedTileList.value.tiles) &&
      savedTileList.value.tiles.length > 0 &&
      spec.sources.openmaptiles?.type === "vector"
    ) {
      const { tiles, minzoom, maxzoom, bounds, attribution } = savedTileList.value
      spec.sources.openmaptiles = { type: "vector", tiles, minzoom, maxzoom, bounds, attribution }
    }

    const zoomRanges: Record<string, readonly [number, number]> = {
      building: [13, 24],
      highway_major_subtle: [0, 8],
      highway_major_casing: [8, 24],
      highway_major_inner: [8, 24],
      railway: [10, 24],
      railway_dashline: [10, 24],
      highway_path: [16, 24],
      waterway_line_label: [13.5, 24],
      "highway-name-minor": [15.5, 24],
      "highway-name-path": [17, 24],
      label_other: [11, 24],
      label_village: [10.5, 24]
    }

    const savedLight: Record<string, Record<string, unknown>> = {}
    spec.layers = spec.layers.filter((layer) => layer.type !== "fill-extrusion" && !HIDDEN_STYLE_LAYERS.has(layer.id))
    for (const layer of spec.layers) {
      const zoomRange = zoomRanges[layer.id]
      if (zoomRange !== undefined) {
        layer.minzoom = zoomRange[0]
        layer.maxzoom = zoomRange[1]
      }
      if (layer.type === "symbol" && layer.id === "label_other") {
        layer.filter = ["match", ["get", "class"], PLACE_DISTRICT_CLASSES, true, false]
      }
      if (layer.type === "symbol" && layer["source-layer"] === "poi") {
        layer.filter = [
          "all",
          (layer.filter ?? true) as ExpressionSpecification,
          ["!", ["match", ["get", "subclass"], TILE_STOP_KINDS, true, false]]
        ]
      }
      if (layer.type === "line" && (layer.id === "highway_minor" || layer.id === "highway_path")) {
        layer.filter = [
          "all",
          (layer.filter ?? true) as ExpressionSpecification,
          ["!=", ["get", "brunnel"], "tunnel"],
          ["!=", ["get", "service"], "parking_aisle"]
        ]
      }
      if (layer.type === "line" && layer.id === "highway_minor") {
        layer.paint = {
          ...layer.paint,
          "line-color": "hsl(0, 0%, 80%)",
          "line-width": ["interpolate", ["exponential", 1.55], ["zoom"], 13, 0.8, 15, 2, 20, 20]
        }
      }
      const darkPaint = DARK_MAP_COLORS[layer.id]
      if (darkPaint !== undefined) {
        const paint = ((layer as { paint?: Record<string, unknown> }).paint ??= {})
        savedLight[layer.id] = Object.fromEntries(Object.keys(darkPaint).map((k) => [k, paint[k]]))
        if (isDark) {
          for (const [k, v] of Object.entries(darkPaint)) paint[k] = v
        }
      }
    }

    return {
      style: spec,
      lightColors: savedLight
    }
  })

export const refreshTileList = (map: maplibregl.Map) =>
  Effect.tryPromise(async () => {
    const response = await fetch(TILE_LIST_URL)
    if (!response.ok) return
    if (typeof caches !== "undefined") {
      await (await caches.open("map-tile-list")).put(TILE_LIST_URL, response.clone())
    }
    const { tiles } = (await response.json()) as TileList
    if (!Array.isArray(tiles) || tiles.length === 0) return
    const source = map.getSource<VectorTileSource>("openmaptiles")
    if (source !== undefined && source.tiles?.[0] !== tiles[0]) source.setTiles(tiles)
  }).pipe(Effect.ignore)
