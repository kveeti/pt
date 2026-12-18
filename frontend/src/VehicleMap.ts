import { Mount } from "@effect/ui"
import { Effect, Queue, Schedule, Schema, Stream } from "effect"
import maplibregl, { type ExpressionSpecification, type GeoJSONSource, type VectorTileSource } from "maplibre-gl"
import {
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
  drawMs: Schema.Number,
  gcPerSecond: Schema.Number,
  slowFrames: Schema.Array(Schema.Struct({
    ageSeconds: Schema.Number,
    gapMs: Schema.Number,
    oursMs: Schema.Number,
    mapMs: Schema.Number,
    tiles: Schema.Number,
    domChanges: Schema.Number,
    textMs: Schema.Number,
    stopsMs: Schema.Number,
    camMs: Schema.Number,
    routeMs: Schema.Number,
    layoutMs: Schema.Number,
    isGc: Schema.Boolean
  }))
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

interface Placed {
  offset: [number, number]
  slideFrom: [number, number]
  slideStartedAt: number
  bundleId: number
  bundleSize: number
  bundleIndex: number
  x: number
  y: number
  halfWidth: number
  halfHeight: number
  isRowStart: boolean
  groupParent: Placed | null
  groupSize: number
  groupStart: number
  groupEnd: number
  sweepStamp: number
  isInSweep: boolean
}

const unplaced = (): Placed => ({
  offset: [0, 0],
  slideFrom: [0, 0],
  slideStartedAt: 0,
  bundleId: 0,
  bundleSize: 0,
  bundleIndex: 0,
  x: 0,
  y: 0,
  halfWidth: 0,
  halfHeight: 0,
  isRowStart: false,
  groupParent: null,
  groupSize: 0,
  groupStart: 0,
  groupEnd: 0,
  sweepStamp: 0,
  isInSweep: false
})

interface TrackedVehicle extends Placed {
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
  wx: number
  wy: number
}

interface TrackedStop extends Placed {
  readonly stop: Stop
  readonly wx: number
  readonly wy: number
  readonly place: string
  readonly placeName: string
  readonly platform: string
  label: string
  relX: number
  relY: number
  consideredAt: number
  placeAvgX: number
  placeAvgY: number
  placeMinIndex: number
}

class ScratchList<T> {
  readonly items: Array<T> = []
  count = 0

  add(item: T) {
    this.items[this.count++] = item
  }

  reuse(create: () => T): T {
    const item = this.items[this.count] ?? create()
    this.items[this.count++] = item
    return item
  }

  clear() {
    this.count = 0
  }
}

const sortSlice = <T>(items: Array<T>, start: number, end: number, compare: (a: T, b: T) => number) => {
  for (let i = start + 1; i < end; i++) {
    const item = items[i]!
    let j = i - 1
    while (j >= start && compare(items[j]!, item) > 0) {
      items[j + 1] = items[j]!
      j--
    }
    items[j + 1] = item
  }
}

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
const SLOW_FRAME_RATIO = 1.5
const SLOW_FRAME_COUNT = 3
const FADE_MS = 400
const APPEAR_SCALE = 0.6
const KMH_PER_METERS_PER_SECOND = 3.6
const RESUME_AFTER_SECONDS = 0.5
const OFFSCREEN_MARGIN = 0.25
const LABEL_MIN_ZOOM = 13
const FAINT_STOP_MIN_ZOOM = 12
const STOP_MIN_ZOOM = 13.5
const STOP_NAME_MIN_ZOOM = 13.5
const SMOOTH_IDLE_MIN_ZOOM = 15
const GROUP_MIN_ZOOM = 13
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
const AREA_GESTURE_SHEET_MS = 500
const MIN_AREA_RADIUS = 400
const MAX_AREA_RADIUS = 1000
const STOP_TILE_ZOOM = 13
const CLOCK_TICK_MS = 15_000
const EARTH_CIRCUMFERENCE_METERS = 40_075_016.686
const METERS_PER_DEGREE = 111_320
const TILE_SIZE = 512
const WIDE_MIN_WIDTH = 640
const SHEET_HEIGHT_RATIO = 0.5
const FOLDED_SHEET_PADDING = 180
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
const STOP_HALF_HEIGHT = STOP_FONT_SIZE / 2 + STOP_PADDING_Y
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
const TILE_LIST_URL = "https://tiles.openfreemap.org/planet"
type TileList = {
  readonly tiles: Array<string>
  readonly minzoom: number
  readonly maxzoom: number
  readonly bounds: [number, number, number, number]
  readonly attribution: string
}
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
const DARK_STOP_MODE_COLORS: Record<string, Color> = Object.fromEntries(
  Object.entries(MODE_COLORS).map(([mode, color]) => [mode, mixColor(DARK_STOP_COLORS.border, color, DARK_STOP_MODE_MIX)])
)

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

const slideToZero = (item: Placed, now: number, isResuming: boolean): boolean => {
  if (item.bundleId === 0 && item.offset[0] === 0 && item.offset[1] === 0) return false
  if (item.bundleId !== 0) {
    item.bundleId = 0
    item.bundleSize = 0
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

interface TileRange {
  zoom: number
  minX: number
  maxX: number
  minY: number
  maxY: number
  keys: Array<string>
}

const emptyTileRange = (): TileRange => ({ zoom: -1, minX: 0, maxX: -1, minY: 0, maxY: -1, keys: [] })

const updateTileRange = (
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
  if (zoom === range.zoom && minX === range.minX && maxX === range.maxX && minY === range.minY && maxY === range.maxY) return false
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

const tileKeys = (west: number, south: number, east: number, north: number, zoom: number, margin: number) => {
  const range = emptyTileRange()
  updateTileRange(range, west, south, east, north, zoom, margin)
  return range.keys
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

const BOX_CELL_PIXELS = 64
const BOX_GRID_RADIUS = 48
const BOX_GRID_SIDE = BOX_GRID_RADIUS * 2 + 1

const boxCell = (pixels: number) =>
  Math.max(0, Math.min(BOX_GRID_SIDE - 1, Math.floor(pixels / BOX_CELL_PIXELS) + BOX_GRID_RADIUS))

class BoxGrid {
  private readonly heads = new Int32Array(BOX_GRID_SIDE * BOX_GRID_SIDE)
  private readonly stamps = new Uint32Array(BOX_GRID_SIDE * BOX_GRID_SIDE)
  private stamp = 1
  private readonly bounds: Array<number> = []
  private boxCount = 0
  private readonly entryBoxes: Array<number> = []
  private readonly entryNext: Array<number> = []
  private entryCount = 0

  clear() {
    this.stamp++
    this.boxCount = 0
    this.entryCount = 0
  }

  add(left: number, right: number, top: number, bottom: number) {
    const box = this.boxCount++ * 4
    this.bounds[box] = left
    this.bounds[box + 1] = right
    this.bounds[box + 2] = top
    this.bounds[box + 3] = bottom
    for (let cx = boxCell(left); cx <= boxCell(right); cx++) {
      for (let cy = boxCell(top); cy <= boxCell(bottom); cy++) {
        const cell = cx * BOX_GRID_SIDE + cy
        const entry = this.entryCount++
        this.entryBoxes[entry] = box
        this.entryNext[entry] = this.stamps[cell] === this.stamp ? this.heads[cell]! : -1
        this.stamps[cell] = this.stamp
        this.heads[cell] = entry
      }
    }
  }

  overlaps(left: number, right: number, top: number, bottom: number) {
    const { bounds } = this
    for (let cx = boxCell(left); cx <= boxCell(right); cx++) {
      for (let cy = boxCell(top); cy <= boxCell(bottom); cy++) {
        const cell = cx * BOX_GRID_SIDE + cy
        if (this.stamps[cell] !== this.stamp) continue
        for (let entry = this.heads[cell]!; entry !== -1; entry = this.entryNext[entry]!) {
          const box = this.entryBoxes[entry]!
          if (left < bounds[box + 1]! && bounds[box]! < right && top < bounds[box + 3]! && bounds[box + 2]! < bottom) return true
        }
      }
    }
    return false
  }
}

const rootOf = <T extends Placed>(item: T): T => {
  let root: Placed = item
  while (root.groupParent !== root) root = root.groupParent!
  let current: Placed = item
  while (current.groupParent !== root) {
    const next = current.groupParent!
    current.groupParent = root
    current = next
  }
  return root as T
}

const byScreenX = (a: Placed, b: Placed) => a.x - b.x

class Bundles<T extends Placed> {
  readonly placed = new ScratchList<T>()
  readonly grouped = new ScratchList<T>()
  readonly roots = new ScratchList<T>()
  private readonly sweep = new ScratchList<T>()
  private stamp = 0

  group(isLinking: boolean) {
    const { placed, grouped, roots } = this
    for (let i = 0; i < placed.count; i++) {
      const item = placed.items[i]!
      item.groupParent = item
      item.groupSize = 0
    }
    if (isLinking) this.link()
    roots.clear()
    grouped.clear()
    for (let i = 0; i < placed.count; i++) {
      const item = placed.items[i]!
      const root = rootOf(item)
      if (root.groupSize === 0) roots.add(root)
      root.groupSize++
      grouped.add(item)
    }
    let start = 0
    for (let r = 0; r < roots.count; r++) {
      const root = roots.items[r]!
      root.groupStart = start
      root.groupEnd = start
      start += root.groupSize
    }
    for (let i = 0; i < placed.count; i++) {
      const item = placed.items[i]!
      grouped.items[rootOf(item).groupEnd++] = item
    }
  }

  private link() {
    const { placed, sweep } = this
    this.stamp++
    for (let i = 0; i < placed.count; i++) {
      const item = placed.items[i]!
      item.sweepStamp = this.stamp
      if (item.isInSweep) continue
      item.isInSweep = true
      sweep.add(item)
    }
    let kept = 0
    let widest = 0
    for (let i = 0; i < sweep.count; i++) {
      const item = sweep.items[i]!
      if (item.sweepStamp !== this.stamp) {
        item.isInSweep = false
        continue
      }
      sweep.items[kept++] = item
      if (item.halfWidth > widest) widest = item.halfWidth
    }
    sweep.count = kept
    sortSlice(sweep.items, 0, kept, byScreenX)
    for (let i = 0; i < kept; i++) {
      const a = sweep.items[i]!
      const reach = a.x + a.halfWidth + widest + BUNDLE_SPLIT_GAP_PIXELS
      for (let j = i + 1; j < kept; j++) {
        const b = sweep.items[j]!
        if (b.x >= reach) break
        if (b.x - a.x >= a.halfWidth + b.halfWidth + BUNDLE_SPLIT_GAP_PIXELS) continue
        if (Math.abs(a.y - b.y) >= a.halfHeight + b.halfHeight + BUNDLE_SPLIT_GAP_PIXELS) continue
        const gap = a.bundleId !== 0 && a.bundleId === b.bundleId ? BUNDLE_SPLIT_GAP_PIXELS : 0
        const isOverlapping = Math.abs(a.x - b.x) < a.halfWidth + b.halfWidth + gap &&
          Math.abs(a.y - b.y) < a.halfHeight + b.halfHeight + gap
        if (isOverlapping) rootOf(a).groupParent = rootOf(b)
      }
    }
  }
}

const STOP_LABEL_PRIORITY: Record<string, number> = { train: 5, metro: 4, tram: 3, ferry: 2, bus: 1 }

let nextBundleId = 1

const byBundleIndex = (a: Placed, b: Placed) => a.bundleIndex - b.bundleIndex

const byVehiclePosition = (a: TrackedVehicle, b: TrackedVehicle) =>
  a.x + a.offset[0] - (b.x + b.offset[0]) || a.vehicle.id.localeCompare(b.vehicle.id)

const byPlaceBundleIndex = (a: TrackedStop, b: TrackedStop) =>
  a.placeMinIndex - b.placeMinIndex || a.bundleIndex - b.bundleIndex

const byPlacePosition = (a: TrackedStop, b: TrackedStop) =>
  a.placeAvgY - b.placeAvgY ||
  a.placeAvgX - b.placeAvgX ||
  a.place.localeCompare(b.place) ||
  a.x + a.offset[0] - (b.x + b.offset[0]) ||
  a.stop.id.localeCompare(b.stop.id)

const isSameBundle = (members: ReadonlyArray<Placed>, start: number, end: number) => {
  const first = members[start]!
  if (first.bundleId === 0 || first.bundleSize !== end - start) return false
  for (let i = start + 1; i < end; i++) {
    if (members[i]!.bundleId !== first.bundleId) return false
  }
  return true
}

const layOutBundle = (
  members: ReadonlyArray<Placed>,
  start: number,
  end: number,
  bundleId: number,
  now: number,
  isResuming: boolean
) => {
  const size = end - start
  let sumX = 0
  let sumY = 0
  let maxHalfHeight = 0
  let rowCount = 0
  for (let i = start; i < end; i++) {
    const member = members[i]!
    sumX += member.x
    sumY += member.y
    if (member.halfHeight > maxHalfHeight) maxHalfHeight = member.halfHeight
    if (member.isRowStart) rowCount++
  }
  const centerX = sumX / size
  const centerY = sumY / size
  const rowHeight = maxHalfHeight * 2 + BUNDLE_GAP_PIXELS
  let hasActiveSlide = false
  let rowIndex = -1
  let left = 0
  let rowY = 0
  for (let i = start; i < end; i++) {
    const member = members[i]!
    if (member.isRowStart) {
      rowIndex++
      let rowEnd = i + 1
      while (rowEnd < end && !members[rowEnd]!.isRowStart) rowEnd++
      let widthSum = 0
      for (let k = i; k < rowEnd; k++) widthSum += members[k]!.halfWidth
      left = centerX - widthSum - (rowEnd - i - 1) * BUNDLE_GAP_PIXELS / 2
      rowY = centerY + (rowIndex - (rowCount - 1) / 2) * rowHeight
    }
    const index = i - start
    const targetX = left + member.halfWidth - member.x
    const targetY = rowY - member.y
    left += member.halfWidth * 2 + BUNDLE_GAP_PIXELS
    if (bundleId !== member.bundleId || index !== member.bundleIndex) {
      member.bundleId = bundleId
      member.bundleSize = size
      member.bundleIndex = index
      member.slideFrom[0] = member.offset[0]
      member.slideFrom[1] = member.offset[1]
      member.slideStartedAt = now
    }
    const progress = Math.min(1, (now - member.slideStartedAt) / BUNDLE_SLIDE_MS)
    const eased = isResuming || progress === 1 ? 1 : easeSlide(progress)
    const nextX = member.slideFrom[0] + (targetX - member.slideFrom[0]) * eased
    const nextY = member.slideFrom[1] + (targetY - member.slideFrom[1]) * eased
    if (progress < 1 || Math.abs(nextX - member.offset[0]) > 0.02 || Math.abs(nextY - member.offset[1]) > 0.02) {
      hasActiveSlide = true
    }
    member.offset[0] = nextX
    member.offset[1] = nextY
  }
  return hasActiveSlide
}

const arrangeVehicleBundle = (members: Array<TrackedVehicle>, start: number, end: number, now: number, isResuming: boolean) => {
  if (end - start === 1) {
    slideToZero(members[start]!, now, isResuming)
    return
  }
  const isKept = isSameBundle(members, start, end)
  const bundleId = isKept ? members[start]!.bundleId : nextBundleId++
  sortSlice(members, start, end, isKept ? byBundleIndex : byVehiclePosition)
  for (let i = start; i < end; i++) members[i]!.isRowStart = (i - start) % BUNDLE_ROW_LENGTH === 0
  layOutBundle(members, start, end, bundleId, now, isResuming)
}

const arrangeStopBundle = (members: Array<TrackedStop>, start: number, end: number, now: number, isResuming: boolean) => {
  if (end - start === 1) return slideToZero(members[start]!, now, isResuming)
  const isKept = isSameBundle(members, start, end)
  const bundleId = isKept ? members[start]!.bundleId : nextBundleId++
  for (let i = start; i < end; i++) members[i]!.placeMinIndex = -1
  for (let i = start; i < end; i++) {
    if (members[i]!.placeMinIndex >= 0) continue
    const place = members[i]!.place
    let sumX = 0
    let sumY = 0
    let count = 0
    let minIndex = Infinity
    for (let k = i; k < end; k++) {
      const member = members[k]!
      if (member.place !== place) continue
      sumX += member.x
      sumY += member.y
      count++
      if (member.bundleIndex < minIndex) minIndex = member.bundleIndex
    }
    for (let k = i; k < end; k++) {
      const member = members[k]!
      if (member.place !== place) continue
      member.placeAvgX = sumX / count
      member.placeAvgY = sumY / count
      member.placeMinIndex = minIndex
    }
  }
  sortSlice(members, start, end, isKept ? byPlaceBundleIndex : byPlacePosition)
  let placeStart = start
  for (let i = start; i < end; i++) {
    if (i > start && members[i]!.place !== members[i - 1]!.place) placeStart = i
    members[i]!.isRowStart = (i - placeStart) % BUNDLE_ROW_LENGTH === 0
  }
  return layOutBundle(members, start, end, bundleId, now, isResuming)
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
      isSheetFolded: Schema.Boolean,
      locateCount: Schema.Number,
      isDebugOpen: Schema.Boolean,
      isShowingDebugTiles: Schema.Boolean,
      debugResetCount: Schema.Number,
      debugReconnectCount: Schema.Number,
      debugJump: Schema.NullOr(Schema.Struct({ place: Schema.String, count: Schema.Number }))
    }
  },
  (node: HTMLElement, args, changes) =>
    Stream.callback<MapEvent>(Effect.fnUntraced(function*(queue) {
      const styleUrl = `https://tiles.openfreemap.org/styles/${MAP_STYLE}`
      let initialLightColors: Record<string, Record<string, unknown>> | null = null
      let initialStyle: string | maplibregl.StyleSpecification = styleUrl
      const [fetched, savedTileList] = yield* Effect.all([
        Effect.tryPromise(() =>
          fetch(styleUrl).then((r) => (r.ok ? (r.json() as Promise<maplibregl.StyleSpecification>) : Promise.reject()))
        ).pipe(Effect.option),
        Effect.tryPromise(() =>
          caches.match(TILE_LIST_URL).then((r) => (r ? (r.json() as Promise<TileList>) : Promise.reject()))
        ).pipe(Effect.option)
      ], { concurrency: "unbounded" })
      if (fetched._tag === "Some" && Array.isArray(fetched.value.layers)) {
        const spec = fetched.value
        if (savedTileList._tag === "Some" && spec.sources.openmaptiles?.type === "vector") {
          const { tiles, minzoom, maxzoom, bounds, attribution } = savedTileList.value
          spec.sources.openmaptiles = { type: "vector", tiles, minzoom, maxzoom, bounds, attribution }
        }
        const isPositron = MAP_STYLE === "positron"
        const zoomRanges: Record<string, readonly [number, number]> = {
          building: [13, 24],
          ...(isPositron
            ? {
              highway_major_subtle: [0, 8],
              highway_major_casing: [8, 24],
              highway_major_inner: [8, 24],
              railway: [10, 24],
              railway_dashline: [10, 24],
              highway_path: [16, 24]
            }
            : {})
        }
        const savedLight: Record<string, Record<string, unknown>> = {}
        spec.layers = spec.layers.filter((layer) => layer.type !== "fill-extrusion")
        for (const layer of spec.layers) {
          const zoomRange = zoomRanges[layer.id]
          if (zoomRange !== undefined) {
            layer.minzoom = zoomRange[0]
            layer.maxzoom = zoomRange[1]
          }
          if (layer.type === "symbol" && layer["source-layer"] === "poi") {
            layer.filter = [
              "all",
              (layer.filter ?? true) as ExpressionSpecification,
              ["!", ["match", ["get", "subclass"], TILE_STOP_KINDS, true, false]]
            ]
          }
          if (!isPositron) continue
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
            if (darkScheme.matches) {
              for (const [k, v] of Object.entries(darkPaint)) paint[k] = v
            }
          }
        }
        initialLightColors = savedLight
        initialStyle = spec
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
            validateStyle: false,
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
      yield* Effect.tryPromise(async () => {
        const response = await fetch(TILE_LIST_URL)
        if (!response.ok) return
        await (await caches.open("map-tile-list")).put(TILE_LIST_URL, response.clone())
        const { tiles } = (await response.json()) as TileList
        const source = map.getSource<VectorTileSource>("openmaptiles")
        if (source !== undefined && source.tiles[0] !== tiles[0]) source.setTiles(tiles)
      }).pipe(Effect.ignore, Effect.forkScoped)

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
      let isTouchingMap = false
      const isGestureActive = () => map.isMoving() || isWheelPanning || pinchTarget !== null || isTouchingMap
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
          "line-width": 6
        }
      })

      let mapWidth = node.clientWidth || 1
      let mapHeight = node.clientHeight || 1
      let padBottom = 0
      let isPaddingEased = false
      let isCameraStale = true
      const fitPadding = () => {
        mapWidth = node.clientWidth || 1
        mapHeight = node.clientHeight || 1
        const isWide = mapWidth >= WIDE_MIN_WIDTH
        padBottom = isWide ? 0 : filters.isSheetFolded ? FOLDED_SHEET_PADDING : mapHeight * SHEET_HEIGHT_RATIO
        isPaddingEased = false
        isCameraStale = true
      }
      const cam = {
        centerWx: 0,
        centerWy: 0,
        centerScreenX: 0,
        centerScreenY: 0,
        worldSize: 0,
        cosB: 1,
        sinB: 0,
        width: 1,
        height: 1,
        dpr: 1
      }
      const view = { west: 0, east: 0, south: 0, north: 0, centerLng: 0, centerLat: 0, padBottom: 0 }
      const updateCamera = () => {
        if (!isCameraStale) return
        isCameraStale = false
        const center = map.getCenter()
        const bounds = map.getBounds()
        const bearingRad = map.getBearing() * Math.PI / 180
        view.west = bounds.getWest()
        view.east = bounds.getEast()
        view.south = bounds.getSouth()
        view.north = bounds.getNorth()
        view.centerLng = center.lng
        view.centerLat = center.lat
        view.padBottom = map.getPadding().bottom ?? 0
        cam.centerWx = worldX(((center.lng + 540) % 360) - 180)
        cam.centerWy = worldY(center.lat)
        cam.centerScreenX = mapWidth / 2
        cam.centerScreenY = mapHeight / 2 - view.padBottom / 2
        cam.worldSize = TILE_SIZE * 2 ** map.getZoom()
        cam.cosB = Math.cos(bearingRad)
        cam.sinB = Math.sin(bearingRad)
        cam.width = mapWidth
        cam.height = mapHeight
        cam.dpr = Math.min(window.devicePixelRatio || 1, 2)
      }
      map.on("move", () => {
        isCameraStale = true
      })
      map.on("touchstart", () => {
        isTouchingMap = true
      })
      map.on("touchend", (event) => {
        isTouchingMap = event.originalEvent.touches.length > 0
      })
      map.on("touchcancel", (event) => {
        isTouchingMap = event.originalEvent.touches.length > 0
      })
      const renderer = yield* Effect.acquireRelease(
        Effect.sync(() => new MapRenderer(map.getCanvasContainer())),
        (renderer) => Effect.sync(() => renderer.destroy())
      )
      let renderFrame: ((now: number, fromMapRender: boolean) => void) | null = null
      let lastMapRenderAt = 0
      let reportedBearing = 0
      let followLocked = false
      let followTargetZoom: number | null = null
      const metersBetween = (lonA: number, latA: number, lonB: number, latB: number) => {
        const cos = Math.cos(((latA + latB) * 0.5) * Math.PI / 180)
        return Math.hypot((lonA - lonB) * cos, latA - latB) * METERS_PER_DEGREE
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
        map.easeTo({ center: current.position, zoom: Math.max(map.getZoom(), STOP_NAME_MIN_ZOOM) })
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
      let routeStopIds = args.routeStopIds
      let passedStopIds = args.passedStopIds
      let stopsVersion = 0
      let focusedId: string | null = null
      let ping: { readonly id: string; readonly startedAt: number } | null = null
      const vehicles = new Map<string, TrackedVehicle>()
      const vehicleList: Array<TrackedVehicle> = []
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
      let slowFrames: Array<{
        readonly at: number
        readonly gapMs: number
        readonly oursMs: number
        readonly mapMs: number
        readonly tiles: number
        readonly domChanges: number
        readonly textMs: number
        readonly stopsMs: number
        readonly camMs: number
        readonly routeMs: number
        readonly layoutMs: number
        readonly isGc: boolean
      }> = []
      let frameOursMs = 0
      let frameMapMs = 0
      let frameTiles = 0
      let frameDomChanges = 0
      let frameTextMs = 0
      let frameStopsMs = 0
      let frameCamMs = 0
      let frameRouteMs = 0
      let frameLayoutMs = 0
      let isLayoutPending = false
      let isGcSeen = false
      let gcCount = 0
      let gcCountedSince = performance.now()
      const gcProbe = new FinalizationRegistry(() => {
        isGcSeen = true
      })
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
        slowFrames = []
        for (const bucket of debugBuckets) bucket.slot = -1
      }

      let lastDebugTilesKey = ""
      const updateDebugTiles = () => {
        if (!filters.isDebugOpen || !filters.isShowingDebugTiles) {
          if (lastDebugTilesKey === "") return
          lastDebugTilesKey = ""
          map.removeLayer("debug-tiles")
          map.removeSource("debug-tiles")
          return
        }
        const area = filters.isShowingArea ? areaForSheet : null
        const areaKey = area === null ? "" : `${area.lon},${area.lat},${area.radius}`
        const key = `${wantedOverviewTier}|${wantedOverviewTiles.join(",")}|${[...wantedTiles].join(",")}|${areaKey}`
        if (key === lastDebugTilesKey) return
        if (lastDebugTilesKey === "") {
          map.addSource("debug-tiles", { type: "geojson", data: { type: "FeatureCollection", features: [] } })
          map.addLayer({
            id: "debug-tiles",
            type: "line",
            source: "debug-tiles",
            paint: {
              "line-color": ["match", ["get", "kind"], "detail", "#0a84ff", "regional", "#ff9f0a", "area", "#30d158", "#af52de"],
              "line-width": ["match", ["get", "kind"], "detail", 1.5, 2],
              "line-opacity": 0.7
            }
          })
        }
        lastDebugTilesKey = key
        const features = [
          ...wantedOverviewTiles.flatMap((tile) => {
            const feature = tileBoundsFeature(tile, wantedOverviewTier)
            return feature === null ? [] : [feature]
          }),
          ...[...wantedTiles].flatMap((tile) => {
            const feature = tileBoundsFeature(tile, "detail")
            return feature === null ? [] : [feature]
          }),
          ...(area === null ? [] : [{
            type: "Feature" as const,
            geometry: {
              type: "LineString" as const,
              coordinates: Array.from({ length: 65 }, (_, index) => {
                const angle = index / 64 * 2 * Math.PI
                return [
                  area.lon + Math.cos(angle) * area.radius / (METERS_PER_DEGREE * Math.cos(area.lat * Math.PI / 180)),
                  area.lat + Math.sin(angle) * area.radius / METERS_PER_DEGREE
                ]
              })
            },
            properties: { kind: "area" }
          }])
        ]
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
            drawMs: maxDrawMs,
            gcPerSecond: gcCount * 1000 / Math.max(1, now - gcCountedSince),
            slowFrames: slowFrames.map((slow) => ({
              ageSeconds: (now - slow.at) / 1000,
              gapMs: slow.gapMs,
              oursMs: slow.oursMs,
              mapMs: slow.mapMs,
              tiles: slow.tiles,
              domChanges: slow.domChanges,
              textMs: slow.textMs,
              stopsMs: slow.stopsMs,
              camMs: slow.camMs,
              routeMs: slow.routeMs,
              layoutMs: slow.layoutMs,
              isGc: slow.isGc
            }))
          }
        })
        gcCount = 0
        gcCountedSince = now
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
        ...unplaced(),
        stop,
        wx: worldX(stop.lon),
        wy: worldY(stop.lat),
        place: stop.place,
        placeName,
        platform,
        label: "",
        relX: 0,
        relY: 0,
        consideredAt: 0,
        placeAvgX: 0,
        placeAvgY: 0,
        placeMinIndex: -1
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
      let sheetUpdatedAt = 0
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
        sheetUpdatedAt = performance.now()
        areaForSheet = area
        updateWanted()
      }
      const isSheetDue = () =>
        !isGestureActive() || performance.now() - sheetUpdatedAt >= AREA_GESTURE_SHEET_MS
      const reportArea = (shouldUpdateSheet: boolean, delaySheetMs = 0) => {
        clearTimeout(pendingReport)
        pendingReport = undefined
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
      map.setPadding({ top: 0, right: 0, bottom: padBottom, left: 0 })
      reportArea(true)
      map.on("resize", fitPadding)
      onGestureEnd = () => {
        if (!isGestureActive()) reportArea(true)
      }
      map.on("movestart", () => {
        clearTimeout(pendingSheetUpdate)
      })
      const reportAreaWhenDue = () => reportArea(isSheetDue())
      map.on("move", () => {
        if (pendingReport === undefined) {
          pendingReport = setTimeout(reportAreaWhenDue, Math.max(0, reportedAt + AREA_REPORT_MS - performance.now()))
        }
      })
      map.on("moveend", () => {
        emitAlerts()
        if (isGestureActive()) {
          clearTimeout(pendingReport)
          pendingReport = setTimeout(reportAreaWhenDue, Math.max(0, reportedAt + AREA_REPORT_MS - performance.now()))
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
      let debugTimer: ReturnType<typeof setInterval> | undefined
      const renderMap = map._render
      const timedRenderMap = (paintStartTimeStamp: number) => {
        const startedAt = performance.now()
        renderMap.call(map, paintStartTimeStamp)
        frameMapMs += performance.now() - startedAt
        return map
      }
      const getLabel = renderer.getLabel
      const timedGetLabel: typeof getLabel = (text, style) => {
        if (renderer.hasLabel(text, style)) return getLabel.call(renderer, text, style)
        const startedAt = performance.now()
        const label = getLabel.call(renderer, text, style)
        frameTextMs += performance.now() - startedAt
        return label
      }
      const easeTo = map.easeTo
      const timedEaseTo = (...easeArgs: Parameters<typeof easeTo>) => {
        const startedAt = performance.now()
        easeTo.apply(map, easeArgs)
        frameCamMs += performance.now() - startedAt
        return map
      }
      const fitBounds = map.fitBounds
      const timedFitBounds = (...fitArgs: Parameters<typeof fitBounds>) => {
        const startedAt = performance.now()
        fitBounds.apply(map, fitArgs)
        frameCamMs += performance.now() - startedAt
        return map
      }
      const countTile = (event: maplibregl.MapSourceDataEvent) => {
        if (event.tile !== undefined) frameTiles++
      }
      const domChanges = new MutationObserver((records) => {
        for (const record of records) {
          const element = record.target instanceof Element ? record.target : record.target.parentElement
          if (element?.closest(".debug") == null) {
            frameDomChanges++
            isLayoutPending = true
          }
        }
      })
      const syncDebugTimer = () => {
        clearInterval(debugTimer)
        debugTimer = undefined
        map._render = renderMap
        renderer.getLabel = getLabel
        map.easeTo = easeTo
        map.fitBounds = fitBounds
        map.off("sourcedata", countTile)
        domChanges.disconnect()
        if (!filters.isDebugOpen) return
        debugTimer = setInterval(emitDebug, DEBUG_REPORT_MS)
        map._render = timedRenderMap
        renderer.getLabel = timedGetLabel
        map.easeTo = timedEaseTo
        map.fitBounds = timedFitBounds
        map.on("sourcedata", countTile)
        domChanges.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true })
      }
      syncDebugTimer()
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          clearInterval(debugTimer)
          domChanges.disconnect()
        })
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
        if (filters.isDebugOpen) {
          bucketAt(performance.now()).streamBytes += totalLength
          sessionBytes += totalLength
        }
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
            followTargetZoom = map.getZoom() < STOP_NAME_MIN_ZOOM ? STOP_NAME_MIN_ZOOM : null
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
          const isDebugReset = latest.debugResetCount !== filters.debugResetCount || (latest.isDebugOpen && !filters.isDebugOpen)
          const isDebugToggling = latest.isDebugOpen !== filters.isDebugOpen
          const isSheetMoving = latest.isSheetFolded !== filters.isSheetFolded
          const isReconnecting = latest.debugReconnectCount !== filters.debugReconnectCount
          const debugJump = latest.debugJump !== null && latest.debugJump.count !== filters.debugJump?.count
            ? latest.debugJump.place
            : null
          filters = latest
          if (isDebugReset) resetDebugStats()
          if (isDebugToggling) syncDebugTimer()
          if (isReconnecting) activeTransport?.close()
          if (isSheetMoving) fitPadding()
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
            routeStopIds = latest.routeStopIds
            passedStopIds = latest.passedStopIds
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
                if (!filters.isDebugOpen) return
                bucketAt(performance.now()).streamBytes += chunk.byteLength
                sessionBytes += chunk.byteLength
              })
            ),
            Stream.decodeText,
            Stream.splitLines,
            Stream.mapEffect((line) =>
              Effect.try(() => {
                if (line.length === 0) return null as Uint8Array | null
                if (filters.isDebugOpen) bucketAt(performance.now()).streamMessages++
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
                const added: TrackedVehicle = {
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
                  wx: 0,
                  wy: 0,
                  ...unplaced()
                }
                vehicles.set(info.id, added)
                vehicleList.push(added)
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
                const added: TrackedVehicle = {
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
                  wx: 0,
                  wy: 0,
                  ...unplaced()
                }
                vehicles.set(info.id, added)
                vehicleList.push(added)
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

          if (!filters.isDebugOpen) return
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
      interface StopHit {
        id: string
        isLabel: boolean
        wx: number
        wy: number
        ox: number
        oy: number
        halfW: number
        halfH: number
      }
      const newStopHit = (): StopHit => ({ id: "", isLabel: false, wx: 0, wy: 0, ox: 0, oy: 0, halfW: 0, halfH: 0 })
      interface PlaceBox {
        stopId: string
        place: string
        name: string
        count: number
        priority: number
        wx: number
        wy: number
        x: number
        y: number
        left: number
        right: number
        top: number
        bottom: number
        order: number
        placeOrder: number
        batchBuild: number
        nextInPlace: PlaceBox | null
        lastInPlace: PlaceBox | null
      }
      const newPlaceBox = (): PlaceBox => ({
        stopId: "",
        place: "",
        name: "",
        count: 0,
        priority: 0,
        wx: 0,
        wy: 0,
        x: 0,
        y: 0,
        left: 0,
        right: 0,
        top: 0,
        bottom: 0,
        order: 0,
        placeOrder: 0,
        batchBuild: 0,
        nextInPlace: null,
        lastInPlace: null
      })
      const byLabelPriority = (a: PlaceBox, b: PlaceBox) =>
        b.priority - a.priority || a.placeOrder - b.placeOrder || a.order - b.order
      const drawnPills: Array<TrackedVehicle> = []
      let drawnPillCount = 0
      const drawnCircles: Array<TrackedVehicle> = []
      let drawnCircleCount = 0
      const stopHits = new ScratchList<StopHit>()
      const selectedStopMarks = new ScratchList<StopHit>()
      const placeBoxes = new ScratchList<PlaceBox>()
      const firstPlaceBoxes = new Map<string, PlaceBox>()
      const stopIconBoxes = new BoxGrid()
      const labelBoxes = new BoxGrid()
      const vehicleBundles = new Bundles<TrackedVehicle>()
      const stopBundles = new Bundles<TrackedStop>()
      const stopDots = new ScratchList<TrackedStop>()
      const missingShapes: Array<PendingShape> = []
      const dotTileRange = emptyTileRange()
      const stopTileRange = emptyTileRange()
      const tapPoint = { x: 0, y: 0 }

      let drawnRoute: Shape | null = null
      let routeColor = OTHER_COLOR
      let stopAnchorWx = 0
      let stopAnchorWy = 0
      let placementBuild = 0
      let batchBuild = 0
      let placedStopsZoom = NaN
      let placedStopsBearing = NaN
      let placedStopsVersion = -1
      let placedSelectedStopId = ""
      let isStopBatchStale = true
      let stopBatchRouteColor = OTHER_COLOR
      let stopBatchIsDark = false
      let stopBatchAtlasGeneration = -1
      let faintStopsVersion = -1
      let faintStopsIsDark = false
      let wasActiveStopSlide = false
      let wasShowingAllStops = false
      let wasShowingFaintStops = false
      let allStopsShownAt = 0
      let faintStopsShownAt = 0
      let shownLocation: { lon: number; lat: number; accuracy: number } | null = null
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
      const pillHalfWidth = (route: string) =>
        route.length <= 1 ? PILL_HALF_HEIGHT : Math.max(PILL_HALF_HEIGHT, textWidth(route) / 2 + PILL_PADDING_X)

      map.on("click", (event) => {
        const { x, y } = event.point
        updateCamera()

        // 1. Exact hits: vehicle pills -> stop/hub markers -> stop/place labels
        let bestVehicleId: string | undefined
        let bestVehicleDist = Infinity
        for (let i = drawnPillCount - 1; i >= 0; i--) {
          const tracked = drawnPills[i]!
          projectDelta(worldX(tracked.motion.lon), worldY(tracked.motion.lat), cam, tapPoint)
          const dx = Math.max(0, Math.abs(x - (tapPoint.x + tracked.offset[0])) - pillHalfWidth(tracked.vehicle.route))
          const dy = Math.max(0, Math.abs(y - (tapPoint.y + tracked.offset[1])) - PILL_HALF_HEIGHT)
          if (dx === 0 && dy === 0) {
            Queue.offerUnsafe(queue, { _tag: "TappedVehicle", id: tracked.vehicle.id })
            return
          }
          const d = Math.hypot(dx, dy)
          if (d <= TAP_RADIUS_PIXELS && d < bestVehicleDist) {
            bestVehicleDist = d
            bestVehicleId = tracked.vehicle.id
          }
        }
        let exactLabelId: string | undefined
        let bestStopId: string | undefined
        let bestStopDist = Infinity
        let bestLabelId: string | undefined
        let bestLabelDist = Infinity
        for (let i = stopHits.count - 1; i >= 0; i--) {
          const hit = stopHits.items[i]!
          projectDelta(hit.wx, hit.wy, cam, tapPoint)
          const dx = Math.max(0, Math.abs(x - (tapPoint.x + hit.ox)) - hit.halfW)
          const dy = Math.max(0, Math.abs(y - (tapPoint.y + hit.oy)) - hit.halfH)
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
          for (let i = drawnCircleCount - 1; i >= 0; i--) {
            const tracked = drawnCircles[i]!
            projectDelta(worldX(tracked.motion.lon), worldY(tracked.motion.lat), cam, tapPoint)
            const d = Math.hypot(x - (tapPoint.x + tracked.offset[0]), y - (tapPoint.y + tracked.offset[1])) - MARKER_RADIUS
            if (d <= TAP_RADIUS_PIXELS && d < bestVehicleDist) {
              bestVehicleDist = d
              bestVehicleId = tracked.vehicle.id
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
        for (let t = 0; t < dotTileRange.keys.length; t++) {
          const dots = dotTiles.get(dotTileRange.keys[t]!)
          if (dots === undefined) continue
          for (let i = 0; i < dots.length; i += 4) {
            projectDelta(dots[i + 2]!, dots[i + 3]!, cam, tapPoint)
            const d = Math.hypot(x - tapPoint.x, y - tapPoint.y) - FAINT_STOP_RADIUS
            if (d <= TAP_RADIUS_PIXELS && d < bestDist) {
              bestDist = d
              bestFaint = [dots[i]!, dots[i + 1]!]
            }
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

        const resolvePoint = (id: string): [number, number] | null => {
          const v = vehicles.get(id)
          if (v !== undefined) return [v.motion.lon, v.motion.lat]
          const known = knownStopPositions.get(id)?.position
          if (known !== undefined) return [known[0], known[1]]
          const stop = trackedStops.get(id)?.stop ?? hubStops.get(id)?.stop
          return stop === undefined ? null : [stop.lon, stop.lat]
        }

        const pushRing = (
          batch: RectBatch,
          wx: number,
          wy: number,
          ox: number,
          oy: number,
          halfW: number,
          halfH: number,
          gap: number,
          alpha: number,
          colors: StopColors
        ) => {
          const ringW = halfW + gap + SELECTION_RING_WIDTH
          const ringH = halfH + gap + SELECTION_RING_WIDTH
          const outer = SELECTION_OUTLINE_PIXELS
          const outline = colors.outline
          const fill = colors.selectedFill
          pushRect(batch, wx, wy, ox, oy, ringW + outer, ringH + outer, ringH + outer, SELECTION_RING_WIDTH + 2 * outer, 0, 0, 0, 0, outline[0] / 255, outline[1] / 255, outline[2] / 255, alpha)
          pushRect(batch, wx, wy, ox, oy, ringW, ringH, ringH, SELECTION_RING_WIDTH, 0, 0, 0, 0, fill[0] / 255, fill[1] / 255, fill[2] / 255, alpha)
        }

        const pushSelectionRing = (
          batch: RectBatch,
          wx: number,
          wy: number,
          ox: number,
          oy: number,
          halfW: number,
          halfH: number,
          colors: StopColors,
          now: number
        ) => {
          pushRing(batch, wx, wy, ox, oy, halfW, halfH, SELECTION_RING_GAP_PIXELS, 1, colors)
          if (ping === null) return
          const t = (now - ping.startedAt) / PING_MS
          if (t < 0 || t > 1) return
          const grow = PING_GROW_PIXELS * (1 - (1 - t) ** 3)
          pushRing(batch, wx, wy, ox, oy, halfW, halfH, SELECTION_RING_GAP_PIXELS + grow, 1 - t, colors)
        }

        const isHubCollapsed = (placeId: string, zoom: number, isShowingAllStops: boolean) =>
          hubStops.has(placeId) &&
          (isShowingAllStops || placeId === filters.selectedId) &&
          zoom < (hubExpandZoom.get(placeId) ?? HUB_MIN_ZOOM)

        const considerStop = (tracked: TrackedStop, zoom: number, isShowingAllStops: boolean, isShowingStopCodes: boolean) => {
          if (tracked.consideredAt === placementBuild) return
          tracked.consideredAt = placementBuild
          const { id } = tracked.stop
          const isHub = hubStops.has(id)
          const isSelectedStop = id === filters.selectedId || tracked.place === filters.selectedId
          const isSpecial = routeStops.has(id) || passedStops.has(id) || isSelectedStop
          const isTrain = tracked.stop.mode === "train"
          const isTrainTrack = isTrain && !isHub && hubStops.has(tracked.place)
          const isHubWanted = isShowingAllStops || id === filters.selectedId
          const isShown = isHub
            ? isHubWanted && (isTrain || isHubCollapsed(id, zoom, isShowingAllStops))
            : isSpecial || (isShowingAllStops && !isTrainTrack && (tracked.stop.isDetached === true || !isHubCollapsed(tracked.place, zoom, isShowingAllStops)))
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
          tracked.label = text
          tracked.relX = dx * cam.cosB + dy * cam.sinB
          tracked.relY = -dx * cam.sinB + dy * cam.cosB
          tracked.x = cam.centerScreenX + tracked.relX
          tracked.y = cam.centerScreenY + tracked.relY
          tracked.halfWidth = isDot
            ? dotHalfW
            : text.length <= 1
            ? STOP_HALF_HEIGHT
            : Math.max(STOP_HALF_HEIGHT, textWidth(text) * STOP_FONT_SIZE / PILL_FONT_SIZE / 2 + STOP_PADDING_X)
          tracked.halfHeight = isDot ? dotHalfH : STOP_HALF_HEIGHT
          if (isDetailed) stopBundles.placed.add(tracked)
          else stopDots.add(tracked)
        }

        const emitStop = (tracked: TrackedStop, isDark: boolean, bearing: number, isShowingStopCodes: boolean) => {
          const { stop, wx, wy, offset } = tracked
          const stopColors = isDark ? DARK_STOP_COLORS : LIGHT_STOP_COLORS
          const isSelected = stop.id === filters.selectedId || stop.place === filters.selectedId
          const isOnRoute = routeStops.has(stop.id)
          const isPassed = passedStops.has(stop.id)
          const isHub = hubStops.has(stop.id)
          const mode = stop.mode ?? "bus"
          const modeBorder = (isDark ? DARK_STOP_MODE_COLORS[mode] : LIGHT_STOP_MODE_COLORS[mode]) ?? stopColors.border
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
              if (multiModes.length === 2) {
                for (let i = 0; i < 2; i++) {
                  const pc = MODE_COLORS[multiModes[i]!] ?? OTHER_COLOR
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
                  const pc = MODE_COLORS[multiModes[i]!] ?? OTHER_COLOR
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
                  const pc = MODE_COLORS[multiModes[i]!] ?? OTHER_COLOR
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
          } else if (tracked.label === "") {
            halfW = STOP_RADIUS
            halfH = STOP_RADIUS
            pushRect(stopDotBatch, wx, wy, ox, oy, halfW, halfH, halfW, borderWidth, fr, fg, fb, 1, br, bg, bb, 1)
          } else {
            halfW = tracked.halfWidth
            halfH = tracked.halfHeight
            pushRect(stopRectBatch, wx, wy, ox, oy, halfW, halfH, STOP_HALF_HEIGHT, borderWidth, fr, fg, fb, 1, br, bg, bb, 1)
            const glyph = renderer.getLabel(tracked.label, "stopCode")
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
            const arrowSize = tracked.label === "" ? 4.2 : 4.8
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
          const hit = stopHits.reuse(newStopHit)
          hit.id = stop.id
          hit.isLabel = false
          hit.wx = wx
          hit.wy = wy
          hit.ox = ox
          hit.oy = oy
          hit.halfW = halfW
          hit.halfH = halfH
          if (isSelected) selectedStopMarks.add(hit)
        }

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
              !wasActiveStopSlide &&
              ping === null &&
              !filters.isFollowing &&
              (filters.focusId === null || filters.focusId === focusedId)
            ) {
              const minIntervalMs = zoom >= SMOOTH_IDLE_MIN_ZOOM ? 16 : zoom >= DETAIL_MIN_ZOOM ? 33 : 66
              if (now - lastRenderedAt < minIntervalMs) return
            }
          } else {
            drawnInMapRender = true
          }
          lastRenderedAt = now
          const drawStartedAt = filters.isDebugOpen ? performance.now() : 0
          const frameSeconds = Math.max(0, now - previousFrame) / 1000
          const isResuming = frameSeconds > RESUME_AFTER_SECONDS
          previousFrame = now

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
              const pairDist = context !== null ? metersBetween(center[0], center[1], context[0], context[1]) : 0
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
                    maxZoom: Math.max(zoom, STOP_NAME_MIN_ZOOM),
                    duration: 500
                  }
                )
              } else {
                map.easeTo({
                  center,
                  zoom: Math.max(zoom, STOP_NAME_MIN_ZOOM),
                  padding: { top: 0, right: 0, bottom: padBottom, left: 0 }
                })
              }
            }
          }

          if (ping !== null && (ping.id !== filters.selectedId || now > ping.startedAt + PING_MS)) {
            ping = null
          }
          const selectionColors = darkScheme.matches ? DARK_STOP_COLORS : LIGHT_STOP_COLORS

          updateCamera()
          renderer.resize(cam.width, cam.height, cam.dpr)
          const atlasGenStart = renderer.atlasGeneration
          const west = view.west
          const east = view.east
          const south = view.south
          const north = view.north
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

          drawnCircleCount = 0
          drawnPillCount = 0
          vehicleBundles.placed.clear()
          let selectedRoute: Shape | null = null
          let selectedColor = OTHER_COLOR
          const fadeStep = frameSeconds * 1000 / FADE_MS
          const ringDecay = 1 - Math.exp(-frameSeconds / RING_FADE_SECONDS)
          const activeModes = filters.modes

          let keptVehicles = 0
          for (let i = 0; i < vehicleList.length; i++) {
            const tracked = vehicleList[i]!
            const id = tracked.vehicle.id
            if (now - tracked.seenAt > tracked.forgetAfterMs) {
              vehicles.delete(id)
              if (id === filters.selectedId) showSelected(null)
              continue
            }
            vehicleList[keptVehicles++] = tracked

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
            step(motion, report, shape, plan, predictMs, frameSeconds, isResuming || tracked.isAway)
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
              drawnCircles[drawnCircleCount++] = tracked

              if (id === filters.selectedId) {
                pushSelectionRing(selectedVehicleBatch, wx, wy, ox, oy, MARKER_RADIUS, MARKER_RADIUS, selectionColors, now)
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
            tracked.wx = wx
            tracked.wy = wy
            projectDelta(wx, wy, cam, tracked)
            tracked.halfWidth = pillHalfWidth(route)
            tracked.halfHeight = PILL_HALF_HEIGHT
            vehicleBundles.placed.add(tracked)
          }
          if (keptVehicles < vehicleList.length) vehicleList.length = keptVehicles

          if (missingShapes.length > 0) {
            queueShapes(missingShapes)
            missingShapes.length = 0
          }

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
                  maxZoom: STOP_NAME_MIN_ZOOM,
                  duration: 500
                }
              )
            }
          }
          if (selectedRoute !== drawnRoute) {
            const routeStartedAt = filters.isDebugOpen ? performance.now() : 0
            drawnRoute = selectedRoute
            routeColor = selectedColor
            if (selectedRoute !== null) map.setPaintProperty("selected-route", "line-color", `rgb(${routeColor.join(",")})`)
            map.getSource<GeoJSONSource>("selected-route")?.setData({
              type: "FeatureCollection",
              features: selectedRoute === null ? [] : [{
                type: "Feature",
                geometry: { type: "LineString", coordinates: shapeCoordinates(selectedRoute) },
                properties: {}
              }]
            })
            if (filters.isDebugOpen) frameRouteMs += performance.now() - routeStartedAt
          }

          const stopsStartedAt = filters.isDebugOpen ? performance.now() : 0
          const isShowingAllStops = zoom >= STOP_MIN_ZOOM
          const isShowingStopCodes = zoom >= STOP_NAME_MIN_ZOOM
          const isShowingFaintStops = !isShowingAllStops && zoom >= FAINT_STOP_MIN_ZOOM
          if (isShowingAllStops && !wasShowingAllStops) allStopsShownAt = now
          if (isShowingFaintStops && !wasShowingFaintStops) faintStopsShownAt = now
          wasShowingAllStops = isShowingAllStops
          wasShowingFaintStops = isShowingFaintStops
          const stopsOpacity = 1 - (1 - Math.min(1, (now - allStopsShownAt) / FADE_MS)) ** 3
          const faintStopsOpacity = 1 - (1 - Math.min(1, (now - faintStopsShownAt) / FADE_MS)) ** 3
          const isDark = darkScheme.matches
          const stopColors = isDark ? DARK_STOP_COLORS : LIGHT_STOP_COLORS

          if (isShowingFaintStops) {
            const isFaintTilesChanged = updateTileRange(dotTileRange, west, south, east, north, Math.floor(zoom), 0)
            if (isFaintTilesChanged || stopsVersion !== faintStopsVersion || isDark !== faintStopsIsDark) {
              faintStopsVersion = stopsVersion
              faintStopsIsDark = isDark
              resetRectBatch(faintBatch, cam.centerWx, cam.centerWy)
              const br = stopColors.border[0] / 255
              const bg = stopColors.border[1] / 255
              const bb = stopColors.border[2] / 255
              for (let t = 0; t < dotTileRange.keys.length; t++) {
                const dots = dotTiles.get(dotTileRange.keys[t]!)
                if (dots === undefined) continue
                for (let i = 0; i < dots.length; i += 4) {
                  pushRect(faintBatch, dots[i + 2]!, dots[i + 3]!, 0, 0, FAINT_STOP_RADIUS, FAINT_STOP_RADIUS, FAINT_STOP_RADIUS, 0, br, bg, bb, 1, 0, 0, 0, 0)
                }
              }
              faintBatch.version++
            }
          } else if (dotTileRange.zoom !== -1) {
            dotTileRange.zoom = -1
            dotTileRange.keys = []
            resetRectBatch(faintBatch, cam.centerWx, cam.centerWy)
            faintBatch.version++
          }

          const selectedStopId = filters.selectedId === null || vehicles.has(filters.selectedId) ? "" : filters.selectedId
          const isStopTilesChanged = isShowingAllStops && updateTileRange(stopTileRange, west, south, east, north, STOP_TILE_ZOOM, 0)
          const isPlacementsRebuilt = isStopTilesChanged ||
            zoom !== placedStopsZoom ||
            bearing !== placedStopsBearing ||
            stopsVersion !== placedStopsVersion ||
            selectedStopId !== placedSelectedStopId
          if (isPlacementsRebuilt) {
            placedStopsZoom = zoom
            placedStopsBearing = bearing
            placedStopsVersion = stopsVersion
            placedSelectedStopId = selectedStopId
            placementBuild++
            stopAnchorWx = cam.centerWx
            stopAnchorWy = cam.centerWy
            stopBundles.placed.clear()
            stopDots.clear()
            if (isShowingAllStops) {
              for (let t = 0; t < stopTileRange.keys.length; t++) {
                const entry = stopTileEntries.get(stopTileRange.keys[t]!)
                if (entry === undefined) continue
                for (let i = 0; i < entry.stops.length; i++) considerStop(entry.stops[i]!, zoom, isShowingAllStops, isShowingStopCodes)
                for (let i = 0; i < entry.hubs.length; i++) considerStop(entry.hubs[i]!, zoom, isShowingAllStops, isShowingStopCodes)
              }
            }
            for (let i = 0; i < specialStops.length; i++) considerStop(specialStops[i]!, zoom, isShowingAllStops, isShowingStopCodes)
            if (!isShowingAllStops) {
              for (let i = 0; i < routeStopIds.length; i++) {
                const s = trackedStops.get(routeStopIds[i]!)
                if (s !== undefined) considerStop(s, zoom, isShowingAllStops, isShowingStopCodes)
              }
              for (let i = 0; i < passedStopIds.length; i++) {
                const s = trackedStops.get(passedStopIds[i]!)
                if (s !== undefined) considerStop(s, zoom, isShowingAllStops, isShowingStopCodes)
              }
              if (filters.selectedId !== null) {
                const h = hubStops.get(filters.selectedId)
                if (h !== undefined) {
                  considerStop(h, zoom, isShowingAllStops, isShowingStopCodes)
                } else {
                  const s = trackedStops.get(filters.selectedId)
                  if (s !== undefined) {
                    considerStop(s, zoom, isShowingAllStops, isShowingStopCodes)
                  } else if (filters.selectedId.startsWith("place:")) {
                    for (const member of trackedStops.values()) {
                      if (member.place === filters.selectedId) considerStop(member, zoom, isShowingAllStops, isShowingStopCodes)
                    }
                  }
                }
              }
            }
            stopBundles.group(zoom >= GROUP_MIN_ZOOM)
          }

          let hasActiveStopSlide = false
          if (isPlacementsRebuilt || wasActiveStopSlide) {
            for (let i = 0; i < stopDots.count; i++) {
              if (slideToZero(stopDots.items[i]!, now, isResuming)) hasActiveStopSlide = true
            }
            const { grouped, roots } = stopBundles
            for (let r = 0; r < roots.count; r++) {
              const root = roots.items[r]!
              if (arrangeStopBundle(grouped.items, root.groupStart, root.groupEnd, now, isResuming)) hasActiveStopSlide = true
            }
          }

          const atlasGeneration = renderer.atlasGeneration
          const needsStopRebuild = isStopBatchStale ||
            isPlacementsRebuilt ||
            routeColor !== stopBatchRouteColor ||
            isDark !== stopBatchIsDark ||
            atlasGeneration !== stopBatchAtlasGeneration ||
            hasActiveStopSlide ||
            wasActiveStopSlide
          wasActiveStopSlide = hasActiveStopSlide

          if (needsStopRebuild) {
            batchBuild++
            stopHits.clear()
            selectedStopMarks.clear()
            placeBoxes.clear()
            stopIconBoxes.clear()
            resetArrowBatch(stopArrowBatch, stopAnchorWx, stopAnchorWy)
            resetRectBatch(stopDotBatch, stopAnchorWx, stopAnchorWy)
            resetRectBatch(stopRectBatch, stopAnchorWx, stopAnchorWy)
            resetTextBatch(stopCodeBatch, stopAnchorWx, stopAnchorWy)
            resetTextBatch(stopNameBatch, stopAnchorWx, stopAnchorWy)
            for (let i = 0; i < stopDots.count; i++) emitStop(stopDots.items[i]!, isDark, bearing, isShowingStopCodes)
            const { grouped } = stopBundles
            for (let i = 0; i < grouped.count; i++) {
              const p = grouped.items[i]!
              emitStop(p, isDark, bearing, isShowingStopCodes)
              const left = p.relX + p.offset[0] - p.halfWidth
              const right = p.relX + p.offset[0] + p.halfWidth
              const top = p.relY + p.offset[1] - p.halfHeight
              const bottom = p.relY + p.offset[1] + p.halfHeight
              stopIconBoxes.add(left, right, top, bottom)
              const isSelectedStop = p.stop.id === filters.selectedId || p.place === filters.selectedId
              const priority = isSelectedStop ? Number.MAX_SAFE_INTEGER : STOP_LABEL_PRIORITY[p.stop.mode ?? "bus"] ?? 1
              const stored = firstPlaceBoxes.get(p.place)
              const firstBox = stored !== undefined && stored.batchBuild === batchBuild && stored.place === p.place ? stored : null
              let near: PlaceBox | null = null
              for (let box = firstBox; box !== null; box = box.nextInPlace) {
                if (
                  left - box.right < PLACE_LABEL_GAP_PIXELS && box.left - right < PLACE_LABEL_GAP_PIXELS &&
                  top - box.bottom < PLACE_LABEL_GAP_PIXELS && box.top - bottom < PLACE_LABEL_GAP_PIXELS
                ) {
                  near = box
                  break
                }
              }
              if (near === null) {
                const box = placeBoxes.reuse(newPlaceBox)
                box.stopId = p.stop.id
                box.place = p.place
                box.name = p.placeName
                box.count = 1
                box.priority = priority
                box.wx = p.wx
                box.wy = p.wy
                box.x = p.relX
                box.y = p.relY
                box.left = left
                box.right = right
                box.top = top
                box.bottom = bottom
                box.order = placeBoxes.count
                box.batchBuild = batchBuild
                box.nextInPlace = null
                if (firstBox === null) {
                  box.placeOrder = box.order
                  box.lastInPlace = box
                  firstPlaceBoxes.set(p.place, box)
                } else {
                  box.placeOrder = firstBox.placeOrder
                  box.lastInPlace = null
                  firstBox.lastInPlace!.nextInPlace = box
                  firstBox.lastInPlace = box
                }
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

          if (filters.isDebugOpen) frameStopsMs += performance.now() - stopsStartedAt
          vehicleBundles.group(zoom >= GROUP_MIN_ZOOM)
          const vehicleGroups = vehicleBundles.grouped
          const vehicleRoots = vehicleBundles.roots
          for (let r = 0; r < vehicleRoots.count; r++) {
            const root = vehicleRoots.items[r]!
            arrangeVehicleBundle(vehicleGroups.items, root.groupStart, root.groupEnd, now, isResuming)
          }

          for (let i = 0; i < vehicleGroups.count; i++) {
            const tracked = vehicleGroups.items[i]!
            const { heading } = tracked.motion
            const wx = tracked.wx
            const wy = tracked.wy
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
              tracked.halfWidth,
              tracked.halfHeight,
              tracked.halfHeight,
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
            const glyph = renderer.getLabel(tracked.vehicle.route, "pill")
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
            drawnPills[drawnPillCount++] = tracked

            if (tracked.vehicle.id === filters.selectedId) {
              pushSelectionRing(selectedVehicleBatch, wx, wy, ox, oy, tracked.halfWidth, tracked.halfHeight, selectionColors, now)
            }

            if (heading !== null) {
              const angle = (heading - bearing) * Math.PI / 180
              const eastDir = Math.sin(angle)
              const northDir = Math.cos(angle)
              const straight = tracked.halfWidth - tracked.halfHeight
              const sideReach = tracked.halfHeight / Math.abs(northDir)
              const reach = sideReach * Math.abs(eastDir) <= straight
                ? sideReach
                : straight * Math.abs(eastDir) + Math.sqrt(tracked.halfHeight ** 2 - (straight * northDir) ** 2)
              pushArrow(
                arrowBatch,
                wx,
                wy,
                ox + eastDir * (reach - ARROW_OVERLAP_PIXELS),
                oy - northDir * (reach - ARROW_OVERLAP_PIXELS),
                angle,
                tracked.halfHeight * ARROW_LENGTH_RATIO,
                cr,
                cg,
                cb,
                opacity
              )
            }
          }

          if (needsStopRebuild) {
            const labelsStartedAt = filters.isDebugOpen ? performance.now() : 0
            labelBoxes.clear()
            const nameStyle = isDark ? "stopNameDark" : "stopNameLight"
            let newStopLabels = 0
            let hasPendingStopLabels = false
            sortSlice(placeBoxes.items, 0, placeBoxes.count, byLabelPriority)
            for (let c = 0; c < placeBoxes.count; c++) {
              const box = placeBoxes.items[c]!
              const halfWidth = textWidth(box.name) * STOP_NAME_SIZE / PILL_FONT_SIZE / 2
              const midX = (box.left + box.right) / 2
              const labelLeft = midX - halfWidth
              const labelRight = midX + halfWidth
              const belowTop = box.bottom + STOP_NAME_GAP_PIXELS
              const aboveTop = box.top - STOP_NAME_GAP_PIXELS - STOP_NAME_SIZE
              const isBelowClear = !labelBoxes.overlaps(labelLeft, labelRight, belowTop, belowTop + STOP_NAME_SIZE)
              const isAboveClear = !labelBoxes.overlaps(labelLeft, labelRight, aboveTop, aboveTop + STOP_NAME_SIZE)
              let labelTop: number
              if (isBelowClear && !stopIconBoxes.overlaps(labelLeft, labelRight, belowTop, belowTop + STOP_NAME_SIZE)) {
                labelTop = belowTop
              } else if (isAboveClear && !stopIconBoxes.overlaps(labelLeft, labelRight, aboveTop, aboveTop + STOP_NAME_SIZE)) {
                labelTop = aboveTop
              } else if (isBelowClear) {
                labelTop = belowTop
              } else if (isAboveClear) {
                labelTop = aboveTop
              } else {
                continue
              }
              labelBoxes.add(labelLeft, labelRight, labelTop, labelTop + STOP_NAME_SIZE)
              if (!renderer.hasLabel(box.name, nameStyle)) {
                if (newStopLabels >= MAX_NEW_LABELS_PER_FRAME) {
                  hasPendingStopLabels = true
                  continue
                }
                newStopLabels++
              }
              const glyph = renderer.getLabel(box.name, nameStyle)
              const ox = midX - box.x
              const oy = labelTop + STOP_NAME_SIZE / 2 - box.y
              pushText(stopNameBatch, box.wx, box.wy, ox, oy, glyph.halfW, glyph.halfH, glyph.u0, glyph.v0, glyph.u1, glyph.v1, 1, 1, 1, 1)
              const hit = stopHits.reuse(newStopHit)
              hit.id = box.count > 1 ? box.place : box.stopId
              hit.isLabel = true
              hit.wx = box.wx
              hit.wy = box.wy
              hit.ox = ox
              hit.oy = oy
              hit.halfW = halfWidth
              hit.halfH = STOP_NAME_SIZE / 2
            }
            isStopBatchStale = hasPendingStopLabels
            stopBatchRouteColor = routeColor
            stopBatchIsDark = isDark
            stopBatchAtlasGeneration = atlasGeneration
            stopArrowBatch.version++
            stopDotBatch.version++
            stopRectBatch.version++
            stopCodeBatch.version++
            stopNameBatch.version++
            if (filters.isDebugOpen) frameStopsMs += performance.now() - labelsStartedAt
          }

          drawnVehicleCount = drawnPillCount + drawnCircleCount

          const targetLocation = myLocation[0]
          if (targetLocation !== undefined) {
            if (shownLocation === null) {
              locationAddedAt = now
              shownLocation = { lon: targetLocation.position[0], lat: targetLocation.position[1], accuracy: targetLocation.accuracy }
            }
            const glide = 1 - Math.exp(-frameSeconds / LOCATION_GLIDE_SECONDS)
            shownLocation.lon += (targetLocation.position[0] - shownLocation.lon) * glide
            shownLocation.lat += (targetLocation.position[1] - shownLocation.lat) * glide
            shownLocation.accuracy += (targetLocation.accuracy - shownLocation.accuracy) * glide
          }
          resetRectBatch(locationAccuracyBatch, cam.centerWx, cam.centerWy)
          resetRectBatch(locationDotBatch, cam.centerWx, cam.centerWy)
          if (shownLocation !== null) {
            const locWx = worldX(shownLocation.lon)
            const locWy = worldY(shownLocation.lat)
            const locationOpacity = 1 - (1 - Math.min(1, (now - locationAddedAt) / FADE_MS)) ** 3
            const locationScale = APPEAR_SCALE + (1 - APPEAR_SCALE) * locationOpacity
            const accuracyOpacity = Math.min(1, Math.max(0,
              (shownLocation.accuracy - LOCATION_ACCURACY_HIDDEN_METERS) / (LOCATION_ACCURACY_SHOWN_METERS - LOCATION_ACCURACY_HIDDEN_METERS)
            ))
            const lr = LOCATION_COLOR[0] / 255
            const lg = LOCATION_COLOR[1] / 255
            const lb = LOCATION_COLOR[2] / 255
            if (accuracyOpacity > 0) {
              const metersPerPixel = EARTH_CIRCUMFERENCE_METERS * Math.cos(shownLocation.lat * Math.PI / 180) / cam.worldSize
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
          for (let i = 0; i < selectedStopMarks.count; i++) {
            const mark = selectedStopMarks.items[i]!
            pushSelectionRing(selectedStopBatch, mark.wx, mark.wy, mark.ox, mark.oy, mark.halfW, mark.halfH, selectionColors, now)
          }
          if (atlasResetThisFrame) {
            isStopBatchStale = true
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

          if (filters.isDebugOpen) {
            const drawElapsed = performance.now() - drawStartedAt
            frameOursMs += drawElapsed
            if (fromMapRender) frameMapMs -= drawElapsed
            const drawBucket = bucketAt(now)
            if (drawElapsed > drawBucket.maxDrawMs) drawBucket.maxDrawMs = drawElapsed
          }

          updateCamera()
          const shownPadBottom = view.padBottom
          if (shownPadBottom !== padBottom && !isGestureActive()) {
            const padding = { top: 0, right: 0, bottom: padBottom, left: 0 }
            if (isPaddingEased) {
              map.jumpTo({ center: map.unproject([mapWidth / 2, (mapHeight - padBottom) / 2]), padding })
            } else {
              isPaddingEased = true
              map.easeTo({ padding, duration: 400, easing: (t) => 1 - (1 - t) ** 3 })
            }
          }

          if (filters.isFollowing && filters.selectedId !== null && !isGestureActive()) {
            const followed = vehicles.get(filters.selectedId)
            if (followed !== undefined) {
              updateCamera()
              const centerLng = view.centerLng
              const centerLat = view.centerLat
              const targetLon = followed.motion.lon
              const targetLat = followed.motion.lat
              const distM = metersBetween(centerLng, centerLat, targetLon, targetLat)
              if (!followLocked && distM < 0.5) followLocked = true
              const alpha = followLocked || isResuming ? 1 : 1 - Math.exp(-Math.max(frameSeconds, 1 / 120) / 0.12)
              const nextLon = followLocked ? targetLon : centerLng + (targetLon - centerLng) * alpha
              const nextLat = followLocked ? targetLat : centerLat + (targetLat - centerLat) * alpha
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
                Math.abs(centerLng - nextLon) > 1e-8 ||
                Math.abs(centerLat - nextLat) > 1e-8
              ) {
                map.jumpTo(nextZoom !== undefined ? { center: [nextLon, nextLat], zoom: nextZoom } : { center: [nextLon, nextLat] })
              }
            }
          }
        }

        renderFrame = doRender
        let lastFrameAt = 0
        let averageGapMs = 16
        let frame = requestAnimationFrame(function draw(now) {
          if (filters.isDebugOpen) {
            const gapMs = now - lastFrameAt
            if (gapMs > averageGapMs * SLOW_FRAME_RATIO && gapMs < 1000) {
              slowFrames = [
                { at: now, gapMs, oursMs: frameOursMs, mapMs: frameMapMs, tiles: frameTiles, domChanges: frameDomChanges, textMs: frameTextMs, stopsMs: frameStopsMs, camMs: frameCamMs, routeMs: frameRouteMs, layoutMs: frameLayoutMs, isGc: isGcSeen },
                ...slowFrames.slice(0, SLOW_FRAME_COUNT - 1)
              ]
            }
            if (gapMs < 1000) averageGapMs += (gapMs - averageGapMs) * 0.05
            lastFrameAt = now
            frameOursMs = 0
            frameMapMs = 0
            frameTiles = 0
            frameDomChanges = 0
            frameTextMs = 0
            frameStopsMs = 0
            frameCamMs = 0
            frameRouteMs = 0
            if (isGcSeen) gcCount++
            isGcSeen = false
            gcProbe.register({}, 0)
            frameLayoutMs = 0
            if (isLayoutPending) {
              isLayoutPending = false
              const layoutStartedAt = performance.now()
              void document.documentElement.offsetHeight
              frameLayoutMs = performance.now() - layoutStartedAt
            }
          }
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
