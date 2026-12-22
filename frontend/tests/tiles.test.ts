import assert from "node:assert/strict"
import test from "node:test"
import {
  emptyTileRange,
  MAX_WANTED_OVERVIEW,
  MAX_WANTED_TILES,
  metersBetween,
  regionalOverviewTiles,
  selectWantedTiles,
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

test("selectWantedTiles never exceeds server limits on 1440p, 4K, or extreme viewports", () => {
  const options = {
    detailTileZoom: 10,
    detailMinZoom: 9,
    detailMinPadMeters: 800,
    offscreenMargin: 0.25,
    regionalMinZoom: 8,
    regionalMaxZoom: 12,
    regionalRadiusMeters: 100_000,
    regionalMidRadiusMeters: 35_000
  }
  const qhd = selectWantedTiles(23.1, 59.6, 26.7, 60.7, 9, options)
  assert.ok(qhd.tiles.length <= MAX_WANTED_TILES, `qhd tiles=${qhd.tiles.length}`)
  assert.ok(qhd.overview.length <= MAX_WANTED_OVERVIEW, `qhd overview=${qhd.overview.length}`)
  assert.ok(qhd.tiles.length > 0)

  const huge = selectWantedTiles(18.0, 58.0, 32.0, 63.0, 9, options)
  assert.equal(huge.tiles.length, 0)
  assert.ok(huge.overview.length > 0 && huge.overview.length <= MAX_WANTED_OVERVIEW)

  const world = selectWantedTiles(-180, -85, 180, 85, 8, options)
  assert.ok(world.tiles.length <= MAX_WANTED_TILES)
  assert.deepEqual(world.overview, [WIDE_WILDCARD])
  assert.equal(world.overviewTier, "wide")
})

test("tileBoundsFeature skips wildcard and metersBetween is accurate", () => {
  assert.equal(tileBoundsFeature(WIDE_WILDCARD, "wide"), null)
  const feature = tileBoundsFeature("10/583/296", "detail")
  assert.ok(feature !== null && feature.geometry.coordinates.length === 5)

  const distance = metersBetween(24.94, 60.17, 24.94, 60.18)
  assert.ok(Math.abs(distance - 1113.2) < 1)
})
