import { Mount } from "@effect/ui"
import { Effect, Queue, Schedule, Schema, Stream } from "effect"
import maplibregl, { type GeoJSONSource } from "maplibre-gl"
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
import { attachMapGestures } from "./map/gestures.ts"
import {
  arrangeStopBundle,
  arrangeVehicleBundle,
  BoxGrid,
  Bundles,
  type Placed,
  ScratchList,
  slideToZero,
  sortSlice,
  unplaced
} from "./map/layout.ts"
import {
  type Circle,
  decodeDeltaShape,
  decodeDetailVehicle,
  decodeDetailVehicleInto,
  decodeOverviewVehicle,
  decodeOverviewVehicleInto,
  DETAIL_KIND,
  DETAIL_STRIDE,
  type ListedAlert,
  type LiveMessage,
  METERS_PER_DEGREE,
  OVERVIEW_KIND,
  OVERVIEW_STRIDE,
  type ServerStopPayload,
  type ServerTripPayload,
  type Stop,
  type StopTile,
  type Vehicle,
  type VehicleInfo,
  type VehicleInfoMessage,
  WIDE_OVERVIEW_KIND
} from "./map/protocol.ts"
import {
  DARK_CASING,
  DARK_MAP_COLORS,
  DARK_STOP_COLORS,
  DARK_STOP_MODE_COLORS,
  ENDED_COLOR,
  LIGHT_STOP_COLORS,
  LIGHT_STOP_MODE_COLORS,
  loadInitialStyle,
  MODE_COLORS,
  OTHER_COLOR,
  refreshTileList,
  type StopColors
} from "./map/style.ts"
import {
  emptyTileRange,
  metersBetween,
  regionalOverviewTiles,
  tileBoundsFeature,
  tileKeys,
  updateTileRange,
  WIDE_WILDCARD
} from "./map/tiles.ts"
import { type Motion, planFor, type Report, type Shape, shapeCoordinates, step, toReport, updateReport } from "./motion.ts"
import { type Alert, type Area, type Line, SheetState, type StopPanel, type TripPanel } from "./SelectionPanel.ts"

export const Mode = Schema.Literals(["bus", "tram", "metro", "train", "ferry"])
export type Mode = typeof Mode.Type

export const ConnectionStatus = Schema.Literals(["connecting", "connected", "reconnecting", "unsupported"])
export type ConnectionStatus = typeof ConnectionStatus.Type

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
  | { readonly _tag: "ChangedConnection"; readonly status: ConnectionStatus }
  | { readonly _tag: "InteractedMap" }

interface TrackedVehicle extends Placed {
  vehicle: Vehicle
  report: Report
  detailAt: number
  clockOffset: number
  motion: Motion
  ring: number
  pill: number
  pillEase: number
  shown: number
  seenAt: number
  forgetAfterMs: number
  isAway: boolean
  wx: number
  wy: number
  wxLon: number
  wyLat: number
  cachedRoute: string
  cachedPillHalfW: number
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

const FORGET_AFTER_MS = 8000
const METRO_FORGET_AFTER_MS = 30000
const TRAIN_FORGET_AFTER_MS = 90000
const WIDE_FORGET_AFTER_MS = 20000
const MIN_OFFSCREEN_MARGIN_METERS = 400

const forgetAfterForMode = (mode: string, base: number): number =>
  mode === "train" ? TRAIN_FORGET_AFTER_MS : mode === "metro" ? METRO_FORGET_AFTER_MS : base
const DETAIL_HOLD_MS = 3000
const DETAIL_TILE_ZOOM = 10
const DETAIL_MIN_ZOOM = 9
const SHAPE_MIN_ZOOM = 12
const MAX_SHAPE_BATCH = 48
const MAX_INFLIGHT_SHAPE_BATCHES = 2
const MAX_SHAPE_RETRIES = 3
const SHAPE_RETRY_BASE_MS = 500
const MAX_INFLIGHT_STOP_TILES = 6
const MAX_NEW_LABELS_PER_FRAME = 16
const MAX_CACHED_SHAPES = 300
const MAX_CACHED_STOP_TILES = 64
const MAX_CACHED_DOT_TILES = 64
const MAX_KNOWN_STOP_POSITIONS = 500
const MAX_TEXT_WIDTHS = 1000
const DETAIL_MIN_PAD_METERS = 800
const REGIONAL_OVERVIEW_MIN_ZOOM = 8
const REGIONAL_OVERVIEW_MAX_ZOOM = 12
const REGIONAL_OVERVIEW_RADIUS_METERS = 100_000
const REGIONAL_OVERVIEW_MID_RADIUS_METERS = 35_000
const WIDE_OVERVIEW_ZOOM = 6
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
const FOCUS_ZOOM = STOP_NAME_MIN_ZOOM + 0.7
const STOP_NAME_MIN_SCALE = 0.8
const STOP_NAME_FULL_ZOOM = STOP_NAME_MIN_ZOOM + 2
const PILL_MORPH_MS = 200
const STOP_FADE_MS = 220
const SMOOTH_IDLE_MIN_ZOOM = 15
const GROUP_MIN_ZOOM = 13
const PAIR_FRAME_MIN_METERS = 40
const PAIR_FRAME_MAX_METERS = 4000
const PAIR_FRAME_MARGIN_RATIO = 0.25
const PAIR_FRAME_MIN_MARGIN = 96
const PANEL_WIDTH_PIXELS = 372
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
const AREA_RADIUS_VIEWPORT_RATIO = 0.32
const AREA_REPORT_MS = 200
const AREA_GESTURE_SHEET_MS = 500
const MIN_AREA_RADIUS = 150
const MAX_AREA_RADIUS = 1000
const STOP_TILE_ZOOM = 13
const CLOCK_TICK_MS = 15_000
const CLOCK_OFFSET_UPWARD_BLEND = 0.05
const EARTH_CIRCUMFERENCE_METERS = 40_075_016.686
const TILE_SIZE = 512
const WIDE_MIN_WIDTH = 640
const SHEET_HEIGHT_RATIO = 0.5
const FOLDED_SHEET_PADDING = 80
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
const ROUTE_STOP_BORDER_WIDTH = 3
const PASSED_STOP_BORDER_WIDTH = 2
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
const PILL_FONT_SIZE = 12
const PILL_FONT = "600 12px system-ui, sans-serif"
const PILL_PADDING_X = 7
const PILL_PADDING_Y = 5
const PILL_HALF_HEIGHT = PILL_FONT_SIZE / 2 + PILL_PADDING_Y
const CIRCLE_CHEVRON_SIZE = 7.8
const CIRCLE_CHEVRON_GAP = -3.0
const PILL_CHEVRON_SIZE = 9.0
const PILL_CHEVRON_GAP = -3.5

const DEG_TO_RAD = Math.PI / 180
const pointerAnchor = { x: 0, y: 0 }

// Place a directional pointer along a stadium (pill) boundary so its origin shifts smoothly
// along the pill spine with heading and its tucked base never pokes out past the curved rim.
const PILL_CAP_SIN = 0.26 // ~15°: reach circular endcaps early so pointer stays normal to the pill edge
const pillPointerAnchor = (
  halfW: number,
  halfH: number,
  eastDir: number,
  northDir: number,
  gap: number,
  out: { x: number; y: number }
) => {
  const straight = halfW - halfH
  if (straight <= 0) {
    const offset = halfH + gap
    out.x = eastDir * offset
    out.y = -northDir * offset
    return
  }
  const absEast = Math.abs(eastDir)
  if (absEast >= PILL_CAP_SIN) {
    const offset = halfH + gap
    out.x = (eastDir < 0 ? -straight : straight) + eastDir * offset
    out.y = -northDir * offset
    return
  }
  const capBlend = Math.sin((absEast / PILL_CAP_SIN) * (Math.PI / 2))
  const spineX = (eastDir < 0 ? -straight : straight) * capBlend
  const absNorth = Math.abs(northDir)
  const rem = straight - Math.abs(spineX)
  const sideReach = absNorth > 1e-4 ? halfH / absNorth : Infinity
  const remNorth = rem * northDir
  const reach = sideReach * absEast <= rem
    ? sideReach
    : rem * absEast + Math.sqrt(Math.max(0, halfH * halfH - remNorth * remNorth))
  const offset = reach + gap
  out.x = spineX + eastDir * offset
  out.y = -northDir * offset
}
const OFF_LINE_OPACITY = 0.3
const STOP_LABEL_PRIORITY: Record<string, number> = { train: 5, metro: 4, tram: 3, ferry: 2, bus: 1 }

const darkScheme = matchMedia("(prefers-color-scheme: dark)")
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)")
let isDarkScheme = darkScheme.matches
let isReducedMotion = reducedMotion.matches
darkScheme.addEventListener("change", () => { isDarkScheme = darkScheme.matches })
reducedMotion.addEventListener("change", () => { isReducedMotion = reducedMotion.matches })
const MAP_STYLE = new URLSearchParams(location.search).get("style") ?? "positron"

