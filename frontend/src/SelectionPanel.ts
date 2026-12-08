import { Component, Mount, Query } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Effect, Queue, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppRoute } from "./routes.ts"
import type { SelectedVehicle } from "./VehicleMap.ts"

const SOON_MINUTES = 10
const PASSED_GRACE_MS = 60_000
const LIVE_PASSED_GRACE_MS = 15_000
const SHOWN_DELAY_SECONDS = 120

const Departure = Schema.Struct({
  trip: Schema.String,
  route: Schema.String,
  headsign: Schema.String,
  time: Schema.Number,
  liveTime: Schema.NullOr(Schema.Number),
  isPassed: Schema.Boolean,
  isCanceled: Schema.Boolean
})

const StopView = Schema.Struct({
  name: Schema.String,
  code: Schema.String,
  departures: Schema.Array(Departure)
})

const TripStop = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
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

const listen = <A>(key: string, url: string, schema: Schema.Decoder<A>) =>
  Stream.callback<{ readonly key: string; readonly value: A | null; readonly fetchedAt: number }>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const decode = Schema.decodeUnknownSync(Schema.NullOr(schema))
        const source = new EventSource(url)
        source.addEventListener("message", (event) => {
          Queue.offerUnsafe(queue, { key, value: decode(JSON.parse(event.data)), fetchedAt: Date.now() })
        })
        return source
      }),
      (source) => Effect.sync(() => source.close())
    )
  )

export class GetDepartures extends Query.StreamService<GetDepartures>()("transit/GetDepartures", {
  args: { id: Schema.String },
  success: Schema.Struct({ key: Schema.String, value: Schema.NullOr(StopView), fetchedAt: Schema.Number }),
  idleTimeToLive: 0
}) {
  static readonly layer = this.toLayer(({ id }) => listen(id, `/api/stops/${encodeURIComponent(id)}/departures`, StopView))
}

export class GetTrip extends Query.StreamService<GetTrip>()("transit/GetTrip", {
  args: { url: Schema.String },
  success: Schema.Struct({ key: Schema.String, value: Schema.NullOr(Trip), fetchedAt: Schema.Number }),
  idleTimeToLive: 0
}) {
  static readonly layer = this.toLayer(({ url }) => listen(url, url, Trip))
}

export const nextStopIndex = (trip: typeof GetTrip.success.Type) =>
  (trip.value?.stops ?? []).findIndex((stop) =>
    !stop.isPassed && (
      stop.liveTime === null
        ? stop.time * 1000 >= trip.fetchedAt - PASSED_GRACE_MS
        : stop.liveTime * 1000 >= trip.fetchedAt - LIVE_PASSED_GRACE_MS
    )
  )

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
  const isOffSchedule = isLive && Math.abs((row.liveTime ?? row.time) - row.time) >= SHOWN_DELAY_SECONDS
  return [
    isOffSchedule && h.span.class("panel-row-planned").children(clock.format(row.time * 1000)),
    h.time.class(isLive ? "panel-row-time is-live" : "panel-row-time").children(format(row.liveTime ?? row.time))
  ]
}

const rowClass = (isCanceled: boolean, isPassed: boolean, isAnchor: boolean) =>
  [
    "panel-row",
    isCanceled && "is-canceled",
    isPassed && "is-passed",
    isAnchor && "panel-anchor"
  ].filter(Boolean).join(" ")

const ScrollToNow = Mount.make(
  "ScrollToNow",
  { args: { key: Schema.String, isLoaded: Schema.Boolean } },
  (list: HTMLElement, _args, changes) => {
    let scrolledKey: string | null = null
    return Stream.runForEach(changes, ({ key, isLoaded }) =>
      Effect.sync(() => {
        if (!isLoaded || scrolledKey === key) return
        scrolledKey = key
        requestAnimationFrame(() => list.querySelector(".panel-anchor")?.scrollIntoView({ block: "start" }))
      })).pipe(Effect.as(Component.noop))
  }
)

