import { Mount } from "@effect/ui"
import { Effect, Queue, Schema, Stream } from "effect"
import maplibregl, { type GeoJSONSource } from "maplibre-gl"
import { MapRenderer, worldX, worldY } from "./MapRenderer.ts"
import type { Bounds, FeedEntry } from "./feedStatus.ts"
import { DEBUG_FINLAND, DEBUG_PLACES, DEBUG_REPORT_MS, type DebugStats, DebugTracker } from "./map/debug.ts"
import { attachMapGestures } from "./map/gestures.ts"
import { easeSlide } from "./map/layout.ts"
import type { Circle, ListedAlert, LiveMessage, ServerStopPayload, ServerTripPayload, Vehicle } from "./map/protocol.ts"
import { FOCUS_ZOOM, MapScene, PILL_HALF_HEIGHT, type PingEffect, type TargetLocation } from "./map/scene.ts"
import { fetchShapeBatchOverWebTransport, ShapeStore } from "./map/shapes.ts"
import { StopStore } from "./map/stops.ts"
import { type Color, DARK_CASING, DARK_MAP_COLORS, loadInitialStyle, MODE_COLORS, mutedRouteColor, OTHER_COLOR, refreshTileList } from "./map/style.ts"
import { metersBetween, selectWantedTiles } from "./map/tiles.ts"
import { type ConnectionStatus, forkLiveTransport } from "./map/transport.ts"
import { VehicleStore } from "./map/vehicles.ts"
import { type Shape, splitShapeCoordinates } from "./motion.ts"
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
  | { readonly _tag: "ChangedFeeds"; readonly feeds: ReadonlyArray<FeedEntry> }
  | { readonly _tag: "ChangedViewport"; readonly bounds: Bounds }
  | { readonly _tag: "ChangedDebug"; readonly debug: DebugStats }
  | { readonly _tag: "ChangedConnection"; readonly status: ConnectionStatus }
  | { readonly _tag: "InteractedMap" }

const DEBUG_PLACE_ZOOM = 12
const MIN_MAP_ZOOM = 4
const MAX_MAP_ZOOM = 20
const FINLAND_BOUNDS: [[number, number], [number, number]] = [[19.5, 59.7], [31.6, 70.1]]
const FINLAND_PAN_BOUNDS = { minLng: 19.0, maxLng: 31.8, minLat: 59.6, maxLat: 70.3 }
const DETAIL_TILE_ZOOM = 10
const DETAIL_MIN_ZOOM = 9
const DETAIL_MIN_PAD_METERS = 800
const OFFSCREEN_MARGIN = 0.25
const REGIONAL_OVERVIEW_MIN_ZOOM = 8
const REGIONAL_OVERVIEW_MAX_ZOOM = 12
const REGIONAL_OVERVIEW_RADIUS_METERS = 100_000
const REGIONAL_OVERVIEW_MID_RADIUS_METERS = 35_000
const FOCUS_HIGH_FPS_MS = 3000
const KMH_PER_METERS_PER_SECOND = 3.6
const RESUME_AFTER_SECONDS = 0.5
const SMOOTH_IDLE_MIN_ZOOM = 15
const PAIR_FRAME_MIN_METERS = 40
const PAIR_FRAME_MAX_METERS = 4000
const PAIR_FRAME_MARGIN_RATIO = 0.25
const PAIR_FRAME_MIN_MARGIN = 96
const PANEL_WIDTH_PIXELS = 372
const WIDE_MIN_WIDTH = 640
const AREA_RADIUS_PIXELS = 160
const AREA_RADIUS_VIEWPORT_RATIO = 0.32
const AREA_REPORT_MS = 200
const AREA_GESTURE_SHEET_MS = 500
const MIN_AREA_RADIUS = 150
const MAX_AREA_RADIUS = 1000
const CLOCK_TICK_MS = 15_000
const EARTH_CIRCUMFERENCE_METERS = 40_075_016.686
const TILE_SIZE = 512
const PING_DELAY_MS = 500
const PING_MS = 1000
const ROUTE_FADE_MS = 220
const ROUTE_SPLIT_STEP_DETAIL_METERS = 8
const ROUTE_SPLIT_STEP_FAR_METERS = 50
const FOLLOW_MIN_MS = 350
const FOLLOW_MAX_MS = 700
const FOLLOW_MS_PER_ZOOM = 40

const worldToLon = (wx: number) => wx * 360 - 180
const worldToLat = (wy: number) => Math.atan(Math.sinh(Math.PI * (1 - 2 * wy))) * 180 / Math.PI

