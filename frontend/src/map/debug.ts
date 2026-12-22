import { Schema } from "effect"
import type maplibregl from "maplibre-gl"
import type { GeoJSONSource } from "maplibre-gl"
import {
  type Circle,
  DETAIL_KIND,
  METERS_PER_DEGREE,
  OVERVIEW_KIND,
  WIDE_OVERVIEW_KIND
} from "./protocol.ts"
import { tileBoundsFeature } from "./tiles.ts"

export const DEBUG_REPORT_MS = 500
const DEBUG_BUCKET_MS = 500
const DEBUG_BUCKETS = 10
const DEBUG_WINDOW_MS = DEBUG_BUCKET_MS * DEBUG_BUCKETS
const SLOW_FRAME_RATIO = 1.5
const SLOW_FRAME_COUNT = 3

export const DEBUG_PLACES: Record<string, readonly [number, number]> = {
  Helsinki: [24.941, 60.170],
  Oulu: [25.472, 65.012],
  Vaasa: [21.616, 63.096],
  Turku: [22.267, 60.451],
  Tampere: [23.761, 61.498],
  Jyväskylä: [25.747, 62.242],
  Lahti: [25.661, 60.983],
  Lappeenranta: [28.187, 61.058]
}
export const DEBUG_FINLAND = "Finland"

export const DebugStats = Schema.Struct({
  connection: Schema.Literals(["connecting", "connected"]),
  connectCount: Schema.Number,
  zoom: Schema.Number,
  lat: Schema.Number,
  lon: Schema.Number,
  overviewTier: Schema.Literals(["regional", "wide"]),
  detailTiles: Schema.Array(Schema.String),
  overviewTiles: Schema.Array(Schema.String),
  wantedTrips: Schema.Array(Schema.String),
  wantedVehicles: Schema.Array(Schema.String),
  totalBytesPerSec: Schema.Number,
  detailBytesPerSec: Schema.Number,
  detailPacketsPerSec: Schema.Number,
  detailRecordsPerSec: Schema.Number,
  regionalBytesPerSec: Schema.Number,
  regionalPacketsPerSec: Schema.Number,
  regionalRecordsPerSec: Schema.Number,
  wideBytesPerSec: Schema.Number,
  widePacketsPerSec: Schema.Number,
  wideRecordsPerSec: Schema.Number,
  streamBytesPerSec: Schema.Number,
  streamMessagesPerSec: Schema.Number,
  sessionBytes: Schema.Number,
  sessionSeconds: Schema.Number,
  trackedVehicles: Schema.Number,
  drawnVehicles: Schema.Number,
  knownVehicles: Schema.Number,
  liveTrips: Schema.Number,
  cachedShapes: Schema.Number,
  cachedStopTiles: Schema.Number,
  drawMs: Schema.Number,
  gcPerSecond: Schema.Number,
  slowFrames: Schema.Array(Schema.Struct({
    ageSeconds: Schema.Number,
    gapMs: Schema.Number,
    oursMs: Schema.Number,
    mapMs: Schema.Number,
    tiles: Schema.Number,
    domChanges: Schema.Number,
    textMs: Schema.Number,
    stopsMs: Schema.Number,
    camMs: Schema.Number,
    routeMs: Schema.Number,
    layoutMs: Schema.Number,
    isGc: Schema.Boolean
  }))
})
export type DebugStats = typeof DebugStats.Type

interface DebugBucket {
  slot: number
  detailBytes: number
  detailPackets: number
  detailRecords: number
  regionalBytes: number
  regionalPackets: number
  regionalRecords: number
  wideBytes: number
  widePackets: number
  wideRecords: number
  streamBytes: number
  streamMessages: number
  maxDrawMs: number
}

interface SlowFrame {
  readonly at: number
  readonly gapMs: number
  readonly oursMs: number
  readonly mapMs: number
  readonly tiles: number
  readonly domChanges: number
  readonly textMs: number
  readonly stopsMs: number
  readonly camMs: number
  readonly routeMs: number
  readonly layoutMs: number
  readonly isGc: boolean
}

export interface DebugSnapshotInput {
  readonly now: number
  readonly isShowingStats: boolean
  readonly connection: "connecting" | "connected"
  readonly connectCount: number
  readonly zoom: number
  readonly lat: number
  readonly lon: number
  readonly overviewTier: "regional" | "wide"
  readonly detailTiles: ReadonlySet<string>
  readonly overviewTiles: ReadonlyArray<string>
  readonly wantedTrips: ReadonlyArray<string>
  readonly wantedVehicles: ReadonlyArray<string>
  readonly trackedVehicles: number
  readonly drawnVehicles: number
  readonly knownVehicles: number
  readonly liveTrips: number
  readonly cachedShapes: number
  readonly cachedStopTiles: number
}

