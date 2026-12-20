export interface Shape {
  readonly coordinates: Float64Array
  readonly distances: Float32Array
}

export interface Sample {
  readonly time: number
  readonly mode: string
  readonly lon: number
  readonly lat: number
  readonly speed: number | null
  readonly heading: number | null
  readonly acceleration: number | null
  readonly shape: string | null
  readonly distance: number | null
  readonly stopDistance?: number | null
  readonly isDoorOpen: boolean | null
  readonly isAtStop: boolean | null
}

export interface Report {
  time: number
  sentAt: number
  seenAt: number
  lon: number
  lat: number
  lonPerMs: number
  latPerMs: number
  shape: string | null
  distance: number | null
  stopDistance: number | null
  speed: number
  acceleration: number
  maxPredictMs: number
  correctionSeconds: number
  maxBacktrackMeters: number
  isDoorOpen: boolean
  isAtStop: boolean
}

export type Plan =
  | { readonly kind: "stopped"; readonly isAtStop: boolean }
  | { readonly kind: "moving" }

export interface Motion {
  lon: number
  lat: number
  shape: string | null
  distance: number
  lastDistance: number
  segmentIndex: number
  heldDistance: number | null
  heading: number | null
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
const SNAP_METERS = 150
const SNAP_SECONDS = 10
const MIN_ACCELERATION = -3
const MAX_ACCELERATION = 2
const APPROACH_BRAKE_MIN_DECEL = 0.35
const APPROACH_STOP_TOLERANCE_METERS = 20
const METERS_PER_DEGREE = 111_320
const STOPPED_SPEED = 0.5
const HOLD_METERS = 8
const SMOOTHING_STEP_METERS = 5
const SMOOTHING_SAMPLES = 8
const SMOOTHING_WEIGHT = (SMOOTHING_SAMPLES + 1) ** 2
const HEADING_SPAN_METERS = 15
const HEADING_OFFSET = HEADING_SPAN_METERS / SMOOTHING_STEP_METERS

interface Profile {
  readonly positionStepMeters: number | null
  readonly predictMs: number | null
  readonly correctionSeconds: number | null
  readonly maxBacktrackMeters: number
}

const DEFAULT_PROFILE: Profile = {
  positionStepMeters: null,
  predictMs: null,
  correctionSeconds: null,
  maxBacktrackMeters: 50
}

const METRO_PROFILE: Profile = {
  positionStepMeters: 50,
  predictMs: 9000,
  correctionSeconds: 4,
  maxBacktrackMeters: 200
}

const profileFor = (mode: string) => mode === "metro" ? METRO_PROFILE : DEFAULT_PROFILE

const MOVING: Plan = { kind: "moving" }
const STOPPED_AT_STOP: Plan = { kind: "stopped", isAtStop: true }
const STOPPED_NOT_AT_STOP: Plan = { kind: "stopped", isAtStop: false }

export const shapeCoordinates = (shape: Shape): Array<[number, number]> => {
  const { coordinates } = shape
  const count = coordinates.length >>> 1
  const out = new Array<[number, number]>(count)
  for (let i = 0; i < count; i++) {
    out[i] = [coordinates[i * 2]!, coordinates[i * 2 + 1]!]
  }
  return out
}

const MAX_DERIVED_SPEED_MPS = 60

const applyReport = (sample: Sample, previous: Report | undefined, out: Report): Report => {
  const { lon, lat, shape, distance } = sample
  const speed = sample.speed !== null && Number.isFinite(sample.speed) ? Math.max(0, sample.speed) : null
  const heading = sample.heading !== null && Number.isFinite(sample.heading) ? sample.heading : null
  const sampleAcceleration = sample.acceleration !== null && Number.isFinite(sample.acceleration) ? sample.acceleration : null
  const isDoorOpen = sample.isDoorOpen ?? false
  const isAtStop = sample.isAtStop ?? false
  const stopDistance = sample.stopDistance !== null && sample.stopDistance !== undefined && Number.isFinite(sample.stopDistance)
    ? sample.stopDistance
    : null
  const profile = profileFor(sample.mode)
  const { positionStepMeters } = profile
  const isStepped = positionStepMeters !== null &&
    previous !== undefined &&
    shape !== null &&
    previous.shape === shape &&
    distance !== null &&
    previous.distance !== null
  if (isStepped) {
    const moved = distance - previous.distance!
    const isSameStep = Math.abs(moved) < 0.5
    if (isSameStep) {
      if (out !== previous) Object.assign(out, previous)
      out.seenAt = sample.time * 1000
      out.speed = speed ?? previous.speed
      out.isDoorOpen = isDoorOpen
      out.isAtStop = isAtStop
      out.stopDistance = stopDistance
      return out
    }
    const isStaleStep = moved < 0 && moved > -2 * positionStepMeters
    if (isStaleStep) {
      if (out !== previous) Object.assign(out, previous)
      return out
    }
  }

  const isRepeat = previous !== undefined &&
    lon === previous.lon &&
    lat === previous.lat &&
    shape === previous.shape &&
    distance === previous.distance &&
    (speed === null || Math.abs(speed - previous.speed) < 0.05) &&
    (heading === null || previous.speed < STOPPED_SPEED)
  if (isRepeat) {
    if (out !== previous) Object.assign(out, previous)
    out.seenAt = Math.max(previous.seenAt, sample.time * 1000)
    out.isDoorOpen = isDoorOpen
    out.isAtStop = isAtStop
    out.stopDistance = stopDistance
    return out
  }

  const isSameShape = previous !== undefined && shape !== null && previous.shape === shape
  const sentAt = sample.time * 1000
  const averageSpeed = previous === undefined || speed === null ? 0 : (speed + previous.speed) / 2
  const travelled = isSameShape && distance !== null && previous.distance !== null ? distance - previous.distance : 0
  const time = isStepped
    ? Math.min(sentAt, Math.max(previous.time, (previous.seenAt + sentAt) / 2))
    : previous !== undefined && travelled > 0 && averageSpeed > MIN_TIMING_SPEED
    ? Math.min(sentAt, Math.max(sentAt - MAX_TIME_SHIFT_MS, previous.sentAt + travelled / averageSpeed * 1000))
    : sentAt
  const elapsed = previous === undefined ? 0 : time - previous.time
  const hasElapsed = previous !== undefined && elapsed > 0
  const sentGap = previous === undefined ? 0 : Math.max(0, sentAt - previous.seenAt)
  const speedElapsed = !isStepped && previous !== undefined && previous.speed < STOPPED_SPEED && previous.seenAt > previous.time
    ? Math.max(1, time - previous.seenAt)
    : elapsed
  const shapeSpeed = hasElapsed && speedElapsed > 0 ? travelled / speedElapsed * 1000 : 0

  const radians = (heading ?? 0) * Math.PI / 180
  const metersPerMs = (speed ?? 0) / 1000
  const cosLat = Math.max(0.01, Math.cos(lat * Math.PI / 180))
  const isHeadingKnown = speed !== null && heading !== null
  const metersPerSecond = speed ?? (previous === undefined
    ? Math.max(0, shapeSpeed)
    : hasElapsed
    ? previous.speed + (Math.max(0, shapeSpeed) - previous.speed) * Math.min(1, elapsed / SPEED_SMOOTHING_MS)
    : previous.speed)
  const estimatedAcceleration = hasElapsed && speed !== null ? (metersPerSecond - previous.speed) / elapsed * 1000 : 0
  const rawAcceleration = sampleAcceleration ?? estimatedAcceleration
  const acceleration = Number.isFinite(rawAcceleration)
    ? Math.min(MAX_ACCELERATION, Math.max(MIN_ACCELERATION, rawAcceleration))
    : 0

  let lonPerMs = 0
  let latPerMs = 0
  if (isHeadingKnown) {
    lonPerMs = metersPerMs * Math.sin(radians) / (METERS_PER_DEGREE * cosLat)
    latPerMs = metersPerMs * Math.cos(radians) / METERS_PER_DEGREE
  } else if (hasElapsed && metersPerSecond >= STOPPED_SPEED) {
    let dLon = lon - previous.lon
    if (dLon > 180) dLon -= 360
    else if (dLon < -180) dLon += 360
    const dLat = lat - previous.lat
    const rawLonPerMs = dLon / elapsed
    const rawLatPerMs = dLat / elapsed
    const derivedMps = Math.hypot(rawLonPerMs * METERS_PER_DEGREE * cosLat, rawLatPerMs * METERS_PER_DEGREE) * 1000
    const scale = derivedMps > MAX_DERIVED_SPEED_MPS ? MAX_DERIVED_SPEED_MPS / derivedMps : 1
    lonPerMs = rawLonPerMs * scale
    latPerMs = rawLatPerMs * scale
  }

  out.time = time
  out.sentAt = sentAt
  out.seenAt = sentAt
  out.lon = lon
  out.lat = lat
  out.lonPerMs = lonPerMs
  out.latPerMs = latPerMs
  out.shape = shape
  out.distance = distance
  out.stopDistance = stopDistance
  out.speed = metersPerSecond
  out.acceleration = acceleration
  out.maxPredictMs = Math.max(0, sentAt - time) + (profile.predictMs ?? (previous === undefined ? MAX_PREDICT_MS : Math.min(MAX_PREDICT_MS, Math.max(MIN_PREDICT_MS, sentGap * PREDICT_GAPS))))
  out.correctionSeconds = profile.correctionSeconds ?? Math.min(MAX_CORRECTION_SECONDS, Math.max(MIN_CORRECTION_SECONDS, sentGap / 1000 * CORRECTION_GAPS))
  out.maxBacktrackMeters = profile.maxBacktrackMeters
  out.isDoorOpen = isDoorOpen
  out.isAtStop = isAtStop
  return out
}

export const updateReport = (sample: Sample, report: Report): Report => applyReport(sample, report, report)

export const toReport = (sample: Sample, previous: Report | undefined): Report =>
  applyReport(sample, previous, {
    time: 0,
    sentAt: 0,
    seenAt: 0,
    lon: 0,
    lat: 0,
    lonPerMs: 0,
    latPerMs: 0,
    shape: null,
    distance: null,
    stopDistance: null,
    speed: 0,
    acceleration: 0,
    maxPredictMs: 0,
    correctionSeconds: 0,
    maxBacktrackMeters: 0,
    isDoorOpen: false,
    isAtStop: false
  })

const travelledMeters = (speed: number, acceleration: number, seconds: number) => {
  const movingSeconds = acceleration < 0 ? Math.min(seconds, -speed / acceleration) : seconds
  return Math.max(0, speed * movingSeconds + acceleration * movingSeconds * movingSeconds / 2)
}

const findSegment = (distances: Float32Array, distance: number, hint: number): number => {
  const last = distances.length - 1
  if (distance <= 0) return 0
  if (distance >= distances[last]!) return last - 1

  if (hint >= 0 && hint < last) {
    if (distances[hint]! <= distance && distance <= distances[hint + 1]!) return hint
    if (hint + 1 < last && distances[hint + 1]! <= distance && distance <= distances[hint + 2]!) return hint + 1
    if (hint > 0 && distances[hint - 1]! <= distance && distance <= distances[hint]!) return hint - 1
  }

  let low = 0
  let high = last
  while (high - low > 1) {
    const middle = (low + high) >> 1
    if (distances[middle]! <= distance) low = middle
    else high = middle
  }
  return low
}

const bearingScalar = (fromLon: number, fromLat: number, toLon: number, toLat: number) => {
  const east = (toLon - fromLon) * Math.cos(fromLat * Math.PI / 180)
  const north = toLat - fromLat
  return east === 0 && north === 0 ? null : Math.atan2(east, north) * 180 / Math.PI
}

export const planFor = (report: Report): Plan => {
  if (report.speed < STOPPED_SPEED) {
    return report.isDoorOpen || report.isAtStop ? STOPPED_AT_STOP : STOPPED_NOT_AT_STOP
  }
  return MOVING
}

export const step = (
  motion: Motion,
  report: Report,
  shape: Shape | null,
  plan: Plan,
  predictMs: number,
  frameSeconds: number,
  isResuming: boolean
) => {
  const seconds = predictMs / 1000
  const isPredicting = predictMs < report.maxPredictMs

  if (shape === null || report.distance === null || shape.distances.length < 2) {
    motion.shape = null
    motion.heldDistance = null
    motion.lastDistance = NaN
    motion.segmentIndex = 0
    const isStopped = plan.kind === "stopped"
    const targetLon = isStopped ? report.lon : report.lon + report.lonPerMs * predictMs
    const targetLat = isStopped ? report.lat : report.lat + report.latPerMs * predictMs
    let dLon = targetLon - motion.lon
    if (dLon > 180) dLon -= 360
    else if (dLon < -180) dLon += 360
    const dLat = targetLat - motion.lat
    const cosLat = Math.max(0.01, Math.cos(targetLat * Math.PI / 180))
    const gapMeters = Math.hypot(dLon * cosLat, dLat) * METERS_PER_DEGREE
    const isFarOff = !Number.isFinite(gapMeters) || gapMeters > Math.max(SNAP_METERS, report.speed * SNAP_SECONDS)
    if (isResuming || isFarOff) {
      motion.lon = targetLon
      motion.lat = targetLat
    } else {
      const dt = Math.min(frameSeconds, report.correctionSeconds)
      const msPerSecond = isPredicting && !isStopped ? 1000 : 0
      motion.lon += (report.lonPerMs * msPerSecond + dLon / report.correctionSeconds) * dt
      motion.lat += (report.latPerMs * msPerSecond + dLat / report.correctionSeconds) * dt
    }
    if (!isStopped) {
      motion.heading = bearingScalar(report.lon, report.lat, report.lon + report.lonPerMs, report.lat + report.latPerMs) ?? motion.heading
    }
    return
  }

  const isShapeChanged = motion.shape !== report.shape
  if (isShapeChanged) motion.heldDistance = null

  if (plan.kind === "stopped") {
    const isMovedAway = motion.heldDistance === null || Math.abs(report.distance - motion.heldDistance) > HOLD_METERS
    if (isMovedAway) motion.heldDistance = report.distance
  } else {
    motion.heldDistance = null
  }

  const { coordinates, distances } = shape
  const last = distances.length - 1
  const length = distances[last]!
  let effectiveAccel = report.acceleration
  let maxTarget = length
  if (report.stopDistance !== null && report.distance <= report.stopDistance + APPROACH_STOP_TOLERANCE_METERS) {
    const stopLimit = Math.min(length, Math.max(0, report.stopDistance))
    maxTarget = stopLimit
    const remaining = Math.max(0, stopLimit - report.distance)
    if (plan.kind !== "stopped" && report.speed > STOPPED_SPEED) {
      if (remaining <= 1) {
        effectiveAccel = MIN_ACCELERATION
      } else {
        const brakeDecel = (report.speed * report.speed) / (2 * remaining)
        if (brakeDecel >= APPROACH_BRAKE_MIN_DECEL) {
          effectiveAccel = Math.min(effectiveAccel, -Math.min(-MIN_ACCELERATION, brakeDecel))
        }
      }
    }
  }
  const unclampedTarget = plan.kind === "stopped"
    ? motion.heldDistance ?? report.distance
    : report.distance + travelledMeters(report.speed, effectiveAccel, seconds)
  const target = Math.min(maxTarget, Math.max(0, unclampedTarget))
  const atBoundary = unclampedTarget >= maxTarget || unclampedTarget <= 0
  const expectedSpeed = isPredicting && plan.kind !== "stopped" && !atBoundary
    ? Math.max(0, report.speed + effectiveAccel * seconds)
    : 0

  const isFarOff = !Number.isFinite(motion.distance) ||
    Math.abs(target - motion.distance) > Math.max(SNAP_METERS, report.speed * SNAP_SECONDS)
  const snapped = isShapeChanged || isResuming || isFarOff
  let nextDistance: number
  if (snapped) {
    motion.shape = report.shape
    motion.lastDistance = NaN
    if (isShapeChanged) motion.segmentIndex = 0
    nextDistance = target
  } else {
    const dt = Math.min(frameSeconds, report.correctionSeconds)
    const error = target - motion.distance
    if (plan.kind === "stopped" && Math.abs(error) < 0.02) {
      nextDistance = target
    } else {
      const speed = expectedSpeed + error / report.correctionSeconds
      const isBacktracking = error < -report.maxBacktrackMeters || plan.kind === "stopped"
      nextDistance = Math.min(length, Math.max(0, motion.distance + (isBacktracking ? speed : Math.max(0, speed)) * dt))
    }
  }
  motion.distance = nextDistance

  if (nextDistance === motion.lastDistance && motion.heading !== null) return
  motion.lastDistance = nextDistance

  const startDist = nextDistance - SMOOTHING_SAMPLES * SMOOTHING_STEP_METERS
  const endDist = nextDistance + SMOOTHING_SAMPLES * SMOOTHING_STEP_METERS
  let seg = findSegment(distances, startDist, motion.segmentIndex)
  motion.segmentIndex = seg

  // Fast path: when the entire smoothing window lies on a single straight segment,
  // the symmetric weighted average is mathematically identical to evaluating at nextDistance.
  const segStart = distances[seg]!
  const segEnd = distances[seg + 1]!
  if (startDist >= segStart && endDist <= segEnd) {
    const span = segEnd - segStart
    const progress = span === 0 ? 0 : (nextDistance - segStart) / span
    const i0 = seg * 2
    const fromLon = coordinates[i0]!
    const fromLat = coordinates[i0 + 1]!
    const toLon = coordinates[i0 + 2]!
    const toLat = coordinates[i0 + 3]!
    motion.lon = fromLon + (toLon - fromLon) * progress
    motion.lat = fromLat + (toLat - fromLat) * progress
    motion.heading = bearingScalar(fromLon, fromLat, toLon, toLat) ?? motion.heading
    return
  }

  const firstLon = coordinates[0]!
  const firstLat = coordinates[1]!
  const lastLon = coordinates[last * 2]!
  const lastLat = coordinates[last * 2 + 1]!

  let lon = 0
  let lat = 0
  let headingFromLon = 0
  let headingFromLat = 0
  let headingToLon = 0
  let headingToLat = 0

  for (let offset = -SMOOTHING_SAMPLES; offset <= SMOOTHING_SAMPLES; offset++) {
    const d = nextDistance + offset * SMOOTHING_STEP_METERS
    let sampleLon: number
    let sampleLat: number
    if (d <= 0) {
      sampleLon = firstLon
      sampleLat = firstLat
    } else if (d >= length) {
      sampleLon = lastLon
      sampleLat = lastLat
    } else {
      while (seg < last - 1 && distances[seg + 1]! < d) seg++
      const d0 = distances[seg]!
      const span = distances[seg + 1]! - d0
      const progress = span === 0 ? 0 : (d - d0) / span
      const i0 = seg * 2
      const fromLon = coordinates[i0]!
      const fromLat = coordinates[i0 + 1]!
      sampleLon = fromLon + (coordinates[i0 + 2]! - fromLon) * progress
      sampleLat = fromLat + (coordinates[i0 + 3]! - fromLat) * progress
    }
    const weight = SMOOTHING_SAMPLES + 1 - Math.abs(offset)
    lon += sampleLon * weight
    lat += sampleLat * weight
    if (offset === -HEADING_OFFSET) {
      headingFromLon = sampleLon
      headingFromLat = sampleLat
    } else if (offset === HEADING_OFFSET) {
      headingToLon = sampleLon
      headingToLat = sampleLat
    }
  }

  const invWeight = 1 / SMOOTHING_WEIGHT
  motion.lon = lon * invWeight
  motion.lat = lat * invWeight
  motion.heading = bearingScalar(headingFromLon, headingFromLat, headingToLon, headingToLat) ?? motion.heading
}
