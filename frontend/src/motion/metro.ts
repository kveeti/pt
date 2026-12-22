import {
  computeFreeVelocity,
  type Motion,
  placeOnShape,
  type Sample,
  type Shape,
  stepFreeSpace,
  STOPPED_SPEED
} from "./geometry.ts"

export interface MetroTracker {
  readonly kind: "metro"
  seenAt: number
  lastRxMs: number
  lon: number
  lat: number
  lonPerMs: number
  latPerMs: number
  shape: string | null
  blockDist: number
  blockTimeMs: number
  blockEnteredAtMs: number
  speed: number
  heading: number | null
  stopDistance: number | null
  isAtStopBlock: boolean
  isDwelling: boolean
  isAtStop: boolean
  isInitialized: boolean
}

const MAX_CRUISE_SPEED = 23.5
const INITIAL_CRUISE_SPEED = 15
const DEPART_INITIAL_SPEED = 13
const DWELL_DETECT_MS = 6000
const FALLBACK_DWELL_DETECT_MS = 10_000
const DEPART_DWELL_SECONDS = 10
const MAX_COAST_SECONDS = 12
const STOP_BEHIND_TOLERANCE_METERS = 20
const STATION_BLOCK_AHEAD_METERS = 220
const APPROACH_BRAKE_METERS = 220
const APPROACH_DECEL = 0.85
const CORRECTION_SECONDS = 2.5
const SNAP_METERS = 300
const MIN_FORWARD_STEP_METERS = 5
const MAX_BACKWARD_GLITCH_METERS = 500
const MAX_RESTART_DISTANCE_METERS = 1000
const SPEED_EMA_ALPHA = 0.5
const MAX_VEL_CHANGE_PER_SEC = 4.0
const DWELL_MAX_VEL_CHANGE_PER_SEC = 1.5
const FREE_SPACE_CORRECTION_SECONDS = 4

const isNearAheadStop = (blockDist: number, stopDistance: number | null): boolean =>
  stopDistance !== null &&
  stopDistance >= blockDist - STOP_BEHIND_TOLERANCE_METERS &&
  stopDistance <= blockDist + STATION_BLOCK_AHEAD_METERS

export const createMetroTracker = (sample: Sample, nowMs: number): MetroTracker => {
  const tracker: MetroTracker = {
    kind: "metro",
    seenAt: 0,
    lastRxMs: nowMs,
    lon: sample.lon,
    lat: sample.lat,
    lonPerMs: 0,
    latPerMs: 0,
    shape: null,
    blockDist: 0,
    blockTimeMs: nowMs,
    blockEnteredAtMs: nowMs,
    speed: 0,
    heading: null,
    stopDistance: null,
    isAtStopBlock: false,
    isDwelling: false,
    isAtStop: false,
    isInitialized: false
  }
  updateMetroTracker(tracker, sample, nowMs)
  return tracker
}

