export interface Shape {
  readonly coordinates: ReadonlyArray<readonly [number, number]>
  readonly distances: ReadonlyArray<number>
}

export interface Sample {
  readonly time: number
  readonly lon: number
  readonly lat: number
  readonly speed: number | null
  readonly heading: number | null
  readonly acceleration: number | null
  readonly shape: string | null
  readonly distance: number | null
  readonly isDoorOpen: boolean | null
  readonly isAtStop: boolean | null
}

export interface Report {
  readonly time: number
  readonly sentAt: number
  readonly lon: number
  readonly lat: number
  readonly lonPerMs: number
  readonly latPerMs: number
  readonly shape: string | null
  readonly distance: number | null
  readonly speed: number
  readonly acceleration: number
  readonly maxPredictMs: number
  readonly correctionSeconds: number
  readonly isDoorOpen: boolean
  readonly isAtStop: boolean
}

export type Plan =
  | { readonly kind: "stopped"; readonly isAtStop: boolean }
  | { readonly kind: "moving" }

export interface Motion {
  lon: number
  lat: number
  shape: string | null
  distance: number
  heldDistance: number | null
  heading: number | null
}

export interface Timing {
  readonly predictMs: number
  readonly frameSeconds: number
  readonly isResuming: boolean
}

const MIN_PREDICT_MS = 4000
const MAX_PREDICT_MS = 30000
const PREDICT_GAPS = 3
const MIN_CORRECTION_SECONDS = 1.5
const MAX_CORRECTION_SECONDS = 5
const CORRECTION_GAPS = 0.3
const MIN_TIMING_SPEED = 3
const SPEED_SMOOTHING_MS = 6000
const MAX_TIME_SHIFT_MS = 4000
const MAX_BACKTRACK_METERS = 50
const SNAP_METERS = 150
const SNAP_SECONDS = 10
const MIN_ACCELERATION = -3
const MAX_ACCELERATION = 2
const METERS_PER_DEGREE = 111_320
const STOPPED_SPEED = 0.5
const HOLD_METERS = 8
const SMOOTHING_STEP_METERS = 5
const SMOOTHING_SAMPLES = 8
const SMOOTHING_WEIGHT = (SMOOTHING_SAMPLES + 1) ** 2
const HEADING_SPAN_METERS = 15

const MOVING: Plan = { kind: "moving" }

export const toReport = (sample: Sample, previous: Report | undefined): Report => {
  const { lon, lat, speed, heading, shape, distance } = sample
  const isDoorOpen = sample.isDoorOpen ?? false
  const isAtStop = sample.isAtStop ?? false
  const isRepeat = previous !== undefined && lon === previous.lon && lat === previous.lat && shape === previous.shape
  if (isRepeat) return { ...previous, isDoorOpen, isAtStop }

  const isSameShape = previous !== undefined && shape !== null && previous.shape === shape
  const sentAt = sample.time * 1000
  const averageSpeed = previous === undefined || speed === null ? 0 : (speed + previous.speed) / 2
  const travelled = isSameShape && distance !== null && previous.distance !== null ? distance - previous.distance : 0
  const time = previous !== undefined && travelled > 0 && averageSpeed > MIN_TIMING_SPEED
    ? Math.min(sentAt, Math.max(sentAt - MAX_TIME_SHIFT_MS, previous.sentAt + travelled / averageSpeed * 1000))
    : sentAt
  const elapsed = previous === undefined ? 0 : time - previous.time
  const sentGap = previous === undefined ? 0 : sentAt - previous.sentAt
  const shapeSpeed = elapsed > 0 ? travelled / elapsed * 1000 : 0

  const radians = (heading ?? 0) * Math.PI / 180
  const metersPerMs = (speed ?? 0) / 1000
  const isHeadingKnown = speed !== null && heading !== null
  const metersPerSecond = speed ?? (previous === undefined
    ? Math.max(0, shapeSpeed)
    : previous.speed + (Math.max(0, shapeSpeed) - previous.speed) * Math.min(1, elapsed / SPEED_SMOOTHING_MS))
  const estimatedAcceleration = previous === undefined || speed === null ? 0 : (metersPerSecond - previous.speed) / elapsed * 1000

  return {
    time,
    sentAt,
    lon,
    lat,
    lonPerMs: isHeadingKnown
      ? metersPerMs * Math.sin(radians) / (METERS_PER_DEGREE * Math.cos(lat * Math.PI / 180))
      : previous === undefined ? 0 : (lon - previous.lon) / elapsed,
    latPerMs: isHeadingKnown
      ? metersPerMs * Math.cos(radians) / METERS_PER_DEGREE
      : previous === undefined ? 0 : (lat - previous.lat) / elapsed,
    shape,
    distance,
    speed: metersPerSecond,
    acceleration: Math.min(MAX_ACCELERATION, Math.max(MIN_ACCELERATION, sample.acceleration ?? estimatedAcceleration)),
    maxPredictMs: sentAt - time + (previous === undefined ? MAX_PREDICT_MS : Math.min(MAX_PREDICT_MS, Math.max(MIN_PREDICT_MS, sentGap * PREDICT_GAPS))),
    correctionSeconds: Math.min(MAX_CORRECTION_SECONDS, Math.max(MIN_CORRECTION_SECONDS, sentGap / 1000 * CORRECTION_GAPS)),
    isDoorOpen,
    isAtStop
  }
}

