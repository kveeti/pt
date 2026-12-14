import { Mount } from "@effect/ui"
import { Effect, Queue, Schedule, Schema, Stream } from "effect"
import maplibregl, { type ExpressionSpecification, type GeoJSONSource } from "maplibre-gl"
import {
  type CameraView,
  createArrowBatch,
  createRectBatch,
  createTextBatch,
  MapRenderer,
  projectDelta,
  pushArrow,
  pushRect,
  pushText,
  resetArrowBatch,
  resetRectBatch,
  resetTextBatch,
  type RectBatch,
  worldX,
  worldY
} from "./MapRenderer.ts"
import { type Motion, planFor, type Report, type Shape, shapeCoordinates, step, toReport } from "./motion.ts"
import type { Alert, Area, Line, StopPanel, TripPanel } from "./SelectionPanel.ts"

export const Mode = Schema.Literals(["bus", "tram", "metro", "train", "ferry"])
export type Mode = typeof Mode.Type

export const SelectedVehicle = Schema.Struct({
  id: Schema.String,
  route: Schema.String,
  mode: Schema.String,
  speed: Schema.NullOr(Schema.Number),
  isOffRoute: Schema.Boolean,
  isEnded: Schema.Boolean
})
export type SelectedVehicle = typeof SelectedVehicle.Type

export const DebugStats = Schema.Struct({
  connection: Schema.Literals(["connecting", "connected"]),
  connectCount: Schema.Number,
  zoom: Schema.Number,
  lat: Schema.Number,
  lon: Schema.Number,
  overviewTier: Schema.Literals(["regional", "wide"]),
  detailTiles: Schema.Array(Schema.String),
  overviewTiles: Schema.Array(Schema.String),
  wantedTrips: Schema.Array(Schema.String),
  wantedVehicles: Schema.Array(Schema.String),
  totalBytesPerSec: Schema.Number,
  detailBytesPerSec: Schema.Number,
  detailPacketsPerSec: Schema.Number,
  detailRecordsPerSec: Schema.Number,
  regionalBytesPerSec: Schema.Number,
  regionalPacketsPerSec: Schema.Number,
  regionalRecordsPerSec: Schema.Number,
  wideBytesPerSec: Schema.Number,
  widePacketsPerSec: Schema.Number,
  wideRecordsPerSec: Schema.Number,
  streamBytesPerSec: Schema.Number,
  streamMessagesPerSec: Schema.Number,
  sessionBytes: Schema.Number,
  sessionSeconds: Schema.Number,
  trackedVehicles: Schema.Number,
  drawnVehicles: Schema.Number,
  knownVehicles: Schema.Number,
  liveTrips: Schema.Number,
  cachedShapes: Schema.Number,
  cachedStopTiles: Schema.Number,
  drawMs: Schema.Number
})
export type DebugStats = typeof DebugStats.Type

export const DEBUG_PLACES: Record<string, readonly [number, number]> = {
  Helsinki: [24.941, 60.170],
  Oulu: [25.472, 65.012],
  Vaasa: [21.616, 63.096],
  Turku: [22.267, 60.451],
  Tampere: [23.761, 61.498],
  Jyväskylä: [25.747, 62.242],
  Lahti: [25.661, 60.983],
  Lappeenranta: [28.187, 61.058]
}
export const DEBUG_FINLAND = "Finland"
const DEBUG_PLACE_ZOOM = 12
const FINLAND_BOUNDS: [[number, number], [number, number]] = [[19.5, 59.7], [31.6, 70.1]]

export type MapEvent =
  | { readonly _tag: "TappedStop"; readonly id: string }
  | { readonly _tag: "TappedVehicle"; readonly id: string }
  | { readonly _tag: "TappedNothing" }
  | { readonly _tag: "ChangedVehicle"; readonly vehicle: SelectedVehicle | null }
  | { readonly _tag: "Focused" }
  | { readonly _tag: "ChangedBearing"; readonly bearing: number }
  | { readonly _tag: "StoppedFollowing" }
  | { readonly _tag: "ChangedArea"; readonly area: typeof Area.Type }
  | { readonly _tag: "ChangedStopPanel"; readonly panel: StopPanel }
  | { readonly _tag: "ChangedTripPanel"; readonly panel: TripPanel }
  | { readonly _tag: "ChangedAlerts"; readonly alerts: ReadonlyArray<Alert> }
  | { readonly _tag: "ChangedDebug"; readonly debug: DebugStats }

interface Vehicle {
  readonly id: string
  readonly mode: string
  readonly route: string
  readonly status: VehicleStatus
  readonly lat: number
  readonly lon: number
  readonly time: number
  readonly speed: number | null
  readonly heading: number | null
  readonly acceleration: number | null
  readonly shape: string | null
  readonly distance: number | null
  readonly stopDistance: number | null
  readonly isDoorOpen: boolean | null
  readonly isAtStop: boolean | null
}

interface Stop {
  readonly id: string
  readonly name: string
  readonly code: string
  readonly lon: number
  readonly lat: number
  readonly place: string
  readonly platform?: string
  readonly mode?: Mode
  readonly isDetached?: boolean
  readonly heading?: number
}

interface Place {
  readonly id: string
  readonly name: string
  readonly lon: number
  readonly lat: number
  readonly isHub: boolean
  readonly expandZoom?: number
  readonly mode?: Mode
  readonly modes?: ReadonlyArray<Mode>
}

interface StopTile {
  readonly stops: ReadonlyArray<Stop>
  readonly places: ReadonlyArray<Place>
}

type VehicleStatus = "running" | "offRoute" | "ended"

interface VehicleInfo {
  readonly id: string
  readonly mode: string
  readonly route: string
  readonly shape: string | null
  readonly status: VehicleStatus
}

interface ServerStopPayload {
  readonly name: string
  readonly platform: string | null
  readonly code: string
  readonly heading?: number | null
  readonly position: readonly [number, number]
  readonly place: string | null
  readonly stops: NonNullable<StopPanel["value"]>["stops"]
  readonly departures: NonNullable<StopPanel["value"]>["departures"]
  readonly alerts: ReadonlyArray<Alert>
}

interface ServerTripStop {
  readonly id: string
  readonly name: string
  readonly platform: string | null
  readonly position: readonly [number, number]
  readonly arrival: number
  readonly departure: number
  readonly liveArrival: number | null
  readonly liveDeparture: number | null
  readonly time: number
  readonly liveTime: number | null
  readonly isPassed: boolean
  readonly isSkipped: boolean
}

interface ServerTripPayload {
  readonly route: string
  readonly mode: string
  readonly vehicle: string | null
  readonly shape: string | null
  readonly headsign: string
  readonly isCanceled: boolean
  readonly stops: ReadonlyArray<ServerTripStop>
  readonly alerts: ReadonlyArray<Alert>
}

type ServerPanel =
  | { readonly kind: "area"; readonly lines: ReadonlyArray<typeof Line.Type> }
  | { readonly kind: "stop"; readonly key: string; readonly value: ServerStopPayload | null }
  | { readonly kind: "trip"; readonly key: string; readonly value: ServerTripPayload | null }

interface VehicleInfoMessage {
  readonly vehicles: ReadonlyArray<readonly [number, string, string, string, string | null, string | null, VehicleStatus]>
}

interface ListedAlert extends Alert {
  readonly bounds: readonly [number, number, number, number]
}

type LiveMessage =
  | VehicleInfoMessage
  | { readonly alerts: ReadonlyArray<ListedAlert> }
  | { readonly panel: ServerPanel; readonly now: number }

interface Circle {
  readonly lon: number
  readonly lat: number
  readonly radius: number
}

interface Sliding {
  offset: [number, number]
  bundleKey: string
  bundleIndex: number
  slideFrom: [number, number]
  slideStartedAt: number
}

interface TrackedVehicle extends Sliding {
  vehicle: Vehicle
  report: Report
  detailAt: number
  clockOffset: number
  motion: Motion
  ring: number
  shown: number
  seenAt: number
  forgetAfterMs: number
  isAway: boolean
}

interface TrackedStop extends Sliding {
  readonly stop: Stop
  readonly wx: number
  readonly wy: number
  readonly place: string
  readonly placeName: string
  readonly platform: string
}

type VehiclePlacement = {
  readonly kind: "vehicle"
  readonly id: string
  readonly text: string
  readonly item: TrackedVehicle
  readonly wx: number
  readonly wy: number
  x: number
  y: number
  readonly halfWidth: number
  readonly halfHeight: number
}

type StopPlacement = {
  readonly kind: "stop"
  readonly id: string
  readonly text: string
  readonly item: TrackedStop
  readonly relX: number
  readonly relY: number
  x: number
  y: number
  readonly halfWidth: number
  readonly halfHeight: number
}

type Placement = VehiclePlacement | StopPlacement

