import { decodeDeltaShape } from "./protocol.ts"
import type { Shape } from "../motion.ts"

export const SHAPE_MIN_ZOOM = 12
const MAX_SHAPE_BATCH = 48
const MAX_INFLIGHT_SHAPE_BATCHES = 2
const MAX_SHAPE_RETRIES = 3
const SHAPE_RETRY_BASE_MS = 500
const MAX_CACHED_SHAPES = 1000

export interface PendingShape {
  readonly key: string
  readonly lon: number | null
  readonly lat: number | null
  readonly isPriority: boolean
}

export interface ShapeViewport {
  readonly zoom: number
  readonly minLon: number
  readonly maxLon: number
  readonly minLat: number
  readonly maxLat: number
}

export type ShapeBatchFetcher = (keys: ReadonlyArray<string>) => Promise<Uint8Array>

type ShapeEntry = Shape | "loading" | "missing"

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

export const fetchShapeBatchOverWebTransport = async (
  transport: WebTransport,
  keys: ReadonlyArray<string>
): Promise<Uint8Array> => {
  const stream = await transport.createBidirectionalStream()
  const writer = stream.writable.getWriter()
  await writer.write(textEncoder.encode(keys.join("\n")))
  await writer.close()
  const reader = stream.readable.getReader()
  const chunks: Array<Uint8Array> = []
  let totalLength = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    totalLength += value.byteLength
  }
  const merged = new Uint8Array(totalLength)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

export class ShapeStore {
  private readonly entries = new Map<string, ShapeEntry>()
  private readonly usedAt = new Map<string, number>()
  private readonly retries = new Map<string, number>()
  private readonly pending: Array<PendingShape> = []
  private readonly retryTimers = new Set<ReturnType<typeof setTimeout>>()
  private readonly getViewport: () => ShapeViewport
  private readonly isPriority: (key: string) => boolean
  private readonly onBytesReceived: ((byteLength: number) => void) | undefined
  private readonly maxCached: number
  private readonly retryBaseMs: number
  private fetcher: ShapeBatchFetcher | null = null
  private connectionGen = 0
  private useGen = 0
  private inFlight = 0
  private isDisposed = false

  constructor(options: {
    readonly getViewport: () => ShapeViewport
    readonly isPriority: (key: string) => boolean
    readonly onBytesReceived?: (byteLength: number) => void
    readonly maxCached?: number
    readonly retryBaseMs?: number
  }) {
    this.getViewport = options.getViewport
    this.isPriority = options.isPriority
    this.onBytesReceived = options.onBytesReceived
    this.maxCached = options.maxCached ?? MAX_CACHED_SHAPES
    this.retryBaseMs = options.retryBaseMs ?? SHAPE_RETRY_BASE_MS
  }

  get size(): number {
    return this.entries.size
  }

  has(key: string): boolean {
    return this.entries.has(key)
  }

  beginFrame() {
    this.useGen++
  }

  get(key: string): Shape | null {
    const entry = this.entries.get(key)
    if (entry === undefined || entry === "loading" || entry === "missing") return null
    if (this.useGen > 0) this.usedAt.set(key, this.useGen)
    return entry
  }

  setFetcher(fetcher: ShapeBatchFetcher | null) {
    this.connectionGen++
    this.inFlight = 0
    this.fetcher = fetcher
    this.clearTimers()
    if (fetcher === null) return
    this.pending.length = 0
    this.retries.clear()
    for (const [key, entry] of this.entries) {
      if (entry === "missing" || entry === "loading") {
        this.entries.delete(key)
        this.usedAt.delete(key)
      }
    }
    this.drain()
  }

  loadPriority(keys: ReadonlyArray<string>) {
    for (const key of keys) {
      const current = this.entries.get(key)
      if (current !== undefined && current !== "missing") continue
      this.entries.set(key, "loading")
      this.pending.unshift({ key, lon: null, lat: null, isPriority: true })
    }
    this.drain()
  }

