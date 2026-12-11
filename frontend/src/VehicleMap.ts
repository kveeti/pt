import { LayerExtension } from "@deck.gl/core"
import { MapboxOverlay } from "@deck.gl/mapbox"
import { IconLayer, ScatterplotLayer, TextLayer } from "@deck.gl/layers"
import { Mount } from "@effect/ui"
import { Effect, Queue, Schedule, Schema, Stream } from "effect"
import maplibregl, { type ExpressionSpecification, type GeoJSONSource } from "maplibre-gl"
import { type Motion, planFor, type Report, type Shape, step, toReport } from "./motion.ts"
import type { Area, Departure, Line, StopPanel, TripPanel } from "./SelectionPanel.ts"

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

export type MapEvent =
  | { readonly _tag: "TappedStop"; readonly id: string }
  | { readonly _tag: "TappedVehicle"; readonly id: string }
  | { readonly _tag: "TappedNothing" }
  | { readonly _tag: "ChangedVehicle"; readonly vehicle: SelectedVehicle }
  | { readonly _tag: "ChangedArea"; readonly area: typeof Area.Type }
  | { readonly _tag: "ChangedStopPanel"; readonly panel: StopPanel }
  | { readonly _tag: "ChangedTripPanel"; readonly panel: TripPanel }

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
}

interface Place {
  readonly id: string
  readonly name: string
  readonly lon: number
  readonly lat: number
  readonly isHub: boolean
  readonly mode?: Mode
}

interface StopTile {
  readonly stops: ReadonlyArray<Stop>
  readonly places: ReadonlyArray<Place>
}

interface SquareTrip {
  readonly id: string
  readonly route: string
  readonly mode: string
  readonly headsign: string
}

interface TileDepartures {
  readonly trips: ReadonlyArray<SquareTrip>
  readonly stops: ReadonlyArray<{
    readonly id: string
    readonly name: string
    readonly platform?: string
    readonly lon: number
    readonly lat: number
    readonly departures: ReadonlyArray<readonly [number, number, number]>
  }>
}

interface LiveTrip {
  readonly trip: string
  readonly vehicle: string | null
  readonly isCanceled: boolean
  readonly passedCount: number
  readonly arrivals: ReadonlyArray<number | null>
  readonly departures: ReadonlyArray<number | null>
  readonly skipped: ReadonlyArray<number>
  readonly tiles: ReadonlyArray<string>
}

type VehicleStatus = "running" | "offRoute" | "ended"

interface VehicleInfo {
  readonly id: string
  readonly mode: string
  readonly route: string
  readonly shape: string | null
  readonly trip: string | null
  readonly status: VehicleStatus
}

type LiveMessage =
  | { readonly vehicles: ReadonlyArray<readonly [number, string, string, string, string | null, string | null, VehicleStatus]> }
  | { readonly set: ReadonlyArray<LiveTrip>; readonly removed: ReadonlyArray<string> }

interface SquareStop {
  readonly id: string
  readonly name: string
  readonly platform?: string
  readonly lon: number
  readonly lat: number
  readonly departures: ReadonlyArray<{ readonly trip: SquareTrip; readonly time: number; readonly position: number }>
}

interface StopSchedule {
  readonly name: string
  readonly platform?: string
  readonly code: string
  readonly position: readonly [number, number] | null
  readonly trips: ReadonlyArray<SquareTrip>
  readonly departures: ReadonlyArray<readonly [number, number, number]>
}

interface TripSchedule {
  readonly route: string
  readonly mode: string
  readonly shape: string | null
  readonly headsign: string
  readonly stops: ReadonlyArray<{
    readonly id: string
    readonly name: string
    readonly platform?: string
    readonly arrival: number
    readonly departure: number
    readonly position: readonly [number, number] | null
  }>
}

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
  isAway: boolean
}

interface TrackedStop extends Sliding {
  readonly stop: Stop
  readonly place: string
  readonly placeName: string
  readonly platform: string
}

type Placement = {
  readonly id: string
  readonly text: string
  readonly x: number
  readonly y: number
  readonly halfWidth: number
  readonly halfHeight: number
} & (
  | { readonly kind: "vehicle"; readonly item: TrackedVehicle; readonly isPill: boolean }
  | { readonly kind: "stop"; readonly item: TrackedStop }
)

interface Marker {
  readonly id: string
  readonly key: string
  readonly text: string
  readonly position: [number, number]
  readonly color: [number, number, number]
  readonly ringWidth: number
  readonly offset: [number, number]
  readonly opacity: number
}

interface StopLabel {
  readonly key: string
  readonly stop: Stop
  readonly text: string
  readonly position: [number, number]
  readonly offset: [number, number]
}

interface StopMarker {
  readonly key: string
  readonly text: string
  readonly position: [number, number]
  readonly offset: [number, number]
  readonly textColor: [number, number, number]
  readonly fillColor: [number, number, number]
  readonly borderColor: [number, number, number]
  readonly borderWidth: number
}

const FORGET_AFTER_MS = 8000
const DETAIL_HOLD_MS = 3000
const DETAIL_KIND = 1
const DETAIL_TILE_ZOOM = 10
const DETAIL_MIN_ZOOM = 9
const FADE_MS = 400
const APPEAR_SCALE = 0.6
const KMH_PER_METERS_PER_SECOND = 3.6
const RESUME_AFTER_SECONDS = 0.5
const OFFSCREEN_MARGIN = 0.25
const LABEL_MIN_ZOOM = 13
const FAINT_STOP_MIN_ZOOM = 12
const STOP_MIN_ZOOM = 14
const STOP_NAME_MIN_ZOOM = 14
const GROUP_MIN_ZOOM = 14
const FOCUS_MIN_ZOOM = 15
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
const LOCATION_SHADOW = [
  { radius: 19, alpha: 2 },
  { radius: 17.5, alpha: 3 },
  { radius: 16, alpha: 4 },
  { radius: 15, alpha: 4 },
  { radius: 14, alpha: 5 },
  { radius: 13, alpha: 6 },
  { radius: 12, alpha: 5 }
]
const MARKER_RADIUS = 8
const AREA_RADIUS_PIXELS = 160
const AREA_REPORT_MS = 200
const MIN_AREA_RADIUS = 150
const MAX_AREA_RADIUS = 1000
const HOUR_SECONDS = 60 * 60
const STOP_TILE_ZOOM = 14
const MAX_DELAY_SECONDS = 30 * 60
const RECENT_SECONDS = 60
const LIVE_RECENT_SECONDS = 15
const AREA_REFRESH_MS = 1000
const DEPARTURES_THROTTLE_MS = 1000
const LINE_DEPARTURE_COUNT = 2
const DEPARTURE_COUNT = 20
const HISTORY_SECONDS = 10 * 60
const EARTH_CIRCUMFERENCE_METERS = 40_075_016.686
const METERS_PER_DEGREE = 111_320
const TILE_SIZE = 512
const WIDE_MIN_WIDTH = 640
const SHEET_HEIGHT_RATIO = 0.5
const STOP_RADIUS = 6.5
const HUB_RADIUS = 7
const HUB_CORNER_RADIUS = 3
const HUB_BORDER_WIDTH = 2
const FAINT_STOP_RADIUS = 2.5
const FAINT_STOP_OPACITY = 0.6
const STOP_FONT_SIZE = 12
const STOP_PADDING_X = 6.5
const STOP_PADDING_Y = 4
const STOP_TEXT_NUDGE_X = 0.75
const STOP_TEXT_NUDGE_Y = -0.4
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
const SELECTED_HALO_PIXELS = 7
const BUNDLE_SPLIT_GAP_PIXELS = 12
const BUNDLE_SLIDE_MS = 300
const BUNDLE_ROW_LENGTH = 5
const BUNDLE_GAP_PIXELS = 6
const ON_TOP = { depthCompare: "always", depthWriteEnabled: false } as const
const STACKED = { depthCompare: "less-equal", depthWriteEnabled: true } as const

class StackInDataOrder extends LayerExtension {
  static override extensionName = "StackInDataOrder"

  override getShaders() {
    return {
      inject: {
        "vs:DECKGL_FILTER_GL_POSITION": `
          float stackIndex = dot(geometry.pickingColor, vec3(1.0, 256.0, 65536.0));
          position.z = (-0.9 - stackIndex * 0.00001) * position.w;
        `
      }
    }
  }
}

