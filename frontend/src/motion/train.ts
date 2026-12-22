import {
  computeFreeVelocity,
  type Motion,
  placeOnShape,
  type Sample,
  type Shape,
  stepFreeSpace,
  STOPPED_SPEED
} from "./geometry.ts"

export interface TrainTracker {
  readonly kind: "train"
  seenAt: number
  lastRxMs: number
  lon: number
  lat: number
  lonPerMs: number
  latPerMs: number
  shape: string | null
  anchorDist: number
  anchorTimeMs: number
  speed: number
  heading: number | null
  acceleration: number
  stopDistance: number | null
  isAtStop: boolean
  isInitialized: boolean
}

const MEDIAN_LATENCY_MS = 1500
const MIN_LATENCY_MS = 500
const MAX_LATENCY_MS = 6500
const KINEMATIC_CLOCK_WEIGHT = 0.85
const MAX_PREDICT_SECONDS = 60
const ACCEL_HORIZON_SECONDS = 4
const MAX_ACCEL = 0.8
const MIN_ACCEL = -0.9
const BRAKE_MIN_DECEL = 0.35
const MAX_BRAKE_DECEL = 1.0
const APPROACH_TOLERANCE_METERS = 25
const CORRECTION_SECONDS = 5
const STOP_CORRECTION_SECONDS = 2
const SNAP_MIN_METERS = 500
const SNAP_SECONDS = 20
const MAX_BACKWARD_GLITCH_METERS = 1000
const MAX_RESTART_DISTANCE_METERS = 1000
const STALE_SAME_POS_METERS = 3
const STATION_PROXIMITY_METERS = 120
const MAX_VEL_CHANGE_PER_SEC = 2.0
const STOP_MAX_VEL_CHANGE_PER_SEC = 1.5
const FREE_SPACE_CORRECTION_SECONDS = 4

export const createTrainTracker = (sample: Sample, nowMs: number): TrainTracker => {
  const tracker: TrainTracker = {
    kind: "train",
    seenAt: 0,
    lastRxMs: nowMs,
    lon: sample.lon,
    lat: sample.lat,
    lonPerMs: 0,
    latPerMs: 0,
    shape: null,
    anchorDist: 0,
    anchorTimeMs: nowMs - MEDIAN_LATENCY_MS,
    speed: 0,
    heading: null,
    acceleration: 0,
    stopDistance: null,
    isAtStop: false,
    isInitialized: false
  }
  updateTrainTracker(tracker, sample, nowMs)
  return tracker
}

