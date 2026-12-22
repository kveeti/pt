import assert from "node:assert/strict"
import test from "node:test"
import {
  decodeDeltaShape,
  decodeDetailVehicle,
  decodeOverviewVehicle,
  DETAIL_STRIDE,
  OVERVIEW_STRIDE,
  type VehicleInfo
} from "../src/map/protocol.ts"

const writeVarint = (out: Array<number>, value: number) => {
  let v = value
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80)
    v = Math.floor(v / 128)
  }
  out.push(v)
}

const zigzag = (n: number) => n >= 0 ? n * 2 : -n * 2 - 1

test("decodeDeltaShape round-trips coordinates and computes cumulative distances", () => {
  const points: ReadonlyArray<readonly [number, number]> = [
    [24.941234, 60.171234],
    [24.941500, 60.171100],
    [24.940900, 60.170500]
  ]
  const buf: Array<number> = []
  writeVarint(buf, points.length)
  let prevLon = 0
  let prevLat = 0
  for (const [lon, lat] of points) {
    const qLon = Math.round(lon * 1e6)
    const qLat = Math.round(lat * 1e6)
    writeVarint(buf, zigzag(qLon - prevLon))
    writeVarint(buf, zigzag(qLat - prevLat))
    prevLon = qLon
    prevLat = qLat
  }
  const shape = decodeDeltaShape(new Uint8Array(buf), 0, buf.length)
  assert.equal(shape.coordinates.length, 6)
  assert.equal(shape.distances.length, 3)
  assert.equal(shape.distances[0], 0)
  assert.ok(shape.distances[1]! > 10 && shape.distances[2]! > shape.distances[1]!)
  for (let i = 0; i < points.length; i++) {
    assert.ok(Math.abs(shape.coordinates[i * 2]! - points[i]![0]) < 1e-6)
    assert.ok(Math.abs(shape.coordinates[i * 2 + 1]! - points[i]![1]) < 1e-6)
  }
})

test("decodeDeltaShape rejects truncated or absurdly large payloads", () => {
  assert.throws(() => decodeDeltaShape(new Uint8Array([0x80]), 0, 1))
  assert.throws(() => decodeDeltaShape(new Uint8Array([100, 0, 0]), 0, 3))
})

test("decodeDetailVehicle and decodeOverviewVehicle sanitize Infinity and NaN floats", () => {
  const info: VehicleInfo = {
    id: "hsl:1/2",
    mode: "bus",
    route: "550",
    shape: "hsl:s1",
    status: "running"
  }

  const detail = new Uint8Array(DETAIL_STRIDE)
  const dv = new DataView(detail.buffer)
  dv.setUint32(0, 42, true)
  detail[4] = 0b1111 // door open = true, at stop = true
  dv.setInt32(5, Math.round(60.17 * 1e7), true)
  dv.setInt32(9, Math.round(24.94 * 1e7), true)
  dv.setUint32(13, 1_700_000_000, true)
  dv.setFloat32(17, Infinity, true)
  dv.setFloat32(21, -Infinity, true)
  dv.setFloat32(25, NaN, true)
  dv.setFloat32(29, 123.5, true)
  dv.setFloat32(33, NaN, true)

  const v = decodeDetailVehicle(dv, detail, 0, info)
  assert.equal(v.speed, null)
  assert.equal(v.heading, null)
  assert.equal(v.acceleration, null)
  assert.equal(v.distance, 123.5)
  assert.equal(v.stopDistance, null)
  assert.equal(v.isDoorOpen, true)
  assert.equal(v.isAtStop, true)

  const overview = new Uint8Array(OVERVIEW_STRIDE)
  const ov = new DataView(overview.buffer)
  ov.setUint32(0, 42, true)
  ov.setInt32(4, Math.round(60.17 * 1e7), true)
  ov.setInt32(8, Math.round(24.94 * 1e7), true)
  ov.setUint32(12, 1_700_000_000, true)
  ov.setFloat32(16, 456.25, true)
  ov.setFloat32(20, Infinity, true)
  ov.setUint16(24, 1825, true)

  const o = decodeOverviewVehicle(ov, 0, info)
  assert.equal(o.distance, 456.25)
  assert.equal(o.speed, null)
  assert.equal(o.heading, 182.5)

  ov.setUint16(24, 0xffff, true)
  assert.equal(decodeOverviewVehicle(ov, 0, info).heading, null)
})