export const SelectionPanel = <M>(
  h: Html.H<M>,
  options: {
    readonly route: typeof AppRoute.cases.Stop.Type | typeof AppRoute.cases.Vehicle.Type | typeof AppRoute.cases.Trip.Type
    readonly tripUrl: string | null
    readonly departures: AsyncResult.AsyncResult<typeof GetDepartures.success.Type, never>
    readonly trip: AsyncResult.AsyncResult<typeof GetTrip.success.Type, never>
    readonly vehicle: SelectedVehicle | null
  }
) => {
  const { route } = options
  const close = h.a
    .class("panel-close")
    .attrs({ href: AppRoute.Home.href(), "aria-label": "Close" })
    .children("×")

  if (route._tag === "Stop") {
    const departures = AsyncResult.isSuccess(options.departures) ? options.departures.value : null
    const isStale = departures !== null && departures.key !== route.params.id
    const stop = departures?.value ?? null
    const rows = stop?.departures ?? []
    const nextIndex = rows.findIndex((departure) => !departure.isPassed)
    return h.section.class(isStale ? "panel is-stale" : "panel").children(
      h.header.class("panel-header").children(
        h.h2.class("panel-trip-title").children(stop?.name ?? "", " ", h.span.class("panel-stop-code").children(stop?.code ?? "")),
        close
      ),
      h.ol.class("panel-list").onMount(ScrollToNow({ key: route.params.id, isLoaded: departures !== null && !isStale })).children(
        ...rows.map((departure, index) =>
          h.li.class(rowClass(departure.isCanceled, departure.isPassed, index === nextIndex)).children(
            h.span.class("route-badge").children(departure.route),
            h.a
              .class("panel-row-name")
              .attrs({ href: AppRoute.Trip.href({ params: { id: departure.trip } }) })
              .children(departure.headsign),
            ...rowTimes(h, departure, departure.isCanceled, (time) =>
              departure.isPassed ? clock.format(time * 1000) : departureTime(time, departures?.fetchedAt ?? 0))
          )
        )
      )
    )
  }

  const trip = AsyncResult.isSuccess(options.trip) ? options.trip.value : null
  const isStale = trip !== null && trip.key !== options.tripUrl
  const stops = trip?.value?.stops ?? []
  const nextIndex = trip === null ? -1 : nextStopIndex(trip)
  const isCanceled = trip?.value?.isCanceled ?? false
  const badge = options.vehicle ?? (isStale ? null : trip?.value) ?? null

  return h.section.class(isStale ? "panel is-stale" : "panel").children(
    h.header.class("panel-header").children(
      h.div.class("panel-vehicle").children(
        badge !== null && h.span.class(`route-badge mode-${badge.mode}`).children(badge.route),
        options.vehicle !== null && options.vehicle.speed !== null &&
          h.span.class("panel-speed").children(`${options.vehicle.speed} km/h`)
      ),
      h.h2.class("panel-trip-title").children(trip?.value?.headsign ?? ""),
      close
    ),
    trip !== null && trip.value === null && h.p.class("panel-empty").children("No timetable"),
    h.ol.class("panel-list").onMount(ScrollToNow({ key: options.tripUrl ?? "", isLoaded: stops.length > 0 && !isStale })).children(
      ...stops.flatMap((stop, index) => [
        index === nextIndex && h.li.class(`panel-bus panel-anchor mode-${badge?.mode ?? ""}`),
        h.li.class(rowClass(isCanceled || stop.isSkipped, index < nextIndex || nextIndex === -1, false)).children(
          h.a
            .class("panel-row-name")
            .attrs({ href: AppRoute.Stop.href({ params: { id: stop.id } }) })
            .children(stop.name),
          ...rowTimes(h, stop, isCanceled || stop.isSkipped, (time) => clock.format(time * 1000))
        )
      ])
    )
  )
}
