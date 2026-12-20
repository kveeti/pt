import { Component, Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Effect, Queue, Schema, Stream } from "effect"
import { AppRoute } from "./routes.ts"
import type { SelectedVehicle } from "./VehicleMap.ts"

const SOON_MINUTES = 10
const SHOWN_DELAY_SECONDS = 120
const SHOWN_DWELL_SECONDS = 120
const SHEET_GLIDE_MS = 250
const BUMP_MS = 250

export const Departure = Schema.Struct({
  trip: Schema.String,
  stop: Schema.String,
  route: Schema.String,
  mode: Schema.String,
  headsign: Schema.String,
  platform: Schema.NullOr(Schema.String),
  time: Schema.Number,
  liveTime: Schema.NullOr(Schema.Number),
  vehicle: Schema.NullOr(Schema.String),
  isPassed: Schema.Boolean,
  isCanceled: Schema.Boolean,
  hasAlert: Schema.Boolean
})

export const Alert = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  text: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String)
})
export type Alert = typeof Alert.Type

const PlaceStop = Schema.Struct({
  id: Schema.String,
  platform: Schema.NullOr(Schema.String),
  code: Schema.String,
  mode: Schema.String,
  heading: Schema.optional(Schema.NullOr(Schema.Number))
})

const StopView = Schema.Struct({
  name: Schema.String,
  platform: Schema.NullOr(Schema.String),
  code: Schema.String,
  heading: Schema.optional(Schema.NullOr(Schema.Number)),
  place: Schema.NullOr(Schema.String),
  stops: Schema.Array(PlaceStop),
  departures: Schema.Array(Departure),
  alerts: Schema.Array(Alert)
})

export const Line = Schema.Struct({
  route: Schema.String,
  mode: Schema.String,
  headsign: Schema.String,
  stop: Schema.String,
  stopName: Schema.String,
  stopHeading: Schema.optional(Schema.NullOr(Schema.Number)),
  departures: Schema.Array(Departure)
})

export const Area = Schema.Struct({
  lines: Schema.Array(Line),
  now: Schema.Number
})

const TripStop = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  platform: Schema.NullOr(Schema.String),
  arrival: Schema.Number,
  departure: Schema.Number,
  liveArrival: Schema.NullOr(Schema.Number),
  liveDeparture: Schema.NullOr(Schema.Number),
  time: Schema.Number,
  liveTime: Schema.NullOr(Schema.Number),
  isPassed: Schema.Boolean,
  isSkipped: Schema.Boolean
})

const Trip = Schema.Struct({
  route: Schema.String,
  mode: Schema.String,
  vehicle: Schema.NullOr(Schema.String),
  shape: Schema.NullOr(Schema.String),
  headsign: Schema.String,
  isCanceled: Schema.Boolean,
  stops: Schema.Array(TripStop),
  alerts: Schema.Array(Alert)
})

export const StopPanel = Schema.Struct({ key: Schema.String, value: Schema.NullOr(StopView), now: Schema.Number })
export type StopPanel = typeof StopPanel.Type

export const TripPanel = Schema.Struct({ key: Schema.String, value: Schema.NullOr(Trip), now: Schema.Number })
export type TripPanel = typeof TripPanel.Type

export const isInSamePlace = (panel: StopPanel | null, id: string) => {
  const stop = panel?.value ?? null
  if (stop === null || stop.place === null) return false
  return id === stop.place || stop.stops.some((sibling) => sibling.id === id)
}

export const nextStopIndex = (trip: TripPanel) =>
  (trip.value?.stops ?? []).findIndex((stop) => !stop.isPassed && !stop.isSkipped)