export const updateTrainTracker = (tracker: TrainTracker, sample: Sample, nowMs: number) => {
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
  tracker.stopDistance = stopDistance

  if (sample.shape === null || sample.distance === null) {
    const newSpeed = rawSpeed ?? tracker.speed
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
    tracker.acceleration = 0
    tracker.isAtStop = newSpeed < STOPPED_SPEED && (sample.isAtStop ?? false)
    tracker.isInitialized = true
    return
  }

  const isFreshAnchor = !tracker.isInitialized ||
    tracker.shape !== sample.shape ||
    (sample.distance - tracker.anchorDist <= -MAX_BACKWARD_GLITCH_METERS && sample.distance < MAX_RESTART_DISTANCE_METERS)

  if (isFreshAnchor) {
    const newSpeed = rawSpeed ?? 0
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
    tracker.shape = sample.shape
    tracker.anchorDist = sample.distance
    tracker.anchorTimeMs = nowMs - MEDIAN_LATENCY_MS
    tracker.speed = newSpeed
    tracker.acceleration = 0
    tracker.isAtStop = newSpeed < STOPPED_SPEED && (
      sample.isAtStop ?? (stopDistance !== null && Math.abs(sample.distance - stopDistance) < STATION_PROXIMITY_METERS)
    )
    tracker.isInitialized = true
    return
  }

  const moved = sample.distance - tracker.anchorDist
  const newSpeed = rawSpeed ?? tracker.speed

  const isBackwardGlitch = moved < -2 && (tracker.speed >= STOPPED_SPEED || newSpeed >= STOPPED_SPEED)
  const isStaleDuplicate = moved <= STALE_SAME_POS_METERS && newSpeed >= 2

  if (isBackwardGlitch || isStaleDuplicate) {
    if (newSpeed < STOPPED_SPEED) {
      tracker.speed = 0
      tracker.acceleration = 0
      tracker.isAtStop = sample.isAtStop ?? (
        stopDistance !== null && Math.abs(tracker.anchorDist - stopDistance) < STATION_PROXIMITY_METERS
      )
    }
    return
  }

  const wallDtSec = Math.max(1, (nowMs - tracker.anchorTimeMs) / 1000)
  const avgSpeed = (tracker.speed + newSpeed) / 2
  let nextAnchorTimeMs: number
  if (moved > 5 && avgSpeed > 3 && wallDtSec < MAX_PREDICT_SECONDS) {
    const impliedMs = tracker.anchorTimeMs + moved / avgSpeed * 1000
    const minValid = nowMs - MAX_PREDICT_SECONDS * 1000
    const maxValid = nowMs - MIN_LATENCY_MS
    if (impliedMs >= minValid && impliedMs <= maxValid) {
      nextAnchorTimeMs = impliedMs * KINEMATIC_CLOCK_WEIGHT + (nowMs - MEDIAN_LATENCY_MS) * (1 - KINEMATIC_CLOCK_WEIGHT)
    } else {
      nextAnchorTimeMs = Math.max(nowMs - MAX_LATENCY_MS, Math.min(maxValid, impliedMs))
    }
  } else {
    nextAnchorTimeMs = nowMs - MEDIAN_LATENCY_MS
  }

  const dtSec = (nextAnchorTimeMs - tracker.anchorTimeMs) / 1000
  if (dtSec > 0.5 && dtSec < 20) {
    const rawAccel = (newSpeed - tracker.speed) / dtSec
    const clamped = Math.max(MIN_ACCEL, Math.min(MAX_ACCEL, rawAccel))
    tracker.acceleration = tracker.acceleration * 0.5 + clamped * 0.5
  } else {
    tracker.acceleration = 0
  }

  computeFreeVelocity(
    tracker.lon,
    tracker.lat,
    sample.lon,
    sample.lat,
    dtSec > 0 ? dtSec * 1000 : nowMs - prevRxMs,
    newSpeed,
    heading,
    tracker
  )

  tracker.lon = sample.lon
  tracker.lat = sample.lat
  tracker.anchorDist = sample.distance
  tracker.anchorTimeMs = nextAnchorTimeMs
  tracker.speed = newSpeed
  tracker.isAtStop = newSpeed < STOPPED_SPEED && (
    sample.isAtStop ?? (stopDistance !== null && Math.abs(sample.distance - stopDistance) < STATION_PROXIMITY_METERS)
  )
}