const makeBucket = (): DebugBucket => ({
  slot: -1,
  detailBytes: 0,
  detailPackets: 0,
  detailRecords: 0,
  regionalBytes: 0,
  regionalPackets: 0,
  regionalRecords: 0,
  wideBytes: 0,
  widePackets: 0,
  wideRecords: 0,
  streamBytes: 0,
  streamMessages: 0,
  maxDrawMs: 0
})

export class DebugTracker {
  isObserving = false
  isCollectingStats = false
  private readonly buckets: Array<DebugBucket> = Array.from({ length: DEBUG_BUCKETS }, makeBucket)
  private readonly gcProbe: FinalizationRegistry<number> | null
  private startedAt: number
  private slowFrames: Array<SlowFrame> = []
  private lastFrameAt = 0
  private averageGapMs = 16
  private frameOursMs = 0
  private frameMapMs = 0
  private frameTiles = 0
  private frameDomChanges = 0
  private frameTextMs = 0
  private frameStopsMs = 0
  private frameCamMs = 0
  private frameRouteMs = 0
  private frameLayoutMs = 0
  private isGcSeen = false
  private hasGcProbe = false
  private gcCount = 0
  private gcCountedSince: number
  private lastEmittedStatusKey = ""
  private sessionBytes = 0
  private lastDebugTilesKey = ""
  private domObserver: MutationObserver | null = null

  constructor(now = performance.now()) {
    this.startedAt = now
    this.gcCountedSince = now
    this.gcProbe = typeof FinalizationRegistry === "undefined"
      ? null
      : new FinalizationRegistry(() => {
        this.isGcSeen = true
        this.hasGcProbe = false
      })
  }