const clock = new Intl.DateTimeFormat("fi-FI", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Helsinki" })
const MAX_FORMAT_CACHE = 2048
const clockCache = new Map<number, string>()
const formatClock = (epochSec: number): string => {
  const cached = clockCache.get(epochSec)
  if (cached !== undefined) return cached
  const formatted = clock.format(epochSec * 1000)
  if (clockCache.size >= MAX_FORMAT_CACHE) clockCache.clear()
  clockCache.set(epochSec, formatted)
  return formatted
}

const stopHrefCache = new Map<string, string>()
const stopHref = (id: string): string => {
  const cached = stopHrefCache.get(id)
  if (cached !== undefined) return cached
  const href = AppRoute.Stop.href({ params: { id } })
  if (stopHrefCache.size >= MAX_FORMAT_CACHE) stopHrefCache.clear()
  stopHrefCache.set(id, href)
  return href
}

const tripHrefCache = new Map<string, string>()
const tripHref = (id: string): string => {
  const cached = tripHrefCache.get(id)
  if (cached !== undefined) return cached
  const href = AppRoute.Trip.href({ params: { id } })
  if (tripHrefCache.size >= MAX_FORMAT_CACHE) tripHrefCache.clear()
  tripHrefCache.set(id, href)
  return href
}

const departureTime = (time: number, now: number) => {
  const minutes = Math.floor((time * 1000 - now) / 60_000)
  if (minutes <= 0) return "now"
  if (minutes < SOON_MINUTES) return `${minutes} min`
  return formatClock(time)
}

const rowTimes = <M>(
  h: Html.H<M>,
  row: { readonly time: number; readonly liveTime: number | null },
  isCanceled: boolean,
  format: (time: number) => string,
  timeClass = "panel-row-time"
) => {
  const isLive = row.liveTime !== null && !isCanceled
  const shownTime = isLive ? row.liveTime! : row.time
  const isOffSchedule = isLive && Math.abs(shownTime - row.time) >= SHOWN_DELAY_SECONDS
  return [
    isOffSchedule && h.span.class("panel-row-planned").children(formatClock(row.time)),
    h.time.class(isLive ? `${timeClass} is-live` : timeClass).children(format(shownTime))
  ]
}

const platformBadge = <M>(h: Html.H<M>, platform: string | null) =>
  platform !== null && h.span.class("platform-badge").children(platform)

const headingArrow = <M>(h: Html.H<M>, heading: number | null | undefined, mapBearing: number) => {
  if (heading === null || heading === undefined) return false
  const angle = Math.round(((heading - mapBearing) % 360 + 360) % 360)
  return h.span
    .class("stop-heading")
    .attrs({ style: `rotate:${angle}deg`, "aria-hidden": "true" })
    .children(
      h.svg
        .attrs({ viewBox: "0 0 12 12", fill: "currentColor" })
        .children(h.path.attr("d", "M6 1.2 10.2 9.8 6 7.8 1.8 9.8Z"))
    )
}

const safeHref = (url: string): string | null => {
  try {
    const parsed = new URL(url)
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null
  } catch {
    return null
  }
}

const siteOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "")
  } catch {
    return url
  }
}

export const WarningIcon = <M>(h: Html.H<M>) =>
  h.svg
    .attrs({ viewBox: "0 0 24 24", fill: "currentColor", "aria-hidden": "true" })
    .children(h.path.attr("d", "M12 2.5 1.5 21h21L12 2.5Zm-1 7h2v6h-2v-6Zm0 8h2v2h-2v-2Z"))

export const AlertList = <M>(h: Html.H<M>, alerts: ReadonlyArray<Alert>) =>
  alerts.length > 0 && h.ul.class("alert-list").children(
    ...alerts.map((alert) => {
      const icon = WarningIcon(h)
      const title = h.span.children(alert.title)
      const href = alert.url !== undefined ? safeHref(alert.url) : null
      return h.li.key(alert.id).children(
        alert.text === undefined && href === null
          ? h.div.class("alert-head").children(icon, title)
          : h.details.class("alert").children(
            h.summary.class("alert-head").onMount(SmoothClose({})).children(icon, title),
            h.div.class("alert-body").children(
              h.div.children(
                alert.text !== undefined && h.p.children(alert.text),
                href !== null &&
                  h.a.attrs({ href, target: "_blank", rel: "noopener noreferrer" }).children(siteOf(href))
              )
            )
          )
      )
    })
  )

const rowClass = (isCanceled: boolean, isPassed: boolean, isAnchor: boolean) =>
  [
    "panel-row",
    isCanceled && "is-canceled",
    isPassed && "is-passed",
    isAnchor && "panel-anchor"
  ].filter(Boolean).join(" ")

const SmoothClose = Mount.make(
  "SmoothClose",
  {},
  (summary: HTMLElement) =>
    Effect.gen(function*() {
      const details = summary.parentElement as HTMLDetailsElement | null
      const rows = summary.nextElementSibling as HTMLElement | null
      if (details === null || rows === null) return Component.noop
      const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)")
      let fallbackTimer: ReturnType<typeof setTimeout> | undefined
      const finishClose = () => {
        clearTimeout(fallbackTimer)
        fallbackTimer = undefined
        if (!details.hasAttribute("data-closing")) return
        details.open = false
        details.removeAttribute("data-closing")
      }
      const onClick = (event: MouseEvent) => {
        if (!details.open) return
        const duration = parseFloat(getComputedStyle(rows).transitionDuration) || 0
        if (reducedMotion.matches || duration <= 0) {
          clearTimeout(fallbackTimer)
          details.removeAttribute("data-closing")
          return
        }
        event.preventDefault()
        if (details.hasAttribute("data-closing")) {
          clearTimeout(fallbackTimer)
          details.removeAttribute("data-closing")
          return
        }
        details.setAttribute("data-closing", "")
        clearTimeout(fallbackTimer)
        fallbackTimer = setTimeout(finishClose, Math.round(duration * 1000) + 80)
      }
      const onTransitionEnd = (event: TransitionEvent) => {
        if (event.target !== rows) return
        finishClose()
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          summary.addEventListener("click", onClick)
          rows.addEventListener("transitionend", onTransitionEnd)
        }),
        () =>
          Effect.sync(() => {
            clearTimeout(fallbackTimer)
            summary.removeEventListener("click", onClick)
            rows.removeEventListener("transitionend", onTransitionEnd)
          })
      )
      return Component.noop
    })
)

