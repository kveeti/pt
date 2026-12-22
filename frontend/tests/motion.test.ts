import assert from "node:assert/strict"
import test from "node:test"
import {
  createMotion,
  createTracker,
  type Sample,
  type Shape,
  splitShapeCoordinates,
  stepMotion,
  updateTracker
} from "../src/motion.ts"

const straightShape = (lengthMeters = 5000): Shape => ({
  coordinates: new Float64Array([24.94, 60.17, 24.94, 60.17 + lengthMeters / 111_320]),
  distances: new Float32Array([0, lengthMeters])
})

const sample = (overrides: Partial<Sample>): Sample => ({
  time: 1000,
  mode: "bus",
  lon: 24.94,
  lat: 60.17,
  speed: 0,
  heading: 0,
  acceleration: null,
  shape: "hsl:s1",
  distance: 100,
  stopDistance: null,
  isDoorOpen: false,
  isAtStop: false,
  ...overrides
})

test("road tracker keeps seenAt fresh on stopped repeats so departure stays responsive", () => {
  let tracker = createTracker(sample({ time: 1000, speed: 0, distance: 100 }), 1_000_000)
  for (let t = 1001; t <= 1060; t++) {
    tracker = updateTracker(tracker, sample({ time: t, speed: 0, distance: 100, isAtStop: true }), t * 1000)
  }
  assert.equal(tracker.kind, "road")
  assert.equal(tracker.seenAt, 1_060_000)

  tracker = updateTracker(tracker, sample({ time: 1061, speed: null, distance: 110, lat: 60.17009 }), 1_061_000)
  assert.equal(tracker.kind, "road")
  assert.equal(tracker.maxPredictMs, 4000)
  assert.equal(tracker.correctionSeconds, 1.5)
  assert.ok(tracker.speed > 1, `expected derived speed > 1 m/s after stop, got ${tracker.speed}`)
})

test("road tracker sanitizes non-finite telemetry inputs", () => {
  const tracker = createTracker(
    sample({ speed: Infinity, heading: NaN, acceleration: Infinity, stopDistance: NaN }),
    1_000_000
  )
  assert.equal(tracker.kind, "road")
  assert.equal(tracker.speed, 0)
  assert.equal(tracker.acceleration, 0)
})

test("road tracker decays speed-less vehicle to stopped when position repeats", () => {
  let tracker = createTracker(sample({ time: 1000, speed: null, heading: null, distance: 100 }), 1_000_000)
  tracker = updateTracker(
    tracker,
    sample({ time: 1005, speed: null, heading: null, distance: 150, lat: 60.17045 }),
    1_005_000
  )
  assert.equal(tracker.kind, "road")
  assert.ok(tracker.speed > 5)

  tracker = updateTracker(
    tracker,
    sample({ time: 1012, speed: null, heading: null, distance: 150, lat: 60.17045, isAtStop: true }),
    1_012_000
  )
  const motion = createMotion(24.94, 60.17045)
  const isAtStop = stepMotion(motion, tracker, straightShape(), 1_012_000, 0, 0.05, true)
  assert.equal(tracker.speed, 0)
  assert.equal(isAtStop, true)
})

test("train tracker ignores backward cab glitches and stale duplicate pings without rubber-banding", () => {
  const shape = straightShape(10_000)
  let tracker = createTracker(
    sample({ mode: "train", shape: "vr:s1", time: 1000, speed: 50, distance: 1000 }),
    1_001_000
  )
  const motion = createMotion(24.94, 60.17)
  stepMotion(motion, tracker, shape, 1_001_000, 0, 0.05, true)

  let maxDistance = motion.distance
  let minStepDelta = Infinity
  let now = 1_001_000
  const advanceTo = (targetNow: number) => {
    while (now < targetNow) {
      now += 50
      const prev = motion.distance
      stepMotion(motion, tracker, shape, now, 0, 0.05, false)
      minStepDelta = Math.min(minStepDelta, motion.distance - prev)
      maxDistance = Math.max(maxDistance, motion.distance)
    }
  }

  advanceTo(1_005_000)
  tracker = updateTracker(tracker, sample({ mode: "train", shape: "vr:s1", time: 1004, speed: 50, distance: 1200 }), now)

  advanceTo(1_006_000)
  tracker = updateTracker(tracker, sample({ mode: "train", shape: "vr:s1", time: 1005, speed: 50, distance: 1201.5 }), now)

  advanceTo(1_007_000)
  tracker = updateTracker(tracker, sample({ mode: "train", shape: "vr:s1", time: 1006, speed: 50, distance: 1000 }), now)

  advanceTo(1_013_000)
  tracker = updateTracker(tracker, sample({ mode: "train", shape: "vr:s1", time: 1012, speed: 50, distance: 1600 }), now)
  advanceTo(1_016_000)

  assert.ok(minStepDelta >= 0, `train moved backwards by ${minStepDelta}m`)
  assert.ok(maxDistance > 1600, `expected train to keep gliding smoothly past 1600m, got ${maxDistance}`)
})

