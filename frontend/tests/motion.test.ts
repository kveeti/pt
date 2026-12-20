import assert from "node:assert/strict"
import test from "node:test"
import { type Motion, planFor, type Sample, type Shape, step, toReport } from "../src/motion.ts"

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

test("toReport keeps seenAt fresh on stopped repeats so departure does not inflate sentGap", () => {
  const r0 = toReport(sample({ time: 1000, speed: 0, distance: 100 }), undefined)
  // Bus sits at a red light for 60 seconds sending identical coordinates every second.
  let current = r0
  for (let t = 1001; t <= 1060; t++) {
    current = toReport(sample({ time: t, speed: 0, distance: 100, isAtStop: true }), current)
  }
  assert.equal(current.seenAt, 1060 * 1000)

  // Bus pulls away at t = 1061 (1 second after last stopped ping) moving 10m with speed unknown.
  const moving = toReport(sample({ time: 1061, speed: null, distance: 110, lat: 60.17009 }), current)
  // sentGap is 1s (not 61s), so maxPredictMs stays tight (4s) and correctionSeconds stays snappy (1.5s).
  assert.equal(moving.maxPredictMs, 4000)
  assert.equal(moving.correctionSeconds, 1.5)
  assert.ok(moving.speed > 1, `expected derived speed > 1 m/s after stop, got ${moving.speed}`)
})

test("toReport sanitizes non-finite telemetry inputs", () => {
  const report = toReport(
    sample({ speed: Infinity, heading: NaN, acceleration: Infinity, stopDistance: NaN }),
    undefined
  )
  assert.equal(report.speed, 0)
  assert.equal(report.acceleration, 0)
  assert.equal(report.stopDistance, null)
})

test("step brakes smoothly toward stopDistance and never overshoots", () => {
  const shape: Shape = {
    coordinates: new Float64Array([24.94, 60.17, 24.94, 60.175]),
    distances: new Float32Array([0, 556.6])
  }
  const report = toReport(
    sample({ time: 1000, mode: "train", speed: 20, distance: 200, stopDistance: 250 }),
    undefined
  )
  const motion: Motion = {
    lon: 24.94,
    lat: 60.17,
    shape: "hsl:s1",
    distance: 200,
    lastDistance: NaN,
    segmentIndex: 0,
    heldDistance: null,
    heading: null
  }
  const plan = planFor(report)
  assert.equal(plan.kind, "moving")
  step(motion, report, shape, plan, 10_000, 0.016, true)
  assert.ok(motion.distance <= 250, `expected distance <= 250, got ${motion.distance}`)
})