const ScrollToNow = Mount.make(
  "ScrollToNow",
  { args: { key: Schema.String, isLoaded: Schema.Boolean } },
  (list: HTMLElement, _args, changes) =>
    Effect.gen(function*() {
      let scrolledKey: string | null = null
      let frame = 0
      yield* Effect.addFinalizer(() => Effect.sync(() => cancelAnimationFrame(frame)))
      yield* Stream.runForEach(changes, ({ key, isLoaded }) =>
        Effect.sync(() => {
          if (!isLoaded || scrolledKey === key) return
          cancelAnimationFrame(frame)
          frame = requestAnimationFrame(() => {
            const anchor = list.querySelector<HTMLElement>(".panel-anchor")
            if (anchor === null) return
            scrolledKey = key
            if (list.querySelector(".panel-earlier") !== null) {
              list.scrollTop = 0
              return
            }
            const margin = parseFloat(getComputedStyle(anchor).scrollMarginTop) || 0
            list.scrollTop += anchor.getBoundingClientRect().top - list.getBoundingClientRect().top - margin
          })
        })).pipe(Effect.forkScoped)
      return Component.noop
    })
)

const ActiveChipInView = Mount.make(
  "ActiveChipInView",
  { args: { id: Schema.String } },
  (nav: HTMLElement, _args, changes) =>
    Effect.gen(function*() {
      const isReducedMotion = matchMedia("(prefers-reduced-motion: reduce)")
      let isFirst = true
      let frame = 0
      yield* Effect.addFinalizer(() => Effect.sync(() => cancelAnimationFrame(frame)))
      yield* Stream.runForEach(changes, () =>
        Effect.sync(() => {
          const behavior = isFirst || isReducedMotion.matches ? "instant" : "smooth"
          isFirst = false
          cancelAnimationFrame(frame)
          frame = requestAnimationFrame(() => {
            const chip = nav.querySelector<HTMLElement>(".platform-chip.is-active")
            if (chip === null) return
            const padding = parseFloat(getComputedStyle(nav).paddingLeft) || 0
            const navRect = nav.getBoundingClientRect()
            const chipRect = chip.getBoundingClientRect()
            const overLeft = chipRect.left - (navRect.left + padding)
            const overRight = chipRect.right - (navRect.right - padding)
            if (overLeft < 0) nav.scrollBy({ left: overLeft, behavior })
            else if (overRight > 0) nav.scrollBy({ left: overRight, behavior })
          })
        })).pipe(Effect.forkScoped)
      return Component.noop
    })
)

export const SheetState = Schema.Literals(["collapsed", "folded", "open"])
export type SheetState = typeof SheetState.Type

