export interface Shape {
  readonly coordinates: Float64Array
  readonly distances: Float32Array
}

export interface Sample {
  readonly time: number
  readonly mode: string
  readonly lon: number
  readonly lat: number
  readonly speed: number | null
  readonly heading: number | null
  readonly acceleration: number | null
  readonly shape: string | null
  readonly distance: number | null
  readonly stopDistance?: number | null
  readonly isDoorOpen: boolean | null
  readonly isAtStop: boolean | null
}

export interface Motion {
  lon: number
  lat: number
  shape: string | null
  distance: number
  lastDistance: number
  velocity: number
  segmentIndex: number
  heldDistance: number | null
  heading: number | null
}

export const METERS_PER_DEGREE = 111_320
export const STOPPED_SPEED = 0.5
export const MAX_DERIVED_SPEED_MPS = 60
export const SNAP_METERS = 150
export const SNAP_SECONDS = 10

const SMOOTHING_STEP_METERS = 5
const SMOOTHING_SAMPLES = 8
const SMOOTHING_WEIGHT = (SMOOTHING_SAMPLES + 1) ** 2
const HEADING_SPAN_METERS = 15
const HEADING_OFFSET = HEADING_SPAN_METERS / SMOOTHING_STEP_METERS

export const createMotion = (lon: number, lat: number): Motion => ({
  lon,
  lat,
  shape: null,
  distance: 0,
  lastDistance: NaN,
  velocity: 0,
  segmentIndex: 0,
  heldDistance: null,
  heading: null
})

export const shapeCoordinates = (shape: Shape): Array<[number, number]> => {
  const { coordinates } = shape
  const count = coordinates.length >>> 1
  const out = new Array<[number, number]>(count)
  for (let i = 0; i < count; i++) {
    out[i] = [coordinates[i * 2]!, coordinates[i * 2 + 1]!]
  }
  return out
}

export const splitShapeCoordinates = (
  shape: Shape,
  splitDistance: number
): { readonly passed: Array<[number, number]>; readonly remaining: Array<[number, number]> } => {
  const { coordinates, distances } = shape
  const count = distances.length
  if (count < 2) return { passed: [], remaining: [] }
  const total = distances[count - 1]!
  if (!Number.isFinite(splitDistance) || splitDistance <= 0) {
    return { passed: [], remaining: shapeCoordinates(shape) }
  }
  if (splitDistance >= total) {
    return { passed: shapeCoordinates(shape), remaining: [] }
  }
  const seg = findSegment(distances, splitDistance, 0)
  const d0 = distances[seg]!
  const d1 = distances[seg + 1]!
  const span = d1 - d0
  const frac = span > 0 ? Math.min(1, Math.max(0, (splitDistance - d0) / span)) : 0
  const i0 = seg * 2
  const splitLon = coordinates[i0]! + (coordinates[i0 + 2]! - coordinates[i0]!) * frac
  const splitLat = coordinates[i0 + 1]! + (coordinates[i0 + 3]! - coordinates[i0 + 1]!) * frac

  const passedCount = seg + 1
  const passed = new Array<[number, number]>(passedCount + 1)
  for (let i = 0; i < passedCount; i++) {
    passed[i] = [coordinates[i * 2]!, coordinates[i * 2 + 1]!]
  }
  passed[passedCount] = [splitLon, splitLat]

  const remStart = seg + 1
  const remaining = new Array<[number, number]>(count - remStart + 1)
  remaining[0] = [splitLon, splitLat]
  for (let i = remStart; i < count; i++) {
    remaining[i - remStart + 1] = [coordinates[i * 2]!, coordinates[i * 2 + 1]!]
  }
  return { passed, remaining }
}

export const bearingScalar = (fromLon: number, fromLat: number, toLon: number, toLat: number): number | null => {
  const east = (toLon - fromLon) * Math.cos(fromLat * Math.PI / 180)
  const north = toLat - fromLat
  return east === 0 && north === 0 ? null : Math.atan2(east, north) * 180 / Math.PI
}

export const computeFreeVelocity = (
  prevLon: number,
  prevLat: number,
  lon: number,
  lat: number,
  elapsedMs: number,
  speed: number,
  heading: number | null,
  out: { lonPerMs: number; latPerMs: number }
) => {
  const cosLat = Math.max(0.01, Math.cos(lat * Math.PI / 180))
  if (heading !== null && speed >= STOPPED_SPEED) {
    const radians = heading * Math.PI / 180
    const metersPerMs = speed / 1000
    out.lonPerMs = metersPerMs * Math.sin(radians) / (METERS_PER_DEGREE * cosLat)
    out.latPerMs = metersPerMs * Math.cos(radians) / METERS_PER_DEGREE
    return
  }
  if (elapsedMs > 0 && speed >= STOPPED_SPEED) {
    let dLon = lon - prevLon
    if (dLon > 180) dLon -= 360
    else if (dLon < -180) dLon += 360
    const dLat = lat - prevLat
    const rawLonPerMs = dLon / elapsedMs
    const rawLatPerMs = dLat / elapsedMs
    const derivedMps = Math.hypot(rawLonPerMs * METERS_PER_DEGREE * cosLat, rawLatPerMs * METERS_PER_DEGREE) * 1000
    const scale = derivedMps > MAX_DERIVED_SPEED_MPS ? MAX_DERIVED_SPEED_MPS / derivedMps : 1
    out.lonPerMs = rawLonPerMs * scale
    out.latPerMs = rawLatPerMs * scale
    return
  }
  out.lonPerMs = 0
  out.latPerMs = 0
}

