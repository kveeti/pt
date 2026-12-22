import assert from "node:assert/strict"
import test from "node:test"
import type { StopTile } from "../src/map/protocol.ts"
import { StopStore, type StopTileBounds } from "../src/map/stops.ts"

const flushMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

test("StopStore ref-counts shared stops and hubs across overlapping tiles during eviction", async () => {
  let bounds: StopTileBounds = { west: 24.93, south: 60.16, east: 24.95, north: 60.18, zoom: 14 }
  const tiles = new Map<string, StopTile>()
  const sharedStop = { id: "s:shared", name: "Central", code: "H1", lon: 24.94, lat: 60.17, place: "place:1" }
  const onlyFirst = { id: "s:first", name: "North", code: "H2", lon: 24.94, lat: 60.175, place: "place:2" }
  const onlySecond = { id: "s:second", name: "East", code: "H3", lon: 25.5, lat: 60.5, place: "place:3" }
  const sharedHub = { id: "place:1", name: "Central Hub", lon: 24.94, lat: 60.17, isHub: true, expandZoom: 16 }

  const store = new StopStore({
    getBounds: () => bounds,
    isGestureActive: () => true,
    getSpecialSelection: () => ({ selectedId: null, routeStops: new Set(), passedStops: new Set() }),
    maxStopTiles: 1,
    fetchers: {
      fetchStopTile: async (url) => {
        const key = url.replace("/api/tiles/stops/", "")
        const found = tiles.get(key)
        if (found !== undefined) return found
        return tiles.values().next().value!
      },
      fetchDotTile: async () => new ArrayBuffer(0)
    }
  })

  tiles.set("first", { stops: [sharedStop, onlyFirst], places: [sharedHub] })
  store.loadVisibleTiles()
  await flushMicrotasks()

  assert.equal(store.trackedStops.has("s:shared"), true)
  assert.equal(store.trackedStops.has("s:first"), true)
  assert.equal(store.hubStops.has("place:1"), true)

  tiles.clear()
  tiles.set("second", { stops: [sharedStop, onlySecond], places: [sharedHub] })
  bounds = { west: 25.49, south: 60.49, east: 25.51, north: 60.51, zoom: 14 }
  store.loadVisibleTiles()
  await flushMicrotasks()

  assert.equal(store.trackedStops.has("s:first"), false)
  assert.equal(store.trackedStops.has("s:shared"), true)
  assert.equal(store.trackedStops.has("s:second"), true)
  assert.equal(store.hubStops.has("place:1"), true)
  store.dispose()
})

test("StopStore preserves selected and route stops during knownPositions LRU eviction", () => {
  const selection = {
    selectedId: "s:sel" as string | null,
    routeStops: new Set(["s:route"]),
    passedStops: new Set<string>()
  }
  const store = new StopStore({
    getBounds: () => ({ west: 24, south: 60, east: 25, north: 61, zoom: 14 }),
    isGestureActive: () => false,
    getSpecialSelection: () => selection,
    maxKnownPositions: 3
  })

  store.rememberPosition("s:sel", "Selected", [24.9, 60.1])
  store.rememberPosition("s:route", "Route", [24.91, 60.11])
  store.rememberPosition("s:old", "Old", [24.92, 60.12])
  store.rememberPosition("s:new", "New", [24.93, 60.13])

  assert.equal(store.knownPositions.has("s:sel"), true)
  assert.equal(store.knownPositions.has("s:route"), true)
  assert.equal(store.knownPositions.has("s:old"), false)
  assert.equal(store.knownPositions.has("s:new"), true)

  store.updateSpecialStops()
  assert.deepEqual(store.specialStops.map((s) => s.stop.id).sort(), ["s:route", "s:sel"])
})
