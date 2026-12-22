import { worldX, worldY } from "../MapRenderer.ts"
import { type Placed, unplaced } from "./layout.ts"
import type { Place, Stop, StopTile } from "./protocol.ts"
import { tileKeys } from "./tiles.ts"

export const STOP_TILE_ZOOM = 13
export const FAINT_STOP_MIN_ZOOM = 12
export const STOP_MIN_ZOOM = 13.5
const MAX_INFLIGHT_STOP_TILES = 6
const MAX_CACHED_STOP_TILES = 64
const MAX_CACHED_DOT_TILES = 64
const MAX_KNOWN_STOP_POSITIONS = 500

export type StopMode = NonNullable<Place["mode"]>

export interface TrackedStop extends Placed {
  readonly stop: Stop
  readonly wx: number
  readonly wy: number
  readonly place: string
  readonly placeName: string
  readonly platform: string
  label: string
  relX: number
  relY: number
  consideredAt: number
  placeAvgX: number
  placeAvgY: number
  placeMinIndex: number
}

export interface StopTileBounds {
  readonly west: number
  readonly south: number
  readonly east: number
  readonly north: number
  readonly zoom: number
}

export interface StopTileFetchers {
  readonly fetchStopTile: (url: string, signal: AbortSignal) => Promise<StopTile>
  readonly fetchDotTile: (url: string, signal: AbortSignal) => Promise<ArrayBuffer>
}

interface PendingTile {
  readonly key: string
  readonly cacheKey: string
  readonly url: string
  readonly isStops: boolean
  readonly tileZoom: number
}

const defaultFetchers: StopTileFetchers = {
  fetchStopTile: async (url, signal) => {
    const response = await fetch(url, { signal })
    if (!response.ok) throw new Error(`tile ${url}: ${response.status}`)
    return await response.json() as StopTile
  },
  fetchDotTile: async (url, signal) => {
    const response = await fetch(url, { signal })
    if (!response.ok) throw new Error(`tile ${url}: ${response.status}`)
    return await response.arrayBuffer()
  }
}

export const trackStop = (stop: Stop, placeName: string, platform: string): TrackedStop => ({
  ...unplaced(),
  stop,
  wx: worldX(stop.lon),
  wy: worldY(stop.lat),
  place: stop.place,
  placeName,
  platform,
  label: "",
  relX: 0,
  relY: 0,
  consideredAt: 0,
  placeAvgX: 0,
  placeAvgY: 0,
  placeMinIndex: -1
})

export class StopStore {
  readonly trackedStops = new Map<string, TrackedStop>()
  readonly hubStops = new Map<string, TrackedStop>()
  readonly hubExpandZoom = new Map<string, number>()
  readonly hubModes = new Map<string, ReadonlyArray<StopMode>>()
  readonly stopTileEntries = new Map<string, { readonly stops: Array<TrackedStop>; readonly hubs: Array<TrackedStop> }>()
  readonly dotTiles = new Map<string, Float32Array>()
  readonly knownPositions = new Map<string, { readonly name: string; readonly position: readonly [number, number] }>()
  specialStops: Array<TrackedStop> = []
  version = 0

  private readonly stopRefCounts = new Map<string, number>()
  private readonly hubRefCounts = new Map<string, number>()
  private readonly cachedTileKeys = new Set<string>()
  private readonly pendingTiles: Array<PendingTile> = []
  private readonly abortController = new AbortController()
  private readonly getBounds: () => StopTileBounds
  private readonly isGestureActive: () => boolean
  private readonly getSpecialSelection: () => {
    readonly selectedId: string | null
    readonly routeStops: ReadonlySet<string>
    readonly passedStops: ReadonlySet<string>
  }
  private readonly fetchers: StopTileFetchers
  private readonly maxStopTiles: number
  private readonly maxDotTiles: number
  private readonly maxKnownPositions: number
  private inFlight = 0
  private isDisposed = false

  constructor(options: {
    readonly getBounds: () => StopTileBounds
    readonly isGestureActive: () => boolean
    readonly getSpecialSelection: () => {
      readonly selectedId: string | null
      readonly routeStops: ReadonlySet<string>
      readonly passedStops: ReadonlySet<string>
    }
    readonly fetchers?: StopTileFetchers
    readonly maxStopTiles?: number
    readonly maxDotTiles?: number
    readonly maxKnownPositions?: number
  }) {
    this.getBounds = options.getBounds
    this.isGestureActive = options.isGestureActive
    this.getSpecialSelection = options.getSpecialSelection
    this.fetchers = options.fetchers ?? defaultFetchers
    this.maxStopTiles = options.maxStopTiles ?? MAX_CACHED_STOP_TILES
    this.maxDotTiles = options.maxDotTiles ?? MAX_CACHED_DOT_TILES
    this.maxKnownPositions = options.maxKnownPositions ?? MAX_KNOWN_STOP_POSITIONS
  }

