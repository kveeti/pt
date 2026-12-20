export const BUNDLE_SPLIT_GAP_PIXELS = 12
export const BUNDLE_SLIDE_MS = 300
export const BUNDLE_ROW_LENGTH = 5
export const BUNDLE_GAP_PIXELS = 6

export interface Placed {
  offset: [number, number]
  slideFrom: [number, number]
  slideStartedAt: number
  bundleId: number
  bundleSize: number
  bundleIndex: number
  x: number
  y: number
  halfWidth: number
  halfHeight: number
  isRowStart: boolean
  groupParent: Placed | null
  groupSize: number
  groupStart: number
  groupEnd: number
  sweepStamp: number
  isInSweep: boolean
}

export const unplaced = (): Placed => ({
  offset: [0, 0],
  slideFrom: [0, 0],
  slideStartedAt: 0,
  bundleId: 0,
  bundleSize: 0,
  bundleIndex: 0,
  x: 0,
  y: 0,
  halfWidth: 0,
  halfHeight: 0,
  isRowStart: false,
  groupParent: null,
  groupSize: 0,
  groupStart: 0,
  groupEnd: 0,
  sweepStamp: 0,
  isInSweep: false
})

export class ScratchList<T> {
  readonly items: Array<T> = []
  count = 0

  add(item: T) {
    this.items[this.count++] = item
  }

  reuse(create: () => T): T {
    const item = this.items[this.count] ?? create()
    this.items[this.count++] = item
    return item
  }

  clear() {
    this.count = 0
  }
}

const INSERTION_SORT_THRESHOLD = 24
const SORT_STACK = new Int32Array(64)

const insertionSort = <T>(items: Array<T>, start: number, end: number, compare: (a: T, b: T) => number) => {
  for (let i = start + 1; i < end; i++) {
    const item = items[i]!
    let j = i - 1
    while (j >= start && compare(items[j]!, item) > 0) {
      items[j + 1] = items[j]!
      j--
    }
    items[j + 1] = item
  }
}

export const sortSlice = <T>(items: Array<T>, start: number, end: number, compare: (a: T, b: T) => number) => {
  if (end - start <= INSERTION_SORT_THRESHOLD) {
    insertionSort(items, start, end, compare)
    return
  }
  let sorted = true
  for (let i = start + 1; i < end; i++) {
    if (compare(items[i - 1]!, items[i]!) > 0) {
      sorted = false
      break
    }
  }
  if (sorted) return

  let sp = 0
  let lo = start
  let hi = end - 1
  for (;;) {
    while (hi - lo + 1 > INSERTION_SORT_THRESHOLD) {
      const mid = (lo + hi) >> 1
      if (compare(items[mid]!, items[lo]!) < 0) {
        const tmp = items[lo]!
        items[lo] = items[mid]!
        items[mid] = tmp
      }
      if (compare(items[hi]!, items[lo]!) < 0) {
        const tmp = items[lo]!
        items[lo] = items[hi]!
        items[hi] = tmp
      }
      if (compare(items[mid]!, items[hi]!) < 0) {
        const tmp = items[mid]!
        items[mid] = items[hi]!
        items[hi] = tmp
      }
      const pivot = items[hi]!
      let i = lo
      let j = hi - 1
      for (;;) {
        while (i <= j && compare(items[i]!, pivot) < 0) i++
        while (j >= i && compare(items[j]!, pivot) > 0) j--
        if (i >= j) break
        const tmp = items[i]!
        items[i] = items[j]!
        items[j] = tmp
        i++
        j--
      }
      items[hi] = items[i]!
      items[i] = pivot

      const leftSize = i - lo
      const rightSize = hi - i
      if (leftSize > rightSize) {
        if (leftSize > 1) {
          SORT_STACK[sp++] = lo
          SORT_STACK[sp++] = i - 1
        }
        lo = i + 1
      } else {
        if (rightSize > 1) {
          SORT_STACK[sp++] = i + 1
          SORT_STACK[sp++] = hi
        }
        hi = i - 1
      }
    }
    if (hi > lo) insertionSort(items, lo, hi + 1, compare)
    if (sp === 0) break
    hi = SORT_STACK[--sp]!
    lo = SORT_STACK[--sp]!
  }
}