  setMode(isShowingStatus: boolean, isShowingStats: boolean) {
    this.isObserving = isShowingStatus || isShowingStats
    this.isCollectingStats = isShowingStats
    if (this.domObserver !== null) {
      this.domObserver.disconnect()
      this.domObserver = null
    }
    if (isShowingStatus && typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
      this.domObserver = new MutationObserver((records) => {
        for (const record of records) {
          const element = record.target instanceof Element ? record.target : record.target.parentElement
          if (element?.closest(".debug") == null) this.frameDomChanges++
        }
      })
      this.domObserver.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true })
    }
  }

  reset(now = performance.now()) {
    this.startedAt = now
    this.sessionBytes = 0
    this.slowFrames = []
    this.lastEmittedStatusKey = ""
    this.gcCount = 0
    this.gcCountedSince = now
    for (const bucket of this.buckets) bucket.slot = -1
  }

  dispose() {
    this.domObserver?.disconnect()
    this.domObserver = null
  }

  recordBinary(now: number, byteLength: number, kind: number, recordCount: number) {
    if (!this.isCollectingStats) return
    const bucket = this.bucketAt(now)
    this.sessionBytes += byteLength
    if (kind === DETAIL_KIND) {
      bucket.detailBytes += byteLength
      bucket.detailPackets++
      bucket.detailRecords += recordCount
    } else if (kind === WIDE_OVERVIEW_KIND) {
      bucket.wideBytes += byteLength
      bucket.widePackets++
      bucket.wideRecords += recordCount
    } else if (kind === OVERVIEW_KIND) {
      bucket.regionalBytes += byteLength
      bucket.regionalPackets++
      bucket.regionalRecords += recordCount
    }
  }

  recordStreamBytes(now: number, byteLength: number) {
    if (!this.isCollectingStats) return
    this.bucketAt(now).streamBytes += byteLength
    this.sessionBytes += byteLength
  }

  recordStreamMessage(now: number) {
    if (!this.isCollectingStats) return
    this.bucketAt(now).streamMessages++
  }

  recordDraw(now: number, elapsedMs: number) {
    if (!this.isObserving) return
    this.frameOursMs += elapsedMs
    const bucket = this.bucketAt(now)
    if (elapsedMs > bucket.maxDrawMs) bucket.maxDrawMs = elapsedMs
  }

  recordText(elapsedMs: number) {
    if (this.isObserving) this.frameTextMs += elapsedMs
  }

  recordStops(elapsedMs: number) {
    if (this.isObserving) this.frameStopsMs += elapsedMs
  }

  recordCam(elapsedMs: number) {
    if (this.isObserving) this.frameCamMs += elapsedMs
  }

  recordRoute(elapsedMs: number) {
    if (this.isObserving) this.frameRouteMs += elapsedMs
  }

  recordTile() {
    if (this.isObserving) this.frameTiles++
  }

  beginAnimationFrame(now: number) {
    if (!this.isObserving) return
    if (this.lastFrameAt > 0) {
      const gapMs = now - this.lastFrameAt
      if (gapMs > this.averageGapMs * SLOW_FRAME_RATIO && gapMs < 1000) {
        this.slowFrames = [
          {
            at: now,
            gapMs,
            oursMs: this.frameOursMs,
            mapMs: this.frameMapMs,
            tiles: this.frameTiles,
            domChanges: this.frameDomChanges,
            textMs: this.frameTextMs,
            stopsMs: this.frameStopsMs,
            camMs: this.frameCamMs,
            routeMs: this.frameRouteMs,
            layoutMs: this.frameLayoutMs,
            isGc: this.isGcSeen
          },
          ...this.slowFrames.slice(0, SLOW_FRAME_COUNT - 1)
        ]
      }
      if (gapMs < 1000) this.averageGapMs += (gapMs - this.averageGapMs) * 0.05
    }
    this.lastFrameAt = now
    this.frameOursMs = 0
    this.frameMapMs = 0
    this.frameTiles = 0
    this.frameDomChanges = 0
    this.frameTextMs = 0
    this.frameStopsMs = 0
    this.frameCamMs = 0
    this.frameRouteMs = 0
    this.frameLayoutMs = 0
    if (this.isGcSeen) this.gcCount++
    this.isGcSeen = false
    if (!this.hasGcProbe && this.gcProbe !== null) {
      this.hasGcProbe = true
      this.gcProbe.register({}, 0)
    }
  }

  buildStats(input: DebugSnapshotInput, isForced = false): DebugStats | null {
    if (!this.isObserving) return null
    const { now } = input
    if (!isForced && !input.isShowingStats) {
      const slowTag = this.slowFrames.length > 0
        ? `${this.slowFrames[0]!.at}:${Math.floor((now - this.slowFrames[0]!.at) / 1000)}`
        : ""
      const statusKey = `${input.connection}|${input.zoom.toFixed(1)}|${input.lat.toFixed(3)}|${input.lon.toFixed(3)}|${slowTag}`
      if (statusKey === this.lastEmittedStatusKey) return null
      this.lastEmittedStatusKey = statusKey
    }
    const currentSlot = Math.floor(now / DEBUG_BUCKET_MS)
    const minSlot = currentSlot - (DEBUG_BUCKETS - 1)
    let detailBytes = 0
    let detailPackets = 0
    let detailRecords = 0
    let regionalBytes = 0
    let regionalPackets = 0
    let regionalRecords = 0
    let wideBytes = 0
    let widePackets = 0
    let wideRecords = 0
    let streamBytes = 0
    let streamMessages = 0
    let maxDrawMs = 0
    for (const bucket of this.buckets) {
      if (bucket.slot < minSlot || bucket.slot > currentSlot) continue
      detailBytes += bucket.detailBytes
      detailPackets += bucket.detailPackets
      detailRecords += bucket.detailRecords
      regionalBytes += bucket.regionalBytes
      regionalPackets += bucket.regionalPackets
      regionalRecords += bucket.regionalRecords
      wideBytes += bucket.wideBytes
      widePackets += bucket.widePackets
      wideRecords += bucket.wideRecords
      streamBytes += bucket.streamBytes
      streamMessages += bucket.streamMessages
      if (bucket.maxDrawMs > maxDrawMs) maxDrawMs = bucket.maxDrawMs
    }
    const elapsedSeconds = Math.min(DEBUG_WINDOW_MS, Math.max(DEBUG_BUCKET_MS, now - this.startedAt)) / 1000
    const gcPerSecond = this.gcCount * 1000 / Math.max(1, now - this.gcCountedSince)
    this.gcCount = 0
    this.gcCountedSince = now
    return {
      connection: input.connection,
      connectCount: input.connectCount,
      zoom: input.zoom,
      lat: input.lat,
      lon: input.lon,
      overviewTier: input.overviewTier,
      detailTiles: [...input.detailTiles].sort(),
      overviewTiles: [...input.overviewTiles].sort(),
      wantedTrips: [...input.wantedTrips],
      wantedVehicles: [...input.wantedVehicles],
      totalBytesPerSec: (detailBytes + regionalBytes + wideBytes + streamBytes) / elapsedSeconds,
      detailBytesPerSec: detailBytes / elapsedSeconds,
      detailPacketsPerSec: detailPackets / elapsedSeconds,
      detailRecordsPerSec: detailRecords / elapsedSeconds,
      regionalBytesPerSec: regionalBytes / elapsedSeconds,
      regionalPacketsPerSec: regionalPackets / elapsedSeconds,
      regionalRecordsPerSec: regionalRecords / elapsedSeconds,
      wideBytesPerSec: wideBytes / elapsedSeconds,
      widePacketsPerSec: widePackets / elapsedSeconds,
      wideRecordsPerSec: wideRecords / elapsedSeconds,
      streamBytesPerSec: streamBytes / elapsedSeconds,
      streamMessagesPerSec: streamMessages / elapsedSeconds,
      sessionBytes: this.sessionBytes,
      sessionSeconds: Math.max(0, (now - this.startedAt) / 1000),
      trackedVehicles: input.trackedVehicles,
      drawnVehicles: input.drawnVehicles,
      knownVehicles: input.knownVehicles,
      liveTrips: input.liveTrips,
      cachedShapes: input.cachedShapes,
      cachedStopTiles: input.cachedStopTiles,
      drawMs: maxDrawMs,
      gcPerSecond,
      slowFrames: this.slowFrames.map((slow) => ({
        ageSeconds: (now - slow.at) / 1000,
        gapMs: slow.gapMs,
        oursMs: slow.oursMs,
        mapMs: slow.mapMs,
        tiles: slow.tiles,
        domChanges: slow.domChanges,
        textMs: slow.textMs,
        stopsMs: slow.stopsMs,
        camMs: slow.camMs,
        routeMs: slow.routeMs,
        layoutMs: slow.layoutMs,
        isGc: slow.isGc
      }))
    }
  }

  syncTilesOverlay(
    map: maplibregl.Map,
    isVisible: boolean,
    wantedTiles: ReadonlySet<string>,
    wantedOverviewTiles: ReadonlyArray<string>,
    wantedOverviewTier: "regional" | "wide",
    area: Circle | null
  ) {
    if (!isVisible) {
      if (this.lastDebugTilesKey === "") return
      this.lastDebugTilesKey = ""
      map.removeLayer("debug-tiles")
      map.removeSource("debug-tiles")
      return
    }
    const areaKey = area === null ? "" : `${area.lon},${area.lat},${area.radius}`
    const key = `${wantedOverviewTier}|${wantedOverviewTiles.join(",")}|${[...wantedTiles].join(",")}|${areaKey}`
    if (key === this.lastDebugTilesKey) return
    if (this.lastDebugTilesKey === "") {
      map.addSource("debug-tiles", { type: "geojson", data: { type: "FeatureCollection", features: [] } })
      map.addLayer({
        id: "debug-tiles",
        type: "line",
        source: "debug-tiles",
        paint: {
          "line-color": ["match", ["get", "kind"], "detail", "#0a84ff", "regional", "#ff9f0a", "area", "#30d158", "#af52de"],
          "line-width": ["match", ["get", "kind"], "detail", 1.5, 2],
          "line-opacity": 0.7
        }
      })
    }
    this.lastDebugTilesKey = key
    const features = [
      ...wantedOverviewTiles.flatMap((tile) => {
        const feature = tileBoundsFeature(tile, wantedOverviewTier)
        return feature === null ? [] : [feature]
      }),
      ...[...wantedTiles].flatMap((tile) => {
        const feature = tileBoundsFeature(tile, "detail")
        return feature === null ? [] : [feature]
      }),
      ...(area === null ? [] : [{
        type: "Feature" as const,
        geometry: {
          type: "LineString" as const,
          coordinates: Array.from({ length: 65 }, (_, index) => {
            const angle = index / 64 * 2 * Math.PI
            return [
              area.lon + Math.cos(angle) * area.radius / (METERS_PER_DEGREE * Math.cos(area.lat * Math.PI / 180)),
              area.lat + Math.sin(angle) * area.radius / METERS_PER_DEGREE
            ]
          })
        },
        properties: { kind: "area" }
      }])
    ]
    map.getSource<GeoJSONSource>("debug-tiles")?.setData({ type: "FeatureCollection", features })
  }

  private bucketAt(now: number): DebugBucket {
    const slot = Math.floor(now / DEBUG_BUCKET_MS)
    const bucket = this.buckets[slot % DEBUG_BUCKETS]!
    if (bucket.slot !== slot) {
      bucket.slot = slot
      bucket.detailBytes = 0
      bucket.detailPackets = 0
      bucket.detailRecords = 0
      bucket.regionalBytes = 0
      bucket.regionalPackets = 0
      bucket.regionalRecords = 0
      bucket.wideBytes = 0
      bucket.widePackets = 0
      bucket.wideRecords = 0
      bucket.streamBytes = 0
      bucket.streamMessages = 0
      bucket.maxDrawMs = 0
    }
    return bucket
  }
}
