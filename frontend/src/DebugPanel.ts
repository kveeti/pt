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
const FPS_MIN_CEILING = 65

const FpsGraph = Mount.make(
  "FpsGraph",
  { args: { resetCount: Schema.Number } },
  (host: HTMLElement, args, changes) =>
    Effect.gen(function*() {
      const canvas = host.querySelector<HTMLCanvasElement>(".debug-fps-canvas")
      const readout = host.querySelector<HTMLElement>(".debug-fps-readout")
      const ctx = canvas?.getContext("2d") ?? null
      if (canvas === null || ctx === null) return Component.noop

      const darkScheme = matchMedia("(prefers-color-scheme: dark)")
      let samples: Array<{ readonly time: number; readonly dt: number; readonly fps: number }> = []
      let head = 0
      let ceiling = FPS_MIN_CEILING
      let previous = 0
      let wasHidden = false
      let lastReadout = 0
      let resetCount = args.resetCount
      let cachedGradKey = ""
      let cachedStrokeGrad: CanvasGradient | null = null
      let cachedFillGrad: CanvasGradient | null = null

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
            samples = []
            head = 0
            ceiling = FPS_MIN_CEILING
            previous = 0
            lastReadout = 0
            if (readout !== null) readout.textContent = "—"
          }
        })
      ).pipe(Effect.forkScoped)

      let frame = 0
      const draw = () => {
        const now = performance.now()
        if (wasHidden) {
          wasHidden = false
          previous = now
        } else if (previous > 0) {
          const dt = now - previous
          previous = now
          if (dt > 0) {
            samples.push({ time: now, dt, fps: 1000 / dt })
          }
        } else {
          previous = now
        }

        const cutoff = now - FPS_WINDOW_MS - 100
        while (head < samples.length && samples[head]!.time < cutoff) head++
        if (head > 64 && head * 2 >= samples.length) {
          samples = samples.slice(head)
          head = 0
        }
        const activeCount = samples.length - head

        const dpr = Math.min(window.devicePixelRatio || 1, 2)
        const cssWidth = canvas.clientWidth
        const cssHeight = canvas.clientHeight
        if (cssWidth > 0 && cssHeight > 0) {
          const targetW = Math.round(cssWidth * dpr)
          const targetH = Math.round(cssHeight * dpr)
          if (canvas.width !== targetW || canvas.height !== targetH) {
            canvas.width = targetW
            canvas.height = targetH
          }

          let maxInWindow = 0
          let minInWindow = Infinity
          let peakDt = 0
          let recentCount = 0
          let recentDt = 0
          const avgCutoff = now - FPS_AVG_WINDOW_MS
          for (let i = head; i < samples.length; i++) {
            const sample = samples[i]!
            if (sample.fps > maxInWindow) maxInWindow = sample.fps
            if (sample.fps < minInWindow) minInWindow = sample.fps
            if (sample.dt > peakDt) peakDt = sample.dt
            if (sample.time >= avgCutoff) {
              recentCount++
              recentDt += sample.dt
            }
          }
          const avgFps = recentDt > 0 ? (recentCount * 1000) / recentDt : 0
          const targetCeiling = Math.max(FPS_MIN_CEILING, Math.min(300, maxInWindow) * 1.1)
          const stepDt = activeCount > 0 ? Math.min(samples[samples.length - 1]!.dt, 100) : 16
          ceiling += (targetCeiling - ceiling) * (1 - Math.exp(-stepDt / 250))

          if (readout !== null && now - lastReadout >= FPS_READOUT_MS && recentCount > 0) {
            lastReadout = now
            readout.textContent =
              `${String(Math.round(avgFps)).padStart(3)} fps  min ${String(Math.round(minInWindow)).padEnd(3)}  max ${`${Math.round(peakDt)}ms`.padEnd(5)}`
          }

          ctx.save()
          ctx.scale(dpr, dpr)
          ctx.clearRect(0, 0, cssWidth, cssHeight)

          const padTop = 3
          const padBottom = 2
          const plotH = cssHeight - padTop - padBottom
          const yOf = (fps: number) => padTop + plotH * (1 - Math.min(1, Math.max(0, fps / ceiling)))

          const isDark = darkScheme.matches
          ctx.strokeStyle = isDark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.1)"
          ctx.lineWidth = 1
          ctx.setLineDash([3, 3])
          for (const ref of [60, 30]) {
            if (ref > ceiling) continue
            const y = Math.round(yOf(ref)) + 0.5
            ctx.beginPath()
            ctx.moveTo(0, y)
            ctx.lineTo(cssWidth, y)
            ctx.stroke()
          }
          ctx.setLineDash([])

          if (activeCount >= 2) {
            const xOf = (time: number) => cssWidth * (1 - (now - time) / FPS_WINDOW_MS)
            const stopGood = Math.min(1, Math.max(0, yOf(52) / cssHeight))
            const stopWarn = Math.min(1, Math.max(stopGood, yOf(34) / cssHeight))
            const stopBad = Math.min(1, Math.max(stopWarn, yOf(24) / cssHeight))
            const gradKey = `${cssHeight}|${Math.round(stopGood * 100)}|${Math.round(stopWarn * 100)}|${Math.round(stopBad * 100)}`
            if (gradKey !== cachedGradKey || cachedStrokeGrad === null || cachedFillGrad === null) {
              cachedGradKey = gradKey
              const sg = ctx.createLinearGradient(0, 0, 0, cssHeight)
              sg.addColorStop(0, "#30d158")
              sg.addColorStop(stopGood, "#30d158")
              sg.addColorStop(stopWarn, "#ff9f0a")
              sg.addColorStop(stopBad, "#ff453a")
              sg.addColorStop(1, "#ff453a")
              cachedStrokeGrad = sg

              const fg = ctx.createLinearGradient(0, 0, 0, cssHeight)
              fg.addColorStop(0, "rgba(48, 209, 88, 0.28)")
              fg.addColorStop(stopGood, "rgba(48, 209, 88, 0.20)")
              fg.addColorStop(stopWarn, "rgba(255, 159, 10, 0.16)")
              fg.addColorStop(stopBad, "rgba(255, 69, 58, 0.14)")
              fg.addColorStop(1, "rgba(255, 69, 58, 0.02)")
              cachedFillGrad = fg
            }
            const strokeGrad = cachedStrokeGrad
            const fillGrad = cachedFillGrad

            const traceLine = () => {
              const first = samples[head]!
              ctx.moveTo(xOf(first.time), yOf(first.fps))
              for (let index = head + 1; index < samples.length; index++) {
                const sample = samples[index]!
                ctx.lineTo(xOf(sample.time), yOf(sample.fps))
              }
            }

            ctx.beginPath()
            traceLine()
            const lastX = xOf(samples[samples.length - 1]!.time)
            const firstX = xOf(samples[0]!.time)
            ctx.lineTo(lastX, cssHeight)
            ctx.lineTo(firstX, cssHeight)
            ctx.closePath()
            ctx.fillStyle = fillGrad
            ctx.fill()

            ctx.beginPath()
            traceLine()
            ctx.strokeStyle = strokeGrad
            ctx.lineWidth = 1.5
            ctx.lineJoin = "round"
            ctx.lineCap = "round"
            ctx.stroke()
          }

          ctx.restore()
        }

        frame = requestAnimationFrame(draw)
      }

      frame = requestAnimationFrame(draw)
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
      options.isShowingStatus && h.div.class("debug-status").onMount(FpsGraph({ resetCount: options.resetCount })).children(
        h.span.class(stats?.connection === "connected" ? "debug-dot is-connected" : "debug-dot"),
        h.span.class("debug-fps-readout").children("—"),
        h.canvas.class("debug-fps-canvas"),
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