export const Sheet = Mount.makeStream(
  "Sheet",
  { args: { key: Schema.String, isOpening: Schema.Boolean } },
  (sheet: HTMLElement, _args, changes) =>
    Stream.callback<SheetState>(Effect.fnUntraced(function*(queue) {
      let measuredDetents: { min: number; fold: number; half: number; full: number; isCollapsible: boolean } | null = null
      const detents = () => {
        if (measuredDetents !== null) return measuredDetents
        const card = sheet.querySelector<HTMLElement>(".sheet-card")
        const fold = sheet.querySelector<HTMLElement>(".sheet-fold")
        const half = sheet.querySelector<HTMLElement>(".sheet-half")
        if (card === null || fold === null || half === null) return null
        measuredDetents = {
          min: sheet.clientHeight - card.offsetTop,
          fold: fold.offsetTop,
          half: half.offsetTop,
          full: card.offsetTop - parseFloat(getComputedStyle(card).scrollMarginTop),
          isCollapsible: fold.offsetTop > 0
        }
        return measuredDetents
      }
      let visibleHeight = 0
      let frame = 0
      const stop = () => {
        cancelAnimationFrame(frame)
        sheet.style.scrollSnapType = ""
      }
      const glide = (top: number | (() => number), startFrom?: number) => {
        stop()
        const from = startFrom ?? sheet.scrollTop
        const start = performance.now()
        sheet.style.scrollSnapType = "none"
        if (startFrom !== undefined) sheet.scrollTop = from
        const step = (now: number) => {
          const progress = Math.min(1, (now - start) / SHEET_GLIDE_MS)
          const eased = 1 - (1 - progress) ** 3
          const target = typeof top === "number" ? top : top()
          const next = from + (target - from) * eased
          sheet.scrollTop = next
          const points = detents()
          if (points !== null) visibleHeight = points.min + next
          if (progress < 1) frame = requestAnimationFrame(step)
          else stop()
        }
        frame = requestAnimationFrame(step)
      }

      let state: SheetState | null = null
      const reportState = (nextState: SheetState) => {
        if (nextState === state) return
        state = nextState
        Queue.offerUnsafe(queue, state)
      }
      let isFull = false
      let isCollapsed = false
      const setCollapsed = (next: boolean) => {
        if (next === isCollapsed) return
        isCollapsed = next
        sheet.toggleAttribute("data-collapsed", isCollapsed)
      }
      const card = sheet.querySelector<HTMLElement>(".sheet-card")
      const markFull = () => {
        const points = detents()
        if (points !== null && card !== null && sheet.clientHeight - card.offsetTop !== points.min) return
        const scrollTop = sheet.scrollTop
        if (points !== null) visibleHeight = points.min + scrollTop
        const isFullNow = points !== null && scrollTop >= points.full - 1
        if (isFullNow !== isFull) {
          isFull = isFullNow
          sheet.toggleAttribute("data-full", isFull)
        }
        setCollapsed(points !== null && points.isCollapsible && scrollTop <= points.fold * 0.35)
        if (sheet.style.scrollSnapType === "") {
          if (points === null) reportState("folded")
          else if (points.isCollapsible && scrollTop < points.fold / 2) reportState("collapsed")
          else if (scrollTop < (points.fold + points.half) / 2) reportState("folded")
          else reportState("open")
        }
      }
      const onCardClick = () => {
        if (!isCollapsed) return
        const points = detents()
        if (points === null || !points.isCollapsible) return
        setCollapsed(false)
        reportState("folded")
        glide(() => detents()?.fold ?? points.fold)
      }

      yield* Effect.acquireRelease(
        Effect.sync(() => {
          sheet.addEventListener("touchstart", stop, { passive: true })
          sheet.addEventListener("wheel", stop, { passive: true })
          sheet.addEventListener("scroll", markFull, { passive: true })
          card?.addEventListener("click", onCardClick)
        }),
        () =>
          Effect.sync(() => {
            stop()
            sheet.removeEventListener("touchstart", stop)
            sheet.removeEventListener("wheel", stop)
            sheet.removeEventListener("scroll", markFull)
            card?.removeEventListener("click", onCardClick)
          })
      )

      const isWide = matchMedia("(min-width: 640px)")
      const isReducedMotion = matchMedia("(prefers-reduced-motion: reduce)")
      let isCutFitted = false
      let areaFoldFitted = false
      const cutMidRow = () => {
        const isDesktop = isWide.matches
        const isArea = !isDesktop && card?.querySelector(".panel.area") !== null
        if (isCutFitted && (!isArea || areaFoldFitted)) return
        const box = isDesktop ? card?.querySelector<HTMLElement>(".panel") : card
        const half = sheet.querySelector<HTMLElement>(".sheet-half")
        const fold = sheet.querySelector<HTMLElement>(".sheet-fold")
        if (box == null || half === null) return
        const listScroll = box.querySelector(".panel-list")?.scrollTop ?? 0
        const boxTop = box.getBoundingClientRect().top - listScroll
        const line = isDesktop ? innerHeight * 0.6 : sheet.clientHeight / 2
        const rows = [...box.querySelectorAll<HTMLElement>(".panel-row")]
          .filter((row) => row.closest("details:not([open]) .panel-earlier-list") === null)
          .map((row) => row.getBoundingClientRect())
        if (isArea && !isCollapsed && fold !== null && !areaFoldFitted) {
          const foldRow = rows[Math.min(rows.length, 2) - 1]
          const main = sheet.parentElement
          if (foldRow !== undefined && foldRow.height > 0 && main !== null) {
            areaFoldFitted = rows.length >= 2
            const nextFolded = `${Math.ceil(foldRow.bottom - boxTop)}px`
            if (nextFolded !== main.style.getPropertyValue("--area-folded")) {
              const isRestingAtFold = sheet.style.scrollSnapType === "" && Math.abs(sheet.scrollTop - fold.offsetTop) < 2
              main.style.setProperty("--area-folded", nextFolded)
              measuredDetents = null
              if (isRestingAtFold) glide(() => detents()?.fold ?? fold.offsetTop)
            }
          }
        }
        if (isCutFitted) return
        const crossing = rows.find((rect) => rect.height > 0 && rect.bottom - boxTop > line)
        const middle = crossing === undefined ? null : (crossing.top + crossing.bottom) / 2 - boxTop
        isCutFitted = middle !== null
        if (isDesktop) {
          if (middle === null) box.style.removeProperty("--panel-cut")
          else box.style.setProperty("--panel-cut", `${middle}px`)
          return
        }
        const nextTop = middle === null ? "" : `calc(${middle}px - var(--sheet-min))`
        if (nextTop === half.style.top) return
        const isRestingAtHalf = sheet.style.scrollSnapType === "" && Math.abs(sheet.scrollTop - half.offsetTop) < 2
        half.style.top = nextTop
        measuredDetents = null
        if (isRestingAtHalf) glide(() => detents()?.half ?? half.offsetTop)
      }
      const recut = () => {
        measuredDetents = null
        isCutFitted = false
        areaFoldFitted = false
        cutMidRow()
        markFull()
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => addEventListener("resize", recut)),
        () => Effect.sync(() => removeEventListener("resize", recut))
      )
      const contentSize = yield* Effect.acquireRelease(
        Effect.sync(() =>
          new ResizeObserver(([entry]) => {
            cutMidRow()
            if (!isWide.matches) return
            const size = entry?.borderBoxSize[0]
            if (size !== undefined) card?.style.setProperty("--content-height", `${size.blockSize}px`)
          })
        ),
        (observer) => Effect.sync(() => observer.disconnect())
      )

      let isFirst = true
      yield* Stream.runForEach(changes, ({ isOpening }) =>
        Effect.sync(() => {
          measuredDetents = null
          isCutFitted = false
          areaFoldFitted = false
          const content = sheet.querySelector(".sheet-content")
          contentSize.disconnect()
          if (content !== null) contentSize.observe(content)
          const points = detents()
          if (points === null) return
          const top = isOpening ? points.half : points.fold
          setCollapsed(false)
          reportState(isOpening ? "open" : "folded")
          const from = isFirst ? top : Math.max(0, visibleHeight - points.min)
          const isMoving = !isWide.matches && Math.abs(top - from) > 2
          if (isFirst) {
            sheet.scrollTop = top
            visibleHeight = points.min + top
          } else if (isMoving) {
            glide(isOpening ? () => detents()?.half ?? top : () => detents()?.fold ?? top, from)
          } else if (!isWide.matches) {
            visibleHeight = points.min + sheet.scrollTop
          }
          if (!isFirst && !isReducedMotion.matches && (isWide.matches || !isMoving)) {
            card?.animate([
              { easing: "cubic-bezier(0.37, 0, 0.63, 1)" },
              { ...(isWide.matches ? { scale: 0.98 } : { translate: "0 8px" }), offset: 0.4, easing: "cubic-bezier(0.37, 0, 0.63, 1)" },
              {}
            ], BUMP_MS)
          }
          isFirst = false
        }))
    }))
)