const FORGET_AFTER_MS = 8000
const TRAIN_FORGET_AFTER_MS = 90000
const WIDE_FORGET_AFTER_MS = 20000
const DETAIL_HOLD_MS = 3000
const OVERVIEW_KIND = 0
const DETAIL_KIND = 1
const WIDE_OVERVIEW_KIND = 2
const DETAIL_TILE_ZOOM = 10
const DETAIL_MIN_ZOOM = 9
const SHAPE_MIN_ZOOM = 12
const MAX_SHAPE_BATCH = 48
const MAX_INFLIGHT_SHAPE_BATCHES = 2
const MAX_INFLIGHT_STOP_TILES = 6
const MAX_NEW_LABELS_PER_FRAME = 16
const MAX_CACHED_SHAPES = 300
const MAX_CACHED_STOP_TILES = 64
const MAX_CACHED_DOT_TILES = 64
const MAX_KNOWN_STOP_POSITIONS = 500
const MAX_TEXT_WIDTHS = 1000
const DETAIL_MIN_PAD_METERS = 800
const REGIONAL_OVERVIEW_ZOOM = 8
const REGIONAL_OVERVIEW_MIN_ZOOM = 8
const REGIONAL_OVERVIEW_MAX_ZOOM = 12
const REGIONAL_OVERVIEW_RADIUS_METERS = 100_000
const REGIONAL_OVERVIEW_MID_RADIUS_METERS = 35_000
const WIDE_OVERVIEW_ZOOM = 6
const WIDE_WILDCARD = "6/*"
const WIDE_WILDCARD_THRESHOLD = 64
const DEBUG_BUCKET_MS = 500
const DEBUG_BUCKETS = 10
const DEBUG_WINDOW_MS = DEBUG_BUCKET_MS * DEBUG_BUCKETS
const DEBUG_REPORT_MS = 500
const FADE_MS = 400
const APPEAR_SCALE = 0.6
const KMH_PER_METERS_PER_SECOND = 3.6
const RESUME_AFTER_SECONDS = 0.5
const OFFSCREEN_MARGIN = 0.25
const LABEL_MIN_ZOOM = 13
const FAINT_STOP_MIN_ZOOM = 12
const STOP_MIN_ZOOM = 13.5
const STOP_NAME_MIN_ZOOM = 13.5
const GROUP_MIN_ZOOM = 13
const FOCUS_MIN_ZOOM_MOBILE = 15
const FOCUS_MIN_ZOOM_WIDE = 14.5
const PAIR_FRAME_MIN_METERS = 40
const PAIR_FRAME_MAX_METERS = 4000
const PAIR_FRAME_MARGIN_RATIO = 0.25
const PAIR_FRAME_MIN_MARGIN = 96
const PANEL_WIDTH_PIXELS = 372
const TOUCHPAD_GESTURE_GAP_MS = 400
const TOUCHPAD_MAX_FIRST_DELTA = 50
const PINCH_ZOOM_PER_DELTA = 0.02
const PINCH_EASE_MS = 50
const PINCH_DONE_ZOOM = 0.001
const PINCH_END_MS = 40
const PINCH_SAMPLE_MS = 100
const PINCH_MOMENTUM_MS = 120
const PINCH_MIN_VELOCITY = 0.00005
const HUB_MIN_ZOOM = 16
const PLACE_LABEL_GAP_PIXELS = 16
const LOCATION_COLOR: [number, number, number] = [10, 132, 255]
const LOCATION_RADIUS = 11
const LOCATION_DOT_RADIUS = 8
const LOCATION_PULSE = 0.175
const LOCATION_PULSE_MS = 3000
const LOCATION_PULSE_WIDTH_MS = 530
const LOCATION_GLIDE_SECONDS = 0.5
const LOCATION_ACCURACY_HIDDEN_METERS = 50
const LOCATION_ACCURACY_SHOWN_METERS = 100
const LOCATION_SHADOW_RADIUS = 19
const LOCATION_SHADOW_FEATHER = 9
const LOCATION_SHADOW_ALPHA = 0.24
const MARKER_RADIUS = 8
const AREA_RADIUS_PIXELS = 160
const AREA_REPORT_MS = 200
const MIN_AREA_RADIUS = 150
const MAX_AREA_RADIUS = 1000
const STOP_TILE_ZOOM = 13
const CLOCK_TICK_MS = 15_000
const EARTH_CIRCUMFERENCE_METERS = 40_075_016.686
const METERS_PER_DEGREE = 111_320
const TILE_SIZE = 512
const WIDE_MIN_WIDTH = 640
const SHEET_HEIGHT_RATIO = 0.5
const STOP_RADIUS = 6.5
const HUB_RADIUS = 7
const HUB_CORNER_RADIUS = 3
const HUB_BORDER_WIDTH = 2
const MULTI_HUB_HALF_H = 9
const MULTI_HUB_CORNER_RADIUS = 4
const MULTI_HUB_BORDER_WIDTH = 1.5
const FAINT_STOP_RADIUS = 2.5
const FAINT_STOP_OPACITY = 0.6
const STOP_FONT_SIZE = 12
const STOP_PADDING_X = 6.5
const STOP_PADDING_Y = 4
const STOP_NAME_SIZE = 14
const STOP_NAME_GAP_PIXELS = 2
const STOP_BORDER_WIDTH = 1.5
const DARK_STOP_MODE_MIX = 0.55
const ROUTE_STOP_BORDER_WIDTH = 3
const PASSED_STOP_BORDER_WIDTH = 2
type Color = [number, number, number]
type StopColors = Record<"text" | "outline" | "fill" | "border" | "passed" | "selectedText" | "selectedFill" | "selectedBorder", Color>
const LIGHT_STOP_COLORS: StopColors = {
  text: [51, 51, 51],
  outline: [255, 255, 255],
  fill: [255, 255, 255],
  border: [80, 80, 80],
  passed: [170, 170, 170],
  selectedText: [255, 255, 255],
  selectedFill: [34, 34, 34],
  selectedBorder: [255, 255, 255]
}
const DARK_STOP_COLORS: StopColors = {
  text: [220, 220, 220],
  outline: [24, 24, 26],
  fill: [44, 44, 46],
  border: [150, 150, 150],
  passed: [90, 90, 90],
  selectedText: [24, 24, 26],
  selectedFill: [235, 235, 235],
  selectedBorder: [24, 24, 26]
}
const darkScheme = matchMedia("(prefers-color-scheme: dark)")
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)")
const MAP_STYLE = new URLSearchParams(location.search).get("style") ?? "positron"
const DARK_ROAD = "rgb(92, 94, 102)"
const DARK_CASING = "rgb(30, 31, 35)"
const DARK_MOTORWAY = "rgb(156, 126, 70)"
const DARK_LABEL_HALO = "rgba(20, 21, 24, 0.85)"
const DARK_MAP_COLORS: Record<string, Record<string, string | ExpressionSpecification>> = {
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
  highway_motorway_inner: { "line-color": ["interpolate", ["linear"], ["zoom"], 5.8, "rgba(156, 126, 70, 0.5)", 6, DARK_MOTORWAY] },
  highway_motorway_subtle: { "line-color": "rgba(156, 126, 70, 0.5)" },
  railway_transit: { "line-color": "rgb(70, 72, 78)" },
  railway_transit_dashline: { "line-color": "rgb(48, 49, 54)" },
  railway_service: { "line-color": "rgb(70, 72, 78)" },
  railway_service_dashline: { "line-color": "rgb(48, 49, 54)" },
  railway: { "line-color": "rgb(70, 72, 78)" },
  railway_dashline: { "line-color": "rgb(48, 49, 54)" },
  highway_motorway_bridge_casing: { "line-color": DARK_CASING },
  highway_motorway_bridge_inner: { "line-color": ["interpolate", ["linear"], ["zoom"], 5.8, "rgba(156, 126, 70, 0.5)", 6, DARK_MOTORWAY] },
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
const TILE_STOP_KINDS = ["bus_stop", "tram_stop"]
const RING_WIDTH = 1
const AT_STOP_RING_WIDTH = 3
const RING_FADE_SECONDS = 0.3
const TAP_RADIUS_PIXELS = 12
const SELECTION_RING_GAP_PIXELS = 3
const SELECTION_RING_WIDTH = 3
const SELECTION_OUTLINE_PIXELS = 2
const PING_DELAY_MS = 500
const PING_MS = 1000
const PING_GROW_PIXELS = 52
const BUNDLE_SPLIT_GAP_PIXELS = 12
const BUNDLE_SLIDE_MS = 300
const BUNDLE_ROW_LENGTH = 5
const BUNDLE_GAP_PIXELS = 6
const PILL_FONT_SIZE = 12
const PILL_FONT = "600 12px system-ui, sans-serif"
const PILL_PADDING_X = 7
const PILL_PADDING_Y = 5
const PILL_HALF_HEIGHT = PILL_FONT_SIZE / 2 + PILL_PADDING_Y
const ARROW_LENGTH_RATIO = 0.5
const ARROW_OVERLAP_PIXELS = 1

const MODE_COLORS: Record<string, [number, number, number]> = {
  bus: [111, 66, 193],
  tram: [201, 42, 106],
  metro: [255, 99, 25],
  train: [22, 155, 77],
  ferry: [0, 139, 148]
}
const LIGHT_STOP_MODE_COLORS: Record<string, Color> = {
  bus: [138, 99, 210],
  tram: [214, 78, 132],
  metro: [248, 126, 68],
  train: [48, 176, 102],
  ferry: [38, 166, 174]
}
const OTHER_COLOR: [number, number, number] = [102, 102, 102]
const ENDED_COLOR: [number, number, number] = [170, 170, 170]
const OFF_LINE_OPACITY = 0.3
const mixColor = (a: Color, b: Color, amount: number): Color => [
  Math.round(a[0] + (b[0] - a[0]) * amount),
  Math.round(a[1] + (b[1] - a[1]) * amount),
  Math.round(a[2] + (b[2] - a[2]) * amount)
]

const speedKmh = (vehicle: Vehicle) =>
  vehicle.speed === null ? null : Math.round(vehicle.speed * KMH_PER_METERS_PER_SECOND)

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

const unzigzag = (z: number) => z % 2 === 1 ? -(Math.floor(z / 2) + 1) : Math.floor(z / 2)

const decodeDeltaShape = (bytes: Uint8Array, start: number, end: number): Shape => {
  let offset = start
  const readVarint = () => {
    let result = 0
    let shift = 0
    while (offset < end) {
      if (shift > 49) throw new Error("varint overflow")
      const b = bytes[offset++]!
      result += (b & 0x7f) * (2 ** shift)
      if ((b & 0x80) === 0) return result
      shift += 7
    }
    throw new Error("truncated varint")
  }
  const count = readVarint()
  if (count > Math.floor((end - offset) / 2)) throw new Error("invalid shape point count")
  const coordinates = new Float64Array(count * 2)
  const distances = new Float32Array(count)
  let qLon = 0
  let qLat = 0
  let total = 0
  for (let i = 0; i < count; i++) {
    const zLon = readVarint()
    const zLat = readVarint()
    qLon += unzigzag(zLon)
    qLat += unzigzag(zLat)
    const lon = qLon / 1e6
    const lat = qLat / 1e6
    coordinates[i * 2] = lon
    coordinates[i * 2 + 1] = lat
    if (i > 0) {
      const prevLon = coordinates[(i - 1) * 2]!
      const prevLat = coordinates[(i - 1) * 2 + 1]!
      const cos = Math.cos(prevLat * Math.PI / 180)
      const dx = (lon - prevLon) * cos * METERS_PER_DEGREE
      const dy = (lat - prevLat) * METERS_PER_DEGREE
      total += Math.hypot(dx, dy)
      distances[i] = Math.round(total * 100) / 100
    }
  }
  return { coordinates, distances }
}

const slideToZero = (item: Sliding, now: number, isResuming: boolean): boolean => {
  if (item.bundleKey === "" && item.offset[0] === 0 && item.offset[1] === 0) return false
  if (item.bundleKey !== "") {
    item.bundleKey = ""
    item.bundleIndex = 0
    item.slideFrom[0] = item.offset[0]
    item.slideFrom[1] = item.offset[1]
    item.slideStartedAt = now
  }
  const prevX = item.offset[0]
  const prevY = item.offset[1]
  const progress = Math.min(1, (now - item.slideStartedAt) / BUNDLE_SLIDE_MS)
  const eased = isResuming || progress === 1 ? 1 : easeSlide(progress)
  item.offset[0] = item.slideFrom[0] * (1 - eased)
  item.offset[1] = item.slideFrom[1] * (1 - eased)
  return eased < 1 || prevX !== item.offset[0] || prevY !== item.offset[1]
}

const tileBoundsFeature = (key: string, kind: "detail" | "regional" | "wide") => {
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

const tileKeys = (west: number, south: number, east: number, north: number, zoom: number, margin: number) => {
  const scale = 2 ** zoom
  const clamp = (value: number) => Math.max(0, Math.min(scale - 1, value))
  const tileX = (lon: number) => Math.floor((lon + 180) / 360 * scale)
  const tileY = (lat: number) => {
    const clampedLat = Math.max(-85.0511, Math.min(85.0511, lat))
    const radians = clampedLat * Math.PI / 180
    return Math.floor((1 - Math.log(Math.tan(radians) + 1 / Math.cos(radians)) / Math.PI) / 2 * scale)
  }
  const minX = clamp(tileX(west) - margin)
  const maxX = clamp(tileX(east) + margin)
  const minY = clamp(tileY(north) - margin)
  const maxY = clamp(tileY(south) + margin)
  const keys: Array<string> = []
  for (let x = minX; x <= maxX; x++) {
    for (let y = minY; y <= maxY; y++) {
      keys.push(`${zoom}/${x}/${y}`)
    }
  }
  return keys
}

const regionalOverviewTiles = (west: number, south: number, east: number, north: number, radiusMeters: number) => {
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

const cubicBezier = (x1: number, y1: number, x2: number, y2: number) => {
  const curve = (a: number, b: number, t: number) => 3 * a * t * (1 - t) ** 2 + 3 * b * t ** 2 * (1 - t) + t ** 3
  return (x: number) => {
    let low = 0
    let high = 1
    for (let step = 0; step < 20; step++) {
      const middle = (low + high) / 2
      if (curve(x1, x2, middle) < x) low = middle
      else high = middle
    }
    return curve(y1, y2, (low + high) / 2)
  }
}

const easeSlide = cubicBezier(0.32, 0.72, 0, 1)

const groupOverlapping = <P extends Placement>(placements: ReadonlyArray<P>, wasLinked: ReadonlySet<string>) => {
  const count = placements.length
  if (count === 0) return { groups: [] as Array<Array<P>>, linked: new Set<string>() }
  if (count === 1) return { groups: [[placements[0]!]], linked: new Set<string>() }
  const parents = new Int32Array(count)
  const byX = new Array<number>(count)
  let widest = 0
  for (let i = 0; i < count; i++) {
    parents[i] = i
    byX[i] = i
    const hw = placements[i]!.halfWidth
    if (hw > widest) widest = hw
  }
  const root = (index: number): number => {
    let r = index
    while (parents[r] !== r) r = parents[r]!
    while (parents[index] !== r) {
      const next = parents[index]!
      parents[index] = r
      index = next
    }
    return r
  }
  byX.sort((a, b) => placements[a]!.x - placements[b]!.x)
  const linked = new Set<string>()
  for (let order = 0; order < count; order++) {
    const i = byX[order]!
    const a = placements[i]!
    const reach = a.x + a.halfWidth + widest + BUNDLE_SPLIT_GAP_PIXELS
    for (let next = order + 1; next < count; next++) {
      const j = byX[next]!
      const b = placements[j]!
      if (b.x >= reach) break
      if (b.x - a.x >= a.halfWidth + b.halfWidth + BUNDLE_SPLIT_GAP_PIXELS) continue
      if (Math.abs(a.y - b.y) >= a.halfHeight + b.halfHeight + BUNDLE_SPLIT_GAP_PIXELS) continue
      const key = a.id < b.id ? `${a.id} ${b.id}` : `${b.id} ${a.id}`
      const gap = wasLinked.has(key) ? BUNDLE_SPLIT_GAP_PIXELS : 0
      const isOverlapping = Math.abs(a.x - b.x) < a.halfWidth + b.halfWidth + gap &&
        Math.abs(a.y - b.y) < a.halfHeight + b.halfHeight + gap
      if (!isOverlapping) continue
      linked.add(key)
      parents[root(i)] = root(j)
    }
  }
  const groups = new Map<number, Array<P>>()
  for (let index = 0; index < count; index++) {
    const r = root(index)
    const group = groups.get(r)
    if (group === undefined) groups.set(r, [placements[index]!])
    else group.push(placements[index]!)
  }
  return { groups: [...groups.values()], linked }
}

const STOP_LABEL_PRIORITY: Record<string, number> = { train: 5, metro: 4, tram: 3, ferry: 2, bus: 1 }

const arrangeStopBundles = (groups: ReadonlyArray<ReadonlyArray<StopPlacement>>, now: number, isResuming: boolean) => {
  const arranged: Array<ReadonlyArray<StopPlacement>> = []
  let hasActiveStopSlide = false
  for (const group of groups) {
    if (group.length === 1) {
      const placement = group[0]!
      if (slideToZero(placement.item, now, isResuming)) hasActiveStopSlide = true
      arranged.push(group)
      continue
    }
    const groupKey = group.map((placement) => placement.id).sort().join(",")
    const isSameBundle = group.every((placement) => placement.item.bundleKey === groupKey)
    const byPlace = new Map<string, Array<StopPlacement>>()
    for (let i = 0; i < group.length; i++) {
      const p = group[i]!
      let list = byPlace.get(p.item.place)
      if (list === undefined) {
        list = []
        byPlace.set(p.item.place, list)
      }
      list.push(p)
    }
    const placeGroups = [...byPlace.entries()].map(([place, members]) => {
      const sortedMembers = isSameBundle
        ? [...members].sort((a, b) => a.item.bundleIndex - b.item.bundleIndex)
        : [...members].sort((a, b) => a.x + a.item.offset[0] - (b.x + b.item.offset[0]) || a.id.localeCompare(b.id))
      let avgY = 0
      let avgX = 0
      let minIndex = Infinity
      for (let i = 0; i < sortedMembers.length; i++) {
        const m = sortedMembers[i]!
        avgY += m.y
        avgX += m.x
        if (m.item.bundleIndex < minIndex) minIndex = m.item.bundleIndex
      }
      return { place, members: sortedMembers, avgY: avgY / sortedMembers.length, avgX: avgX / sortedMembers.length, minIndex }
    })
    if (isSameBundle) {
      placeGroups.sort((a, b) => a.minIndex - b.minIndex)
    } else {
      placeGroups.sort((a, b) => a.avgY - b.avgY || a.avgX - b.avgX || a.place.localeCompare(b.place))
    }

    const rows: Array<Array<StopPlacement>> = []
    const sorted: Array<StopPlacement> = []
    for (let gIdx = 0; gIdx < placeGroups.length; gIdx++) {
      const members = placeGroups[gIdx]!.members
      for (let start = 0; start < members.length; start += BUNDLE_ROW_LENGTH) {
        const row = members.slice(start, start + BUNDLE_ROW_LENGTH)
        rows.push(row)
        for (let i = 0; i < row.length; i++) sorted.push(row[i]!)
      }
    }

    let sumX = 0
    let sumY = 0
    let maxHalfHeight = 0
    for (let i = 0; i < sorted.length; i++) {
      const p = sorted[i]!
      sumX += p.x
      sumY += p.y
      if (p.halfHeight > maxHalfHeight) maxHalfHeight = p.halfHeight
    }
    const centerX = sumX / sorted.length
    const centerY = sumY / sorted.length
    const rowHeight = maxHalfHeight * 2 + BUNDLE_GAP_PIXELS
    const rowCount = rows.length

    let flatIndex = 0
    for (let rowIndex = 0; rowIndex < rowCount; rowIndex++) {
      const row = rows[rowIndex]!
      let widthSum = 0
      for (let i = 0; i < row.length; i++) widthSum += row[i]!.halfWidth
      let left = centerX - widthSum - (row.length - 1) * BUNDLE_GAP_PIXELS / 2
      const rowY = centerY + (rowIndex - (rowCount - 1) / 2) * rowHeight
      for (let i = 0; i < row.length; i++) {
        const placement = row[i]!
        const { item, x, y, halfWidth } = placement
        const index = flatIndex++
        const targetX = left + halfWidth - x
        const targetY = rowY - y
        left += halfWidth * 2 + BUNDLE_GAP_PIXELS
        if (groupKey !== item.bundleKey || index !== item.bundleIndex) {
          item.bundleKey = groupKey
          item.bundleIndex = index
          item.slideFrom[0] = item.offset[0]
          item.slideFrom[1] = item.offset[1]
          item.slideStartedAt = now
        }
        const progress = Math.min(1, (now - item.slideStartedAt) / BUNDLE_SLIDE_MS)
        const eased = isResuming || progress === 1 ? 1 : easeSlide(progress)
        const nextX = item.slideFrom[0] + (targetX - item.slideFrom[0]) * eased
        const nextY = item.slideFrom[1] + (targetY - item.slideFrom[1]) * eased
        const moved = Math.abs(nextX - item.offset[0]) > 0.02 || Math.abs(nextY - item.offset[1]) > 0.02
        if (moved || progress < 1) {
          item.offset[0] = nextX
          item.offset[1] = nextY
          hasActiveStopSlide = true
        }
      }
    }
    arranged.push(sorted)
  }
  return { arranged, hasActiveStopSlide }
}

const arrangeVehicleBundles = (
  groups: ReadonlyArray<ReadonlyArray<VehiclePlacement>>,
  now: number,
  isResuming: boolean
): Array<ReadonlyArray<VehiclePlacement>> => {
  const arranged: Array<ReadonlyArray<VehiclePlacement>> = []
  for (const group of groups) {
    if (group.length === 1) {
      slideToZero(group[0]!.item, now, isResuming)
      arranged.push(group)
      continue
    }
    const groupKey = group.map((placement) => placement.id).sort().join(",")
    const isSameBundle = group.every((placement) => placement.item.bundleKey === groupKey)
    const sorted = isSameBundle
      ? [...group].sort((a, b) => a.item.bundleIndex - b.item.bundleIndex)
      : [...group].sort((a, b) => a.x + a.item.offset[0] - (b.x + b.item.offset[0]) || a.id.localeCompare(b.id))

    let sumX = 0
    let sumY = 0
    let maxHalfHeight = 0
    for (let i = 0; i < sorted.length; i++) {
      const p = sorted[i]!
      sumX += p.x
      sumY += p.y
      if (p.halfHeight > maxHalfHeight) maxHalfHeight = p.halfHeight
    }
    const centerX = sumX / sorted.length
    const centerY = sumY / sorted.length
    const rowHeight = maxHalfHeight * 2 + BUNDLE_GAP_PIXELS
    const rowCount = Math.ceil(sorted.length / BUNDLE_ROW_LENGTH)
    const rowLefts = new Array<number>(rowCount)
    for (let rowIndex = 0; rowIndex < rowCount; rowIndex++) {
      const start = rowIndex * BUNDLE_ROW_LENGTH
      const end = Math.min(sorted.length, start + BUNDLE_ROW_LENGTH)
      let widthSum = 0
      for (let i = start; i < end; i++) widthSum += sorted[i]!.halfWidth
      rowLefts[rowIndex] = centerX - widthSum - (end - start - 1) * BUNDLE_GAP_PIXELS / 2
    }

    for (let index = 0; index < sorted.length; index++) {
      const placement = sorted[index]!
      const { item, x, y, halfWidth } = placement
      const rowIndex = Math.floor(index / BUNDLE_ROW_LENGTH)
      const left = rowLefts[rowIndex]!
      rowLefts[rowIndex] = left + halfWidth * 2 + BUNDLE_GAP_PIXELS
      const targetX = left + halfWidth - x
      const targetY = centerY + (rowIndex - (rowCount - 1) / 2) * rowHeight - y
      if (groupKey !== item.bundleKey || index !== item.bundleIndex) {
        item.bundleKey = groupKey
        item.bundleIndex = index
        item.slideFrom[0] = item.offset[0]
        item.slideFrom[1] = item.offset[1]
        item.slideStartedAt = now
      }
      const progress = Math.min(1, (now - item.slideStartedAt) / BUNDLE_SLIDE_MS)
      const eased = isResuming || progress === 1 ? 1 : easeSlide(progress)
      item.offset[0] = item.slideFrom[0] + (targetX - item.slideFrom[0]) * eased
      item.offset[1] = item.slideFrom[1] + (targetY - item.slideFrom[1]) * eased
    }
    arranged.push(sorted)
  }
  return arranged
}

export const ShowVehicles = Mount.makeStream(
  "ShowVehicles",
  {
    args: {
      modes: Schema.Array(Mode),
      selectedId: Schema.NullOr(Schema.String),
      isShowingArea: Schema.Boolean,
      focusId: Schema.NullOr(Schema.String),
      focusContextId: Schema.NullOr(Schema.String),
      isFittingRoute: Schema.Boolean,
      isFollowing: Schema.Boolean,
      resetNorthCount: Schema.Number,
      tripRoute: Schema.NullOr(Schema.Struct({ shape: Schema.String, mode: Schema.String })),
      routeLine: Schema.NullOr(Schema.Struct({ route: Schema.String, mode: Schema.String })),
      routeStopIds: Schema.Array(Schema.String),
      passedStopIds: Schema.Array(Schema.String),
      panel: Schema.NullOr(Schema.Struct({
        kind: Schema.Literals(["stop", "vehicle", "trip"]),
        id: Schema.String,
        key: Schema.String
      })),
      locateCount: Schema.Number,
      isDebugOpen: Schema.Boolean,
      isShowingDebugTiles: Schema.Boolean,
      debugResetCount: Schema.Number,
      debugJump: Schema.NullOr(Schema.Struct({ place: Schema.String, count: Schema.Number }))
    }
  },
  (node: HTMLElement, args, changes) =>
    Stream.callback<MapEvent>(Effect.fnUntraced(function*(queue) {
      const styleUrl = `https://tiles.openfreemap.org/styles/${MAP_STYLE}`
      let initialLightColors: Record<string, Record<string, unknown>> | null = null
      let initialStyle: string | maplibregl.StyleSpecification = styleUrl
      if (MAP_STYLE === "positron") {
        const fetched = yield* Effect.tryPromise(() =>
          fetch(styleUrl).then((r) => (r.ok ? (r.json() as Promise<maplibregl.StyleSpecification>) : Promise.reject()))
        ).pipe(Effect.option)
        if (fetched._tag === "Some" && Array.isArray(fetched.value.layers)) {
          const spec = fetched.value
          const savedLight: Record<string, Record<string, unknown>> = {}
          for (const layer of spec.layers) {
            if (layer.id === "highway_minor" && "paint" in layer && layer.paint !== undefined) {
              ;(layer.paint as Record<string, unknown>)["line-color"] = "hsl(0, 0%, 80%)"
            }
            const darkPaint = DARK_MAP_COLORS[layer.id]
            if (darkPaint !== undefined) {
              const paint = ((layer as { paint?: Record<string, unknown> }).paint ??= {})
              savedLight[layer.id] = Object.fromEntries(Object.keys(darkPaint).map((k) => [k, paint[k]]))
              if (darkScheme.matches) {
                for (const [k, v] of Object.entries(darkPaint)) paint[k] = v
              }
            }
          }
          initialLightColors = savedLight
          initialStyle = spec
        }
      }
      const map = yield* Effect.acquireRelease(
        Effect.sync(() =>
          new maplibregl.Map({
            container: node,
            style: initialStyle,
            center: [25.47, 65.01],
            zoom: 11,
            maxPitch: 0,
            renderWorldCopies: false,
            pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
            attributionControl: false
          })
        ),
        (map) => Effect.sync(() => map.remove())
      )
      map.addControl(new maplibregl.AttributionControl({ compact: true }), "top-right")
      yield* Effect.callback<void>((resume) => {
        map.once("load", () => resume(Effect.void))
      })
      node.querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show")

      for (const layer of map.getStyle().layers) {
        if (layer.type === "fill-extrusion") {
          map.removeLayer(layer.id)
          continue
        }
        if (layer.type !== "symbol" || layer["source-layer"] !== "poi") continue
        map.setFilter(layer.id, [
          "all",
          (layer.filter ?? true) as ExpressionSpecification,
          ["!", ["match", ["get", "subclass"], TILE_STOP_KINDS, true, false]]
        ])
      }

      if (map.getLayer("building") !== undefined) map.setLayerZoomRange("building", 13, 24)
      if (MAP_STYLE === "positron") {
        const zoomRanges: ReadonlyArray<readonly [string, number, number]> = [
          ["highway_major_subtle", 0, 8],
          ["highway_major_casing", 8, 24],
          ["highway_major_inner", 8, 24],
          ["railway", 10, 24],
          ["railway_dashline", 10, 24],
          ["highway_path", 16, 24]
        ]
        for (const [id, minZ, maxZ] of zoomRanges) {
          if (map.getLayer(id) !== undefined) map.setLayerZoomRange(id, minZ, maxZ)
        }
        for (const id of ["highway_minor", "highway_path"]) {
          if (map.getLayer(id) !== undefined) {
            map.setFilter(id, ["all", (map.getFilter(id) ?? true) as ExpressionSpecification, ["!=", ["get", "brunnel"], "tunnel"], ["!=", ["get", "service"], "parking_aisle"]])
          }
        }
        if (map.getLayer("highway_minor") !== undefined) {
          if (initialLightColors === null) {
            map.setPaintProperty("highway_minor", "line-color", "hsl(0, 0%, 80%)")
          }
          map.setPaintProperty("highway_minor", "line-width", ["interpolate", ["exponential", 1.55], ["zoom"], 13, 0.8, 15, 2, 20, 20])
        }
      }

      const lightMapColors = initialLightColors ?? Object.fromEntries(
        Object.entries(MAP_STYLE === "positron" ? DARK_MAP_COLORS : {})
          .filter(([id]) => map.getLayer(id) !== undefined)
          .map(([id, paint]) => [
            id,
            Object.fromEntries(Object.keys(paint).map((property) => [property, map.getPaintProperty(id, property)]))
          ])
      )
      const showScheme = () => {
        for (const [id, paint] of Object.entries(darkScheme.matches && MAP_STYLE === "positron" ? DARK_MAP_COLORS : lightMapColors)) {
          if (map.getLayer(id) === undefined) continue
          for (const [property, value] of Object.entries(paint)) map.setPaintProperty(id, property, value)
        }
        if (map.getLayer("selected-route-casing")) map.setPaintProperty("selected-route-casing", "line-color", darkScheme.matches ? DARK_CASING : "white")
      }
      if (initialLightColors === null) showScheme()
      yield* Effect.acquireRelease(
        Effect.sync(() => darkScheme.addEventListener("change", showScheme)),
        () => Effect.sync(() => darkScheme.removeEventListener("change", showScheme))
      )

      let isTouchpad = false
      let lastWheelAt = 0
      let isWheelPanning = false
      let wheelPanTimer: ReturnType<typeof setTimeout> | undefined
      let onGestureEnd: (() => void) | null = null
      let pinchTarget: number | null = null
      let pinchAround: maplibregl.LngLat | null = null
      let pinchFrame = 0
      let pinchPrevious = 0
      let pinchSamples: Array<{ readonly time: number; readonly delta: number }> = []
      let lastPinchAt = 0
      let pinchVelocity: number | null = null
      const isGestureActive = () => map.isMoving() || isWheelPanning || pinchTarget !== null
      const stopPinch = () => {
        const wasPinching = pinchTarget !== null
        cancelAnimationFrame(pinchFrame)
        pinchTarget = null
        if (wasPinching) onGestureEnd?.()
      }
      const clampZoom = (zoom: number) => Math.min(map.getMaxZoom(), Math.max(map.getMinZoom(), zoom))
      const stepPinch = (now: number) => {
        if (pinchTarget === null || pinchAround === null) return
        const elapsed = Math.max(0, now - pinchPrevious)
        pinchPrevious = now
        if (pinchVelocity === null && now - lastPinchAt > PINCH_END_MS) {
          const recent = pinchSamples.filter(({ time }) => lastPinchAt - time < PINCH_SAMPLE_MS)
          pinchVelocity = recent.reduce((sum, { delta }) => sum + delta, 0) / PINCH_SAMPLE_MS
          pinchSamples = []
          pinchTarget = clampZoom(pinchTarget + pinchVelocity * (now - lastPinchAt))
        } else if (pinchVelocity !== null) {
          pinchVelocity *= Math.exp(-elapsed / PINCH_MOMENTUM_MS)
          pinchTarget = clampZoom(pinchTarget + pinchVelocity * elapsed)
        }
        const zoom = map.getZoom()
        const isCoasting = pinchVelocity === null || Math.abs(pinchVelocity) > PINCH_MIN_VELOCITY
        const isDone = !isCoasting && Math.abs(pinchTarget - zoom) < PINCH_DONE_ZOOM
        const follow = 1 - Math.exp(-elapsed / PINCH_EASE_MS)
        const target = pinchTarget
        if (isDone) pinchTarget = null
        map.zoomTo(isDone ? target : zoom + (target - zoom) * follow, { duration: 0, around: pinchAround })
        if (isDone) return
        pinchFrame = requestAnimationFrame(stepPinch)
      }
      let onUserCamera: (() => void) | null = null
      const handleWheel = (event: WheelEvent) => {
        if (event.ctrlKey) {
          onUserCamera?.()
          event.preventDefault()
          event.stopPropagation()
          const bounds = node.getBoundingClientRect()
          pinchAround = map.unproject([event.clientX - bounds.left, event.clientY - bounds.top])
          const now = performance.now()
          if (pinchTarget === null) {
            pinchTarget = map.getZoom()
            pinchPrevious = now
            pinchFrame = requestAnimationFrame(stepPinch)
          }
          const delta = -event.deltaY * PINCH_ZOOM_PER_DELTA
          pinchTarget = clampZoom(pinchTarget + delta)
          pinchSamples = [...pinchSamples.filter(({ time }) => now - time < PINCH_SAMPLE_MS), { time: now, delta }]
          lastPinchAt = now
          pinchVelocity = null
          return
        }
        stopPinch()
        const isLines = event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL
        if (event.timeStamp - lastWheelAt > TOUCHPAD_GESTURE_GAP_MS) {
          isTouchpad = !isLines && (
            event.deltaX !== 0 || Math.abs(event.deltaY) < TOUCHPAD_MAX_FIRST_DELTA
          )
        }
        lastWheelAt = event.timeStamp
        if (!isTouchpad || isLines) return
        onUserCamera?.()
        event.preventDefault()
        event.stopPropagation()
        isWheelPanning = true
        clearTimeout(wheelPanTimer)
        wheelPanTimer = setTimeout(() => {
          isWheelPanning = false
          onGestureEnd?.()
        }, 160)
        map.panBy([event.deltaX, event.deltaY], { duration: 0 })
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          node.addEventListener("wheel", handleWheel, { capture: true, passive: false })
          node.addEventListener("pointerdown", stopPinch, { capture: true })
        }),
        () =>
          Effect.sync(() => {
            node.removeEventListener("wheel", handleWheel, { capture: true })
            node.removeEventListener("pointerdown", stopPinch, { capture: true })
            stopPinch()
            clearTimeout(wheelPanTimer)
          })
      )

      map.addSource("selected-route", { type: "geojson", data: { type: "FeatureCollection", features: [] } })
      map.addLayer({
        id: "selected-route-casing",
        type: "line",
        source: "selected-route",
        layout: { "line-join": "round", "line-cap": "round" },
        paint: {
          "line-color": darkScheme.matches ? DARK_CASING : "white",
          "line-width": 10
        }
      })
      map.addLayer({
        id: "selected-route",
        type: "line",
        source: "selected-route",
        layout: { "line-join": "round", "line-cap": "round" },
        paint: {
          "line-color": ["get", "color"],
          "line-width": 6
        }
      })
      map.addSource("debug-tiles", { type: "geojson", data: { type: "FeatureCollection", features: [] } })
      map.addLayer({
        id: "debug-tiles",
        type: "line",
        source: "debug-tiles",
        paint: {
          "line-color": ["match", ["get", "kind"], "detail", "#0a84ff", "regional", "#ff9f0a", "#af52de"],
          "line-width": ["match", ["get", "kind"], "detail", 1.5, 2],
          "line-opacity": 0.7
        }
      })

      let mapWidth = node.clientWidth || 1
      let mapHeight = node.clientHeight || 1
      let padBottom = 0
      const fitPadding = () => {
        mapWidth = node.clientWidth || 1
        mapHeight = node.clientHeight || 1
        const isWide = mapWidth >= WIDE_MIN_WIDTH
        padBottom = isWide ? 0 : mapHeight * SHEET_HEIGHT_RATIO
        map.setPadding({ top: 0, right: 0, bottom: padBottom, left: 0 })
      }
      const getCameraView = (): CameraView => {
        const center = map.getCenter()
        const bearingRad = map.getBearing() * Math.PI / 180
        return {
          centerWx: worldX(((center.lng + 540) % 360) - 180),
          centerWy: worldY(center.lat),
          centerScreenX: mapWidth / 2,
          centerScreenY: mapHeight / 2 - padBottom / 2,
          worldSize: TILE_SIZE * 2 ** map.getZoom(),
          cosB: Math.cos(bearingRad),
          sinB: Math.sin(bearingRad),
          width: mapWidth,
          height: mapHeight,
          dpr: Math.min(window.devicePixelRatio || 1, 2)
        }
      }
      const renderer = yield* Effect.acquireRelease(
        Effect.sync(() => new MapRenderer(map.getCanvasContainer())),
        (renderer) => Effect.sync(() => renderer.destroy())
      )
      let renderFrame: ((now: number, fromMapRender: boolean) => void) | null = null
      let lastMapRenderAt = 0
      let reportedBearing = 0
      let followLocked = false
      let followTargetZoom: number | null = null
      const focusMinZoom = () => (mapWidth >= WIDE_MIN_WIDTH ? FOCUS_MIN_ZOOM_WIDE : FOCUS_MIN_ZOOM_MOBILE)
      const metersBetweenPoints = (a: readonly [number, number], b: readonly [number, number]) => {
        const cos = Math.cos(((a[1] + b[1]) * 0.5) * Math.PI / 180)
        return Math.hypot((a[0] - b[0]) * cos, a[1] - b[1]) * METERS_PER_DEGREE
      }
      const stopFollowing = () => {
        followLocked = false
        followTargetZoom = null
        if (filters.isFollowing) {
          filters = { ...filters, isFollowing: false }
          Queue.offerUnsafe(queue, { _tag: "StoppedFollowing" })
        }
      }
      onUserCamera = stopFollowing
      map.on("movestart", (event) => {
        lastMapRenderAt = performance.now()
        if (event.originalEvent !== undefined) stopFollowing()
      })
      map.on("dragstart", stopFollowing)
      map.on("zoomstart", (event) => {
        if (event.originalEvent !== undefined) stopFollowing()
      })
      map.on("rotate", () => {
        const raw = map.getBearing()
        const snapped = Math.abs(raw) < 1 ? 0 : Math.round(raw / 2) * 2
        if (snapped !== reportedBearing) {
          reportedBearing = snapped
          Queue.offerUnsafe(queue, { _tag: "ChangedBearing", bearing: snapped })
        }
      })
      map.on("render", () => {
        const now = performance.now()
        lastMapRenderAt = now
        if (renderFrame !== null) renderFrame(now, true)
      })

      let filters = args
      let myLocation: Array<{ readonly position: [number, number]; readonly accuracy: number }> = []
      let isLocating = false
      let locationWatch: number | null = null
      const moveToLocation = () => {
        const current = myLocation[0]
        if (current === undefined) return
        isLocating = false
        const card = document.querySelector(".sheet-card")
        const covered = card === null || node.clientWidth >= WIDE_MIN_WIDTH
          ? 0
          : Math.max(0, node.getBoundingClientRect().bottom - card.getBoundingClientRect().top)
        map.easeTo({
          center: current.position,
          zoom: Math.max(map.getZoom(), STOP_NAME_MIN_ZOOM),
          offset: [0, ((map.getPadding().bottom ?? 0) - covered) / 2]
        })
      }
      const watchLocation = () => {
        if (locationWatch !== null) return
        locationWatch = navigator.geolocation.watchPosition(
          ({ coords }) => {
            myLocation = [{ position: [coords.longitude, coords.latitude], accuracy: coords.accuracy }]
            if (isLocating) moveToLocation()
          },
          () => {
            isLocating = false
            if (locationWatch !== null) navigator.geolocation.clearWatch(locationWatch)
            locationWatch = null
          },
          { enableHighAccuracy: true }
        )
      }
      let disposed = false
      const fetchAbort = new AbortController()
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          disposed = true
          fetchAbort.abort()
          clearTimeout(wheelPanTimer)
          if (locationWatch !== null) navigator.geolocation.clearWatch(locationWatch)
        })
      )
      navigator.permissions?.query({ name: "geolocation" }).then((status) => {
        if (!disposed && status.state === "granted") watchLocation()
      }).catch(() => {})
      let routeStops = new Set(args.routeStopIds)
      let passedStops = new Set(args.passedStopIds)
      let stopsVersion = 0
      let focusedId: string | null = null
      let ping: { readonly id: string; readonly startedAt: number } | null = null
      let selectedStopMarks: Array<{ readonly wx: number; readonly wy: number; readonly ox: number; readonly oy: number; readonly halfW: number; readonly halfH: number }> = []
      const vehicles = new Map<string, TrackedVehicle>()
      type ShapeEntry = Shape | "loading" | "missing"
      const shapes = new Map<string, ShapeEntry>()
      const priorityShapes = new Set<string>()
      const evictShapesIfNeeded = () => {
        if (shapes.size <= MAX_CACHED_SHAPES) return
        for (const [key, entry] of shapes) {
          if (shapes.size <= MAX_CACHED_SHAPES) break
          if (entry === "loading" || priorityShapes.has(key) || key === filters.tripRoute?.shape) continue
          shapes.delete(key)
        }
      }
      const rememberStopPosition = (id: string, name: string, position: readonly [number, number]) => {
        knownStopPositions.delete(id)
        knownStopPositions.set(id, { name, position })
        if (knownStopPositions.size > MAX_KNOWN_STOP_POSITIONS) {
          for (const key of knownStopPositions.keys()) {
            if (knownStopPositions.size <= MAX_KNOWN_STOP_POSITIONS) break
            if (routeStops.has(key) || passedStops.has(key) || key === filters.selectedId) continue
            knownStopPositions.delete(key)
          }
        }
      }
      const trackedStops = new Map<string, TrackedStop>()
      const hubStops = new Map<string, TrackedStop>()
      const hubExpandZoom = new Map<string, number>()
      const hubModes = new Map<string, ReadonlyArray<Mode>>()
      const stopTileEntries = new Map<string, { readonly stops: Array<TrackedStop>; readonly hubs: Array<TrackedStop> }>()
      let specialStops: Array<TrackedStop> = []
      const stopTiles = new Set<string>()
      const dotTiles = new Map<string, Float32Array>()
      const evictTilesIfNeeded = () => {
        if (stopTileEntries.size > MAX_CACHED_STOP_TILES) {
          const bounds = map.getBounds()
          const keep = new Set(tileKeys(bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth(), STOP_TILE_ZOOM, 1))
          for (const [key, entry] of stopTileEntries) {
            if (stopTileEntries.size <= MAX_CACHED_STOP_TILES) break
            if (keep.has(key)) continue
            stopTileEntries.delete(key)
            stopTiles.delete(`stops:${key}`)
            for (const stop of entry.stops) trackedStops.delete(stop.stop.id)
            for (const hub of entry.hubs) {
              hubStops.delete(hub.stop.id)
              hubExpandZoom.delete(hub.stop.id)
              hubModes.delete(hub.stop.id)
            }
          }
        }
        if (dotTiles.size > MAX_CACHED_DOT_TILES) {
          for (const key of dotTiles.keys()) {
            if (dotTiles.size <= MAX_CACHED_DOT_TILES) break
            dotTiles.delete(key)
            stopTiles.delete(`dots:${key}`)
          }
        }
      }

      let areaForSheet: Circle | null = null
      let latestAreaLines: ReadonlyArray<typeof Line.Type> | null = null
      let latestStopPanel: { readonly key: string; readonly value: ServerStopPayload | null } | null = null
      let latestTripPanel: { readonly key: string; readonly value: ServerTripPayload | null } | null = null
      let listedAlerts: ReadonlyArray<ListedAlert> = []
      let shownAlerts = "[]"
      const emitAlerts = () => {
        const view = map.getBounds()
        const alerts = listedAlerts
          .filter(({ bounds: [west, south, east, north] }) =>
            west <= view.getEast() && east >= view.getWest() && south <= view.getNorth() && north >= view.getSouth()
          )
          .map(({ bounds: _, ...alert }) => alert)
        const shown = JSON.stringify(alerts)
        if (shown === shownAlerts) return
        shownAlerts = shown
        Queue.offerUnsafe(queue, { _tag: "ChangedAlerts", alerts })
      }
      const knownStopPositions = new Map<string, { readonly name: string; readonly position: readonly [number, number] }>()
      const vehicleInfos = new Map<number, VehicleInfo>()
      let sentWanted = ""
      let wantedTiles = new Set<string>()
      let wantedOverviewTiles: Array<string> = []
      let wantedOverviewTier: "regional" | "wide" = "regional"
      let wantedVehicleIds: Array<string> = []
      let sendWanted: ((line: string) => void) | null = null
      let activeTransport: WebTransport | null = null

      interface DebugBucket {
        slot: number
        detailBytes: number
        detailPackets: number
        detailRecords: number
        regionalBytes: number
        regionalPackets: number
        regionalRecords: number
        wideBytes: number
        widePackets: number
        wideRecords: number
        streamBytes: number
        streamMessages: number
        maxDrawMs: number
      }
      const makeBucket = (): DebugBucket => ({
        slot: -1,
        detailBytes: 0,
        detailPackets: 0,
        detailRecords: 0,
        regionalBytes: 0,
        regionalPackets: 0,
        regionalRecords: 0,
        wideBytes: 0,
        widePackets: 0,
        wideRecords: 0,
        streamBytes: 0,
        streamMessages: 0,
        maxDrawMs: 0
      })
      const debugBuckets: Array<DebugBucket> = Array.from({ length: DEBUG_BUCKETS }, makeBucket)
      let debugStartedAt = performance.now()
      let sessionBytes = 0
      let connectionState: "connecting" | "connected" = "connecting"
      let connectCount = 0
      let drawnVehicleCount = 0

      const bucketAt = (now: number) => {
        const slot = Math.floor(now / DEBUG_BUCKET_MS)
        const bucket = debugBuckets[slot % DEBUG_BUCKETS]!
        if (bucket.slot !== slot) {
          bucket.slot = slot
          bucket.detailBytes = 0
          bucket.detailPackets = 0
          bucket.detailRecords = 0
          bucket.regionalBytes = 0
          bucket.regionalPackets = 0
          bucket.regionalRecords = 0
          bucket.wideBytes = 0
          bucket.widePackets = 0
          bucket.wideRecords = 0
          bucket.streamBytes = 0
          bucket.streamMessages = 0
          bucket.maxDrawMs = 0
        }
        return bucket
      }

      const resetDebugStats = () => {
        debugStartedAt = performance.now()
        sessionBytes = 0
        for (const bucket of debugBuckets) bucket.slot = -1
      }

      let lastDebugTilesKey = ""
      const updateDebugTiles = () => {
        const isShowing = filters.isDebugOpen && filters.isShowingDebugTiles
        const key = isShowing ? `${wantedOverviewTier}|${wantedOverviewTiles.join(",")}|${[...wantedTiles].join(",")}` : ""
        if (key === lastDebugTilesKey) return
        lastDebugTilesKey = key
        const features = isShowing
          ? [
            ...wantedOverviewTiles.flatMap((tile) => {
              const feature = tileBoundsFeature(tile, wantedOverviewTier)
              return feature === null ? [] : [feature]
            }),
            ...[...wantedTiles].flatMap((tile) => {
              const feature = tileBoundsFeature(tile, "detail")
              return feature === null ? [] : [feature]
            })
          ]
          : []
        map.getSource<GeoJSONSource>("debug-tiles")?.setData({ type: "FeatureCollection", features })
      }

      const emitDebug = () => {
        if (!filters.isDebugOpen) return
        const now = performance.now()
        const currentSlot = Math.floor(now / DEBUG_BUCKET_MS)
        const minSlot = currentSlot - (DEBUG_BUCKETS - 1)
        let detailBytes = 0
        let detailPackets = 0
        let detailRecords = 0
        let regionalBytes = 0
        let regionalPackets = 0
        let regionalRecords = 0
        let wideBytes = 0
        let widePackets = 0
        let wideRecords = 0
        let streamBytes = 0
        let streamMessages = 0
        let maxDrawMs = 0
        for (const bucket of debugBuckets) {
          if (bucket.slot < minSlot || bucket.slot > currentSlot) continue
          detailBytes += bucket.detailBytes
          detailPackets += bucket.detailPackets
          detailRecords += bucket.detailRecords
          regionalBytes += bucket.regionalBytes
          regionalPackets += bucket.regionalPackets
          regionalRecords += bucket.regionalRecords
          wideBytes += bucket.wideBytes
          widePackets += bucket.widePackets
          wideRecords += bucket.wideRecords
          streamBytes += bucket.streamBytes
          streamMessages += bucket.streamMessages
          if (bucket.maxDrawMs > maxDrawMs) maxDrawMs = bucket.maxDrawMs
        }
        const elapsedSeconds = Math.min(DEBUG_WINDOW_MS, Math.max(DEBUG_BUCKET_MS, now - debugStartedAt)) / 1000
        const center = map.getCenter()
        Queue.offerUnsafe(queue, {
          _tag: "ChangedDebug",
          debug: {
            connection: connectionState,
            connectCount,
            zoom: map.getZoom(),
            lat: center.lat,
            lon: center.lng,
            overviewTier: wantedOverviewTier,
            detailTiles: [...wantedTiles].sort(),
            overviewTiles: [...wantedOverviewTiles].sort(),
            wantedTrips: filters.panel?.kind === "trip" ? [filters.panel.id] : [],
            wantedVehicles: [...wantedVehicleIds],
            totalBytesPerSec: (detailBytes + regionalBytes + wideBytes + streamBytes) / elapsedSeconds,
            detailBytesPerSec: detailBytes / elapsedSeconds,
            detailPacketsPerSec: detailPackets / elapsedSeconds,
            detailRecordsPerSec: detailRecords / elapsedSeconds,
            regionalBytesPerSec: regionalBytes / elapsedSeconds,
            regionalPacketsPerSec: regionalPackets / elapsedSeconds,
            regionalRecordsPerSec: regionalRecords / elapsedSeconds,
            wideBytesPerSec: wideBytes / elapsedSeconds,
            widePacketsPerSec: widePackets / elapsedSeconds,
            wideRecordsPerSec: wideRecords / elapsedSeconds,
            streamBytesPerSec: streamBytes / elapsedSeconds,
            streamMessagesPerSec: streamMessages / elapsedSeconds,
            sessionBytes,
            sessionSeconds: Math.max(0, (now - debugStartedAt) / 1000),
            trackedVehicles: vehicles.size,
            drawnVehicles: drawnVehicleCount,
            knownVehicles: vehicleInfos.size,
            liveTrips: latestAreaLines?.length ?? 0,
            cachedShapes: shapes.size,
            cachedStopTiles: stopTiles.size,
            drawMs: maxDrawMs
          }
        })
      }

      const updateWanted = () => {
        const bounds = map.getBounds()
        const zoom = map.getZoom()
        const west = bounds.getWest()
        const south = bounds.getSouth()
        const east = bounds.getEast()
        const north = bounds.getNorth()
        const cosLat = Math.max(0.1, Math.cos((south + north) / 2 * Math.PI / 180))
        const detailPadLon = Math.max((east - west) * OFFSCREEN_MARGIN, DETAIL_MIN_PAD_METERS / (METERS_PER_DEGREE * cosLat))
        const detailPadLat = Math.max((north - south) * OFFSCREEN_MARGIN, DETAIL_MIN_PAD_METERS / METERS_PER_DEGREE)
        const tiles = zoom >= DETAIL_MIN_ZOOM
          ? tileKeys(west - detailPadLon, south - detailPadLat, east + detailPadLon, north + detailPadLat, DETAIL_TILE_ZOOM, 0)
          : []
        const isRegional = zoom >= REGIONAL_OVERVIEW_MIN_ZOOM
        let overview: Array<string>
        if (zoom >= REGIONAL_OVERVIEW_MAX_ZOOM) {
          overview = []
        } else if (isRegional) {
          const radius = zoom >= 10 ? REGIONAL_OVERVIEW_MID_RADIUS_METERS : REGIONAL_OVERVIEW_RADIUS_METERS
          overview = regionalOverviewTiles(west, south, east, north, radius)
        } else {
          const wide = tileKeys(west, south, east, north, WIDE_OVERVIEW_ZOOM, 0)
          overview = wide.length > WIDE_WILDCARD_THRESHOLD ? [WIDE_WILDCARD] : wide
        }
        const wantedVehicles = new Set<string>()
        if (filters.panel?.kind === "vehicle") wantedVehicles.add(filters.panel.id)
        if (
          filters.panel !== null &&
          latestTripPanel !== null &&
          latestTripPanel.key === filters.panel.key &&
          latestTripPanel.value?.vehicle != null
        ) {
          wantedVehicles.add(latestTripPanel.value.vehicle)
        }
        if (
          filters.focusId !== null &&
          filters.panel?.kind !== "stop" &&
          !knownStopPositions.has(filters.focusId) &&
          !trackedStops.has(filters.focusId)
        ) {
          wantedVehicles.add(filters.focusId)
        }
        const sortedVehicles = [...wantedVehicles].sort()
        const panel = filters.panel !== null
          ? { kind: filters.panel.kind, id: filters.panel.id, key: filters.panel.key }
          : filters.isShowingArea && areaForSheet !== null
          ? {
            kind: "area" as const,
            lon: areaForSheet.lon,
            lat: areaForSheet.lat,
            radius: areaForSheet.radius,
            modes: filters.modes
          }
          : null
        wantedTiles = new Set(tiles)
        wantedOverviewTiles = overview
        wantedOverviewTier = isRegional ? "regional" : "wide"
        wantedVehicleIds = sortedVehicles
        updateDebugTiles()
        if (sendWanted === null) return
        const line = JSON.stringify({ tiles, overview, vehicles: sortedVehicles, panel })
        if (line === sentWanted) return
        sentWanted = line
        sendWanted(line)
      }

      const trackStop = (stop: Stop, placeName: string, platform: string): TrackedStop => ({
        offset: [0, 0],
        bundleKey: "",
        bundleIndex: 0,
        slideFrom: [0, 0],
        slideStartedAt: 0,
        stop,
        wx: worldX(stop.lon),
        wy: worldY(stop.lat),
        place: stop.place,
        placeName,
        platform
      })

      const updateSpecialStops = () => {
        const selectedId = filters.selectedId
        let hasSelectedPlaceMembers = false
        if (selectedId !== null && selectedId.startsWith("place:") && !hubStops.has(selectedId)) {
          for (const s of trackedStops.values()) {
            if (s.place === selectedId) {
              hasSelectedPlaceMembers = true
              break
            }
          }
        }
        specialStops = [...knownStopPositions].flatMap(([id, { name, position }]) => {
          const isSpecial = routeStops.has(id) || passedStops.has(id) || id === selectedId
          if (!isSpecial || trackedStops.has(id) || hubStops.has(id)) return []
          if (id.startsWith("place:") && (id !== selectedId || hasSelectedPlaceMembers)) return []
          return [trackStop({ id, name, code: "", lon: position[0], lat: position[1], place: id }, name, "")]
        })
        stopsVersion++
      }

      const pendingStopTiles: Array<{ readonly key: string; readonly cacheKey: string; readonly url: string; readonly isStops: boolean; readonly tileZoom: number }> = []
      let inFlightStopTiles = 0
      const drainStopTileQueue = () => {
        if (disposed) return
        while (inFlightStopTiles < MAX_INFLIGHT_STOP_TILES && pendingStopTiles.length > 0) {
          const next = pendingStopTiles.shift()!
          const { key, cacheKey, url, isStops, tileZoom } = next
          const zoom = map.getZoom()
          const currentIsStops = zoom >= STOP_MIN_ZOOM
          const currentTileZoom = currentIsStops ? STOP_TILE_ZOOM : zoom >= FAINT_STOP_MIN_ZOOM ? Math.floor(zoom) : null
          const bounds = map.getBounds()
          const visible = currentIsStops === isStops && currentTileZoom === tileZoom
            ? tileKeys(bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth(), tileZoom, isGestureActive() ? 0 : 1)
            : []
          if (!visible.includes(key)) {
            stopTiles.delete(cacheKey)
            continue
          }
          inFlightStopTiles++
          const loaded = fetch(url, { signal: fetchAbort.signal }).then((response) => {
            if (!response.ok) throw new Error(`tile ${cacheKey}: ${response.status}`)
            return response
          })
          const done = isStops
            ? loaded
              .then((response) => response.json() as Promise<StopTile>)
              .then(({ stops, places }) => {
                if (disposed) return
                const placeNames = new Map(places.map((place) => [place.id, place.name]))
                const tileStops: Array<TrackedStop> = []
                const tileHubs: Array<TrackedStop> = []
                for (const { id, name, lon, lat, isHub, expandZoom, mode, modes } of places) {
                  if (!isHub) continue
                  if (expandZoom !== undefined) hubExpandZoom.set(id, expandZoom)
                  if (modes !== undefined && modes.length > 1) hubModes.set(id, modes)
                  let hub = hubStops.get(id)
                  if (hub === undefined) {
                    hub = trackStop({ id, name, code: "", lon, lat, place: id, ...(mode === undefined ? {} : { mode }) }, name, "")
                    hubStops.set(id, hub)
                  }
                  tileHubs.push(hub)
                }
                for (const stop of stops) {
                  let tracked = trackedStops.get(stop.id)
                  if (tracked === undefined) {
                    tracked = trackStop(stop, placeNames.get(stop.place) ?? stop.name, stop.platform ?? "")
                    trackedStops.set(stop.id, tracked)
                  }
                  tileStops.push(tracked)
                }
                stopTileEntries.set(key, { stops: tileStops, hubs: tileHubs })
                evictTilesIfNeeded()
                updateSpecialStops()
              })
              .catch(() => stopTiles.delete(cacheKey))
            : loaded
              .then((response) => response.arrayBuffer())
              .then((buffer) => {
                if (disposed) return
                const values = new Float32Array(buffer)
                const count = values.length >>> 1
                const dots = new Float32Array(count * 4)
                for (let i = 0; i < count; i++) {
                  const lon = values[i * 2]!
                  const lat = values[i * 2 + 1]!
                  dots[i * 4] = lon
                  dots[i * 4 + 1] = lat
                  dots[i * 4 + 2] = worldX(lon)
                  dots[i * 4 + 3] = worldY(lat)
                }
                dotTiles.set(key, dots)
                evictTilesIfNeeded()
                stopsVersion++
              })
              .catch(() => stopTiles.delete(cacheKey))
          done.finally(() => {
            inFlightStopTiles--
            drainStopTileQueue()
          })
        }
      }

      const loadStopTiles = () => {
        const zoom = map.getZoom()
        const isStops = zoom >= STOP_MIN_ZOOM
        const tileZoom = isStops ? STOP_TILE_ZOOM : zoom >= FAINT_STOP_MIN_ZOOM ? Math.floor(zoom) : null
        if (tileZoom === null) return
        const bounds = map.getBounds()
        const margin = isGestureActive() ? 0 : 1
        for (const key of tileKeys(bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth(), tileZoom, margin)) {
          const cacheKey = isStops ? `stops:${key}` : `dots:${key}`
          if (stopTiles.has(cacheKey)) continue
          stopTiles.add(cacheKey)
          const url = isStops
            ? `/api/tiles/stops/${key.slice(key.indexOf("/") + 1)}`
            : `/api/tiles/${key}`
          pendingStopTiles.push({ key, cacheKey, url, isStops, tileZoom })
        }
        drainStopTileQueue()
      }

      const emitAreaPanel = (lines: ReadonlyArray<typeof Line.Type>) => {
        Queue.offerUnsafe(queue, {
          _tag: "ChangedArea",
          area: { lines, now: Date.now() }
        })
      }

      const emitStopPanel = (key: string, value: ServerStopPayload | null) => {
        Queue.offerUnsafe(queue, {
          _tag: "ChangedStopPanel",
          panel: {
            key,
            value: value === null ? null : {
              name: value.name,
              platform: value.platform,
              code: value.code,
              heading: value.heading,
              place: value.place,
              stops: value.stops,
              departures: value.departures,
              alerts: value.alerts
            },
            now: Date.now()
          }
        })
      }

      const emitTripPanel = (key: string, value: ServerTripPayload | null) => {
        Queue.offerUnsafe(queue, {
          _tag: "ChangedTripPanel",
          panel: {
            key,
            value: value === null ? null : {
              route: value.route,
              mode: value.mode,
              vehicle: value.vehicle,
              shape: value.shape,
              headsign: value.headsign,
              isCanceled: value.isCanceled,
              stops: value.stops.map(({ position: _, ...rest }) => rest),
              alerts: value.alerts
            },
            now: Date.now()
          }
        })
      }

      let reportedAt = 0
      let pendingReport: ReturnType<typeof setTimeout> | undefined
      let pendingSheetUpdate: ReturnType<typeof setTimeout> | undefined
      const currentArea = (): Circle => {
        const center = map.getCenter()
        const metersPerPixel = EARTH_CIRCUMFERENCE_METERS * Math.cos(center.lat * Math.PI / 180) /
          (TILE_SIZE * 2 ** map.getZoom())
        return {
          lon: center.lng,
          lat: center.lat,
          radius: Math.min(MAX_AREA_RADIUS, Math.max(MIN_AREA_RADIUS, metersPerPixel * AREA_RADIUS_PIXELS))
        }
      }
      const flushSheetUpdate = (area: Circle) => {
        areaForSheet = area
        updateWanted()
      }
      const reportArea = (shouldUpdateSheet: boolean, delaySheetMs = 0) => {
        clearTimeout(pendingReport)
        reportedAt = performance.now()
        loadStopTiles()
        if (shouldUpdateSheet) {
          const area = currentArea()
          clearTimeout(pendingSheetUpdate)
          if (delaySheetMs > 0) {
            pendingSheetUpdate = setTimeout(() => {
              if (!isGestureActive()) flushSheetUpdate(area)
            }, delaySheetMs)
          } else {
            flushSheetUpdate(area)
          }
        }
        updateWanted()
      }
      fitPadding()
      reportArea(true)
      map.on("resize", fitPadding)
      onGestureEnd = () => {
        if (!isGestureActive()) reportArea(true)
      }
      map.on("movestart", () => {
        clearTimeout(pendingSheetUpdate)
      })
      map.on("move", () => {
        clearTimeout(pendingReport)
        pendingReport = setTimeout(() => reportArea(!isGestureActive()), Math.max(0, reportedAt + AREA_REPORT_MS - performance.now()))
      })
      map.on("moveend", () => {
        emitAlerts()
        if (isGestureActive()) {
          clearTimeout(pendingReport)
          pendingReport = setTimeout(() => reportArea(!isGestureActive()), Math.max(0, reportedAt + AREA_REPORT_MS - performance.now()))
          return
        }
        reportArea(true, 120)
      })
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          clearTimeout(pendingReport)
          clearTimeout(pendingSheetUpdate)
        })
      )
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          setInterval(() => {
            if (isGestureActive() || connectionState !== "connected") return
            const panel = filters.panel
            if (panel === null) {
              if (filters.isShowingArea && latestAreaLines !== null) emitAreaPanel(latestAreaLines)
            } else if (panel.kind === "stop") {
              if (latestStopPanel !== null && latestStopPanel.key === panel.key) {
                emitStopPanel(latestStopPanel.key, latestStopPanel.value)
              }
            }
          }, CLOCK_TICK_MS)
        ),
        (timer) => Effect.sync(() => clearInterval(timer))
      )
      yield* Effect.acquireRelease(
        Effect.sync(() => setInterval(emitDebug, DEBUG_REPORT_MS)),
        (timer) => Effect.sync(() => clearInterval(timer))
      )

      let shownVehicle: SelectedVehicle | null = null
      const showSelected = (vehicle: Vehicle | null) => {
        if (vehicle === null) {
          if (shownVehicle === null) return
          shownVehicle = null
          Queue.offerUnsafe(queue, { _tag: "ChangedVehicle", vehicle: null })
          return
        }
        const speed = speedKmh(vehicle)
        const isOffRoute = vehicle.status === "offRoute"
        const isEnded = vehicle.status === "ended"
        const isShown = shownVehicle?.id === vehicle.id && shownVehicle.route === vehicle.route &&
          shownVehicle.mode === vehicle.mode && shownVehicle.speed === speed &&
          shownVehicle.isOffRoute === isOffRoute && shownVehicle.isEnded === isEnded
        if (isShown) return
        shownVehicle = { id: vehicle.id, route: vehicle.route, mode: vehicle.mode, speed, isOffRoute, isEnded }
        Queue.offerUnsafe(queue, { _tag: "ChangedVehicle", vehicle: shownVehicle })
      }

      interface PendingShape {
        readonly key: string
        readonly lon: number | null
        readonly lat: number | null
        readonly priority: boolean
      }
      const pendingShapes: Array<PendingShape> = []
      let inFlightShapeBatches = 0
      const fetchShapeBatch = async (transport: WebTransport, batchKeys: ReadonlyArray<string>) => {
        const stream = await transport.createBidirectionalStream()
        const writer = stream.writable.getWriter()
        await writer.write(textEncoder.encode(batchKeys.join("\n")))
        await writer.close()
        const reader = stream.readable.getReader()
        const chunks: Array<Uint8Array> = []
        let totalLength = 0
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          chunks.push(value)
          totalLength += value.byteLength
        }
        bucketAt(performance.now()).streamBytes += totalLength
        sessionBytes += totalLength
        const merged = new Uint8Array(totalLength)
        let offset = 0
        for (const chunk of chunks) {
          merged.set(chunk, offset)
          offset += chunk.byteLength
        }
        const view = new DataView(merged.buffer, merged.byteOffset, merged.byteLength)
        const returned = new Set<string>()
        let pos = 0
        while (pos + 2 <= merged.byteLength) {
          const keyLen = view.getUint16(pos, true)
          pos += 2
          if (pos + keyLen + 4 > merged.byteLength) break
          const key = textDecoder.decode(merged.subarray(pos, pos + keyLen))
          pos += keyLen
          const dataLen = view.getUint32(pos, true)
          pos += 4
          if (pos + dataLen > merged.byteLength) break
          try {
            shapes.set(key, decodeDeltaShape(merged, pos, pos + dataLen))
            returned.add(key)
          } catch {
            shapes.set(key, "missing")
          }
          pos += dataLen
        }
        for (const key of batchKeys) {
          if (!returned.has(key)) {
            shapes.set(key, "missing")
            priorityShapes.delete(key)
          }
        }
        evictShapesIfNeeded()
      }
      const drainShapeQueue = () => {
        if (disposed) return
        const transport = activeTransport
        if (transport === null) return
        while (inFlightShapeBatches < MAX_INFLIGHT_SHAPE_BATCHES && pendingShapes.length > 0) {
          const batchKeys: Array<string> = []
          const zoom = map.getZoom()
          const b = map.getBounds()
          const lm = (b.getEast() - b.getWest()) * OFFSCREEN_MARGIN
          const tm = (b.getNorth() - b.getSouth()) * OFFSCREEN_MARGIN
          const minLon = b.getWest() - lm
          const maxLon = b.getEast() + lm
          const minLat = b.getSouth() - tm
          const maxLat = b.getNorth() + tm
          while (batchKeys.length < MAX_SHAPE_BATCH && pendingShapes.length > 0) {
            const item = pendingShapes.shift()!
            const isPriority = item.priority || priorityShapes.has(item.key)
            if (!isPriority) {
              if (zoom < SHAPE_MIN_ZOOM) {
                if (shapes.get(item.key) === "loading") shapes.delete(item.key)
                continue
              }
              if (
                item.lon !== null &&
                item.lat !== null &&
                (item.lon < minLon || item.lon > maxLon || item.lat < minLat || item.lat > maxLat)
              ) {
                if (shapes.get(item.key) === "loading") shapes.delete(item.key)
                continue
              }
            }
            if (shapes.get(item.key) !== "loading") continue
            batchKeys.push(item.key)
          }
          if (batchKeys.length === 0) continue
          inFlightShapeBatches++
          fetchShapeBatch(transport, batchKeys)
            .catch(() => {
              const retryPriority: Array<string> = []
              for (const key of batchKeys) {
                if (shapes.get(key) === "loading") shapes.delete(key)
                if (priorityShapes.has(key)) retryPriority.push(key)
              }
              if (retryPriority.length > 0) loadShapes(retryPriority)
            })
            .finally(() => {
              inFlightShapeBatches--
              drainShapeQueue()
            })
        }
      }
      const loadShapes = (keys: ReadonlyArray<string>) => {
        for (const key of keys) {
          priorityShapes.add(key)
          const current = shapes.get(key)
          if (current !== undefined && current !== "missing") continue
          shapes.set(key, "loading")
          pendingShapes.unshift({ key, lon: null, lat: null, priority: true })
        }
        drainShapeQueue()
      }
      const queueShapes = (items: ReadonlyArray<PendingShape>) => {
        for (let i = 0; i < items.length; i++) {
          const item = items[i]!
          if (item.priority) {
            priorityShapes.add(item.key)
            pendingShapes.unshift(item)
          } else {
            pendingShapes.push(item)
          }
        }
        drainShapeQueue()
      }

      let lastRouteStopsKey = args.routeStopIds.join(",")
      let lastPassedStopsKey = args.passedStopIds.join(",")
      let lastSelectedId = args.selectedId
      yield* Stream.runForEach(changes, (latest) =>
        Effect.suspend(() => {
          if (latest.locateCount !== filters.locateCount && "geolocation" in navigator) {
            isLocating = true
            watchLocation()
            moveToLocation()
          }
          if (latest.resetNorthCount !== filters.resetNorthCount) {
            map.resetNorth({ duration: 300 })
          }
          if (latest.isFollowing && !filters.isFollowing && latest.selectedId !== null) {
            followLocked = false
            const minZ = focusMinZoom()
            followTargetZoom = map.getZoom() < minZ ? minZ : null
            map.stop()
          } else if (!latest.isFollowing) {
            followLocked = false
            followTargetZoom = null
          }
          const isAreaChanging = latest.isShowingArea && (
            !filters.isShowingArea || latest.modes.join() !== filters.modes.join()
          )
          const isAreaVisibilityChanging = latest.isShowingArea !== filters.isShowingArea
          const isPanelChanging = latest.panel?.key !== filters.panel?.key
          const isFocusChanging = latest.focusId !== filters.focusId
          const isDebugChanging = latest.isDebugOpen !== filters.isDebugOpen ||
            latest.isShowingDebugTiles !== filters.isShowingDebugTiles
          const isDebugReset = latest.debugResetCount !== filters.debugResetCount
          const debugJump = latest.debugJump !== null && latest.debugJump.count !== filters.debugJump?.count
            ? latest.debugJump.place
            : null
          filters = latest
          if (isDebugReset) resetDebugStats()
          if (debugJump === DEBUG_FINLAND) {
            map.fitBounds(FINLAND_BOUNDS, { duration: 0 })
          } else if (debugJump !== null) {
            const center = DEBUG_PLACES[debugJump]
            if (center !== undefined) map.jumpTo({ center: [center[0], center[1]], zoom: DEBUG_PLACE_ZOOM })
          }
          if (isAreaChanging && (areaForSheet === null || !isGestureActive())) areaForSheet = currentArea()
          if (isAreaChanging || isPanelChanging || isFocusChanging || isAreaVisibilityChanging) updateWanted()
          if (isDebugChanging) updateDebugTiles()
          if (isDebugChanging || isDebugReset) emitDebug()
          const routeStopsKey = latest.routeStopIds.join(",")
          const passedStopsKey = latest.passedStopIds.join(",")
          if (
            routeStopsKey !== lastRouteStopsKey ||
            passedStopsKey !== lastPassedStopsKey ||
            latest.selectedId !== lastSelectedId ||
            isPanelChanging
          ) {
            lastRouteStopsKey = routeStopsKey
            lastPassedStopsKey = passedStopsKey
            lastSelectedId = latest.selectedId
            routeStops = new Set(latest.routeStopIds)
            passedStops = new Set(latest.passedStopIds)
            updateSpecialStops()
          }
          const selected = latest.selectedId === null ? undefined : vehicles.get(latest.selectedId)
          if (selected !== undefined) showSelected(selected.vehicle)
          else if (latest.selectedId === null) showSelected(null)
          const tripShape = latest.tripRoute?.shape
          if (tripShape === undefined) return Effect.void
          loadShapes([tripShape])
          return Effect.void
        })).pipe(Effect.forkScoped)

      const vehicleUpdates = Stream.unwrap(
        Effect.gen(function*() {
          const { port, certificateHash } = yield* Effect.tryPromise(() =>
            fetch("/api/webtransport", { signal: fetchAbort.signal }).then((response) =>
              response.json() as Promise<{ readonly port: number; readonly certificateHash: Array<number> }>
            )
          )
          const transport = yield* Effect.acquireRelease(
            Effect.sync(() =>
              new WebTransport(`https://${location.hostname}:${port}`, {
                serverCertificateHashes: [{ algorithm: "sha-256", value: new Uint8Array(certificateHash) }]
              })
            ),
            (transport) =>
              Effect.sync(() => {
                if (activeTransport === transport) activeTransport = null
                sendWanted = null
                connectionState = "connecting"
                transport.close()
              })
          )
          yield* Effect.tryPromise(() => transport.ready)
          const liveStream = yield* Effect.tryPromise(() => transport.createBidirectionalStream())
          const writer = liveStream.writable.getWriter()
          activeTransport = transport
          connectionState = "connected"
          connectCount++
          vehicleInfos.clear()
          for (const [k, v] of shapes) {
            if (v === "missing") shapes.delete(k)
          }
          sentWanted = ""
          sendWanted = (line) => {
            writer.write(textEncoder.encode(line + "\n")).catch(() => {})
          }
          updateWanted()
          if (filters.tripRoute?.shape !== undefined) loadShapes([filters.tripRoute.shape])
          drainShapeQueue()

          const learnVehicleInfos = (infos: VehicleInfoMessage["vehicles"]) => {
            for (const [number, id, mode, route, shape, _trip, status] of infos) {
              vehicleInfos.set(number, { id, mode, route, shape, status })
              const existing = vehicles.get(id)
              if (existing !== undefined) {
                existing.vehicle = { ...existing.vehicle, mode, route, shape, status }
                if (id === filters.selectedId) showSelected(existing.vehicle)
              }
            }
          }

          const liveUpdates = Stream.fromReadableStream({
            evaluate: () => liveStream.readable as ReadableStream<Uint8Array>,
            onError: (error) => error
          }).pipe(
            Stream.tap((chunk) =>
              Effect.sync(() => {
                bucketAt(performance.now()).streamBytes += chunk.byteLength
                sessionBytes += chunk.byteLength
              })
            ),
            Stream.decodeText,
            Stream.splitLines,
            Stream.mapEffect((line) =>
              Effect.try(() => {
                if (line.length === 0) return null as Uint8Array | null
                bucketAt(performance.now()).streamMessages++
                const message = JSON.parse(line) as LiveMessage
                if ("vehicles" in message) {
                  learnVehicleInfos(message.vehicles)
                  return null
                }
                if ("alerts" in message) {
                  listedAlerts = message.alerts
                  emitAlerts()
                  return null
                }
                const panel = message.panel
                if (panel.kind === "area") {
                  if (!filters.isShowingArea) return null
                  latestAreaLines = panel.lines
                  emitAreaPanel(panel.lines)
                  return null
                }
                if (panel.kind === "stop") {
                  if (filters.panel?.kind !== "stop" || filters.panel.key !== panel.key) return null
                  latestStopPanel = { key: panel.key, value: panel.value }
                  if (panel.value !== null) {
                    rememberStopPosition(filters.panel.id, panel.value.name, panel.value.position)
                    updateSpecialStops()
                  }
                  emitStopPanel(panel.key, panel.value)
                  return null
                }
                if (filters.panel === null || filters.panel.kind === "stop" || filters.panel.key !== panel.key) {
                  return null
                }
                const prevTripVehicle = latestTripPanel?.key === panel.key ? latestTripPanel.value?.vehicle ?? null : null
                latestTripPanel = { key: panel.key, value: panel.value }
                const nextTripVehicle = panel.value?.vehicle ?? null
                if (panel.value !== null) {
                  for (const stop of panel.value.stops) {
                    rememberStopPosition(stop.id, stop.name, stop.position)
                  }
                  updateSpecialStops()
                  if (panel.value.shape !== null) loadShapes([panel.value.shape])
                }
                if (nextTripVehicle !== prevTripVehicle) updateWanted()
                emitTripPanel(panel.key, panel.value)
                return null
              })
            )
          )
          const datagrams = Stream.fromReadableStream({
            evaluate: () => transport.datagrams.readable as ReadableStream<Uint8Array>,
            onError: (error) => error
          })
          const overviewRounds = Stream.fromReadableStream({
            evaluate: () => transport.incomingUnidirectionalStreams,
            onError: (error) => error
          }).pipe(
            Stream.mapEffect((stream) =>
              Effect.tryPromise(async () => {
                const bytes = new Uint8Array(await new Response(stream).arrayBuffer())
                const lineEnd = bytes.indexOf(10)
                const message = JSON.parse(textDecoder.decode(bytes.subarray(0, lineEnd))) as VehicleInfoMessage
                learnVehicleInfos(message.vehicles)
                return bytes.subarray(lineEnd + 1)
              })
            )
          )
          const binary = Stream.merge(datagrams, overviewRounds, { haltStrategy: "either" })
          return Stream.merge(binary, liveUpdates, { haltStrategy: "either" }).pipe(
            Stream.filter((item): item is Uint8Array => item !== null),
            Stream.concat(Stream.fail(new Error("webtransport stream closed")))
          )
        })
      ).pipe(Stream.retry(Schedule.spaced("2 seconds")))

      yield* Stream.runForEach(vehicleUpdates, (bytes) =>
        Effect.sync(() => {
          const now = performance.now()
          const size = bytes.byteLength
          if (size <= 1) return
          const view = new DataView(bytes.buffer, bytes.byteOffset, size)
          const kind = bytes[0]!
          if (kind !== DETAIL_KIND && kind !== OVERVIEW_KIND && kind !== WIDE_OVERVIEW_KIND) return
          const isDetail = kind === DETAIL_KIND
          const stride = isDetail ? 37 : 24
          const forgetAfterMs = kind === WIDE_OVERVIEW_KIND ? WIDE_FORGET_AFTER_MS : FORGET_AFTER_MS
          let offset = 1
          let recordCount = 0

          while (offset + stride <= size) {
            const number = view.getUint32(offset, true)
            const info = vehicleInfos.get(number)
            if (isDetail) {
              if (info === undefined) {
                offset += 37
                continue
              }
              const vehicleForgetMs = info.mode === "train" ? TRAIN_FORGET_AFTER_MS : forgetAfterMs
              recordCount++
              const flags = bytes[offset + 4]!
              const lat = view.getInt32(offset + 5, true) / 1e7
              const lon = view.getInt32(offset + 9, true) / 1e7
              const time = view.getUint32(offset + 13, true)
              const rawSpeed = view.getFloat32(offset + 17, true)
              const rawHeading = view.getFloat32(offset + 21, true)
              const rawAcceleration = view.getFloat32(offset + 25, true)
              const rawDistance = view.getFloat32(offset + 29, true)
              const rawStopDistance = view.getFloat32(offset + 33, true)
              offset += 37
              const vehicle: Vehicle = {
                id: info.id,
                mode: info.mode,
                route: info.route,
                status: info.status,
                shape: info.shape,
                lat,
                lon,
                time,
                speed: Number.isNaN(rawSpeed) ? null : rawSpeed,
                heading: Number.isNaN(rawHeading) ? null : rawHeading,
                acceleration: Number.isNaN(rawAcceleration) ? null : rawAcceleration,
                distance: Number.isNaN(rawDistance) ? null : rawDistance,
                stopDistance: Number.isNaN(rawStopDistance) ? null : rawStopDistance,
                isDoorOpen: flags & 1 ? (flags & 2) !== 0 : null,
                isAtStop: flags & 4 ? (flags & 8) !== 0 : null
              }
              if (info.id === filters.selectedId) showSelected(vehicle)
              const tracked = vehicles.get(info.id)
              if (tracked === undefined) {
                const report = toReport(vehicle, undefined)
                vehicles.set(info.id, {
                  vehicle,
                  report,
                  detailAt: now,
                  clockOffset: now - report.time,
                  isAway: true,
                  motion: {
                    lon: report.lon,
                    lat: report.lat,
                    shape: null,
                    distance: 0,
                    lastDistance: NaN,
                    segmentIndex: 0,
                    heldDistance: null,
                    heading: null
                  },
                  ring: 0,
                  shown: 0,
                  seenAt: now,
                  forgetAfterMs: vehicleForgetMs,
                  offset: [0, 0],
                  bundleKey: "",
                  bundleIndex: 0,
                  slideFrom: [0, 0],
                  slideStartedAt: 0
                })
                continue
              }
              tracked.vehicle = vehicle
              tracked.seenAt = now
              tracked.forgetAfterMs = vehicleForgetMs
              tracked.detailAt = now
              if (time * 1000 > tracked.report.time) {
                tracked.report = toReport(vehicle, tracked.report)
                tracked.clockOffset = Math.min(tracked.clockOffset, now - tracked.report.time)
              }
            } else {
              if (info === undefined) {
                offset += 24
                continue
              }
              const vehicleForgetMs = info.mode === "train" ? TRAIN_FORGET_AFTER_MS : forgetAfterMs
              recordCount++
              const time = view.getUint32(offset + 12, true)
              const tracked = vehicles.get(info.id)
              if (tracked !== undefined) {
                if (now - tracked.detailAt < DETAIL_HOLD_MS || time * 1000 < tracked.report.time) {
                  offset += 24
                  continue
                }
                if (time * 1000 === tracked.report.time) {
                  tracked.seenAt = now
                  tracked.forgetAfterMs = vehicleForgetMs
                  offset += 24
                  continue
                }
              }
              const lat = view.getInt32(offset + 4, true) / 1e7
              const lon = view.getInt32(offset + 8, true) / 1e7
              const rawDistance = view.getFloat32(offset + 16, true)
              const rawSpeed = view.getFloat32(offset + 20, true)
              offset += 24
              const vehicle: Vehicle = {
                id: info.id,
                mode: info.mode,
                route: info.route,
                status: info.status,
                shape: info.shape,
                lat,
                lon,
                time,
                speed: Number.isNaN(rawSpeed) ? null : rawSpeed,
                heading: null,
                acceleration: null,
                distance: Number.isNaN(rawDistance) ? null : rawDistance,
                stopDistance: null,
                isDoorOpen: null,
                isAtStop: null
              }
              if (info.id === filters.selectedId) showSelected(vehicle)
              if (tracked === undefined) {
                const report = toReport(vehicle, undefined)
                vehicles.set(info.id, {
                  vehicle,
                  report,
                  detailAt: 0,
                  clockOffset: now - report.time,
                  isAway: true,
                  motion: {
                    lon: report.lon,
                    lat: report.lat,
                    shape: null,
                    distance: 0,
                    lastDistance: NaN,
                    segmentIndex: 0,
                    heldDistance: null,
                    heading: null
                  },
                  ring: 0,
                  shown: 0,
                  seenAt: now,
                  forgetAfterMs: vehicleForgetMs,
                  offset: [0, 0],
                  bundleKey: "",
                  bundleIndex: 0,
                  slideFrom: [0, 0],
                  slideStartedAt: 0
                })
                continue
              }
              tracked.vehicle = vehicle
              tracked.seenAt = now
              tracked.forgetAfterMs = vehicleForgetMs
              if (time * 1000 > tracked.report.time) {
                tracked.report = toReport(vehicle, tracked.report)
                tracked.clockOffset = Math.min(tracked.clockOffset, now - tracked.report.time)
              }
            }
          }

          const bucket = bucketAt(now)
          sessionBytes += size
          if (kind === DETAIL_KIND) {
            bucket.detailBytes += size
            bucket.detailPackets++
            bucket.detailRecords += recordCount
          } else if (kind === WIDE_OVERVIEW_KIND) {
            bucket.wideBytes += size
            bucket.widePackets++
            bucket.wideRecords += recordCount
          } else if (kind === OVERVIEW_KIND) {
            bucket.regionalBytes += size
            bucket.regionalPackets++
            bucket.regionalRecords += recordCount
          }
        })).pipe(Effect.forkScoped)

      const loadedShape = (key: string): Shape | null => {
        const entry = shapes.get(key)
        return entry === undefined || entry === "loading" || entry === "missing" ? null : entry
      }
      const shapeOf = (report: Report) => report.shape === null ? null : loadedShape(report.shape)
      interface CircleHit {
        readonly id: string
        readonly wx: number
        readonly wy: number
        readonly ox: number
        readonly oy: number
      }
      interface PillHit {
        readonly id: string
        readonly wx: number
        readonly wy: number
        readonly ox: number
        readonly oy: number
        readonly halfW: number
        readonly halfH: number
      }
      interface StopHit {
        readonly id: string
        readonly isLabel: boolean
        readonly wx: number
        readonly wy: number
        readonly ox: number
        readonly oy: number
        readonly halfW: number
        readonly halfH: number
      }
      let drawnPills: Array<PillHit> = []
      let drawnCircles: Array<CircleHit> = []
      let drawnStopHits: Array<StopHit> = []
      let drawnFaintDots: Array<readonly [number, number, number, number]> = []

      let drawnRoute: Shape | null = null
      let routeColor = OTHER_COLOR
      let linkedPairs = new Set<string>()
      let staticStopLinked = new Set<string>()
      let stopPlacements: Array<StopPlacement> = []
      let staticStopGroups: ReadonlyArray<ReadonlyArray<StopPlacement>> = []
      let stopAnchorWx = 0
      let stopAnchorWy = 0
      let staticStopPlacementsKey = ""
      let staticStopRenderKey = ""
      let faintStopsKey = ""
      let wasActiveStopSlide = false
      let wasShowingAllStops = false
      let wasShowingFaintStops = false
      let allStopsShownAt = 0
      let faintStopsShownAt = 0
      let shownLocation: (typeof myLocation)[number] | null = null
      let locationAddedAt = 0

      // GPU batches: static batches stay resident on GPU across pans; dynamic batches upload 1 buffer each
      const faintBatch = createRectBatch(256)
      const stopArrowBatch = createArrowBatch(128)
      const stopDotBatch = createRectBatch(128)
      const stopRectBatch = createRectBatch(256)
      const stopCodeBatch = createTextBatch(256)
      const stopNameBatch = createTextBatch(256)
      const locationAccuracyBatch = createRectBatch(4)
      const selectedStopBatch = createRectBatch(4)
      const selectedVehicleBatch = createRectBatch(4)
      const circleBatch = createRectBatch(256)
      const arrowBatch = createArrowBatch(256)
      const pillRectBatch = createRectBatch(128)
      const pillTextBatch = createTextBatch(128)
      const fadingPillRectBatch = createRectBatch(32)
      const fadingPillTextBatch = createTextBatch(32)
      const locationDotBatch = createRectBatch(8)

      const textWidths = new Map<string, number>()
      const measure = document.createElement("canvas").getContext("2d")!
      measure.font = PILL_FONT
      const textWidth = (text: string) => {
        const cached = textWidths.get(text)
        if (cached !== undefined) return cached
        const width = measure.measureText(text).width
        if (textWidths.size >= MAX_TEXT_WIDTHS) textWidths.clear()
        textWidths.set(text, width)
        return width
      }

      map.on("click", (event) => {
        const { x, y } = event.point
        const cam = getCameraView()

        // 1. Exact hits: vehicle pills -> stop/hub markers -> stop/place labels
        let bestVehicleId: string | undefined
        let bestVehicleDist = Infinity
        for (let i = drawnPills.length - 1; i >= 0; i--) {
          const hit = drawnPills[i]!
          const [sx, sy] = projectDelta(hit.wx, hit.wy, cam)
          const dx = Math.max(0, Math.abs(x - (sx + hit.ox)) - hit.halfW)
          const dy = Math.max(0, Math.abs(y - (sy + hit.oy)) - hit.halfH)
          if (dx === 0 && dy === 0) {
            Queue.offerUnsafe(queue, { _tag: "TappedVehicle", id: hit.id })
            return
          }
          const d = Math.hypot(dx, dy)
          if (d <= TAP_RADIUS_PIXELS && d < bestVehicleDist) {
            bestVehicleDist = d
            bestVehicleId = hit.id
          }
        }
        let exactLabelId: string | undefined
        let bestStopId: string | undefined
        let bestStopDist = Infinity
        let bestLabelId: string | undefined
        let bestLabelDist = Infinity
        for (let i = drawnStopHits.length - 1; i >= 0; i--) {
          const hit = drawnStopHits[i]!
          const [sx, sy] = projectDelta(hit.wx, hit.wy, cam)
          const dx = Math.max(0, Math.abs(x - (sx + hit.ox)) - hit.halfW)
          const dy = Math.max(0, Math.abs(y - (sy + hit.oy)) - hit.halfH)
          if (dx === 0 && dy === 0) {
            if (!hit.isLabel) {
              Queue.offerUnsafe(queue, { _tag: "TappedStop", id: hit.id })
              return
            }
            if (exactLabelId === undefined) exactLabelId = hit.id
            continue
          }
          const d = Math.hypot(dx, dy)
          if (d <= TAP_RADIUS_PIXELS) {
            if (!hit.isLabel && d < bestStopDist) {
              bestStopDist = d
              bestStopId = hit.id
            } else if (hit.isLabel && d < bestLabelDist) {
              bestLabelDist = d
              bestLabelId = hit.id
            }
          }
        }
        if (exactLabelId !== undefined) {
          Queue.offerUnsafe(queue, { _tag: "TappedStop", id: exactLabelId })
          return
        }

        // 2. Proximity hits: vehicle pills/circles -> stop/hub markers -> stop/place labels
        if (bestVehicleId === undefined) {
          for (let i = drawnCircles.length - 1; i >= 0; i--) {
            const hit = drawnCircles[i]!
            const [sx, sy] = projectDelta(hit.wx, hit.wy, cam)
            const d = Math.hypot(x - (sx + hit.ox), y - (sy + hit.oy)) - MARKER_RADIUS
            if (d <= TAP_RADIUS_PIXELS && d < bestVehicleDist) {
              bestVehicleDist = d
              bestVehicleId = hit.id
            }
          }
        }
        if (bestVehicleId !== undefined) {
          Queue.offerUnsafe(queue, { _tag: "TappedVehicle", id: bestVehicleId })
          return
        }
        const nearStopId = bestStopId ?? bestLabelId
        if (nearStopId !== undefined) {
          Queue.offerUnsafe(queue, { _tag: "TappedStop", id: nearStopId })
          return
        }

        // 3. Faint stops
        let bestFaint: readonly [number, number] | undefined
        let bestDist = Infinity
        for (let i = 0; i < drawnFaintDots.length; i++) {
          const dot = drawnFaintDots[i]!
          const [sx, sy] = projectDelta(dot[2], dot[3], cam)
          const d = Math.hypot(x - sx, y - sy) - FAINT_STOP_RADIUS
          if (d <= TAP_RADIUS_PIXELS && d < bestDist) {
            bestDist = d
            bestFaint = [dot[0], dot[1]]
          }
        }
        if (bestFaint !== undefined) {
          map.easeTo({ center: [bestFaint[0], bestFaint[1]], zoom: STOP_MIN_ZOOM })
          return
        }
        Queue.offerUnsafe(queue, { _tag: "TappedNothing" })
      })

      yield* Effect.callback<never>(() => {
        let previousFrame = performance.now()
        let lastRenderedAt = 0
        let drawnInMapRender = false

        const doRender = (now: number, fromMapRender: boolean) => {
          if (document.hidden) {
            previousFrame = now
            return
          }
          const zoom = map.getZoom()
          if (!fromMapRender) {
            if (drawnInMapRender) {
              drawnInMapRender = false
              return
            }
            if (isGestureActive() && now - lastMapRenderAt < 100) return
            if (
              zoom < REGIONAL_OVERVIEW_MAX_ZOOM &&
              !wasActiveStopSlide &&
              ping === null &&
              !filters.isFollowing &&
              shownLocation === null &&
              (filters.focusId === null || filters.focusId === focusedId)
            ) {
              const minIntervalMs = zoom >= DETAIL_MIN_ZOOM ? 33 : 66
              if (now - lastRenderedAt < minIntervalMs) return
            }
          } else {
            drawnInMapRender = true
          }
          lastRenderedAt = now
          const drawStartedAt = performance.now()
          const frameSeconds = Math.max(0, now - previousFrame) / 1000
          const isResuming = frameSeconds > RESUME_AFTER_SECONDS
          previousFrame = now

          const resolvePoint = (id: string): [number, number] | null => {
            const v = vehicles.get(id)
            if (v !== undefined) return [v.motion.lon, v.motion.lat]
            const known = knownStopPositions.get(id)?.position
            if (known !== undefined) return [known[0], known[1]]
            const stop = trackedStops.get(id)?.stop ?? hubStops.get(id)?.stop
            return stop === undefined ? null : [stop.lon, stop.lat]
          }

          if (filters.focusId === null) {
            focusedId = null
          } else if (filters.focusId !== focusedId) {
            const center = resolvePoint(filters.focusId)
            if (center !== null) {
              focusedId = filters.focusId
              Queue.offerUnsafe(queue, { _tag: "Focused" })
              const context = filters.focusContextId !== null && filters.focusContextId !== filters.focusId
                ? resolvePoint(filters.focusContextId)
                : null
              const placeOf = (id: string) => id.startsWith("place:") ? id : trackedStops.get(id)?.place ?? id
              const isSamePlace = filters.focusContextId !== null && placeOf(filters.focusId) === placeOf(filters.focusContextId)
              const pairDist = context !== null ? metersBetweenPoints(center, context) : 0
              if (context !== null && !isSamePlace && pairDist >= PAIR_FRAME_MIN_METERS && pairDist <= PAIR_FRAME_MAX_METERS) {
                if (!reducedMotion.matches) ping = { id: filters.focusId, startedAt: now + PING_DELAY_MS }
                const isWide = mapWidth >= WIDE_MIN_WIDTH
                const panelWidth = isWide ? PANEL_WIDTH_PIXELS : 0
                const marginX = Math.max(PAIR_FRAME_MIN_MARGIN, (mapWidth - panelWidth) * PAIR_FRAME_MARGIN_RATIO)
                const marginY = Math.max(PAIR_FRAME_MIN_MARGIN, (mapHeight - padBottom) * PAIR_FRAME_MARGIN_RATIO)
                map.fitBounds(
                  [
                    [Math.min(center[0], context[0]), Math.min(center[1], context[1])],
                    [Math.max(center[0], context[0]), Math.max(center[1], context[1])]
                  ],
                  {
                    padding: {
                      top: marginY,
                      right: marginX,
                      bottom: marginY,
                      left: panelWidth + marginX
                    },
                    maxZoom: Math.max(zoom, focusMinZoom()),
                    duration: 500
                  }
                )
              } else {
                map.easeTo({ center, zoom: Math.max(zoom, focusMinZoom()) })
              }
            }
          }

          if (ping !== null && (ping.id !== filters.selectedId || now > ping.startedAt + PING_MS)) {
            ping = null
          }
          const selectionColors = darkScheme.matches ? DARK_STOP_COLORS : LIGHT_STOP_COLORS
          const [selectionR, selectionG, selectionB] = selectionColors.selectedFill
          const [outlineR, outlineG, outlineB] = selectionColors.outline
          const pushRing = (batch: RectBatch, wx: number, wy: number, ox: number, oy: number, halfW: number, halfH: number, gap: number, alpha: number) => {
            const ringW = halfW + gap + SELECTION_RING_WIDTH
            const ringH = halfH + gap + SELECTION_RING_WIDTH
            const outer = SELECTION_OUTLINE_PIXELS
            pushRect(batch, wx, wy, ox, oy, ringW + outer, ringH + outer, ringH + outer, SELECTION_RING_WIDTH + 2 * outer, 0, 0, 0, 0, outlineR / 255, outlineG / 255, outlineB / 255, alpha)
            pushRect(batch, wx, wy, ox, oy, ringW, ringH, ringH, SELECTION_RING_WIDTH, 0, 0, 0, 0, selectionR / 255, selectionG / 255, selectionB / 255, alpha)
          }
          const pushSelectionRing = (batch: RectBatch, wx: number, wy: number, ox: number, oy: number, halfW: number, halfH: number) => {
            pushRing(batch, wx, wy, ox, oy, halfW, halfH, SELECTION_RING_GAP_PIXELS, 1)
            if (ping === null) return
            const t = (now - ping.startedAt) / PING_MS
            if (t < 0 || t > 1) return
            const grow = PING_GROW_PIXELS * (1 - (1 - t) ** 3)
            pushRing(batch, wx, wy, ox, oy, halfW, halfH, SELECTION_RING_GAP_PIXELS + grow, 1 - t)
          }

          const cam = getCameraView()
          renderer.resize(cam.width, cam.height, cam.dpr)
          const atlasGenStart = renderer.atlasGeneration
          const bounds = map.getBounds()
          const west = bounds.getWest()
          const east = bounds.getEast()
          const south = bounds.getSouth()
          const north = bounds.getNorth()
          const lonMargin = (east - west) * OFFSCREEN_MARGIN
          const latMargin = (north - south) * OFFSCREEN_MARGIN
          const minLon = west - lonMargin
          const maxLon = east + lonMargin
          const minLat = south - latMargin
          const maxLat = north + latMargin
          const isShowingLabels = zoom >= LABEL_MIN_ZOOM
          const bearing = map.getBearing()

          resetRectBatch(circleBatch, cam.centerWx, cam.centerWy)
          resetArrowBatch(arrowBatch, cam.centerWx, cam.centerWy)
          resetRectBatch(pillRectBatch, cam.centerWx, cam.centerWy)
          resetTextBatch(pillTextBatch, cam.centerWx, cam.centerWy)
          resetRectBatch(fadingPillRectBatch, cam.centerWx, cam.centerWy)
          resetTextBatch(fadingPillTextBatch, cam.centerWx, cam.centerWy)
          resetRectBatch(selectedStopBatch, cam.centerWx, cam.centerWy)
          resetRectBatch(selectedVehicleBatch, cam.centerWx, cam.centerWy)

          const nextCircles: Array<CircleHit> = []
          const nextPills: Array<PillHit> = []
          const vehiclePlacements: Array<VehiclePlacement> = []
          const missingShapes: Array<PendingShape> = []
          let selectedRoute: Shape | null = null
          let selectedColor = OTHER_COLOR
          const fadeStep = frameSeconds * 1000 / FADE_MS
          const ringDecay = 1 - Math.exp(-frameSeconds / RING_FADE_SECONDS)
          const activeModes = filters.modes

          for (const [id, tracked] of vehicles) {
            if (now - tracked.seenAt > tracked.forgetAfterMs) {
              vehicles.delete(id)
              if (id === filters.selectedId) showSelected(null)
              continue
            }

            const { report, motion } = tracked
            const { mode, route } = tracked.vehicle
            const isFilteredOut = !activeModes.includes(mode as Mode)
            const isFollowed = id === filters.selectedId || id === filters.focusId
            const isNearScreen = report.lon >= minLon &&
              report.lon <= maxLon &&
              report.lat >= minLat &&
              report.lat <= maxLat
            if (!isFollowed && ((isFilteredOut && tracked.shown === 0) || !isNearScreen)) {
              tracked.isAway = true
              continue
            }

            if (report.shape !== null && !shapes.has(report.shape) && (isFollowed || zoom >= SHAPE_MIN_ZOOM)) {
              shapes.set(report.shape, "loading")
              missingShapes.push({ key: report.shape, lon: report.lon, lat: report.lat, priority: isFollowed })
            }

            const shape = shapeOf(report)
            const plan = planFor(report)
            const predictMs = Math.min(report.maxPredictMs, Math.max(0, now - tracked.clockOffset - report.time))
            step(motion, report, shape, plan, { predictMs, frameSeconds, isResuming: isResuming || tracked.isAway })
            const ringTarget = plan.kind === "stopped" && plan.isAtStop ? 1 : 0
            tracked.ring = tracked.isAway
              ? ringTarget
              : tracked.ring + (ringTarget - tracked.ring) * ringDecay
            tracked.isAway = false
            const isLeaving = isFilteredOut || now - tracked.seenAt > tracked.forgetAfterMs - FADE_MS
            tracked.shown = isLeaving ? Math.max(0, tracked.shown - fadeStep) : Math.min(1, tracked.shown + fadeStep)
            if (tracked.shown === 0) continue

            if (id === filters.selectedId) {
              selectedRoute = shape
              selectedColor = MODE_COLORS[mode] ?? OTHER_COLOR
            }

            const { lon, lat, heading } = motion
            const isOnLine = filters.routeLine !== null && mode === filters.routeLine.mode && route === filters.routeLine.route
            const isPill = route !== "" && (isShowingLabels || isOnLine || id === filters.selectedId)
            const wx = worldX(lon)
            const wy = worldY(lat)

            if (!isPill) {
              slideToZero(tracked, now, isResuming)
              const color = tracked.vehicle.status === "ended" ? ENDED_COLOR : MODE_COLORS[mode] ?? OTHER_COLOR
              const ringWidth = RING_WIDTH + (AT_STOP_RING_WIDTH - RING_WIDTH) * tracked.ring
              const isOffLine = filters.routeLine !== null && !isOnLine
              const opacity = (1 - (1 - tracked.shown) ** 3) * (isOffLine ? OFF_LINE_OPACITY : 1)
              const r = MARKER_RADIUS * (APPEAR_SCALE + (1 - APPEAR_SCALE) * opacity)
              const ox = tracked.offset[0]
              const oy = tracked.offset[1]
              const cr = color[0] / 255
              const cg = color[1] / 255
              const cb = color[2] / 255

              pushRect(circleBatch, wx, wy, ox, oy, r, r, r, ringWidth, cr, cg, cb, opacity, 1, 1, 1, opacity)
              nextCircles.push({ id, wx, wy, ox, oy })

              if (id === filters.selectedId) {
                pushSelectionRing(selectedVehicleBatch, wx, wy, ox, oy, MARKER_RADIUS, MARKER_RADIUS)
              }

              if (heading !== null) {
                const angle = (heading - bearing) * Math.PI / 180
                const eastDir = Math.sin(angle)
                const northDir = Math.cos(angle)
                pushArrow(
                  arrowBatch,
                  wx,
                  wy,
                  ox + eastDir * (MARKER_RADIUS - ARROW_OVERLAP_PIXELS),
                  oy - northDir * (MARKER_RADIUS - ARROW_OVERLAP_PIXELS),
                  angle,
                  MARKER_RADIUS * ARROW_LENGTH_RATIO,
                  cr,
                  cg,
                  cb,
                  opacity
                )
              }
              continue
            }

            if (lon < west || lon > east || lat < south || lat > north) continue
            const [sx, sy] = projectDelta(wx, wy, cam)
            vehiclePlacements.push({
              kind: "vehicle",
              id: `vehicle:${id}`,
              item: tracked,
              wx,
              wy,
              text: route,
              x: sx,
              y: sy,
              halfWidth: route.length <= 1 ? PILL_HALF_HEIGHT : Math.max(PILL_HALF_HEIGHT, textWidth(route) / 2 + PILL_PADDING_X),
              halfHeight: PILL_HALF_HEIGHT
            })
          }

          if (missingShapes.length > 0) queueShapes(missingShapes)

          if (selectedRoute === null && filters.tripRoute !== null) {
            selectedRoute = loadedShape(filters.tripRoute.shape)
            selectedColor = MODE_COLORS[filters.tripRoute.mode] ?? OTHER_COLOR
          }
          if (filters.isFittingRoute) {
            let minRouteLon = Infinity
            let maxRouteLon = -Infinity
            let minRouteLat = Infinity
            let maxRouteLat = -Infinity
            if (selectedRoute !== null && selectedRoute.coordinates.length >= 2) {
              const coords = selectedRoute.coordinates
              for (let i = 0; i < coords.length; i += 2) {
                const lon = coords[i]!
                const lat = coords[i + 1]!
                if (lon < minRouteLon) minRouteLon = lon
                if (lon > maxRouteLon) maxRouteLon = lon
                if (lat < minRouteLat) minRouteLat = lat
                if (lat > maxRouteLat) maxRouteLat = lat
              }
            } else if (routeStops.size > 0 || passedStops.size > 0) {
              for (const id of routeStops) {
                const pos = knownStopPositions.get(id)?.position
                if (pos === undefined) continue
                if (pos[0] < minRouteLon) minRouteLon = pos[0]
                if (pos[0] > maxRouteLon) maxRouteLon = pos[0]
                if (pos[1] < minRouteLat) minRouteLat = pos[1]
                if (pos[1] > maxRouteLat) maxRouteLat = pos[1]
              }
              for (const id of passedStops) {
                const pos = knownStopPositions.get(id)?.position
                if (pos === undefined) continue
                if (pos[0] < minRouteLon) minRouteLon = pos[0]
                if (pos[0] > maxRouteLon) maxRouteLon = pos[0]
                if (pos[1] < minRouteLat) minRouteLat = pos[1]
                if (pos[1] > maxRouteLat) maxRouteLat = pos[1]
              }
            }
            if (Number.isFinite(minRouteLon) && Number.isFinite(maxRouteLon)) {
              filters = { ...filters, isFittingRoute: false }
              const isWide = mapWidth >= WIDE_MIN_WIDTH
              Queue.offerUnsafe(queue, { _tag: "Focused" })
              map.fitBounds(
                [
                  [minRouteLon, minRouteLat],
                  [maxRouteLon, maxRouteLat]
                ],
                {
                  padding: {
                    top: 56,
                    right: 48,
                    bottom: isWide ? 56 : 40,
                    left: isWide ? 404 : 48
                  },
                  maxZoom: focusMinZoom(),
                  duration: 500
                }
              )
            }
          }
          if (selectedRoute !== drawnRoute) {
            drawnRoute = selectedRoute
            routeColor = selectedColor
            map.getSource<GeoJSONSource>("selected-route")?.setData({
              type: "FeatureCollection",
              features: selectedRoute === null ? [] : [{
                type: "Feature",
                geometry: { type: "LineString", coordinates: shapeCoordinates(selectedRoute) },
                properties: { color: `rgb(${routeColor.join(",")})` }
              }]
            })
          }

          const isShowingAllStops = zoom >= STOP_MIN_ZOOM
          const isShowingStopCodes = zoom >= STOP_NAME_MIN_ZOOM
          const stopPaddingX = STOP_PADDING_X
          const stopHalfHeight = STOP_FONT_SIZE / 2 + STOP_PADDING_Y
          const isShowingFaintStops = !isShowingAllStops && zoom >= FAINT_STOP_MIN_ZOOM
          if (isShowingAllStops && !wasShowingAllStops) allStopsShownAt = now
          if (isShowingFaintStops && !wasShowingFaintStops) faintStopsShownAt = now
          wasShowingAllStops = isShowingAllStops
          wasShowingFaintStops = isShowingFaintStops
          const stopsOpacity = 1 - (1 - Math.min(1, (now - allStopsShownAt) / FADE_MS)) ** 3
          const faintStopsOpacity = 1 - (1 - Math.min(1, (now - faintStopsShownAt) / FADE_MS)) ** 3
          const isDark = darkScheme.matches
          const stopColors = isDark ? DARK_STOP_COLORS : LIGHT_STOP_COLORS

          // Faint stops (static GPU batch, rebuilt only when visible dot tiles or theme change)
          if (isShowingFaintStops) {
            const dotZoom = Math.floor(zoom)
            const visibleDotKeys = tileKeys(west, south, east, north, dotZoom, 0)
            const faintKey = `${dotZoom}|${stopsVersion}|${isDark}|${visibleDotKeys.join(",")}`
            if (faintKey !== faintStopsKey) {
              faintStopsKey = faintKey
              resetRectBatch(faintBatch, cam.centerWx, cam.centerWy)
              const nextFaint: Array<readonly [number, number, number, number]> = []
              const br = stopColors.border[0] / 255
              const bg = stopColors.border[1] / 255
              const bb = stopColors.border[2] / 255
              for (let t = 0; t < visibleDotKeys.length; t++) {
                const dots = dotTiles.get(visibleDotKeys[t]!)
                if (dots === undefined) continue
                for (let i = 0; i < dots.length; i += 4) {
                  const lon = dots[i]!
                  const lat = dots[i + 1]!
                  const wx = dots[i + 2]!
                  const wy = dots[i + 3]!
                  pushRect(faintBatch, wx, wy, 0, 0, FAINT_STOP_RADIUS, FAINT_STOP_RADIUS, FAINT_STOP_RADIUS, 0, br, bg, bb, 1, 0, 0, 0, 0)
                  nextFaint.push([lon, lat, wx, wy])
                }
              }
              faintBatch.version++
              drawnFaintDots = nextFaint
            }
          } else if (faintStopsKey !== "") {
            faintStopsKey = ""
            resetRectBatch(faintBatch, cam.centerWx, cam.centerWy)
            faintBatch.version++
            drawnFaintDots = []
          }

          // Pan-invariant static stop placements: only rebuilt on zoom/bearing/tile-boundary/stop-state changes
          const visibleStopTileKeys = isShowingAllStops
            ? tileKeys(west, south, east, north, STOP_TILE_ZOOM, 0)
            : []
          const isHubCollapsed = (placeId: string) =>
            hubStops.has(placeId) &&
            (isShowingAllStops || placeId === filters.selectedId) &&
            zoom < (hubExpandZoom.get(placeId) ?? HUB_MIN_ZOOM)
          const nextStopPlacementsKey = `${visibleStopTileKeys.join(",")}|${zoom}|${bearing}|${stopsVersion}|${isShowingAllStops}|${isShowingStopCodes}|${filters.selectedId ?? ""}`
          const isPlacementsRebuilt = nextStopPlacementsKey !== staticStopPlacementsKey
          if (isPlacementsRebuilt) {
            staticStopPlacementsKey = nextStopPlacementsKey
            stopAnchorWx = cam.centerWx
            stopAnchorWy = cam.centerWy
            stopPlacements = []
            const seenStopIds = new Set<string>()
            const considerStop = (tracked: TrackedStop) => {
              const { id } = tracked.stop
              if (seenStopIds.has(id)) return
              seenStopIds.add(id)
              const isHub = hubStops.has(id)
              const isSelectedStop = id === filters.selectedId || tracked.place === filters.selectedId
              const isSpecial = routeStops.has(id) || passedStops.has(id) || isSelectedStop
              const isShown = isHub
                ? isHubCollapsed(id)
                : isSpecial || (isShowingAllStops && (tracked.stop.isDetached === true || !isHubCollapsed(tracked.place)))
              if (!isShown) return
              const isDetailed = isShowingStopCodes || isSelectedStop
              const text = isDetailed ? tracked.platform : ""
              const isDot = text === ""
              const multiModes = isHub ? hubModes.get(id) : undefined
              const dotHalfW = multiModes !== undefined
                ? (multiModes.length === 3 ? 10 : MULTI_HUB_HALF_H)
                : isHub
                ? HUB_RADIUS
                : STOP_RADIUS
              const dotHalfH = multiModes !== undefined ? MULTI_HUB_HALF_H : isHub ? HUB_RADIUS : STOP_RADIUS
              let dwx = tracked.wx - stopAnchorWx
              if (dwx > 0.5) dwx -= 1
              else if (dwx < -0.5) dwx += 1
              const dx = dwx * cam.worldSize
              const dy = (tracked.wy - stopAnchorWy) * cam.worldSize
              const relX = dx * cam.cosB + dy * cam.sinB
              const relY = -dx * cam.sinB + dy * cam.cosB
              stopPlacements.push({
                kind: "stop",
                id: `stop:${id}`,
                item: tracked,
                text,
                relX,
                relY,
                x: cam.centerScreenX + relX,
                y: cam.centerScreenY + relY,
                halfWidth: isDot
                  ? dotHalfW
                  : text.length <= 1
                  ? stopHalfHeight
                  : Math.max(stopHalfHeight, textWidth(text) * STOP_FONT_SIZE / PILL_FONT_SIZE / 2 + stopPaddingX),
                halfHeight: isDot ? dotHalfH : stopHalfHeight
              })
            }
            if (isShowingAllStops) {
              for (let t = 0; t < visibleStopTileKeys.length; t++) {
                const entry = stopTileEntries.get(visibleStopTileKeys[t]!)
                if (entry === undefined) continue
                for (let i = 0; i < entry.stops.length; i++) considerStop(entry.stops[i]!)
                for (let i = 0; i < entry.hubs.length; i++) considerStop(entry.hubs[i]!)
              }
            }
            for (let i = 0; i < specialStops.length; i++) considerStop(specialStops[i]!)
            if (!isShowingAllStops) {
              for (const id of routeStops) {
                const s = trackedStops.get(id)
                if (s !== undefined) considerStop(s)
              }
              for (const id of passedStops) {
                const s = trackedStops.get(id)
                if (s !== undefined) considerStop(s)
              }
              if (filters.selectedId !== null) {
                const h = hubStops.get(filters.selectedId)
                if (h !== undefined) {
                  considerStop(h)
                } else {
                  const s = trackedStops.get(filters.selectedId)
                  if (s !== undefined) {
                    considerStop(s)
                  } else if (filters.selectedId.startsWith("place:")) {
                    for (const member of trackedStops.values()) {
                      if (member.place === filters.selectedId) considerStop(member)
                    }
                  }
                }
              }
            }
          }

          const stopStyle = `${stopsVersion}|${routeColor[0]},${routeColor[1]},${routeColor[2]}|${isDark}|${renderer.atlasGeneration}`
          const nextStopRenderKey = `${nextStopPlacementsKey}|${stopStyle}`
          const isPlacementDetailed = (p: StopPlacement) =>
            isShowingStopCodes || p.item.stop.id === filters.selectedId || p.item.place === filters.selectedId
          const bundledStops = isShowingStopCodes ? stopPlacements : stopPlacements.filter(isPlacementDetailed)
          const stopDots = isShowingStopCodes ? [] : stopPlacements.filter((p) => !isPlacementDetailed(p))

          let hasActiveStopSlide = false
          if (isPlacementsRebuilt) {
            if (zoom >= GROUP_MIN_ZOOM && bundledStops.length > 0) {
              const grouped = groupOverlapping(bundledStops, staticStopLinked)
              staticStopGroups = grouped.groups
              staticStopLinked = grouped.linked
            } else {
              staticStopGroups = bundledStops.map((placement) => [placement])
              if (staticStopLinked.size > 0) staticStopLinked = new Set<string>()
            }
          }
          if (isPlacementsRebuilt || wasActiveStopSlide) {
            for (let i = 0; i < stopDots.length; i++) {
              if (slideToZero(stopDots[i]!.item, now, isResuming)) hasActiveStopSlide = true
            }
            const arrangedStops = arrangeStopBundles(staticStopGroups, now, isResuming)
            staticStopGroups = arrangedStops.arranged
            if (arrangedStops.hasActiveStopSlide) hasActiveStopSlide = true
          }

          const needsStopRebuild = nextStopRenderKey !== staticStopRenderKey || hasActiveStopSlide || wasActiveStopSlide
          wasActiveStopSlide = hasActiveStopSlide

          const placeBoxes = needsStopRebuild
            ? new Map<string, Array<{ stopId: string; count: number; priority: number; wx: number; wy: number; name: string; x: number; y: number; left: number; right: number; top: number; bottom: number }>>()
            : null
          const stopIconBoxes: Array<{ left: number; right: number; top: number; bottom: number }> | null = needsStopRebuild ? [] : null
          const nextStopHits: Array<StopHit> | null = needsStopRebuild ? [] : null

          if (needsStopRebuild) {
            selectedStopMarks = []
            resetArrowBatch(stopArrowBatch, stopAnchorWx, stopAnchorWy)
            resetRectBatch(stopDotBatch, stopAnchorWx, stopAnchorWy)
            resetRectBatch(stopRectBatch, stopAnchorWx, stopAnchorWy)
            resetTextBatch(stopCodeBatch, stopAnchorWx, stopAnchorWy)
            resetTextBatch(stopNameBatch, stopAnchorWx, stopAnchorWy)
          }

          const emitStopPlacement = (placement: StopPlacement) => {
            const { stop, wx, wy, offset } = placement.item
            const isSelected = stop.id === filters.selectedId || stop.place === filters.selectedId
            const isOnRoute = routeStops.has(stop.id)
            const isPassed = passedStops.has(stop.id)
            const isHub = hubStops.has(stop.id)
            const mode = stop.mode ?? "bus"
            const modeBorder = isDark
              ? (MODE_COLORS[mode] === undefined ? stopColors.border : mixColor(stopColors.border, MODE_COLORS[mode], DARK_STOP_MODE_MIX))
              : (LIGHT_STOP_MODE_COLORS[mode] ?? stopColors.border)
            const fillColor = isSelected ? stopColors.selectedFill : stopColors.fill
            const borderColor = isSelected ? stopColors.selectedBorder : isOnRoute ? routeColor : isPassed ? stopColors.passed : modeBorder
            const textColor = isSelected ? stopColors.selectedText : stopColors.text
            const borderWidth = isOnRoute ? ROUTE_STOP_BORDER_WIDTH : isPassed ? PASSED_STOP_BORDER_WIDTH : isHub ? HUB_BORDER_WIDTH : STOP_BORDER_WIDTH
            const fr = fillColor[0] / 255
            const fg = fillColor[1] / 255
            const fb = fillColor[2] / 255
            const br = borderColor[0] / 255
            const bg = borderColor[1] / 255
            const bb = borderColor[2] / 255
            const ox = offset[0]
            const oy = offset[1]
            let halfW: number
            let halfH: number

            if (isHub) {
              const multiModes = hubModes.get(stop.id)
              if (multiModes !== undefined && multiModes.length > 1) {
                halfW = multiModes.length === 3 ? 10 : MULTI_HUB_HALF_H
                halfH = MULTI_HUB_HALF_H
                const frameBorder = isSelected ? stopColors.selectedBorder : stopColors.border
                pushRect(
                  stopRectBatch,
                  wx,
                  wy,
                  ox,
                  oy,
                  halfW,
                  halfH,
                  MULTI_HUB_CORNER_RADIUS,
                  MULTI_HUB_BORDER_WIDTH,
                  fr,
                  fg,
                  fb,
                  1,
                  frameBorder[0] / 255,
                  frameBorder[1] / 255,
                  frameBorder[2] / 255,
                  1
                )
                const patchColor = (m: Mode) => MODE_COLORS[m] ?? OTHER_COLOR
                if (multiModes.length === 2) {
                  for (let i = 0; i < 2; i++) {
                    const pc = patchColor(multiModes[i]!)
                    pushRect(
                      stopRectBatch,
                      wx,
                      wy,
                      ox + (i === 0 ? -2.9 : 2.9),
                      oy,
                      2.3,
                      5.2,
                      1.6,
                      0,
                      pc[0] / 255,
                      pc[1] / 255,
                      pc[2] / 255,
                      1,
                      0,
                      0,
                      0,
                      0
                    )
                  }
                } else if (multiModes.length === 3) {
                  for (let i = 0; i < 3; i++) {
                    const pc = patchColor(multiModes[i]!)
                    pushRect(
                      stopRectBatch,
                      wx,
                      wy,
                      ox + (i - 1) * 4.2,
                      oy,
                      1.6,
                      5.2,
                      1.3,
                      0,
                      pc[0] / 255,
                      pc[1] / 255,
                      pc[2] / 255,
                      1,
                      0,
                      0,
                      0,
                      0
                    )
                  }
                } else {
                  const shown = Math.min(4, multiModes.length)
                  for (let i = 0; i < shown; i++) {
                    const pc = patchColor(multiModes[i]!)
                    const col = i % 2
                    const row = Math.floor(i / 2)
                    pushRect(
                      stopRectBatch,
                      wx,
                      wy,
                      ox + (col === 0 ? -2.8 : 2.8),
                      oy + (row === 0 ? -2.8 : 2.8),
                      2.2,
                      2.2,
                      1.2,
                      0,
                      pc[0] / 255,
                      pc[1] / 255,
                      pc[2] / 255,
                      1,
                      0,
                      0,
                      0,
                      0
                    )
                  }
                }
              } else {
                halfW = HUB_RADIUS
                halfH = HUB_RADIUS
                pushRect(stopRectBatch, wx, wy, ox, oy, halfW, halfH, HUB_CORNER_RADIUS, borderWidth, fr, fg, fb, 1, br, bg, bb, 1)
              }
            } else if (placement.text === "") {
              halfW = STOP_RADIUS
              halfH = STOP_RADIUS
              pushRect(stopDotBatch, wx, wy, ox, oy, halfW, halfH, halfW, borderWidth, fr, fg, fb, 1, br, bg, bb, 1)
            } else {
              halfW = placement.halfWidth
              halfH = placement.halfHeight
              pushRect(stopRectBatch, wx, wy, ox, oy, halfW, halfH, stopHalfHeight, borderWidth, fr, fg, fb, 1, br, bg, bb, 1)
              const glyph = renderer.getLabel(placement.text, "stopCode")
              pushText(
                stopCodeBatch,
                wx,
                wy,
                ox,
                oy,
                glyph.halfW,
                glyph.halfH,
                glyph.u0,
                glyph.v0,
                glyph.u1,
                glyph.v1,
                textColor[0] / 255,
                textColor[1] / 255,
                textColor[2] / 255,
                1
              )
            }
            if (!isHub && (isShowingStopCodes || isSelected) && stop.heading !== undefined) {
              const angle = (stop.heading - bearing) * Math.PI / 180
              const eastDir = Math.sin(angle)
              const northDir = Math.cos(angle)
              const straight = Math.max(0, halfW - halfH)
              const sideReach = Math.abs(northDir) > 1e-4 ? halfH / Math.abs(northDir) : Infinity
              const reach = sideReach * Math.abs(eastDir) <= straight
                ? sideReach
                : straight * Math.abs(eastDir) + Math.sqrt(Math.max(0, halfH ** 2 - (straight * northDir) ** 2))
              const arrowSize = placement.text === "" ? 4.2 : 4.8
              pushArrow(
                stopArrowBatch,
                wx,
                wy,
                ox + eastDir * (reach - 1.2),
                oy - northDir * (reach - 1.2),
                angle,
                arrowSize,
                br,
                bg,
                bb,
                0.9
              )
            }
            nextStopHits!.push({ id: stop.id, isLabel: false, wx, wy, ox, oy, halfW, halfH })
            if (isSelected) selectedStopMarks.push({ wx, wy, ox, oy, halfW, halfH })
          }

          if (needsStopRebuild) {
            for (let i = 0; i < stopDots.length; i++) emitStopPlacement(stopDots[i]!)
            for (let g = 0; g < staticStopGroups.length; g++) {
              const group = staticStopGroups[g]!
              for (let pIdx = 0; pIdx < group.length; pIdx++) {
                const p = group[pIdx]!
                emitStopPlacement(p)
                if (!isPlacementDetailed(p)) continue
                const left = p.relX + p.item.offset[0] - p.halfWidth
                const right = p.relX + p.item.offset[0] + p.halfWidth
                const top = p.relY + p.item.offset[1] - p.halfHeight
                const bottom = p.relY + p.item.offset[1] + p.halfHeight
                stopIconBoxes!.push({ left, right, top, bottom })
                const { item, relX, relY } = p
                const isSelectedStop = item.stop.id === filters.selectedId || item.place === filters.selectedId
                const priority = isSelectedStop ? Number.MAX_SAFE_INTEGER : STOP_LABEL_PRIORITY[item.stop.mode ?? "bus"] ?? 1
                let boxes = placeBoxes!.get(item.place)
                if (boxes === undefined) {
                  boxes = []
                  placeBoxes!.set(item.place, boxes)
                }
                let near: (typeof boxes)[number] | undefined
                for (let bIdx = 0; bIdx < boxes.length; bIdx++) {
                  const box = boxes[bIdx]!
                  if (
                    left - box.right < PLACE_LABEL_GAP_PIXELS && box.left - right < PLACE_LABEL_GAP_PIXELS &&
                    top - box.bottom < PLACE_LABEL_GAP_PIXELS && box.top - bottom < PLACE_LABEL_GAP_PIXELS
                  ) {
                    near = box
                    break
                  }
                }
                if (near === undefined) {
                  boxes.push({ stopId: item.stop.id, count: 1, priority, wx: item.wx, wy: item.wy, name: item.placeName, x: relX, y: relY, left, right, top, bottom })
                  continue
                }
                near.count++
                if (priority > near.priority) near.priority = priority
                near.left = Math.min(near.left, left)
                near.right = Math.max(near.right, right)
                near.top = Math.min(near.top, top)
                near.bottom = Math.max(near.bottom, bottom)
              }
            }
          }

          let vehicleGroups: ReadonlyArray<ReadonlyArray<VehiclePlacement>>
          if (zoom >= GROUP_MIN_ZOOM && vehiclePlacements.length > 0) {
            const grouped = groupOverlapping(vehiclePlacements, linkedPairs)
            vehicleGroups = grouped.groups
            linkedPairs = grouped.linked
          } else {
            vehicleGroups = vehiclePlacements.map((placement) => [placement])
            if (linkedPairs.size > 0) linkedPairs = new Set<string>()
          }
          const arrangedVehicles = arrangeVehicleBundles(vehicleGroups, now, isResuming)

          for (let g = 0; g < arrangedVehicles.length; g++) {
            const group = arrangedVehicles[g]!
            for (let pIdx = 0; pIdx < group.length; pIdx++) {
              const placement = group[pIdx]!
              const tracked = placement.item
              const { heading } = tracked.motion
              const wx = placement.wx
              const wy = placement.wy
              const color = tracked.vehicle.status === "ended" ? ENDED_COLOR : MODE_COLORS[tracked.vehicle.mode] ?? OTHER_COLOR
              const isOffLine = filters.routeLine !== null && (tracked.vehicle.mode !== filters.routeLine.mode || tracked.vehicle.route !== filters.routeLine.route)
              const opacity = (1 - (1 - tracked.shown) ** 3) * (isOffLine ? OFF_LINE_OPACITY : 1)
              const ringWidth = RING_WIDTH + (AT_STOP_RING_WIDTH - RING_WIDTH) * tracked.ring
              const ox = tracked.offset[0]
              const oy = tracked.offset[1]
              const cr = color[0] / 255
              const cg = color[1] / 255
              const cb = color[2] / 255

              const isOpaquePill = opacity >= 0.99
              const targetRectBatch = isOpaquePill ? pillRectBatch : fadingPillRectBatch
              const targetTextBatch = isOpaquePill ? pillTextBatch : fadingPillTextBatch
              pushRect(
                targetRectBatch,
                wx,
                wy,
                ox,
                oy,
                placement.halfWidth,
                placement.halfHeight,
                placement.halfHeight,
                ringWidth,
                cr,
                cg,
                cb,
                opacity,
                1,
                1,
                1,
                opacity
              )
              const glyph = renderer.getLabel(placement.text, "pill")
              pushText(
                targetTextBatch,
                wx,
                wy,
                ox,
                oy,
                glyph.halfW,
                glyph.halfH,
                glyph.u0,
                glyph.v0,
                glyph.u1,
                glyph.v1,
                1,
                1,
                1,
                opacity
              )
              nextPills.push({
                id: tracked.vehicle.id,
                wx,
                wy,
                ox,
                oy,
                halfW: placement.halfWidth,
                halfH: placement.halfHeight
              })

              if (tracked.vehicle.id === filters.selectedId) {
                pushSelectionRing(selectedVehicleBatch, wx, wy, ox, oy, placement.halfWidth, placement.halfHeight)
              }

              if (heading !== null) {
                const angle = (heading - bearing) * Math.PI / 180
                const eastDir = Math.sin(angle)
                const northDir = Math.cos(angle)
                const straight = placement.halfWidth - placement.halfHeight
                const sideReach = placement.halfHeight / Math.abs(northDir)
                const reach = sideReach * Math.abs(eastDir) <= straight
                  ? sideReach
                  : straight * Math.abs(eastDir) + Math.sqrt(placement.halfHeight ** 2 - (straight * northDir) ** 2)
                pushArrow(
                  arrowBatch,
                  wx,
                  wy,
                  ox + eastDir * (reach - ARROW_OVERLAP_PIXELS),
                  oy - northDir * (reach - ARROW_OVERLAP_PIXELS),
                  angle,
                  placement.halfHeight * ARROW_LENGTH_RATIO,
                  cr,
                  cg,
                  cb,
                  opacity
                )
              }
            }
          }

          if (needsStopRebuild) {
            const labelBoxes: Array<{ left: number; right: number; top: number; bottom: number }> = []
            const nameStyle = isDark ? "stopNameDark" : "stopNameLight"
            let newStopLabels = 0
            let hasPendingStopLabels = false
            const overlapsAny = (
              box: { left: number; right: number; top: number; bottom: number },
              others: ReadonlyArray<{ left: number; right: number; top: number; bottom: number }>
            ) => {
              for (let i = 0; i < others.length; i++) {
                const other = others[i]!
                if (box.left < other.right && other.left < box.right && box.top < other.bottom && other.top < box.bottom) {
                  return true
                }
              }
              return false
            }
            const labelCandidates: Array<{ placeId: string; box: { stopId: string; count: number; priority: number; wx: number; wy: number; name: string; x: number; y: number; left: number; right: number; top: number; bottom: number } }> = []
            for (const [placeId, boxes] of placeBoxes!.entries()) {
              for (let bIdx = 0; bIdx < boxes.length; bIdx++) {
                labelCandidates.push({ placeId, box: boxes[bIdx]! })
              }
            }
            labelCandidates.sort((a, b) => b.box.priority - a.box.priority)
            for (let cIdx = 0; cIdx < labelCandidates.length; cIdx++) {
              const { placeId, box: placeBox } = labelCandidates[cIdx]!
              const { stopId, count, wx, wy, name, x, y, left, right, top, bottom } = placeBox
              const halfWidth = textWidth(name) * STOP_NAME_SIZE / PILL_FONT_SIZE / 2
              const midX = (left + right) / 2
              const below = {
                left: midX - halfWidth,
                right: midX + halfWidth,
                top: bottom + STOP_NAME_GAP_PIXELS,
                bottom: bottom + STOP_NAME_GAP_PIXELS + STOP_NAME_SIZE
              }
              const above = {
                left: midX - halfWidth,
                right: midX + halfWidth,
                top: top - STOP_NAME_GAP_PIXELS - STOP_NAME_SIZE,
                bottom: top - STOP_NAME_GAP_PIXELS
              }
              const belowLabelClear = !overlapsAny(below, labelBoxes)
              const aboveLabelClear = !overlapsAny(above, labelBoxes)
              let chosen: typeof below | null = null
              if (belowLabelClear && !overlapsAny(below, stopIconBoxes!)) {
                chosen = below
              } else if (aboveLabelClear && !overlapsAny(above, stopIconBoxes!)) {
                chosen = above
              } else if (belowLabelClear) {
                chosen = below
              } else if (aboveLabelClear) {
                chosen = above
              }
              if (chosen === null) continue
              labelBoxes.push(chosen)
              if (!renderer.hasLabel(name, nameStyle)) {
                if (newStopLabels >= MAX_NEW_LABELS_PER_FRAME) {
                  hasPendingStopLabels = true
                  continue
                }
                newStopLabels++
              }
              const glyph = renderer.getLabel(name, nameStyle)
              const ox = midX - x
              const oy = chosen.top + STOP_NAME_SIZE / 2 - y
              pushText(stopNameBatch, wx, wy, ox, oy, glyph.halfW, glyph.halfH, glyph.u0, glyph.v0, glyph.u1, glyph.v1, 1, 1, 1, 1)
              nextStopHits!.push({ id: count > 1 ? placeId : stopId, isLabel: true, wx, wy, ox, oy, halfW: halfWidth, halfH: STOP_NAME_SIZE / 2 })
            }
            if (!hasPendingStopLabels) staticStopRenderKey = nextStopRenderKey
            stopArrowBatch.version++
            stopDotBatch.version++
            stopRectBatch.version++
            stopCodeBatch.version++
            stopNameBatch.version++
            drawnStopHits = nextStopHits!
          }

          drawnCircles = nextCircles
          drawnPills = nextPills
          drawnVehicleCount = nextPills.length + nextCircles.length

          // User location dot
          const targetLocation = myLocation[0]
          if (targetLocation !== undefined) {
            if (shownLocation === null) locationAddedAt = now
            const glide = 1 - Math.exp(-frameSeconds / LOCATION_GLIDE_SECONDS)
            const from = shownLocation ?? targetLocation
            shownLocation = {
              position: [
                from.position[0] + (targetLocation.position[0] - from.position[0]) * glide,
                from.position[1] + (targetLocation.position[1] - from.position[1]) * glide
              ],
              accuracy: from.accuracy + (targetLocation.accuracy - from.accuracy) * glide
            }
          }
          resetRectBatch(locationAccuracyBatch, cam.centerWx, cam.centerWy)
          resetRectBatch(locationDotBatch, cam.centerWx, cam.centerWy)
          if (shownLocation !== null) {
            const locWx = worldX(shownLocation.position[0])
            const locWy = worldY(shownLocation.position[1])
            const locationOpacity = 1 - (1 - Math.min(1, (now - locationAddedAt) / FADE_MS)) ** 3
            const locationScale = APPEAR_SCALE + (1 - APPEAR_SCALE) * locationOpacity
            const accuracyOpacity = Math.min(1, Math.max(0,
              (shownLocation.accuracy - LOCATION_ACCURACY_HIDDEN_METERS) / (LOCATION_ACCURACY_SHOWN_METERS - LOCATION_ACCURACY_HIDDEN_METERS)
            ))
            const lr = LOCATION_COLOR[0] / 255
            const lg = LOCATION_COLOR[1] / 255
            const lb = LOCATION_COLOR[2] / 255
            if (accuracyOpacity > 0) {
              const metersPerPixel = EARTH_CIRCUMFERENCE_METERS * Math.cos(shownLocation.position[1] * Math.PI / 180) / cam.worldSize
              const accRadiusPx = shownLocation.accuracy / metersPerPixel
              const accAlpha = accuracyOpacity * locationOpacity
              pushRect(
                locationAccuracyBatch,
                locWx,
                locWy,
                0,
                0,
                accRadiusPx,
                accRadiusPx,
                accRadiusPx,
                1,
                lr,
                lg,
                lb,
                (30 / 255) * accAlpha,
                lr,
                lg,
                lb,
                (90 / 255) * accAlpha
              )
            }
            const shadowR = LOCATION_SHADOW_RADIUS * locationScale
            pushRect(
              locationDotBatch,
              locWx,
              locWy,
              0,
              0,
              shadowR,
              shadowR,
              shadowR,
              -LOCATION_SHADOW_FEATHER * locationScale,
              0,
              0,
              0,
              LOCATION_SHADOW_ALPHA * locationOpacity,
              0,
              0,
              0,
              0
            )
            const ringR = LOCATION_RADIUS * locationScale
            pushRect(locationDotBatch, locWx, locWy, 0, 0, ringR, ringR, ringR, 0, 1, 1, 1, locationOpacity, 0, 0, 0, 0)
            const pulseDepth = Math.exp(-((((now % LOCATION_PULSE_MS) - LOCATION_PULSE_MS / 2) / LOCATION_PULSE_WIDTH_MS) ** 2))
            const dotR = LOCATION_DOT_RADIUS * locationScale * (reducedMotion.matches ? 1 : 1 - LOCATION_PULSE * pulseDepth)
            pushRect(locationDotBatch, locWx, locWy, 0, 0, dotR, dotR, dotR, 0, lr, lg, lb, locationOpacity, 0, 0, 0, 0)
          }

          const atlasResetThisFrame = renderer.atlasGeneration !== atlasGenStart
          for (const mark of selectedStopMarks) {
            pushSelectionRing(selectedStopBatch, mark.wx, mark.wy, mark.ox, mark.oy, mark.halfW, mark.halfH)
          }
          if (atlasResetThisFrame) {
            staticStopRenderKey = ""
          }

          circleBatch.version++
          arrowBatch.version++
          pillRectBatch.version++
          pillTextBatch.version++
          fadingPillRectBatch.version++
          fadingPillTextBatch.version++
          selectedStopBatch.version++
          selectedVehicleBatch.version++
          locationAccuracyBatch.version++
          locationDotBatch.version++

          // Render all batches in exact visual stacking order
          renderer.beginFrame(cam)
          const stopLayerOpacity = isShowingAllStops ? stopsOpacity : 1
          renderer.drawRects(faintBatch, cam, FAINT_STOP_OPACITY * faintStopsOpacity)
          if (!atlasResetThisFrame) renderer.drawTexts(stopNameBatch, cam, stopLayerOpacity)
          if (stopArrowBatch.count > 0 && stopLayerOpacity > 0.1) renderer.drawArrows(stopArrowBatch, cam)
          renderer.drawRects(stopDotBatch, cam, isShowingStopCodes ? stopsOpacity : 1)
          renderer.drawRects(stopRectBatch, cam, stopLayerOpacity)
          if (!atlasResetThisFrame) renderer.drawTexts(stopCodeBatch, cam, stopLayerOpacity)
          renderer.drawRects(locationAccuracyBatch, cam, 1)
          renderer.drawRects(selectedStopBatch, cam, 1)
          renderer.drawRects(circleBatch, cam, 1)
          renderer.drawArrows(arrowBatch, cam)
          renderer.drawRects(pillRectBatch, cam, 1, true)
          if (!atlasResetThisFrame) renderer.drawTexts(pillTextBatch, cam, 1, true)
          renderer.drawRects(fadingPillRectBatch, cam, 1, false)
          if (!atlasResetThisFrame) renderer.drawTexts(fadingPillTextBatch, cam, 1, false)
          renderer.drawRects(selectedVehicleBatch, cam, 1)
          renderer.drawRects(locationDotBatch, cam, 1)

          const drawElapsed = performance.now() - drawStartedAt
          const drawBucket = bucketAt(now)
          if (drawElapsed > drawBucket.maxDrawMs) drawBucket.maxDrawMs = drawElapsed

          if (filters.isFollowing && filters.selectedId !== null && !isGestureActive()) {
            const followed = vehicles.get(filters.selectedId)
            if (followed !== undefined) {
              const c = map.getCenter()
              const targetLon = followed.motion.lon
              const targetLat = followed.motion.lat
              const distM = metersBetweenPoints([c.lng, c.lat], [targetLon, targetLat])
              if (!followLocked && distM < 0.5) followLocked = true
              const alpha = followLocked || isResuming ? 1 : 1 - Math.exp(-Math.max(frameSeconds, 1 / 120) / 0.12)
              const nextLon = followLocked ? targetLon : c.lng + (targetLon - c.lng) * alpha
              const nextLat = followLocked ? targetLat : c.lat + (targetLat - c.lat) * alpha
              let nextZoom: number | undefined
              if (followTargetZoom !== null) {
                const zDiff = followTargetZoom - zoom
                if (Math.abs(zDiff) < 0.005 || isResuming) {
                  nextZoom = followTargetZoom
                  followTargetZoom = null
                } else {
                  nextZoom = zoom + zDiff * alpha
                }
              }
              if (
                nextZoom !== undefined ||
                Math.abs(c.lng - nextLon) > 1e-8 ||
                Math.abs(c.lat - nextLat) > 1e-8
              ) {
                map.jumpTo(nextZoom !== undefined ? { center: [nextLon, nextLat], zoom: nextZoom } : { center: [nextLon, nextLat] })
              }
            }
          }
        }

        renderFrame = doRender
        let frame = requestAnimationFrame(function draw(now) {
          doRender(now, false)
          frame = requestAnimationFrame(draw)
        })
        return Effect.sync(() => {
          renderFrame = null
          cancelAnimationFrame(frame)
        })
      }).pipe(Effect.forkScoped)
    }))
)