test("train tracker glides through long dead zone without stopping and brakes cleanly at stopDistance", () => {
  const shape = straightShape(5000)
  const tracker = createTracker(
    sample({ mode: "train", shape: "vr:s1", time: 1000, speed: 20, distance: 1000, stopDistance: 1300 }),
    1_001_500
  )
  const motion = createMotion(24.94, 60.17)
  stepMotion(motion, tracker, shape, 1_001_500, 0, 0.05, true)

  let now = 1_001_500
  let midCruiseSpeed = 0
  for (let i = 0; i < 600; i++) {
    now += 50
    const prev = motion.distance
    stepMotion(motion, tracker, shape, now, 0, 0.05, false)
    if (i === 120) midCruiseSpeed = (motion.distance - prev) / 0.05
  }

  assert.ok(midCruiseSpeed > 12, `expected smooth cruise during 6s silence, got ${midCruiseSpeed} m/s`)
  assert.ok(motion.distance <= 1300.01, `train overshot stopDistance: ${motion.distance}`)
  assert.ok(motion.distance >= 1290, `train stopped far short of stopDistance: ${motion.distance}`)
})

test("train tracker re-anchors when a trip restarts on the same shape", () => {
  const shape = straightShape(20_000)
  let tracker = createTracker(
    sample({ mode: "train", shape: "vr:s1", time: 1000, speed: 30, distance: 15_000 }),
    1_001_000
  )
  tracker = updateTracker(
    tracker,
    sample({ mode: "train", shape: "vr:s1", time: 1010, speed: 10, distance: 50 }),
    1_011_000
  )
  assert.equal(tracker.kind, "train")
  assert.equal(tracker.anchorDist, 50)
})

test("metro tracker ignores block oscillations, detects station dwell despite stale speed, and departs smoothly", () => {
  const shape = straightShape(5000)
  let tracker = createTracker(
    sample({ mode: "metro", shape: "hsl:m1", time: 1000, speed: 22, distance: 1000, stopDistance: 1200, isAtStop: false }),
    1_000_000
  )
  const motion = createMotion(24.94, 60.17)
  stepMotion(motion, tracker, shape, 1_000_000, 0, 0.05, true)

  let now = 1_000_000
  let minDelta = Infinity
  const runUntil = (targetNow: number) => {
    let lastAtStop = false
    while (now < targetNow) {
      now += 50
      const prev = motion.distance
      lastAtStop = stepMotion(motion, tracker, shape, now, 0, 0.05, false)
      minDelta = Math.min(minDelta, motion.distance - prev)
    }
    return lastAtStop
  }

  runUntil(1_002_000)
  tracker = updateTracker(
    tracker,
    sample({ mode: "metro", shape: "hsl:m1", time: 1002, speed: 26, distance: 1050, stopDistance: 1200, isAtStop: false }),
    now
  )
  tracker = updateTracker(
    tracker,
    sample({ mode: "metro", shape: "hsl:m1", time: 1002, speed: 22, distance: 1000, stopDistance: 1200, isAtStop: false }),
    now
  )
  runUntil(1_005_000)
  assert.equal(tracker.kind, "metro")
  assert.equal(tracker.blockDist, 1050)
  assert.ok(minDelta >= 0, `metro reversed on block oscillation: ${minDelta}`)

  tracker = updateTracker(
    tracker,
    sample({ mode: "metro", shape: "hsl:m1", time: 1006, speed: 15.8, distance: 1130, stopDistance: 1200, isAtStop: true }),
    now
  )
  let isAtStopShown = false
  for (let s = 1; s <= 20; s++) {
    isAtStopShown = runUntil(now + 1000)
    tracker = updateTracker(
      tracker,
      sample({ mode: "metro", shape: "hsl:m1", time: 1006 + s, speed: 15.8, distance: 1130, stopDistance: 1200, isAtStop: true }),
      now
    )
  }

  assert.equal(isAtStopShown, true)
  assert.ok(motion.distance <= 1200.01 && motion.distance >= 1197, `expected metro stopped at platform 1200m, got ${motion.distance}`)

  tracker = updateTracker(
    tracker,
    sample({ mode: "metro", shape: "hsl:m1", time: 1027, speed: 2.5, distance: 1270, stopDistance: 2800, isAtStop: true }),
    now
  )
  const isAtStopAfterDepart = runUntil(now + 7000)
  assert.equal(isAtStopAfterDepart, false)
  assert.ok(motion.velocity > 8, `expected metro to ignore dwell-polluted 2.5 m/s and accelerate, got ${motion.velocity}`)
})