const speedKmh = (speed: number | null) =>
  speed === null || !Number.isFinite(speed) ? null : Math.round(speed * KMH_PER_METERS_PER_SECOND)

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
      sheetBottomPadding: Schema.Number,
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
      const darkScheme = matchMedia("(prefers-color-scheme: dark)")
      const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)")
      let isDarkScheme = darkScheme.matches
      let isReducedMotion = reducedMotion.matches

      const { style: initialStyle, lightColors: lightMapColors } = yield* loadInitialStyle(isDarkScheme)
      const map = yield* Effect.acquireRelease(
        Effect.sync(() =>
          new maplibregl.Map({
            container: node,
            style: initialStyle,
            center: [25.47, 65.01],
            zoom: 11,
            minZoom: MIN_MAP_ZOOM,
            maxZoom: MAX_MAP_ZOOM,
            maxPitch: 0,
            renderWorldCopies: false,
            transformConstrain: (lngLat, zoom) => ({
              center: new maplibregl.LngLat(
                Math.min(FINLAND_PAN_BOUNDS.maxLng, Math.max(FINLAND_PAN_BOUNDS.minLng, lngLat.lng)),
                Math.min(FINLAND_PAN_BOUNDS.maxLat, Math.max(FINLAND_PAN_BOUNDS.minLat, lngLat.lat))
              ),
              zoom: Math.min(MAX_MAP_ZOOM, Math.max(MIN_MAP_ZOOM, zoom))
            }),
            pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
            validateStyle: false,
            attributionControl: false
          })
        ),
        (map) => Effect.sync(() => map.remove())
      )
      yield* Effect.callback<void>((resume) => {
        if (map.isStyleLoaded()) {
          resume(Effect.void)
          return
        }
        map.once("load", () => resume(Effect.void))
      })
      yield* refreshTileList(map).pipe(Effect.forkScoped)

      const showScheme = () => {
        isDarkScheme = darkScheme.matches
        for (const [id, paint] of Object.entries(isDarkScheme ? DARK_MAP_COLORS : lightMapColors)) {
          if (map.getLayer(id) === undefined) continue
          for (const [property, value] of Object.entries(paint)) map.setPaintProperty(id, property, value)
        }
        if (map.getLayer("selected-route-casing")) {
          map.setPaintProperty("selected-route-casing", "line-color", isDarkScheme ? DARK_CASING : "white")
        }
      }
      const onReducedMotionChange = () => {
        isReducedMotion = reducedMotion.matches
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          darkScheme.addEventListener("change", showScheme)
          reducedMotion.addEventListener("change", onReducedMotionChange)
        }),
        () =>
          Effect.sync(() => {
            darkScheme.removeEventListener("change", showScheme)
            reducedMotion.removeEventListener("change", onReducedMotionChange)
          })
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
          "line-width": 10,
          "line-opacity": 0,
          "line-opacity-transition": { duration: 0, delay: 0 }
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
          "line-color-transition": { duration: 0, delay: 0 },
          "line-opacity": 0,
          "line-opacity-transition": { duration: 0, delay: 0 }
        }
      })

      let filters = args
      let isShowingBus = args.modes.includes("bus")
      let isShowingTram = args.modes.includes("tram")
      let isShowingMetro = args.modes.includes("metro")
      let isShowingTrain = args.modes.includes("train")
      let isShowingFerry = args.modes.includes("ferry")
      const syncActiveModes = (modes: ReadonlyArray<Mode>) => {
        isShowingBus = modes.includes("bus")
        isShowingTram = modes.includes("tram")
        isShowingMetro = modes.includes("metro")
        isShowingTrain = modes.includes("train")
        isShowingFerry = modes.includes("ferry")
      }
      const isModeShown = (mode: string): boolean => {
        switch (mode) {
          case "bus": return isShowingBus
          case "tram": return isShowingTram
          case "metro": return isShowingMetro
          case "train": return isShowingTrain
          case "ferry": return isShowingFerry
          default: return false
        }
      }

      let mapWidth = node.clientWidth || 1
      let mapHeight = node.clientHeight || 1
      let padBottom = 0
      let isCameraStale = true
      const fitPadding = () => {
        mapWidth = node.clientWidth || 1
        mapHeight = node.clientHeight || 1
        padBottom = mapWidth >= WIDE_MIN_WIDTH ? 0 : filters.sheetBottomPadding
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
      const view = { west: 0, east: 0, south: 0, north: 0, centerLng: 0, centerLat: 0, padLeft: 0, padRight: 0, padTop: 0, padBottom: 0 }
      const updateCamera = () => {
        if (!isCameraStale) return
        isCameraStale = false
        const center = map.getCenter()
        const bounds = map.getBounds()
        const bearingRad = map.getBearing() * Math.PI / 180
        const padding = map.getPadding()
        view.west = bounds.getWest()
        view.east = bounds.getEast()
        view.south = bounds.getSouth()
        view.north = bounds.getNorth()
        view.centerLng = center.lng
        view.centerLat = center.lat
        view.padLeft = padding.left ?? 0
        view.padRight = padding.right ?? 0
        view.padTop = padding.top ?? 0
        view.padBottom = padding.bottom ?? 0
        cam.centerWx = worldX(((center.lng + 540) % 360) - 180)
        cam.centerWy = worldY(center.lat)
        cam.centerScreenX = mapWidth / 2 + (view.padLeft - view.padRight) / 2
        cam.centerScreenY = mapHeight / 2 + (view.padTop - view.padBottom) / 2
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

      const debug = new DebugTracker()
      const timedEaseTo = (options: maplibregl.EaseToOptions) => {
        cameraAnim = null
        if (!debug.isObserving) {
          map.easeTo(options)
          return
        }
        const startedAt = performance.now()
        map.easeTo(options)
        debug.recordCam(performance.now() - startedAt)
      }
      const timedFitBounds = (bounds: maplibregl.LngLatBoundsLike, options?: maplibregl.FitBoundsOptions) => {
        cameraAnim = null
        if (!debug.isObserving) {
          map.fitBounds(bounds, options)
          return
        }
        const startedAt = performance.now()
        map.fitBounds(bounds, options)
        debug.recordCam(performance.now() - startedAt)
      }

      const renderer = yield* Effect.acquireRelease(
        Effect.sync(() => new MapRenderer(map.getCanvasContainer())),
        (renderer) => Effect.sync(() => renderer.destroy())
      )
      const scene = new MapScene(renderer, debug)

      let renderFrame: ((now: number, isFromMapRender: boolean) => void) | null = null
      let lastMapRenderAt = 0
      let reportedBearing = 0
      let isFollowLocked = false
      let isProgrammaticJump = false
      let followTargetZoom: number | null = null
      let cameraAnim: {
        readonly startedAt: number
        readonly duration: number
        readonly startWx: number
        readonly startWy: number
        readonly startZoom: number
        readonly targetZoom: number
        readonly startPadBottom: number
        readonly targetId: string | null
        readonly fallbackLon: number
        readonly fallbackLat: number
        readonly isLockingFollow: boolean
      } | null = null
      let hasInteracted = false
      const stopFollowing = () => {
        if (!hasInteracted) {
          hasInteracted = true
          Queue.offerUnsafe(queue, { _tag: "InteractedMap" })
        }
        isFollowLocked = false
        followTargetZoom = null
        cameraAnim = null
        if (filters.focusId !== null || filters.isFittingRoute) {
          filters = { ...filters, focusId: null, isFittingRoute: false }
          Queue.offerUnsafe(queue, { _tag: "Focused" })
        }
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

      let targetLocation: TargetLocation | undefined
      let isLocating = false
      let locationWatch: number | null = null
      const moveToLocation = () => {
        if (targetLocation === undefined) return
        isLocating = false
        timedEaseTo({ center: [targetLocation.position[0], targetLocation.position[1]], zoom: Math.max(map.getZoom(), FOCUS_ZOOM) })
      }
      const watchLocation = () => {
        if (locationWatch !== null) return
        locationWatch = navigator.geolocation.watchPosition(
          ({ coords }) => {
            targetLocation = { position: [coords.longitude, coords.latitude], accuracy: coords.accuracy }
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

      let isDisposed = false
      const fetchAbort = new AbortController()
      let routeStops = new Set(args.routeStopIds)
      let passedStops = new Set(args.passedStopIds)
      let routeStopIds = args.routeStopIds
      let passedStopIds = args.passedStopIds
      let focusedId: string | null = null
      let focusStartedAt = 0
      let ping: PingEffect | null = null
      let shownVehicle: SelectedVehicle | null = null

      const showSelected = (vehicle: Vehicle | null) => {
        if (vehicle === null) {
          if (shownVehicle === null) return
          shownVehicle = null
          Queue.offerUnsafe(queue, { _tag: "ChangedVehicle", vehicle: null })
          return
        }
        const tracked = vehicles.get(vehicle.id)
        const rawSpeed = tracked?.tracker.kind === "metro"
          ? (tracked.tracker.isDwelling ? 0 : tracked.tracker.speed)
          : vehicle.speed
        const speed = speedKmh(rawSpeed)
        const isOffRoute = vehicle.status === "offRoute"
        const isEnded = vehicle.status === "ended"
        const isSame = shownVehicle?.id === vehicle.id && shownVehicle.route === vehicle.route &&
          shownVehicle.mode === vehicle.mode && shownVehicle.speed === speed &&
          shownVehicle.isOffRoute === isOffRoute && shownVehicle.isEnded === isEnded
        if (isSame) return
        shownVehicle = { id: vehicle.id, route: vehicle.route, mode: vehicle.mode, speed, isOffRoute, isEnded }
        Queue.offerUnsafe(queue, { _tag: "ChangedVehicle", vehicle: shownVehicle })
      }

      const vehicles = new VehicleStore(PILL_HALF_HEIGHT, (vehicle) => {
        if (vehicle.id === filters.selectedId) showSelected(vehicle)
      })

      const shapes = new ShapeStore({
        getViewport: () => {
          const b = map.getBounds()
          const lm = (b.getEast() - b.getWest()) * OFFSCREEN_MARGIN
          const tm = (b.getNorth() - b.getSouth()) * OFFSCREEN_MARGIN
          return {
            zoom: map.getZoom(),
            minLon: b.getWest() - lm,
            maxLon: b.getEast() + lm,
            minLat: b.getSouth() - tm,
            maxLat: b.getNorth() + tm
          }
        },
        isPriority: (key) =>
          key === filters.tripRoute?.shape ||
          (filters.selectedId !== null && vehicles.get(filters.selectedId)?.vehicle.shape === key) ||
          (filters.focusId !== null && vehicles.get(filters.focusId)?.vehicle.shape === key),
        onBytesReceived: (byteLength) => debug.recordStreamBytes(performance.now(), byteLength)
      })

      const stops = new StopStore({
        getBounds: () => {
          const b = map.getBounds()
          return { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth(), zoom: map.getZoom() }
        },
        isGestureActive,
        getSpecialSelection: () => ({ selectedId: filters.selectedId, routeStops, passedStops })
      })

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          isDisposed = true
          fetchAbort.abort()
          shapes.dispose()
          stops.dispose()
          debug.dispose()
          if (locationWatch !== null) navigator.geolocation.clearWatch(locationWatch)
        })
      )
      navigator.permissions?.query({ name: "geolocation" }).then((status) => {
        if (!isDisposed && status.state === "granted") watchLocation()
      }).catch(() => {})

      let areaForSheet: Circle | null = null
      let latestAreaLines: ReadonlyArray<typeof Line.Type> | null = null
      let latestStopPanel: { readonly key: string; readonly value: ServerStopPayload | null } | null = null
      let latestTripPanel: { readonly key: string; readonly value: ServerTripPayload | null } | null = null
      let listedAlerts: ReadonlyArray<ListedAlert> = []
      let shownAlerts = "[]"
      let wantedTiles = new Set<string>()
      let wantedOverviewTiles: Array<string> = []
      let wantedOverviewTier: "regional" | "wide" = "regional"
      let wantedVehicleIds: Array<string> = []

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

      const emitViewport = () => {
        const b = map.getBounds()
        Queue.offerUnsafe(queue, {
          _tag: "ChangedViewport",
          bounds: [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]
        })
      }

      const emitAreaPanel = (lines: ReadonlyArray<typeof Line.Type>) => {
        Queue.offerUnsafe(queue, { _tag: "ChangedArea", area: { lines, now: Date.now() } })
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

      const syncDebugTiles = () => {
        debug.syncTilesOverlay(
          map,
          filters.isDebugOpen && filters.isShowingDebugTiles,
          wantedTiles,
          wantedOverviewTiles,
          wantedOverviewTier,
          filters.isShowingArea ? areaForSheet : null
        )
      }

      const handleLiveMessage = (message: LiveMessage) => {
        if ("vehicles" in message) {
          vehicles.learnInfos(message.vehicles, performance.now())
          return
        }
        if ("alerts" in message) {
          listedAlerts = message.alerts
          emitAlerts()
          return
        }
        if ("feeds" in message) {
          Queue.offerUnsafe(queue, { _tag: "ChangedFeeds", feeds: message.feeds })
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
            stops.rememberPosition(filters.panel.id, panel.value.name, panel.value.position)
            stops.updateSpecialStops()
          } else if (filters.focusId === filters.panel.id) {
            focusedId = filters.focusId
            Queue.offerUnsafe(queue, { _tag: "Focused" })
          }
          emitStopPanel(panel.key, panel.value)
          return
        }
        if (filters.panel === null || filters.panel.kind === "stop" || filters.panel.key !== panel.key) return
        const prevTripVehicle = latestTripPanel?.key === panel.key ? latestTripPanel.value?.vehicle ?? null : null
        latestTripPanel = { key: panel.key, value: panel.value }
        const nextTripVehicle = panel.value?.vehicle ?? null
        if (panel.value !== null) {
          for (const stop of panel.value.stops) stops.rememberPosition(stop.id, stop.name, stop.position)
          stops.updateSpecialStops()
          if (panel.value.shape !== null) shapes.loadPriority([panel.value.shape])
        } else if (filters.focusId === filters.panel.id && !vehicles.has(filters.panel.id)) {
          focusedId = filters.focusId
          Queue.offerUnsafe(queue, { _tag: "Focused" })
        }
        if (nextTripVehicle !== prevTripVehicle) updateWanted()
        emitTripPanel(panel.key, panel.value)
      }

      const ingestBinary = (bytes: Uint8Array) => {
        const now = performance.now()
        const summary = vehicles.ingestBinary(bytes, now)
        if (summary !== null) debug.recordBinary(now, bytes.byteLength, summary.kind, summary.recordCount)
      }

      const transport = yield* forkLiveTransport({
        signal: fetchAbort.signal,
        onStatus: (status) => Queue.offerUnsafe(queue, { _tag: "ChangedConnection", status }),
        onConnected: (webTransport) => {
          vehicles.resetSession()
          shapes.setFetcher((keys) => fetchShapeBatchOverWebTransport(webTransport, keys))
          updateWanted()
          if (filters.tripRoute?.shape !== undefined) shapes.loadPriority([filters.tripRoute.shape])
        },
        onDisconnected: () => {
          shapes.setFetcher(null)
        },
        onBinary: ingestBinary,
        onMessage: handleLiveMessage,
        onOverview: (entries, binary) => {
          vehicles.learnInfos(entries, performance.now())
          ingestBinary(binary)
        },
        onStreamBytes: (byteLength) => debug.recordStreamBytes(performance.now(), byteLength),
        onStreamMessage: () => debug.recordStreamMessage(performance.now())
      })

      const emitDebug = (isForced = false) => {
        const center = map.getCenter()
        const stats = debug.buildStats({
          now: performance.now(),
          isShowingStats: filters.isShowingDebugStats,
          connection: transport.getState(),
          connectCount: transport.getConnectCount(),
          zoom: map.getZoom(),
          lat: center.lat,
          lon: center.lng,
          overviewTier: wantedOverviewTier,
          detailTiles: wantedTiles,
          overviewTiles: wantedOverviewTiles,
          wantedTrips: filters.panel?.kind === "trip" ? [filters.panel.id] : [],
          wantedVehicles: wantedVehicleIds,
          trackedVehicles: vehicles.size,
          drawnVehicles: scene.drawnVehicleCount,
          knownVehicles: vehicles.knownCount,
          liveTrips: latestAreaLines?.length ?? 0,
          cachedShapes: shapes.size,
          cachedStopTiles: stops.cachedTileCount
        }, isForced)
        if (stats !== null) Queue.offerUnsafe(queue, { _tag: "ChangedDebug", debug: stats })
      }

      const updateWanted = () => {
        const bounds = map.getBounds()
        const zoom = map.getZoom()
        const { tiles, overview, overviewTier } = selectWantedTiles(
          bounds.getWest(),
          bounds.getSouth(),
          bounds.getEast(),
          bounds.getNorth(),
          zoom,
          {
            detailTileZoom: DETAIL_TILE_ZOOM,
            detailMinZoom: DETAIL_MIN_ZOOM,
            detailMinPadMeters: DETAIL_MIN_PAD_METERS,
            offscreenMargin: OFFSCREEN_MARGIN,
            regionalMinZoom: REGIONAL_OVERVIEW_MIN_ZOOM,
            regionalMaxZoom: REGIONAL_OVERVIEW_MAX_ZOOM,
            regionalRadiusMeters: REGIONAL_OVERVIEW_RADIUS_METERS,
            regionalMidRadiusMeters: REGIONAL_OVERVIEW_MID_RADIUS_METERS
          }
        )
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
          !stops.hasKnownOrTracked(filters.focusId)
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
        wantedOverviewTier = overviewTier
        wantedVehicleIds = sortedVehicles
        syncDebugTiles()
        transport.sendWanted(JSON.stringify({ tiles, overview, vehicles: sortedVehicles, panel }))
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
        stops.loadVisibleTiles()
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
      emitViewport()
      map.on("resize", fitPadding)
      gestures.setOnGestureEnd(() => {
        if (!isGestureActive()) reportArea(true)
      })
      map.on("movestart", () => clearTimeout(pendingSheetUpdate))
      const reportAreaWhenDue = () => reportArea(isSheetDue())
      map.on("move", () => {
        if (cameraAnim !== null) return
        if (pendingReport === undefined) {
          pendingReport = setTimeout(reportAreaWhenDue, Math.max(0, reportedAt + AREA_REPORT_MS - performance.now()))
        }
      })
      map.on("moveend", () => {
        if (isProgrammaticJump) return
        emitAlerts()
        emitViewport()
        if (isGestureActive()) {
          clearTimeout(pendingReport)
          pendingReport = setTimeout(reportAreaWhenDue, Math.max(0, reportedAt + AREA_REPORT_MS - performance.now()))
          return
        }
        reportArea(true, 120)
      })

      let debugTimer: ReturnType<typeof setInterval> | undefined
      const countTile = (event: maplibregl.MapSourceDataEvent) => {
        if (event.tile !== undefined) debug.recordTile()
      }
      const syncDebugTimer = () => {
        clearInterval(debugTimer)
        debugTimer = undefined
        map.off("sourcedata", countTile)
        debug.setMode(filters.isShowingDebugStatus, filters.isShowingDebugStats)
        if (!debug.isObserving) return
        debugTimer = setInterval(emitDebug, DEBUG_REPORT_MS)
        map.on("sourcedata", countTile)
      }
      syncDebugTimer()

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          clearTimeout(pendingReport)
          clearTimeout(pendingSheetUpdate)
          clearInterval(debugTimer)
        })
      )
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          setInterval(() => {
            if (isGestureActive() || transport.getState() !== "connected") return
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

      let lastRouteStopsKey = args.routeStopIds.join(",")
      let lastPassedStopsKey = args.passedStopIds.join(",")
      let lastSelectedId = args.selectedId
      yield* Stream.runForEach(changes, (latest) =>
        Effect.sync(() => {
          if (latest.locateCount !== filters.locateCount && "geolocation" in navigator) {
            isLocating = true
            watchLocation()
            moveToLocation()
          }
          if (latest.resetNorthCount !== filters.resetNorthCount) {
            map.resetNorth({ duration: 300 })
          }
          if (latest.isFollowing && latest.selectedId !== null && (!filters.isFollowing || latest.selectedId !== filters.selectedId)) {
            isFollowLocked = false
            cameraAnim = null
            followTargetZoom = map.getZoom() < FOCUS_ZOOM ? FOCUS_ZOOM : null
            map.stop()
          } else if (!latest.isFollowing) {
            isFollowLocked = false
            if (cameraAnim?.isLockingFollow) cameraAnim = null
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
          const isPaddingChanging = latest.sheetBottomPadding !== filters.sheetBottomPadding || isAreaVisibilityChanging
          const isReconnecting = latest.debugReconnectCount !== filters.debugReconnectCount
          const debugJump = latest.debugJump !== null && latest.debugJump.count !== filters.debugJump?.count
            ? latest.debugJump.place
            : null
          filters = latest
          syncActiveModes(latest.modes)
          if (isDebugReset) debug.reset()
          if (isDebugToggling) syncDebugTimer()
          if (isReconnecting) transport.reconnect()
          if (isPaddingChanging) fitPadding()
          if (debugJump === DEBUG_FINLAND) {
            timedFitBounds(FINLAND_BOUNDS, { duration: 0 })
          } else if (debugJump !== null) {
            const center = DEBUG_PLACES[debugJump]
            if (center !== undefined) {
              cameraAnim = null
              map.jumpTo({ center: [center[0], center[1]], zoom: DEBUG_PLACE_ZOOM })
            }
          }
          if (isFocusChanging && latest.focusId !== null) focusStartedAt = performance.now()
          if (isAreaChanging && (areaForSheet === null || !isGestureActive())) areaForSheet = currentArea()
          if (isAreaChanging || isPanelChanging || isFocusChanging || isAreaVisibilityChanging) updateWanted()
          if (isDebugChanging) syncDebugTiles()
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
            stops.updateSpecialStops(true)
          }
          const selected = latest.selectedId === null ? undefined : vehicles.get(latest.selectedId)
          showSelected(selected?.vehicle ?? null)
          const tripShape = latest.tripRoute?.shape
          if (tripShape !== undefined) shapes.loadPriority([tripShape])
        })).pipe(Effect.forkScoped)

      map.on("click", (event) => {
        updateCamera()
        const hit = scene.hitTest(event.point.x, event.point.y, cam, stops)
        if (hit === null) {
          Queue.offerUnsafe(queue, { _tag: "TappedNothing" })
        } else if (hit._tag === "vehicle") {
          Queue.offerUnsafe(queue, { _tag: "TappedVehicle", id: hit.id })
        } else if (hit._tag === "stop") {
          Queue.offerUnsafe(queue, { _tag: "TappedStop", id: hit.id })
        } else {
          startCameraAnim(performance.now(), map.getZoom(), FOCUS_ZOOM, null, hit.lon, hit.lat, false)
        }
      })

      let drawnRoute: Shape | null = null
      let routeColor: Color = OTHER_COLOR
      let drawnRouteIsDark = isDarkScheme
      let drawnRouteSplit = -1
      let routeMix = 0
      let appliedRouteOpacity = 0
      const resolvePoint = (id: string): [number, number] | null => {
        const tracked = vehicles.get(id)
        if (tracked !== undefined) return [tracked.motion.lon, tracked.motion.lat]
        return stops.resolvePosition(id)
      }

      const startCameraAnim = (
        now: number,
        zoom: number,
        targetZoom: number,
        targetId: string | null,
        lon: number,
        lat: number,
        isLockingFollow: boolean
      ) => {
        updateCamera()
        map.stop()
        if (isReducedMotion) {
          map.jumpTo({
            center: [lon, lat],
            zoom: targetZoom,
            padding: { top: 0, right: 0, bottom: padBottom, left: 0 }
          })
          cameraAnim = null
          if (isLockingFollow) {
            followTargetZoom = null
            isFollowLocked = true
          }
          return
        }
        const duration = Math.min(
          FOLLOW_MAX_MS,
          Math.max(FOLLOW_MIN_MS, FOLLOW_MIN_MS + Math.abs(targetZoom - zoom) * FOLLOW_MS_PER_ZOOM)
        )
        cameraAnim = {
          startedAt: now,
          duration,
          startWx: cam.centerWx,
          startWy: cam.centerWy,
          startZoom: zoom,
          targetZoom,
          startPadBottom: view.padBottom,
          targetId,
          fallbackLon: lon,
          fallbackLat: lat,
          isLockingFollow
        }
      }

      const focusIfNeeded = (now: number, zoom: number) => {
        if (filters.focusId === null) {
          focusedId = null
          return
        }
        if (filters.focusId === focusedId) return
        const center = resolvePoint(filters.focusId)
        if (center === null) return
        focusedId = filters.focusId
        Queue.offerUnsafe(queue, { _tag: "Focused" })
        const context = filters.focusContextId !== null && filters.focusContextId !== filters.focusId
          ? resolvePoint(filters.focusContextId)
          : null
        const placeOf = (id: string) => id.startsWith("place:") ? id : stops.trackedStops.get(id)?.place ?? id
        const isSamePlace = filters.focusContextId !== null && placeOf(filters.focusId) === placeOf(filters.focusContextId)
        const pairDist = context !== null ? metersBetween(center[0], center[1], context[0], context[1]) : 0
        if (context !== null && !isSamePlace && pairDist >= PAIR_FRAME_MIN_METERS && pairDist <= PAIR_FRAME_MAX_METERS) {
          if (!isReducedMotion) ping = { id: filters.focusId, startedAt: now + PING_DELAY_MS }
          const panelWidth = mapWidth >= WIDE_MIN_WIDTH ? PANEL_WIDTH_PIXELS : 0
          const marginX = Math.max(PAIR_FRAME_MIN_MARGIN, (mapWidth - panelWidth) * PAIR_FRAME_MARGIN_RATIO)
          const marginY = Math.max(PAIR_FRAME_MIN_MARGIN, (mapHeight - padBottom) * PAIR_FRAME_MARGIN_RATIO)
          timedFitBounds(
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
          startCameraAnim(now, zoom, Math.max(zoom, FOCUS_ZOOM), filters.focusId, center[0], center[1], false)
        }
      }

      const fitSelectedRouteIfNeeded = (selectedRoute: Shape | null) => {
        if (!filters.isFittingRoute) return
        let minLon = Infinity
        let maxLon = -Infinity
        let minLat = Infinity
        let maxLat = -Infinity
        const include = (lon: number, lat: number) => {
          if (lon < minLon) minLon = lon
          if (lon > maxLon) maxLon = lon
          if (lat < minLat) minLat = lat
          if (lat > maxLat) maxLat = lat
        }
        if (selectedRoute !== null && selectedRoute.coordinates.length >= 2) {
          const coords = selectedRoute.coordinates
          for (let i = 0; i < coords.length; i += 2) include(coords[i]!, coords[i + 1]!)
        } else if (routeStops.size > 0 || passedStops.size > 0) {
          for (const id of routeStops) {
            const pos = stops.knownPositions.get(id)?.position
            if (pos !== undefined) include(pos[0], pos[1])
          }
          for (const id of passedStops) {
            const pos = stops.knownPositions.get(id)?.position
            if (pos !== undefined) include(pos[0], pos[1])
          }
        }
        if (!Number.isFinite(minLon) || !Number.isFinite(maxLon)) return
        filters = { ...filters, isFittingRoute: false }
        const isWide = mapWidth >= WIDE_MIN_WIDTH
        Queue.offerUnsafe(queue, { _tag: "Focused" })
        timedFitBounds(
          [[minLon, minLat], [maxLon, maxLat]],
          {
            padding: { top: 56, right: 48, bottom: isWide ? 56 : padBottom + 40, left: isWide ? 404 : 48 },
            maxZoom: FOCUS_ZOOM,
            duration: 500
          }
        )
      }

      const syncCameraAfterRender = (now: number, zoom: number, isResuming: boolean) => {
        updateCamera()
        const isPaddingOff = Math.abs(view.padBottom - padBottom) > 0.5 ||
          Math.abs(view.padLeft) > 0.5 ||
          Math.abs(view.padRight) > 0.5 ||
          Math.abs(view.padTop) > 0.5
        if (isGestureActive()) return
        if (cameraAnim === null && filters.isFollowing && filters.selectedId !== null && !isFollowLocked) {
          const followed = vehicles.get(filters.selectedId)
          if (followed === undefined) return
          startCameraAnim(now, zoom, followTargetZoom ?? zoom, filters.selectedId, followed.motion.lon, followed.motion.lat, true)
        }
        if (cameraAnim !== null) {
          const live = cameraAnim.targetId !== null ? resolvePoint(cameraAnim.targetId) : null
          const targetLon = live?.[0] ?? cameraAnim.fallbackLon
          const targetLat = live?.[1] ?? cameraAnim.fallbackLat
          const progress = isResuming ? 1 : Math.min(1, Math.max(0, (now - cameraAnim.startedAt) / cameraAnim.duration))
          const eased = progress === 1 ? 1 : easeSlide(progress)
          const nextZoom = cameraAnim.startZoom + (cameraAnim.targetZoom - cameraAnim.startZoom) * eased
          const remain = (1 - eased) * 2 ** (cameraAnim.startZoom - nextZoom)
          const targetWx = worldX(targetLon)
          const targetWy = worldY(targetLat)
          const nextWx = targetWx - (targetWx - cameraAnim.startWx) * remain
          const nextWy = targetWy - (targetWy - cameraAnim.startWy) * remain
          const nextPadBottom = cameraAnim.startPadBottom + (padBottom - cameraAnim.startPadBottom) * eased
          const isUpdatingPad = Math.abs(nextPadBottom - view.padBottom) > 0.01
          isProgrammaticJump = true
          map.jumpTo(
            isUpdatingPad
              ? {
                center: [worldToLon(nextWx), worldToLat(nextWy)],
                zoom: nextZoom,
                padding: { top: 0, right: 0, bottom: nextPadBottom, left: 0 }
              }
              : {
                center: [worldToLon(nextWx), worldToLat(nextWy)],
                zoom: nextZoom
              }
          )
          isProgrammaticJump = false
          if (progress >= 1) {
            if (cameraAnim.isLockingFollow) {
              followTargetZoom = null
              isFollowLocked = true
            }
            cameraAnim = null
            emitAlerts()
            emitViewport()
            reportArea(true)
          }
          return
        }
        if (filters.isFollowing && filters.selectedId !== null) {
          const followed = vehicles.get(filters.selectedId)
          if (followed === undefined) return
          if (
            isPaddingOff ||
            Math.abs(view.centerLng - followed.motion.lon) > 1e-8 ||
            Math.abs(view.centerLat - followed.motion.lat) > 1e-8
          ) {
            isProgrammaticJump = true
            map.jumpTo(
              isPaddingOff
                ? { center: [followed.motion.lon, followed.motion.lat], padding: { top: 0, right: 0, bottom: padBottom, left: 0 } }
                : { center: [followed.motion.lon, followed.motion.lat] }
            )
            isProgrammaticJump = false
          }
          return
        }
        if (isPaddingOff && !map.isMoving()) {
          const padding = { top: 0, right: 0, bottom: padBottom, left: 0 }
          map.jumpTo({ center: map.unproject([mapWidth / 2, (mapHeight - padBottom) / 2]), padding })
        }
      }

      yield* Effect.callback<never>(() => {
        let previousFrame = performance.now()
        let lastRenderedAt = 0
        let isDrawnInMapRender = false

        const doRender = (now: number, isFromMapRender: boolean) => {
          if (document.hidden) {
            previousFrame = now
            return
          }
          const zoom = map.getZoom()
          if (!isFromMapRender) {
            if (isDrawnInMapRender) {
              isDrawnInMapRender = false
              return
            }
            if (isGestureActive() && now - lastMapRenderAt < 100) return
            const isWaitingFastFocus = filters.focusId !== null &&
              filters.focusId !== focusedId &&
              now - focusStartedAt < FOCUS_HIGH_FPS_MS
            if (
              !scene.wasActiveStopSlide &&
              !scene.hasActiveAnimation &&
              !(routeMix > 0 && routeMix < 1) &&
              cameraAnim === null &&
              ping === null &&
              !filters.isFollowing &&
              !isWaitingFastFocus
            ) {
              const minIntervalMs = zoom >= SMOOTH_IDLE_MIN_ZOOM ? 16 : zoom >= DETAIL_MIN_ZOOM ? 33 : 66
              if (now - lastRenderedAt < minIntervalMs) return
            }
          } else {
            isDrawnInMapRender = true
          }
          lastRenderedAt = now
          const drawStartedAt = debug.isObserving ? performance.now() : 0
          const frameSeconds = Math.max(0, now - previousFrame) / 1000
          const isResuming = frameSeconds > RESUME_AFTER_SECONDS
          previousFrame = now

          focusIfNeeded(now, zoom)
          if (ping !== null && (ping.id !== filters.selectedId || now > ping.startedAt + PING_MS)) ping = null

          updateCamera()
          const bearing = map.getBearing()
          const prepared = scene.prepareVehicles({
            now,
            frameSeconds,
            isResuming,
            isReducedMotion,
            isDark: isDarkScheme,
            zoom,
            bearing,
            cam,
            view,
            selectedId: filters.selectedId,
            focusId: filters.focusId,
            routeLine: filters.routeLine,
            ping,
            isModeShown,
            vehicles,
            shapes,
            onSelectedExpired: () => showSelected(null)
          })
          if (prepared.missingShapes.length > 0) shapes.queueMissing(prepared.missingShapes)

          let selectedRoute = prepared.selectedRoute
          let selectedColor = prepared.selectedColor
          if (selectedRoute === null && filters.tripRoute !== null) {
            selectedRoute = shapes.get(filters.tripRoute.shape)
            selectedColor = MODE_COLORS[filters.tripRoute.mode] ?? OTHER_COLOR
          }
          fitSelectedRouteIfNeeded(selectedRoute)
          const routeFadeStep = isReducedMotion || isResuming ? 1 : frameSeconds * 1000 / ROUTE_FADE_MS
          if (selectedRoute !== null) {
            const selectedTracked = filters.selectedId !== null ? vehicles.get(filters.selectedId) : undefined
            const routeLength = selectedRoute.distances.length > 0
              ? selectedRoute.distances[selectedRoute.distances.length - 1]!
              : 0
            let splitDistance = 0
            if (
              selectedTracked !== undefined &&
              selectedTracked.motion.shape !== null &&
              selectedTracked.motion.shape === selectedTracked.tracker.shape &&
              Number.isFinite(selectedTracked.motion.distance)
            ) {
              splitDistance = Math.min(routeLength, Math.max(0, selectedTracked.motion.distance))
            } else if (routeStops.size === 0 && passedStops.size > 0) {
              splitDistance = routeLength
            }
            const splitStep = zoom >= 13 ? ROUTE_SPLIT_STEP_DETAIL_METERS : ROUTE_SPLIT_STEP_FAR_METERS
            const isSplitChanged = drawnRouteSplit < 0 ||
              Math.abs(splitDistance - drawnRouteSplit) >= splitStep ||
              (splitDistance === 0 && drawnRouteSplit !== 0) ||
              (splitDistance >= routeLength && drawnRouteSplit < routeLength)
            if (selectedRoute !== drawnRoute || selectedColor !== routeColor || isDarkScheme !== drawnRouteIsDark || isSplitChanged) {
              const routeStartedAt = debug.isObserving ? performance.now() : 0
              drawnRoute = selectedRoute
              routeColor = selectedColor
              drawnRouteIsDark = isDarkScheme
              drawnRouteSplit = splitDistance
              const { passed, remaining } = splitShapeCoordinates(selectedRoute, splitDistance)
              const features: Array<{
                readonly type: "Feature"
                readonly geometry: { readonly type: "LineString"; readonly coordinates: Array<[number, number]> }
                readonly properties: { readonly color: string }
              }> = []
              if (passed.length >= 2) {
                features.push({
                  type: "Feature",
                  geometry: { type: "LineString", coordinates: passed },
                  properties: { color: `rgb(${mutedRouteColor(routeColor, isDarkScheme).join(",")})` }
                })
              }
              if (remaining.length >= 2) {
                features.push({
                  type: "Feature",
                  geometry: { type: "LineString", coordinates: remaining },
                  properties: { color: `rgb(${routeColor.join(",")})` }
                })
              }
              map.getSource<GeoJSONSource>("selected-route")?.setData({
                type: "FeatureCollection",
                features
              })
              if (debug.isObserving) debug.recordRoute(performance.now() - routeStartedAt)
            }
            routeMix = Math.min(1, routeMix + routeFadeStep)
          } else if (routeMix > 0) {
            routeMix = Math.max(0, routeMix - routeFadeStep)
            if (routeMix === 0 && drawnRoute !== null) {
              drawnRoute = null
              drawnRouteSplit = -1
              map.getSource<GeoJSONSource>("selected-route")?.setData({
                type: "FeatureCollection",
                features: []
              })
            }
          } else if (drawnRoute !== null) {
            drawnRoute = null
            drawnRouteSplit = -1
            map.getSource<GeoJSONSource>("selected-route")?.setData({
              type: "FeatureCollection",
              features: []
            })
          }
          const routeOpacity = routeMix * routeMix * (3 - 2 * routeMix)
          if (routeOpacity !== appliedRouteOpacity) {
            appliedRouteOpacity = routeOpacity
            map.setPaintProperty("selected-route-casing", "line-opacity", routeOpacity)
            map.setPaintProperty("selected-route", "line-opacity", routeOpacity)
          }

          scene.renderScene({
            now,
            frameSeconds,
            isResuming,
            isReducedMotion,
            isDark: isDarkScheme,
            zoom,
            bearing,
            cam,
            view,
            selectedId: filters.selectedId,
            routeColor,
            routeLine: filters.routeLine,
            routeStops,
            passedStops,
            routeStopIds,
            passedStopIds,
            ping,
            targetLocation,
            vehicles,
            stops
          })

          if (debug.isObserving) debug.recordDraw(now, performance.now() - drawStartedAt)
          syncCameraAfterRender(now, zoom, isResuming)
        }

        renderFrame = doRender
        let frame = requestAnimationFrame(function draw(now) {
          debug.beginAnimationFrame(now)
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