const stackInDataOrder = new StackInDataOrder()
const PILL_FONT_SIZE = 12
const PILL_FONT = "600 12px system-ui, sans-serif"
const PILL_PADDING_X = 7
const PILL_PADDING_Y = 5
const PILL_HALF_HEIGHT = PILL_FONT_SIZE / 2 + PILL_PADDING_Y
const ARROW_LENGTH_RATIO = 0.5
const ARROW_OVERLAP_PIXELS = 1
const ARROW_ICON = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"><path d="M32 0 L64 32 L0 32 Z" fill="#fff"/></svg>'
)}`

const MODE_COLORS: Record<string, [number, number, number]> = {
  bus: [0, 122, 201],
  tram: [0, 152, 95],
  metro: [255, 99, 25],
  train: [140, 71, 153],
  ferry: [0, 185, 228]
}
const LIGHT_STOP_MODE_COLORS: Record<string, Color> = {
  bus: [35, 146, 222],
  tram: [34, 174, 121],
  metro: [248, 126, 68],
  train: [166, 102, 178],
  ferry: [42, 198, 234]
}
const OTHER_COLOR: [number, number, number] = [102, 102, 102]
const ENDED_COLOR: [number, number, number] = [170, 170, 170]
const mixColor = (a: Color, b: Color, amount: number): Color => [
  Math.round(a[0] + (b[0] - a[0]) * amount),
  Math.round(a[1] + (b[1] - a[1]) * amount),
  Math.round(a[2] + (b[2] - a[2]) * amount)
]

const speedKmh = (vehicle: Vehicle) =>
  vehicle.speed === null ? null : Math.round(vehicle.speed * KMH_PER_METERS_PER_SECOND)

const textEncoder = new TextEncoder()

const decodeDatagram = (bytes: Uint8Array, infos: ReadonlyMap<number, VehicleInfo>) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const isDetail = bytes[0] === DETAIL_KIND
  const vehicles: Array<Vehicle> = []
  let offset = 1
  const readNumber = () => {
    const value = view.getFloat32(offset, true)
    offset += 4
    return Number.isNaN(value) ? null : value
  }
  while (offset < bytes.length) {
    const info = infos.get(view.getUint32(offset, true))
    const identity = info === undefined ? undefined : {
      id: info.id,
      mode: info.mode,
      route: info.route,
      status: info.status,
      shape: info.shape
    }
    if (isDetail) {
      const flags = bytes[offset + 4]!
      const lat = view.getInt32(offset + 5, true) / 1e7
      const lon = view.getInt32(offset + 9, true) / 1e7
      const time = view.getUint32(offset + 13, true)
      offset += 17
      const speed = readNumber()
      const heading = readNumber()
      const acceleration = readNumber()
      const distance = readNumber()
      if (identity === undefined) continue
      vehicles.push({
        ...identity,
        lat,
        lon,
        time,
        speed,
        heading,
        acceleration,
        distance,
        isDoorOpen: flags & 1 ? (flags & 2) !== 0 : null,
        isAtStop: flags & 4 ? (flags & 8) !== 0 : null
      })
    } else {
      const lat = view.getInt32(offset + 4, true) / 1e7
      const lon = view.getInt32(offset + 8, true) / 1e7
      const time = view.getUint32(offset + 12, true)
      offset += 16
      const distance = readNumber()
      const speed = readNumber()
      if (identity === undefined) continue
      vehicles.push({
        ...identity,
        lat,
        lon,
        time,
        speed,
        heading: null,
        acceleration: null,
        distance,
        isDoorOpen: null,
        isAtStop: null
      })
    }
  }
  return { isDetail, vehicles }
}

const tileKeys = (west: number, south: number, east: number, north: number, zoom: number, margin: number) => {
  const scale = 2 ** zoom
  const tileX = (lon: number) => Math.floor((lon + 180) / 360 * scale)
  const tileY = (lat: number) => {
    const radians = lat * Math.PI / 180
    return Math.floor((1 - Math.log(Math.tan(radians) + 1 / Math.cos(radians)) / Math.PI) / 2 * scale)
  }
  const keys: Array<string> = []
  for (let x = tileX(west) - margin; x <= tileX(east) + margin; x++) {
    for (let y = tileY(north) - margin; y <= tileY(south) + margin; y++) {
      keys.push(`${zoom}/${x}/${y}`)
    }
  }
  return keys
}

const metersBetween = (a: { readonly lon: number; readonly lat: number }, b: { readonly lon: number; readonly lat: number }) =>
  Math.hypot((a.lon - b.lon) * Math.cos(b.lat * Math.PI / 180), a.lat - b.lat) * METERS_PER_DEGREE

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

const groupOverlapping = (placements: ReadonlyArray<Placement>, wasLinked: ReadonlySet<string>) => {
  const parents = placements.map((_, index) => index)
  const root = (index: number): number => {
    while (parents[index] !== index) index = parents[index]!
    return index
  }
  const byX = [...parents].sort((a, b) => placements[a]!.x - placements[b]!.x)
  const widest = placements.reduce((widest, placement) => Math.max(widest, placement.halfWidth), 0)
  const linked = new Set<string>()
  for (let order = 0; order < byX.length; order++) {
    const i = byX[order]!
    const a = placements[i]!
    const reach = a.x + a.halfWidth + widest + BUNDLE_SPLIT_GAP_PIXELS
    for (let next = order + 1; next < byX.length; next++) {
      const j = byX[next]!
      const b = placements[j]!
      if (b.x >= reach) break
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
  const groups = new Map<number, Array<Placement>>()
  placements.forEach((placement, index) => {
    const group = groups.get(root(index))
    if (group === undefined) groups.set(root(index), [placement])
    else group.push(placement)
  })
  return { groups: [...groups.values()], linked }
}

const arrangeBundles = (groups: ReadonlyArray<ReadonlyArray<Placement>>, now: number, isResuming: boolean) => {
  const arranged: Array<ReadonlyArray<Placement>> = []
  for (const group of groups) {
    const isBundled = group.length > 1
    const groupKey = isBundled ? group.map((placement) => placement.id).sort().join(",") : ""
    const isSameBundle = group.every((placement) => placement.item.bundleKey === groupKey)
    const sorted = !isBundled
      ? group
      : isSameBundle
      ? [...group].sort((a, b) => a.item.bundleIndex - b.item.bundleIndex)
      : [...group].sort((a, b) => a.x + a.item.offset[0] - (b.x + b.item.offset[0]) || a.id.localeCompare(b.id))
    const centerX = sorted.reduce((sum, placement) => sum + placement.x, 0) / sorted.length
    const centerY = sorted.reduce((sum, placement) => sum + placement.y, 0) / sorted.length
    const rowHeight = Math.max(...sorted.map((placement) => placement.halfHeight)) * 2 + BUNDLE_GAP_PIXELS
    const rowCount = Math.ceil(sorted.length / BUNDLE_ROW_LENGTH)
    const rowLefts = Array.from({ length: rowCount }, (_, rowIndex) => {
      const row = sorted.slice(rowIndex * BUNDLE_ROW_LENGTH, (rowIndex + 1) * BUNDLE_ROW_LENGTH)
      return centerX - row.reduce((sum, placement) => sum + placement.halfWidth, 0) - (row.length - 1) * BUNDLE_GAP_PIXELS / 2
    })

    for (const [index, placement] of sorted.entries()) {
      const { item, x, y, halfWidth } = placement
      const rowIndex = Math.floor(index / BUNDLE_ROW_LENGTH)
      const left = rowLefts[rowIndex]!
      rowLefts[rowIndex] = left + halfWidth * 2 + BUNDLE_GAP_PIXELS
      const targetX = isBundled ? left + halfWidth - x : 0
      const targetY = isBundled ? centerY + (rowIndex - (rowCount - 1) / 2) * rowHeight - y : 0
      if (groupKey !== item.bundleKey || index !== item.bundleIndex) {
        item.bundleKey = groupKey
        item.bundleIndex = index
        item.slideFrom = [item.offset[0], item.offset[1]]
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

const isSameKeys = (previous: ReadonlyArray<{ readonly key: string }>, next: ReadonlyArray<{ readonly key: string }>) =>
  previous.length === next.length && previous.every((item, index) => item.key === next[index]!.key)

export const ShowVehicles = Mount.makeStream(
  "ShowVehicles",
  {
    args: {
      modes: Schema.Array(Mode),
      selectedId: Schema.NullOr(Schema.String),
      labeledIds: Schema.Array(Schema.String),
      isShowingArea: Schema.Boolean,
      focusId: Schema.NullOr(Schema.String),
      tripRoute: Schema.NullOr(Schema.Struct({ shape: Schema.String, mode: Schema.String })),
      routeStopIds: Schema.Array(Schema.String),
      passedStopIds: Schema.Array(Schema.String),
      panel: Schema.NullOr(Schema.Struct({
        kind: Schema.Literals(["stop", "vehicle", "trip"]),
        id: Schema.String,
        key: Schema.String
      })),
      locateCount: Schema.Number
    }
  },
  (node: HTMLElement, args, changes) =>
    Stream.callback<MapEvent>(Effect.fnUntraced(function*(queue) {
      const map = yield* Effect.acquireRelease(
        Effect.sync(() =>
          new maplibregl.Map({
            container: node,
            style: `https://tiles.openfreemap.org/styles/${MAP_STYLE}`,
            center: [25.47, 65.01],
            zoom: 11,
            maxPitch: 0,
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

      map.setLayerZoomRange("building", 13, 24)
      if (MAP_STYLE === "positron") {
        map.setLayerZoomRange("highway_major_subtle", 0, 8)
        map.setLayerZoomRange("highway_major_casing", 8, 24)
        map.setLayerZoomRange("highway_major_inner", 8, 24)
        map.setLayerZoomRange("railway", 10, 24)
        map.setLayerZoomRange("railway_dashline", 10, 24)
        map.setLayerZoomRange("highway_path", 16, 24)
        for (const id of ["highway_minor", "highway_path"]) {
          map.setFilter(id, ["all", (map.getFilter(id) ?? true) as ExpressionSpecification, ["!=", ["get", "brunnel"], "tunnel"], ["!=", ["get", "service"], "parking_aisle"]])
        }
        map.setPaintProperty("highway_minor", "line-color", "hsl(0, 0%, 80%)")
        map.setPaintProperty("highway_minor", "line-width", ["interpolate", ["exponential", 1.55], ["zoom"], 13, 0.8, 15, 2, 20, 20])
      }

      const lightMapColors = Object.fromEntries(
        Object.entries(MAP_STYLE === "positron" ? DARK_MAP_COLORS : {}).map(([id, paint]) => [
          id,
          Object.fromEntries(Object.keys(paint).map((property) => [property, map.getPaintProperty(id, property)]))
        ])
      )
      const showScheme = () => {
        for (const [id, paint] of Object.entries(darkScheme.matches && MAP_STYLE === "positron" ? DARK_MAP_COLORS : lightMapColors)) {
          for (const [property, value] of Object.entries(paint)) map.setPaintProperty(id, property, value)
        }
      }
      showScheme()
      yield* Effect.acquireRelease(
        Effect.sync(() => darkScheme.addEventListener("change", showScheme)),
        () => Effect.sync(() => darkScheme.removeEventListener("change", showScheme))
      )

      let isTouchpad = false
      let lastWheelAt = 0
      let pinchTarget: number | null = null
      let pinchAround: maplibregl.LngLat | null = null
      let pinchFrame = 0
      let pinchPrevious = 0
      let pinchSamples: Array<{ readonly time: number; readonly delta: number }> = []
      let lastPinchAt = 0
      let pinchVelocity: number | null = null
      const stopPinch = () => {
        cancelAnimationFrame(pinchFrame)
        pinchTarget = null
      }
      const clampZoom = (zoom: number) => Math.min(map.getMaxZoom(), Math.max(map.getMinZoom(), zoom))
      const stepPinch = (now: number) => {
        if (pinchTarget === null || pinchAround === null) return
        const elapsed = now - pinchPrevious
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
        map.zoomTo(isDone ? pinchTarget : zoom + (pinchTarget - zoom) * follow, { duration: 0, around: pinchAround })
        if (isDone) {
          pinchTarget = null
          return
        }
        pinchFrame = requestAnimationFrame(stepPinch)
      }
      const handleWheel = (event: WheelEvent) => {
        if (event.ctrlKey) {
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
        event.preventDefault()
        event.stopPropagation()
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
          })
      )

      map.addSource("selected-route", { type: "geojson", data: { type: "FeatureCollection", features: [] } })
      map.addLayer({
        id: "selected-route",
        type: "line",
        source: "selected-route",
        layout: { "line-join": "round", "line-cap": "round" },
        paint: {
          "line-color": "#505050",
          "line-width": 4,
          "line-opacity": 0.7
        }
      })

      const overlay = new MapboxOverlay({ interleaved: false })
      map.addControl(overlay)

      const fitPadding = () => {
        const isWide = node.clientWidth >= WIDE_MIN_WIDTH
        map.setPadding({ top: 0, right: 0, bottom: isWide ? 0 : node.clientHeight * SHEET_HEIGHT_RATIO, left: 0 })
      }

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
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (locationWatch !== null) navigator.geolocation.clearWatch(locationWatch)
        })
      )
      navigator.permissions?.query({ name: "geolocation" }).then((status) => {
        if (status.state === "granted") watchLocation()
      }).catch(() => {})
      let labeled = new Set(args.labeledIds)
      let routeStops = new Set(args.routeStopIds)
      let passedStops = new Set(args.passedStopIds)
      let stopsVersion = 0
      let focusedId: string | null = null
      const vehicles = new Map<string, TrackedVehicle>()
      const shapes = new Map<string, Shape | null>()
      const trackedStops = new Map<string, TrackedStop>()
      const hubStops = new Map<string, TrackedStop>()
      let specialStops: Array<TrackedStop> = []
      const stopTiles = new Set<string>()
      const dotTiles = new Map<string, ReadonlyArray<[number, number]>>()

      let shownArea: Circle | null = null
      const squareTrips = new Map<string, SquareTrip>()
      const liveTrips = new Map<string, LiveTrip>()
      let isLiveLoaded = false
      const vehicleInfos = new Map<number, VehicleInfo>()
      let sentWanted = ""
      let wantedTiles = new Set<string>()
      let wantedTrips = new Set<string>()
      const isWanted = (live: LiveTrip) => wantedTrips.has(live.trip) || live.tiles.some((tile) => wantedTiles.has(tile))
      let sendWanted: ((line: string) => void) | null = null

      const tripOfVehicle = (id: string) => {
        for (const info of vehicleInfos.values()) {
          if (info.id === id) return info.trip ?? undefined
        }
        return undefined
      }

      const panelTripId = () => {
        const panel = filters.panel
        return panel?.kind === "trip" ? panel.id : panel?.kind === "vehicle" ? tripOfVehicle(panel.id) : undefined
      }

      const updateWanted = () => {
        if (sendWanted === null) return
        const bounds = map.getBounds()
        const tiles = map.getZoom() >= DETAIL_MIN_ZOOM
          ? tileKeys(bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth(), DETAIL_TILE_ZOOM, 1)
          : []
        const trip = panelTripId()
        const trips = trip === undefined ? [] : [trip]
        const line = JSON.stringify({ tiles, trips })
        if (line === sentWanted) return
        sentWanted = line
        wantedTiles = new Set(tiles)
        wantedTrips = new Set(trips)
        for (const live of [...liveTrips.values()]) {
          if (!isWanted(live)) liveTrips.delete(live.trip)
        }
        sendWanted(line)
      }

      const trackStop = (stop: Stop, placeName: string, platform: string): TrackedStop => ({
        offset: [0, 0],
        bundleKey: "",
        bundleIndex: 0,
        slideFrom: [0, 0],
        slideStartedAt: 0,
        stop,
        place: stop.place,
        placeName,
        platform
      })

      const updateSpecialStops = () => {
        const known = new Map<string, { readonly name: string; readonly position: readonly [number, number] }>()
        const tripId = panelTripId()
        const schedule = tripId === undefined ? undefined : schedules.get(tripId)
        for (const { id, name, position } of schedule?.stops ?? []) {
          if (position !== null) known.set(id, { name, position })
        }
        const selectedId = filters.selectedId
        const selected = selectedId === null ? undefined : stopSchedules.get(selectedId)
        if (selectedId !== null && selected?.position) known.set(selectedId, { name: selected.name, position: selected.position })
        specialStops = [...known].flatMap(([id, { name, position }]) => {
          const isSpecial = routeStops.has(id) || passedStops.has(id) || id === selectedId
          if (!isSpecial || trackedStops.has(id)) return []
          return [trackStop({ id, name, code: "", lon: position[0], lat: position[1], place: id }, name, "")]
        })
        stopsVersion++
      }

      const loadStopTiles = () => {
        const zoom = map.getZoom()
        const tileZoom = zoom >= STOP_MIN_ZOOM ? STOP_TILE_ZOOM : zoom >= FAINT_STOP_MIN_ZOOM ? Math.floor(zoom) : null
        if (tileZoom === null) return
        const bounds = map.getBounds()
        for (const key of tileKeys(bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth(), tileZoom, 1)) {
          if (stopTiles.has(key)) continue
          stopTiles.add(key)
          const loaded = fetch(`/api/tiles/${key}`).then((response) => {
            if (!response.ok) throw new Error(`tile ${key}: ${response.status}`)
            return response
          })
          if (tileZoom === STOP_TILE_ZOOM) {
            loaded
              .then((response) => response.json() as Promise<StopTile>)
              .then(({ stops, places }) => {
                const placeNames = new Map(places.map((place) => [place.id, place.name]))
                for (const { id, name, lon, lat, isHub, mode } of places) {
                  if (isHub && !hubStops.has(id)) {
                    hubStops.set(id, trackStop({ id, name, code: "", lon, lat, place: id, ...(mode === undefined ? {} : { mode }) }, name, ""))
                  }
                }
                for (const stop of stops) {
                  if (!trackedStops.has(stop.id)) trackedStops.set(stop.id, trackStop(stop, placeNames.get(stop.place) ?? stop.name, stop.platform ?? ""))
                }
                updateSpecialStops()
              })
              .catch(() => stopTiles.delete(key))
          } else {
            loaded
              .then((response) => response.arrayBuffer())
              .then((buffer) => {
                const values = new Float32Array(buffer)
                const dots: Array<[number, number]> = []
                for (let index = 0; index < values.length; index += 2) dots.push([values[index]!, values[index + 1]!])
                dotTiles.set(key, dots)
                stopsVersion++
              })
              .catch(() => stopTiles.delete(key))
          }
        }
      }

      const departureChunks = new Map<string, { readonly hour: number; readonly stops: ReadonlyArray<SquareStop> }>()
      const loadingDepartures = new Set<string>()

      const areaTiles = (area: Circle) => {
        const lonReach = area.radius / (METERS_PER_DEGREE * Math.cos(area.lat * Math.PI / 180))
        const latReach = area.radius / METERS_PER_DEGREE
        return tileKeys(area.lon - lonReach, area.lat - latReach, area.lon + lonReach, area.lat + latReach, STOP_TILE_ZOOM, 0)
      }

      const loadDepartures = (area: Circle) => {
        const hour = Math.floor((Date.now() / 1000 - RECENT_SECONDS - MAX_DELAY_SECONDS) / HOUR_SECONDS)
        const inside = areaTiles(area)
        for (const [key, chunk] of departureChunks) {
          if (chunk.hour < hour && !inside.includes(key)) departureChunks.delete(key)
        }
        for (const key of inside) {
          const url = `/api/tiles/${key}/departures/${hour}`
          if (departureChunks.get(key)?.hour === hour || loadingDepartures.has(url)) continue
          loadingDepartures.add(url)
          fetch(url)
            .then((response) => response.json() as Promise<TileDepartures>)
            .then((loaded) => {
              for (const trip of loaded.trips) squareTrips.set(trip.id, trip)
              departureChunks.set(key, {
                hour,
                stops: loaded.stops.map((stop) => ({
                  ...stop,
                  departures: stop.departures.map(([slot, time, position]) => ({ trip: loaded.trips[slot]!, time, position }))
                }))
              })
              showArea()
              showPanel()
            })
            .catch(() => {})
            .finally(() => loadingDepartures.delete(url))
        }
      }

      const showArea = () => {
        const area = shownArea
        if (area === null || !filters.isShowingArea) return
        const now = Date.now() / 1000
        const isTripShown = (trip: SquareTrip) => filters.modes.includes(trip.mode as Mode)
        const nearby = areaTiles(area)
          .flatMap((key) => departureChunks.get(key)?.stops ?? [])
          .map((stop) => ({ stop, distance: metersBetween(stop, area) }))
          .filter(({ distance }) => distance <= area.radius)
          .sort((a, b) => a.distance - b.distance)
        const lines = new Map<string, typeof Line.Type & { departures: Array<typeof Departure.Type>; leaving: Array<string> }>()
        for (const { stop } of nearby) {
          const upcoming = stop.departures.flatMap(({ trip, time, position }) => {
            if (!isTripShown(trip)) return []
            const live = liveTrips.get(trip.id)
            if (live !== undefined && position < live.passedCount) return []
            const delay = live === undefined ? null : live.departures[position] ?? live.arrivals[position] ?? null
            const liveTime = delay === null ? null : time + delay * 60
            const isUpcoming = liveTime === null ? time >= now - RECENT_SECONDS : liveTime >= now - LIVE_RECENT_SECONDS
            if (!isUpcoming) return []
            return [{
              trip: trip.id,
              route: trip.route,
              mode: trip.mode,
              headsign: trip.headsign,
              time,
              liveTime,
              vehicle: live?.vehicle ?? null,
              isPassed: false,
              isCanceled: live !== undefined && (live.isCanceled || live.skipped.includes(position))
            }]
          }).sort((a, b) => (a.liveTime ?? a.time) - (b.liveTime ?? b.time))
          for (const departure of upcoming) {
            const key = `${departure.route} ${departure.headsign}`
            const line = lines.get(key)
            if (line === undefined) {
              lines.set(key, {
                route: departure.route,
                mode: departure.mode,
                headsign: departure.headsign,
                stop: stop.id,
                stopName: stop.name,
                stopPlatform: stop.platform ?? null,
                departures: [departure],
                leaving: []
              })
            } else if (line.stop === stop.id && line.departures.length < LINE_DEPARTURE_COUNT) {
              line.departures.push(departure)
            }
          }
        }

        const listed = new Set([...lines.values()].flatMap((line) => line.departures).map((departure) => departure.vehicle))
        const vehicleTrips = new Map<string, string>()
        for (const live of liveTrips.values()) {
          if (live.vehicle !== null) vehicleTrips.set(live.vehicle, live.trip)
        }
        for (const [id, tracked] of vehicles) {
          const tripId = vehicleTrips.get(id)
          const trip = tripId === undefined ? undefined : squareTrips.get(tripId)
          if (trip === undefined || !isTripShown(trip) || listed.has(id) || metersBetween(tracked.report, area) > area.radius) continue
          const key = `${trip.route} ${trip.headsign}`
          const line = lines.get(key)
          if (line === undefined) {
            lines.set(key, {
              route: trip.route,
              mode: trip.mode,
              headsign: trip.headsign,
              stop: null,
              stopName: null,
              stopPlatform: null,
              departures: [],
              leaving: [id]
            })
          } else {
            line.leaving.push(id)
          }
        }

        const firstTime = (line: typeof Line.Type) => {
          const first = line.departures[0]
          return first === undefined ? Infinity : first.liveTime ?? first.time
        }
        Queue.offerUnsafe(queue, {
          _tag: "ChangedArea",
          area: { lines: [...lines.values()].sort((a, b) => firstTime(a) - firstTime(b)), now: Date.now() }
        })
      }

      const loading = new Set<string>()
      const load = <A>(loaded: Map<string, A | null>, id: string, url: string) => {
        if (loading.has(url)) return
        loading.add(url)
        fetch(url)
          .then((response) => response.status === 404 ? null : response.json() as Promise<A>)
          .then((value) => {
            loaded.set(id, value)
            updateSpecialStops()
            showPanel()
          })
          .catch(() => {})
          .finally(() => loading.delete(url))
      }
      const schedules = new Map<string, TripSchedule | null>()
      const stopSchedules = new Map<string, StopSchedule | null>()

      const showStopPanel = (id: string, key: string) => {
        const stop = stopSchedules.get(id)
        if (stop === undefined) {
          load(stopSchedules, id, `/api/stops/${encodeURIComponent(id)}/schedule`)
          return
        }
        if (stop === null) {
          Queue.offerUnsafe(queue, { _tag: "ChangedStopPanel", panel: { key, value: null, now: Date.now() } })
          return
        }
        const now = Date.now() / 1000
        const since = now - RECENT_SECONDS
        const scheduled = stop.departures
        const late = scheduled.filter(([, time]) => time >= since - MAX_DELAY_SECONDS && time < since)
        const upcoming = scheduled.filter(([, time]) => time >= since).slice(0, DEPARTURE_COUNT)
        const departures: Array<typeof Departure.Type> = [...late, ...upcoming].flatMap(([slot, time, position]) => {
          const trip = stop.trips[slot]!
          const live = liveTrips.get(trip.id)
          const delay = live?.departures[position] ?? live?.arrivals[position] ?? null
          const liveTime = delay === null ? null : time + delay * 60
          const isPassed = (live !== undefined && position < live.passedCount) ||
            (liveTime !== null && liveTime < now - LIVE_RECENT_SECONDS)
          const isShown = isPassed ? liveTime !== null && liveTime >= now - HISTORY_SECONDS : liveTime !== null || time >= since
          if (!isShown) return []
          return [{
            trip: trip.id,
            route: trip.route,
            mode: trip.mode,
            headsign: trip.headsign,
            time,
            liveTime,
            vehicle: live?.vehicle ?? null,
            isPassed,
            isCanceled: live !== undefined && (live.isCanceled || live.skipped.includes(position))
          }]
        }).sort((a, b) => Number(!a.isPassed) - Number(!b.isPassed) || (a.liveTime ?? a.time) - (b.liveTime ?? b.time))
        const passedCount = departures.filter((departure) => departure.isPassed).length
        Queue.offerUnsafe(queue, {
          _tag: "ChangedStopPanel",
          panel: {
            key,
            value: {
              name: stop.name,
              platform: stop.platform ?? null,
              code: stop.code,
              departures: departures.slice(0, passedCount + DEPARTURE_COUNT)
            },
            now: Date.now()
          }
        })
      }

      const showTripPanel = (tripId: string | undefined, key: string) => {
        if (tripId === undefined) {
          if (isLiveLoaded) Queue.offerUnsafe(queue, { _tag: "ChangedTripPanel", panel: { key, value: null, now: Date.now() } })
          return
        }
        const schedule = schedules.get(tripId)
        if (schedule === undefined) {
          load(schedules, tripId, `/api/trips/${encodeURIComponent(tripId)}`)
          return
        }
        const live = liveTrips.get(tripId)
        Queue.offerUnsafe(queue, {
          _tag: "ChangedTripPanel",
          panel: {
            key,
            value: schedule === null ? null : {
              ...schedule,
              vehicle: live?.vehicle ?? null,
              isCanceled: live?.isCanceled ?? false,
              stops: schedule.stops.map((stop, position) => {
                const arrivalDelay = live?.arrivals[position] ?? null
                const departureDelay = live?.departures[position] ?? null
                const liveArrival = arrivalDelay === null ? null : stop.arrival + arrivalDelay * 60
                const liveDeparture = departureDelay === null ? null : stop.departure + departureDelay * 60
                const isLast = position === schedule.stops.length - 1
                return {
                  ...stop,
                  platform: stop.platform ?? null,
                  liveArrival,
                  liveDeparture,
                  time: isLast ? stop.arrival : stop.departure,
                  liveTime: isLast ? liveArrival ?? liveDeparture : liveDeparture ?? liveArrival,
                  isPassed: live !== undefined && position < live.passedCount,
                  isSkipped: live?.skipped.includes(position) ?? false
                }
              })
            },
            now: Date.now()
          }
        })
      }

      const showPanel = () => {
        const panel = filters.panel
        if (panel === null) return
        if (panel.kind === "stop") {
          showStopPanel(panel.id, panel.key)
          return
        }
        showTripPanel(panelTripId(), panel.key)
      }

      let reportedAt = 0
      let pendingReport: ReturnType<typeof setTimeout> | undefined
      let departuresArea: Circle | null = null
      let departuresAt = 0
      let pendingDepartures: ReturnType<typeof setTimeout> | undefined
      const reportArea = () => {
        clearTimeout(pendingReport)
        reportedAt = performance.now()
        const center = map.getCenter()
        const metersPerPixel = EARTH_CIRCUMFERENCE_METERS * Math.cos(center.lat * Math.PI / 180) /
          (TILE_SIZE * 2 ** map.getZoom())
        const area = {
          lon: center.lng,
          lat: center.lat,
          radius: Math.min(MAX_AREA_RADIUS, Math.max(MIN_AREA_RADIUS, metersPerPixel * AREA_RADIUS_PIXELS))
        }
        shownArea = area
        clearTimeout(pendingDepartures)
        pendingDepartures = setTimeout(() => {
          departuresAt = performance.now()
          departuresArea = area
          loadDepartures(area)
        }, Math.max(0, departuresAt + DEPARTURES_THROTTLE_MS - performance.now()))
        loadStopTiles()
        showArea()
        updateWanted()
      }
      fitPadding()
      reportArea()
      map.on("resize", fitPadding)
      map.on("move", () => {
        clearTimeout(pendingReport)
        pendingReport = setTimeout(reportArea, Math.max(0, reportedAt + AREA_REPORT_MS - performance.now()))
      })
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          setInterval(() => {
            if (departuresArea !== null) loadDepartures(departuresArea)
            showArea()
            showPanel()
          }, AREA_REFRESH_MS)
        ),
        (timer) => Effect.sync(() => clearInterval(timer))
      )

      let shownVehicle: SelectedVehicle | null = null
      const showSelected = (vehicle: Vehicle) => {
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

      const loadShapes = (keys: ReadonlyArray<string>) => {
        for (const key of keys) {
          fetch(`/api/shapes/${encodeURIComponent(key)}`)
            .then((response) => {
              if (!response.ok) throw new Error(response.statusText)
              return response.arrayBuffer()
            })
            .then((buffer) => {
              const view = new DataView(buffer)
              const count = view.getUint32(0, true)
              const coordinates: Array<[number, number]> = []
              const distances: Array<number> = []
              for (let index = 0; index < count; index++) {
                const offset = 4 + index * 12
                coordinates.push([view.getInt32(offset, true) / 1e6, view.getInt32(offset + 4, true) / 1e6])
                distances.push(view.getFloat32(offset + 8, true))
              }
              shapes.set(key, { coordinates, distances })
            })
            .catch(() => {})
        }
      }

      yield* Stream.runForEach(changes, (latest) =>
        Effect.suspend(() => {
          if (latest.locateCount !== filters.locateCount && "geolocation" in navigator) {
            isLocating = true
            watchLocation()
            moveToLocation()
          }
          const isAreaChanging = latest.isShowingArea && (
            !filters.isShowingArea || latest.modes.join() !== filters.modes.join()
          )
          const isPanelChanging = latest.panel?.key !== filters.panel?.key
          filters = latest
          if (isAreaChanging) showArea()
          if (isPanelChanging) {
            showPanel()
            updateWanted()
          }
          labeled = new Set(latest.labeledIds)
          routeStops = new Set(latest.routeStopIds)
          passedStops = new Set(latest.passedStopIds)
          updateSpecialStops()
          const selected = latest.selectedId === null ? undefined : vehicles.get(latest.selectedId)
          if (selected !== undefined) showSelected(selected.vehicle)
          const tripShape = latest.tripRoute?.shape
          if (tripShape === undefined || shapes.has(tripShape)) return Effect.void
          shapes.set(tripShape, null)
          loadShapes([tripShape])
          return Effect.void
        })).pipe(Effect.forkScoped)

      const vehicleUpdates = Stream.unwrap(
        Effect.gen(function*() {
          const { port, certificateHash } = yield* Effect.tryPromise(() =>
            fetch("/api/webtransport").then((response) =>
              response.json() as Promise<{ readonly port: number; readonly certificateHash: Array<number> }>
            )
          )
          const transport = yield* Effect.acquireRelease(
            Effect.sync(() =>
              new WebTransport(`https://${location.hostname}:${port}`, {
                serverCertificateHashes: [{ algorithm: "sha-256", value: new Uint8Array(certificateHash) }]
              })
            ),
            (transport) => Effect.sync(() => transport.close())
          )
          yield* Effect.tryPromise(() => transport.ready)
          const liveStream = yield* Effect.tryPromise(() => transport.createBidirectionalStream())
          const writer = liveStream.writable.getWriter()
          vehicleInfos.clear()
          liveTrips.clear()
          isLiveLoaded = false
          sentWanted = ""
          sendWanted = (line) => {
            writer.write(textEncoder.encode(line + "\n")).catch(() => {})
          }
          updateWanted()

          const liveUpdates = Stream.fromReadableStream({
            evaluate: () => liveStream.readable,
            onError: (error) => error
          }).pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.tap((line) =>
              Effect.sync(() => {
                const message = JSON.parse(line) as LiveMessage
                if ("vehicles" in message) {
                  for (const [number, id, mode, route, shape, trip, status] of message.vehicles) {
                    vehicleInfos.set(number, { id, mode, route, shape, trip, status })
                  }
                  isLiveLoaded = true
                  updateWanted()
                  return
                }
                for (const live of message.set) {
                  if (isWanted(live)) liveTrips.set(live.trip, live)
                }
                for (const trip of message.removed) liveTrips.delete(trip)
              })
            ),
            Stream.ensuring(Effect.sync(() => {
              sendWanted = null
            }))
          )
          const datagrams = Stream.fromReadableStream({
            evaluate: () => transport.datagrams.readable as ReadableStream<Uint8Array>,
            onError: (error) => error
          }).pipe(Stream.map((bytes) => decodeDatagram(bytes, vehicleInfos)))
          yield* Stream.runDrain(liveUpdates).pipe(Effect.forkScoped)
          return datagrams
        })
      ).pipe(Stream.retry(Schedule.spaced("2 seconds")))

      yield* Stream.runForEach(vehicleUpdates, ({ isDetail, vehicles: updates }) =>
        Effect.suspend(() => {
          const now = performance.now()
          const missingShapes: Array<string> = []

          for (const vehicle of updates) {
            const tracked = vehicles.get(vehicle.id)
            const isOverviewSkipped = !isDetail && tracked !== undefined &&
              (now - tracked.detailAt < DETAIL_HOLD_MS || vehicle.time * 1000 <= tracked.report.time)
            if (isOverviewSkipped) continue

            if (vehicle.id === filters.selectedId) showSelected(vehicle)

            if (isDetail && vehicle.shape !== null && !shapes.has(vehicle.shape)) {
              shapes.set(vehicle.shape, null)
              missingShapes.push(vehicle.shape)
            }

            if (tracked === undefined) {
              const report = toReport(vehicle, undefined)
              vehicles.set(vehicle.id, {
                vehicle,
                report,
                detailAt: isDetail ? now : 0,
                clockOffset: now - report.time,
                isAway: true,
                motion: {
                  lon: report.lon,
                  lat: report.lat,
                  shape: null,
                  distance: 0,
                  heldDistance: null,
                  heading: null
                },
                ring: 0,
                shown: 0,
                seenAt: now,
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
            if (isDetail) tracked.detailAt = now

            const isNewReport = vehicle.time * 1000 > tracked.report.time
            if (!isNewReport) continue

            tracked.report = toReport(vehicle, tracked.report)
            tracked.clockOffset = Math.min(tracked.clockOffset, now - tracked.report.time)
          }

          loadShapes(missingShapes)
          return Effect.void
        })).pipe(Effect.forkScoped)

      const shapeOf = (report: Report) => report.shape === null ? null : shapes.get(report.shape) ?? null
      let drawnStops: Array<Stop> = []
      let drawnDots: Array<Stop> = []
      let drawnHubs: Array<Stop> = []
      let drawnLabels: Array<Stop> = []
      let drawnRoute: Shape | null = null
      let routeColor = OTHER_COLOR
      let linkedPairs = new Set<string>()
      let stopPlacements: Array<Placement> = []
      let stopPlacementsKey = ""
      let faintStops: Array<[number, number]> = []
      let faintStopsKey = ""
      let vehicleData: ReadonlyArray<Marker> = []
      let circleData: ReadonlyArray<Marker> = []
      let stopData: ReadonlyArray<StopMarker> = []
      let dotData: ReadonlyArray<StopMarker> = []
      let hubData: ReadonlyArray<StopMarker> = []
      let labelData: ReadonlyArray<StopLabel> = []
      let frameNumber = 0
      let fadeVersion = 0
      let stopOffsets: ReadonlyArray<readonly [number, number]> = []
      let stopOffsetVersion = 0
      let wasShowingAllStops = false
      let wasShowingFaintStops = false
      let allStopsShownAt = 0
      let faintStopsShownAt = 0
      let wasFading = false
      let shownLocation: (typeof myLocation)[number] | null = null
      let locationAddedAt = 0
      const textWidths = new Map<string, number>()
      const measure = document.createElement("canvas").getContext("2d")!
      measure.font = PILL_FONT
      const textWidth = (text: string) => {
        const cached = textWidths.get(text)
        if (cached !== undefined) return cached
        const width = measure.measureText(text).width
        textWidths.set(text, width)
        return width
      }

      map.on("click", (event) => {
        const { x, y } = event.point
        const pickedVehicle = overlay.pickObject({ x, y, radius: TAP_RADIUS_PIXELS, layerIds: ["vehicle-markers", "vehicle-circles"] })
        const vehicle = pickedVehicle?.object as Marker | undefined
        if (vehicle !== undefined) {
          Queue.offerUnsafe(queue, { _tag: "TappedVehicle", id: vehicle.id })
          return
        }
        const pickedStop = overlay.pickObject({
          x,
          y,
          radius: TAP_RADIUS_PIXELS,
          layerIds: ["stop-markers", "stop-dots", "hub-dots", "stop-names"]
        })
        const pickedLayer = pickedStop?.layer?.id
        const stop = pickedStop === null
          ? undefined
          : (pickedLayer === "stop-dots"
            ? drawnDots
            : pickedLayer === "hub-dots"
            ? drawnHubs
            : pickedLayer === "stop-names"
            ? drawnLabels
            : drawnStops)[pickedStop.index]
        if (stop !== undefined) {
          if (hubStops.has(stop.id)) {
            map.easeTo({ center: [stop.lon, stop.lat], zoom: HUB_MIN_ZOOM })
            return
          }
          Queue.offerUnsafe(queue, { _tag: "TappedStop", id: stop.id })
          return
        }
        const pickedFaintStop = overlay.pickObject({ x, y, radius: TAP_RADIUS_PIXELS, layerIds: ["faint-stops"] })
        if (pickedFaintStop !== null) {
          map.easeTo({ center: faintStops[pickedFaintStop.index], zoom: STOP_MIN_ZOOM })
          return
        }
        Queue.offerUnsafe(queue, { _tag: "TappedNothing" })
      })

      yield* Effect.callback<never>(() => {
        let previousFrame = performance.now()
        let frame = requestAnimationFrame(function draw(now) {
          const frameSeconds = Math.max(0, now - previousFrame) / 1000
          const isResuming = frameSeconds > RESUME_AFTER_SECONDS
          previousFrame = now
          frameNumber++
          const zoom = map.getZoom()
          if (filters.focusId === null) {
            focusedId = null
          } else if (filters.focusId !== focusedId) {
            const focusedVehicle = vehicles.get(filters.focusId)
            const focusedStop = stopSchedules.get(filters.focusId)?.position
            const center: [number, number] | null = focusedVehicle !== undefined
              ? [focusedVehicle.report.lon, focusedVehicle.report.lat]
              : focusedStop
              ? [focusedStop[0], focusedStop[1]]
              : null
            if (center !== null) {
              focusedId = filters.focusId
              map.easeTo({ center, zoom: Math.max(zoom, FOCUS_MIN_ZOOM) })
            }
          }
          const bounds = map.getBounds()
          const lonMargin = (bounds.getEast() - bounds.getWest()) * OFFSCREEN_MARGIN
          const latMargin = (bounds.getNorth() - bounds.getSouth()) * OFFSCREEN_MARGIN
          const area = filters.isShowingArea ? shownArea : null
          const isShowingLabels = zoom >= LABEL_MIN_ZOOM
          const halfHeight = isShowingLabels ? PILL_HALF_HEIGHT : MARKER_RADIUS
          const padding: [number, number] = isShowingLabels ? [PILL_PADDING_X, PILL_PADDING_Y] : [MARKER_RADIUS, MARKER_RADIUS]
          const bearing = map.getBearing()
          const arrowPositions = new Float64Array(vehicles.size * 2)
          const arrowOffsets = new Float32Array(vehicles.size * 2)
          const arrowColors = new Uint8Array(vehicles.size * 4)
          const arrowAngles = new Float32Array(vehicles.size)
          const arrowSizes = new Float32Array(vehicles.size)
          let arrowCount = 0
          const vehiclePlacements: Array<Placement> = []
          const circlePlacements: Array<Placement> = []
          let selectedRoute: Shape | null = null
          let selectedColor = OTHER_COLOR

          for (const [id, tracked] of vehicles) {
            if (now - tracked.seenAt > FORGET_AFTER_MS) {
              vehicles.delete(id)
              continue
            }

            const { report, motion } = tracked
            const { mode, route } = tracked.vehicle
            const isFilteredOut = !filters.modes.includes(mode as Mode)
            const isFollowed = id === filters.selectedId || id === filters.focusId
            const isNearScreen = report.lon >= bounds.getWest() - lonMargin &&
              report.lon <= bounds.getEast() + lonMargin &&
              report.lat >= bounds.getSouth() - latMargin &&
              report.lat <= bounds.getNorth() + latMargin
            if (!isFollowed && ((isFilteredOut && tracked.shown === 0) || !isNearScreen)) {
              tracked.isAway = true
              continue
            }

            const shape = shapeOf(report)
            const plan = planFor(report)
            const predictMs = Math.min(report.maxPredictMs, Math.max(0, now - tracked.clockOffset - report.time))
            step(motion, report, shape, plan, { predictMs, frameSeconds, isResuming: isResuming || tracked.isAway })
            const ringTarget = plan.kind === "stopped" && plan.isAtStop ? 1 : 0
            tracked.ring = tracked.isAway
              ? ringTarget
              : tracked.ring + (ringTarget - tracked.ring) * (1 - Math.exp(-frameSeconds / RING_FADE_SECONDS))
            tracked.isAway = false
            const isLeaving = isFilteredOut || now - tracked.seenAt > FORGET_AFTER_MS - FADE_MS
            const fadeStep = frameSeconds * 1000 / FADE_MS
            tracked.shown = isLeaving ? Math.max(0, tracked.shown - fadeStep) : Math.min(1, tracked.shown + fadeStep)
            if (tracked.shown === 0) continue

            if (id === filters.selectedId) {
              selectedRoute = shape
              selectedColor = MODE_COLORS[mode] ?? OTHER_COLOR
            }

            const { lon, lat } = motion
            const isInArea = area !== null && metersBetween(motion, area) <= area.radius
            const isPill = isShowingLabels && (id === filters.selectedId || labeled.has(id) || isInArea)
            if (!isPill) {
              circlePlacements.push({
                kind: "vehicle",
                id: `vehicle:${id}`,
                item: tracked,
                isPill,
                text: "",
                x: 0,
                y: 0,
                halfWidth: MARKER_RADIUS,
                halfHeight: MARKER_RADIUS
              })
              continue
            }
            if (!bounds.contains([lon, lat])) continue

            const point = map.project([lon, lat])
            vehiclePlacements.push({
              kind: "vehicle",
              id: `vehicle:${id}`,
              item: tracked,
              isPill,
              text: route,
              x: point.x,
              y: point.y,
              halfWidth: Math.max(PILL_HALF_HEIGHT, textWidth(route) / 2 + PILL_PADDING_X),
              halfHeight: PILL_HALF_HEIGHT
            })
          }

          if (selectedRoute === null && filters.tripRoute !== null) {
            selectedRoute = shapes.get(filters.tripRoute.shape) ?? null
            selectedColor = MODE_COLORS[filters.tripRoute.mode] ?? OTHER_COLOR
          }
          if (selectedRoute !== drawnRoute) {
            drawnRoute = selectedRoute
            routeColor = selectedColor
            map.setPaintProperty("selected-route", "line-color", `rgb(${routeColor.join(",")})`)
            map.getSource<GeoJSONSource>("selected-route")?.setData({
              type: "FeatureCollection",
              features: selectedRoute === null ? [] : [{
                type: "Feature",
                geometry: { type: "LineString", coordinates: selectedRoute.coordinates.map((point) => [...point]) },
                properties: {}
              }]
            })
          }

          const isShowingAllStops = zoom >= STOP_MIN_ZOOM
          const isShowingStopCodes = zoom >= STOP_NAME_MIN_ZOOM
          const stopPadding: [number, number] = isShowingStopCodes ? [STOP_PADDING_X, STOP_PADDING_Y] : [STOP_RADIUS, STOP_RADIUS]
          const stopHalfHeight = isShowingStopCodes ? STOP_FONT_SIZE / 2 + STOP_PADDING_Y : STOP_RADIUS
          const center = map.getCenter()
          const canvas = map.getCanvas()
          const isShowingFaintStops = !isShowingAllStops && zoom >= FAINT_STOP_MIN_ZOOM
          if (isShowingAllStops && !wasShowingAllStops) allStopsShownAt = now
          if (isShowingFaintStops && !wasShowingFaintStops) faintStopsShownAt = now
          wasShowingAllStops = isShowingAllStops
          wasShowingFaintStops = isShowingFaintStops
          const stopsOpacity = 1 - (1 - Math.min(1, (now - allStopsShownAt) / FADE_MS)) ** 3
          const faintStopsOpacity = 1 - (1 - Math.min(1, (now - faintStopsShownAt) / FADE_MS)) ** 3
          const faintKey = isShowingFaintStops ? `${Math.floor(zoom)} ${stopsVersion}` : ""
          if (faintKey !== faintStopsKey) {
            faintStopsKey = faintKey
            faintStops = [...dotTiles].flatMap(([key, dots]) => isShowingFaintStops && key.startsWith(`${Math.floor(zoom)}/`) ? dots : [])
          }
          const placementsKey = [center.lng, center.lat, zoom, bearing, map.getPitch(), canvas.width, canvas.height, stopsVersion].join(" ")
          if (placementsKey !== stopPlacementsKey) {
            stopPlacementsKey = placementsKey
            stopPlacements = []
            const isShowingHubs = isShowingAllStops && zoom < HUB_MIN_ZOOM
            for (const tracked of [...trackedStops.values(), ...specialStops, ...(isShowingHubs ? hubStops.values() : [])]) {
              const { id, lon, lat } = tracked.stop
              const isSpecial = routeStops.has(id) || passedStops.has(id) || id === filters.selectedId
              const isShown = isSpecial || (isShowingAllStops && !(isShowingHubs && hubStops.has(tracked.place) && id !== tracked.place))
              if (!isShown || !bounds.contains([lon, lat])) continue
              const text = isShowingStopCodes ? tracked.platform : ""
              const isDot = text === ""
              const dotRadius = hubStops.has(id) ? HUB_RADIUS : STOP_RADIUS
              const point = map.project([lon, lat])
              stopPlacements.push({
                kind: "stop",
                id: `stop:${id}`,
                item: tracked,
                text,
                x: point.x,
                y: point.y,
                halfWidth: isDot ? dotRadius : Math.max(stopHalfHeight, textWidth(text) * STOP_FONT_SIZE / PILL_FONT_SIZE / 2 + stopPadding[0]),
                halfHeight: isDot ? dotRadius : stopHalfHeight
              })
            }
          }

          const bundledStops = isShowingStopCodes ? stopPlacements : []
          const stopDots = isShowingStopCodes ? [] : stopPlacements
          const { groups, linked } = zoom >= GROUP_MIN_ZOOM
            ? groupOverlapping([...vehiclePlacements, ...bundledStops], linkedPairs)
            : { groups: [...vehiclePlacements, ...bundledStops].map((placement) => [placement]), linked: new Set<string>() }
          linkedPairs = linked
          const markers: Array<Marker> = []
          let isFading = false
          const circleMarkers: Array<Marker> = []
          let selectedMarker: Marker | null = null
          const stopMarkers: Array<StopMarker> = []
          const drawnStopList: Array<Stop> = []
          const dotMarkers: Array<StopMarker> = []
          const drawnDotList: Array<Stop> = []
          const hubMarkers: Array<StopMarker> = []
          const drawnHubList: Array<Stop> = []
          const stopLabels: Array<StopLabel> = []
          const labelBoxes: Array<{ left: number; right: number; top: number; bottom: number }> = []
          const placeBoxes = new Map<string, Array<{ stop: Stop; name: string; x: number; y: number; left: number; right: number; top: number; bottom: number }>>()

          const stopColors = darkScheme.matches ? DARK_STOP_COLORS : LIGHT_STOP_COLORS
          for (const group of arrangeBundles([...groups, ...[...circlePlacements, ...stopDots].map((single) => [single])], now, isResuming)) {
            for (const placement of group) {
              if (placement.kind === "stop") {
                const { stop, offset } = placement.item
                const isSelected = stop.id === filters.selectedId
                const isOnRoute = routeStops.has(stop.id)
                const isPassed = passedStops.has(stop.id)
                const isHub = hubStops.has(stop.id)
                const mode = stop.mode ?? "bus"
                const modeBorder = darkScheme.matches
                  ? (MODE_COLORS[mode] === undefined ? stopColors.border : mixColor(stopColors.border, MODE_COLORS[mode], DARK_STOP_MODE_MIX))
                  : (LIGHT_STOP_MODE_COLORS[mode] ?? stopColors.border)
                const stopMarker: StopMarker = {
                  key: `${stop.id} ${placement.text}`,
                  text: placement.text,
                  position: [stop.lon, stop.lat],
                  offset: [offset[0], offset[1]],
                  textColor: isSelected ? stopColors.selectedText : stopColors.text,
                  fillColor: isSelected ? stopColors.selectedFill : stopColors.fill,
                  borderColor: isSelected ? stopColors.selectedBorder : isOnRoute ? routeColor : isPassed ? stopColors.passed : modeBorder,
                  borderWidth: isOnRoute ? ROUTE_STOP_BORDER_WIDTH : isPassed ? PASSED_STOP_BORDER_WIDTH : isHub ? HUB_BORDER_WIDTH : STOP_BORDER_WIDTH
                }
                if (isHub) {
                  hubMarkers.push(stopMarker)
                  drawnHubList.push(stop)
                } else if (placement.text === "") {
                  dotMarkers.push(stopMarker)
                  drawnDotList.push(stop)
                } else {
                  stopMarkers.push(stopMarker)
                  drawnStopList.push(stop)
                }
                continue
              }

              const tracked = placement.item
              const { lon, lat, heading } = tracked.motion
              if (tracked.shown < 1) isFading = true
              const marker: Marker = {
                id: tracked.vehicle.id,
                key: `${tracked.vehicle.id} ${placement.text}`,
                text: placement.text,
                position: [lon, lat],
                color: tracked.vehicle.status === "ended" ? ENDED_COLOR : MODE_COLORS[tracked.vehicle.mode] ?? OTHER_COLOR,
                ringWidth: RING_WIDTH + (AT_STOP_RING_WIDTH - RING_WIDTH) * tracked.ring,
                offset: [tracked.offset[0], tracked.offset[1]],
                opacity: 1 - (1 - tracked.shown) ** 3
              }
              if (placement.isPill) markers.push(marker)
              else circleMarkers.push(marker)
              if (tracked.vehicle.id === filters.selectedId) selectedMarker = marker

              if (heading !== null) {
                const angle = (heading - bearing) * Math.PI / 180
                const east = Math.sin(angle)
                const north = Math.cos(angle)
                const straight = placement.halfWidth - placement.halfHeight
                const sideReach = placement.halfHeight / Math.abs(north)
                const reach = sideReach * Math.abs(east) <= straight
                  ? sideReach
                  : straight * Math.abs(east) + Math.sqrt(placement.halfHeight ** 2 - (straight * north) ** 2)
                arrowPositions[arrowCount * 2] = lon
                arrowPositions[arrowCount * 2 + 1] = lat
                arrowOffsets[arrowCount * 2] = marker.offset[0] + east * (reach - ARROW_OVERLAP_PIXELS)
                arrowOffsets[arrowCount * 2 + 1] = marker.offset[1] - north * (reach - ARROW_OVERLAP_PIXELS)
                arrowColors.set([...marker.color, marker.opacity * 255], arrowCount * 4)
                arrowAngles[arrowCount] = bearing - heading
                arrowSizes[arrowCount] = placement.halfHeight * ARROW_LENGTH_RATIO
                arrowCount++
              }
            }

            const stops = group.flatMap((placement) => placement.kind === "stop" ? [placement] : [])
            if (!isShowingStopCodes || stops.length === 0) continue
            const left = Math.min(...group.map(({ x, item, halfWidth }) => x + item.offset[0] - halfWidth))
            const right = Math.max(...group.map(({ x, item, halfWidth }) => x + item.offset[0] + halfWidth))
            const bottom = Math.max(...group.map(({ y, item, halfHeight }) => y + item.offset[1] + halfHeight))
            const top = Math.min(...group.map(({ y, item, halfHeight }) => y + item.offset[1] - halfHeight))
            for (const { item, x, y } of stops) {
              const boxes = placeBoxes.get(item.place) ?? []
              placeBoxes.set(item.place, boxes)
              const near = boxes.find((box) =>
                left - box.right < PLACE_LABEL_GAP_PIXELS && box.left - right < PLACE_LABEL_GAP_PIXELS &&
                top - box.bottom < PLACE_LABEL_GAP_PIXELS && box.top - bottom < PLACE_LABEL_GAP_PIXELS
              )
              if (near === undefined) {
                boxes.push({ stop: item.stop, name: item.placeName, x, y, left, right, top, bottom })
                continue
              }
              near.left = Math.min(near.left, left)
              near.right = Math.max(near.right, right)
              near.top = Math.min(near.top, top)
              near.bottom = Math.max(near.bottom, bottom)
            }
          }

          for (const { stop, name, x, y, left, right, bottom } of [...placeBoxes.values()].flat()) {
            const top = bottom + STOP_NAME_GAP_PIXELS
            const halfWidth = textWidth(name) * STOP_NAME_SIZE / PILL_FONT_SIZE / 2
            const box = { left: (left + right) / 2 - halfWidth, right: (left + right) / 2 + halfWidth, top, bottom: top + STOP_NAME_SIZE }
            const isColliding = labelBoxes.some((other) =>
              box.left < other.right && other.left < box.right && box.top < other.bottom && other.top < box.bottom
            )
            if (isColliding) continue
            labelBoxes.push(box)
            stopLabels.push({
              key: `${stop.id} ${name}`,
              stop,
              text: name,
              position: [stop.lon, stop.lat],
              offset: [(left + right) / 2 - x, top - y]
            })
          }

          drawnStops = drawnStopList
          drawnDots = drawnDotList
          drawnHubs = drawnHubList
          drawnLabels = stopLabels.map(({ stop }) => stop)
          if (isFading || wasFading) fadeVersion++
          wasFading = isFading
          vehicleData = isSameKeys(vehicleData, markers) ? vehicleData : markers
          circleData = isSameKeys(circleData, circleMarkers) ? circleData : circleMarkers
          stopData = isSameKeys(stopData, stopMarkers) ? stopData : stopMarkers
          dotData = isSameKeys(dotData, dotMarkers) ? dotData : dotMarkers
          hubData = isSameKeys(hubData, hubMarkers) ? hubData : hubMarkers
          labelData = isSameKeys(labelData, stopLabels) ? labelData : stopLabels
          const nextStopOffsets = [...stopMarkers, ...dotMarkers, ...hubMarkers, ...stopLabels].map(({ offset }) => offset)
          const isSameStopOffsets = stopOffsets.length === nextStopOffsets.length &&
            stopOffsets.every((offset, index) => offset[0] === nextStopOffsets[index]![0] && offset[1] === nextStopOffsets[index]![1])
          if (!isSameStopOffsets) stopOffsetVersion++
          stopOffsets = nextStopOffsets
          const stopStyle = `${stopsVersion} ${routeColor.join(",")} ${darkScheme.matches}`
          const font = {
            fontFamily: "system-ui, sans-serif",
            fontWeight: 600,
            fontSettings: { sdf: true }
          }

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
          const shownLocations = shownLocation === null ? [] : [shownLocation]
          const locationOpacity = 1 - (1 - Math.min(1, (now - locationAddedAt) / FADE_MS)) ** 3
          const locationScale = APPEAR_SCALE + (1 - APPEAR_SCALE) * locationOpacity
          const accuracyOpacity = shownLocation === null ? 0 : Math.min(1, Math.max(0,
            (shownLocation.accuracy - LOCATION_ACCURACY_HIDDEN_METERS) / (LOCATION_ACCURACY_SHOWN_METERS - LOCATION_ACCURACY_HIDDEN_METERS)
          ))
          const pulseDepth = Math.exp(-((((now % LOCATION_PULSE_MS) - LOCATION_PULSE_MS / 2) / LOCATION_PULSE_WIDTH_MS) ** 2))
          overlay.setProps({
            layers: [
              ...(faintStops.length === 0 ? [] : [new ScatterplotLayer<[number, number]>({
                id: "faint-stops",
                data: faintStops,
                pickable: true,
                getPosition: (position) => position,
                getRadius: FAINT_STOP_RADIUS,
                radiusUnits: "pixels",
                getFillColor: stopColors.border,
                opacity: FAINT_STOP_OPACITY * faintStopsOpacity
              })]),
              new TextLayer<StopLabel>({
                ...font,
                id: "stop-names",
                data: labelData,
                pickable: true,
                opacity: stopsOpacity,
                parameters: ON_TOP,
                getPosition: (_, { index }) => stopLabels[index]!.position,
                getPixelOffset: (_, { index }) => stopLabels[index]!.offset,
                getText: (label) => label.text,
                getSize: STOP_NAME_SIZE,
                getAlignmentBaseline: "top",
                characterSet: "auto",
                fontWeight: 500,
                fontSettings: { sdf: true, buffer: 10, smoothing: 0.2 },
                getColor: stopColors.text,
                outlineWidth: 8,
                outlineColor: stopColors.outline,
                updateTriggers: { getPixelOffset: stopOffsetVersion }
              }),
              new ScatterplotLayer<StopMarker>({
                id: "stop-dots",
                data: dotData,
                opacity: isShowingStopCodes ? stopsOpacity : 1,
                parameters: ON_TOP,
                billboard: true,
                pickable: true,
                getPosition: (_, { index }) => dotMarkers[index]!.position,
                getPixelOffset: (_, { index }) => [dotMarkers[index]!.offset[0], -dotMarkers[index]!.offset[1]],
                getRadius: (_, { index }) => STOP_RADIUS - dotMarkers[index]!.borderWidth / 2,
                radiusUnits: "pixels",
                stroked: true,
                lineWidthUnits: "pixels",
                getFillColor: (_, { index }) => dotMarkers[index]!.fillColor,
                getLineColor: (_, { index }) => dotMarkers[index]!.borderColor,
                getLineWidth: (_, { index }) => dotMarkers[index]!.borderWidth,
                updateTriggers: {
                  getPixelOffset: stopOffsetVersion,
                  getRadius: stopStyle,
                  getFillColor: stopStyle,
                  getLineColor: stopStyle,
                  getLineWidth: stopStyle
                }
              }),
              new TextLayer<StopMarker>({
                id: "hub-dots",
                data: hubData,
                opacity: stopsOpacity,
                parameters: ON_TOP,
                pickable: true,
                getPosition: (_, { index }) => hubMarkers[index]!.position,
                getPixelOffset: (_, { index }) => hubMarkers[index]!.offset,
                getText: () => "",
                getSize: 0,
                background: true,
                backgroundBorderRadius: HUB_CORNER_RADIUS,
                backgroundPadding: [HUB_RADIUS, HUB_RADIUS],
                getBackgroundColor: (_, { index }) => hubMarkers[index]!.fillColor,
                getBorderColor: (_, { index }) => hubMarkers[index]!.borderColor,
                getBorderWidth: (_, { index }) => hubMarkers[index]!.borderWidth,
                updateTriggers: {
                  getPixelOffset: stopOffsetVersion,
                  getBackgroundColor: stopStyle,
                  getBorderColor: stopStyle,
                  getBorderWidth: stopStyle
                }
              }),
              new TextLayer<StopMarker>({
                ...font,
                id: "stop-markers",
                data: stopData,
                opacity: stopsOpacity,
                parameters: ON_TOP,
                pickable: true,
                getPosition: (_, { index }) => stopMarkers[index]!.position,
                getPixelOffset: (_, { index }) => stopMarkers[index]!.offset,
                getText: (marker) => marker.text,
                getSize: STOP_FONT_SIZE,
                getColor: (_, { index }) => stopMarkers[index]!.textColor,
                background: true,
                backgroundBorderRadius: stopHalfHeight,
                backgroundPadding: [
                  stopPadding[0] + STOP_TEXT_NUDGE_X,
                  stopPadding[1] + STOP_TEXT_NUDGE_Y,
                  stopPadding[0] - STOP_TEXT_NUDGE_X,
                  stopPadding[1] - STOP_TEXT_NUDGE_Y
                ],
                getBackgroundColor: (_, { index }) => stopMarkers[index]!.fillColor,
                getBorderColor: (_, { index }) => stopMarkers[index]!.borderColor,
                getBorderWidth: (_, { index }) => stopMarkers[index]!.borderWidth,
                updateTriggers: {
                  getPixelOffset: stopOffsetVersion,
                  getColor: stopStyle,
                  getBackgroundColor: stopStyle,
                  getBorderColor: stopStyle,
                  getBorderWidth: stopStyle
                }
              }),
              ...(shownLocation === null ? [] : [new ScatterplotLayer<(typeof myLocation)[number]>({
                id: "location-accuracy",
                data: shownLocations,
                visible: accuracyOpacity > 0,
                opacity: accuracyOpacity * locationOpacity,
                parameters: ON_TOP,
                getPosition: (point) => point.position,
                getRadius: (point) => point.accuracy,
                radiusUnits: "meters",
                stroked: true,
                lineWidthUnits: "pixels",
                getLineWidth: 1,
                getFillColor: [...LOCATION_COLOR, 30],
                getLineColor: [...LOCATION_COLOR, 90]
              })]),
              ...(selectedMarker === null ? [] : [new TextLayer<Marker>({
                ...font,
                id: "selected-vehicle",
                data: selectedMarker === null ? [] : [selectedMarker],
                parameters: ON_TOP,
                getPosition: (marker) => marker.position,
                getPixelOffset: (marker) => marker.offset,
                getText: (marker) => marker.text,
                getSize: PILL_FONT_SIZE,
                getColor: [0, 0, 0, 0],
                background: true,
                backgroundBorderRadius: halfHeight + SELECTED_HALO_PIXELS,
                backgroundPadding: [padding[0] + SELECTED_HALO_PIXELS, padding[1] + SELECTED_HALO_PIXELS],
                getBackgroundColor: (marker) => [...marker.color, 90]
              })]),
              new ScatterplotLayer<Marker>({
                id: "vehicle-circles",
                data: circleData,
                parameters: ON_TOP,
                billboard: true,
                pickable: true,
                getPosition: (_, { index }) => circleMarkers[index]!.position,
                getPixelOffset: (_, { index }) => [circleMarkers[index]!.offset[0], -circleMarkers[index]!.offset[1]],
                getRadius: (_, { index }) => {
                  const marker = circleMarkers[index]!
                  return (MARKER_RADIUS - marker.ringWidth / 2) * (APPEAR_SCALE + (1 - APPEAR_SCALE) * marker.opacity)
                },
                radiusUnits: "pixels",
                stroked: true,
                lineWidthUnits: "pixels",
                getFillColor: (_, { index }) => [...circleMarkers[index]!.color, circleMarkers[index]!.opacity * 255],
                getLineColor: (_, { index }) => [255, 255, 255, circleMarkers[index]!.opacity * 255],
                getLineWidth: (_, { index }) => circleMarkers[index]!.ringWidth,
                updateTriggers: {
                  getPosition: frameNumber,
                  getPixelOffset: frameNumber,
                  getRadius: frameNumber,
                  getLineWidth: frameNumber,
                  getFillColor: fadeVersion,
                  getLineColor: fadeVersion
                }
              }),
              new IconLayer({
                id: "vehicle-arrows",
                parameters: ON_TOP,
                data: {
                  length: arrowCount,
                  attributes: {
                    getPosition: { value: arrowPositions, size: 2 },
                    getPixelOffset: { value: arrowOffsets, size: 2 },
                    getColor: { value: arrowColors, size: 4, normalized: true },
                    getAngle: { value: arrowAngles, size: 1 },
                    getSize: { value: arrowSizes, size: 1 }
                  }
                },
                iconAtlas: ARROW_ICON,
                iconMapping: { arrow: { x: 0, y: 0, width: 64, height: 32, anchorY: 32, mask: true } },
                getIcon: () => "arrow",
                sizeUnits: "pixels",
              }),
              new TextLayer<Marker>({
                ...font,
                id: "vehicle-markers",
                data: vehicleData,
                parameters: STACKED,
                extensions: [stackInDataOrder],
                pickable: true,
                getPosition: (_, { index }) => markers[index]!.position,
                getPixelOffset: (_, { index }) => markers[index]!.offset,
                getText: (marker) => marker.text,
                getSize: PILL_FONT_SIZE,
                getColor: (_, { index }) => [255, 255, 255, markers[index]!.opacity * 255],
                background: true,
                backgroundBorderRadius: PILL_HALF_HEIGHT + SELECTED_HALO_PIXELS,
                backgroundPadding: [PILL_PADDING_X, PILL_PADDING_Y],
                getBackgroundColor: (_, { index }) => [...markers[index]!.color, markers[index]!.opacity * 255],
                getBorderColor: (_, { index }) => [255, 255, 255, markers[index]!.opacity * 255],
                getBorderWidth: (_, { index }) => markers[index]!.ringWidth,
                updateTriggers: {
                  getPosition: frameNumber,
                  getPixelOffset: frameNumber,
                  getBorderWidth: frameNumber,
                  getColor: fadeVersion,
                  getBackgroundColor: fadeVersion,
                  getBorderColor: fadeVersion
                }
              }),
              ...(shownLocation === null ? [] : [
                new ScatterplotLayer<{ readonly position: [number, number]; readonly radius: number; readonly alpha: number }>({
                  id: "location-shadow",
                  data: shownLocations.flatMap(({ position }) => LOCATION_SHADOW.map((ring) => ({ position, ...ring }))),
                  parameters: ON_TOP,
                  getPosition: (ring) => ring.position,
                  getRadius: (ring) => ring.radius,
                  radiusScale: locationScale,
                  opacity: locationOpacity,
                  radiusUnits: "pixels",
                  getFillColor: (ring) => [0, 0, 0, ring.alpha]
                }),
                new ScatterplotLayer<(typeof myLocation)[number]>({
                  id: "location-ring",
                  data: shownLocations,
                  parameters: ON_TOP,
                  getPosition: (point) => point.position,
                  getRadius: LOCATION_RADIUS,
                  radiusScale: locationScale,
                  opacity: locationOpacity,
                  radiusUnits: "pixels",
                  getFillColor: [255, 255, 255]
                }),
                new ScatterplotLayer<(typeof myLocation)[number]>({
                  id: "location",
                  data: shownLocations,
                  parameters: ON_TOP,
                  getPosition: (point) => point.position,
                  getRadius: LOCATION_DOT_RADIUS,
                  radiusScale: locationScale * (reducedMotion.matches ? 1 : 1 - LOCATION_PULSE * pulseDepth),
                  opacity: locationOpacity,
                  radiusUnits: "pixels",
                  getFillColor: LOCATION_COLOR
                })
              ])
            ]
          })
          const deck = (overlay as unknown as { readonly _deck?: { readonly layerManager: { updateLayers(): void } | null } })._deck
          deck?.layerManager?.updateLayers()

          frame = requestAnimationFrame(draw)
        })
        return Effect.sync(() => cancelAnimationFrame(frame))
      }).pipe(Effect.forkScoped)
    }))
)
