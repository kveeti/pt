import type { FeedEntry } from "../feedStatus.ts"
import type { Shape } from "../motion.ts"
import type { Alert, Line, StopPanel } from "../SelectionPanel.ts"

export const OVERVIEW_KIND = 0
export const DETAIL_KIND = 1
export const WIDE_OVERVIEW_KIND = 2
export const DETAIL_STRIDE = 37
export const OVERVIEW_STRIDE = 26
export const METERS_PER_DEGREE = 111_320

export type VehicleStatus = "running" | "offRoute" | "ended"

export interface Vehicle {
  id: string
  mode: string
  route: string
  status: VehicleStatus
  lat: number
  lon: number
  time: number
  speed: number | null
  heading: number | null
  acceleration: number | null
  shape: string | null
  distance: number | null
  stopDistance: number | null
  isDoorOpen: boolean | null
  isAtStop: boolean | null
}

export interface VehicleInfo {
  readonly id: string
  readonly mode: string
  readonly route: string
  readonly shape: string | null
  readonly status: VehicleStatus
}

export interface Stop {
  readonly id: string
  readonly name: string
  readonly code: string
  readonly lon: number
  readonly lat: number
  readonly place: string
  readonly platform?: string
  readonly mode?: "bus" | "tram" | "metro" | "train" | "ferry"
  readonly isDetached?: boolean
  readonly heading?: number
}

export interface Place {
  readonly id: string
  readonly name: string
  readonly lon: number
  readonly lat: number
  readonly isHub: boolean
  readonly expandZoom?: number
  readonly mode?: "bus" | "tram" | "metro" | "train" | "ferry"
  readonly modes?: ReadonlyArray<"bus" | "tram" | "metro" | "train" | "ferry">
}

export interface StopTile {
  readonly stops: ReadonlyArray<Stop>
  readonly places: ReadonlyArray<Place>
}

export interface ServerStopPayload {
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

export interface ServerTripStop {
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

export interface ServerTripPayload {
  readonly route: string
  readonly mode: string
  readonly vehicle: string | null
  readonly shape: string | null
  readonly headsign: string
  readonly isCanceled: boolean
  readonly stops: ReadonlyArray<ServerTripStop>
  readonly alerts: ReadonlyArray<Alert>
}

export type ServerPanel =
  | { readonly kind: "area"; readonly lines: ReadonlyArray<typeof Line.Type> }
  | { readonly kind: "stop"; readonly key: string; readonly value: ServerStopPayload | null }
  | { readonly kind: "trip"; readonly key: string; readonly value: ServerTripPayload | null }

export interface VehicleInfoMessage {
  readonly vehicles: ReadonlyArray<readonly [number, string, string, string, string | null, string | null, VehicleStatus]>
}

export interface ListedAlert extends Alert {
  readonly bounds: readonly [number, number, number, number]
}

export type LiveMessage =
  | VehicleInfoMessage
  | { readonly alerts: ReadonlyArray<ListedAlert> }
  | { readonly feeds: ReadonlyArray<FeedEntry> }
  | { readonly panel: ServerPanel; readonly now: number }

export interface Circle {
  readonly lon: number
  readonly lat: number
  readonly radius: number
}

export const finiteOrNull = (value: number): number | null => Number.isFinite(value) ? value : null

export const unzigzag = (z: number) => z % 2 === 1 ? -(Math.floor(z / 2) + 1) : Math.floor(z / 2)

export const decodeDeltaShape = (bytes: Uint8Array, start: number, end: number): Shape => {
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

export const decodeDetailVehicleInto = (
  view: DataView,
  bytes: Uint8Array,
  offset: number,
  info: VehicleInfo,
  out: Vehicle
): Vehicle => {
  const flags = bytes[offset + 4]!
  out.id = info.id
  out.mode = info.mode
  out.route = info.route
  out.status = info.status
  out.shape = info.shape
  out.lat = view.getInt32(offset + 5, true) / 1e7
  out.lon = view.getInt32(offset + 9, true) / 1e7
  out.time = view.getUint32(offset + 13, true)
  out.speed = finiteOrNull(view.getFloat32(offset + 17, true))
  out.heading = finiteOrNull(view.getFloat32(offset + 21, true))
  out.acceleration = finiteOrNull(view.getFloat32(offset + 25, true))
  out.distance = finiteOrNull(view.getFloat32(offset + 29, true))
  out.stopDistance = finiteOrNull(view.getFloat32(offset + 33, true))
  out.isDoorOpen = flags & 1 ? (flags & 2) !== 0 : null
  out.isAtStop = flags & 4 ? (flags & 8) !== 0 : null
  return out
}

export const decodeDetailVehicle = (
  view: DataView,
  bytes: Uint8Array,
  offset: number,
  info: VehicleInfo
): Vehicle => {
  const flags = bytes[offset + 4]!
  return {
    id: info.id,
    mode: info.mode,
    route: info.route,
    status: info.status,
    shape: info.shape,
    lat: view.getInt32(offset + 5, true) / 1e7,
    lon: view.getInt32(offset + 9, true) / 1e7,
    time: view.getUint32(offset + 13, true),
    speed: finiteOrNull(view.getFloat32(offset + 17, true)),
    heading: finiteOrNull(view.getFloat32(offset + 21, true)),
    acceleration: finiteOrNull(view.getFloat32(offset + 25, true)),
    distance: finiteOrNull(view.getFloat32(offset + 29, true)),
    stopDistance: finiteOrNull(view.getFloat32(offset + 33, true)),
    isDoorOpen: flags & 1 ? (flags & 2) !== 0 : null,
    isAtStop: flags & 4 ? (flags & 8) !== 0 : null
  }
}

export const decodeOverviewVehicleInto = (
  view: DataView,
  offset: number,
  info: VehicleInfo,
  out: Vehicle
): Vehicle => {
  out.id = info.id
  out.mode = info.mode
  out.route = info.route
  out.status = info.status
  out.shape = info.shape
  out.lat = view.getInt32(offset + 4, true) / 1e7
  out.lon = view.getInt32(offset + 8, true) / 1e7
  out.time = view.getUint32(offset + 12, true)
  out.distance = finiteOrNull(view.getFloat32(offset + 16, true))
  out.speed = finiteOrNull(view.getFloat32(offset + 20, true))
  const rawHeading = view.getUint16(offset + 24, true)
  out.heading = rawHeading >= 3600 ? null : rawHeading / 10
  out.acceleration = null
  out.stopDistance = null
  out.isDoorOpen = null
  out.isAtStop = null
  return out
}

export const decodeOverviewVehicle = (
  view: DataView,
  offset: number,
  info: VehicleInfo
): Vehicle => {
  const rawHeading = view.getUint16(offset + 24, true)
  return {
    id: info.id,
    mode: info.mode,
    route: info.route,
    status: info.status,
    shape: info.shape,
    lat: view.getInt32(offset + 4, true) / 1e7,
    lon: view.getInt32(offset + 8, true) / 1e7,
    time: view.getUint32(offset + 12, true),
    distance: finiteOrNull(view.getFloat32(offset + 16, true)),
    speed: finiteOrNull(view.getFloat32(offset + 20, true)),
    heading: rawHeading >= 3600 ? null : rawHeading / 10,
    acceleration: null,
    stopDistance: null,
    isDoorOpen: null,
    isAtStop: null
  }
}
