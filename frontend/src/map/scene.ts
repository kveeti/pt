import {
  type CameraView,
  createArrowBatch,
  createRectBatch,
  createTextBatch,
  type LabelStyle,
  type MapRenderer,
  projectDelta,
  pushArrow,
  pushRect,
  pushText,
  type RectBatch,
  resetArrowBatch,
  resetRectBatch,
  resetTextBatch,
  worldX,
  worldY
} from "../MapRenderer.ts"
import { type Shape, stepMotion } from "../motion.ts"
import type { DebugTracker } from "./debug.ts"
import {
  arrangeStopBundle,
  arrangeVehicleBundle,
  BoxGrid,
  Bundles,
  ScratchList,
  slideToZero,
  sortSlice
} from "./layout.ts"
import { METERS_PER_DEGREE } from "./protocol.ts"
import { type PendingShape, SHAPE_MIN_ZOOM, type ShapeStore } from "./shapes.ts"
import { FAINT_STOP_MIN_ZOOM, STOP_MIN_ZOOM, STOP_TILE_ZOOM, type StopStore, type TrackedStop } from "./stops.ts"
import {
  type Color,
  DARK_STOP_COLORS,
  DARK_STOP_MODE_COLORS,
  ENDED_COLOR,
  LIGHT_STOP_COLORS,
  LIGHT_STOP_MODE_COLORS,
  MODE_COLORS,
  OTHER_COLOR,
  type StopColors
} from "./style.ts"
import { emptyTileRange, updateTileRange } from "./tiles.ts"
import type { TrackedVehicle, VehicleStore } from "./vehicles.ts"

export const PILL_FONT_SIZE = 12
const PILL_FONT = "600 12px system-ui, sans-serif"
const PILL_PADDING_X = 7
const PILL_PADDING_Y = 5
export const PILL_HALF_HEIGHT = PILL_FONT_SIZE / 2 + PILL_PADDING_Y
export const STOP_NAME_MIN_ZOOM = 13.5
export const FOCUS_ZOOM = STOP_NAME_MIN_ZOOM + 0.7
const STOP_NAME_MIN_SCALE = 0.8
const STOP_NAME_FULL_ZOOM = STOP_NAME_MIN_ZOOM + 2
const LABEL_MIN_ZOOM = 13
const GROUP_MIN_ZOOM = 13
const HUB_MIN_ZOOM = 16
const MAX_NEW_LABELS_PER_FRAME = 16
const MAX_TEXT_WIDTHS = 1000
const MAX_FIRST_PLACE_BOXES = 1024
const MIN_OFFSCREEN_MARGIN_METERS = 400
const OFFSCREEN_MARGIN = 0.25
const FADE_MS = 400
const APPEAR_SCALE = 0.6
const PILL_MORPH_MS = 200
const SELECT_ANIM_MS = 200
const STOP_FADE_MS = 220
const RING_FADE_SECONDS = 0.3
const MARKER_RADIUS = 8
const RING_WIDTH = 1
const AT_STOP_RING_WIDTH = 3
const CIRCLE_CHEVRON_SIZE = 4.6
const CIRCLE_CHEVRON_GAP = 2.4
const PILL_CHEVRON_SIZE = 5.0
const PILL_CHEVRON_GAP = 2.8
const CHEVRON_HALF_WIDTH_RATIO = 0.82
const OFF_LINE_OPACITY = 0.3
const OFF_TRIP_STOP_OPACITY = 0.3
const STOP_RADIUS = 6.5
const PASSED_STOP_RADIUS = 5
const TERMINUS_STOP_RADIUS = 8.5
const TERMINUS_BORDER_WIDTH = 3.5
const TERMINUS_HALO_PIXELS = 1.5
const WHITE_COLOR: Color = [255, 255, 255]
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
const PLACE_LABEL_GAP_PIXELS = 16
const TAP_RADIUS_PIXELS = 12
const SELECTION_RING_GAP_PIXELS = 3
const SELECTION_RING_WIDTH = 3
const SELECTION_OUTLINE_PIXELS = 2
const SELECTION_CHEVRON_OFFSET = SELECTION_RING_GAP_PIXELS + SELECTION_RING_WIDTH + SELECTION_OUTLINE_PIXELS
const PING_MS = 1000
const PING_GROW_PIXELS = 52
const LOCATION_COLOR: Color = [10, 132, 255]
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
const EARTH_CIRCUMFERENCE_METERS = 40_075_016.686
const DEG_TO_RAD = Math.PI / 180
const STOP_LABEL_PRIORITY: Record<string, number> = { train: 5, metro: 4, tram: 3, ferry: 2, bus: 1 }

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

