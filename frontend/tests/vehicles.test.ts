import assert from "node:assert/strict"
import test from "node:test"
import {
  DETAIL_KIND,
  DETAIL_STRIDE,
  OVERVIEW_KIND,
  OVERVIEW_STRIDE
} from "../src/map/protocol.ts"
import {
  DETAIL_HOLD_MS,
  FORGET_AFTER_MS,
  MAX_PENDING_DETAILS,
  PENDING_DETAIL_TTL_MS,
  TRAIN_FORGET_AFTER_MS,
  VehicleStore
} from "../src/map/vehicles.ts"

const makeDetailPacket = (records: ReadonlyArray<{
  readonly number: number
  readonly lon: number
  readonly lat: number
  readonly timeSec: number
  readonly speed?: number
  readonly heading?: number
  readonly flags?: number
}>) => {
  const bytes = new Uint8Array(1 + records.length * DETAIL_STRIDE)
  const dv = new DataView(bytes.buffer)
  bytes[0] = DETAIL_KIND
  records.forEach((record, index) => {
    const offset = 1 + index * DETAIL_STRIDE
    dv.setUint32(offset, record.number, true)
    bytes[offset + 4] = record.flags ?? 0
    dv.setInt32(offset + 5, Math.round(record.lat * 1e7), true)
    dv.setInt32(offset + 9, Math.round(record.lon * 1e7), true)
    dv.setUint32(offset + 13, record.timeSec, true)
    dv.setFloat32(offset + 17, record.speed ?? 10, true)
    dv.setFloat32(offset + 21, record.heading ?? 90, true)
    dv.setFloat32(offset + 25, 0, true)
    dv.setFloat32(offset + 29, NaN, true)
    dv.setFloat32(offset + 33, NaN, true)
  })
  return bytes
}

const makeOverviewPacket = (records: ReadonlyArray<{
  readonly number: number
  readonly lon: number
  readonly lat: number
  readonly timeSec: number
  readonly speed?: number
}>) => {
  const bytes = new Uint8Array(1 + records.length * OVERVIEW_STRIDE)
  const dv = new DataView(bytes.buffer)
  bytes[0] = OVERVIEW_KIND
  records.forEach((record, index) => {
    const offset = 1 + index * OVERVIEW_STRIDE
    dv.setUint32(offset, record.number, true)
    dv.setInt32(offset + 4, Math.round(record.lat * 1e7), true)
    dv.setInt32(offset + 8, Math.round(record.lon * 1e7), true)
    dv.setUint32(offset + 12, record.timeSec, true)
    dv.setFloat32(offset + 16, NaN, true)
    dv.setFloat32(offset + 20, record.speed ?? 5, true)
    dv.setUint16(offset + 24, 0xffff, true)
  })
  return bytes
}

test("VehicleStore buffers out-of-order detail datagrams and replays them when info arrives within TTL", () => {
  const updates: Array<string> = []
  const store = new VehicleStore(11, (vehicle) => updates.push(`${vehicle.id}:${vehicle.route}`))

  const packet = makeDetailPacket([
    { number: 1, lon: 24.94, lat: 60.17, timeSec: 1_700_000_000 },
    { number: 2, lon: 24.95, lat: 60.18, timeSec: 1_700_000_000 }
  ])
  store.ingestBinary(packet, 1000)
  assert.equal(store.size, 0)
  assert.equal(store.pendingDetails.size, 2)

  store.learnInfos([[1, "hsl:1", "bus", "550", null, null, "running"]], 1000 + PENDING_DETAIL_TTL_MS - 100)
  assert.equal(store.size, 1)
  assert.equal(store.get("hsl:1")?.vehicle.route, "550")
  assert.deepEqual(updates, ["hsl:1:550"])

  store.learnInfos([[2, "hsl:2", "bus", "560", null, null, "running"]], 1000 + PENDING_DETAIL_TTL_MS + 1)
  assert.equal(store.size, 1)
  assert.equal(store.pendingDetails.size, 0)
})

test("VehicleStore caps pending detail buffer at MAX_PENDING_DETAILS", () => {
  const store = new VehicleStore(11)
  for (let i = 0; i < MAX_PENDING_DETAILS + 25; i++) {
    store.ingestBinary(makeDetailPacket([{ number: i + 1, lon: 24.9, lat: 60.1, timeSec: 1000 }]), 1000 + i)
  }
  assert.equal(store.pendingDetails.size, MAX_PENDING_DETAILS)
})