const speedKmh = (vehicle: Vehicle) =>
  vehicle.speed === null || !Number.isFinite(vehicle.speed) ? null : Math.round(vehicle.speed * KMH_PER_METERS_PER_SECOND)

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

const updateClockOffset = (current: number, sampleOffset: number): number =>
  sampleOffset <= current ? sampleOffset : current + (sampleOffset - current) * CLOCK_OFFSET_UPWARD_BLEND

const waitUntilOnlineAndVisible = () =>
  Effect.callback<void>((resume) => {
    const check = () => {
      if (!document.hidden && navigator.onLine !== false) {
        cleanup()
        resume(Effect.void)
      }
    }
    const cleanup = () => {
      document.removeEventListener("visibilitychange", check)
      window.removeEventListener("online", check)
    }
    if (!document.hidden && navigator.onLine !== false) {
      resume(Effect.void)
      return
    }
    document.addEventListener("visibilitychange", check)
    window.addEventListener("online", check)
    return Effect.sync(cleanup)
  })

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
      sheetState: SheetState,
      locateCount: Schema.Number,
      isDebugOpen: Schema.Boolean,
      isShowingDebugStatus: Schema.Boolean,
      isShowingDebugStats: Schema.Boolean,
      isShowingDebugTiles: Schema.Boolean,
      debugResetCount: Schema.Number,
      debugReconnectCount: Schema.Number,
      debugJump: Schema.NullOr(Schema.Struct({ place: Schema.String, count: Schema.Number }))
    }
  },
  (node: HTMLElement, args, changes) =>
    Stream.callback<MapEvent>(Effect.fnUntraced(function*(queue) {
      const { style: initialStyle, lightColors: initialLightColors } = yield* loadInitialStyle(MAP_STYLE, isDarkScheme)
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
      yield* Effect.callback<void>((resume) => {
        map.once("load", () => resume(Effect.void))
      })
      yield* refreshTileList(map).pipe(Effect.forkScoped)

      const lightMapColors = initialLightColors ?? Object.fromEntries(
        Object.entries(MAP_STYLE === "positron" ? DARK_MAP_COLORS : {})
          .filter(([id]) => map.getLayer(id) !== undefined)
          .map(([id, paint]) => [
            id,
            Object.fromEntries(Object.keys(paint).map((property) => [property, map.getPaintProperty(id, property)]))
          ])
      )
      const showScheme = () => {
        isDarkScheme = darkScheme.matches
        for (const [id, paint] of Object.entries(isDarkScheme && MAP_STYLE === "positron" ? DARK_MAP_COLORS : lightMapColors)) {
          if (map.getLayer(id) === undefined) continue
          for (const [property, value] of Object.entries(paint)) map.setPaintProperty(id, property, value)
        }
        if (map.getLayer("selected-route-casing")) {
          map.setPaintProperty("selected-route-casing", "line-color", isDarkScheme ? DARK_CASING : "white")
        }
      }
      if (initialLightColors === null) showScheme()
      yield* Effect.acquireRelease(
        Effect.sync(() => darkScheme.addEventListener("change", showScheme)),
        () => Effect.sync(() => darkScheme.removeEventListener("change", showScheme))
      )

      const gestures = yield* Effect.acquireRelease(
        Effect.sync(() => attachMapGestures(node, map)),
        (controller) => Effect.sync(() => controller.destroy())
      )
      const isGestureActive = gestures.isActive

      map.addSource("selected-route", { type: "geojson", data: { type: "FeatureCollection", features: [] } })
      map.addLayer({
        id: "selected-route-casing",
        type: "line",
        source: "selected-route",
        layout: { "line-join": "round", "line-cap": "round" },
        paint: {
          "line-color": isDarkScheme ? DARK_CASING : "white",
          "line-width": 10
        }
      })
      map.addLayer({
        id: "selected-route",
        type: "line",
        source: "selected-route",
        layout: { "line-join": "round", "line-cap": "round" },
        paint: {
          "line-width": 6,
          "line-color": ["get", "color"],
          "line-color-transition": { duration: 0, delay: 0 }
        }
      })

      let mapWidth = node.clientWidth || 1
      let mapHeight = node.clientHeight || 1
      let padBottom = 0
      let isCameraStale = true
      const sheetPadding = (state: SheetState) => {
        if (state === "open") return mapHeight * SHEET_HEIGHT_RATIO
        const sheet = node.parentElement?.querySelector<HTMLElement>(".sheet")
        if (sheet === null || sheet === undefined) return FOLDED_SHEET_PADDING
        const beforeHeight = parseFloat(getComputedStyle(sheet, "::before").height)
        const minHeight = sheet.clientHeight - beforeHeight
        if (!Number.isFinite(minHeight) || minHeight <= 0 || minHeight >= sheet.clientHeight) return FOLDED_SHEET_PADDING
        if (state === "collapsed") return minHeight
        const fold = sheet.querySelector<HTMLElement>(".sheet-fold")
        return minHeight + (fold?.offsetTop ?? 0)
      }
      const fitPadding = () => {
        mapWidth = node.clientWidth || 1
        mapHeight = node.clientHeight || 1
        const isWide = mapWidth >= WIDE_MIN_WIDTH
        padBottom = isWide ? 0 : sheetPadding(filters.sheetState)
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

      const renderer = yield* Effect.acquireRelease(
        Effect.sync(() => new MapRenderer(map.getCanvasContainer())),
        (renderer) => Effect.sync(() => renderer.destroy())
      )
      let renderFrame: ((now: number, fromMapRender: boolean) => void) | null = null
      let lastMapRenderAt = 0
      let reportedBearing = 0
      let followLocked = false
      let followTargetZoom: number | null = null
      let hasInteracted = false
      const stopFollowing = () => {
        if (!hasInteracted) {
          hasInteracted = true
          Queue.offerUnsafe(queue, { _tag: "InteractedMap" })
        }
        followLocked = false
        followTargetZoom = null
        if (filters.isFollowing) {
          filters = { ...filters, isFollowing: false }
          Queue.offerUnsafe(queue, { _tag: "StoppedFollowing" })
        }
      }
      gestures.setOnUserCamera(stopFollowing)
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
      let showBus = args.modes.includes("bus")
      let showTram = args.modes.includes("tram")
      let showMetro = args.modes.includes("metro")
      let showTrain = args.modes.includes("train")
      let showFerry = args.modes.includes("ferry")
      const syncActiveModes = (modes: ReadonlyArray<Mode>) => {
        showBus = modes.includes("bus")
        showTram = modes.includes("tram")
        showMetro = modes.includes("metro")
        showTrain = modes.includes("train")
        showFerry = modes.includes("ferry")
      }
      const isModeShown = (mode: string): boolean => {
        switch (mode) {
          case "bus": return showBus
          case "tram": return showTram
          case "metro": return showMetro
          case "train": return showTrain
          case "ferry": return showFerry
          default: return false
        }
      }
      let myLocation: Array<{ readonly position: [number, number]; readonly accuracy: number }> = []
      let isLocating = false
      let locationWatch: number | null = null
      const moveToLocation = () => {
        const current = myLocation[0]
        if (current === undefined) return
        isLocating = false
        map.easeTo({ center: current.position, zoom: Math.max(map.getZoom(), FOCUS_ZOOM) })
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
      const retryTimers = new Set<ReturnType<typeof setTimeout>>()
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          disposed = true
          fetchAbort.abort()
          for (const timer of retryTimers) clearTimeout(timer)
          retryTimers.clear()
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
      const shapeRetries = new Map<string, number>()

      const isPriorityShape = (key: string): boolean => {
        if (key === filters.tripRoute?.shape) return true
        if (filters.selectedId !== null && vehicles.get(filters.selectedId)?.vehicle.shape === key) return true
        if (filters.focusId !== null && vehicles.get(filters.focusId)?.vehicle.shape === key) return true
        return false
      }

      const evictShapesIfNeeded = () => {
        if (shapes.size <= MAX_CACHED_SHAPES) return
        for (const [key, entry] of shapes) {
          if (shapes.size <= MAX_CACHED_SHAPES) break
          if (entry === "loading" || isPriorityShape(key)) continue
          shapes.delete(key)
          shapeRetries.delete(key)
        }
      }

      const knownStopPositions = new Map<string, { readonly name: string; readonly position: readonly [number, number] }>()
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
      const stopRefCounts = new Map<string, number>()
      const hubStops = new Map<string, TrackedStop>()
      const hubRefCounts = new Map<string, number>()
      const hubExpandZoom = new Map<string, number>()
      const hubModes = new Map<string, ReadonlyArray<Mode>>()
      const stopTileEntries = new Map<string, { readonly stops: Array<TrackedStop>; readonly hubs: Array<TrackedStop> }>()
      let specialStops: Array<TrackedStop> = []
      const stopTiles = new Set<string>()
      const dotTiles = new Map<string, Float32Array>()

      const evictTilesIfNeeded = () => {
        const bounds = map.getBounds()
        if (stopTileEntries.size > MAX_CACHED_STOP_TILES) {
          const keep = new Set(tileKeys(bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth(), STOP_TILE_ZOOM, 1))
          for (const [key, entry] of stopTileEntries) {
            if (stopTileEntries.size <= MAX_CACHED_STOP_TILES) break
            if (keep.has(key)) continue
            stopTileEntries.delete(key)
            stopTiles.delete(`stops:${key}`)
            for (const stop of entry.stops) {
              const next = (stopRefCounts.get(stop.stop.id) ?? 1) - 1
              if (next <= 0) {
                stopRefCounts.delete(stop.stop.id)
                trackedStops.delete(stop.stop.id)
              } else {
                stopRefCounts.set(stop.stop.id, next)
              }
            }
            for (const hub of entry.hubs) {
              const next = (hubRefCounts.get(hub.stop.id) ?? 1) - 1
              if (next <= 0) {
                hubRefCounts.delete(hub.stop.id)
                hubStops.delete(hub.stop.id)
                hubExpandZoom.delete(hub.stop.id)
                hubModes.delete(hub.stop.id)
              } else {
                hubRefCounts.set(hub.stop.id, next)
              }
            }
          }
        }
        if (dotTiles.size > MAX_CACHED_DOT_TILES) {
          const dotZoom = Math.min(STOP_TILE_ZOOM, Math.max(FAINT_STOP_MIN_ZOOM, Math.floor(map.getZoom())))
          const keepDots = new Set(tileKeys(bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth(), dotZoom, 1))
          for (const key of dotTiles.keys()) {
            if (dotTiles.size <= MAX_CACHED_DOT_TILES) break
            if (keepDots.has(key)) continue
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
        const b = map.getBounds()
        const alerts = listedAlerts
          .filter(({ bounds: [west, south, east, north] }) =>
            west <= b.getEast() && east >= b.getWest() && south <= b.getNorth() && north >= b.getSouth()
          )
          .map(({ bounds: _, ...alert }) => alert)
        const shown = JSON.stringify(alerts)
        if (shown === shownAlerts) return
        shownAlerts = shown
        Queue.offerUnsafe(queue, { _tag: "ChangedAlerts", alerts })
      }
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
      let isGcSeen = false
      let hasGcProbe = false
      let gcCount = 0
      let gcCountedSince = performance.now()
      const gcProbe = new FinalizationRegistry(() => {
        isGcSeen = true
        hasGcProbe = false
      })
      const isDebugObserving = () => filters.isShowingDebugStatus || filters.isShowingDebugStats
      let lastEmittedStatusKey = ""
      let sessionBytes = 0
      let connectionState: "connecting" | "connected" = "connecting"
      let reportedConnectionStatus: ConnectionStatus = "connecting"
      const emitConnectionStatus = (status: ConnectionStatus) => {
        if (status === reportedConnectionStatus) return
        reportedConnectionStatus = status
        Queue.offerUnsafe(queue, { _tag: "ChangedConnection", status })
      }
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
        lastEmittedStatusKey = ""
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

      const emitDebug = (force = false) => {
        if (!isDebugObserving()) return
        const now = performance.now()
        const center = map.getCenter()
        const zoom = map.getZoom()
        if (!force && !filters.isShowingDebugStats) {
          const slowTag = slowFrames.length > 0
            ? `${slowFrames[0]!.at}:${Math.floor((now - slowFrames[0]!.at) / 1000)}`
            : ""
          const statusKey = `${connectionState}|${zoom.toFixed(1)}|${center.lat.toFixed(3)}|${center.lng.toFixed(3)}|${slowTag}`
          if (statusKey === lastEmittedStatusKey) return
          lastEmittedStatusKey = statusKey
        }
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
        Queue.offerUnsafe(queue, {
          _tag: "ChangedDebug",
          debug: {
            connection: connectionState,
            connectCount,
            zoom,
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

      const updateSpecialStops = (forceBump = false) => {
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
        const nextSpecial = [...knownStopPositions].flatMap(([id, { name, position }]) => {
          const isSpecial = routeStops.has(id) || passedStops.has(id) || id === selectedId
          if (!isSpecial || trackedStops.has(id) || hubStops.has(id)) return []
          if (id.startsWith("place:") && (id !== selectedId || hasSelectedPlaceMembers)) return []
          return [trackStop({ id, name, code: "", lon: position[0], lat: position[1], place: id }, name, "")]
        })
        let changed = forceBump || nextSpecial.length !== specialStops.length
        if (!changed) {
          for (let i = 0; i < nextSpecial.length; i++) {
            const a = nextSpecial[i]!.stop
            const b = specialStops[i]!.stop
            if (a.id !== b.id || a.lon !== b.lon || a.lat !== b.lat) {
              changed = true
              break
            }
          }
        }
        specialStops = nextSpecial
        if (changed) stopsVersion++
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
                if (disposed || stopTileEntries.has(key)) return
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
                  hubRefCounts.set(id, (hubRefCounts.get(id) ?? 0) + 1)
                  tileHubs.push(hub)
                }
                for (const stop of stops) {
                  let tracked = trackedStops.get(stop.id)
                  if (tracked === undefined) {
                    tracked = trackStop(stop, placeNames.get(stop.place) ?? stop.name, stop.platform ?? "")
                    trackedStops.set(stop.id, tracked)
                  }
                  stopRefCounts.set(stop.id, (stopRefCounts.get(stop.id) ?? 0) + 1)
                  tileStops.push(tracked)
                }
                stopTileEntries.set(key, { stops: tileStops, hubs: tileHubs })
                evictTilesIfNeeded()
                updateSpecialStops(true)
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
        const visibleHeight = Math.max(1, mapHeight - padBottom)
        const radiusPixels = Math.min(AREA_RADIUS_PIXELS, Math.min(mapWidth, visibleHeight) * AREA_RADIUS_VIEWPORT_RATIO)
        return {
          lon: center.lng,
          lat: center.lat,
          radius: Math.min(MAX_AREA_RADIUS, Math.max(MIN_AREA_RADIUS, metersPerPixel * radiusPixels))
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
      gestures.setOnGestureEnd(() => {
        if (!isGestureActive()) reportArea(true)
      })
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
          }
        }
      })
      const syncDebugTimer = () => {
        clearInterval(debugTimer)
        debugTimer = undefined
        renderer.getLabel = getLabel
        map.easeTo = easeTo
        map.fitBounds = fitBounds
        map.off("sourcedata", countTile)
        domChanges.disconnect()
        if (!isDebugObserving()) return
        debugTimer = setInterval(emitDebug, DEBUG_REPORT_MS)
        renderer.getLabel = timedGetLabel
        map.easeTo = timedEaseTo
        map.fitBounds = timedFitBounds
        map.on("sourcedata", countTile)
        if (filters.isShowingDebugStatus) {
          domChanges.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true })
        }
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
        if (filters.isShowingDebugStats) {
          bucketAt(performance.now()).streamBytes += totalLength
          sessionBytes += totalLength
        }
        const merged = new Uint8Array(totalLength)
        let offset = 0
        for (const chunk of chunks) {
          merged.set(chunk, offset)
          offset += chunk.byteLength
        }
        const dv = new DataView(merged.buffer, merged.byteOffset, merged.byteLength)
        const returned = new Set<string>()
        let pos = 0
        while (pos + 2 <= merged.byteLength) {
          const keyLen = dv.getUint16(pos, true)
          pos += 2
          if (pos + keyLen + 4 > merged.byteLength) break
          const key = textDecoder.decode(merged.subarray(pos, pos + keyLen))
          pos += keyLen
          const dataLen = dv.getUint32(pos, true)
          pos += 4
          if (pos + dataLen > merged.byteLength) break
          try {
            shapes.set(key, decodeDeltaShape(merged, pos, pos + dataLen))
            shapeRetries.delete(key)
            returned.add(key)
          } catch {
            shapes.set(key, "missing")
          }
          pos += dataLen
        }
        for (const key of batchKeys) {
          if (!returned.has(key)) {
            shapes.set(key, "missing")
            shapeRetries.delete(key)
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
            const isPriority = item.priority || isPriorityShape(item.key)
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
              let maxAttempt = 0
              for (const key of batchKeys) {
                if (shapes.get(key) === "loading") shapes.delete(key)
                if (isPriorityShape(key)) {
                  const attempts = (shapeRetries.get(key) ?? 0) + 1
                  if (attempts <= MAX_SHAPE_RETRIES) {
                    shapeRetries.set(key, attempts)
                    if (attempts > maxAttempt) maxAttempt = attempts
                    retryPriority.push(key)
                  }
                }
              }
              if (retryPriority.length > 0 && !disposed && activeTransport === transport) {
                const delayMs = SHAPE_RETRY_BASE_MS * (2 ** (maxAttempt - 1))
                const timer = setTimeout(() => {
                  retryTimers.delete(timer)
                  if (!disposed && activeTransport === transport) loadShapes(retryPriority)
                }, delayMs)
                retryTimers.add(timer)
              }
            })
            .finally(() => {
              inFlightShapeBatches--
              drainShapeQueue()
            })
        }
      }
      const loadShapes = (keys: ReadonlyArray<string>) => {
        for (const key of keys) {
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
          if (item.priority) pendingShapes.unshift(item)
          else pendingShapes.push(item)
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
            followTargetZoom = map.getZoom() < FOCUS_ZOOM ? FOCUS_ZOOM : null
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
            latest.isShowingDebugTiles !== filters.isShowingDebugTiles ||
            latest.isShowingDebugStatus !== filters.isShowingDebugStatus ||
            latest.isShowingDebugStats !== filters.isShowingDebugStats
          const isDebugReset = latest.debugResetCount !== filters.debugResetCount || (latest.isDebugOpen && !filters.isDebugOpen)
          const isDebugToggling = latest.isDebugOpen !== filters.isDebugOpen ||
            latest.isShowingDebugStatus !== filters.isShowingDebugStatus ||
            latest.isShowingDebugStats !== filters.isShowingDebugStats
          const isSheetMoving = latest.sheetState !== filters.sheetState || isAreaVisibilityChanging
          const isReconnecting = latest.debugReconnectCount !== filters.debugReconnectCount
          const debugJump = latest.debugJump !== null && latest.debugJump.count !== filters.debugJump?.count
            ? latest.debugJump.place
            : null
          filters = latest
          syncActiveModes(latest.modes)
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
          if (isDebugChanging || isDebugReset) emitDebug(true)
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
            updateSpecialStops(true)
          }
          const selected = latest.selectedId === null ? undefined : vehicles.get(latest.selectedId)
          showSelected(selected?.vehicle ?? null)
          const tripShape = latest.tripRoute?.shape
          if (tripShape === undefined) return Effect.void
          loadShapes([tripShape])
          return Effect.void
        })).pipe(Effect.forkScoped)

      const handleBinary = (bytes: Uint8Array) => {
        const now = performance.now()
        const size = bytes.byteLength
        if (size <= 1) return
        const dv = new DataView(bytes.buffer, bytes.byteOffset, size)
        const kind = bytes[0]!
        if (kind !== DETAIL_KIND && kind !== OVERVIEW_KIND && kind !== WIDE_OVERVIEW_KIND) return
        const isDetail = kind === DETAIL_KIND
        const stride = isDetail ? DETAIL_STRIDE : OVERVIEW_STRIDE
        const forgetAfterMs = kind === WIDE_OVERVIEW_KIND ? WIDE_FORGET_AFTER_MS : FORGET_AFTER_MS
        let offset = 1
        let recordCount = 0

        while (offset + stride <= size) {
          const number = dv.getUint32(offset, true)
          const info = vehicleInfos.get(number)
          if (isDetail) {
            if (info === undefined) {
              offset += DETAIL_STRIDE
              continue
            }
            const vehicleForgetMs = forgetAfterForMode(info.mode, forgetAfterMs)
            recordCount++
            const tracked = vehicles.get(info.id)
            if (tracked === undefined) {
              const vehicle = decodeDetailVehicle(dv, bytes, offset, info)
              offset += DETAIL_STRIDE
              if (info.id === filters.selectedId) showSelected(vehicle)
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
                pill: -1,
                pillEase: 0,
                shown: 0,
                seenAt: now,
                forgetAfterMs: vehicleForgetMs,
                wx: 0,
                wy: 0,
                wxLon: NaN,
                wyLat: NaN,
                cachedRoute: "",
                cachedPillHalfW: PILL_HALF_HEIGHT,
                ...unplaced()
              }
              vehicles.set(info.id, added)
              vehicleList.push(added)
              continue
            }
            const vehicle = decodeDetailVehicleInto(dv, bytes, offset, info, tracked.vehicle)
            offset += DETAIL_STRIDE
            if (info.id === filters.selectedId) showSelected(vehicle)
            tracked.seenAt = now
            tracked.forgetAfterMs = vehicleForgetMs
            tracked.detailAt = now
            if (vehicle.time * 1000 > tracked.report.time) {
              updateReport(vehicle, tracked.report)
              tracked.clockOffset = updateClockOffset(tracked.clockOffset, now - tracked.report.time)
            }
          } else {
            if (info === undefined) {
              offset += OVERVIEW_STRIDE
              continue
            }
            const vehicleForgetMs = forgetAfterForMode(info.mode, forgetAfterMs)
            recordCount++
            const time = dv.getUint32(offset + 12, true)
            const tracked = vehicles.get(info.id)
            if (tracked !== undefined) {
              if (now - tracked.detailAt < DETAIL_HOLD_MS || time * 1000 < tracked.report.time) {
                offset += OVERVIEW_STRIDE
                continue
              }
              if (time * 1000 === tracked.report.time) {
                tracked.seenAt = now
                tracked.forgetAfterMs = vehicleForgetMs
                offset += OVERVIEW_STRIDE
                continue
              }
              const vehicle = decodeOverviewVehicleInto(dv, offset, info, tracked.vehicle)
              offset += OVERVIEW_STRIDE
              if (info.id === filters.selectedId) showSelected(vehicle)
              tracked.seenAt = now
              tracked.forgetAfterMs = vehicleForgetMs
              if (time * 1000 > tracked.report.time) {
                updateReport(vehicle, tracked.report)
                tracked.clockOffset = updateClockOffset(tracked.clockOffset, now - tracked.report.time)
              }
              continue
            }
            const vehicle = decodeOverviewVehicle(dv, offset, info)
            offset += OVERVIEW_STRIDE
            if (info.id === filters.selectedId) showSelected(vehicle)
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
              pill: -1,
              pillEase: 0,
              shown: 0,
              seenAt: now,
              forgetAfterMs: vehicleForgetMs,
              wx: 0,
              wy: 0,
              wxLon: NaN,
              wyLat: NaN,
              cachedRoute: "",
              cachedPillHalfW: PILL_HALF_HEIGHT,
              ...unplaced()
            }
            vehicles.set(info.id, added)
            vehicleList.push(added)
          }
        }

        if (!filters.isShowingDebugStats) return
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
      }

      let failedAttempts = 0
      if (typeof WebTransport === "undefined") {
        emitConnectionStatus("unsupported")
      } else {
        const connectOnce = Effect.scoped(
          Effect.gen(function*() {
            yield* waitUntilOnlineAndVisible()
            if (connectCount > 0 || failedAttempts >= 2) emitConnectionStatus("reconnecting")
            const { port, certificateHash } = yield* Effect.tryPromise(async () => {
              const response = await fetch("/api/webtransport", { signal: fetchAbort.signal })
              if (!response.ok) throw new Error(`webtransport config: ${response.status}`)
              return await response.json() as { readonly port: number; readonly certificateHash: Array<number> }
            })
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
            failedAttempts = 0
            connectCount++
            emitConnectionStatus("connected")
            vehicleInfos.clear()
            shapeRetries.clear()
            for (const [k, v] of shapes) {
              if (v === "missing") shapes.delete(k)
            }
            sentWanted = ""
            sendWanted = (line) => {
              writer.write(textEncoder.encode(line + "\n")).catch(() => {
                if (activeTransport === transport) transport.close()
              })
            }
            updateWanted()
            if (filters.tripRoute?.shape !== undefined) loadShapes([filters.tripRoute.shape])
            drainShapeQueue()

            const learnVehicleInfos = (infos: VehicleInfoMessage["vehicles"]) => {
              for (const [number, id, mode, route, shape, _trip, status] of infos) {
                vehicleInfos.set(number, { id, mode, route, shape, status })
                const existing = vehicles.get(id)
                if (existing !== undefined) {
                  existing.vehicle.mode = mode
                  existing.vehicle.route = route
                  existing.vehicle.shape = shape
                  existing.vehicle.status = status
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
                  if (!filters.isShowingDebugStats) return
                  bucketAt(performance.now()).streamBytes += chunk.byteLength
                  sessionBytes += chunk.byteLength
                })
              ),
              Stream.decodeText,
              Stream.splitLines,
              Stream.runForEach((line) =>
                Effect.try(() => {
                  if (line.length === 0) return
                  if (filters.isShowingDebugStats) bucketAt(performance.now()).streamMessages++
                  const message = JSON.parse(line) as LiveMessage
                  if ("vehicles" in message) {
                    learnVehicleInfos(message.vehicles)
                    return
                  }
                  if ("alerts" in message) {
                    listedAlerts = message.alerts
                    emitAlerts()
                    return
                  }
                  const panel = message.panel
                  if (panel.kind === "area") {
                    if (!filters.isShowingArea) return
                    latestAreaLines = panel.lines
                    emitAreaPanel(panel.lines)
                    return
                  }
                  if (panel.kind === "stop") {
                    if (filters.panel?.kind !== "stop" || filters.panel.key !== panel.key) return
                    latestStopPanel = { key: panel.key, value: panel.value }
                    if (panel.value !== null) {
                      rememberStopPosition(filters.panel.id, panel.value.name, panel.value.position)
                      updateSpecialStops()
                    }
                    emitStopPanel(panel.key, panel.value)
                    return
                  }
                  if (filters.panel === null || filters.panel.kind === "stop" || filters.panel.key !== panel.key) {
                    return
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
                })
              ),
              Effect.andThen(Effect.fail(new Error("webtransport live stream closed")))
            )

            const datagramLoop = Effect.tryPromise(async () => {
              const reader = (transport.datagrams.readable as ReadableStream<Uint8Array>).getReader()
              try {
                for (;;) {
                  const { done, value } = await reader.read()
                  if (done) throw new Error("webtransport datagrams closed")
                  if (value !== undefined) handleBinary(value)
                }
              } finally {
                reader.releaseLock()
              }
            })

            const overviewLoop = Effect.tryPromise(async () => {
              const reader = (transport.incomingUnidirectionalStreams as ReadableStream<ReadableStream<Uint8Array>>).getReader()
              try {
                for (;;) {
                  const { done, value: stream } = await reader.read()
                  if (done) throw new Error("webtransport overview streams closed")
                  if (stream === undefined) continue
                  const bytes = new Uint8Array(await new Response(stream).arrayBuffer())
                  const lineEnd = bytes.indexOf(10)
                  if (lineEnd < 0) throw new Error("malformed overview stream")
                  const message = JSON.parse(textDecoder.decode(bytes.subarray(0, lineEnd))) as VehicleInfoMessage
                  learnVehicleInfos(message.vehicles)
                  handleBinary(bytes.subarray(lineEnd + 1))
                }
              } finally {
                reader.releaseLock()
              }
            })

            yield* Effect.raceAll([liveUpdates, datagramLoop, overviewLoop])
          })
        ).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              failedAttempts++
              if (connectCount > 0 || failedAttempts >= 2) emitConnectionStatus("reconnecting")
            })
          ),
          Effect.retry(
            Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("15 seconds")]).pipe(Schedule.jittered)
          )
        )

        yield* connectOnce.pipe(Effect.forkScoped)
      }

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
      let hasActiveAnimation = false
      let allStopsMix = 0
      let faintStopsMix = 0
      let wasRenderingAllStops = false
      let shownLocation: { lon: number; lat: number; accuracy: number } | null = null
      let locationAddedAt = 0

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

        let bestVehicleId: string | undefined
        let bestVehicleDist = Infinity
        for (let i = drawnPillCount - 1; i >= 0; i--) {
          const tracked = drawnPills[i]!
          projectDelta(tracked.wx, tracked.wy, cam, tapPoint)
          const dx = Math.max(0, Math.abs(x - (tapPoint.x + tracked.offset[0])) - tracked.halfWidth)
          const dy = Math.max(0, Math.abs(y - (tapPoint.y + tracked.offset[1])) - tracked.halfHeight)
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

        if (bestVehicleId === undefined) {
          for (let i = drawnCircleCount - 1; i >= 0; i--) {
            const tracked = drawnCircles[i]!
            projectDelta(tracked.wx, tracked.wy, cam, tapPoint)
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
          map.easeTo({ center: [bestFaint[0], bestFaint[1]], zoom: FOCUS_ZOOM })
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
              pushRect(stopRectBatch, wx, wy, ox, oy, halfW, halfH, MULTI_HUB_CORNER_RADIUS, MULTI_HUB_BORDER_WIDTH, fr, fg, fb, 1, frameBorder[0] / 255, frameBorder[1] / 255, frameBorder[2] / 255, 1)
              if (multiModes.length === 2) {
                for (let i = 0; i < 2; i++) {
                  const pc = MODE_COLORS[multiModes[i]!] ?? OTHER_COLOR
                  pushRect(stopRectBatch, wx, wy, ox + (i === 0 ? -2.9 : 2.9), oy, 2.3, 5.2, 1.6, 0, pc[0] / 255, pc[1] / 255, pc[2] / 255, 1, 0, 0, 0, 0)
                }
              } else if (multiModes.length === 3) {
                for (let i = 0; i < 3; i++) {
                  const pc = MODE_COLORS[multiModes[i]!] ?? OTHER_COLOR
                  pushRect(stopRectBatch, wx, wy, ox + (i - 1) * 4.2, oy, 1.6, 5.2, 1.3, 0, pc[0] / 255, pc[1] / 255, pc[2] / 255, 1, 0, 0, 0, 0)
                }
              } else {
                const shown = Math.min(4, multiModes.length)
                for (let i = 0; i < shown; i++) {
                  const pc = MODE_COLORS[multiModes[i]!] ?? OTHER_COLOR
                  const col = i % 2
                  const row = Math.floor(i / 2)
                  pushRect(stopRectBatch, wx, wy, ox + (col === 0 ? -2.8 : 2.8), oy + (row === 0 ? -2.8 : 2.8), 2.2, 2.2, 1.2, 0, pc[0] / 255, pc[1] / 255, pc[2] / 255, 1, 0, 0, 0, 0)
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
            pushText(stopCodeBatch, wx, wy, ox, oy, glyph.halfW, glyph.halfH, glyph.u0, glyph.v0, glyph.u1, glyph.v1, textColor[0] / 255, textColor[1] / 255, textColor[2] / 255, 1)
          }
          if (!isHub && (isShowingStopCodes || isSelected) && stop.heading !== undefined) {
            const angle = (stop.heading - bearing) * DEG_TO_RAD
            const eastDir = Math.sin(angle)
            const northDir = Math.cos(angle)
            pillPointerAnchor(halfW, halfH, eastDir, northDir, -1.2, pointerAnchor)
            const arrowSize = tracked.label === "" ? 4.2 : 4.8
            pushArrow(stopArrowBatch, wx, wy, ox + pointerAnchor.x, oy + pointerAnchor.y, angle, arrowSize, br, bg, bb, 0.9)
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
              !hasActiveAnimation &&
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
          const isObservingDebug = isDebugObserving()
          const drawStartedAt = isObservingDebug ? performance.now() : 0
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
                if (!isReducedMotion) ping = { id: filters.focusId, startedAt: now + PING_DELAY_MS }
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
                    padding: { top: marginY, right: marginX, bottom: marginY, left: panelWidth + marginX },
                    maxZoom: Math.max(zoom, FOCUS_ZOOM),
                    duration: 500
                  }
                )
              } else {
                map.easeTo({
                  center,
                  zoom: Math.max(zoom, FOCUS_ZOOM),
                  padding: { top: 0, right: 0, bottom: padBottom, left: 0 }
                })
              }
            }
          }

          if (ping !== null && (ping.id !== filters.selectedId || now > ping.startedAt + PING_MS)) {
            ping = null
          }
          const isDark = isDarkScheme
          const selectionColors = isDark ? DARK_STOP_COLORS : LIGHT_STOP_COLORS

          updateCamera()
          renderer.resize(cam.width, cam.height, cam.dpr)
          const atlasGenStart = renderer.atlasGeneration
          const west = view.west
          const east = view.east
          const south = view.south
          const north = view.north
          const minLatMargin = MIN_OFFSCREEN_MARGIN_METERS / METERS_PER_DEGREE
          const midLatCos = Math.max(0.1, Math.cos(((south + north) * 0.5) * Math.PI / 180))
          const minLonMargin = minLatMargin / midLatCos
          const lonMargin = Math.max((east - west) * OFFSCREEN_MARGIN, minLonMargin)
          const latMargin = Math.max((north - south) * OFFSCREEN_MARGIN, minLatMargin)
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
          const morphStep = frameSeconds * 1000 / PILL_MORPH_MS
          const ringDecay = 1 - Math.exp(-frameSeconds / RING_FADE_SECONDS)
          const routeLine = filters.routeLine
          let hasActivePillMorph = false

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
            const isFilteredOut = !isModeShown(mode)
            const isFollowed = id === filters.selectedId || id === filters.focusId
            const isNearScreen =
              (report.lon >= minLon && report.lon <= maxLon && report.lat >= minLat && report.lat <= maxLat) ||
              (motion.lon >= minLon && motion.lon <= maxLon && motion.lat >= minLat && motion.lat <= maxLat)
            if (!isFollowed && ((isFilteredOut && tracked.shown === 0) || !isNearScreen)) {
              tracked.isAway = true
              continue
            }

            if (report.shape !== null && !shapes.has(report.shape) && (isFollowed || zoom >= SHAPE_MIN_ZOOM)) {
              shapes.set(report.shape, "loading")
              missingShapes.push({ key: report.shape, lon: report.lon, lat: report.lat, priority: isFollowed })
            }

            const wasAway = tracked.isAway
            const shape = shapeOf(report)
            const plan = planFor(report)
            const predictMs = Math.min(report.maxPredictMs, Math.max(0, now - tracked.clockOffset - report.time))
            step(motion, report, shape, plan, predictMs, frameSeconds, isResuming || wasAway)
            const ringTarget = plan.kind === "stopped" && plan.isAtStop ? 1 : 0
            tracked.ring = wasAway ? ringTarget : tracked.ring + (ringTarget - tracked.ring) * ringDecay
            tracked.isAway = false
            const isLeaving = isFilteredOut || now - tracked.seenAt > tracked.forgetAfterMs - FADE_MS
            tracked.shown = isLeaving ? Math.max(0, tracked.shown - fadeStep) : Math.min(1, tracked.shown + fadeStep)
            if (tracked.shown === 0) continue

            if (id === filters.selectedId) {
              selectedRoute = shape
              selectedColor = MODE_COLORS[mode] ?? OTHER_COLOR
            }

            const { lon, lat, heading } = motion
            const isOnLine = routeLine !== null && mode === routeLine.mode && route === routeLine.route
            const isPill = route !== "" && (isShowingLabels || isOnLine || id === filters.selectedId)
            const pillTarget = isPill ? 1 : 0
            if (tracked.pill < 0 || isReducedMotion || isResuming || wasAway) {
              tracked.pill = pillTarget
            } else if (tracked.pill !== pillTarget) {
              tracked.pill = pillTarget > tracked.pill
                ? Math.min(1, tracked.pill + morphStep)
                : Math.max(0, tracked.pill - morphStep)
              if (tracked.pill !== pillTarget) hasActivePillMorph = true
            }
            if (lon !== tracked.wxLon || lat !== tracked.wyLat) {
              tracked.wxLon = lon
              tracked.wyLat = lat
              tracked.wx = worldX(lon)
              tracked.wy = worldY(lat)
            }
            const wx = tracked.wx
            const wy = tracked.wy

            if (tracked.pill <= 0.001) {
              slideToZero(tracked, now, isResuming)
              const color = tracked.vehicle.status === "ended" ? ENDED_COLOR : MODE_COLORS[mode] ?? OTHER_COLOR
              const ringWidth = RING_WIDTH + (AT_STOP_RING_WIDTH - RING_WIDTH) * tracked.ring
              const isOffLine = routeLine !== null && !isOnLine
              const invShown = 1 - tracked.shown
              const opacity = (1 - invShown * invShown * invShown) * (isOffLine ? OFF_LINE_OPACITY : 1)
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
                const angle = (heading - bearing) * DEG_TO_RAD
                const eastDir = Math.sin(angle)
                const northDir = Math.cos(angle)
                const offset = r + CIRCLE_CHEVRON_GAP
                pushArrow(arrowBatch, wx, wy, ox + eastDir * offset, oy - northDir * offset, angle, CIRCLE_CHEVRON_SIZE * (r / MARKER_RADIUS), cr, cg, cb, opacity)
              }
              continue
            }

            if (lon < west || lon > east || lat < south || lat > north) continue
            projectDelta(wx, wy, cam, tracked)
            const p = tracked.pill
            const pillEase = p === 1 ? 1 : p * p * (3 - 2 * p)
            tracked.pillEase = pillEase
            if (route !== tracked.cachedRoute) {
              tracked.cachedRoute = route
              tracked.cachedPillHalfW = pillHalfWidth(route)
            }
            tracked.halfWidth = MARKER_RADIUS + (tracked.cachedPillHalfW - MARKER_RADIUS) * pillEase
            tracked.halfHeight = MARKER_RADIUS + (PILL_HALF_HEIGHT - MARKER_RADIUS) * pillEase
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
                [[minRouteLon, minRouteLat], [maxRouteLon, maxRouteLat]],
                {
                  padding: { top: 56, right: 48, bottom: isWide ? 56 : 40, left: isWide ? 404 : 48 },
                  maxZoom: FOCUS_ZOOM,
                  duration: 500
                }
              )
            }
          }
          if (selectedRoute !== drawnRoute || selectedColor !== routeColor) {
            const routeStartedAt = isObservingDebug ? performance.now() : 0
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
            if (isObservingDebug) frameRouteMs += performance.now() - routeStartedAt
          }

          const stopsStartedAt = isObservingDebug ? performance.now() : 0
          const isShowingAllStops = zoom >= STOP_MIN_ZOOM
          const isShowingStopCodes = zoom >= STOP_NAME_MIN_ZOOM
          const isShowingFaintStops = !isShowingAllStops && zoom >= FAINT_STOP_MIN_ZOOM
          const stopFadeStep = isReducedMotion || isResuming ? 1 : frameSeconds * 1000 / STOP_FADE_MS
          allStopsMix = isShowingAllStops
            ? Math.min(1, allStopsMix + stopFadeStep)
            : Math.max(0, allStopsMix - stopFadeStep)
          faintStopsMix = isShowingFaintStops
            ? Math.min(1, faintStopsMix + stopFadeStep)
            : Math.max(0, faintStopsMix - stopFadeStep)
          hasActiveAnimation = hasActivePillMorph ||
            (allStopsMix > 0 && allStopsMix < 1) ||
            (faintStopsMix > 0 && faintStopsMix < 1)
          const stopsOpacity = allStopsMix * allStopsMix * (3 - 2 * allStopsMix)
          const faintStopsOpacity = faintStopsMix * faintStopsMix * (3 - 2 * faintStopsMix)
          const isRenderingAllStops = isShowingAllStops || allStopsMix > 0
          const isRenderingStopCodes = isShowingStopCodes || allStopsMix > 0
          const isFadingOutAllStops = !isShowingAllStops && allStopsMix > 0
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
          } else if (faintStopsMix === 0 && dotTileRange.zoom !== -1) {
            dotTileRange.zoom = -1
            dotTileRange.keys = []
            resetRectBatch(faintBatch, cam.centerWx, cam.centerWy)
            faintBatch.version++
          }

          const selectedStopId = filters.selectedId === null || vehicles.has(filters.selectedId) ? "" : filters.selectedId
          const hasSpecialStops = specialStops.length > 0 || routeStopIds.length > 0 || passedStopIds.length > 0 || selectedStopId !== ""
          const isStopTilesChanged = isShowingAllStops && updateTileRange(stopTileRange, west, south, east, north, STOP_TILE_ZOOM, 0)
          const isPlacementsRebuilt = isStopTilesChanged ||
            isRenderingAllStops !== wasRenderingAllStops ||
            selectedStopId !== placedSelectedStopId ||
            (!isFadingOutAllStops && (
              stopsVersion !== placedStopsVersion ||
              ((isShowingAllStops || hasSpecialStops) && (zoom !== placedStopsZoom || bearing !== placedStopsBearing))
            ))
          wasRenderingAllStops = isRenderingAllStops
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
            if (isRenderingAllStops) {
              for (let t = 0; t < stopTileRange.keys.length; t++) {
                const entry = stopTileEntries.get(stopTileRange.keys[t]!)
                if (entry === undefined) continue
                for (let i = 0; i < entry.stops.length; i++) considerStop(entry.stops[i]!, zoom, isRenderingAllStops, isRenderingStopCodes)
                for (let i = 0; i < entry.hubs.length; i++) considerStop(entry.hubs[i]!, zoom, isRenderingAllStops, isRenderingStopCodes)
              }
            }
            for (let i = 0; i < specialStops.length; i++) considerStop(specialStops[i]!, zoom, isRenderingAllStops, isRenderingStopCodes)
            if (!isRenderingAllStops) {
              for (let i = 0; i < routeStopIds.length; i++) {
                const s = trackedStops.get(routeStopIds[i]!)
                if (s !== undefined) considerStop(s, zoom, isRenderingAllStops, isRenderingStopCodes)
              }
              for (let i = 0; i < passedStopIds.length; i++) {
                const s = trackedStops.get(passedStopIds[i]!)
                if (s !== undefined) considerStop(s, zoom, isRenderingAllStops, isRenderingStopCodes)
              }
              if (filters.selectedId !== null) {
                const h = hubStops.get(filters.selectedId)
                if (h !== undefined) {
                  considerStop(h, zoom, isRenderingAllStops, isRenderingStopCodes)
                } else {
                  const s = trackedStops.get(filters.selectedId)
                  if (s !== undefined) {
                    considerStop(s, zoom, isRenderingAllStops, isRenderingStopCodes)
                  } else if (filters.selectedId.startsWith("place:")) {
                    for (const member of trackedStops.values()) {
                      if (member.place === filters.selectedId) considerStop(member, zoom, isRenderingAllStops, isRenderingStopCodes)
                    }
                  }
                }
              }
            }
            stopBundles.group(zoom >= GROUP_MIN_ZOOM)
          }

          let hasActiveStopSlide = false
          if (!isFadingOutAllStops && (isPlacementsRebuilt || wasActiveStopSlide)) {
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
          const needsStopRebuild = (!isFadingOutAllStops && isStopBatchStale) ||
            isPlacementsRebuilt ||
            routeColor !== stopBatchRouteColor ||
            isDark !== stopBatchIsDark ||
            atlasGeneration !== stopBatchAtlasGeneration ||
            hasActiveStopSlide ||
            (!isFadingOutAllStops && wasActiveStopSlide)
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
            for (let i = 0; i < stopDots.count; i++) emitStop(stopDots.items[i]!, isDark, bearing, isRenderingStopCodes)
            const { grouped } = stopBundles
            for (let i = 0; i < grouped.count; i++) {
              const p = grouped.items[i]!
              emitStop(p, isDark, bearing, isRenderingStopCodes)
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

          if (isObservingDebug) frameStopsMs += performance.now() - stopsStartedAt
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
            const isOffLine = routeLine !== null && (tracked.vehicle.mode !== routeLine.mode || tracked.vehicle.route !== routeLine.route)
            const invShown = 1 - tracked.shown
            const opacity = (1 - invShown * invShown * invShown) * (isOffLine ? OFF_LINE_OPACITY : 1)
            const ringWidth = RING_WIDTH + (AT_STOP_RING_WIDTH - RING_WIDTH) * tracked.ring
            const ox = tracked.offset[0]
            const oy = tracked.offset[1]
            const cr = color[0] / 255
            const cg = color[1] / 255
            const cb = color[2] / 255

            const pillEase = tracked.pillEase
            const isOpaquePill = opacity >= 0.99 && tracked.pill >= 0.999
            const targetRectBatch = isOpaquePill ? pillRectBatch : fadingPillRectBatch
            const targetTextBatch = isOpaquePill ? pillTextBatch : fadingPillTextBatch
            pushRect(targetRectBatch, wx, wy, ox, oy, tracked.halfWidth, tracked.halfHeight, tracked.halfHeight, ringWidth, cr, cg, cb, opacity, 1, 1, 1, opacity)
            const textAlpha = pillEase === 1 ? opacity : Math.max(0, Math.min(1, (pillEase - 0.35) / 0.65)) * opacity
            if (textAlpha > 0.01) {
              const glyph = renderer.getLabel(tracked.vehicle.route, "pill")
              const textScale = pillEase === 1 ? 1 : 0.85 + 0.15 * pillEase
              pushText(targetTextBatch, wx, wy, ox, oy, glyph.halfW * textScale, glyph.halfH * textScale, glyph.u0, glyph.v0, glyph.u1, glyph.v1, 1, 1, 1, textAlpha)
            }
            drawnPills[drawnPillCount++] = tracked

            if (tracked.vehicle.id === filters.selectedId) {
              pushSelectionRing(selectedVehicleBatch, wx, wy, ox, oy, tracked.halfWidth, tracked.halfHeight, selectionColors, now)
            }

            if (heading !== null) {
              const angle = (heading - bearing) * DEG_TO_RAD
              const eastDir = Math.sin(angle)
              const northDir = Math.cos(angle)
              const chevronGap = CIRCLE_CHEVRON_GAP + (PILL_CHEVRON_GAP - CIRCLE_CHEVRON_GAP) * pillEase
              const chevronSize = CIRCLE_CHEVRON_SIZE + (PILL_CHEVRON_SIZE - CIRCLE_CHEVRON_SIZE) * pillEase
              pillPointerAnchor(tracked.halfWidth, tracked.halfHeight, eastDir, northDir, chevronGap, pointerAnchor)
              pushArrow(arrowBatch, wx, wy, ox + pointerAnchor.x, oy + pointerAnchor.y, angle, chevronSize, cr, cg, cb, opacity)
            }
          }

          if (needsStopRebuild) {
            const labelsStartedAt = isObservingDebug ? performance.now() : 0
            labelBoxes.clear()
            const nameStyle = isDark ? "stopNameDark" : "stopNameLight"
            const stopNameScale = STOP_NAME_MIN_SCALE +
              (1 - STOP_NAME_MIN_SCALE) * Math.min(1, Math.max(0, (zoom - STOP_NAME_MIN_ZOOM) / (STOP_NAME_FULL_ZOOM - STOP_NAME_MIN_ZOOM)))
            const stopNameSize = STOP_NAME_SIZE * stopNameScale
            let newStopLabels = 0
            let hasPendingStopLabels = false
            sortSlice(placeBoxes.items, 0, placeBoxes.count, byLabelPriority)
            for (let c = 0; c < placeBoxes.count; c++) {
              const box = placeBoxes.items[c]!
              const halfWidth = textWidth(box.name) * stopNameSize / PILL_FONT_SIZE / 2
              const midX = (box.left + box.right) / 2
              const labelLeft = midX - halfWidth
              const labelRight = midX + halfWidth
              const belowTop = box.bottom + STOP_NAME_GAP_PIXELS
              const aboveTop = box.top - STOP_NAME_GAP_PIXELS - stopNameSize
              const isBelowClear = !labelBoxes.overlaps(labelLeft, labelRight, belowTop, belowTop + stopNameSize)
              const isAboveClear = !labelBoxes.overlaps(labelLeft, labelRight, aboveTop, aboveTop + stopNameSize)
              let labelTop: number
              if (isBelowClear && !stopIconBoxes.overlaps(labelLeft, labelRight, belowTop, belowTop + stopNameSize)) {
                labelTop = belowTop
              } else if (isAboveClear && !stopIconBoxes.overlaps(labelLeft, labelRight, aboveTop, aboveTop + stopNameSize)) {
                labelTop = aboveTop
              } else if (isBelowClear) {
                labelTop = belowTop
              } else if (isAboveClear) {
                labelTop = aboveTop
              } else {
                continue
              }
              labelBoxes.add(labelLeft, labelRight, labelTop, labelTop + stopNameSize)
              if (!renderer.hasLabel(box.name, nameStyle)) {
                if (newStopLabels >= MAX_NEW_LABELS_PER_FRAME) {
                  hasPendingStopLabels = true
                  continue
                }
                newStopLabels++
              }
              const glyph = renderer.getLabel(box.name, nameStyle)
              const ox = midX - box.x
              const oy = labelTop + stopNameSize / 2 - box.y
              pushText(stopNameBatch, box.wx, box.wy, ox, oy, glyph.halfW * stopNameScale, glyph.halfH * stopNameScale, glyph.u0, glyph.v0, glyph.u1, glyph.v1, 1, 1, 1, 1)
              const hit = stopHits.reuse(newStopHit)
              hit.id = box.count > 1 ? box.place : box.stopId
              hit.isLabel = true
              hit.wx = box.wx
              hit.wy = box.wy
              hit.ox = ox
              hit.oy = oy
              hit.halfW = halfWidth
              hit.halfH = stopNameSize / 2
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
            if (isObservingDebug) frameStopsMs += performance.now() - labelsStartedAt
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
              pushRect(locationAccuracyBatch, locWx, locWy, 0, 0, accRadiusPx, accRadiusPx, accRadiusPx, 1, lr, lg, lb, (30 / 255) * accAlpha, lr, lg, lb, (90 / 255) * accAlpha)
            }
            const shadowR = LOCATION_SHADOW_RADIUS * locationScale
            pushRect(locationDotBatch, locWx, locWy, 0, 0, shadowR, shadowR, shadowR, -LOCATION_SHADOW_FEATHER * locationScale, 0, 0, 0, LOCATION_SHADOW_ALPHA * locationOpacity, 0, 0, 0, 0)
            const ringR = LOCATION_RADIUS * locationScale
            pushRect(locationDotBatch, locWx, locWy, 0, 0, ringR, ringR, ringR, 0, 1, 1, 1, locationOpacity, 0, 0, 0, 0)
            const pulseDepth = Math.exp(-((((now % LOCATION_PULSE_MS) - LOCATION_PULSE_MS / 2) / LOCATION_PULSE_WIDTH_MS) ** 2))
            const dotR = LOCATION_DOT_RADIUS * locationScale * (isReducedMotion ? 1 : 1 - LOCATION_PULSE * pulseDepth)
            pushRect(locationDotBatch, locWx, locWy, 0, 0, dotR, dotR, dotR, 0, lr, lg, lb, locationOpacity, 0, 0, 0, 0)
          }

          const atlasResetThisFrame = renderer.atlasGeneration !== atlasGenStart
          for (let i = 0; i < selectedStopMarks.count; i++) {
            const mark = selectedStopMarks.items[i]!
            pushSelectionRing(selectedStopBatch, mark.wx, mark.wy, mark.ox, mark.oy, mark.halfW, mark.halfH, selectionColors, now)
          }
          if (atlasResetThisFrame) isStopBatchStale = true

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
          const stopLayerOpacity = isRenderingAllStops ? stopsOpacity : 1
          renderer.drawRects(faintBatch, cam, FAINT_STOP_OPACITY * faintStopsOpacity)
          if (!atlasResetThisFrame) renderer.drawTexts(stopNameBatch, cam, stopLayerOpacity)
          if (stopArrowBatch.count > 0) renderer.drawArrows(stopArrowBatch, cam, false, stopLayerOpacity)
          renderer.drawRects(stopDotBatch, cam, isRenderingStopCodes ? stopsOpacity : 1)
          renderer.drawRects(stopRectBatch, cam, stopLayerOpacity)
          if (!atlasResetThisFrame) renderer.drawTexts(stopCodeBatch, cam, stopLayerOpacity)
          renderer.drawRects(locationAccuracyBatch, cam, 1)
          renderer.drawRects(selectedStopBatch, cam, 1)
          renderer.drawArrows(arrowBatch, cam, true)
          renderer.drawRects(circleBatch, cam, 1)
          renderer.drawRects(pillRectBatch, cam, 1, true)
          if (!atlasResetThisFrame) renderer.drawTexts(pillTextBatch, cam, 1, true)
          renderer.drawRects(fadingPillRectBatch, cam, 1, false)
          if (!atlasResetThisFrame) renderer.drawTexts(fadingPillTextBatch, cam, 1, false)
          renderer.drawRects(selectedVehicleBatch, cam, 1)
          renderer.drawRects(locationDotBatch, cam, 1)

          if (isObservingDebug) {
            const drawElapsed = performance.now() - drawStartedAt
            frameOursMs += drawElapsed
            const drawBucket = bucketAt(now)
            if (drawElapsed > drawBucket.maxDrawMs) drawBucket.maxDrawMs = drawElapsed
          }

          updateCamera()
          const shownPadBottom = view.padBottom
          if (Math.abs(shownPadBottom - padBottom) > 0.5 && !isGestureActive() && !map.isMoving()) {
            const padding = { top: 0, right: 0, bottom: padBottom, left: 0 }
            map.jumpTo({ center: map.unproject([mapWidth / 2, (mapHeight - padBottom) / 2]), padding })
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
          if (isDebugObserving()) {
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
            if (!hasGcProbe) {
              hasGcProbe = true
              gcProbe.register({}, 0)
            }
            frameLayoutMs = 0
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