export const SelectionPanel = <M>(
  h: Html.H<M>,
  options: {
    readonly route:
      | typeof AppRoute.cases.Stop.Type
      | typeof AppRoute.cases.Vehicle.Type
      | typeof AppRoute.cases.VehicleRoute.Type
      | typeof AppRoute.cases.Trip.Type
      | typeof AppRoute.cases.TripRoute.Type
    readonly key: string
    readonly departures: StopPanel | null
    readonly trip: TripPanel | null
    readonly vehicle: SelectedVehicle | null
    readonly mapBearing: number
    readonly isFollowing?: boolean
    readonly onToggleFollow?: M
  }
) => {
  const { route, mapBearing } = options
  const close = h.a
    .class("panel-close")
    .attrs({ href: AppRoute.Home.href(), "aria-label": "Close" })

  if (route._tag === "Stop") {
    const activeDepartures = options.departures !== null && options.departures.key === options.key ? options.departures : null
    const stop = activeDepartures?.value ?? null
    const previousStop = activeDepartures === null && isInSamePlace(options.departures, route.params.id)
      ? options.departures!.value
      : null
    const isLoadingSibling = previousStop !== null
    const shownStop = stop ?? previousStop
    const rows = shownStop?.departures ?? []
    const nextIndex = rows.findIndex((departure) => !departure.isPassed)
    const passedCount = nextIndex === -1 ? rows.length : nextIndex
    const earlierCount = passedCount <= 2 ? 0 : passedCount - 1
    const isPlaceView = shownStop !== null && shownStop.place === route.params.id
    const siblingStops = shownStop?.stops ?? []
    const siblingById = new Map(siblingStops.map((sibling) => [sibling.id, sibling]))
    const loadingSibling = isLoadingSibling ? siblingById.get(route.params.id) : undefined
    const title = stop ?? {
      name: previousStop?.name ?? "",
      platform: loadingSibling?.platform ?? null,
      code: loadingSibling?.code ?? "",
      heading: loadingSibling?.heading
    }
    const modeLabel = (mode: string) => mode.length === 0 ? "" : mode[0]!.toUpperCase() + mode.slice(1)
    const fallbackStopLabel = (sibling: typeof PlaceStop.Type) =>
      sibling.code !== "" ? sibling.code : sibling.mode === "train" ? "No track" : modeLabel(sibling.mode)
    const departureRow = (departure: typeof Departure.Type, index: number) => {
      const sibling = isPlaceView ? siblingById.get(departure.stop) : undefined
      const fallbackLabel = isPlaceView && departure.platform === null && sibling !== undefined
        ? fallbackStopLabel(sibling)
        : null
      const rowHeading = isPlaceView ? sibling?.heading : undefined
      const hasStopTag = isPlaceView && (departure.platform !== null || fallbackLabel !== null || rowHeading != null)
      return h.li.class(rowClass(departure.isCanceled, departure.isPassed, index === nextIndex)).children(
        h.span.class(`route-badge mode-${departure.mode}`).children(departure.route),
        h.a
          .class(hasStopTag || departure.hasAlert ? "panel-row-name panel-stop-row" : "panel-row-name")
          .attrs({ href: tripHref(departure.trip) })
          .children(
            h.span.class("panel-stop-name").children(departure.headsign),
            departure.hasAlert && h.span.class("row-alert").children(WarningIcon(h)),
            isPlaceView && platformBadge(h, departure.platform),
            fallbackLabel !== null && h.span.class("panel-stop-code").children(fallbackLabel),
            isPlaceView && headingArrow(h, rowHeading, mapBearing)
          ),
        ...rowTimes(h, departure, departure.isCanceled, (time) =>
          departure.isPassed ? formatClock(time) : departureTime(time, (activeDepartures ?? options.departures)?.now ?? 0))
      )
    }
    return h.section.class("panel").children(
      h.header.class("panel-header").children(
        h.h2.class("panel-stop-title panel-trip-title").children(
          h.span.class("panel-stop-name").children(title.name),
          platformBadge(h, title.platform),
          title.code !== "" && h.span.class("panel-stop-code").children(title.code),
          headingArrow(h, title.heading, mapBearing)
        ),
        close
      ),
      shownStop !== null && shownStop.place !== null && siblingStops.length > 1 && h.nav.class("panel-platforms").onMount(ActiveChipInView({ id: route.params.id })).children(
        h.a
          .class(isPlaceView ? "platform-chip is-active" : "platform-chip")
          .attrs({ href: stopHref(shownStop.place) })
          .children("All"),
        ...siblingStops.map((sibling) => {
          const label = sibling.platform ?? fallbackStopLabel(sibling)
          return h.a
            .class(sibling.id === route.params.id ? "platform-chip is-active" : "platform-chip")
            .attrs({ href: stopHref(sibling.id) })
            .children(
              h.span.class(`platform-chip-dot mode-${sibling.mode}`),
              label,
              headingArrow(h, sibling.heading, mapBearing)
            )
        })
      ),
      AlertList(h, stop?.alerts ?? []),
      activeDepartures !== null && stop === null && h.p.class("panel-empty").children("Stop not found"),
      activeDepartures !== null && stop !== null && rows.length === 0 && h.p.class("panel-empty").children("No departures"),
      h.ol
        .class(isLoadingSibling ? "panel-list is-loading" : "panel-list")
        .key(activeDepartures?.key ?? (isLoadingSibling ? options.departures!.key : "loading"))
        .onMount(ScrollToNow({ key: route.params.id, isLoaded: activeDepartures !== null }))
        .children(
          earlierCount > 0 && h.li.class("panel-earlier").key(route.params.id).children(
            h.details.children(
              h.summary.class("panel-row is-passed").onMount(SmoothClose({})).children(
                h.span.class("panel-earlier-count").children(`${earlierCount} earlier departures`),
                h.span.class("panel-earlier-hide").children("Hide earlier departures")
              ),
              h.div.class("panel-earlier-rows").children(
                h.ol.class("panel-earlier-list").children(...rows.slice(0, earlierCount).map((d, i) => departureRow(d, i)))
              )
            )
          ),
          ...rows.slice(earlierCount).map((d, offset) => departureRow(d, earlierCount + offset))
        )
    )
  }

  const trip = options.trip
  const activeTrip = trip !== null && trip.key === options.key ? trip : null
  const stops = activeTrip?.value?.stops ?? []
  const nextIndex = activeTrip === null ? -1 : nextStopIndex(activeTrip)
  const isCanceled = activeTrip?.value?.isCanceled ?? false
  const isEnded = !isCanceled && (
    options.vehicle?.isEnded === true ||
    (activeTrip !== null && stops.length > 0 && nextIndex === -1)
  )
  const badge = options.vehicle ?? activeTrip?.value ?? null
  const showSpeed = !isEnded && options.vehicle !== null && options.vehicle.speed !== null
  const hasMeta = badge !== null || showSpeed || isCanceled || isEnded
  const canFollow = !isEnded && options.vehicle !== null && options.onToggleFollow !== undefined

  const tripStopTimes = (stop: typeof TripStop.Type, index: number, isStopCanceled: boolean) => {
    const isIntermediate = index > 0 && index < stops.length - 1
    if (isIntermediate) {
      const arrLive = stop.liveArrival
      const depLive = stop.liveDeparture !== null ? stop.liveDeparture : stop.liveTime
      const hasLiveArr = !isStopCanceled && arrLive !== null
      const hasLiveDep = !isStopCanceled && depLive !== null
      const hasDwell = hasLiveArr && hasLiveDep
        ? depLive - arrLive > SHOWN_DWELL_SECONDS
        : !hasLiveArr && !hasLiveDep && stop.departure - stop.arrival > SHOWN_DWELL_SECONDS
      if (hasDwell) {
        return [
          h.div.class("panel-stop-times").children(
            h.span.class("panel-stop-time-line").children(
              ...rowTimes(h, { time: stop.arrival, liveTime: arrLive }, isStopCanceled, formatClock, "panel-row-time is-arrival")
            ),
            h.span.class("panel-stop-time-line").children(
              ...rowTimes(h, { time: stop.departure, liveTime: depLive }, isStopCanceled, formatClock)
            )
          )
        ]
      }
    }
    return rowTimes(h, stop, isStopCanceled, formatClock)
  }

  const passedCount = nextIndex === -1 ? stops.length : nextIndex
  const earlierCount = isCanceled || passedCount <= 2 ? 0 : passedCount - 1
  const stopRows = (from: number, to: number) =>
    stops.slice(from, to).flatMap((stop, offset) => {
      const index = from + offset
      const isRowPassed = !isCanceled && (isEnded || stop.isPassed)
      const isStopCanceled = isCanceled || stop.isSkipped
      return [
        !isCanceled && !isEnded && index === nextIndex && h.li.class(`panel-bus panel-anchor mode-${badge?.mode ?? ""}`),
        h.li.class(rowClass(isStopCanceled, isRowPassed, false)).children(
          h.a
            .class("panel-row-name panel-stop-row")
            .attrs({ href: stopHref(stop.id) })
            .children(
              h.span.class("panel-stop-name").children(stop.name),
              platformBadge(h, stop.platform)
            ),
          ...tripStopTimes(stop, index, isStopCanceled)
        )
      ]
    })

  const isRouteView = route._tag === "VehicleRoute" || route._tag === "TripRoute"
  const routeHref = route._tag === "Vehicle"
    ? AppRoute.VehicleRoute.href({ params: route.params })
    : route._tag === "VehicleRoute"
    ? AppRoute.Vehicle.href({ params: route.params })
    : route._tag === "Trip"
    ? AppRoute.TripRoute.href({ params: route.params })
    : AppRoute.Trip.href({ params: route.params })

  return h.section.class("panel").children(
    h.header.class("panel-header").children(
      h.div.class("panel-title").children(
        h.h2.class("panel-trip-title").children(
          canFollow
            ? h.button
              .class(options.isFollowing ? "panel-follow is-active" : "panel-follow")
              .attrs({
                type: "button",
                title: options.isFollowing ? "Stop following vehicle" : "Follow vehicle",
                "aria-pressed": options.isFollowing ? "true" : "false"
              })
              .on("click", options.onToggleFollow!)
              .children(activeTrip?.value?.headsign ?? "")
            : activeTrip?.value?.headsign ?? ""
        ),
        hasMeta && h.div.class("panel-meta").children(
          badge !== null && h.a
            .class([
              "route-badge",
              `mode-${badge.mode}`,
              isEnded && "is-ended"
            ].filter(Boolean).join(" "))
            .attrs({
              href: routeHref,
              title: isRouteView ? "Back to vehicle" : "Show full route",
              "aria-label": isRouteView ? "Back to vehicle" : "Show full route"
            })
            .children(badge.route),
          showSpeed && h.span.class("panel-speed").children(`${options.vehicle!.speed} km/h`),
          isCanceled
            ? h.span.class("panel-status").children("Canceled")
            : isEnded && h.span.class("panel-status").children("Trip ended")
        )
      ),
      !isEnded && !isCanceled && options.vehicle?.isOffRoute === true &&
        h.span.class("panel-off-route").attrs({ title: "Not on its route right now", "aria-label": "Not on its route right now" }).children("!"),
      close
    ),
    AlertList(h, activeTrip?.value?.alerts ?? []),
    activeTrip !== null && activeTrip.value === null && h.p.class("panel-empty").children("No timetable"),
    h.ol.class("panel-list").onMount(ScrollToNow({ key: options.key, isLoaded: stops.length > 0 })).children(
      earlierCount > 0 && h.li.class("panel-earlier").key(options.key).children(
        h.details.children(
          h.summary.class("panel-row is-passed").onMount(SmoothClose({})).children(
            h.span.class("panel-earlier-count").children(`${earlierCount} earlier stops`),
            h.span.class("panel-earlier-hide").children("Hide earlier stops")
          ),
          h.div.class("panel-earlier-rows").children(
            h.ol.class("panel-earlier-list").children(...stopRows(0, earlierCount))
          )
        )
      ),
      ...stopRows(earlierCount, stops.length)
    )
  )
}