test("train tracker keeps coasting through 35s frozen-coordinate repeats without snapping back", () => {
  const shape = straightShape(10_000)
  let tracker = createTracker(
    sample({ mode: "train", shape: "vr:s1", time: 1000, speed: 50, distance: 2000 }),
    1_001_500
  )
  const motion = createMotion(24.94, 60.17)
  stepMotion(motion, tracker, shape, 1_001_500, 0, 0.05, true)

  let now = 1_001_500
  let minStepDelta = Infinity
  for (let s = 1; s <= 35; s++) {
    for (let f = 0; f < 20; f++) {
      now += 50
      const prev = motion.distance
      stepMotion(motion, tracker, shape, now, 0, 0.05, false)
      minStepDelta = Math.min(minStepDelta, motion.distance - prev)
    }
    if (s === 15 || s === 35) {
      tracker = updateTracker(
        tracker,
        sample({ mode: "train", shape: "vr:s1", time: 1000 + s, speed: 50, distance: 2000 }),
        now
      )
    }
  }

  assert.ok(minStepDelta >= 0, `train snapped backwards on frozen coordinate: ${minStepDelta}`)
  assert.ok(motion.distance > 3500, `expected train to coast smoothly past 3500m, got ${motion.distance}`)
})

test("metro tracker detects station dwell even when block sits past the GTFS stop point", () => {
  const shape = straightShape(5000)
  let tracker = createTracker(
    sample({ mode: "metro", shape: "hsl:m1", time: 1000, speed: 12, distance: 1050, stopDistance: 2500, isAtStop: true }),
    1_000_000
  )
  const motion = createMotion(24.94, 60.17)
  stepMotion(motion, tracker, shape, 1_000_000, 0, 0.05, true)

  let now = 1_000_000
  let isAtStopShown = false
  for (let s = 1; s <= 12; s++) {
    for (let f = 0; f < 20; f++) {
      now += 50
      isAtStopShown = stepMotion(motion, tracker, shape, now, 0, 0.05, false)
    }
    tracker = updateTracker(
      tracker,
      sample({ mode: "metro", shape: "hsl:m1", time: 1000 + s, speed: 12, distance: 1050, stopDistance: 2500, isAtStop: true }),
      now
    )
  }

  assert.equal(isAtStopShown, true)
  assert.equal(tracker.kind, "metro")
  assert.equal(tracker.isDwelling, true)
})