export const cubicBezier = (x1: number, y1: number, x2: number, y2: number) => {
  const curve = (a: number, b: number, t: number) => {
    const u = 1 - t
    return 3 * a * t * u * u + 3 * b * t * t * u + t * t * t
  }
  const solve = (x: number) => {
    let low = 0
    let high = 1
    for (let step = 0; step < 20; step++) {
      const middle = (low + high) * 0.5
      if (curve(x1, x2, middle) < x) low = middle
      else high = middle
    }
    return curve(y1, y2, (low + high) * 0.5)
  }
  const samples = 256
  const lut = new Float32Array(samples + 1)
  lut[0] = 0
  lut[samples] = 1
  for (let i = 1; i < samples; i++) lut[i] = solve(i / samples)
  return (x: number) => {
    if (x <= 0) return 0
    if (x >= 1) return 1
    const scaled = x * samples
    const idx = scaled | 0
    const frac = scaled - idx
    const a = lut[idx]!
    return a + (lut[idx + 1]! - a) * frac
  }
}

export const easeSlide = cubicBezier(0.32, 0.72, 0, 1)

export const slideToZero = (item: Placed, now: number, isResuming: boolean): boolean => {
  if (item.bundleId === 0 && item.offset[0] === 0 && item.offset[1] === 0) return false
  if (item.bundleId !== 0) {
    item.bundleId = 0
    item.bundleSize = 0
    item.bundleIndex = 0
    item.slideFrom[0] = item.offset[0]
    item.slideFrom[1] = item.offset[1]
    item.slideStartedAt = now
  }
  const prevX = item.offset[0]
  const prevY = item.offset[1]
  const progress = Math.min(1, (now - item.slideStartedAt) / BUNDLE_SLIDE_MS)
  const eased = isResuming || progress === 1 ? 1 : easeSlide(progress)
  item.offset[0] = item.slideFrom[0] * (1 - eased)
  item.offset[1] = item.slideFrom[1] * (1 - eased)
  return eased < 1 || prevX !== item.offset[0] || prevY !== item.offset[1]
}

const BOX_CELL_PIXELS = 64
const BOX_GRID_RADIUS = 48
const BOX_GRID_SIDE = BOX_GRID_RADIUS * 2 + 1

const boxCell = (pixels: number) =>
  Math.max(0, Math.min(BOX_GRID_SIDE - 1, Math.floor(pixels / BOX_CELL_PIXELS) + BOX_GRID_RADIUS))

export class BoxGrid {
  private readonly heads = new Int32Array(BOX_GRID_SIDE * BOX_GRID_SIDE)
  private readonly stamps = new Uint32Array(BOX_GRID_SIDE * BOX_GRID_SIDE)
  private stamp = 1
  private readonly bounds: Array<number> = []
  private boxCount = 0
  private readonly entryBoxes: Array<number> = []
  private readonly entryNext: Array<number> = []
  private entryCount = 0

  clear() {
    this.stamp++
    this.boxCount = 0
    this.entryCount = 0
  }

  add(left: number, right: number, top: number, bottom: number) {
    const box = this.boxCount++ * 4
    this.bounds[box] = left
    this.bounds[box + 1] = right
    this.bounds[box + 2] = top
    this.bounds[box + 3] = bottom
    for (let cx = boxCell(left); cx <= boxCell(right); cx++) {
      for (let cy = boxCell(top); cy <= boxCell(bottom); cy++) {
        const cell = cx * BOX_GRID_SIDE + cy
        const entry = this.entryCount++
        this.entryBoxes[entry] = box
        this.entryNext[entry] = this.stamps[cell] === this.stamp ? this.heads[cell]! : -1
        this.stamps[cell] = this.stamp
        this.heads[cell] = entry
      }
    }
  }

  overlaps(left: number, right: number, top: number, bottom: number) {
    const { bounds } = this
    for (let cx = boxCell(left); cx <= boxCell(right); cx++) {
      for (let cy = boxCell(top); cy <= boxCell(bottom); cy++) {
        const cell = cx * BOX_GRID_SIDE + cy
        if (this.stamps[cell] !== this.stamp) continue
        for (let entry = this.heads[cell]!; entry !== -1; entry = this.entryNext[entry]!) {
          const box = this.entryBoxes[entry]!
          if (left < bounds[box + 1]! && bounds[box]! < right && top < bounds[box + 3]! && bounds[box + 2]! < bottom) {
            return true
          }
        }
      }
    }
    return false
  }
}

const rootOf = <T extends Placed>(item: T): T => {
  let root: Placed = item
  while (root.groupParent !== root) root = root.groupParent!
  let current: Placed = item
  while (current.groupParent !== root) {
    const next = current.groupParent!
    current.groupParent = root
    current = next
  }
  return root as T
}

const byScreenX = (a: Placed, b: Placed) => a.x - b.x