export const updateMetroTracker = (tracker: MetroTracker, sample: Sample, nowMs: number) => {
  const sentAt = sample.time * 1000
  if (tracker.isInitialized && sentAt < tracker.seenAt) return
  const prevRxMs = tracker.lastRxMs
  tracker.seenAt = Math.max(tracker.seenAt, sentAt)
  tracker.lastRxMs = nowMs

  const rawSpeed = sample.speed !== null && Number.isFinite(sample.speed) ? Math.max(0, sample.speed) : null
  const heading = sample.heading !== null && Number.isFinite(sample.heading) ? sample.heading : null
  if (heading !== null) tracker.heading = heading
  const stopDistance = sample.stopDistance !== null && sample.stopDistance !== undefined && Number.isFinite(sample.stopDistance)
    ? sample.stopDistance
    : null
  const isAtStopBlock = sample.isAtStop ?? false
  tracker.stopDistance = stopDistance

  if (sample.shape === null || sample.distance === null) {
    const newSpeed = Math.min(MAX_CRUISE_SPEED, rawSpeed ?? tracker.speed)
    computeFreeVelocity(
      tracker.lon,
      tracker.lat,
      sample.lon,
      sample.lat,
      tracker.isInitialized ? nowMs - prevRxMs : 0,
      newSpeed,
      heading,
      tracker
    )
    tracker.lon = sample.lon
    tracker.lat = sample.lat
    tracker.shape = null
    tracker.speed = newSpeed
    tracker.isAtStopBlock = isAtStopBlock
    tracker.isDwelling = false
    tracker.isAtStop = isAtStopBlock && newSpeed < STOPPED_SPEED
    tracker.isInitialized = true
    return
  }

  const isFreshAnchor = !tracker.isInitialized ||
    tracker.shape !== sample.shape ||
    (sample.distance - tracker.blockDist <= -MAX_BACKWARD_GLITCH_METERS && sample.distance < MAX_RESTART_DISTANCE_METERS)

  if (isFreshAnchor) {
    const isStartAtStop = isAtStopBlock && isNearAheadStop(sample.distance, stopDistance)
    const initialSpeed = isStartAtStop ? 0 : Math.min(MAX_CRUISE_SPEED, rawSpeed ?? INITIAL_CRUISE_SPEED)
    computeFreeVelocity(
      tracker.lon,
      tracker.lat,
      sample.lon,
      sample.lat,
      tracker.isInitialized ? nowMs - prevRxMs : 0,
      initialSpeed,
      heading,
      tracker
    )
    tracker.lon = sample.lon
    tracker.lat = sample.lat
    tracker.shape = sample.shape
    tracker.blockDist = sample.distance
    tracker.blockTimeMs = nowMs
    tracker.blockEnteredAtMs = nowMs
    tracker.speed = initialSpeed
    tracker.isAtStopBlock = isAtStopBlock
    tracker.isDwelling = isStartAtStop
    tracker.isAtStop = isStartAtStop
    tracker.isInitialized = true
    return
  }

  const moved = sample.distance - tracker.blockDist
  if (moved < MIN_FORWARD_STEP_METERS) {
    tracker.isAtStopBlock = isAtStopBlock
    const blockStayMs = nowMs - tracker.blockEnteredAtMs
    const isDwellingNearStop = isAtStopBlock && isNearAheadStop(tracker.blockDist, stopDistance) && blockStayMs >= DWELL_DETECT_MS
    const isDwellingLongAtStop = isAtStopBlock && blockStayMs >= FALLBACK_DWELL_DETECT_MS
    if (isDwellingNearStop || isDwellingLongAtStop) {
      tracker.isDwelling = true
      tracker.speed = 0
      tracker.isAtStop = true
      tracker.lonPerMs = 0
      tracker.latPerMs = 0
    }
    return
  }

  const blockStaySec = Math.max(0.5, (nowMs - tracker.blockEnteredAtMs) / 1000)
  const isDepartingDwell = tracker.isDwelling || (tracker.isAtStopBlock && blockStaySec > DEPART_DWELL_SECONDS)

  if (isDepartingDwell) {
    tracker.isDwelling = false
    tracker.isAtStop = false
    tracker.speed = rawSpeed !== null && rawSpeed >= 7 ? Math.min(MAX_CRUISE_SPEED, rawSpeed) : DEPART_INITIAL_SPEED
    tracker.blockTimeMs = nowMs
  } else {
    const measuredSpeed = rawSpeed !== null && rawSpeed > 1
      ? Math.min(MAX_CRUISE_SPEED, rawSpeed)
      : Math.min(MAX_CRUISE_SPEED, moved / blockStaySec)
    tracker.speed = tracker.speed < 1
      ? measuredSpeed
      : tracker.speed * (1 - SPEED_EMA_ALPHA) + measuredSpeed * SPEED_EMA_ALPHA
    tracker.blockTimeMs = prevRxMs > 0 ? Math.max(tracker.blockTimeMs, (prevRxMs + nowMs) / 2) : nowMs
  }

  computeFreeVelocity(
    tracker.lon,
    tracker.lat,
    sample.lon,
    sample.lat,
    blockStaySec * 1000,
    tracker.speed,
    heading,
    tracker
  )

  tracker.lon = sample.lon
  tracker.lat = sample.lat
  tracker.blockDist = sample.distance
  tracker.blockEnteredAtMs = nowMs
  tracker.isAtStopBlock = isAtStopBlock
}