test("road tracker suppresses small GPS jitter on speed-less buses while isAtStop is true", () => {
  let tracker = createTracker(
    sample({ time: 1000, speed: null, heading: null, distance: 100, isAtStop: true }),
    1_000_000
  )
  tracker = updateTracker(
    tracker,
    sample({ time: 1003, speed: null, heading: null, distance: 108, lat: 60.17007, isAtStop: true }),
    1_003_000
  )
  assert.equal(tracker.kind, "road")
  assert.equal(tracker.speed, 0)
  assert.equal(tracker.distance, 100)
  assert.equal(tracker.seenAt, 1_003_000)

  tracker = updateTracker(
    tracker,
    sample({ time: 1006, speed: null, heading: null, shape: "hsl:s2", distance: 10, lat: 60.17002, isAtStop: true }),
    1_006_000
  )
  assert.equal(tracker.kind, "road")
  assert.equal(tracker.shape, "hsl:s2")
  assert.equal(tracker.distance, 10)
})

test("train tracker settles cleanly after 60s of permanently frozen GPS without sawtooth snapping", () => {
  const shape = straightShape(10_000)
  let tracker = createTracker(
    sample({ mode: "train", shape: "vr:s1", time: 1000, speed: 10, distance: 1000 }),
    1_001_500
  )
  const motion = createMotion(24.94, 60.17)
  stepMotion(motion, tracker, shape, 1_001_500, 0, 0.05, true)

  let now = 1_001_500
  let maxJump = 0
  let minStepDelta = Infinity
  for (let s = 1; s <= 150; s++) {
    for (let f = 0; f < 20; f++) {
      now += 50
      const prev = motion.distance
      stepMotion(motion, tracker, shape, now, 0, 0.05, false)
      const delta = motion.distance - prev
      maxJump = Math.max(maxJump, Math.abs(delta))
      minStepDelta = Math.min(minStepDelta, delta)
    }
    tracker = updateTracker(
      tracker,
      sample({ mode: "train", shape: "vr:s1", time: 1000 + s, speed: 10, distance: 1000 }),
      now
    )
  }

  assert.ok(maxJump < 5, `expected no sawtooth snap after 60s frozen GPS, got ${maxJump}m jump`)
  assert.ok(minStepDelta >= 0, `train moved backwards on frozen GPS: ${minStepDelta}`)
  assert.ok(motion.velocity < 0.2, `expected train to settle to rest after 60s, got ${motion.velocity} m/s`)
})

test("train tracker absorbs delayed mid-gap ping without snapping backwards", () => {
  const shape = straightShape(20_000)
  let tracker = createTracker(
    sample({ mode: "train", shape: "vr:s1", time: 1000, speed: 50, distance: 5000 }),
    1_001_500
  )
  const motion = createMotion(24.94, 60.17)
  stepMotion(motion, tracker, shape, 1_001_500, 0, 0.05, true)

  let now = 1_001_500
  let minStepDelta = Infinity
  let maxJump = 0
  const advance = (seconds: number) => {
    for (let i = 0; i < seconds * 20; i++) {
      now += 50
      const prev = motion.distance
      stepMotion(motion, tracker, shape, now, 0, 0.05, false)
      const delta = motion.distance - prev
      minStepDelta = Math.min(minStepDelta, delta)
      maxJump = Math.max(maxJump, Math.abs(delta))
    }
  }

  advance(38)
  tracker = updateTracker(
    tracker,
    sample({ mode: "train", shape: "vr:s1", time: 1038, speed: 50, distance: 5620 }),
    now
  )
  advance(15)

  assert.ok(minStepDelta >= 0, `train snapped backwards on delayed mid-gap ping: ${minStepDelta}`)
  assert.ok(maxJump < 10, `expected smooth correction on delayed mid-gap ping, got ${maxJump}m jump`)
})

test("trackers preserve reported heading without a loaded shape even when stopped", () => {
  for (const mode of ["bus", "train", "metro"] as const) {
    const tracker = createTracker(
      sample({ mode, time: 1000, speed: 0, heading: 135, shape: "s1", distance: 100, isAtStop: true }),
      1_000_000
    )
    const motion = createMotion(24.94, 60.17)
    stepMotion(motion, tracker, null, 1_000_000, 0, 0.05, true)
    assert.equal(motion.heading, 135, `expected ${mode} heading without shape`)
  }
})