export const stepTrain = (
  motion: Motion,
  tracker: TrainTracker,
  shape: Shape | null,
  nowMs: number,
  frameSeconds: number,
  isResuming: boolean
): boolean => {
  const isStopped = tracker.speed < STOPPED_SPEED

  if (shape === null || tracker.shape === null || shape.distances.length < 2) {
    const predictMs = Math.max(0, Math.min(MAX_PREDICT_SECONDS * 1000, nowMs - tracker.anchorTimeMs))
    stepFreeSpace(
      motion,
      tracker.lon,
      tracker.lat,
      tracker.lonPerMs,
      tracker.latPerMs,
      tracker.speed,
      tracker.heading,
      isStopped,
      predictMs < MAX_PREDICT_SECONDS * 1000,
      predictMs,
      FREE_SPACE_CORRECTION_SECONDS,
      frameSeconds,
      isResuming
    )
    return isStopped && tracker.isAtStop
  }

  const length = shape.distances[shape.distances.length - 1]!
  const isShapeChanged = motion.shape !== tracker.shape
  const predSec = Math.max(0, Math.min(MAX_PREDICT_SECONDS, (nowMs - tracker.anchorTimeMs) / 1000))

  let target: number
  let expectedSpeed: number
  let maxTarget = length
  if (isStopped) {
    target = Math.min(length, Math.max(0, tracker.anchorDist))
    expectedSpeed = 0
  } else {
    const accelHorizon = Math.min(predSec, ACCEL_HORIZON_SECONDS)
    const coastSec = Math.max(0, predSec - ACCEL_HORIZON_SECONDS)
    const speedAtHorizon = Math.max(0, tracker.speed + tracker.acceleration * accelHorizon)
    const predictedDist = tracker.anchorDist +
      (tracker.speed + speedAtHorizon) * 0.5 * accelHorizon +
      speedAtHorizon * coastSec
    expectedSpeed = predSec < MAX_PREDICT_SECONDS ? speedAtHorizon : 0

    if (tracker.stopDistance !== null && tracker.anchorDist <= tracker.stopDistance + APPROACH_TOLERANCE_METERS) {
      maxTarget = Math.min(length, Math.max(0, tracker.stopDistance))
      const curDist = isShapeChanged || isResuming ? Math.min(maxTarget, predictedDist) : motion.distance
      const remaining = Math.max(0, maxTarget - curDist)
      if (remaining <= 1) {
        expectedSpeed = 0
      } else {
        const curVel = isShapeChanged || isResuming ? speedAtHorizon : motion.velocity
        const brakeDecel = curVel * curVel / (2 * remaining)
        if (brakeDecel >= BRAKE_MIN_DECEL) {
          const brakeSpeed = Math.sqrt(Math.max(0, 2 * Math.min(MAX_BRAKE_DECEL, brakeDecel) * remaining))
          expectedSpeed = Math.min(expectedSpeed, brakeSpeed)
        }
      }
    }
    target = Math.min(maxTarget, Math.max(0, predictedDist))
    if (target >= maxTarget && motion.distance >= maxTarget - 1) expectedSpeed = 0
  }

  const error = target - motion.distance
  const isFarOff = !Number.isFinite(motion.distance) ||
    Math.abs(error) > Math.max(SNAP_MIN_METERS, tracker.speed * SNAP_SECONDS)

  let nextDistance: number
  if (isShapeChanged || isResuming || isFarOff) {
    motion.shape = tracker.shape
    motion.lastDistance = NaN
    motion.heldDistance = null
    motion.velocity = expectedSpeed
    if (isShapeChanged) motion.segmentIndex = 0
    nextDistance = target
  } else if (isStopped) {
    const desiredVel = Math.max(-2, Math.min(8, error / STOP_CORRECTION_SECONDS))
    const maxDv = STOP_MAX_VEL_CHANGE_PER_SEC * frameSeconds
    motion.velocity += Math.max(-maxDv, Math.min(maxDv, desiredVel - motion.velocity))
    if (Math.abs(error) < 0.1 && Math.abs(motion.velocity) < 0.1) {
      motion.velocity = 0
      nextDistance = target
    } else {
      nextDistance = Math.min(length, Math.max(0, motion.distance + motion.velocity * frameSeconds))
    }
  } else {
    const rawDesired = expectedSpeed + error / CORRECTION_SECONDS
    const minVel = expectedSpeed > 3 ? expectedSpeed * 0.6 : 0
    const maxVel = Math.max(expectedSpeed * 1.4, expectedSpeed + 8)
    const desiredVel = Math.max(minVel, Math.min(maxVel, rawDesired))
    const maxDv = MAX_VEL_CHANGE_PER_SEC * frameSeconds
    motion.velocity += Math.max(-maxDv, Math.min(maxDv, desiredVel - motion.velocity))
    motion.velocity = Math.max(0, motion.velocity)
    nextDistance = Math.min(maxTarget, Math.max(0, motion.distance + motion.velocity * frameSeconds))
    if (nextDistance >= maxTarget) motion.velocity = 0
  }

  placeOnShape(motion, shape, nextDistance)
  return isStopped && tracker.isAtStop
}
