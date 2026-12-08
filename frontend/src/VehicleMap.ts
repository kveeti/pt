import { LayerExtension } from "@deck.gl/core"
import { MapboxOverlay } from "@deck.gl/mapbox"
import { IconLayer, TextLayer } from "@deck.gl/layers"
import { Mount } from "@effect/ui"
import { Effect, Option, Queue, Schedule, Schema, Stream } from "effect"
import maplibregl, { type ExpressionSpecification, type GeoJSONSource } from "maplibre-gl"
import { MAX_PREDICT_MS, type Motion, planFor, type Report, step, toReport } from "./motion.ts"

export const City = Schema.Literals(["hsl", "oulu"])
export type City = typeof City.Type

export const Mode = Schema.Literals(["bus", "tram", "metro", "train", "ferry"])
export type Mode = typeof Mode.Type

export const SelectedVehicle = Schema.Struct({
  id: Schema.String,
  route: Schema.String,
  mode: Schema.String,
  speed: Schema.NullOr(Schema.Number)
})
export type SelectedVehicle = typeof SelectedVehicle.Type

export type MapEvent =
  | { readonly _tag: "TappedStop"; readonly id: string }
  | { readonly _tag: "TappedVehicle"; readonly id: string }
  | { readonly _tag: "TappedNothing" }
  | { readonly _tag: "ChangedVehicle"; readonly vehicle: SelectedVehicle }

const Vehicle = Schema.Struct({
  id: Schema.String,
  city: Schema.String,
  mode: Schema.String,
  route: Schema.String,
  lat: Schema.Number,
  lon: Schema.Number,
  time: Schema.Number,
  speed: Schema.NullOr(Schema.Number),
  heading: Schema.NullOr(Schema.Number),
  acceleration: Schema.NullOr(Schema.Number),
  shape: Schema.NullOr(Schema.String),
  distance: Schema.NullOr(Schema.Number),
  isDoorOpen: Schema.NullOr(Schema.Boolean),
  isAtStop: Schema.NullOr(Schema.Boolean)
})
type Vehicle = typeof Vehicle.Type

const Shape = Schema.Struct({
  coordinates: Schema.Array(Schema.Tuple([Schema.Number, Schema.Number])),
  distances: Schema.Array(Schema.Number)
})
type Shape = typeof Shape.Type

const Stop = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  code: Schema.String,
  lon: Schema.Number,
  lat: Schema.Number
})
type Stop = typeof Stop.Type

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
  clockOffset: number
  motion: Motion
  ring: number
  seenAt: number
}

interface TrackedStop extends Sliding {
  readonly stop: Stop
}

type Placement = {
  readonly id: string
  readonly text: string
  readonly x: number
  readonly y: number
  readonly halfWidth: number
  readonly halfHeight: number
} & (
  | { readonly kind: "vehicle"; readonly item: TrackedVehicle }
  | { readonly kind: "stop"; readonly item: TrackedStop }
)

interface Marker {
  readonly key: string
  readonly text: string
  readonly position: [number, number]
  readonly color: [number, number, number]
  readonly ringWidth: number
  readonly offset: [number, number]
}

interface StopLabel {
  readonly key: string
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

const WEBTRANSPORT_PORT = 4433
const FORGET_AFTER_MS = 5000
const KMH_PER_METERS_PER_SECOND = 3.6
const RESUME_AFTER_SECONDS = 0.5
const LABEL_MIN_ZOOM = 13
const STOP_MIN_ZOOM = 14
const STOP_NAME_MIN_ZOOM = 15
const FOCUS_MIN_ZOOM = 15
const STOP_RADIUS = 5
const STOP_FONT_SIZE = 10
const STOP_PADDING_X = 5
const STOP_PADDING_Y = 3
const STOP_NAME_SIZE = 14
const STOP_NAME_GAP_PIXELS = 2
const STOP_BORDER_WIDTH = 1.5
const ROUTE_STOP_BORDER_WIDTH = 3
const PASSED_STOP_BORDER_WIDTH = 2
const WHITE: [number, number, number] = [255, 255, 255]
const STOP_TEXT_COLOR: [number, number, number] = [51, 51, 51]
const STOP_BORDER_COLOR: [number, number, number] = [80, 80, 80]
const PASSED_STOP_COLOR: [number, number, number] = [170, 170, 170]
const SELECTED_STOP_COLOR: [number, number, number] = [34, 34, 34]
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
const OTHER_COLOR: [number, number, number] = [102, 102, 102]

const speedKmh = (vehicle: Vehicle) =>
  vehicle.speed === null ? null : Math.round(vehicle.speed * KMH_PER_METERS_PER_SECOND)

const decodeDatagram = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Vehicle)))