test("road tracker departs smoothly after stopped repeats and accelerates without surging or braking", () => {
  const shape = straightShape(5000)
  let tracker = createTracker(
    sample({ time: 1000, speed: 0, acceleration: null, shape: "oulu:15", distance: 100, isAtStop: true }),
    1_000_000
  )
  const motion = createMotion(24.94, 60.17)
  stepMotion(motion, tracker, shape, 1_000_000, 0, 0.05, true)

  let now = 1_000_000
  const stepSeconds = (secs: number) => {
    let maxVel = 0
    let minVel = Infinity
    for (let i = 0; i < secs * 20; i++) {
      now += 50
      stepMotion(motion, tracker, shape, now, 0, 0.05, false)
      maxVel = Math.max(maxVel, motion.velocity)
      minVel = Math.min(minVel, motion.velocity)
    }
    return { maxVel, minVel }
  }

  for (let s = 1; s <= 20; s++) {
    stepSeconds(1)
    tracker = updateTracker(
      tracker,
      sample({ time: 1000 + s, speed: 0, acceleration: null, shape: "oulu:15", distance: 100, isAtStop: true }),
      now
    )
  }

  const pings: ReadonlyArray<readonly [number, number, number]> = [
    [1022, 6, 105],
    [1025, 8, 126],
    [1028, 10, 153],
    [1031, 12, 186]
  ]
  for (const [t, spd, dist] of pings) {
    stepSeconds(t - now / 1000)
    tracker = updateTracker(
      tracker,
      sample({ time: t, speed: spd, acceleration: null, shape: "oulu:15", distance: dist }),
      now
    )
    const { maxVel, minVel } = stepSeconds(2)
    assert.ok(maxVel < spd + 4, `surged to ${maxVel.toFixed(1)} m/s at reported speed ${spd} m/s`)
    assert.ok(minVel > spd - 3, `braked to ${minVel.toFixed(1)} m/s at reported speed ${spd} m/s`)
  }
})

test("road tracker brakes smoothly into a stop when slowing down in a stop zone", () => {
  const shape = straightShape(5000)
  let tracker = createTracker(
    sample({ time: 1000, speed: 12.83, acceleration: null, shape: "waltti:1", distance: 100, isAtStop: false }),
    1_000_000
  )
  const motion = createMotion(24.94, 60.17)
  stepMotion(motion, tracker, shape, 1_000_000, 0, 0.05, true)

  let now = 1_000_000
  let maxDistance = motion.distance
  const advance = (secs: number) => {
    for (let i = 0; i < secs * 20; i++) {
      now += 50
      stepMotion(motion, tracker, shape, now, 0, 0.05, false)
      maxDistance = Math.max(maxDistance, motion.distance)
    }
  }

  const arrival: ReadonlyArray<readonly [number, number, number, boolean]> = [
    [1002, 10.83, 122.8, false],
    [1004, 7.92, 140.8, true],
    [1006, 2.78, 150.8, true],
    [1008, 0.14, 152.5, true]
  ]
  for (const [t, spd, dist, isAtStop] of arrival) {
    advance(2)
    tracker = updateTracker(
      tracker,
      sample({ time: t, speed: spd, acceleration: null, shape: "waltti:1", distance: dist, isAtStop }),
      now
    )
  }
  advance(5)

  assert.ok(maxDistance - 152.5 < 4, `overshot stop by ${(maxDistance - 152.5).toFixed(2)}m`)
  assert.ok(Math.abs(motion.distance - 152.5) < 0.5, `did not settle on stop: ${motion.distance}`)
})

test("splitShapeCoordinates splits a route polyline cleanly at the vehicle distance", () => {
  const shape: Shape = {
    coordinates: new Float64Array([24.9, 60.1, 25.0, 60.1, 25.1, 60.2]),
    distances: new Float32Array([0, 1000, 2000])
  }
  const mid = splitShapeCoordinates(shape, 500)
  assert.deepEqual(mid.passed, [[24.9, 60.1], [24.95, 60.1]])
  assert.deepEqual(mid.remaining, [[24.95, 60.1], [25.0, 60.1], [25.1, 60.2]])

  const start = splitShapeCoordinates(shape, 0)
  assert.equal(start.passed.length, 0)
  assert.equal(start.remaining.length, 3)

  const end = splitShapeCoordinates(shape, 2000)
  assert.equal(end.passed.length, 3)
  assert.equal(end.remaining.length, 0)
})
