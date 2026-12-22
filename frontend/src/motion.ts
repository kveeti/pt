import { createMotion, type Motion, type Sample, type Shape, shapeCoordinates, splitShapeCoordinates } from "./motion/geometry.ts"
import { createMetroTracker, type MetroTracker, stepMetro, updateMetroTracker } from "./motion/metro.ts"
import { createRoadTracker, type RoadTracker, stepRoad, updateRoadTracker } from "./motion/road.ts"
import { createTrainTracker, stepTrain, type TrainTracker, updateTrainTracker } from "./motion/train.ts"

export { createMotion, type Motion, type Sample, type Shape, shapeCoordinates, splitShapeCoordinates }
export type { MetroTracker, RoadTracker, TrainTracker }

export type Tracker = RoadTracker | TrainTracker | MetroTracker

const trackerKindFor = (mode: string): Tracker["kind"] =>
  mode === "train" ? "train" : mode === "metro" ? "metro" : "road"

export const createTracker = (sample: Sample, nowMs: number): Tracker => {
  const kind = trackerKindFor(sample.mode)
  if (kind === "train") return createTrainTracker(sample, nowMs)
  if (kind === "metro") return createMetroTracker(sample, nowMs)
  return createRoadTracker(sample)
}

export const updateTracker = (tracker: Tracker, sample: Sample, nowMs: number): Tracker => {
  if (tracker.kind !== trackerKindFor(sample.mode)) {
    return createTracker(sample, nowMs)
  }
  if (tracker.kind === "train") {
    updateTrainTracker(tracker, sample, nowMs)
  } else if (tracker.kind === "metro") {
    updateMetroTracker(tracker, sample, nowMs)
  } else {
    updateRoadTracker(tracker, sample)
  }
  return tracker
}

export const stepMotion = (
  motion: Motion,
  tracker: Tracker,
  shape: Shape | null,
  nowMs: number,
  clockOffsetMs: number,
  frameSeconds: number,
  isResuming: boolean
): boolean => {
  if (tracker.kind === "train") {
    return stepTrain(motion, tracker, shape, nowMs, frameSeconds, isResuming)
  }
  if (tracker.kind === "metro") {
    return stepMetro(motion, tracker, shape, nowMs, frameSeconds, isResuming)
  }
  return stepRoad(motion, tracker, shape, nowMs, clockOffsetMs, frameSeconds, isResuming)
}
