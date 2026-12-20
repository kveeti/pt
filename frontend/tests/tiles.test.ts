import assert from "node:assert/strict"
import test from "node:test"
import {
  emptyTileRange,
  metersBetween,
  regionalOverviewTiles,
  tileBoundsFeature,
  tileKeys,
  updateTileRange,
  WIDE_WILDCARD
} from "../src/map/tiles.ts"

test("updateTileRange detects changes and returns stable tile keys", () => {
  const range = emptyTileRange()
  const first = updateTileRange(range, 24.9, 60.15, 24.98, 60.2, 10, 0)
  assert.equal(first, true)
  assert.ok(range.keys.length > 0)
  assert.ok(range.keys.every((k) => k.startsWith("10/")))

  const second = updateTileRange(range, 24.9, 60.15, 24.98, 60.2, 10, 0)
  assert.equal(second, false)
})

test("tileKeys clamps extreme coordinates and regionalOverviewTiles stays bounded", () => {
  const keys = tileKeys(-180, -90, 180, 90, 2, 0)
  assert.equal(keys.length, 16)

  const regional = regionalOverviewTiles(24.9, 60.15, 25.0, 60.2, 35_000)
  assert.ok(regional.length > 0 && regional.length < 25)
  assert.ok(regional.every((k) => k.startsWith("8/")))
})

test("tileBoundsFeature skips wildcard and metersBetween is accurate", () => {
  assert.equal(tileBoundsFeature(WIDE_WILDCARD, "wide"), null)
  const feature = tileBoundsFeature("10/583/296", "detail")
  assert.ok(feature !== null && feature.geometry.coordinates.length === 5)

  const distance = metersBetween(24.94, 60.17, 24.94, 60.18)
  assert.ok(Math.abs(distance - 1113.2) < 1)
})