export class Bundles<T extends Placed> {
  readonly placed = new ScratchList<T>()
  readonly grouped = new ScratchList<T>()
  readonly roots = new ScratchList<T>()
  private readonly sweep = new ScratchList<T>()
  private stamp = 0

  group(isLinking: boolean) {
    const { placed, grouped, roots } = this
    for (let i = 0; i < placed.count; i++) {
      const item = placed.items[i]!
      item.groupParent = item
      item.groupSize = 0
    }
    if (isLinking) this.link()
    roots.clear()
    grouped.clear()
    for (let i = 0; i < placed.count; i++) {
      const item = placed.items[i]!
      const root = rootOf(item)
      if (root.groupSize === 0) roots.add(root)
      root.groupSize++
      grouped.add(item)
    }
    let start = 0
    for (let r = 0; r < roots.count; r++) {
      const root = roots.items[r]!
      root.groupStart = start
      root.groupEnd = start
      start += root.groupSize
    }
    for (let i = 0; i < placed.count; i++) {
      const item = placed.items[i]!
      grouped.items[rootOf(item).groupEnd++] = item
    }
  }

  private link() {
    const { placed, sweep } = this
    this.stamp++
    for (let i = 0; i < placed.count; i++) {
      const item = placed.items[i]!
      item.sweepStamp = this.stamp
      if (item.isInSweep) continue
      item.isInSweep = true
      sweep.add(item)
    }
    let kept = 0
    let widest = 0
    for (let i = 0; i < sweep.count; i++) {
      const item = sweep.items[i]!
      if (item.sweepStamp !== this.stamp) {
        item.isInSweep = false
        continue
      }
      sweep.items[kept++] = item
      if (item.halfWidth > widest) widest = item.halfWidth
    }
    sweep.count = kept
    sortSlice(sweep.items, 0, kept, byScreenX)
    for (let i = 0; i < kept; i++) {
      const a = sweep.items[i]!
      const reach = a.x + a.halfWidth + widest + BUNDLE_SPLIT_GAP_PIXELS
      for (let j = i + 1; j < kept; j++) {
        const b = sweep.items[j]!
        if (b.x >= reach) break
        if (b.x - a.x >= a.halfWidth + b.halfWidth + BUNDLE_SPLIT_GAP_PIXELS) continue
        if (Math.abs(a.y - b.y) >= a.halfHeight + b.halfHeight + BUNDLE_SPLIT_GAP_PIXELS) continue
        const gap = a.bundleId !== 0 && a.bundleId === b.bundleId ? BUNDLE_SPLIT_GAP_PIXELS : 0
        const isOverlapping = Math.abs(a.x - b.x) < a.halfWidth + b.halfWidth + gap &&
          Math.abs(a.y - b.y) < a.halfHeight + b.halfHeight + gap
        if (isOverlapping) rootOf(a).groupParent = rootOf(b)
      }
    }
  }
}

let nextBundleId = 1

const byBundleIndex = (a: Placed, b: Placed) => a.bundleIndex - b.bundleIndex

const isSameBundle = (members: ReadonlyArray<Placed>, start: number, end: number) => {
  const first = members[start]!
  if (first.bundleId === 0 || first.bundleSize !== end - start) return false
  for (let i = start + 1; i < end; i++) {
    if (members[i]!.bundleId !== first.bundleId) return false
  }
  return true
}

export const layOutBundle = (
  members: ReadonlyArray<Placed>,
  start: number,
  end: number,
  bundleId: number,
  now: number,
  isResuming: boolean
) => {
  const size = end - start
  let sumX = 0
  let sumY = 0
  let maxHalfHeight = 0
  let rowCount = 0
  for (let i = start; i < end; i++) {
    const member = members[i]!
    sumX += member.x
    sumY += member.y
    if (member.halfHeight > maxHalfHeight) maxHalfHeight = member.halfHeight
    if (member.isRowStart) rowCount++
  }
  const centerX = sumX / size
  const centerY = sumY / size
  const rowHeight = maxHalfHeight * 2 + BUNDLE_GAP_PIXELS
  let hasActiveSlide = false
  let rowIndex = -1
  let left = 0
  let rowY = 0
  for (let i = start; i < end; i++) {
    const member = members[i]!
    if (member.isRowStart) {
      rowIndex++
      let rowEnd = i + 1
      while (rowEnd < end && !members[rowEnd]!.isRowStart) rowEnd++
      let widthSum = 0
      for (let k = i; k < rowEnd; k++) widthSum += members[k]!.halfWidth
      left = centerX - widthSum - (rowEnd - i - 1) * BUNDLE_GAP_PIXELS / 2
      rowY = centerY + (rowIndex - (rowCount - 1) / 2) * rowHeight
    }
    const index = i - start
    const targetX = left + member.halfWidth - member.x
    const targetY = rowY - member.y
    left += member.halfWidth * 2 + BUNDLE_GAP_PIXELS
    if (bundleId !== member.bundleId || index !== member.bundleIndex) {
      member.bundleId = bundleId
      member.bundleSize = size
      member.bundleIndex = index
      member.slideFrom[0] = member.offset[0]
      member.slideFrom[1] = member.offset[1]
      member.slideStartedAt = now
    }
    const progress = Math.min(1, (now - member.slideStartedAt) / BUNDLE_SLIDE_MS)
    const eased = isResuming || progress === 1 ? 1 : easeSlide(progress)
    const nextX = member.slideFrom[0] + (targetX - member.slideFrom[0]) * eased
    const nextY = member.slideFrom[1] + (targetY - member.slideFrom[1]) * eased
    if (progress < 1 || Math.abs(nextX - member.offset[0]) > 0.02 || Math.abs(nextY - member.offset[1]) > 0.02) {
      hasActiveSlide = true
    }
    member.offset[0] = nextX
    member.offset[1] = nextY
  }
  return hasActiveSlide
}