  get cachedTileCount(): number {
    return this.cachedTileKeys.size
  }

  hasKnownOrTracked(id: string): boolean {
    return this.knownPositions.has(id) || this.trackedStops.has(id)
  }

  resolvePosition(id: string): [number, number] | null {
    const known = this.knownPositions.get(id)?.position
    if (known !== undefined) return [known[0], known[1]]
    const stop = this.trackedStops.get(id)?.stop ?? this.hubStops.get(id)?.stop
    return stop === undefined ? null : [stop.lon, stop.lat]
  }

  rememberPosition(id: string, name: string, position: readonly [number, number]) {
    this.knownPositions.delete(id)
    this.knownPositions.set(id, { name, position })
    if (this.knownPositions.size > this.maxKnownPositions) {
      const { selectedId, routeStops, passedStops } = this.getSpecialSelection()
      for (const key of this.knownPositions.keys()) {
        if (this.knownPositions.size <= this.maxKnownPositions) break
        if (routeStops.has(key) || passedStops.has(key) || key === selectedId) continue
        this.knownPositions.delete(key)
      }
    }
  }

  updateSpecialStops(isForcedBump = false) {
    const { selectedId, routeStops, passedStops } = this.getSpecialSelection()
    let hasSelectedPlaceMembers = false
    if (selectedId !== null && selectedId.startsWith("place:") && !this.hubStops.has(selectedId)) {
      for (const tracked of this.trackedStops.values()) {
        if (tracked.place === selectedId) {
          hasSelectedPlaceMembers = true
          break
        }
      }
    }
    const nextSpecial: Array<TrackedStop> = []
    for (const [id, { name, position }] of this.knownPositions) {
      const isSpecial = routeStops.has(id) || passedStops.has(id) || id === selectedId
      if (!isSpecial || this.trackedStops.has(id) || this.hubStops.has(id)) continue
      if (id.startsWith("place:") && (id !== selectedId || hasSelectedPlaceMembers)) continue
      nextSpecial.push(trackStop({ id, name, code: "", lon: position[0], lat: position[1], place: id }, name, ""))
    }
    let isChanged = isForcedBump || nextSpecial.length !== this.specialStops.length
    if (!isChanged) {
      for (let i = 0; i < nextSpecial.length; i++) {
        const a = nextSpecial[i]!.stop
        const b = this.specialStops[i]!.stop
        if (a.id !== b.id || a.lon !== b.lon || a.lat !== b.lat) {
          isChanged = true
          break
        }
      }
    }
    this.specialStops = nextSpecial
    if (isChanged) this.version++
  }

  loadVisibleTiles() {
    const { west, south, east, north, zoom } = this.getBounds()
    const isStops = zoom >= STOP_MIN_ZOOM
    const tileZoom = isStops ? STOP_TILE_ZOOM : zoom >= FAINT_STOP_MIN_ZOOM ? Math.floor(zoom) : null
    if (tileZoom === null) return
    const margin = this.isGestureActive() ? 0 : 1
    for (const key of tileKeys(west, south, east, north, tileZoom, margin)) {
      const cacheKey = isStops ? `stops:${key}` : `dots:${key}`
      if (this.cachedTileKeys.has(cacheKey)) continue
      this.cachedTileKeys.add(cacheKey)
      const url = isStops
        ? `/api/tiles/stops/${key.slice(key.indexOf("/") + 1)}`
        : `/api/tiles/${key}`
      this.pendingTiles.push({ key, cacheKey, url, isStops, tileZoom })
    }
    this.drainQueue()
  }

  dispose() {
    this.isDisposed = true
    this.abortController.abort()
  }

