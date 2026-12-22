import type maplibregl from "maplibre-gl"

const TOUCHPAD_GESTURE_GAP_MS = 400
const TOUCHPAD_MAX_FIRST_DELTA = 50
const PINCH_ZOOM_PER_DELTA = 0.02
const PINCH_EASE_MS = 50
const PINCH_DONE_ZOOM = 0.001
const PINCH_END_MS = 40
const PINCH_SAMPLE_MS = 100
const PINCH_MOMENTUM_MS = 120
const PINCH_MIN_VELOCITY = 0.00005

export interface MapGestureController {
  readonly isActive: () => boolean
  setOnGestureEnd(callback: () => void): void
  setOnUserCamera(callback: () => void): void
  destroy(): void
}

export const attachMapGestures = (node: HTMLElement, map: maplibregl.Map): MapGestureController => {
  let isTouchpad = false
  let lastWheelAt = 0
  let isWheelPanning = false
  let wheelPanTimer: ReturnType<typeof setTimeout> | undefined
  let onGestureEnd: (() => void) | null = null
  let onUserCamera: (() => void) | null = null
  let pinchTarget: number | null = null
  let pinchAround: maplibregl.LngLat | null = null
  let pinchFrame = 0
  let pinchPrevious = 0
  let pinchSamples: Array<{ readonly time: number; readonly delta: number }> = []
  let lastPinchAt = 0
  let pinchVelocity: number | null = null
  let isTouchingMap = false

  const stopPinch = () => {
    const wasPinching = pinchTarget !== null
    cancelAnimationFrame(pinchFrame)
    pinchTarget = null
    if (wasPinching) onGestureEnd?.()
  }

  const clampZoom = (zoom: number) => Math.min(map.getMaxZoom(), Math.max(map.getMinZoom(), zoom))

  const stepPinch = (now: number) => {
    if (pinchTarget === null || pinchAround === null) return
    const elapsed = Math.max(0, now - pinchPrevious)
    pinchPrevious = now
    if (pinchVelocity === null && now - lastPinchAt > PINCH_END_MS) {
      const recent = pinchSamples.filter(({ time }) => lastPinchAt - time < PINCH_SAMPLE_MS)
      pinchVelocity = recent.reduce((sum, { delta }) => sum + delta, 0) / PINCH_SAMPLE_MS
      pinchSamples = []
      pinchTarget = clampZoom(pinchTarget + pinchVelocity * (now - lastPinchAt))
    } else if (pinchVelocity !== null) {
      pinchVelocity *= Math.exp(-elapsed / PINCH_MOMENTUM_MS)
      pinchTarget = clampZoom(pinchTarget + pinchVelocity * elapsed)
    }
    const zoom = map.getZoom()
    const isCoasting = pinchVelocity === null || Math.abs(pinchVelocity) > PINCH_MIN_VELOCITY
    const isDone = !isCoasting && Math.abs(pinchTarget - zoom) < PINCH_DONE_ZOOM
    const follow = 1 - Math.exp(-elapsed / PINCH_EASE_MS)
    const target = pinchTarget
    if (isDone) pinchTarget = null
    map.zoomTo(isDone ? target : zoom + (target - zoom) * follow, { duration: 0, around: pinchAround })
    if (isDone) {
      onGestureEnd?.()
      return
    }
    pinchFrame = requestAnimationFrame(stepPinch)
  }

  const handleWheel = (event: WheelEvent) => {
    if (event.ctrlKey) {
      onUserCamera?.()
      event.preventDefault()
      event.stopPropagation()
      const bounds = node.getBoundingClientRect()
      pinchAround = map.unproject([event.clientX - bounds.left, event.clientY - bounds.top])
      const now = performance.now()
      if (pinchTarget === null) {
        pinchTarget = map.getZoom()
        pinchPrevious = now
        pinchFrame = requestAnimationFrame(stepPinch)
      }
      const delta = -event.deltaY * PINCH_ZOOM_PER_DELTA
      pinchTarget = clampZoom(pinchTarget + delta)
      pinchSamples = [...pinchSamples.filter(({ time }) => now - time < PINCH_SAMPLE_MS), { time: now, delta }]
      lastPinchAt = now
      pinchVelocity = null
      return
    }
    stopPinch()
    const isLines = event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL
    if (event.timeStamp - lastWheelAt > TOUCHPAD_GESTURE_GAP_MS) {
      isTouchpad = !isLines && (event.deltaX !== 0 || Math.abs(event.deltaY) < TOUCHPAD_MAX_FIRST_DELTA)
    }
    lastWheelAt = event.timeStamp
    if (!isTouchpad || isLines) return
    onUserCamera?.()
    event.preventDefault()
    event.stopPropagation()
    isWheelPanning = true
    clearTimeout(wheelPanTimer)
    wheelPanTimer = setTimeout(() => {
      isWheelPanning = false
      onGestureEnd?.()
    }, 160)
    map.panBy([event.deltaX, event.deltaY], { duration: 0 })
  }

  const onTouchStart = () => {
    isTouchingMap = true
  }
  const onTouchEnd = (event: maplibregl.MapTouchEvent) => {
    isTouchingMap = event.originalEvent.touches.length > 0
    if (!isTouchingMap && !map.isMoving()) onGestureEnd?.()
  }
  const onBlur = () => {
    const wasTouching = isTouchingMap
    isTouchingMap = false
    if (wasTouching && !map.isMoving()) onGestureEnd?.()
  }

  node.addEventListener("wheel", handleWheel, { capture: true, passive: false })
  node.addEventListener("pointerdown", stopPinch, { capture: true })
  window.addEventListener("blur", onBlur)
  map.on("touchstart", onTouchStart)
  map.on("touchend", onTouchEnd)
  map.on("touchcancel", onTouchEnd)

  return {
    isActive: () => map.isMoving() || isWheelPanning || pinchTarget !== null || isTouchingMap,
    setOnGestureEnd: (callback) => {
      onGestureEnd = callback
    },
    setOnUserCamera: (callback) => {
      onUserCamera = callback
    },
    destroy: () => {
      node.removeEventListener("wheel", handleWheel, { capture: true })
      node.removeEventListener("pointerdown", stopPinch, { capture: true })
      window.removeEventListener("blur", onBlur)
      map.off("touchstart", onTouchStart)
      map.off("touchend", onTouchEnd)
      map.off("touchcancel", onTouchEnd)
      stopPinch()
      clearTimeout(wheelPanTimer)
    }
  }
}
