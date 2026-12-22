import assert from "node:assert/strict"
import test from "node:test"
import { DebugTracker } from "../src/map/debug.ts"
import { DETAIL_KIND, OVERVIEW_KIND } from "../src/map/protocol.ts"
import { pillPointerAnchor } from "../src/map/scene.ts"

test("DebugTracker aggregates sliding window rates, caps slow frames, and deduplicates status-only ticks", () => {
  const tracker = new DebugTracker(1000)
  tracker.setMode(true, true)

  tracker.recordBinary(1200, 500, DETAIL_KIND, 10)
  tracker.recordBinary(1400, 250, OVERVIEW_KIND, 5)
  tracker.recordStreamBytes(1450, 250)
  tracker.recordStreamMessage(1450)
  tracker.recordDraw(1450, 4.5)

  tracker.beginAnimationFrame(1000)
  tracker.beginAnimationFrame(1040)
  tracker.beginAnimationFrame(1090)
  tracker.beginAnimationFrame(1150)
  tracker.beginAnimationFrame(1220)

  const baseInput = {
    now: 2000,
    isShowingStats: true,
    connection: "connected" as const,
    connectCount: 1,
    zoom: 13.2,
    lat: 60.17,
    lon: 24.94,
    overviewTier: "regional" as const,
    detailTiles: new Set(["10/582/296"]),
    overviewTiles: ["8/145/74"],
    wantedTrips: [],
    wantedVehicles: [],
    trackedVehicles: 12,
    drawnVehicles: 8,
    knownVehicles: 20,
    liveTrips: 3,
    cachedShapes: 4,
    cachedStopTiles: 2
  }

  const stats = tracker.buildStats(baseInput)
  assert.ok(stats !== null)
  assert.equal(stats.sessionBytes, 1000)
  assert.equal(stats.totalBytesPerSec, 1000)
  assert.equal(stats.detailBytesPerSec, 500)
  assert.equal(stats.regionalBytesPerSec, 250)
  assert.equal(stats.streamBytesPerSec, 250)
  assert.equal(stats.drawMs, 4.5)
  assert.equal(stats.slowFrames.length, 3)

  tracker.setMode(true, false)
  const firstStatus = tracker.buildStats({ ...baseInput, isShowingStats: false })
  const duplicateStatus = tracker.buildStats({ ...baseInput, isShowingStats: false })
  assert.ok(firstStatus !== null)
  assert.equal(duplicateStatus, null)

  tracker.reset(3000)
  const afterReset = tracker.buildStats({ ...baseInput, now: 3500, isShowingStats: true })
  assert.ok(afterReset !== null)
  assert.equal(afterReset.sessionBytes, 0)
  assert.equal(afterReset.slowFrames.length, 0)
  tracker.dispose()
})

test("pillPointerAnchor traces the exact offset capsule along the heading ray across all directions", () => {
  const out = { x: 0, y: 0 }
  const halfW = 28
  const halfH = 11
  const gap = 3.2
  for (let deg = 0; deg < 360; deg += 5) {
    const rad = deg * Math.PI / 180
    const eastDir = Math.sin(rad)
    const northDir = Math.cos(rad)
    pillPointerAnchor(halfW, halfH, eastDir, northDir, gap, out)
    assert.ok(Number.isFinite(out.x) && Number.isFinite(out.y))
    const clampedX = Math.max(-(halfW - halfH), Math.min(halfW - halfH, out.x))
    const distFromSpine = Math.hypot(out.x - clampedX, out.y)
    assert.ok(Math.abs(distFromSpine - (halfH + gap)) < 1e-6, `deg=${deg} dist=${distFromSpine}`)
    const cross = out.x * -northDir - out.y * eastDir
    assert.ok(Math.abs(cross) < 1e-6, `deg=${deg} off-ray cross=${cross}`)
  }
})

test("pillPointerAnchor clears wide pill border for both chevron wings at oblique angles", () => {
  const out = { x: 0, y: 0 }
  const halfW = 28
  const halfH = 11
  const straight = halfW - halfH
  const gap = 3.0
  const baseHalfW = 3.1
  for (let deg = 0; deg < 360; deg += 5) {
    const rad = deg * Math.PI / 180
    const eastDir = Math.sin(rad)
    const northDir = Math.cos(rad)
    pillPointerAnchor(halfW, halfH, eastDir, northDir, gap, out, baseHalfW)
    const cross = out.x * -northDir - out.y * eastDir
    assert.ok(Math.abs(cross) < 1e-6, `deg=${deg} off-ray cross=${cross}`)
    for (const side of [-baseHalfW, 0, baseHalfW]) {
      const px = out.x + northDir * side
      const py = out.y + eastDir * side
      const clampedX = Math.max(-straight, Math.min(straight, px))
      const distFromSpine = Math.hypot(px - clampedX, py)
      assert.ok(distFromSpine >= halfH + gap - 1e-6, `deg=${deg} side=${side} dist=${distFromSpine}`)
    }
  }
})