test("VehicleStore holds detail precedence over overview during DETAIL_HOLD_MS", () => {
  const store = new VehicleStore(11)
  store.learnInfos([[7, "hsl:7", "tram", "4", null, null, "running"]], 1000)

  store.ingestBinary(makeDetailPacket([{ number: 7, lon: 24.94, lat: 60.17, timeSec: 100 }]), 1000)
  assert.ok(Math.abs(store.get("hsl:7")!.vehicle.lon - 24.94) < 1e-4)

  store.ingestBinary(makeOverviewPacket([{ number: 7, lon: 25.5, lat: 60.5, timeSec: 105 }]), 1000 + DETAIL_HOLD_MS - 1)
  assert.ok(Math.abs(store.get("hsl:7")!.vehicle.lon - 24.94) < 1e-4)

  store.ingestBinary(makeOverviewPacket([{ number: 7, lon: 25.5, lat: 60.5, timeSec: 105 }]), 1000 + DETAIL_HOLD_MS + 1)
  assert.ok(Math.abs(store.get("hsl:7")!.vehicle.lon - 25.5) < 1e-4)
})

test("VehicleStore expires vehicles by mode TTL, compacts dense list, and keeps infos so returning vehicles decode without re-sending metadata", () => {
  const store = new VehicleStore(11)
  store.learnInfos([
    [1, "hsl:bus", "bus", "10", null, null, "running"],
    [2, "vr:ic", "train", "IC 1", null, null, "running"]
  ], 1000)
  store.ingestBinary(
    makeDetailPacket([
      { number: 1, lon: 24.94, lat: 60.17, timeSec: 100 },
      { number: 2, lon: 25.0, lat: 60.2, timeSec: 100 }
    ]),
    1000
  )

  const expired: Array<string> = []
  const afterBusExpiry = 1000 + FORGET_AFTER_MS + 1
  store.expire(afterBusExpiry, (tracked) => expired.push(tracked.vehicle.id))
  assert.deepEqual(expired, ["hsl:bus"])
  assert.equal(store.size, 1)
  assert.equal(store.list.length, 1)
  assert.equal(store.list[0]!.vehicle.id, "vr:ic")
  assert.equal(store.infos.has(1), true)

  store.ingestBinary(
    makeDetailPacket([{ number: 1, lon: 24.95, lat: 60.18, timeSec: 112 }]),
    afterBusExpiry + 1000
  )
  assert.equal(store.size, 2)
  assert.equal(store.get("hsl:bus")?.vehicle.route, "10")

  store.expire(1000 + TRAIN_FORGET_AFTER_MS + 1, (tracked) => expired.push(tracked.vehicle.id))
  assert.equal(store.size, 0)
  assert.equal(store.list.length, 0)
  assert.equal(store.infos.size, 2)
})

test("VehicleStore ignores out-of-order detail packets and preserves at-stop state on repeated overview", () => {
  const speeds: Array<number | null> = []
  const store = new VehicleStore(11, (vehicle) => speeds.push(vehicle.speed))
  store.learnInfos([[9, "hsl:9", "bus", "550", null, null, "running"]], 1000)

  store.ingestBinary(makeDetailPacket([{ number: 9, lon: 24.94, lat: 60.17, timeSec: 100, speed: 0, flags: 12 }]), 1000)
  store.ingestBinary(makeDetailPacket([{ number: 9, lon: 24.94, lat: 60.17, timeSec: 104, speed: 0, flags: 12 }]), 5000)
  const tracker = store.get("hsl:9")!.tracker
  assert.equal(tracker.kind, "road")
  assert.equal(tracker.time, 100_000)
  assert.equal(tracker.seenAt, 104_000)
  assert.equal(tracker.isAtStop, true)

  const updatesBeforeStale = speeds.length
  store.ingestBinary(makeDetailPacket([{ number: 9, lon: 24.93, lat: 60.16, timeSec: 102, speed: 12, flags: 0 }]), 5500)
  assert.equal(speeds.length, updatesBeforeStale)
  assert.equal(store.get("hsl:9")!.vehicle.speed, 0)
  assert.equal(store.get("hsl:9")!.tracker.isAtStop, true)

  store.ingestBinary(
    makeOverviewPacket([{ number: 9, lon: 24.94, lat: 60.17, timeSec: 104, speed: 0 }]),
    5500 + DETAIL_HOLD_MS + 100
  )
  assert.equal(store.get("hsl:9")!.tracker.isAtStop, true)
  assert.equal(store.get("hsl:9")!.seenAt, 5500 + DETAIL_HOLD_MS + 100)
})
