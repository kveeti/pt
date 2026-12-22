import {
  computeFreeVelocity,
  METERS_PER_DEGREE,
  type Motion,
  placeOnShape,
  type Sample,
  type Shape,
  SNAP_METERS,
  SNAP_SECONDS,
  stepFreeSpace,
  STOPPED_SPEED
} from "./geometry.ts"

export interface RoadTracker {
  readonly kind: "road"
  time: number
  seenAt: number
  lon: number
  lat: number
  lonPerMs: number
  latPerMs: number
  shape: string | null
  distance: number | null
  speed: number
  heading: number | null
  acceleration: number
  maxPredictMs: number
  correctionSeconds: number
  isDoorOpen: boolean
  isAtStop: boolean
  isInitialized: boolean
}

const MIN_PREDICT_MS = 4000
const MAX_PREDICT_MS = 30_000
const PREDICT_GAPS = 3
const MIN_CORRECTION_SECONDS = 1.5
const MAX_CORRECTION_SECONDS = 5
const CORRECTION_GAPS = 0.3
const SPEED_SMOOTHING_MS = 6000
const MAX_ACCEL_SECONDS = 1.5
const MAX_BRAKE_SECONDS = 2
const NORMAL_BRAKE_DAMPING = 0.5
const STOP_BRAKE_DAMPING = 0.85
const MAX_ESTIMATED_DECEL = -2.2
const MIN_ACCELERATION = -3
const MAX_ACCELERATION = 2
const MAX_BACKTRACK_METERS = 50
const HOLD_METERS = 8
const STOP_JITTER_METERS = 12

const travelledMeters = (speed: number, acceleration: number, seconds: number) => {
  const accelSeconds = acceleration < 0
    ? Math.min(seconds, MAX_BRAKE_SECONDS, -speed / acceleration)
    : Math.min(seconds, MAX_ACCEL_SECONDS)
  const cruiseSeconds = Math.max(0, seconds - accelSeconds)
  const endSpeed = Math.max(0, speed + acceleration * accelSeconds)
  return Math.max(0, speed * accelSeconds + acceleration * accelSeconds * accelSeconds / 2 + endSpeed * cruiseSeconds)
}

export const createRoadTracker = (sample: Sample): RoadTracker => {
  const tracker: RoadTracker = {
    kind: "road",
    time: 0,
    seenAt: 0,
    lon: 0,
    lat: 0,
    lonPerMs: 0,
    latPerMs: 0,
    shape: null,
    distance: null,
    speed: 0,
    heading: null,
    acceleration: 0,
    maxPredictMs: MAX_PREDICT_MS,
    correctionSeconds: MIN_CORRECTION_SECONDS,
    isDoorOpen: false,
    isAtStop: false,
    isInitialized: false
  }
  updateRoadTracker(tracker, sample)
  return tracker
}

export const updateRoadTracker = (tracker: RoadTracker, sample: Sample) => {
  const { lon, lat, shape, distance } = sample
  const speed = sample.speed !== null && Number.isFinite(sample.speed) ? Math.max(0, sample.speed) : null
  const heading = sample.heading !== null && Number.isFinite(sample.heading) ? sample.heading : null
  const sampleAcceleration = sample.acceleration !== null && Number.isFinite(sample.acceleration) ? sample.acceleration : null
  const isDoorOpen = sample.isDoorOpen ?? false
  const isAtStop = sample.isAtStop ?? false
  const sentAt = sample.time * 1000
  const hasPrevious = tracker.isInitialized

  const isRepeat = hasPrevious &&
    lon === tracker.lon &&
    lat === tracker.lat &&
    shape === tracker.shape &&
    distance === tracker.distance &&
    (speed === null
      ? tracker.speed < STOPPED_SPEED || sentAt <= tracker.seenAt
      : Math.abs(speed - tracker.speed) < 0.05) &&
    (heading === null || tracker.speed < STOPPED_SPEED)

  if (isRepeat) {
    tracker.seenAt = Math.max(tracker.seenAt, sentAt)
    if (heading !== null) tracker.heading = heading
    tracker.isDoorOpen = isDoorOpen
    tracker.isAtStop = isAtStop
    return
  }

  const isSameShape = hasPrevious && shape !== null && tracker.shape === shape
  if (hasPrevious && speed === null && isAtStop && shape === tracker.shape) {
    const cosLat = Math.max(0.01, Math.cos(lat * Math.PI / 180))
    const movedMeters = isSameShape && distance !== null && tracker.distance !== null
      ? Math.abs(distance - tracker.distance)
      : Math.hypot((lon - tracker.lon) * cosLat, lat - tracker.lat) * METERS_PER_DEGREE
    if (movedMeters < STOP_JITTER_METERS) {
      tracker.seenAt = Math.max(tracker.seenAt, sentAt)
      if (heading !== null) tracker.heading = heading
      tracker.speed = 0
      tracker.acceleration = 0
      tracker.lonPerMs = 0
      tracker.latPerMs = 0
      tracker.isDoorOpen = isDoorOpen
      tracker.isAtStop = true
      return
    }
  }
  const cosLat = Math.max(0.01, Math.cos(lat * Math.PI / 180))
  const travelled = isSameShape && distance !== null && tracker.distance !== null
    ? distance - tracker.distance
    : hasPrevious
    ? Math.hypot((lon - tracker.lon) * cosLat, lat - tracker.lat) * METERS_PER_DEGREE
    : 0
  const time = sentAt
  const elapsed = hasPrevious ? time - tracker.time : 0
  const hasElapsed = hasPrevious && elapsed > 0
  const sentGap = hasPrevious ? Math.max(0, sentAt - tracker.seenAt) : 0
  const speedElapsed = hasPrevious && tracker.speed < STOPPED_SPEED && tracker.seenAt > tracker.time
    ? Math.max(1, time - tracker.seenAt)
    : elapsed
  const shapeSpeed = hasElapsed && speedElapsed > 0 ? travelled / speedElapsed * 1000 : 0

  const metersPerSecond = speed ?? (!hasPrevious
    ? Math.max(0, shapeSpeed)
    : hasElapsed
    ? tracker.speed + (Math.max(0, shapeSpeed) - tracker.speed) * Math.min(1, elapsed / SPEED_SMOOTHING_MS)
    : tracker.speed)
  let acceleration = 0
  if (sampleAcceleration !== null) {
    acceleration = Math.min(MAX_ACCELERATION, Math.max(MIN_ACCELERATION, sampleAcceleration))
  } else if (hasElapsed && speed !== null && metersPerSecond < tracker.speed) {
    const measured = (metersPerSecond - tracker.speed) / elapsed * 1000
    const damping = isAtStop ? STOP_BRAKE_DAMPING : NORMAL_BRAKE_DAMPING
    acceleration = Math.max(MAX_ESTIMATED_DECEL, measured * damping)
  }

  computeFreeVelocity(
    tracker.lon,
    tracker.lat,
    lon,
    lat,
    hasElapsed ? elapsed : 0,
    metersPerSecond,
    speed !== null ? heading : null,
    tracker
  )

  tracker.time = time
  tracker.seenAt = sentAt
  tracker.lon = lon
  tracker.lat = lat
  tracker.shape = shape
  tracker.distance = distance
  tracker.speed = metersPerSecond
  tracker.heading = heading ?? tracker.heading
  tracker.acceleration = acceleration
  tracker.maxPredictMs = !hasPrevious
    ? MAX_PREDICT_MS
    : Math.min(MAX_PREDICT_MS, Math.max(MIN_PREDICT_MS, sentGap * PREDICT_GAPS))
  tracker.correctionSeconds = Math.min(
    MAX_CORRECTION_SECONDS,
    Math.max(MIN_CORRECTION_SECONDS, sentGap / 1000 * CORRECTION_GAPS)
  )
  tracker.isDoorOpen = isDoorOpen
  tracker.isAtStop = isAtStop
  tracker.isInitialized = true
}