  queueMissing(items: ReadonlyArray<PendingShape>) {
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!
      if (this.entries.has(item.key)) continue
      this.entries.set(item.key, "loading")
      if (item.isPriority) this.pending.unshift(item)
      else this.pending.push(item)
    }
    this.drain()
  }

  dispose() {
    this.isDisposed = true
    this.fetcher = null
    this.connectionGen++
    this.clearTimers()
  }

  private clearTimers() {
    for (const timer of this.retryTimers) clearTimeout(timer)
    this.retryTimers.clear()
  }

  private evictIfNeeded() {
    if (this.entries.size <= this.maxCached) return
    const candidates: Array<{ readonly key: string; readonly lastUsed: number }> = []
    for (const [key, entry] of this.entries) {
      if (entry === "loading" || this.isPriority(key)) continue
      const lastUsed = this.usedAt.get(key) ?? 0
      if (this.useGen > 0 && lastUsed === this.useGen) continue
      candidates.push({ key, lastUsed })
    }
    candidates.sort((a, b) => a.lastUsed - b.lastUsed)
    const excess = this.entries.size - this.maxCached
    const limit = Math.min(excess, candidates.length)
    for (let i = 0; i < limit; i++) {
      const key = candidates[i]!.key
      this.entries.delete(key)
      this.usedAt.delete(key)
      this.retries.delete(key)
    }
  }

  private applyBatchResponse(merged: Uint8Array, batchKeys: ReadonlyArray<string>) {
    this.onBytesReceived?.(merged.byteLength)
    const dv = new DataView(merged.buffer, merged.byteOffset, merged.byteLength)
    const returned = new Set<string>()
    let pos = 0
    while (pos + 2 <= merged.byteLength) {
      const keyLen = dv.getUint16(pos, true)
      pos += 2
      if (pos + keyLen + 4 > merged.byteLength) break
      const key = textDecoder.decode(merged.subarray(pos, pos + keyLen))
      pos += keyLen
      const dataLen = dv.getUint32(pos, true)
      pos += 4
      if (pos + dataLen > merged.byteLength) break
      try {
        this.entries.set(key, decodeDeltaShape(merged, pos, pos + dataLen))
        if (this.useGen > 0) this.usedAt.set(key, this.useGen)
        this.retries.delete(key)
        returned.add(key)
      } catch {
        this.entries.set(key, "missing")
      }
      pos += dataLen
    }
    for (const key of batchKeys) {
      if (!returned.has(key)) {
        this.entries.set(key, "missing")
        this.retries.delete(key)
      }
    }
    this.evictIfNeeded()
  }

  private drain() {
    if (this.isDisposed || this.fetcher === null) return
    const fetcher = this.fetcher
    const gen = this.connectionGen
    while (this.inFlight < MAX_INFLIGHT_SHAPE_BATCHES && this.pending.length > 0) {
      const batchKeys: Array<string> = []
      const { zoom, minLon, maxLon, minLat, maxLat } = this.getViewport()
      while (batchKeys.length < MAX_SHAPE_BATCH && this.pending.length > 0) {
        const item = this.pending.shift()!
        const isPriority = item.isPriority || this.isPriority(item.key)
        if (!isPriority) {
          if (zoom < SHAPE_MIN_ZOOM) {
            if (this.entries.get(item.key) === "loading") this.entries.delete(item.key)
            continue
          }
          if (
            item.lon !== null &&
            item.lat !== null &&
            (item.lon < minLon || item.lon > maxLon || item.lat < minLat || item.lat > maxLat)
          ) {
            if (this.entries.get(item.key) === "loading") this.entries.delete(item.key)
            continue
          }
        }
        if (this.entries.get(item.key) !== "loading") continue
        batchKeys.push(item.key)
      }
      if (batchKeys.length === 0) continue
      this.inFlight++
      fetcher(batchKeys)
        .then((merged) => {
          if (this.isDisposed || gen !== this.connectionGen) return
          this.applyBatchResponse(merged, batchKeys)
        })
        .catch(() => {
          if (this.isDisposed || gen !== this.connectionGen) return
          const retryPriority: Array<string> = []
          let maxAttempt = 0
          for (const key of batchKeys) {
            if (this.entries.get(key) === "loading") this.entries.delete(key)
            if (this.isPriority(key)) {
              const attempts = (this.retries.get(key) ?? 0) + 1
              if (attempts <= MAX_SHAPE_RETRIES) {
                this.retries.set(key, attempts)
                if (attempts > maxAttempt) maxAttempt = attempts
                retryPriority.push(key)
              }
            }
          }
          if (retryPriority.length > 0) {
            const delayMs = this.retryBaseMs * (2 ** (maxAttempt - 1))
            const timer = setTimeout(() => {
              this.retryTimers.delete(timer)
              if (!this.isDisposed && gen === this.connectionGen) this.loadPriority(retryPriority)
            }, delayMs)
            this.retryTimers.add(timer)
          }
        })
        .finally(() => {
          if (gen !== this.connectionGen) return
          this.inFlight--
          this.drain()
        })
    }
  }
}