interface PlaceBox {
  stopId: string
  place: string
  name: string
  count: number
  priority: number
  isTrip: boolean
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

export interface ViewportBounds {
  readonly west: number
  readonly east: number
  readonly south: number
  readonly north: number
}

export interface PingEffect {
  readonly id: string
  readonly startedAt: number
}

export interface TargetLocation {
  readonly position: readonly [number, number]
  readonly accuracy: number
}

export interface RouteLineHighlight {
  readonly route: string
  readonly mode: string
}

export type MapHitResult =
  | { readonly _tag: "vehicle"; readonly id: string }
  | { readonly _tag: "stop"; readonly id: string }
  | { readonly _tag: "faint"; readonly lon: number; readonly lat: number }
  | null

const newStopHit = (): StopHit => ({ id: "", isLabel: false, wx: 0, wy: 0, ox: 0, oy: 0, halfW: 0, halfH: 0 })

const newPlaceBox = (): PlaceBox => ({
  stopId: "",
  place: "",
  name: "",
  count: 0,
  priority: 0,
  isTrip: false,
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

const capsuleRayExit = (
  straight: number,
  r: number,
  ox: number,
  oy: number,
  fx: number,
  fy: number
) => {
  let reach = 0
  const dxR = ox - straight
  const bR = dxR * fx + oy * fy
  const discR = r * r - (dxR * dxR + oy * oy - bR * bR)
  if (discR >= 0) reach = Math.max(reach, -bR + Math.sqrt(discR))
  if (straight > 0) {
    const dxL = ox + straight
    const bL = dxL * fx + oy * fy
    const discL = r * r - (dxL * dxL + oy * oy - bL * bL)
    if (discL >= 0) reach = Math.max(reach, -bL + Math.sqrt(discL))
    if (Math.abs(fy) > 1e-6) {
      const edgeY = fy > 0 ? r : -r
      const tFlat = (edgeY - oy) / fy
      if (Math.abs(ox + tFlat * fx) <= straight) reach = Math.max(reach, tFlat)
    }
  }
  return reach
}

export const pillPointerAnchor = (
  halfW: number,
  halfH: number,
  eastDir: number,
  northDir: number,
  gap: number,
  out: { x: number; y: number },
  baseHalfW = 0
) => {
  const r = Math.max(0, halfH + gap)
  const straight = Math.max(0, halfW - halfH)
  if (straight <= 0) {
    out.x = eastDir * r
    out.y = -northDir * r
    return
  }
  const fx = eastDir
  const fy = -northDir
  let reach = capsuleRayExit(straight, r, 0, 0, fx, fy)
  if (baseHalfW > 0) {
    const ux = northDir * baseHalfW
    const uy = eastDir * baseHalfW
    reach = Math.max(
      reach,
      capsuleRayExit(straight, r, ux, uy, fx, fy),
      capsuleRayExit(straight, r, -ux, -uy, fx, fy)
    )
  }
  out.x = fx * reach
  out.y = fy * reach
}

export class MapScene {
  drawnVehicleCount = 0
  hasActiveAnimation = false
  wasActiveStopSlide = false

  private readonly renderer: MapRenderer
  private readonly debug: DebugTracker
  private readonly measure: CanvasRenderingContext2D
  private readonly textWidths = new Map<string, number>()

  private readonly drawnPills: Array<TrackedVehicle> = []
  private drawnPillCount = 0
  private readonly drawnCircles: Array<TrackedVehicle> = []
  private drawnCircleCount = 0
  private readonly stopHits = new ScratchList<StopHit>()
  private readonly selectedStopMarks = new ScratchList<StopHit>()
  private readonly placeBoxes = new ScratchList<PlaceBox>()
  private readonly firstPlaceBoxes = new Map<string, PlaceBox>()
  private readonly tripPlaces = new Set<string>()
  private readonly stopIconBoxes = new BoxGrid()
  private readonly labelBoxes = new BoxGrid()
  private readonly vehicleBundles = new Bundles<TrackedVehicle>()
  private readonly stopBundles = new Bundles<TrackedStop>()
  private readonly stopDots = new ScratchList<TrackedStop>()
  private readonly missingShapes: Array<PendingShape> = []
  private readonly dotTileRange = emptyTileRange()
  private readonly stopTileRange = emptyTileRange()
  private readonly tapPoint = { x: 0, y: 0 }
  private readonly pointerAnchor = { x: 0, y: 0 }

  private readonly faintBatch = createRectBatch(256)
  private readonly stopArrowBatch = createArrowBatch(128)
  private readonly tripStopDotBatch = createRectBatch(64)
  private readonly stopDotBatch = createRectBatch(128)
  private readonly stopRectBatch = createRectBatch(256)
  private readonly stopCodeBatch = createTextBatch(256)
  private readonly stopNameBatch = createTextBatch(256)
  private readonly locationAccuracyBatch = createRectBatch(4)
  private readonly selectedStopBatch = createRectBatch(4)
  private readonly selectedVehicleBatch = createRectBatch(4)
  private readonly circleBatch = createRectBatch(256)
  private readonly arrowBatch = createArrowBatch(256)
  private readonly pillRectBatch = createRectBatch(128)
  private readonly pillTextBatch = createTextBatch(128)
  private readonly fadingPillRectBatch = createRectBatch(32)
  private readonly fadingPillTextBatch = createTextBatch(32)
  private readonly locationDotBatch = createRectBatch(8)

  private stopAnchorWx = 0
  private stopAnchorWy = 0
  private placementBuild = 0
  private batchBuild = 0
  private placedStopsZoom = NaN
  private placedStopsBearing = NaN
  private placedStopsVersion = -1
  private placedSelectedStopId = ""
  private isStopBatchStale = true
  private stopBatchRouteColor: Color = OTHER_COLOR
  private stopBatchIsDark = false
  private stopBatchHasTrip = false
  private stopBatchAtlasGeneration = -1
  private faintStopsVersion = -1
  private faintStopsIsDark = false
  private allStopsMix = 0
  private faintStopsMix = 0
  private tripStopsMix = 0
  private wasRenderingAllStops = false
  private wasRenderingTripStops = false
  private shownLocation: { lon: number; lat: number; accuracy: number } | null = null
  private locationAddedAt = 0
  private hasActivePillMorph = false
  private atlasGenStart = 0

  constructor(renderer: MapRenderer, debug: DebugTracker) {
    this.renderer = renderer
    this.debug = debug
    this.measure = document.createElement("canvas").getContext("2d")!
    this.measure.font = PILL_FONT
  }

  prepareVehicles(params: {
    readonly now: number
    readonly frameSeconds: number
    readonly isResuming: boolean
    readonly isReducedMotion: boolean
    readonly isDark: boolean
    readonly zoom: number
    readonly bearing: number
    readonly cam: CameraView
    readonly view: ViewportBounds
    readonly selectedId: string | null
    readonly focusId: string | null
    readonly routeLine: RouteLineHighlight | null
    readonly ping: PingEffect | null
    readonly isModeShown: (mode: string) => boolean
    readonly vehicles: VehicleStore
    readonly shapes: ShapeStore
    readonly onSelectedExpired: () => void
  }): { readonly selectedRoute: Shape | null; readonly selectedColor: Color; readonly missingShapes: ReadonlyArray<PendingShape> } {
    const {
      now,
      frameSeconds,
      isResuming,
      isReducedMotion,
      isDark,
      zoom,
      bearing,
      cam,
      view,
      selectedId,
      focusId,
      routeLine,
      ping,
      isModeShown,
      vehicles,
      shapes,
      onSelectedExpired
    } = params

    this.renderer.resize(cam.width, cam.height, cam.dpr)
    this.atlasGenStart = this.renderer.atlasGeneration
    shapes.beginFrame()

    const { west, east, south, north } = view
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
    const selectionColors = isDark ? DARK_STOP_COLORS : LIGHT_STOP_COLORS

    resetRectBatch(this.circleBatch, cam.centerWx, cam.centerWy)
    resetArrowBatch(this.arrowBatch, cam.centerWx, cam.centerWy)
    resetRectBatch(this.pillRectBatch, cam.centerWx, cam.centerWy)
    resetTextBatch(this.pillTextBatch, cam.centerWx, cam.centerWy)
    resetRectBatch(this.fadingPillRectBatch, cam.centerWx, cam.centerWy)
    resetTextBatch(this.fadingPillTextBatch, cam.centerWx, cam.centerWy)
    resetRectBatch(this.selectedStopBatch, cam.centerWx, cam.centerWy)
    resetRectBatch(this.selectedVehicleBatch, cam.centerWx, cam.centerWy)

    this.drawnCircleCount = 0
    this.drawnPillCount = 0
    this.vehicleBundles.placed.clear()
    this.missingShapes.length = 0
    this.hasActivePillMorph = false

    let selectedRoute: Shape | null = null
    let selectedColor: Color = OTHER_COLOR
    const fadeStep = frameSeconds * 1000 / FADE_MS
    const morphStep = frameSeconds * 1000 / PILL_MORPH_MS
    const selectStep = frameSeconds * 1000 / SELECT_ANIM_MS
    const ringDecay = 1 - Math.exp(-frameSeconds / RING_FADE_SECONDS)

    vehicles.expire(now, (expired) => {
      if (expired.vehicle.id === selectedId) onSelectedExpired()
    })

    for (let i = 0; i < vehicles.list.length; i++) {
      const tracked = vehicles.list[i]!
      const id = tracked.vehicle.id
      const { tracker, motion } = tracked
      const { mode, route } = tracked.vehicle
      const isFilteredOut = !isModeShown(mode)
      const isFollowed = id === selectedId || id === focusId
      const isNearScreen =
        (tracker.lon >= minLon && tracker.lon <= maxLon && tracker.lat >= minLat && tracker.lat <= maxLat) ||
        (motion.lon >= minLon && motion.lon <= maxLon && motion.lat >= minLat && motion.lat <= maxLat)
      if (!isFollowed && ((isFilteredOut && tracked.shown === 0) || !isNearScreen)) {
        tracked.isAway = true
        continue
      }

      if (tracker.shape !== null && !shapes.has(tracker.shape) && (isFollowed || zoom >= SHAPE_MIN_ZOOM)) {
        this.missingShapes.push({ key: tracker.shape, lon: tracker.lon, lat: tracker.lat, isPriority: isFollowed })
      }

      const wasAway = tracked.isAway
      const shape = tracker.shape === null ? null : shapes.get(tracker.shape)
      const isAtStop = stepMotion(motion, tracker, shape, now, tracked.clockOffset, frameSeconds, isResuming || wasAway)
      const ringTarget = isAtStop ? 1 : 0
      tracked.ring = wasAway ? ringTarget : tracked.ring + (ringTarget - tracked.ring) * ringDecay
      tracked.isAway = false
      const isLeaving = isFilteredOut || now - tracked.seenAt > tracked.forgetAfterMs - FADE_MS
      tracked.shown = isLeaving ? Math.max(0, tracked.shown - fadeStep) : Math.min(1, tracked.shown + fadeStep)
      if (tracked.shown === 0) continue

      if (id === selectedId) {
        selectedRoute = shape
        selectedColor = MODE_COLORS[mode] ?? OTHER_COLOR
      }

      const { lon, lat, heading } = motion
      const isOnLine = routeLine !== null && mode === routeLine.mode && route === routeLine.route
      const isPill = route !== "" && (isShowingLabels || isOnLine || id === selectedId)
      const pillTarget = isPill ? 1 : 0
      if (tracked.pill < 0 || isReducedMotion || isResuming || wasAway) {
        tracked.pill = pillTarget
      } else if (tracked.pill !== pillTarget) {
        tracked.pill = pillTarget > tracked.pill
          ? Math.min(1, tracked.pill + morphStep)
          : Math.max(0, tracked.pill - morphStep)
        if (tracked.pill !== pillTarget) this.hasActivePillMorph = true
      }
      const selectTarget = id === selectedId ? 1 : 0
      if (isReducedMotion || isResuming || wasAway) {
        tracked.select = selectTarget
      } else if (tracked.select !== selectTarget) {
        tracked.select = selectTarget > tracked.select
          ? Math.min(1, tracked.select + selectStep)
          : Math.max(0, tracked.select - selectStep)
        if (tracked.select !== selectTarget) this.hasActivePillMorph = true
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

        pushRect(this.circleBatch, wx, wy, ox, oy, r, r, r, ringWidth, cr, cg, cb, opacity, 1, 1, 1, opacity)
        this.drawnCircles[this.drawnCircleCount++] = tracked

        const s = tracked.select
        const selectEase = s === 0 || s === 1 ? s : s * s * (3 - 2 * s)
        if (selectEase > 0.001) {
          this.pushSelectionRing(this.selectedVehicleBatch, wx, wy, ox, oy, MARKER_RADIUS, MARKER_RADIUS, selectionColors, ping, now, selectEase, id === selectedId)
        }

        if (heading !== null) {
          const angle = (heading - bearing) * DEG_TO_RAD
          const eastDir = Math.sin(angle)
          const northDir = Math.cos(angle)
          const offset = r + CIRCLE_CHEVRON_GAP + SELECTION_CHEVRON_OFFSET * selectEase
          pushArrow(this.arrowBatch, wx, wy, ox + eastDir * offset, oy - northDir * offset, angle, CIRCLE_CHEVRON_SIZE * (r / MARKER_RADIUS), cr, cg, cb, opacity)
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
        tracked.cachedPillHalfW = this.pillHalfWidth(route)
      }
      tracked.halfWidth = MARKER_RADIUS + (tracked.cachedPillHalfW - MARKER_RADIUS) * pillEase
      tracked.halfHeight = MARKER_RADIUS + (PILL_HALF_HEIGHT - MARKER_RADIUS) * pillEase
      this.vehicleBundles.placed.add(tracked)
    }

    return { selectedRoute, selectedColor, missingShapes: this.missingShapes }
  }

  renderScene(params: {
    readonly now: number
    readonly frameSeconds: number
    readonly isResuming: boolean
    readonly isReducedMotion: boolean
    readonly isDark: boolean
    readonly zoom: number
    readonly bearing: number
    readonly cam: CameraView
    readonly view: ViewportBounds
    readonly selectedId: string | null
    readonly routeColor: Color
    readonly routeLine: RouteLineHighlight | null
    readonly routeStops: ReadonlySet<string>
    readonly passedStops: ReadonlySet<string>
    readonly routeStopIds: ReadonlyArray<string>
    readonly passedStopIds: ReadonlyArray<string>
    readonly ping: PingEffect | null
    readonly targetLocation: TargetLocation | undefined
    readonly vehicles: VehicleStore
    readonly stops: StopStore
  }) {
    const {
      now,
      frameSeconds,
      isResuming,
      isReducedMotion,
      isDark,
      zoom,
      bearing,
      cam,
      view,
      selectedId,
      routeColor,
      routeLine,
      routeStops,
      passedStops,
      routeStopIds,
      passedStopIds,
      ping,
      targetLocation,
      vehicles,
      stops
    } = params

    const isObservingDebug = this.debug.isObserving
    const stopsStartedAt = isObservingDebug ? performance.now() : 0
    const isShowingAllStops = zoom >= STOP_MIN_ZOOM
    const isShowingStopCodes = zoom >= STOP_NAME_MIN_ZOOM
    const isShowingFaintStops = !isShowingAllStops && zoom >= FAINT_STOP_MIN_ZOOM
    const stopFadeStep = isReducedMotion || isResuming ? 1 : frameSeconds * 1000 / STOP_FADE_MS
    this.allStopsMix = isShowingAllStops
      ? Math.min(1, this.allStopsMix + stopFadeStep)
      : Math.max(0, this.allStopsMix - stopFadeStep)
    this.faintStopsMix = isShowingFaintStops
      ? Math.min(1, this.faintStopsMix + stopFadeStep)
      : Math.max(0, this.faintStopsMix - stopFadeStep)
    const stopsOpacity = this.allStopsMix * this.allStopsMix * (3 - 2 * this.allStopsMix)
    const faintStopsOpacity = this.faintStopsMix * this.faintStopsMix * (3 - 2 * this.faintStopsMix)
    const isRenderingAllStops = isShowingAllStops || this.allStopsMix > 0
    const isRenderingStopCodes = isShowingStopCodes || this.allStopsMix > 0
    const isFadingOutAllStops = !isShowingAllStops && this.allStopsMix > 0
    const stopColors = isDark ? DARK_STOP_COLORS : LIGHT_STOP_COLORS

    if (isShowingFaintStops) {
      const isFaintTilesChanged = updateTileRange(this.dotTileRange, view.west, view.south, view.east, view.north, Math.floor(zoom), 0)
      if (isFaintTilesChanged || stops.version !== this.faintStopsVersion || isDark !== this.faintStopsIsDark) {
        this.faintStopsVersion = stops.version
        this.faintStopsIsDark = isDark
        resetRectBatch(this.faintBatch, cam.centerWx, cam.centerWy)
        const br = stopColors.border[0] / 255
        const bg = stopColors.border[1] / 255
        const bb = stopColors.border[2] / 255
        for (let t = 0; t < this.dotTileRange.keys.length; t++) {
          const dots = stops.dotTiles.get(this.dotTileRange.keys[t]!)
          if (dots === undefined) continue
          for (let i = 0; i < dots.length; i += 4) {
            pushRect(this.faintBatch, dots[i + 2]!, dots[i + 3]!, 0, 0, FAINT_STOP_RADIUS, FAINT_STOP_RADIUS, FAINT_STOP_RADIUS, 0, br, bg, bb, 1, 0, 0, 0, 0)
          }
        }
        this.faintBatch.version++
      }
    } else if (this.faintStopsMix === 0 && this.dotTileRange.zoom !== -1) {
      this.dotTileRange.zoom = -1
      this.dotTileRange.keys = []
      resetRectBatch(this.faintBatch, cam.centerWx, cam.centerWy)
      this.faintBatch.version++
    }

    const selectedStopId = selectedId === null || vehicles.has(selectedId) ? "" : selectedId
    const hasTripRouteStops = routeStopIds.length > 0 || passedStopIds.length > 0
    const hasTripStops = !isRenderingAllStops && selectedStopId === "" && hasTripRouteStops
    if (isRenderingAllStops) {
      this.tripStopsMix = hasTripRouteStops ? 1 : 0
    } else if (selectedStopId !== "") {
      this.tripStopsMix = 0
    } else if (!hasTripStops && this.tripStopsMix > 0) {
      this.tripStopsMix = Math.max(0, this.tripStopsMix - stopFadeStep)
    }
    const isFadingOutTripStops = !isRenderingAllStops && !hasTripStops && selectedStopId === "" && this.tripStopsMix > 0
    const isRenderingTripStops = hasTripStops || isFadingOutTripStops
    const isFadingOutStops = isFadingOutAllStops || isFadingOutTripStops
    const hasSpecialStops = stops.specialStops.length > 0 || hasTripRouteStops || selectedStopId !== ""
    const isStopTilesChanged = isShowingAllStops && updateTileRange(this.stopTileRange, view.west, view.south, view.east, view.north, STOP_TILE_ZOOM, 0)
    const isPlacementsRebuilt = isStopTilesChanged ||
      isRenderingAllStops !== this.wasRenderingAllStops ||
      isRenderingTripStops !== this.wasRenderingTripStops ||
      selectedStopId !== this.placedSelectedStopId ||
      (!isFadingOutStops && (
        stops.version !== this.placedStopsVersion ||
        ((isShowingAllStops || hasSpecialStops) && (zoom !== this.placedStopsZoom || bearing !== this.placedStopsBearing))
      ))
    this.wasRenderingAllStops = isRenderingAllStops
    this.wasRenderingTripStops = isRenderingTripStops

    if (isPlacementsRebuilt) {
      this.placedStopsZoom = zoom
      this.placedStopsBearing = bearing
      this.placedStopsVersion = stops.version
      this.placedSelectedStopId = selectedStopId
      this.placementBuild++
      this.stopAnchorWx = cam.centerWx
      this.stopAnchorWy = cam.centerWy
      this.stopBundles.placed.clear()
      this.stopDots.clear()
      this.tripPlaces.clear()
      if (hasTripRouteStops) {
        for (let i = 0; i < routeStopIds.length; i++) {
          const tracked = stops.trackedStops.get(routeStopIds[i]!)
          if (tracked !== undefined) this.tripPlaces.add(tracked.place)
        }
        for (let i = 0; i < passedStopIds.length; i++) {
          const tracked = stops.trackedStops.get(passedStopIds[i]!)
          if (tracked !== undefined) this.tripPlaces.add(tracked.place)
        }
      }
      const consider = (tracked: TrackedStop) =>
        this.considerStop(tracked, stops, cam, zoom, isRenderingAllStops, isRenderingStopCodes, selectedId, routeStops, passedStops)
      if (isRenderingAllStops) {
        for (let t = 0; t < this.stopTileRange.keys.length; t++) {
          const entry = stops.stopTileEntries.get(this.stopTileRange.keys[t]!)
          if (entry === undefined) continue
          for (let i = 0; i < entry.stops.length; i++) consider(entry.stops[i]!)
          for (let i = 0; i < entry.hubs.length; i++) consider(entry.hubs[i]!)
        }
      }
      for (let i = 0; i < stops.specialStops.length; i++) consider(stops.specialStops[i]!)
      for (let i = 0; i < routeStopIds.length; i++) {
        const tracked = stops.trackedStops.get(routeStopIds[i]!)
        if (tracked !== undefined) consider(tracked)
      }
      for (let i = 0; i < passedStopIds.length; i++) {
        const tracked = stops.trackedStops.get(passedStopIds[i]!)
        if (tracked !== undefined) consider(tracked)
      }
      if (!isRenderingAllStops && selectedId !== null) {
        const hub = stops.hubStops.get(selectedId)
        if (hub !== undefined) {
          consider(hub)
        } else {
          const tracked = stops.trackedStops.get(selectedId)
          if (tracked !== undefined) {
            consider(tracked)
          } else if (selectedId.startsWith("place:")) {
            for (const member of stops.trackedStops.values()) {
              if (member.place === selectedId) consider(member)
            }
          }
        }
      }
      this.stopBundles.group(zoom >= GROUP_MIN_ZOOM)
    }

    if (hasTripStops && this.stopDots.count > 0) {
      this.tripStopsMix = Math.min(1, this.tripStopsMix + stopFadeStep)
    }
    if (isFadingOutTripStops) this.stopHits.clear()
    this.hasActiveAnimation = this.hasActivePillMorph ||
      (this.allStopsMix > 0 && this.allStopsMix < 1) ||
      (this.faintStopsMix > 0 && this.faintStopsMix < 1) ||
      (this.tripStopsMix > 0 && this.tripStopsMix < 1)

    let hasActiveStopSlide = false
    if (!isFadingOutStops && (isPlacementsRebuilt || this.wasActiveStopSlide)) {
      for (let i = 0; i < this.stopDots.count; i++) {
        slideToZero(this.stopDots.items[i]!, now, true)
      }
      const { grouped, roots } = this.stopBundles
      for (let r = 0; r < roots.count; r++) {
        const root = roots.items[r]!
        if (arrangeStopBundle(grouped.items, root.groupStart, root.groupEnd, now, isResuming)) hasActiveStopSlide = true
      }
    }

    const atlasGeneration = this.renderer.atlasGeneration
    const isStopRebuildNeeded = (!isFadingOutStops && this.isStopBatchStale) ||
      isPlacementsRebuilt ||
      (!isFadingOutStops && (
        hasTripRouteStops !== this.stopBatchHasTrip ||
        routeColor !== this.stopBatchRouteColor ||
        isDark !== this.stopBatchIsDark ||
        atlasGeneration !== this.stopBatchAtlasGeneration ||
        hasActiveStopSlide ||
        this.wasActiveStopSlide
      ))
    this.wasActiveStopSlide = hasActiveStopSlide

    const startStopId = passedStopIds[0] ?? routeStopIds[0] ?? ""
    const endStopId = routeStopIds[routeStopIds.length - 1] ?? passedStopIds[passedStopIds.length - 1] ?? ""

    if (isStopRebuildNeeded) {
      this.batchBuild++
      if (this.firstPlaceBoxes.size > MAX_FIRST_PLACE_BOXES) this.firstPlaceBoxes.clear()
      this.stopHits.clear()
      this.selectedStopMarks.clear()
      this.placeBoxes.clear()
      this.stopIconBoxes.clear()
      resetArrowBatch(this.stopArrowBatch, this.stopAnchorWx, this.stopAnchorWy)
      resetRectBatch(this.tripStopDotBatch, this.stopAnchorWx, this.stopAnchorWy)
      resetRectBatch(this.stopDotBatch, this.stopAnchorWx, this.stopAnchorWy)
      resetRectBatch(this.stopRectBatch, this.stopAnchorWx, this.stopAnchorWy)
      resetTextBatch(this.stopCodeBatch, this.stopAnchorWx, this.stopAnchorWy)
      resetTextBatch(this.stopNameBatch, this.stopAnchorWx, this.stopAnchorWy)
      for (let i = 0; i < this.stopDots.count; i++) {
        this.emitStop(this.stopDots.items[i]!, stops, isDark, bearing, isRenderingAllStops, isRenderingStopCodes, hasTripRouteStops, selectedId, routeStops, passedStops, startStopId, endStopId, routeColor)
      }
      const { grouped } = this.stopBundles
      for (let i = 0; i < grouped.count; i++) {
        const placed = grouped.items[i]!
        this.emitStop(placed, stops, isDark, bearing, isRenderingAllStops, isRenderingStopCodes, hasTripRouteStops, selectedId, routeStops, passedStops, startStopId, endStopId, routeColor)
        this.accumulatePlaceBox(placed, stops, selectedId, routeStops, passedStops)
      }
    }

    if (isObservingDebug) this.debug.recordStops(performance.now() - stopsStartedAt)

    this.vehicleBundles.group(zoom >= GROUP_MIN_ZOOM)
    const vehicleGroups = this.vehicleBundles.grouped
    const vehicleRoots = this.vehicleBundles.roots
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
      const targetRectBatch = isOpaquePill ? this.pillRectBatch : this.fadingPillRectBatch
      const targetTextBatch = isOpaquePill ? this.pillTextBatch : this.fadingPillTextBatch
      pushRect(targetRectBatch, wx, wy, ox, oy, tracked.halfWidth, tracked.halfHeight, tracked.halfHeight, ringWidth, cr, cg, cb, opacity, 1, 1, 1, opacity)
      const textAlpha = pillEase === 1 ? opacity : Math.max(0, Math.min(1, (pillEase - 0.35) / 0.65)) * opacity
      if (textAlpha > 0.01) {
        const glyph = this.getLabel(tracked.vehicle.route, "pill")
        const textScale = pillEase === 1 ? 1 : 0.85 + 0.15 * pillEase
        pushText(targetTextBatch, wx, wy, ox, oy, glyph.halfW * textScale, glyph.halfH * textScale, glyph.u0, glyph.v0, glyph.u1, glyph.v1, 1, 1, 1, textAlpha)
      }
      this.drawnPills[this.drawnPillCount++] = tracked

      const s = tracked.select
      const selectEase = s === 0 || s === 1 ? s : s * s * (3 - 2 * s)
      if (selectEase > 0.001) {
        this.pushSelectionRing(this.selectedVehicleBatch, wx, wy, ox, oy, tracked.halfWidth, tracked.halfHeight, stopColors, ping, now, selectEase, tracked.vehicle.id === selectedId)
      }

      if (heading !== null) {
        const angle = (heading - bearing) * DEG_TO_RAD
        const eastDir = Math.sin(angle)
        const northDir = Math.cos(angle)
        const chevronGap = CIRCLE_CHEVRON_GAP + (PILL_CHEVRON_GAP - CIRCLE_CHEVRON_GAP) * pillEase +
          SELECTION_CHEVRON_OFFSET * selectEase
        const chevronSize = CIRCLE_CHEVRON_SIZE + (PILL_CHEVRON_SIZE - CIRCLE_CHEVRON_SIZE) * pillEase
        pillPointerAnchor(tracked.halfWidth, tracked.halfHeight, eastDir, northDir, chevronGap, this.pointerAnchor, chevronSize * CHEVRON_HALF_WIDTH_RATIO)
        pushArrow(this.arrowBatch, wx, wy, ox + this.pointerAnchor.x, oy + this.pointerAnchor.y, angle, chevronSize, cr, cg, cb, opacity)
      }
    }

    if (isStopRebuildNeeded) {
      const labelsStartedAt = isObservingDebug ? performance.now() : 0
      this.emitStopLabels(zoom, isDark, hasTripRouteStops, routeColor, atlasGeneration)
      if (isObservingDebug) this.debug.recordStops(performance.now() - labelsStartedAt)
    }

    this.drawnVehicleCount = this.drawnPillCount + this.drawnCircleCount
    this.updateLocationBatches(targetLocation, cam, now, frameSeconds, isReducedMotion)

    const isAtlasResetThisFrame = this.renderer.atlasGeneration !== this.atlasGenStart
    for (let i = 0; i < this.selectedStopMarks.count; i++) {
      const mark = this.selectedStopMarks.items[i]!
      this.pushSelectionRing(this.selectedStopBatch, mark.wx, mark.wy, mark.ox, mark.oy, mark.halfW, mark.halfH, stopColors, ping, now)
    }
    if (isAtlasResetThisFrame) this.isStopBatchStale = true

    this.circleBatch.version++
    this.arrowBatch.version++
    this.pillRectBatch.version++
    this.pillTextBatch.version++
    this.fadingPillRectBatch.version++
    this.fadingPillTextBatch.version++
    this.selectedStopBatch.version++
    this.selectedVehicleBatch.version++
    this.locationAccuracyBatch.version++
    this.locationDotBatch.version++

    this.renderer.beginFrame(cam)
    const stopLayerOpacity = isRenderingAllStops ? stopsOpacity : 1
    const tripStopsOpacity = this.tripStopsMix * this.tripStopsMix * (3 - 2 * this.tripStopsMix)
    const tripDotOpacity = isRenderingAllStops
      ? (1 - stopsOpacity * stopsOpacity * stopsOpacity) * tripStopsOpacity
      : isRenderingTripStops
      ? tripStopsOpacity
      : 0
    this.renderer.drawRects(this.faintBatch, cam, FAINT_STOP_OPACITY * faintStopsOpacity)
    if (tripDotOpacity > 0.001) this.renderer.drawRects(this.tripStopDotBatch, cam, tripDotOpacity)
    if (!isAtlasResetThisFrame) this.renderer.drawTexts(this.stopNameBatch, cam, stopLayerOpacity)
    if (this.stopArrowBatch.count > 0) this.renderer.drawArrows(this.stopArrowBatch, cam, false, stopLayerOpacity)
    this.renderer.drawRects(this.stopDotBatch, cam, isRenderingStopCodes ? stopsOpacity : 1)
    this.renderer.drawRects(this.stopRectBatch, cam, stopLayerOpacity)
    if (!isAtlasResetThisFrame) this.renderer.drawTexts(this.stopCodeBatch, cam, stopLayerOpacity)
    this.renderer.drawRects(this.locationAccuracyBatch, cam, 1)
    this.renderer.drawRects(this.selectedStopBatch, cam, 1)
    this.renderer.drawArrows(this.arrowBatch, cam, true)
    this.renderer.drawRects(this.circleBatch, cam, 1)
    this.renderer.drawRects(this.pillRectBatch, cam, 1, true)
    if (!isAtlasResetThisFrame) this.renderer.drawTexts(this.pillTextBatch, cam, 1, true)
    this.renderer.drawRects(this.fadingPillRectBatch, cam, 1, false)
    if (!isAtlasResetThisFrame) this.renderer.drawTexts(this.fadingPillTextBatch, cam, 1, false)
    this.renderer.drawRects(this.selectedVehicleBatch, cam, 1)
    this.renderer.drawRects(this.locationDotBatch, cam, 1)
  }

  hitTest(x: number, y: number, cam: CameraView, stops: StopStore): MapHitResult {
    let bestVehicleId: string | undefined
    let bestVehicleDist = Infinity
    for (let i = this.drawnPillCount - 1; i >= 0; i--) {
      const tracked = this.drawnPills[i]!
      projectDelta(tracked.wx, tracked.wy, cam, this.tapPoint)
      const dx = Math.max(0, Math.abs(x - (this.tapPoint.x + tracked.offset[0])) - tracked.halfWidth)
      const dy = Math.max(0, Math.abs(y - (this.tapPoint.y + tracked.offset[1])) - tracked.halfHeight)
      if (dx === 0 && dy === 0) return { _tag: "vehicle", id: tracked.vehicle.id }
      const dist = Math.hypot(dx, dy)
      if (dist <= TAP_RADIUS_PIXELS && dist < bestVehicleDist) {
        bestVehicleDist = dist
        bestVehicleId = tracked.vehicle.id
      }
    }

    let exactLabelId: string | undefined
    let bestStopId: string | undefined
    let bestStopDist = Infinity
    let bestLabelId: string | undefined
    let bestLabelDist = Infinity
    for (let i = this.stopHits.count - 1; i >= 0; i--) {
      const hit = this.stopHits.items[i]!
      projectDelta(hit.wx, hit.wy, cam, this.tapPoint)
      const dx = Math.max(0, Math.abs(x - (this.tapPoint.x + hit.ox)) - hit.halfW)
      const dy = Math.max(0, Math.abs(y - (this.tapPoint.y + hit.oy)) - hit.halfH)
      if (dx === 0 && dy === 0) {
        if (!hit.isLabel) return { _tag: "stop", id: hit.id }
        if (exactLabelId === undefined) exactLabelId = hit.id
        continue
      }
      const dist = Math.hypot(dx, dy)
      if (dist <= TAP_RADIUS_PIXELS) {
        if (!hit.isLabel && dist < bestStopDist) {
          bestStopDist = dist
          bestStopId = hit.id
        } else if (hit.isLabel && dist < bestLabelDist) {
          bestLabelDist = dist
          bestLabelId = hit.id
        }
      }
    }
    if (exactLabelId !== undefined) return { _tag: "stop", id: exactLabelId }

    if (bestVehicleId === undefined) {
      for (let i = this.drawnCircleCount - 1; i >= 0; i--) {
        const tracked = this.drawnCircles[i]!
        projectDelta(tracked.wx, tracked.wy, cam, this.tapPoint)
        const dist = Math.hypot(x - (this.tapPoint.x + tracked.offset[0]), y - (this.tapPoint.y + tracked.offset[1])) - MARKER_RADIUS
        if (dist <= TAP_RADIUS_PIXELS && dist < bestVehicleDist) {
          bestVehicleDist = dist
          bestVehicleId = tracked.vehicle.id
        }
      }
    }
    if (bestVehicleId !== undefined) return { _tag: "vehicle", id: bestVehicleId }
    const nearStopId = bestStopId ?? bestLabelId
    if (nearStopId !== undefined) return { _tag: "stop", id: nearStopId }

    let bestFaintLon = 0
    let bestFaintLat = 0
    let hasFaint = false
    let bestDist = Infinity
    for (let t = 0; t < this.dotTileRange.keys.length; t++) {
      const dots = stops.dotTiles.get(this.dotTileRange.keys[t]!)
      if (dots === undefined) continue
      for (let i = 0; i < dots.length; i += 4) {
        projectDelta(dots[i + 2]!, dots[i + 3]!, cam, this.tapPoint)
        const dist = Math.hypot(x - this.tapPoint.x, y - this.tapPoint.y) - FAINT_STOP_RADIUS
        if (dist <= TAP_RADIUS_PIXELS && dist < bestDist) {
          bestDist = dist
          bestFaintLon = dots[i]!
          bestFaintLat = dots[i + 1]!
          hasFaint = true
        }
      }
    }
    if (hasFaint) return { _tag: "faint", lon: bestFaintLon, lat: bestFaintLat }
    return null
  }

  private getLabel(text: string, style: LabelStyle) {
    if (!this.debug.isObserving || this.renderer.hasLabel(text, style)) {
      return this.renderer.getLabel(text, style)
    }
    const startedAt = performance.now()
    const label = this.renderer.getLabel(text, style)
    this.debug.recordText(performance.now() - startedAt)
    return label
  }

  private textWidth(text: string): number {
    const cached = this.textWidths.get(text)
    if (cached !== undefined) return cached
    const width = this.measure.measureText(text).width
    if (this.textWidths.size >= MAX_TEXT_WIDTHS) this.textWidths.clear()
    this.textWidths.set(text, width)
    return width
  }

  private pillHalfWidth(route: string): number {
    return route.length <= 1 ? PILL_HALF_HEIGHT : Math.max(PILL_HALF_HEIGHT, this.textWidth(route) / 2 + PILL_PADDING_X)
  }

  private pushRing(
    batch: RectBatch,
    wx: number,
    wy: number,
    ox: number,
    oy: number,
    halfW: number,
    halfH: number,
    gap: number,
    alpha: number,
    colors: StopColors,
    scale = 1
  ) {
    const ringWidth = SELECTION_RING_WIDTH * scale
    const outer = SELECTION_OUTLINE_PIXELS * scale
    const ringW = halfW + gap + ringWidth
    const ringH = halfH + gap + ringWidth
    const outline = colors.outline
    const fill = colors.selectedFill
    pushRect(batch, wx, wy, ox, oy, ringW + outer, ringH + outer, ringH + outer, ringWidth + 2 * outer, 0, 0, 0, 0, outline[0] / 255, outline[1] / 255, outline[2] / 255, alpha)
    pushRect(batch, wx, wy, ox, oy, ringW, ringH, ringH, ringWidth, 0, 0, 0, 0, fill[0] / 255, fill[1] / 255, fill[2] / 255, alpha)
  }

  private pushSelectionRing(
    batch: RectBatch,
    wx: number,
    wy: number,
    ox: number,
    oy: number,
    halfW: number,
    halfH: number,
    colors: StopColors,
    ping: PingEffect | null,
    now: number,
    selectEase = 1,
    isSelected = true
  ) {
    this.pushRing(batch, wx, wy, ox, oy, halfW, halfH, SELECTION_RING_GAP_PIXELS * selectEase, selectEase, colors, selectEase)
    if (!isSelected || ping === null) return
    const t = (now - ping.startedAt) / PING_MS
    if (t < 0 || t > 1) return
    const grow = PING_GROW_PIXELS * (1 - (1 - t) ** 3)
    this.pushRing(batch, wx, wy, ox, oy, halfW, halfH, SELECTION_RING_GAP_PIXELS + grow, 1 - t, colors)
  }

  private isHubCollapsed(stops: StopStore, placeId: string, zoom: number, isShowingAllStops: boolean, selectedId: string | null) {
    return stops.hubStops.has(placeId) &&
      (isShowingAllStops || placeId === selectedId) &&
      zoom < (stops.hubExpandZoom.get(placeId) ?? HUB_MIN_ZOOM)
  }

  private considerStop(
    tracked: TrackedStop,
    stops: StopStore,
    cam: CameraView,
    zoom: number,
    isShowingAllStops: boolean,
    isShowingStopCodes: boolean,
    selectedId: string | null,
    routeStops: ReadonlySet<string>,
    passedStops: ReadonlySet<string>
  ) {
    if (tracked.consideredAt === this.placementBuild) return
    tracked.consideredAt = this.placementBuild
    const { id } = tracked.stop
    const isHub = stops.hubStops.has(id)
    const isSelectedStop = id === selectedId || tracked.place === selectedId
    const isSpecial = routeStops.has(id) || passedStops.has(id) || isSelectedStop
    const isTrain = tracked.stop.mode === "train"
    const isTrainTrack = isTrain && !isHub && stops.hubStops.has(tracked.place)
    const isHubWanted = isShowingAllStops || id === selectedId
    const isShown = isHub
      ? isHubWanted && (isTrain || this.isHubCollapsed(stops, id, zoom, isShowingAllStops, selectedId))
      : isSpecial || (isShowingAllStops && !isTrainTrack && (tracked.stop.isDetached === true || !this.isHubCollapsed(stops, tracked.place, zoom, isShowingAllStops, selectedId)))
    if (!isShown) return
    const isDetailed = isShowingStopCodes || isSelectedStop
    const text = isDetailed ? tracked.platform : ""
    const isDot = text === ""
    const multiModes = isHub ? stops.hubModes.get(id) : undefined
    const dotHalfW = multiModes !== undefined
      ? (multiModes.length === 3 ? 10 : MULTI_HUB_HALF_H)
      : isHub
      ? HUB_RADIUS
      : STOP_RADIUS
    const dotHalfH = multiModes !== undefined ? MULTI_HUB_HALF_H : isHub ? HUB_RADIUS : STOP_RADIUS
    let dwx = tracked.wx - this.stopAnchorWx
    if (dwx > 0.5) dwx -= 1
    else if (dwx < -0.5) dwx += 1
    const dx = dwx * cam.worldSize
    const dy = (tracked.wy - this.stopAnchorWy) * cam.worldSize
    tracked.label = text
    tracked.relX = dx * cam.cosB + dy * cam.sinB
    tracked.relY = -dx * cam.sinB + dy * cam.cosB
    tracked.x = cam.centerScreenX + tracked.relX
    tracked.y = cam.centerScreenY + tracked.relY
    tracked.halfWidth = isDot
      ? dotHalfW
      : text.length <= 1
      ? STOP_HALF_HEIGHT
      : Math.max(STOP_HALF_HEIGHT, this.textWidth(text) * STOP_FONT_SIZE / PILL_FONT_SIZE / 2 + STOP_PADDING_X)
    tracked.halfHeight = isDot ? dotHalfH : STOP_HALF_HEIGHT
    if (isDetailed) this.stopBundles.placed.add(tracked)
    else this.stopDots.add(tracked)
  }

  private emitStop(
    tracked: TrackedStop,
    stops: StopStore,
    isDark: boolean,
    bearing: number,
    isRenderingAllStops: boolean,
    isShowingStopCodes: boolean,
    hasTripRouteStops: boolean,
    selectedId: string | null,
    routeStops: ReadonlySet<string>,
    passedStops: ReadonlySet<string>,
    startStopId: string,
    endStopId: string,
    routeColor: Color
  ) {
    const { stop, wx, wy, offset } = tracked
    const stopColors = isDark ? DARK_STOP_COLORS : LIGHT_STOP_COLORS
    const isSelected = stop.id === selectedId || stop.place === selectedId
    const isOnRoute = routeStops.has(stop.id)
    const isPassed = passedStops.has(stop.id)
    const isHub = stops.hubStops.has(stop.id)
    const isTripStop = !isHub && !isSelected && (isOnRoute || isPassed)
    const isTripHub = isHub && this.tripPlaces.has(stop.id)
    const isTripMember = isSelected || isOnRoute || isPassed || isTripHub
    const isTerminus = isTripStop && (stop.id === startStopId || stop.id === endStopId)
    const isFilledTripPill = isOnRoute && !isSelected && !isHub && tracked.label !== ""
    const stopAlpha = hasTripRouteStops && !isTripMember ? OFF_TRIP_STOP_OPACITY : 1
    const mode = stop.mode ?? "bus"
    const modeBorder = (isDark ? DARK_STOP_MODE_COLORS[mode] : LIGHT_STOP_MODE_COLORS[mode]) ?? stopColors.border
    const fillColor = isSelected
      ? stopColors.selectedFill
      : isFilledTripPill
      ? routeColor
      : isOnRoute && !isHub
      ? WHITE_COLOR
      : stopColors.fill
    const borderColor = isSelected
      ? stopColors.selectedBorder
      : isFilledTripPill
      ? WHITE_COLOR
      : isOnRoute
      ? routeColor
      : isPassed
      ? stopColors.passed
      : modeBorder
    const textColor = isSelected
      ? stopColors.selectedText
      : isFilledTripPill
      ? WHITE_COLOR
      : isPassed
      ? stopColors.passed
      : stopColors.text
    const borderWidth = isFilledTripPill
      ? (isTerminus ? 2 : STOP_BORDER_WIDTH)
      : isOnRoute
      ? (isTerminus ? TERMINUS_BORDER_WIDTH : ROUTE_STOP_BORDER_WIDTH)
      : isPassed
      ? PASSED_STOP_BORDER_WIDTH
      : isHub
      ? HUB_BORDER_WIDTH
      : STOP_BORDER_WIDTH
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

    if (isTripStop) {
      const dotRadius = isOnRoute
        ? (isTerminus ? TERMINUS_STOP_RADIUS : STOP_RADIUS)
        : (isTerminus ? STOP_RADIUS : PASSED_STOP_RADIUS)
      const dotFill = isOnRoute ? WHITE_COLOR : stopColors.fill
      const dotBorder = isOnRoute ? routeColor : stopColors.passed
      const dotBorderWidth = isOnRoute
        ? (isTerminus ? TERMINUS_BORDER_WIDTH : ROUTE_STOP_BORDER_WIDTH)
        : PASSED_STOP_BORDER_WIDTH
      if (isTerminus) {
        const haloR = dotRadius + TERMINUS_HALO_PIXELS
        const halo = stopColors.outline
        pushRect(this.tripStopDotBatch, wx, wy, 0, 0, haloR, haloR, haloR, 0, halo[0] / 255, halo[1] / 255, halo[2] / 255, 1, 0, 0, 0, 0)
      }
      pushRect(this.tripStopDotBatch, wx, wy, 0, 0, dotRadius, dotRadius, dotRadius, dotBorderWidth, dotFill[0] / 255, dotFill[1] / 255, dotFill[2] / 255, 1, dotBorder[0] / 255, dotBorder[1] / 255, dotBorder[2] / 255, 1)
    }

    if (isHub) {
      const multiModes = stops.hubModes.get(stop.id)
      if (multiModes !== undefined && multiModes.length > 1) {
        halfW = multiModes.length === 3 ? 10 : MULTI_HUB_HALF_H
        halfH = MULTI_HUB_HALF_H
        const frameBorder = isSelected ? stopColors.selectedBorder : stopColors.border
        pushRect(this.stopRectBatch, wx, wy, ox, oy, halfW, halfH, MULTI_HUB_CORNER_RADIUS, MULTI_HUB_BORDER_WIDTH, fr, fg, fb, stopAlpha, frameBorder[0] / 255, frameBorder[1] / 255, frameBorder[2] / 255, stopAlpha)
        if (multiModes.length === 2) {
          for (let i = 0; i < 2; i++) {
            const pc = MODE_COLORS[multiModes[i]!] ?? OTHER_COLOR
            pushRect(this.stopRectBatch, wx, wy, ox + (i === 0 ? -2.9 : 2.9), oy, 2.3, 5.2, 1.6, 0, pc[0] / 255, pc[1] / 255, pc[2] / 255, stopAlpha, 0, 0, 0, 0)
          }
        } else if (multiModes.length === 3) {
          for (let i = 0; i < 3; i++) {
            const pc = MODE_COLORS[multiModes[i]!] ?? OTHER_COLOR
            pushRect(this.stopRectBatch, wx, wy, ox + (i - 1) * 4.2, oy, 1.6, 5.2, 1.3, 0, pc[0] / 255, pc[1] / 255, pc[2] / 255, stopAlpha, 0, 0, 0, 0)
          }
        } else {
          const shown = Math.min(4, multiModes.length)
          for (let i = 0; i < shown; i++) {
            const pc = MODE_COLORS[multiModes[i]!] ?? OTHER_COLOR
            const col = i % 2
            const row = Math.floor(i / 2)
            pushRect(this.stopRectBatch, wx, wy, ox + (col === 0 ? -2.8 : 2.8), oy + (row === 0 ? -2.8 : 2.8), 2.2, 2.2, 1.2, 0, pc[0] / 255, pc[1] / 255, pc[2] / 255, stopAlpha, 0, 0, 0, 0)
          }
        }
      } else {
        halfW = HUB_RADIUS
        halfH = HUB_RADIUS
        pushRect(this.stopRectBatch, wx, wy, ox, oy, halfW, halfH, HUB_CORNER_RADIUS, borderWidth, fr, fg, fb, stopAlpha, br, bg, bb, stopAlpha)
      }
    } else if (tracked.label === "") {
      const dotRadius = isTripStop
        ? (isOnRoute ? (isTerminus ? TERMINUS_STOP_RADIUS : STOP_RADIUS) : (isTerminus ? STOP_RADIUS : PASSED_STOP_RADIUS))
        : STOP_RADIUS
      halfW = dotRadius
      halfH = dotRadius
      if (!isTripStop || isRenderingAllStops) {
        if (isTerminus) {
          const haloR = dotRadius + TERMINUS_HALO_PIXELS
          const halo = stopColors.outline
          pushRect(this.stopDotBatch, wx, wy, ox, oy, haloR, haloR, haloR, 0, halo[0] / 255, halo[1] / 255, halo[2] / 255, stopAlpha, 0, 0, 0, 0)
        }
        pushRect(this.stopDotBatch, wx, wy, ox, oy, halfW, halfH, halfW, borderWidth, fr, fg, fb, stopAlpha, br, bg, bb, stopAlpha)
      }
    } else {
      const extra = isTerminus && isOnRoute ? 1 : 0
      halfW = tracked.halfWidth + extra
      halfH = tracked.halfHeight + extra
      pushRect(this.stopRectBatch, wx, wy, ox, oy, halfW, halfH, halfH, borderWidth, fr, fg, fb, stopAlpha, br, bg, bb, stopAlpha)
      const glyph = this.getLabel(tracked.label, "stopCode")
      pushText(this.stopCodeBatch, wx, wy, ox, oy, glyph.halfW, glyph.halfH, glyph.u0, glyph.v0, glyph.u1, glyph.v1, textColor[0] / 255, textColor[1] / 255, textColor[2] / 255, stopAlpha)
    }

    if (!isHub && (isShowingStopCodes || isSelected) && stop.heading !== undefined) {
      const angle = (stop.heading - bearing) * DEG_TO_RAD
      const eastDir = Math.sin(angle)
      const northDir = Math.cos(angle)
      pillPointerAnchor(halfW, halfH, eastDir, northDir, -1.2, this.pointerAnchor)
      const arrowSize = tracked.label === "" ? 4.2 : 4.8
      const arrowColor = isFilledTripPill ? routeColor : borderColor
      pushArrow(this.stopArrowBatch, wx, wy, ox + this.pointerAnchor.x, oy + this.pointerAnchor.y, angle, arrowSize, arrowColor[0] / 255, arrowColor[1] / 255, arrowColor[2] / 255, 0.9 * stopAlpha)
    }

    const hit = this.stopHits.reuse(newStopHit)
    hit.id = stop.id
    hit.isLabel = false
    hit.wx = wx
    hit.wy = wy
    hit.ox = ox
    hit.oy = oy
    hit.halfW = halfW
    hit.halfH = halfH
    if (isSelected) this.selectedStopMarks.add(hit)
  }

  private accumulatePlaceBox(
    placed: TrackedStop,
    stops: StopStore,
    selectedId: string | null,
    routeStops: ReadonlySet<string>,
    passedStops: ReadonlySet<string>
  ) {
    const left = placed.relX + placed.offset[0] - placed.halfWidth
    const right = placed.relX + placed.offset[0] + placed.halfWidth
    const top = placed.relY + placed.offset[1] - placed.halfHeight
    const bottom = placed.relY + placed.offset[1] + placed.halfHeight
    this.stopIconBoxes.add(left, right, top, bottom)
    const isSelectedStop = placed.stop.id === selectedId || placed.place === selectedId
    const isOnRoute = routeStops.has(placed.stop.id)
    const isPassed = passedStops.has(placed.stop.id)
    const isTripHub = stops.hubStops.has(placed.stop.id) && this.tripPlaces.has(placed.stop.id)
    const isTrip = isSelectedStop || isOnRoute || isPassed || isTripHub
    const modePriority = STOP_LABEL_PRIORITY[placed.stop.mode ?? "bus"] ?? 1
    const priority = isSelectedStop
      ? Number.MAX_SAFE_INTEGER
      : isOnRoute || isTripHub
      ? 1000 + modePriority
      : isPassed
      ? 500 + modePriority
      : modePriority
    const stored = this.firstPlaceBoxes.get(placed.place)
    const firstBox = stored !== undefined && stored.batchBuild === this.batchBuild && stored.place === placed.place ? stored : null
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
      const box = this.placeBoxes.reuse(newPlaceBox)
      box.stopId = placed.stop.id
      box.place = placed.place
      box.name = placed.placeName
      box.count = 1
      box.priority = priority
      box.isTrip = isTrip
      box.wx = placed.wx
      box.wy = placed.wy
      box.x = placed.relX
      box.y = placed.relY
      box.left = left
      box.right = right
      box.top = top
      box.bottom = bottom
      box.order = this.placeBoxes.count
      box.batchBuild = this.batchBuild
      box.nextInPlace = null
      if (firstBox === null) {
        box.placeOrder = box.order
        box.lastInPlace = box
        this.firstPlaceBoxes.set(placed.place, box)
      } else {
        box.placeOrder = firstBox.placeOrder
        box.lastInPlace = null
        firstBox.lastInPlace!.nextInPlace = box
        firstBox.lastInPlace = box
      }
      return
    }
    near.count++
    if (isTrip) near.isTrip = true
    if (priority > near.priority) near.priority = priority
    near.left = Math.min(near.left, left)
    near.right = Math.max(near.right, right)
    near.top = Math.min(near.top, top)
    near.bottom = Math.max(near.bottom, bottom)
  }

  private emitStopLabels(zoom: number, isDark: boolean, hasTripRouteStops: boolean, routeColor: Color, atlasGeneration: number) {
    this.labelBoxes.clear()
    const nameStyle: LabelStyle = isDark ? "stopNameDark" : "stopNameLight"
    const stopNameScale = STOP_NAME_MIN_SCALE +
      (1 - STOP_NAME_MIN_SCALE) * Math.min(1, Math.max(0, (zoom - STOP_NAME_MIN_ZOOM) / (STOP_NAME_FULL_ZOOM - STOP_NAME_MIN_ZOOM)))
    const stopNameSize = STOP_NAME_SIZE * stopNameScale
    let newStopLabels = 0
    let hasPendingStopLabels = false
    sortSlice(this.placeBoxes.items, 0, this.placeBoxes.count, byLabelPriority)
    for (let c = 0; c < this.placeBoxes.count; c++) {
      const box = this.placeBoxes.items[c]!
      const halfWidth = this.textWidth(box.name) * stopNameSize / PILL_FONT_SIZE / 2
      const midX = (box.left + box.right) / 2
      const labelLeft = midX - halfWidth
      const labelRight = midX + halfWidth
      const belowTop = box.bottom + STOP_NAME_GAP_PIXELS
      const aboveTop = box.top - STOP_NAME_GAP_PIXELS - stopNameSize
      const isBelowClear = !this.labelBoxes.overlaps(labelLeft, labelRight, belowTop, belowTop + stopNameSize)
      const isAboveClear = !this.labelBoxes.overlaps(labelLeft, labelRight, aboveTop, aboveTop + stopNameSize)
      let labelTop: number
      if (isBelowClear && !this.stopIconBoxes.overlaps(labelLeft, labelRight, belowTop, belowTop + stopNameSize)) {
        labelTop = belowTop
      } else if (isAboveClear && !this.stopIconBoxes.overlaps(labelLeft, labelRight, aboveTop, aboveTop + stopNameSize)) {
        labelTop = aboveTop
      } else if (isBelowClear) {
        labelTop = belowTop
      } else if (isAboveClear) {
        labelTop = aboveTop
      } else {
        continue
      }
      this.labelBoxes.add(labelLeft, labelRight, labelTop, labelTop + stopNameSize)
      if (!this.renderer.hasLabel(box.name, nameStyle)) {
        if (newStopLabels >= MAX_NEW_LABELS_PER_FRAME) {
          hasPendingStopLabels = true
          continue
        }
        newStopLabels++
      }
      const glyph = this.getLabel(box.name, nameStyle)
      const ox = midX - box.x
      const oy = labelTop + stopNameSize / 2 - box.y
      const labelAlpha = hasTripRouteStops && !box.isTrip ? OFF_TRIP_STOP_OPACITY : 1
      pushText(this.stopNameBatch, box.wx, box.wy, ox, oy, glyph.halfW * stopNameScale, glyph.halfH * stopNameScale, glyph.u0, glyph.v0, glyph.u1, glyph.v1, 1, 1, 1, labelAlpha)
      const hit = this.stopHits.reuse(newStopHit)
      hit.id = box.count > 1 ? box.place : box.stopId
      hit.isLabel = true
      hit.wx = box.wx
      hit.wy = box.wy
      hit.ox = ox
      hit.oy = oy
      hit.halfW = halfWidth
      hit.halfH = stopNameSize / 2
    }
    this.isStopBatchStale = hasPendingStopLabels
    this.stopBatchRouteColor = routeColor
    this.stopBatchIsDark = isDark
    this.stopBatchHasTrip = hasTripRouteStops
    this.stopBatchAtlasGeneration = atlasGeneration
    this.stopArrowBatch.version++
    this.tripStopDotBatch.version++
    this.stopDotBatch.version++
    this.stopRectBatch.version++
    this.stopCodeBatch.version++
    this.stopNameBatch.version++
  }

  private updateLocationBatches(
    targetLocation: TargetLocation | undefined,
    cam: CameraView,
    now: number,
    frameSeconds: number,
    isReducedMotion: boolean
  ) {
    if (targetLocation !== undefined) {
      if (this.shownLocation === null) {
        this.locationAddedAt = now
        this.shownLocation = {
          lon: targetLocation.position[0],
          lat: targetLocation.position[1],
          accuracy: targetLocation.accuracy
        }
      }
      const glide = 1 - Math.exp(-frameSeconds / LOCATION_GLIDE_SECONDS)
      this.shownLocation.lon += (targetLocation.position[0] - this.shownLocation.lon) * glide
      this.shownLocation.lat += (targetLocation.position[1] - this.shownLocation.lat) * glide
      this.shownLocation.accuracy += (targetLocation.accuracy - this.shownLocation.accuracy) * glide
    }
    resetRectBatch(this.locationAccuracyBatch, cam.centerWx, cam.centerWy)
    resetRectBatch(this.locationDotBatch, cam.centerWx, cam.centerWy)
    if (this.shownLocation === null) return

    const locWx = worldX(this.shownLocation.lon)
    const locWy = worldY(this.shownLocation.lat)
    const locationOpacity = 1 - (1 - Math.min(1, (now - this.locationAddedAt) / FADE_MS)) ** 3
    const locationScale = APPEAR_SCALE + (1 - APPEAR_SCALE) * locationOpacity
    const accuracyOpacity = Math.min(1, Math.max(0,
      (this.shownLocation.accuracy - LOCATION_ACCURACY_HIDDEN_METERS) / (LOCATION_ACCURACY_SHOWN_METERS - LOCATION_ACCURACY_HIDDEN_METERS)
    ))
    const lr = LOCATION_COLOR[0] / 255
    const lg = LOCATION_COLOR[1] / 255
    const lb = LOCATION_COLOR[2] / 255
    if (accuracyOpacity > 0) {
      const metersPerPixel = EARTH_CIRCUMFERENCE_METERS * Math.cos(this.shownLocation.lat * Math.PI / 180) / cam.worldSize
      const accRadiusPx = this.shownLocation.accuracy / metersPerPixel
      const accAlpha = accuracyOpacity * locationOpacity
      pushRect(this.locationAccuracyBatch, locWx, locWy, 0, 0, accRadiusPx, accRadiusPx, accRadiusPx, 1, lr, lg, lb, (30 / 255) * accAlpha, lr, lg, lb, (90 / 255) * accAlpha)
    }
    const shadowR = LOCATION_SHADOW_RADIUS * locationScale
    pushRect(this.locationDotBatch, locWx, locWy, 0, 0, shadowR, shadowR, shadowR, -LOCATION_SHADOW_FEATHER * locationScale, 0, 0, 0, LOCATION_SHADOW_ALPHA * locationOpacity, 0, 0, 0, 0)
    const ringR = LOCATION_RADIUS * locationScale
    pushRect(this.locationDotBatch, locWx, locWy, 0, 0, ringR, ringR, ringR, 0, 1, 1, 1, locationOpacity, 0, 0, 0, 0)
    const pulseDepth = Math.exp(-((((now % LOCATION_PULSE_MS) - LOCATION_PULSE_MS / 2) / LOCATION_PULSE_WIDTH_MS) ** 2))
    const dotR = LOCATION_DOT_RADIUS * locationScale * (isReducedMotion ? 1 : 1 - LOCATION_PULSE * pulseDepth)
    pushRect(this.locationDotBatch, locWx, locWy, 0, 0, dotR, dotR, dotR, 0, lr, lg, lb, locationOpacity, 0, 0, 0, 0)
  }
}