const decodeShape = Schema.decodeUnknownOption(Shape)

const decodeStops = Schema.decodeUnknownEffect(Schema.Array(Stop))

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

const dotRadius = (zoom: number) => Math.min(12, Math.max(4, 4 + (zoom - 10) * 2))

const vehicleUpdates = Stream.unwrap(
  Effect.gen(function*() {
    const certificateHash = yield* Effect.tryPromise(() =>
      fetch("/api/cert-hash").then((response) => response.json() as Promise<Array<number>>)
    )
    const transport = yield* Effect.acquireRelease(
      Effect.sync(() =>
        new WebTransport(`https://${location.hostname}:${WEBTRANSPORT_PORT}`, {
          serverCertificateHashes: [{ algorithm: "sha-256", value: new Uint8Array(certificateHash) }]
        })
      ),
      (transport) => Effect.sync(() => transport.close())
    )
    yield* Effect.tryPromise(() => transport.ready)

    return Stream.fromReadableStream({
      evaluate: () => transport.datagrams.readable as ReadableStream<Uint8Array>,
      onError: (error) => error
    })
  })
).pipe(
  Stream.map((bytes) => Option.getOrElse(decodeDatagram(new TextDecoder().decode(bytes)), () => [])),
  Stream.retry(Schedule.spaced("2 seconds"))
)