  private evictIfNeeded() {
    const { west, south, east, north, zoom } = this.getBounds()
    if (this.stopTileEntries.size > this.maxStopTiles) {
      const keep = new Set(tileKeys(west, south, east, north, STOP_TILE_ZOOM, 1))
      for (const [key, entry] of this.stopTileEntries) {
        if (this.stopTileEntries.size <= this.maxStopTiles) break
        if (keep.has(key)) continue
        this.stopTileEntries.delete(key)
        this.cachedTileKeys.delete(`stops:${key}`)
        for (const stop of entry.stops) {
          const next = (this.stopRefCounts.get(stop.stop.id) ?? 1) - 1
          if (next <= 0) {
            this.stopRefCounts.delete(stop.stop.id)
            this.trackedStops.delete(stop.stop.id)
          } else {
            this.stopRefCounts.set(stop.stop.id, next)
          }
        }
        for (const hub of entry.hubs) {
          const next = (this.hubRefCounts.get(hub.stop.id) ?? 1) - 1
          if (next <= 0) {
            this.hubRefCounts.delete(hub.stop.id)
            this.hubStops.delete(hub.stop.id)
            this.hubExpandZoom.delete(hub.stop.id)
            this.hubModes.delete(hub.stop.id)
          } else {
            this.hubRefCounts.set(hub.stop.id, next)
          }
        }
      }
    }
    if (this.dotTiles.size > this.maxDotTiles) {
      const dotZoom = Math.min(STOP_TILE_ZOOM, Math.max(FAINT_STOP_MIN_ZOOM, Math.floor(zoom)))
      const keepDots = new Set(tileKeys(west, south, east, north, dotZoom, 1))
      for (const key of this.dotTiles.keys()) {
        if (this.dotTiles.size <= this.maxDotTiles) break
        if (keepDots.has(key)) continue
        this.dotTiles.delete(key)
        this.cachedTileKeys.delete(`dots:${key}`)
      }
    }
  }

  private applyStopTile(key: string, tile: StopTile) {
    if (this.isDisposed || this.stopTileEntries.has(key)) return
    const placeNames = new Map(tile.places.map((place) => [place.id, place.name]))
    const tileStops: Array<TrackedStop> = []
    const tileHubs: Array<TrackedStop> = []
    for (const { id, name, lon, lat, isHub, expandZoom, mode, modes } of tile.places) {
      if (!isHub) continue
      if (expandZoom !== undefined) this.hubExpandZoom.set(id, expandZoom)
      if (modes !== undefined && modes.length > 1) this.hubModes.set(id, modes)
      let hub = this.hubStops.get(id)
      if (hub === undefined) {
        hub = trackStop({ id, name, code: "", lon, lat, place: id, ...(mode === undefined ? {} : { mode }) }, name, "")
        this.hubStops.set(id, hub)
      }
      this.hubRefCounts.set(id, (this.hubRefCounts.get(id) ?? 0) + 1)
      tileHubs.push(hub)
    }
    for (const stop of tile.stops) {
      let tracked = this.trackedStops.get(stop.id)
      if (tracked === undefined) {
        tracked = trackStop(stop, placeNames.get(stop.place) ?? stop.name, stop.platform ?? "")
        this.trackedStops.set(stop.id, tracked)
      }
      this.stopRefCounts.set(stop.id, (this.stopRefCounts.get(stop.id) ?? 0) + 1)
      tileStops.push(tracked)
    }
    this.stopTileEntries.set(key, { stops: tileStops, hubs: tileHubs })
    this.evictIfNeeded()
    this.updateSpecialStops(true)
  }

  private applyDotTile(key: string, buffer: ArrayBuffer) {
    if (this.isDisposed) return
    const values = new Float32Array(buffer)
    const count = values.length >>> 1
    const dots = new Float32Array(count * 4)
    for (let i = 0; i < count; i++) {
      const lon = values[i * 2]!
      const lat = values[i * 2 + 1]!
      dots[i * 4] = lon
      dots[i * 4 + 1] = lat
      dots[i * 4 + 2] = worldX(lon)
      dots[i * 4 + 3] = worldY(lat)
    }
    this.dotTiles.set(key, dots)
    this.evictIfNeeded()
    this.version++
  }

  private drainQueue() {
    if (this.isDisposed) return
    while (this.inFlight < MAX_INFLIGHT_STOP_TILES && this.pendingTiles.length > 0) {
      const next = this.pendingTiles.shift()!
      const { key, cacheKey, url, isStops, tileZoom } = next
      const { west, south, east, north, zoom } = this.getBounds()
      const currentIsStops = zoom >= STOP_MIN_ZOOM
      const currentTileZoom = currentIsStops ? STOP_TILE_ZOOM : zoom >= FAINT_STOP_MIN_ZOOM ? Math.floor(zoom) : null
      const visible = currentIsStops === isStops && currentTileZoom === tileZoom
        ? tileKeys(west, south, east, north, tileZoom, this.isGestureActive() ? 0 : 1)
        : []
      if (!visible.includes(key)) {
        this.cachedTileKeys.delete(cacheKey)
        continue
      }
      this.inFlight++
      const done = isStops
        ? this.fetchers
          .fetchStopTile(url, this.abortController.signal)
          .then((tile) => this.applyStopTile(key, tile))
          .catch(() => {
            this.cachedTileKeys.delete(cacheKey)
          })
        : this.fetchers
          .fetchDotTile(url, this.abortController.signal)
          .then((buffer) => this.applyDotTile(key, buffer))
          .catch(() => {
            this.cachedTileKeys.delete(cacheKey)
          })
      done.finally(() => {
        this.inFlight--
        this.drainQueue()
      })
    }
  }
}