const travelledMeters = (speed: number, acceleration: number, seconds: number) => {
  const movingSeconds = acceleration < 0 ? Math.min(seconds, -speed / acceleration) : seconds
  return Math.max(0, speed * movingSeconds + acceleration * movingSeconds * movingSeconds / 2)
}

export const pointAt = (shape: Shape, distance: number): readonly [number, number] => {
  const { coordinates, distances } = shape
  let low = 0
  let high = distances.length - 1
  if (distance <= 0) return coordinates[low]!
  if (distance >= distances[high]!) return coordinates[high]!

  while (high - low > 1) {
    const middle = (low + high) >> 1
    if (distances[middle]! <= distance) low = middle
    else high = middle
  }

  const span = distances[high]! - distances[low]!
  const progress = span === 0 ? 0 : (distance - distances[low]!) / span
  const [fromLon, fromLat] = coordinates[low]!
  const [toLon, toLat] = coordinates[high]!
  return [fromLon + (toLon - fromLon) * progress, fromLat + (toLat - fromLat) * progress]
}

const bearing = (from: readonly [number, number], to: readonly [number, number]) => {
  const east = (to[0] - from[0]) * Math.cos(from[1] * Math.PI / 180)
  const north = to[1] - from[1]
  return east === 0 && north === 0 ? null : Math.atan2(east, north) * 180 / Math.PI
}

const smoothPointAt = (shape: Shape, distance: number): readonly [number, number] => {
  let lon = 0
  let lat = 0
  for (let offset = -SMOOTHING_SAMPLES; offset <= SMOOTHING_SAMPLES; offset++) {
    const weight = (SMOOTHING_SAMPLES + 1 - Math.abs(offset)) / SMOOTHING_WEIGHT
    const [sampleLon, sampleLat] = pointAt(shape, distance + offset * SMOOTHING_STEP_METERS)
    lon += sampleLon * weight
    lat += sampleLat * weight
  }
  return [lon, lat]
}

export const planFor = (report: Report): Plan => {
  if (report.speed < STOPPED_SPEED) {
    return { kind: "stopped", isAtStop: report.isDoorOpen || report.isAtStop }
  }

  return MOVING
}

export const step = (motion: Motion, report: Report, shape: Shape | null, plan: Plan, timing: Timing) => {
  const { predictMs, frameSeconds, isResuming } = timing
  const seconds = predictMs / 1000
  const isPredicting = predictMs < report.maxPredictMs

  if (shape === null || report.distance === null) {
    motion.shape = null
    const targetLon = report.lon + report.lonPerMs * predictMs
    const targetLat = report.lat + report.latPerMs * predictMs
    if (isResuming) {
      motion.lon = targetLon
      motion.lat = targetLat
    }
    const msPerSecond = isPredicting ? 1000 : 0
    motion.lon += (report.lonPerMs * msPerSecond + (targetLon - motion.lon) / report.correctionSeconds) * frameSeconds
    motion.lat += (report.latPerMs * msPerSecond + (targetLat - motion.lat) / report.correctionSeconds) * frameSeconds
    motion.heading = bearing([report.lon, report.lat], [report.lon + report.lonPerMs, report.lat + report.latPerMs]) ?? motion.heading
    return
  }

  if (plan.kind === "stopped") {
    const isMovedAway = motion.heldDistance === null || Math.abs(report.distance - motion.heldDistance) > HOLD_METERS
    if (isMovedAway) motion.heldDistance = report.distance
  } else {
    motion.heldDistance = null
  }

  const { acceleration } = report
  const length = shape.distances[shape.distances.length - 1]!
  const unclampedTarget = plan.kind === "stopped"
    ? motion.heldDistance ?? report.distance
    : report.distance + travelledMeters(report.speed, acceleration, seconds)
  const target = Math.min(length, Math.max(0, unclampedTarget))
  const expectedSpeed = isPredicting && plan.kind !== "stopped"
    ? Math.max(0, report.speed + acceleration * seconds)
    : 0

  const isFarOff = Math.abs(target - motion.distance) > Math.max(SNAP_METERS, report.speed * SNAP_SECONDS)
  if (motion.shape !== report.shape || isResuming || isFarOff) {
    motion.shape = report.shape
    motion.distance = target
  }

  const error = target - motion.distance
  const speed = expectedSpeed + error / report.correctionSeconds
  const isBacktracking = error < -MAX_BACKTRACK_METERS || plan.kind === "stopped"
  motion.distance += (isBacktracking ? speed : Math.max(0, speed)) * frameSeconds

  const [lon, lat] = smoothPointAt(shape, motion.distance)
  motion.lon = lon
  motion.lat = lat
  motion.heading = bearing(
    pointAt(shape, motion.distance - HEADING_SPAN_METERS),
    pointAt(shape, motion.distance + HEADING_SPAN_METERS)
  ) ?? motion.heading
}
