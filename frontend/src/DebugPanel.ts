import { Component, Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Effect, Schema, Stream } from "effect"
import { DEBUG_FINLAND, DEBUG_PLACES, type DebugStats } from "./VehicleMap.ts"

const formatBytes = (bytes: number) => {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${Math.round(bytes)} B`
}

const formatRate = (bytesPerSec: number) => `${formatBytes(bytesPerSec)}/s`

const formatCount = (value: number) =>
  value >= 10 ? `${Math.round(value)}` : value > 0 ? value.toFixed(1) : "0"

const formatDuration = (seconds: number) => {
  const total = Math.floor(seconds)
  const mins = Math.floor(total / 60)
  const secs = total % 60
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`
}

const FPS_WINDOW_MS = 5000
const FPS_AVG_WINDOW_MS = 500
const FPS_READOUT_MS = 120
const FPS_RING_SIZE = 1024
const FPS_RING_MASK = FPS_RING_SIZE - 1

const FpsReadout = Mount.make(
  "FpsReadout",
  { args: { resetCount: Schema.Number } },
  (host: HTMLElement, args, changes) =>
    Effect.gen(function*() {
      const readout = host.querySelector<HTMLElement>(".debug-fps-readout")
      if (readout === null) return Component.noop

      const sampleTime = new Float64Array(FPS_RING_SIZE)
      const sampleDt = new Float32Array(FPS_RING_SIZE)
      const sampleFps = new Float32Array(FPS_RING_SIZE)
      let head = 0
      let tail = 0
      let previous = 0
      let wasHidden = false
      let lastReadout = 0
      let resetCount = args.resetCount

      const onVisibility = () => {
        if (document.hidden) wasHidden = true
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => document.addEventListener("visibilitychange", onVisibility)),
        () => Effect.sync(() => document.removeEventListener("visibilitychange", onVisibility))
      )

      yield* Stream.runForEach(changes, (latest) =>
        Effect.sync(() => {
          if (latest.resetCount !== resetCount) {
            resetCount = latest.resetCount
            head = 0
            tail = 0
            previous = 0
            lastReadout = 0
            readout.textContent = "—"
          }
        })
      ).pipe(Effect.forkScoped)

      let frame = 0
      const tick = () => {
        const now = performance.now()
        if (wasHidden) {
          wasHidden = false
          previous = now
        } else if (previous > 0) {
          const dt = now - previous
          previous = now
          if (dt > 0) {
            const idx = tail & FPS_RING_MASK
            sampleTime[idx] = now
            sampleDt[idx] = dt
            sampleFps[idx] = 1000 / dt
            tail++
            if (tail - head > FPS_RING_SIZE) head = tail - FPS_RING_SIZE
          }
        } else {
          previous = now
        }

        if (now - lastReadout >= FPS_READOUT_MS) {
          const cutoff = now - FPS_WINDOW_MS - 100
          while (head < tail && sampleTime[head & FPS_RING_MASK]! < cutoff) head++
          let minInWindow = Infinity
          let peakDt = 0
          let recentCount = 0
          let recentDt = 0
          const avgCutoff = now - FPS_AVG_WINDOW_MS
          for (let i = head; i < tail; i++) {
            const idx = i & FPS_RING_MASK
            const fps = sampleFps[idx]!
            const dt = sampleDt[idx]!
            if (fps < minInWindow) minInWindow = fps
            if (dt > peakDt) peakDt = dt
            if (sampleTime[idx]! >= avgCutoff) {
              recentCount++
              recentDt += dt
            }
          }
          if (recentCount > 0) {
            lastReadout = now
            const avgFps = recentDt > 0 ? (recentCount * 1000) / recentDt : 0
            readout.textContent =
              `${String(Math.round(avgFps)).padStart(3)} fps  min ${String(Math.round(minInWindow)).padEnd(3)}  max ${`${Math.round(peakDt)}ms`.padEnd(5)}`
          }
        }

        frame = requestAnimationFrame(tick)
      }

      frame = requestAnimationFrame(tick)
      yield* Effect.addFinalizer(() => Effect.sync(() => cancelAnimationFrame(frame)))
      return Component.noop
    })
)

export const DebugMenu = Schema.Literals(["places", "resets"])
export type DebugMenu = typeof DebugMenu.Type

const ICON_ATTRS = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  "stroke-width": "2",
  "stroke-linecap": "round",
  "stroke-linejoin": "round",
  "aria-hidden": "true"
} as const