export const ShowVehicles = Mount.makeStream(
  "ShowVehicles",
  {
    args: {
      cities: Schema.Array(City),
      modes: Schema.Array(Mode),
      selectedId: Schema.NullOr(Schema.String),
      focusId: Schema.NullOr(Schema.String),
      tripRoute: Schema.NullOr(Schema.Struct({ shape: Schema.String, mode: Schema.String })),
      routeStopIds: Schema.Array(Schema.String),
      passedStopIds: Schema.Array(Schema.String)
    }
  },
  (node: HTMLElement, args, changes) =>
    Stream.callback<MapEvent>(Effect.fnUntraced(function*(queue) {
      const map = yield* Effect.acquireRelease(
        Effect.sync(() =>
          new maplibregl.Map({
            container: node,
            style: "https://tiles.openfreemap.org/styles/liberty",
            center: [25.47, 65.01],
            zoom: 11
          })
        ),
        (map) => Effect.sync(() => map.remove())
      )
      yield* Effect.callback<void>((resume) => {
        map.once("load", () => resume(Effect.void))
      })

      for (const layer of map.getStyle().layers) {
        if (layer.type !== "symbol" || layer["source-layer"] !== "poi") continue
        map.setFilter(layer.id, [
          "all",
          (layer.filter ?? true) as ExpressionSpecification,
          ["!", ["match", ["get", "subclass"], TILE_STOP_KINDS, true, false]]
        ])
      }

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

      let filters = args
      let routeStops = new Set(args.routeStopIds)
      let passedStops = new Set(args.passedStopIds)
      let stopsVersion = 0
      let focusedId: string | null = null
      const vehicles = new Map<string, TrackedVehicle>()
      const shapes = new Map<string, Shape | null>()
      let trackedStops: Array<TrackedStop> = []
      const stopsById = new Map<string, Stop>()

      let shownVehicle: SelectedVehicle | null = null
      const showSelected = (vehicle: Vehicle) => {
        const speed = speedKmh(vehicle)
        const isShown = shownVehicle?.id === vehicle.id && shownVehicle.route === vehicle.route &&
          shownVehicle.mode === vehicle.mode && shownVehicle.speed === speed
        if (isShown) return
        shownVehicle = { id: vehicle.id, route: vehicle.route, mode: vehicle.mode, speed }
        Queue.offerUnsafe(queue, { _tag: "ChangedVehicle", vehicle: shownVehicle })
      }

      const loadShapes = (keys: ReadonlyArray<string>) =>
        Effect.forEach(
          keys,
          (key) =>
            Effect.tryPromise(() => fetch(`/api/shapes/${encodeURIComponent(key)}`).then((response) => response.json())).pipe(
              Effect.map((json) => Option.getOrNull(decodeShape(json))),
              Effect.tap((shape) => Effect.sync(() => shapes.set(key, shape))),
              Effect.ignore
            ),
          { concurrency: 6, discard: true }
        ).pipe(Effect.forkScoped)

      yield* Stream.runForEach(changes, (latest) =>
        Effect.suspend(() => {
          filters = latest
          routeStops = new Set(latest.routeStopIds)
          passedStops = new Set(latest.passedStopIds)
          stopsVersion++
          const selected = latest.selectedId === null ? undefined : vehicles.get(latest.selectedId)
          if (selected !== undefined) showSelected(selected.vehicle)
          const tripShape = latest.tripRoute?.shape
          if (tripShape === undefined || shapes.has(tripShape)) return Effect.void
          shapes.set(tripShape, null)
          return loadShapes([tripShape])
        })).pipe(Effect.forkScoped)
      yield* Effect.tryPromise(() => fetch("/api/stops").then((response) => response.json())).pipe(
        Effect.flatMap(decodeStops),
        Effect.retry(Schedule.spaced("2 seconds")),
        Effect.tap((stops) =>
          Effect.sync(() => {
            trackedStops = stops.map((stop) => ({ stop, offset: [0, 0], bundleKey: "", bundleIndex: 0, slideFrom: [0, 0], slideStartedAt: 0 }))
            for (const stop of stops) stopsById.set(stop.id, stop)
            stopsVersion++
          })
        ),
        Effect.forkScoped
      )

      yield* Stream.runForEach(vehicleUpdates, (updates) =>
        Effect.suspend(() => {
          const now = performance.now()
          const missingShapes: Array<string> = []

          for (const vehicle of updates) {
            if (vehicle.id === filters.selectedId) showSelected(vehicle)

            if (vehicle.shape !== null && !shapes.has(vehicle.shape)) {
              shapes.set(vehicle.shape, null)
              missingShapes.push(vehicle.shape)
            }

            const tracked = vehicles.get(vehicle.id)
            if (tracked === undefined) {
              const report = toReport(vehicle, undefined)
              vehicles.set(vehicle.id, {
                vehicle,
                report,
                clockOffset: now - report.time,
                motion: {
                  lon: report.lon,
                  lat: report.lat,
                  shape: null,
                  distance: 0,
                  heldDistance: null,
                  heading: null
                },
                ring: 0,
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

            const isNewReport = vehicle.time * 1000 > tracked.report.time
            if (!isNewReport) continue

            tracked.report = toReport(vehicle, tracked.report)
            tracked.clockOffset = Math.min(tracked.clockOffset, now - tracked.report.time)
          }

          return loadShapes(missingShapes)
        })).pipe(Effect.forkScoped)

      const shapeOf = (report: Report) => report.shape === null ? null : shapes.get(report.shape) ?? null
      let drawnVehicles: Array<Vehicle> = []
      let drawnStops: Array<Stop> = []
      let drawnRoute: Shape | null = null
      let routeColor = OTHER_COLOR
      let linkedPairs = new Set<string>()
      let stopPlacements: Array<Placement> = []
      let stopPlacementsKey = ""
      let vehicleData: ReadonlyArray<Marker> = []
      let stopData: ReadonlyArray<StopMarker> = []
      let labelData: ReadonlyArray<StopLabel> = []
      let frameNumber = 0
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
        const pickedVehicle = overlay.pickObject({ x, y, radius: TAP_RADIUS_PIXELS, layerIds: ["vehicle-markers"] })
        const vehicle = pickedVehicle === null ? undefined : drawnVehicles[pickedVehicle.index]
        if (vehicle !== undefined) {
          Queue.offerUnsafe(queue, { _tag: "TappedVehicle", id: vehicle.id })
          return
        }
        const pickedStop = overlay.pickObject({ x, y, radius: TAP_RADIUS_PIXELS, layerIds: ["stop-markers"] })
        const stop = pickedStop === null ? undefined : drawnStops[pickedStop.index]
        if (stop !== undefined) {
          Queue.offerUnsafe(queue, { _tag: "TappedStop", id: stop.id })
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
            const focusedStop = stopsById.get(filters.focusId)
            const center: [number, number] | null = focusedVehicle !== undefined
              ? [focusedVehicle.motion.lon, focusedVehicle.motion.lat]
              : focusedStop !== undefined
              ? [focusedStop.lon, focusedStop.lat]
              : null
            if (center !== null) {
              focusedId = filters.focusId
              map.easeTo({ center, zoom: Math.max(zoom, FOCUS_MIN_ZOOM) })
            }
          }
          const bounds = map.getBounds()
          const bearing = map.getBearing()
          const isShowingLabels = zoom >= LABEL_MIN_ZOOM
          const padding: [number, number] = isShowingLabels
            ? [PILL_PADDING_X, PILL_PADDING_Y]
            : [dotRadius(zoom), dotRadius(zoom)]
          const halfHeight = isShowingLabels ? PILL_FONT_SIZE / 2 + PILL_PADDING_Y : dotRadius(zoom)
          const arrowPositions = new Float64Array(vehicles.size * 2)
          const arrowOffsets = new Float32Array(vehicles.size * 2)
          const arrowColors = new Uint8Array(vehicles.size * 3)
          const arrowAngles = new Float32Array(vehicles.size)
          let arrowCount = 0
          const vehiclePlacements: Array<Placement> = []
          const dots: Array<Placement> = []
          let selectedRoute: Shape | null = null
          let selectedColor = OTHER_COLOR

          for (const [id, tracked] of vehicles) {
            if (now - tracked.seenAt > FORGET_AFTER_MS) {
              vehicles.delete(id)
              continue
            }

            const { report, motion } = tracked
            const shape = shapeOf(report)
            const plan = planFor(report)
            const predictMs = Math.min(MAX_PREDICT_MS, Math.max(0, now - tracked.clockOffset - report.time))
            step(motion, report, shape, plan, { predictMs, frameSeconds, isResuming })
            const ringTarget = plan.kind === "stopped" && plan.isAtStop ? 1 : 0
            tracked.ring += (ringTarget - tracked.ring) * (1 - Math.exp(-frameSeconds / RING_FADE_SECONDS))

            const { city, mode, route } = tracked.vehicle
            const isFilteredOut = !filters.cities.includes(city as City) || !filters.modes.includes(mode as Mode)
            if (isFilteredOut) continue

            if (id === filters.selectedId) {
              selectedRoute = shape
              selectedColor = MODE_COLORS[mode] ?? OTHER_COLOR
            }

            const { lon, lat } = motion
            if (isShowingLabels && !bounds.contains([lon, lat])) continue

            const text = isShowingLabels ? route : ""
            const placement = { kind: "vehicle" as const, id: `vehicle:${id}`, item: tracked, text, halfHeight }
            const halfWidth = Math.max(halfHeight, textWidth(text) / 2 + padding[0])
            if (isShowingLabels) {
              const point = map.project([lon, lat])
              vehiclePlacements.push({ ...placement, x: point.x, y: point.y, halfWidth })
            } else {
              dots.push({ ...placement, x: 0, y: 0, halfWidth })
            }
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
          const placementsKey = [center.lng, center.lat, zoom, bearing, map.getPitch(), canvas.width, canvas.height, stopsVersion].join(" ")
          if (placementsKey !== stopPlacementsKey) {
            stopPlacementsKey = placementsKey
            stopPlacements = []
            for (const tracked of trackedStops) {
              const { id, code, lon, lat } = tracked.stop
              const isShown = isShowingAllStops || routeStops.has(id) || passedStops.has(id) || id === filters.selectedId
              if (!isShown || !bounds.contains([lon, lat])) continue
              const text = isShowingStopCodes ? code : ""
              const point = map.project([lon, lat])
              stopPlacements.push({
                kind: "stop",
                id: `stop:${id}`,
                item: tracked,
                text,
                x: point.x,
                y: point.y,
                halfWidth: Math.max(stopHalfHeight, textWidth(text) * STOP_FONT_SIZE / PILL_FONT_SIZE / 2 + stopPadding[0]),
                halfHeight: stopHalfHeight
              })
            }
          }

          const bundledStops = isShowingStopCodes ? stopPlacements : []
          const stopDots = isShowingStopCodes ? [] : stopPlacements
          const { groups, linked } = groupOverlapping([...vehiclePlacements, ...bundledStops], linkedPairs)
          linkedPairs = linked
          const markers: Array<Marker> = []
          const drawn: Array<Vehicle> = []
          let selectedMarker: Marker | null = null
          const stopMarkers: Array<StopMarker> = []
          const drawnStopList: Array<Stop> = []
          const stopLabels: Array<StopLabel> = []
          const labelBoxes: Array<{ left: number; right: number; top: number; bottom: number }> = []

          for (const group of arrangeBundles([...groups, ...[...dots, ...stopDots].map((dot) => [dot])], now, isResuming)) {
            for (const placement of group) {
              if (placement.kind === "stop") {
                const { stop, offset } = placement.item
                const isSelected = stop.id === filters.selectedId
                const isOnRoute = routeStops.has(stop.id)
                const isPassed = passedStops.has(stop.id)
                stopMarkers.push({
                  key: `${stop.id} ${placement.text}`,
                  text: placement.text,
                  position: [stop.lon, stop.lat],
                  offset: [offset[0], offset[1]],
                  textColor: isSelected ? WHITE : STOP_TEXT_COLOR,
                  fillColor: isSelected ? SELECTED_STOP_COLOR : WHITE,
                  borderColor: isSelected ? WHITE : isOnRoute ? routeColor : isPassed ? PASSED_STOP_COLOR : STOP_BORDER_COLOR,
                  borderWidth: isOnRoute ? ROUTE_STOP_BORDER_WIDTH : isPassed ? PASSED_STOP_BORDER_WIDTH : STOP_BORDER_WIDTH
                })
                drawnStopList.push(stop)
                continue
              }

              const tracked = placement.item
              const { lon, lat, heading } = tracked.motion
              const marker: Marker = {
                key: `${tracked.vehicle.id} ${placement.text}`,
                text: placement.text,
                position: [lon, lat],
                color: MODE_COLORS[tracked.vehicle.mode] ?? OTHER_COLOR,
                ringWidth: RING_WIDTH + (AT_STOP_RING_WIDTH - RING_WIDTH) * tracked.ring,
                offset: [tracked.offset[0], tracked.offset[1]]
              }
              markers.push(marker)
              drawn.push(tracked.vehicle)
              if (tracked.vehicle.id === filters.selectedId) selectedMarker = marker

              if (heading !== null) {
                const angle = (heading - bearing) * Math.PI / 180
                const east = Math.sin(angle)
                const north = Math.cos(angle)
                const straight = placement.halfWidth - halfHeight
                const sideReach = halfHeight / Math.abs(north)
                const reach = sideReach * Math.abs(east) <= straight
                  ? sideReach
                  : straight * Math.abs(east) + Math.sqrt(halfHeight ** 2 - (straight * north) ** 2)
                arrowPositions[arrowCount * 2] = lon
                arrowPositions[arrowCount * 2 + 1] = lat
                arrowOffsets[arrowCount * 2] = marker.offset[0] + east * (reach - ARROW_OVERLAP_PIXELS)
                arrowOffsets[arrowCount * 2 + 1] = marker.offset[1] - north * (reach - ARROW_OVERLAP_PIXELS)
                arrowColors.set(marker.color, arrowCount * 3)
                arrowAngles[arrowCount] = bearing - heading
                arrowCount++
              }
            }

            const stops = group.flatMap((placement) => placement.kind === "stop" ? [placement] : [])
            const first = stops[0]
            if (!isShowingStopCodes || first === undefined) continue
            const left = Math.min(...group.map(({ x, item, halfWidth }) => x + item.offset[0] - halfWidth))
            const right = Math.max(...group.map(({ x, item, halfWidth }) => x + item.offset[0] + halfWidth))
            const top = Math.max(...group.map(({ y, item, halfHeight }) => y + item.offset[1] + halfHeight)) + STOP_NAME_GAP_PIXELS
            const text = [...new Set(stops.map(({ item }) => item.stop.name))].join(" · ")
            const halfWidth = textWidth(text) * STOP_NAME_SIZE / PILL_FONT_SIZE / 2
            const box = { left: (left + right) / 2 - halfWidth, right: (left + right) / 2 + halfWidth, top, bottom: top + STOP_NAME_SIZE }
            const isColliding = labelBoxes.some((other) =>
              box.left < other.right && other.left < box.right && box.top < other.bottom && other.top < box.bottom
            )
            if (isColliding) continue
            labelBoxes.push(box)
            stopLabels.push({
              key: `${first.item.stop.id} ${text}`,
              text,
              position: [first.item.stop.lon, first.item.stop.lat],
              offset: [(left + right) / 2 - first.x, top - first.y]
            })
          }

          drawnVehicles = drawn
          drawnStops = drawnStopList
          vehicleData = isSameKeys(vehicleData, markers) ? vehicleData : markers
          stopData = isSameKeys(stopData, stopMarkers) ? stopData : stopMarkers
          labelData = isSameKeys(labelData, stopLabels) ? labelData : stopLabels
          const stopStyle = `${stopsVersion} ${routeColor.join(",")}`
          const font = {
            fontFamily: "system-ui, sans-serif",
            fontWeight: 600,
            fontSettings: { sdf: true }
          }

          overlay.setProps({
            layers: [
              new TextLayer<StopLabel>({
                ...font,
                id: "stop-names",
                data: labelData,
                parameters: ON_TOP,
                getPosition: (_, { index }) => stopLabels[index]!.position,
                getPixelOffset: (_, { index }) => stopLabels[index]!.offset,
                getText: (label) => label.text,
                getSize: STOP_NAME_SIZE,
                getAlignmentBaseline: "top",
                characterSet: "auto",
                fontWeight: 500,
                fontSettings: { sdf: true, buffer: 10, smoothing: 0.2 },
                getColor: STOP_TEXT_COLOR,
                outlineWidth: 8,
                outlineColor: [255, 255, 255, 255],
                updateTriggers: { getPixelOffset: frameNumber }
              }),
              new TextLayer<StopMarker>({
                ...font,
                id: "stop-markers",
                data: stopData,
                parameters: ON_TOP,
                pickable: true,
                getPosition: (_, { index }) => stopMarkers[index]!.position,
                getPixelOffset: (_, { index }) => stopMarkers[index]!.offset,
                getText: (marker) => marker.text,
                getSize: STOP_FONT_SIZE,
                getColor: (_, { index }) => stopMarkers[index]!.textColor,
                background: true,
                backgroundBorderRadius: stopHalfHeight,
                backgroundPadding: stopPadding,
                getBackgroundColor: (_, { index }) => stopMarkers[index]!.fillColor,
                getBorderColor: (_, { index }) => stopMarkers[index]!.borderColor,
                getBorderWidth: (_, { index }) => stopMarkers[index]!.borderWidth,
                updateTriggers: {
                  getPixelOffset: frameNumber,
                  getColor: stopStyle,
                  getBackgroundColor: stopStyle,
                  getBorderColor: stopStyle,
                  getBorderWidth: stopStyle
                }
              }),
              new TextLayer<Marker>({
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
              }),
              new IconLayer({
                id: "vehicle-arrows",
                parameters: ON_TOP,
                data: {
                  length: arrowCount,
                  attributes: {
                    getPosition: { value: arrowPositions, size: 2 },
                    getPixelOffset: { value: arrowOffsets, size: 2 },
                    getColor: { value: arrowColors, size: 3, normalized: true },
                    getAngle: { value: arrowAngles, size: 1 }
                  }
                },
                iconAtlas: ARROW_ICON,
                iconMapping: { arrow: { x: 0, y: 0, width: 64, height: 32, anchorY: 32, mask: true } },
                getIcon: () => "arrow",
                sizeUnits: "pixels",
                getSize: halfHeight * ARROW_LENGTH_RATIO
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
                getColor: [255, 255, 255],
                background: true,
                backgroundBorderRadius: halfHeight + SELECTED_HALO_PIXELS,
                backgroundPadding: padding,
                getBackgroundColor: (marker) => marker.color,
                getBorderColor: [255, 255, 255],
                getBorderWidth: (_, { index }) => markers[index]!.ringWidth,
                updateTriggers: {
                  getPosition: frameNumber,
                  getPixelOffset: frameNumber,
                  getBorderWidth: frameNumber
                }
              })
            ]
          })

          frame = requestAnimationFrame(draw)
        })
        return Effect.sync(() => cancelAnimationFrame(frame))
      }).pipe(Effect.forkScoped)
    }))
)