export const stepFreeSpace = (
  motion: Motion,
  lon: number,
  lat: number,
  lonPerMs: number,
  latPerMs: number,
  speed: number,
  heading: number | null,
  isStopped: boolean,
  isPredicting: boolean,
  predictMs: number,
  correctionSeconds: number,
  frameSeconds: number,
  isResuming: boolean
) => {
  motion.shape = null
  motion.heldDistance = null
  motion.lastDistance = NaN
  motion.segmentIndex = 0
  motion.velocity = isStopped ? 0 : speed

  const targetLon = isStopped ? lon : lon + lonPerMs * predictMs
  const targetLat = isStopped ? lat : lat + latPerMs * predictMs
  let dLon = targetLon - motion.lon
  if (dLon > 180) dLon -= 360
  else if (dLon < -180) dLon += 360
  const dLat = targetLat - motion.lat
  const cosLat = Math.max(0.01, Math.cos(targetLat * Math.PI / 180))
  const gapMeters = Math.hypot(dLon * cosLat, dLat) * METERS_PER_DEGREE
  const isFarOff = !Number.isFinite(gapMeters) || gapMeters > Math.max(SNAP_METERS, speed * SNAP_SECONDS)

  if (isResuming || isFarOff) {
    motion.lon = targetLon
    motion.lat = targetLat
  } else {
    const dt = Math.min(frameSeconds, correctionSeconds)
    const msPerSecond = isPredicting && !isStopped ? 1000 : 0
    motion.lon += (lonPerMs * msPerSecond + dLon / correctionSeconds) * dt
    motion.lat += (latPerMs * msPerSecond + dLat / correctionSeconds) * dt
  }
  if (!isStopped) {
    motion.heading = bearingScalar(lon, lat, lon + lonPerMs, lat + latPerMs) ?? heading ?? motion.heading
  } else if (heading !== null) {
    motion.heading = heading
  }
}

const findSegment = (distances: Float32Array, distance: number, hint: number): number => {
  const last = distances.length - 1
  if (distance <= 0) return 0
  if (distance >= distances[last]!) return last - 1

  if (hint >= 0 && hint < last) {
    if (distances[hint]! <= distance && distance <= distances[hint + 1]!) return hint
    if (hint + 1 < last && distances[hint + 1]! <= distance && distance <= distances[hint + 2]!) return hint + 1
    if (hint > 0 && distances[hint - 1]! <= distance && distance <= distances[hint]!) return hint - 1
  }

  let low = 0
  let high = last
  while (high - low > 1) {
    const middle = (low + high) >> 1
    if (distances[middle]! <= distance) low = middle
    else high = middle
  }
  return low
}

export const placeOnShape = (motion: Motion, shape: Shape, nextDistance: number) => {
  motion.distance = nextDistance
  if (nextDistance === motion.lastDistance && motion.heading !== null) return
  motion.lastDistance = nextDistance

  const { coordinates, distances } = shape
  const last = distances.length - 1
  const length = distances[last]!
  const startDist = nextDistance - SMOOTHING_SAMPLES * SMOOTHING_STEP_METERS
  const endDist = nextDistance + SMOOTHING_SAMPLES * SMOOTHING_STEP_METERS
  let seg = findSegment(distances, startDist, motion.segmentIndex)
  motion.segmentIndex = seg

  const segStart = distances[seg]!
  const segEnd = distances[seg + 1]!
  if (startDist >= segStart && endDist <= segEnd) {
    const span = segEnd - segStart
    const progress = span === 0 ? 0 : (nextDistance - segStart) / span
    const i0 = seg * 2
    const fromLon = coordinates[i0]!
    const fromLat = coordinates[i0 + 1]!
    const toLon = coordinates[i0 + 2]!
    const toLat = coordinates[i0 + 3]!
    motion.lon = fromLon + (toLon - fromLon) * progress
    motion.lat = fromLat + (toLat - fromLat) * progress
    motion.heading = bearingScalar(fromLon, fromLat, toLon, toLat) ?? motion.heading
    return
  }

  const firstLon = coordinates[0]!
  const firstLat = coordinates[1]!
  const lastLon = coordinates[last * 2]!
  const lastLat = coordinates[last * 2 + 1]!

  let lon = 0
  let lat = 0
  let headingFromLon = 0
  let headingFromLat = 0
  let headingToLon = 0
  let headingToLat = 0

  for (let offset = -SMOOTHING_SAMPLES; offset <= SMOOTHING_SAMPLES; offset++) {
    const d = nextDistance + offset * SMOOTHING_STEP_METERS
    let sampleLon: number
    let sampleLat: number
    if (d <= 0) {
      sampleLon = firstLon
      sampleLat = firstLat
    } else if (d >= length) {
      sampleLon = lastLon
      sampleLat = lastLat
    } else {
      while (seg < last - 1 && distances[seg + 1]! < d) seg++
      const d0 = distances[seg]!
      const span = distances[seg + 1]! - d0
      const progress = span === 0 ? 0 : (d - d0) / span
      const i0 = seg * 2
      const fromLon = coordinates[i0]!
      const fromLat = coordinates[i0 + 1]!
      sampleLon = fromLon + (coordinates[i0 + 2]! - fromLon) * progress
      sampleLat = fromLat + (coordinates[i0 + 3]! - fromLat) * progress
    }
    const weight = SMOOTHING_SAMPLES + 1 - Math.abs(offset)
    lon += sampleLon * weight
    lat += sampleLat * weight
    if (offset === -HEADING_OFFSET) {
      headingFromLon = sampleLon
      headingFromLat = sampleLat
    } else if (offset === HEADING_OFFSET) {
      headingToLon = sampleLon
      headingToLat = sampleLat
    }
  }

  const invWeight = 1 / SMOOTHING_WEIGHT
  motion.lon = lon * invWeight
  motion.lat = lat * invWeight
  motion.heading = bearingScalar(headingFromLon, headingFromLat, headingToLon, headingToLat) ?? motion.heading
}
