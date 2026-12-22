import { type Placed, unplaced } from "./layout.ts"
import {
  decodeDetailVehicle,
  decodeDetailVehicleInto,
  decodeOverviewVehicle,
  decodeOverviewVehicleInto,
  DETAIL_KIND,
  DETAIL_STRIDE,
  OVERVIEW_KIND,
  OVERVIEW_STRIDE,
  type Vehicle,
  type VehicleInfo,
  type VehicleInfoMessage,
  WIDE_OVERVIEW_KIND
} from "./protocol.ts"
import { createMotion, createTracker, type Motion, type Tracker, updateTracker } from "../motion.ts"

export const FORGET_AFTER_MS = 30_000
export const METRO_FORGET_AFTER_MS = 30_000
export const TRAIN_FORGET_AFTER_MS = 90_000
export const WIDE_FORGET_AFTER_MS = 40_000
export const DETAIL_HOLD_MS = 3000
export const PENDING_DETAIL_TTL_MS = 3000
export const MAX_PENDING_DETAILS = 256
const CLOCK_OFFSET_UPWARD_BLEND = 0.05

export interface TrackedVehicle extends Placed {
  number: number
  vehicle: Vehicle
  tracker: Tracker
  detailAt: number
  clockOffset: number
  motion: Motion
  ring: number
  select: number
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

export interface BinaryPacketSummary {
  readonly kind: number
  readonly recordCount: number
}

const forgetAfterForMode = (mode: string, baseMs: number): number =>
  mode === "train" ? TRAIN_FORGET_AFTER_MS : mode === "metro" ? METRO_FORGET_AFTER_MS : baseMs

const updateClockOffset = (current: number, sampleOffset: number): number =>
  sampleOffset <= current ? sampleOffset : current + (sampleOffset - current) * CLOCK_OFFSET_UPWARD_BLEND

const createTrackedVehicle = (
  number: number,
  vehicle: Vehicle,
  detailAt: number,
  now: number,
  forgetAfterMs: number,
  initialPillHalfW: number
): TrackedVehicle => {
  const tracker = createTracker(vehicle, now)
  return {
    number,
    vehicle,
    tracker,
    detailAt,
    clockOffset: now - vehicle.time * 1000,
    isAway: true,
    motion: createMotion(tracker.lon, tracker.lat),
    ring: 0,
    select: 0,
    pill: -1,
    pillEase: 0,
    shown: 0,
    seenAt: now,
    forgetAfterMs,
    wx: 0,
    wy: 0,
    wxLon: NaN,
    wyLat: NaN,
    cachedRoute: "",
    cachedPillHalfW: initialPillHalfW,
    ...unplaced()
  }
}

export class VehicleStore {
  readonly byId = new Map<string, TrackedVehicle>()
  readonly list: Array<TrackedVehicle> = []
  readonly infos = new Map<number, VehicleInfo>()
  readonly pendingDetails = new Map<number, { readonly bytes: Uint8Array; readonly receivedAt: number }>()
  private readonly initialPillHalfW: number
  private readonly onVehicleUpdated: ((vehicle: Vehicle) => void) | undefined

  constructor(initialPillHalfW: number, onVehicleUpdated?: (vehicle: Vehicle) => void) {
    this.initialPillHalfW = initialPillHalfW
    this.onVehicleUpdated = onVehicleUpdated
  }

  get(id: string): TrackedVehicle | undefined {
    return this.byId.get(id)
  }

  has(id: string): boolean {
    return this.byId.has(id)
  }

  get size(): number {
    return this.byId.size
  }

  get knownCount(): number {
    return this.infos.size
  }

  resetSession() {
    this.infos.clear()
    this.pendingDetails.clear()
  }

  learnInfos(entries: VehicleInfoMessage["vehicles"], now: number) {
    for (const [number, id, mode, route, shape, _trip, status] of entries) {
      const info: VehicleInfo = { id, mode, route, shape, status }
      this.infos.set(number, info)
      const existing = this.byId.get(id)
      if (existing !== undefined) {
        existing.number = number
        existing.vehicle.mode = mode
        existing.vehicle.route = route
        existing.vehicle.shape = shape
        existing.vehicle.status = status
        this.onVehicleUpdated?.(existing.vehicle)
      }
      const pending = this.pendingDetails.get(number)
      if (pending !== undefined) {
        this.pendingDetails.delete(number)
        if (now - pending.receivedAt <= PENDING_DETAIL_TTL_MS) {
          const dv = new DataView(pending.bytes.buffer, pending.bytes.byteOffset, pending.bytes.byteLength)
          this.applyDetailRecord(dv, pending.bytes, 0, number, info, FORGET_AFTER_MS, now)
        }
      }
    }
  }

