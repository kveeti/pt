import { Component, Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Effect, Schema, Stream } from "effect"
import { AppRoute } from "./routes.ts"
import type { SelectedVehicle } from "./VehicleMap.ts"

const SOON_MINUTES = 10
const SHOWN_DELAY_SECONDS = 120
const SHEET_GLIDE_MS = 250
const SHEET_FLING_MS = 200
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
  isCanceled: Schema.Boolean
})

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
  departures: Schema.Array(Departure)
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
  stops: Schema.Array(TripStop)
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

const departureTime = (time: number, now: number) => {
  const minutes = Math.round((time * 1000 - now) / 60_000)
  if (minutes <= 0) return "now"
  if (minutes < SOON_MINUTES) return `${minutes} min`
  return clock.format(time * 1000)
}

const rowTimes = <M>(
  h: Html.H<M>,
  row: { readonly time: number; readonly liveTime: number | null },
  isCanceled: boolean,
  format: (time: number) => string
) => {
  const isLive = row.liveTime !== null && !isCanceled
  const shownTime = isLive ? row.liveTime! : row.time
  const isOffSchedule = isLive && Math.abs(shownTime - row.time) >= SHOWN_DELAY_SECONDS
  return [
    isOffSchedule && h.span.class("panel-row-planned").children(clock.format(row.time * 1000)),
    h.time.class(isLive ? "panel-row-time is-live" : "panel-row-time").children(format(shownTime))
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
      const details = summary.parentElement as HTMLDetailsElement
      const rows = summary.nextElementSibling as HTMLElement
      const onClick = (event: MouseEvent) => {
        if (!details.open) return
        event.preventDefault()
        details.toggleAttribute("data-closing")
      }
      const onTransitionEnd = (event: TransitionEvent) => {
        if (event.target !== rows || !details.hasAttribute("data-closing")) return
        details.open = false
        details.removeAttribute("data-closing")
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          summary.addEventListener("click", onClick)
          rows.addEventListener("transitionend", onTransitionEnd)
        }),
        () =>
          Effect.sync(() => {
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
            const margin = parseFloat(getComputedStyle(anchor).scrollMarginTop) || 0
            const listScrollable = getComputedStyle(list).overflowY !== "visible" && list.scrollHeight > list.clientHeight + 1
            if (listScrollable) {
              list.scrollTop += anchor.getBoundingClientRect().top - list.getBoundingClientRect().top - margin
              return
            }
            const sheet = list.closest<HTMLElement>(".sheet")
            if (sheet === null) return
            const platforms = sheet.querySelector<HTMLElement>(".panel-platforms")
            const header = sheet.querySelector<HTMLElement>(".panel-header")
            const topEl = platforms ?? header
            const headerBottom = topEl === null ? sheet.getBoundingClientRect().top : topEl.getBoundingClientRect().bottom
            const delta = anchor.getBoundingClientRect().top - headerBottom - margin
            if (delta > 0) sheet.scrollTop += delta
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

export const Sheet = Mount.make(
  "Sheet",
  { args: { key: Schema.String, isOpening: Schema.Boolean } },
  (sheet: HTMLElement, _args, changes) =>
    Effect.gen(function*() {
      const detents = () => {
        const card = sheet.querySelector<HTMLElement>(".sheet-card")
        const half = sheet.querySelector<HTMLElement>(".sheet-half")
        if (card === null || half === null) return null
        return { half: half.offsetTop, full: card.offsetTop - parseFloat(getComputedStyle(card).scrollMarginTop) }
      }
      const shiftList = (list: HTMLElement, offset: number) => {
        list.style.translate = offset === 0 ? "" : `0 ${-offset}px`
        list.style.clipPath = offset === 0 ? "" : `inset(${offset}px 0 0 0)`
      }

      let frame = 0
      let finish = () => {}
      const stop = () => {
        cancelAnimationFrame(frame)
        sheet.style.scrollSnapType = ""
        const done = finish
        finish = () => {}
        done()
      }
      const glide = (top: number | (() => number), onStep = (_eased: number) => {}, onEnd = () => {}) => {
        stop()
        const from = sheet.scrollTop
        const start = performance.now()
        sheet.style.scrollSnapType = "none"
        finish = onEnd
        const step = (now: number) => {
          const progress = Math.min(1, (now - start) / SHEET_GLIDE_MS)
          const eased = 1 - (1 - progress) ** 3
          const target = typeof top === "number" ? top : top()
          sheet.scrollTop = from + (target - from) * eased
          onStep(eased)
          if (progress < 1) frame = requestAnimationFrame(step)
          else stop()
        }
        frame = requestAnimationFrame(step)
      }

      let drag: {
        readonly list: HTMLElement
        readonly half: number
        readonly full: number
        readonly offset: number
        readonly startY: number
        isActive: boolean
        lastY: number
        lastTime: number
        velocity: number
      } | null = null
      const resetDrag = () => {
        if (drag !== null && drag.isActive) {
          shiftList(drag.list, 0)
          sheet.scrollTop = drag.full + drag.offset
          sheet.style.scrollSnapType = ""
        }
        drag = null
      }
      const onTouchStart = (event: TouchEvent) => {
        stop()
        resetDrag()
        const touch = event.touches[0]
        const points = detents()
        const list = sheet.querySelector<HTMLElement>(".panel-list")
        const isOnHeader = event.target instanceof Element && event.target.closest(".panel-header") !== null
        if (!isOnHeader || event.touches.length !== 1 || touch === undefined || points === null || list === null) return
        if (sheet.scrollTop <= points.full + 2) return
        drag = {
          list,
          ...points,
          offset: sheet.scrollTop - points.full,
          startY: touch.clientY,
          isActive: false,
          lastY: touch.clientY,
          lastTime: event.timeStamp,
          velocity: 0
        }
      }
      const onTouchMove = (event: TouchEvent) => {
        const touch = event.touches[0]
        if (drag === null || touch === undefined) return
        const distance = touch.clientY - drag.startY
        if (!drag.isActive) {
          if (distance <= 0) {
            drag = null
            return
          }
          drag.isActive = true
          sheet.style.scrollSnapType = "none"
          shiftList(drag.list, drag.offset)
        }
        event.preventDefault()
        sheet.scrollTop = drag.full - Math.max(0, distance)
        drag.velocity = (touch.clientY - drag.lastY) / Math.max(1, event.timeStamp - drag.lastTime)
        drag.lastY = touch.clientY
        drag.lastTime = event.timeStamp
      }
      const markListScrolled = () => {
        const points = detents()
        sheet.toggleAttribute("data-list-scrolled", points !== null && sheet.scrollTop > points.full + 2)
      }
      const onTouchEnd = () => {
        const ended = drag
        drag = null
        if (ended === null || !ended.isActive) return
        const { list, half, full, offset } = ended
        const projected = sheet.scrollTop - ended.velocity * SHEET_FLING_MS
        const top = [0, half, full].reduce((best, point) =>
          Math.abs(point - projected) < Math.abs(best - projected) ? point : best
        )
        if (top === full) {
          glide(full, undefined, () => {
            shiftList(list, 0)
            sheet.scrollTop = full + offset
          })
        } else {
          glide(top, (eased) => shiftList(list, offset * (1 - eased)), () => shiftList(list, 0))
        }
      }

      yield* Effect.acquireRelease(
        Effect.sync(() => {
          sheet.addEventListener("touchstart", onTouchStart, { passive: true })
          sheet.addEventListener("touchmove", onTouchMove, { passive: false })
          sheet.addEventListener("touchend", onTouchEnd)
          sheet.addEventListener("touchcancel", onTouchEnd)
          sheet.addEventListener("wheel", stop, { passive: true })
          sheet.addEventListener("scroll", markListScrolled, { passive: true })
        }),
        () =>
          Effect.sync(() => {
            stop()
            resetDrag()
            sheet.removeEventListener("touchstart", onTouchStart)
            sheet.removeEventListener("touchmove", onTouchMove)
            sheet.removeEventListener("touchend", onTouchEnd)
            sheet.removeEventListener("touchcancel", onTouchEnd)
            sheet.removeEventListener("wheel", stop)
            sheet.removeEventListener("scroll", markListScrolled)
          })
      )

      const card = sheet.querySelector<HTMLElement>(".sheet-card")
      const isWide = matchMedia("(min-width: 640px)")
      const isReducedMotion = matchMedia("(prefers-reduced-motion: reduce)")
      let isCutFitted = false
      const cutMidRow = () => {
        if (isCutFitted) return
        const isDesktop = isWide.matches
        const box = isDesktop ? card?.querySelector<HTMLElement>(".panel") : card
        const half = sheet.querySelector<HTMLElement>(".sheet-half")
        if (box == null || half === null) return
        const listScroll = isDesktop ? box.querySelector(".panel-list")?.scrollTop ?? 0 : 0
        const boxTop = box.getBoundingClientRect().top - listScroll
        const line = isDesktop ? innerHeight * 0.6 : sheet.clientHeight / 2
        const rows = [...box.querySelectorAll<HTMLElement>(".panel-row")]
          .filter((row) => row.closest("details:not([open]) .panel-earlier-list") === null)
          .map((row) => row.getBoundingClientRect())
        const crossing = rows.find((rect) => rect.height > 0 && rect.bottom - boxTop > line)
        const middle = crossing === undefined ? null : (crossing.top + crossing.bottom) / 2 - boxTop
        isCutFitted = middle !== null
        if (isDesktop) {
          if (middle === null) box.style.removeProperty("--panel-cut")
          else box.style.setProperty("--panel-cut", `${middle}px`)
          return
        }
        const nextTop = middle === null ? "" : `calc(${middle}px - var(--sheet-folded))`
        if (nextTop === half.style.top) return
        const isRestingAtHalf = sheet.style.scrollSnapType === "" && Math.abs(sheet.scrollTop - half.offsetTop) < 2
        if (isRestingAtHalf) glide(() => half.offsetTop)
        half.style.top = nextTop
      }
      const recut = () => {
        isCutFitted = false
        cutMidRow()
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
          isCutFitted = false
          const content = sheet.querySelector(".sheet-content")
          contentSize.disconnect()
          if (content !== null) contentSize.observe(content)
          const points = detents()
          if (points === null) return
          const top = isOpening ? points.half : 0
          const isMoving = Math.abs(top - sheet.scrollTop) > 2
          if (isFirst) sheet.scrollTop = top
          else if (isMoving) glide(isOpening ? () => detents()?.half ?? top : top)
          if (!isFirst && !isReducedMotion.matches && (isWide.matches || !isMoving)) {
            card?.animate([
              { easing: "cubic-bezier(0.37, 0, 0.63, 1)" },
              { ...(isWide.matches ? { scale: 0.98 } : { translate: "0 8px" }), offset: 0.4, easing: "cubic-bezier(0.37, 0, 0.63, 1)" },
              {}
            ], BUMP_MS)
          }
          isFirst = false
        }))
      return Component.noop
    })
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
          .class(hasStopTag ? "panel-row-name panel-stop-row" : "panel-row-name")
          .attrs({ href: AppRoute.Trip.href({ params: { id: departure.trip } }) })
          .children(
            h.span.class("panel-stop-name").children(departure.headsign),
            isPlaceView && platformBadge(h, departure.platform),
            fallbackLabel !== null && h.span.class("panel-stop-code").children(fallbackLabel),
            isPlaceView && headingArrow(h, rowHeading, mapBearing)
          ),
        ...rowTimes(h, departure, departure.isCanceled, (time) =>
          departure.isPassed ? clock.format(time * 1000) : departureTime(time, activeDepartures?.now ?? 0))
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
          .attrs({ href: AppRoute.Stop.href({ params: { id: shownStop.place } }) })
          .children("All"),
        ...siblingStops.map((sibling) => {
          const label = sibling.platform ?? fallbackStopLabel(sibling)
          return h.a
            .class(sibling.id === route.params.id ? "platform-chip is-active" : "platform-chip")
            .attrs({ href: AppRoute.Stop.href({ params: { id: sibling.id } }) })
            .children(
              h.span.class(`platform-chip-dot mode-${sibling.mode}`),
              label,
              headingArrow(h, sibling.heading, mapBearing)
            )
        })
      ),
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

  const passedCount = nextIndex === -1 ? stops.length : nextIndex
  const earlierCount = isCanceled || passedCount <= 2 ? 0 : passedCount - 1
  const stopRows = (from: number, to: number) =>
    stops.slice(from, to).flatMap((stop, offset) => {
      const index = from + offset
      const isRowPassed = !isCanceled && (isEnded || stop.isPassed)
      return [
        !isCanceled && !isEnded && index === nextIndex && h.li.class(`panel-bus panel-anchor mode-${badge?.mode ?? ""}`),
        h.li.class(rowClass(isCanceled || stop.isSkipped, isRowPassed, false)).children(
          h.a
            .class("panel-row-name panel-stop-row")
            .attrs({ href: AppRoute.Stop.href({ params: { id: stop.id } }) })
            .children(
              h.span.class("panel-stop-name").children(stop.name),
              platformBadge(h, stop.platform)
            ),
          ...rowTimes(h, stop, isCanceled || stop.isSkipped, (time) => clock.format(time * 1000))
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
  const minutesUntil = (departure: typeof Departure.Type) =>
    Math.max(0, Math.round(((departure.liveTime ?? departure.time) * 1000 - now) / 60_000))
  const firstTime = (departure: typeof Departure.Type) => {
    const minutes = minutesUntil(departure)
    if (minutes === 0) return "now"
    if (minutes < 60) return `${minutes} min`
    return clock.format((departure.liveTime ?? departure.time) * 1000)
  }
  const laterTimes = (departures: ReadonlyArray<typeof Departure.Type>) => {
    if (!departures.every((departure) => minutesUntil(departure) < 60)) {
      return departures.map((departure) => clock.format((departure.liveTime ?? departure.time) * 1000)).join(", ")
    }
    const mins = departures.map(minutesUntil)
    if (mins.every((m) => m > 0)) return `${mins.join(", ")} min`
    return mins.map((m) => m === 0 ? "now" : `${m} min`).join(", ")
  }

  const lineKey = (line: typeof Line.Type) => `${line.mode} ${line.route} ${line.headsign} ${line.stop}`

  return h.section.class("panel area").children(
    area !== null && lines.length === 0 && h.p.class("panel-empty").children("No departures nearby"),
    h.ol.class("panel-list").children(
      ...lines.map((line) => {
        const [first, ...later] = line.departures
        if (first === undefined) return false
        const href = AppRoute.Trip.href({ params: { id: first.trip } })
        const isAllCanceled = line.departures.every((d) => d.isCanceled)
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
            h.time
              .class(first.liveTime !== null && !first.isCanceled ? "panel-row-time is-live" : "panel-row-time")
              .children(firstTime(first)),
            later.length > 0 && h.span.class("area-row-later").children(laterTimes(later))
          )
        )
      })
    )
  )
}