export const AreaSheet = <M>(
  h: Html.H<M>,
  area: typeof Area.Type | null,
  mapBearing: number
) => {
  const lines = area?.lines ?? []
  const now = area?.now ?? 0
  const departureEpoch = (departure: typeof Departure.Type) =>
    departure.isCanceled ? departure.time : departure.liveTime ?? departure.time
  const minutesUntil = (departure: typeof Departure.Type) =>
    Math.max(0, Math.floor((departureEpoch(departure) * 1000 - now) / 60_000))
  const firstTime = (departure: typeof Departure.Type) => {
    const minutes = minutesUntil(departure)
    if (minutes === 0) return "now"
    if (minutes < 60) return `${minutes} min`
    return formatClock(departureEpoch(departure))
  }
  const laterTimes = (departures: ReadonlyArray<typeof Departure.Type>) => {
    const useClock = !departures.every((departure) => minutesUntil(departure) < 60)
    const mins = useClock ? [] : departures.map(minutesUntil)
    const useBareMinutes = !useClock && mins.every((m) => m > 0)
    return departures.flatMap((departure, index) => {
      const label = useClock
        ? formatClock(departureEpoch(departure))
        : useBareMinutes
        ? (index === departures.length - 1 ? `${mins[index]} min` : String(mins[index]))
        : mins[index] === 0
        ? "now"
        : `${mins[index]} min`
      const node = departure.isCanceled ? h.span.class("is-canceled").children(label) : label
      return index === 0 ? [node] : [", ", node]
    })
  }

  const lineKey = (line: typeof Line.Type) => `${line.mode} ${line.route} ${line.headsign} ${line.stop}`

  return h.section.class("panel area").children(
    area !== null && lines.length === 0 && h.p.class("panel-empty").children("No departures nearby"),
    h.ol.class("panel-list").children(
      ...lines.map((line) => {
        const [first, ...later] = line.departures
        if (first === undefined) return false
        const href = tripHref(first.trip)
        const isAllCanceled = line.departures.every((d) => d.isCanceled)
        const firstTimeClass = first.isCanceled
          ? "panel-row-time is-canceled"
          : first.liveTime !== null
          ? "panel-row-time is-live"
          : "panel-row-time"
        return h.li.class(rowClass(isAllCanceled, false, false)).key(lineKey(line)).children(
          h.span.class(`route-badge mode-${line.mode}`).children(line.route),
          h.a
            .class("area-row-text")
            .attrs({ href })
            .children(
              h.span.class("panel-row-name").children(line.headsign),
              h.span.class("area-row-stop").children(
                h.span.class("panel-stop-name").children(line.stopName),
                platformBadge(h, first.platform),
                headingArrow(h, line.stopHeading, mapBearing)
              )
            ),
          h.div.class("area-row-times").children(
            h.time.class(firstTimeClass).children(firstTime(first)),
            later.length > 0 && h.span.class("area-row-later").children(...laterTimes(later))
          )
        )
      })
    )
  )
}