  ingestBinary(bytes: Uint8Array, now: number): BinaryPacketSummary | null {
    const size = bytes.byteLength
    if (size <= 1) return null
    const dv = new DataView(bytes.buffer, bytes.byteOffset, size)
    const kind = bytes[0]!
    if (kind !== DETAIL_KIND && kind !== OVERVIEW_KIND && kind !== WIDE_OVERVIEW_KIND) return null
    const isDetail = kind === DETAIL_KIND
    const stride = isDetail ? DETAIL_STRIDE : OVERVIEW_STRIDE
    const forgetAfterMs = kind === WIDE_OVERVIEW_KIND ? WIDE_FORGET_AFTER_MS : FORGET_AFTER_MS
    let offset = 1
    let recordCount = 0

    while (offset + stride <= size) {
      const number = dv.getUint32(offset, true)
      const info = this.infos.get(number)
      if (isDetail) {
        if (info === undefined) {
          this.bufferPendingDetail(number, bytes, offset, now)
          offset += DETAIL_STRIDE
          continue
        }
        recordCount++
        this.applyDetailRecord(dv, bytes, offset, number, info, forgetAfterMs, now)
        offset += DETAIL_STRIDE
        continue
      }

      if (info === undefined) {
        offset += OVERVIEW_STRIDE
        continue
      }
      recordCount++
      this.applyOverviewRecord(dv, offset, number, info, forgetAfterMs, now)
      offset += OVERVIEW_STRIDE
    }

    return { kind, recordCount }
  }

  expire(now: number, onExpired?: (vehicle: TrackedVehicle) => void) {
    let kept = 0
    for (let i = 0; i < this.list.length; i++) {
      const tracked = this.list[i]!
      if (now - tracked.seenAt > tracked.forgetAfterMs) {
        this.byId.delete(tracked.vehicle.id)
        onExpired?.(tracked)
        continue
      }
      this.list[kept++] = tracked
    }
    if (kept < this.list.length) this.list.length = kept
  }

  private bufferPendingDetail(number: number, bytes: Uint8Array, offset: number, now: number) {
    if (this.pendingDetails.size >= MAX_PENDING_DETAILS) {
      for (const [key, entry] of this.pendingDetails) {
        if (now - entry.receivedAt > PENDING_DETAIL_TTL_MS || this.pendingDetails.size >= MAX_PENDING_DETAILS) {
          this.pendingDetails.delete(key)
          if (this.pendingDetails.size < MAX_PENDING_DETAILS) break
        }
      }
    }
    this.pendingDetails.set(number, {
      bytes: bytes.slice(offset, offset + DETAIL_STRIDE),
      receivedAt: now
    })
  }

  private applyDetailRecord(
    dv: DataView,
    bytes: Uint8Array,
    offset: number,
    number: number,
    info: VehicleInfo,
    forgetAfterMs: number,
    now: number
  ) {
    const vehicleForgetMs = forgetAfterForMode(info.mode, forgetAfterMs)
    const tracked = this.byId.get(info.id)
    if (tracked === undefined) {
      const vehicle = decodeDetailVehicle(dv, bytes, offset, info)
      const added = createTrackedVehicle(number, vehicle, now, now, vehicleForgetMs, this.initialPillHalfW)
      this.byId.set(info.id, added)
      this.list.push(added)
      this.onVehicleUpdated?.(vehicle)
      return
    }
    const packetTimeMs = dv.getUint32(offset + 13, true) * 1000
    tracked.seenAt = now
    tracked.forgetAfterMs = vehicleForgetMs
    tracked.detailAt = now
    if (packetTimeMs < tracked.tracker.seenAt) return
    tracked.number = number
    const vehicle = decodeDetailVehicleInto(dv, bytes, offset, info, tracked.vehicle)
    tracked.tracker = updateTracker(tracked.tracker, vehicle, now)
    tracked.clockOffset = updateClockOffset(tracked.clockOffset, now - packetTimeMs)
    this.onVehicleUpdated?.(vehicle)
  }

  private applyOverviewRecord(
    dv: DataView,
    offset: number,
    number: number,
    info: VehicleInfo,
    forgetAfterMs: number,
    now: number
  ) {
    const vehicleForgetMs = forgetAfterForMode(info.mode, forgetAfterMs)
    const time = dv.getUint32(offset + 12, true)
    const tracked = this.byId.get(info.id)
    if (tracked !== undefined) {
      const packetTimeMs = time * 1000
      if (now - tracked.detailAt < DETAIL_HOLD_MS || packetTimeMs < tracked.tracker.seenAt) {
        return
      }
      if (packetTimeMs === tracked.tracker.seenAt) {
        tracked.seenAt = now
        tracked.forgetAfterMs = vehicleForgetMs
        return
      }
      tracked.number = number
      const vehicle = decodeOverviewVehicleInto(dv, offset, info, tracked.vehicle)
      tracked.seenAt = now
      tracked.forgetAfterMs = vehicleForgetMs
      tracked.tracker = updateTracker(tracked.tracker, vehicle, now)
      tracked.clockOffset = updateClockOffset(tracked.clockOffset, now - packetTimeMs)
      this.onVehicleUpdated?.(vehicle)
      return
    }
    const vehicle = decodeOverviewVehicle(dv, offset, info)
    const added = createTrackedVehicle(number, vehicle, 0, now, vehicleForgetMs, this.initialPillHalfW)
    this.byId.set(info.id, added)
    this.list.push(added)
    this.onVehicleUpdated?.(vehicle)
  }
}
