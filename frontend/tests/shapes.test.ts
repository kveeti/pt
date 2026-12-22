import assert from "node:assert/strict"
import test from "node:test"
import { ShapeStore, type ShapeViewport } from "../src/map/shapes.ts"

const encodeVarint = (value: number): Array<number> => {
  const out: Array<number> = []
  let v = value >>> 0
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  out.push(v)
  return out
}

const encodeZigzag = (value: number): Array<number> =>
  encodeVarint(value >= 0 ? value * 2 : -value * 2 - 1)

const encodeDeltaShape = (points: ReadonlyArray<readonly [number, number]>): Uint8Array => {
  const bytes: Array<number> = [...encodeVarint(points.length)]
  let prevLon = 0
  let prevLat = 0
  for (const [lon, lat] of points) {
    const qLon = Math.round(lon * 1e6)
    const qLat = Math.round(lat * 1e6)
    bytes.push(...encodeZigzag(qLon - prevLon))
    bytes.push(...encodeZigzag(qLat - prevLat))
    prevLon = qLon
    prevLat = qLat
  }
  return new Uint8Array(bytes)
}

const encodeBatch = (entries: ReadonlyArray<readonly [string, Uint8Array]>): Uint8Array => {
  const encoder = new TextEncoder()
  const parts: Array<Uint8Array> = []
  let total = 0
  for (const [key, data] of entries) {
    const keyBytes = encoder.encode(key)
    const frame = new Uint8Array(2 + keyBytes.byteLength + 4 + data.byteLength)
    const dv = new DataView(frame.buffer)
    dv.setUint16(0, keyBytes.byteLength, true)
    frame.set(keyBytes, 2)
    dv.setUint32(2 + keyBytes.byteLength, data.byteLength, true)
    frame.set(data, 2 + keyBytes.byteLength + 4)
    parts.push(frame)
    total += frame.byteLength
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    merged.set(part, offset)
    offset += part.byteLength
  }
  return merged
}

const flushMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

test("ShapeStore decodes batches, marks absent keys missing, and prunes offscreen non-priority items", async () => {
  let viewport: ShapeViewport = { zoom: 13, minLon: 24, maxLon: 26, minLat: 60, maxLat: 61 }
  const requested: Array<ReadonlyArray<string>> = []
  const store = new ShapeStore({
    getViewport: () => viewport,
    isPriority: (key) => key === "prio"
  })

  store.setFetcher(async (keys) => {
    requested.push([...keys])
    return encodeBatch([
      ["prio", encodeDeltaShape([[24.94, 60.17], [24.95, 60.18]])],
      ["in-view", encodeDeltaShape([[25.0, 60.2], [25.01, 60.21]])]
    ])
  })

  store.queueMissing([
    { key: "offscreen", lon: 10, lat: 10, isPriority: false },
    { key: "in-view", lon: 25, lat: 60.2, isPriority: false },
    { key: "absent", lon: 25, lat: 60.2, isPriority: false },
    { key: "prio", lon: 10, lat: 10, isPriority: true }
  ])
  await flushMicrotasks()

  assert.equal(requested.length, 1)
  assert.deepEqual(requested[0], ["prio", "in-view", "absent"])
  assert.ok(store.get("prio") !== null)
  assert.ok(store.get("in-view") !== null)
  assert.equal(store.get("absent"), null)
  assert.equal(store.has("absent"), true)
  assert.equal(store.has("offscreen"), false)

  viewport = { zoom: 9, minLon: 24, maxLon: 26, minLat: 60, maxLat: 61 }
  store.queueMissing([{ key: "low-zoom", lon: 25, lat: 60.2, isPriority: false }])
  await flushMicrotasks()
  assert.equal(requested.length, 1)
  assert.equal(store.has("low-zoom"), false)
})

test("ShapeStore ignores stale batch responses after reconnect and evicts non-priority shapes", async () => {
  let resolveStale: ((bytes: Uint8Array) => void) | undefined
  const store = new ShapeStore({
    getViewport: () => ({ zoom: 13, minLon: 24, maxLon: 26, minLat: 60, maxLat: 61 }),
    isPriority: (key) => key === "keep",
    maxCached: 2
  })

  store.setFetcher(() => new Promise<Uint8Array>((resolve) => { resolveStale = resolve }))
  store.loadPriority(["stale"])

  store.setFetcher(async (keys) =>
    encodeBatch(keys.map((key) => [key, encodeDeltaShape([[24.94, 60.17], [24.95, 60.18]])] as const))
  )

  resolveStale!(encodeBatch([["stale", encodeDeltaShape([[24.94, 60.17], [24.95, 60.18]])]]))
  await flushMicrotasks()
  assert.equal(store.get("stale"), null)

  store.loadPriority(["keep", "a", "b"])
  await flushMicrotasks()
  assert.equal(store.size, 2)
  assert.ok(store.get("keep") !== null)
  assert.equal(store.get("a"), null)
  assert.ok(store.get("b") !== null)
})

test("ShapeStore retries failed priority shapes with backoff", async () => {
  let calls = 0
  const store = new ShapeStore({
    getViewport: () => ({ zoom: 13, minLon: 24, maxLon: 26, minLat: 60, maxLat: 61 }),
    isPriority: (key) => key === "retry-me",
    retryBaseMs: 10
  })

  store.setFetcher(async (keys) => {
    calls++
    if (calls === 1) throw new Error("transient")
    return encodeBatch(keys.map((key) => [key, encodeDeltaShape([[24.94, 60.17], [24.95, 60.18]])] as const))
  })

  store.loadPriority(["retry-me"])
  await new Promise<void>((resolve) => setTimeout(resolve, 40))
  assert.equal(calls, 2)
  assert.ok(store.get("retry-me") !== null)
  store.dispose()
})

test("ShapeStore protects active-frame shapes and evicts least-recently-used idle shapes", async () => {
  const store = new ShapeStore({
    getViewport: () => ({ zoom: 13, minLon: 24, maxLon: 26, minLat: 60, maxLat: 61 }),
    isPriority: () => false,
    maxCached: 2
  })
  store.setFetcher(async (keys) =>
    encodeBatch(keys.map((key) => [key, encodeDeltaShape([[24.94, 60.17], [24.95, 60.18]])] as const))
  )

  store.queueMissing([
    { key: "s1", lon: 25, lat: 60.2, isPriority: false },
    { key: "s2", lon: 25, lat: 60.2, isPriority: false }
  ])
  await flushMicrotasks()

  store.beginFrame()
  assert.ok(store.get("s1") !== null)
  assert.ok(store.get("s2") !== null)
  store.queueMissing([{ key: "s3", lon: 25, lat: 60.2, isPriority: false }])
  await flushMicrotasks()
  assert.equal(store.size, 3)
  assert.ok(store.get("s1") !== null)
  assert.ok(store.get("s2") !== null)

  store.beginFrame()
  assert.ok(store.get("s1") !== null)
  store.queueMissing([{ key: "s4", lon: 25, lat: 60.2, isPriority: false }])
  await flushMicrotasks()
  assert.equal(store.size, 2)
  assert.ok(store.get("s1") !== null)
  assert.equal(store.get("s2"), null)
  assert.equal(store.get("s3"), null)
  assert.ok(store.get("s4") !== null)
})
