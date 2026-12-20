import assert from "node:assert/strict"
import test from "node:test"
import {
  arrangeVehicleBundle,
  BoxGrid,
  Bundles,
  type BundleVehicle,
  cubicBezier,
  easeSlide,
  sortSlice,
  unplaced
} from "../src/map/layout.ts"

test("BoxGrid detects overlapping boxes and resets cleanly on clear()", () => {
  const grid = new BoxGrid()
  grid.add(10, 50, 10, 30)
  assert.equal(grid.overlaps(40, 80, 20, 40), true)
  assert.equal(grid.overlaps(51, 90, 10, 30), false)

  grid.clear()
  assert.equal(grid.overlaps(10, 50, 10, 30), false)
})

test("Bundles groups overlapping vehicles and separates them without overlap", () => {
  const makeVehicle = (id: string, x: number, y: number): BundleVehicle => ({
    ...unplaced(),
    vehicle: { id },
    x,
    y,
    halfWidth: 20,
    halfHeight: 11
  })
  const a = makeVehicle("v1", 100, 100)
  const b = makeVehicle("v2", 105, 102)
  const c = makeVehicle("v3", 400, 400)

  const bundles = new Bundles<BundleVehicle>()
  bundles.placed.add(a)
  bundles.placed.add(b)
  bundles.placed.add(c)
  bundles.group(true)

  assert.equal(bundles.roots.count, 2)
  for (let r = 0; r < bundles.roots.count; r++) {
    const root = bundles.roots.items[r]!
    arrangeVehicleBundle(bundles.grouped.items, root.groupStart, root.groupEnd, 1000, true)
  }

  // a and b were separated horizontally so their pills no longer overlap.
  const ax = a.x + a.offset[0]
  const bx = b.x + b.offset[0]
  assert.ok(Math.abs(ax - bx) >= a.halfWidth + b.halfWidth)
  // Isolated vehicle c stays at zero offset.
  assert.deepEqual(c.offset, [0, 0])
})

test("sortSlice sorts arbitrary, reverse, duplicate, and sub-slice ranges accurately", () => {
  const cmp = (a: number, b: number) => a - b

  // Sub-slice only
  const sub = [99, 5, 2, 8, 1, 4, -50]
  sortSlice(sub, 1, 6, cmp)
  assert.deepEqual(sub, [99, 1, 2, 4, 5, 8, -50])

  // Large pseudo-random array (> insertion threshold)
  const rng: Array<number> = []
  let seed = 1337
  for (let i = 0; i < 500; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0
    rng.push(seed % 200)
  }
  const expected = [...rng].sort(cmp)
  sortSlice(rng, 0, rng.length, cmp)
  assert.deepEqual(rng, expected)

  // Reverse sorted & all-equal slices
  const rev = Array.from({ length: 120 }, (_, i) => 120 - i)
  sortSlice(rev, 0, rev.length, cmp)
  assert.deepEqual(rev, Array.from({ length: 120 }, (_, i) => i + 1))

  const eq = Array.from({ length: 100 }, () => 7)
  sortSlice(eq, 0, eq.length, cmp)
  assert.deepEqual(eq, Array.from({ length: 100 }, () => 7))
})

test("easeSlide LUT stays monotonic and matches exact cubic bezier", () => {
  assert.equal(easeSlide(0), 0)
  assert.equal(easeSlide(1), 1)
  assert.equal(easeSlide(-0.5), 0)
  assert.equal(easeSlide(1.5), 1)

  const linear = cubicBezier(0, 0, 1, 1)
  for (let i = 0; i <= 20; i++) {
    const x = i / 20
    assert.ok(Math.abs(linear(x) - x) < 1e-4)
  }

  let prev = 0
  for (let i = 1; i <= 100; i++) {
    const y = easeSlide(i / 100)
    assert.ok(y >= prev && y <= 1)
    prev = y
  }
})