export const stepMetro = (
  motion: Motion,
  tracker: MetroTracker,
  shape: Shape | null,
  nowMs: number,
  frameSeconds: number,
  isResuming: boolean
): boolean => {
  if (shape === null || tracker.shape === null || shape.distances.length < 2) {
    const isStopped = tracker.isDwelling || tracker.speed < STOPPED_SPEED
    const predictMs = Math.max(0, Math.min(MAX_COAST_SECONDS * 1000, nowMs - tracker.blockTimeMs))
    stepFreeSpace(
      motion,
      tracker.lon,
      tracker.lat,
      tracker.lonPerMs,
      tracker.latPerMs,
      tracker.speed,
      tracker.heading,
      isStopped,
      predictMs < MAX_COAST_SECONDS * 1000,
      predictMs,
      FREE_SPACE_CORRECTION_SECONDS,
      frameSeconds,
      isResuming
    )
    return isStopped && tracker.isAtStopBlock
  }

  const length = shape.distances[shape.distances.length - 1]!
  const isShapeChanged = motion.shape !== tracker.shape
  const blockStayMs = Math.max(0, nowMs - tracker.blockEnteredAtMs)
  const hasStationTarget = tracker.isAtStopBlock && isNearAheadStop(tracker.blockDist, tracker.stopDistance)

  if (
    tracker.isDwelling ||
    (hasStationTarget && blockStayMs >= DWELL_DETECT_MS) ||
    (tracker.isAtStopBlock && blockStayMs >= FALLBACK_DWELL_DETECT_MS)
  ) {
    tracker.isDwelling = true
    tracker.isAtStop = true
    const targetStop = hasStationTarget
      ? Math.min(length, Math.max(0, tracker.stopDistance!))
      : Math.min(length, Math.max(0, isShapeChanged ? tracker.blockDist : Math.max(motion.distance, tracker.blockDist)))

    if (isShapeChanged || isResuming || !Number.isFinite(motion.distance)) {
      motion.shape = tracker.shape
      motion.lastDistance = NaN
      motion.heldDistance = null
      motion.velocity = 0
      if (isShapeChanged) motion.segmentIndex = 0
      placeOnShape(motion, shape, targetStop)
      return true
    }

    const remaining = targetStop - motion.distance
    if (remaining <= 0.5) {
      motion.velocity = 0
      placeOnShape(motion, shape, Math.max(motion.distance, targetStop))
      return true
    }

    const brakeSpeed = Math.min(Math.max(motion.velocity, 5), Math.sqrt(2 * APPROACH_DECEL * remaining))
    const maxDv = DWELL_MAX_VEL_CHANGE_PER_SEC * frameSeconds
    motion.velocity += Math.max(-maxDv, Math.min(maxDv, brakeSpeed - motion.velocity))
    const nextDistance = Math.min(targetStop, motion.distance + Math.max(0, motion.velocity) * frameSeconds)
    placeOnShape(motion, shape, nextDistance)
    return targetStop - nextDistance < 3
  }

  const predSec = Math.max(0, Math.min(MAX_COAST_SECONDS, (nowMs - tracker.blockTimeMs) / 1000))
  let maxTarget = length
  const isStopAhead = tracker.stopDistance !== null && tracker.blockDist <= tracker.stopDistance + STOP_BEHIND_TOLERANCE_METERS
  if (isStopAhead) {
    maxTarget = Math.min(length, Math.max(0, tracker.stopDistance!))
  }

  const unclampedTarget = tracker.blockDist + tracker.speed * predSec
  const target = Math.min(maxTarget, Math.max(0, unclampedTarget))
  let expectedSpeed = predSec < MAX_COAST_SECONDS && unclampedTarget < maxTarget ? tracker.speed : 0

  if (isStopAhead) {
    const curDist = isShapeChanged || isResuming ? target : motion.distance
    const remaining = Math.max(0, maxTarget - curDist)
    if (remaining <= 1) {
      expectedSpeed = 0
    } else if (remaining < APPROACH_BRAKE_METERS) {
      expectedSpeed = Math.min(expectedSpeed, Math.sqrt(2 * APPROACH_DECEL * remaining))
    }
  }

  const error = target - motion.distance
  const isFarOff = !Number.isFinite(motion.distance) || Math.abs(error) > SNAP_METERS

  let nextDistance: number
  if (isShapeChanged || isResuming || isFarOff) {
    motion.shape = tracker.shape
    motion.lastDistance = NaN
    motion.heldDistance = null
    motion.velocity = expectedSpeed
    if (isShapeChanged) motion.segmentIndex = 0
    nextDistance = target
  } else {
    const rawDesired = expectedSpeed + error / CORRECTION_SECONDS
    const minVel = expectedSpeed > 3 ? expectedSpeed * 0.55 : 0
    const maxVel = Math.min(35, Math.max(expectedSpeed * 1.6, expectedSpeed + 12))
    const desiredVel = Math.max(minVel, Math.min(maxVel, rawDesired))
    const maxDv = MAX_VEL_CHANGE_PER_SEC * frameSeconds
    motion.velocity += Math.max(-maxDv, Math.min(maxDv, desiredVel - motion.velocity))
    motion.velocity = Math.max(0, motion.velocity)
    nextDistance = Math.min(maxTarget, Math.max(0, motion.distance + motion.velocity * frameSeconds))
  }

  placeOnShape(motion, shape, nextDistance)
  return tracker.isAtStopBlock && motion.velocity < STOPPED_SPEED && maxTarget - nextDistance < 10
}