export const Debug = <M>(
  h: Html.H<M>,
  options: {
    readonly isOpen: boolean
    readonly isShowingStatus: boolean
    readonly menu: DebugMenu | null
    readonly isShowingTiles: boolean
    readonly isShowingStats: boolean
    readonly resetCount: number
    readonly stats: DebugStats | null
    readonly onToggle: M
    readonly onToggleStatus: M
    readonly onToggleMenu: (menu: DebugMenu) => M
    readonly onToggleTiles: M
    readonly onToggleStats: M
    readonly onReset: M
    readonly onReconnect: M
    readonly onUnreadAlerts: M
    readonly onReload: M
    readonly onClearCache: M
    readonly onJump: (place: string) => M
  }
) => {
  const { stats } = options
  const pressed = (isPressed: boolean) => isPressed ? "true" : "false"
  const tierLabel = stats === null
    ? "…"
    : stats.detailTiles.length > 0
    ? (stats.overviewTiles.length > 0 ? "z10 + z8" : "z10 detail")
    : stats.overviewTier === "regional"
    ? "z8 regional"
    : "z6 wide (thinned)"

  return h.div.class("debug").children(
    !import.meta.env.DEV && h.button
      .class("debug-toggle")
      .attrs({ type: "button", "aria-label": "Debug", "aria-pressed": pressed(options.isOpen) })
      .on("click", options.onToggle)
      .children(h.svg.attrs(ICON_ATTRS).children(h.polyline.attr("points", "22 12 18 12 15 21 9 3 6 12 2 12"))),
    options.isOpen && h.div.class("debug-readouts").children(
      options.isShowingStatus && h.div.class("debug-status").onMount(FpsReadout({ resetCount: options.resetCount })).children(
        h.span.class(stats?.connection === "connected" ? "debug-dot is-connected" : "debug-dot"),
        h.span.class("debug-fps-readout").children("—"),
        stats !== null && h.span.class("debug-position").children(`z${stats.zoom.toFixed(1)} · ${stats.lat.toFixed(3)}, ${stats.lon.toFixed(3)}`),
        stats !== null && stats.slowFrames.length > 0 && h.div.class("debug-slow").children(
          ...stats.slowFrames.map((slow) =>
            h.div.children(
              [
                `${slow.gapMs.toFixed(0)}ms`.padStart(5),
                `ours ${slow.oursMs.toFixed(1)}`,
                ...([
                  ["stops", slow.stopsMs],
                  ["text", slow.textMs],
                  ["cam", slow.camMs],
                  ["route", slow.routeMs],
                  ["layout", slow.layoutMs],
                  ["map", slow.mapMs]
                ] as const).filter(([, ms]) => ms >= 0.1).map(([label, ms]) => `${label} ${ms.toFixed(1)}`),
                ...(slow.tiles > 0 ? [`tiles ${slow.tiles}`] : []),
                ...(slow.domChanges > 0 ? [`dom ${slow.domChanges}`] : []),
                ...(slow.isGc ? ["gc"] : []),
                `${slow.ageSeconds.toFixed(0)}s`
              ].join("  ")
            )
          )
        )
      ),
      options.isShowingStats && h.div.class("debug-stats").children(
        stats === null
          ? h.span.children("Connecting…")
          : h.div.class("debug-stats-body").children(
            h.div.class("debug-section-title").children(
              h.span.children(`Flow · ${tierLabel}`),
              h.span.class("debug-total").children(
                `${formatRate(stats.totalBytesPerSec)} · ${formatBytes(stats.sessionBytes)} (${formatDuration(stats.sessionSeconds)})`
              )
            ),
            h.div.class("debug-grid").children(
              h.span.class("debug-label").children(h.span.class("debug-swatch is-detail"), "Detail z10"),
              h.span.class("debug-val").children(formatRate(stats.detailBytesPerSec)),
              h.span.class("debug-sub").children(`${formatCount(stats.detailPacketsPerSec)}/s · ${formatCount(stats.detailRecordsPerSec)} rec`),
              h.span.class("debug-label").children(h.span.class("debug-swatch is-regional"), "Regional z8"),
              h.span.class("debug-val").children(formatRate(stats.regionalBytesPerSec)),
              h.span.class("debug-sub").children(`${formatCount(stats.regionalPacketsPerSec)}/s · ${formatCount(stats.regionalRecordsPerSec)} rec`),
              h.span.class("debug-label").children(h.span.class("debug-swatch is-wide"), "Wide z6"),
              h.span.class("debug-val").children(formatRate(stats.wideBytesPerSec)),
              h.span.class("debug-sub").children(`${formatCount(stats.widePacketsPerSec)}/s · ${formatCount(stats.wideRecordsPerSec)} rec`),
              h.span.class("debug-label").children(h.span.class("debug-swatch is-stream"), "Stream"),
              h.span.class("debug-val").children(formatRate(stats.streamBytesPerSec)),
              h.span.class("debug-sub").children(`${formatCount(stats.streamMessagesPerSec)} msg/s`)
            ),
            h.div.class("debug-kv").children(
              h.span.class("debug-label").children("Tiles detail / overview"),
              h.span.class("debug-val").children(`${stats.detailTiles.length} / ${stats.overviewTiles.length}`),
              h.span.class("debug-label").children("Trips / vehicles"),
              h.span.class("debug-val").children(`${stats.wantedTrips.length} / ${stats.wantedVehicles.length}`),
              h.span.class("debug-label").children("Vehicles drawn / live / known"),
              h.span.class("debug-val").children(`${stats.drawnVehicles} / ${stats.trackedVehicles} / ${stats.knownVehicles}`),
              h.span.class("debug-label").children("Area lines"),
              h.span.class("debug-val").children(`${stats.liveTrips}`),
              h.span.class("debug-label").children("Draw peak (5s)"),
              h.span.class("debug-val").children(`${stats.drawMs.toFixed(1)} ms`),
              h.span.class("debug-label").children("Collections / s"),
              h.span.class("debug-val").children(stats.gcPerSecond.toFixed(1)),
              h.span.class("debug-label").children("Cache shapes / stop tiles"),
              h.span.class("debug-val").children(`${stats.cachedShapes} / ${stats.cachedStopTiles}`),
              stats.connectCount > 1 && h.span.class("debug-label").children("Reconnects"),
              stats.connectCount > 1 && h.span.class("debug-val").children(`${stats.connectCount - 1}`)
            )
          )
      )
    ),
    options.isOpen && h.div.class("debug-control is-status").children(
      h.button
        .class("debug-button")
        .attrs({ type: "button", "aria-label": "Status", "aria-pressed": pressed(options.isShowingStatus) })
        .on("click", options.onToggleStatus)
        .children(
          h.svg.attrs(ICON_ATTRS).children(
            h.circle.attrs({ cx: "12", cy: "12", r: "8" }),
            h.path.attr("d", "M12 2v4M12 18v4M2 12h4M18 12h4")
          )
        )
    ),
    options.isOpen && h.div.class("debug-control is-jump").children(
      options.menu === "places" && h.div.class("debug-menu").children(
        ...[DEBUG_FINLAND, ...Object.keys(DEBUG_PLACES)].map((place) =>
          h.button
            .class("debug-menu-item")
            .attrs({ type: "button" })
            .on("click", options.onJump(place))
            .children(place)
        )
      ),
      h.button
        .class("debug-button")
        .attrs({ type: "button", "aria-label": "Jump to place", "aria-expanded": pressed(options.menu === "places") })
        .on("click", options.onToggleMenu("places"))
        .children(
          h.svg.attrs(ICON_ATTRS).children(
            h.path.attr("d", "M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"),
            h.circle.attrs({ cx: "12", cy: "10", r: "3" })
          )
        )
    ),
    options.isOpen && h.div.class("debug-control is-stats").children(
      h.button
        .class("debug-button")
        .attrs({ type: "button", "aria-label": "Stats", "aria-pressed": pressed(options.isShowingStats) })
        .on("click", options.onToggleStats)
        .children(
          h.svg.attrs(ICON_ATTRS).children(
            h.path.attr("d", "M18 20V10M12 20V4M6 20v-6")
          )
        )
    ),
    options.isOpen && h.div.class("debug-control is-tiles").children(
      h.button
        .class("debug-button")
        .attrs({ type: "button", "aria-label": "Tiles", "aria-pressed": pressed(options.isShowingTiles) })
        .on("click", options.onToggleTiles)
        .children(
          h.svg.attrs(ICON_ATTRS).children(
            h.rect.attrs({ x: "3", y: "3", width: "7", height: "7" }),
            h.rect.attrs({ x: "14", y: "3", width: "7", height: "7" }),
            h.rect.attrs({ x: "14", y: "14", width: "7", height: "7" }),
            h.rect.attrs({ x: "3", y: "14", width: "7", height: "7" })
          )
        )
    ),
    options.isOpen && h.div.class("debug-control is-reset").children(
      options.menu === "resets" && h.div.class("debug-menu").children(
        h.button.class("debug-menu-item").attrs({ type: "button" }).on("click", options.onReset).children("Reset stats"),
        h.button.class("debug-menu-item").attrs({ type: "button" }).on("click", options.onReconnect).children("Reconnect"),
        h.button.class("debug-menu-item").attrs({ type: "button" }).on("click", options.onUnreadAlerts).children("Unread alerts"),
        h.button.class("debug-menu-item").attrs({ type: "button" }).on("click", options.onReload).children("Reload"),
        h.button.class("debug-menu-item").attrs({ type: "button" }).on("click", options.onClearCache).children("Clear cache")
      ),
      h.button
        .class("debug-button")
        .attrs({ type: "button", "aria-label": "Reset", "aria-expanded": pressed(options.menu === "resets") })
        .on("click", options.onToggleMenu("resets"))
        .children(
          h.svg.attrs(ICON_ATTRS).children(
            h.path.attr("d", "M3 12a9 9 0 1 0 3-6.7L3 8"),
            h.path.attr("d", "M3 3v5h5")
          )
        )
    )
  )
}