export interface BundleVehicle extends Placed {
  readonly vehicle: { readonly id: string }
}

const byVehiclePosition = (a: BundleVehicle, b: BundleVehicle) =>
  a.x + a.offset[0] - (b.x + b.offset[0]) || a.vehicle.id.localeCompare(b.vehicle.id)

export const arrangeVehicleBundle = <T extends BundleVehicle>(
  members: Array<T>,
  start: number,
  end: number,
  now: number,
  isResuming: boolean
) => {
  if (end - start === 1) {
    slideToZero(members[start]!, now, isResuming)
    return
  }
  const isKept = isSameBundle(members, start, end)
  const bundleId = isKept ? members[start]!.bundleId : nextBundleId++
  sortSlice(members, start, end, isKept ? byBundleIndex : byVehiclePosition)
  for (let i = start; i < end; i++) members[i]!.isRowStart = (i - start) % BUNDLE_ROW_LENGTH === 0
  layOutBundle(members, start, end, bundleId, now, isResuming)
}

export interface BundleStop extends Placed {
  readonly stop: { readonly id: string }
  readonly place: string
  placeAvgX: number
  placeAvgY: number
  placeMinIndex: number
}

const byPlaceBundleIndex = (a: BundleStop, b: BundleStop) =>
  a.placeMinIndex - b.placeMinIndex || a.bundleIndex - b.bundleIndex

const byPlacePosition = (a: BundleStop, b: BundleStop) =>
  a.placeAvgY - b.placeAvgY ||
  a.placeAvgX - b.placeAvgX ||
  a.place.localeCompare(b.place) ||
  a.x + a.offset[0] - (b.x + b.offset[0]) ||
  a.stop.id.localeCompare(b.stop.id)

export const arrangeStopBundle = <T extends BundleStop>(
  members: Array<T>,
  start: number,
  end: number,
  now: number,
  isResuming: boolean
) => {
  if (end - start === 1) return slideToZero(members[start]!, now, isResuming)
  const isKept = isSameBundle(members, start, end)
  const bundleId = isKept ? members[start]!.bundleId : nextBundleId++
  for (let i = start; i < end; i++) members[i]!.placeMinIndex = -1
  for (let i = start; i < end; i++) {
    if (members[i]!.placeMinIndex >= 0) continue
    const place = members[i]!.place
    let sumX = 0
    let sumY = 0
    let count = 0
    let minIndex = Infinity
    for (let k = i; k < end; k++) {
      const member = members[k]!
      if (member.place !== place) continue
      sumX += member.x
      sumY += member.y
      count++
      if (member.bundleIndex < minIndex) minIndex = member.bundleIndex
    }
    for (let k = i; k < end; k++) {
      const member = members[k]!
      if (member.place !== place) continue
      member.placeAvgX = sumX / count
      member.placeAvgY = sumY / count
      member.placeMinIndex = minIndex
    }
  }
  sortSlice(members, start, end, isKept ? byPlaceBundleIndex : byPlacePosition)
  let placeStart = start
  for (let i = start; i < end; i++) {
    if (i > start && members[i]!.place !== members[i - 1]!.place) placeStart = i
    members[i]!.isRowStart = (i - placeStart) % BUNDLE_ROW_LENGTH === 0
  }
  return layOutBundle(members, start, end, bundleId, now, isResuming)
}