export const stepRoad = (
  motion: Motion,
  tracker: RoadTracker,
  shape: Shape | null,
  nowMs: number,
  clockOffsetMs: number,
  frameSeconds: number,
  isResuming: boolean
): boolean => {
  const isStopped = tracker.speed < STOPPED_SPEED
  const isAtStop = isStopped && (tracker.isDoorOpen || tracker.isAtStop)
  const predictMs = Math.min(tracker.maxPredictMs, Math.max(0, nowMs - clockOffsetMs - tracker.time))
  const seconds = predictMs / 1000
  const isPredicting = predictMs < tracker.maxPredictMs

  if (shape === null || tracker.distance === null || shape.distances.length < 2) {
    stepFreeSpace(
      motion,
      tracker.lon,
      tracker.lat,
      tracker.lonPerMs,
      tracker.latPerMs,
      tracker.speed,
      tracker.heading,
      isStopped,
      isPredicting,
      predictMs,
      tracker.correctionSeconds,
      frameSeconds,
      isResuming
    )
    return isAtStop
  }

  const isShapeChanged = motion.shape !== tracker.shape
  if (isShapeChanged) motion.heldDistance = null

  if (isStopped) {
    const isMovedAway = motion.heldDistance === null || Math.abs(tracker.distance - motion.heldDistance) > HOLD_METERS
    if (isMovedAway) motion.heldDistance = tracker.distance
  } else {
    motion.heldDistance = null
  }

  const length = shape.distances[shape.distances.length - 1]!
  const unclampedTarget = isStopped
    ? motion.heldDistance ?? tracker.distance
    : tracker.distance + travelledMeters(tracker.speed, tracker.acceleration, seconds)
  const target = Math.min(length, Math.max(0, unclampedTarget))
  const isAtBoundary = unclampedTarget >= length || unclampedTarget <= 0
  const accelHorizon = tracker.acceleration < 0 ? MAX_BRAKE_SECONDS : MAX_ACCEL_SECONDS
  const expectedSpeed = isPredicting && !isStopped && !isAtBoundary
    ? Math.max(0, tracker.speed + tracker.acceleration * Math.min(seconds, accelHorizon))
    : 0

  const isFarOff = !Number.isFinite(motion.distance) ||
    Math.abs(target - motion.distance) > Math.max(SNAP_METERS, tracker.speed * SNAP_SECONDS)
  const isSnapped = isShapeChanged || isResuming || isFarOff
  let nextDistance: number
  if (isSnapped) {
    motion.shape = tracker.shape
    motion.lastDistance = NaN
    motion.velocity = expectedSpeed
    if (isShapeChanged) motion.segmentIndex = 0
    nextDistance = target
  } else {
    const dt = Math.min(frameSeconds, tracker.correctionSeconds)
    const error = target - motion.distance
    if (isStopped && Math.abs(error) < 0.02) {
      nextDistance = target
      motion.velocity = 0
    } else {
      const rawSpeed = expectedSpeed + error / tracker.correctionSeconds
      const isBacktracking = error < -MAX_BACKTRACK_METERS || isStopped
      const appliedSpeed = isBacktracking ? rawSpeed : Math.max(0, rawSpeed)
      motion.velocity = appliedSpeed
      nextDistance = Math.min(length, Math.max(0, motion.distance + appliedSpeed * dt))
    }
  }

  placeOnShape(motion, shape, nextDistance)
  return isAtStop
}
