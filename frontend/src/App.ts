import { Command, Component, Mount, Router, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppRoute } from "./routes.ts"
import { GetDepartures, GetTrip, nextStopIndex, SelectionPanel } from "./SelectionPanel.ts"
import { City, Mode, SelectedVehicle, ShowVehicles } from "./VehicleMap.ts"

const CITY_LABELS: Record<City, string> = {
  hsl: "HSL",
  oulu: "Oulu"
}

const MODE_LABELS: Record<Mode, string> = {
  bus: "Bus",
  tram: "Tram",
  metro: "Metro",
  train: "Train",
  ferry: "Ferry"
}

const AppMessage = UiSchema.TaggedEnum({
  ClickedCity: { city: City },
  ClickedMode: { mode: Mode },
  ChangedRoute: { route: AppRoute },
  TappedMap: { route: AppRoute },
  ChangedVehicle: { vehicle: SelectedVehicle },
  ClickedFilters: {}
})

const tripUrl = (route: AppRoute) =>
  route._tag === "Vehicle"
    ? `/api/vehicles/${encodeURIComponent(route.params.id)}/trip`
    : route._tag === "Trip"
    ? `/api/trips/${encodeURIComponent(route.params.id)}`
    : null

const toggle = <A>(items: ReadonlyArray<A>, item: A): Array<A> =>
  items.includes(item) ? items.filter((other) => other !== item) : [...items, item]

const hasPanel = (route: AppRoute) => route._tag === "Stop" || route._tag === "Vehicle" || route._tag === "Trip"

export const AppNoDeps = Html.component({
  name: "App",
  props: Schema.Struct({ route: AppRoute }),
  model: Schema.Struct({
    cities: Schema.Array(City),
    modes: Schema.Array(Mode),
    route: AppRoute,
    vehicle: Schema.NullOr(SelectedVehicle),
    isFocusing: Schema.Boolean,
    isFiltersOpen: Schema.Boolean
  }),
  message: AppMessage,
  queries: {
    departures: {
      query: GetDepartures,
      dropPrevious: false,
      args: ({ model }) => model.route._tag === "Stop" ? { id: model.route.params.id } : undefined
    },
    trip: {
      query: GetTrip,
      dropPrevious: false,
      args: ({ model }) => {
        const url = tripUrl(model.route)
        return url === null ? undefined : { url }
      }
    }
  }
}).make({
  init: ($) => ({
    cities: City.literals,
    modes: Mode.literals,
    route: $.props.route,
    vehicle: null,
    isFocusing: true,
    isFiltersOpen: false
  }),
  update: {
    ClickedCity: ($, { city }) => $.evolve({ cities: (cities) => toggle(cities, city) }),
    ClickedMode: ($, { mode }) => $.evolve({ modes: (modes) => toggle(modes, mode) }),
    ChangedRoute: ($, { route }) => {
      if (AppRoute.print(route) === AppRoute.print($.model.route)) {
        return $.model
      }
      const step = $.evolve({ route, isFocusing: true })
      return hasPanel($.model.route) && !hasPanel(route) ? step.viewTransition() : step
    },
    TappedMap: ($, { route }) => {
      const step = $.evolve({ route, isFocusing: false, isFiltersOpen: false })
        .run(Router.push(AppRoute, route).pipe(Command.asNoop))
      return hasPanel($.model.route) && !hasPanel(route) ? step.viewTransition() : step
    },
    ChangedVehicle: ($, { vehicle }) => $.evolve({ vehicle }),
    ClickedFilters: ($) => $.evolve({ isFiltersOpen: (isOpen) => !isOpen })
  },
  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route }))
  ],
  view: (h, model) => {
    const { route } = model
    const currentTripUrl = tripUrl(route)
    const trip = AsyncResult.isSuccess(h.queries.trip) && h.queries.trip.value.key === currentTripUrl
      ? h.queries.trip.value
      : null
    const selectedId = route._tag === "Stop" || route._tag === "Vehicle"
      ? route.params.id
      : trip?.value?.vehicle ?? null
    const vehicle = model.vehicle !== null && model.vehicle.id === selectedId ? model.vehicle : null
    const stopIds = trip?.value?.stops.map((stop) => stop.id) ?? []
    const nextIndex = trip === null ? -1 : nextStopIndex(trip)
    const passedCount = nextIndex === -1 ? stopIds.length : nextIndex
    return h.main(
      h.div.class("map").onMount(
        ShowVehicles({
          cities: model.cities,
          modes: model.modes,
          selectedId,
          focusId: model.isFocusing ? selectedId : null,
          tripRoute: trip?.value?.shape ? { shape: trip.value.shape, mode: trip.value.mode } : null,
          routeStopIds: stopIds.slice(passedCount),
          passedStopIds: stopIds.slice(0, passedCount)
        }).pipe(
          Mount.map((event) => {
            switch (event._tag) {
              case "TappedStop":
                return AppMessage.TappedMap({ route: AppRoute.Stop({ params: { id: event.id } }) })
              case "TappedVehicle":
                return AppMessage.TappedMap({ route: AppRoute.Vehicle({ params: { id: event.id } }) })
              case "TappedNothing":
                return AppMessage.TappedMap({ route: AppRoute.Home() })
              case "ChangedVehicle":
                return AppMessage.ChangedVehicle({ vehicle: event.vehicle })
            }
          })
        )
      ),
      h.div.class("filters").children(
        h.div.class(model.isFiltersOpen ? "filters-sheet is-open" : "filters-sheet").children(
          h.div.class("filter-group").children(
            ...Mode.literals.map((mode) =>
              h.button
                .attrs({ type: "button", "aria-pressed": model.modes.includes(mode) ? "true" : "false" })
                .on("click", AppMessage.ClickedMode({ mode }))
                .children(MODE_LABELS[mode])
            )
          ),
          h.div.class("filters-bottom").children(
            h.div.class("filter-group").children(
              ...City.literals.map((city) =>
                h.button
                  .attrs({ type: "button", "aria-pressed": model.cities.includes(city) ? "true" : "false" })
                  .on("click", AppMessage.ClickedCity({ city }))
                  .children(CITY_LABELS[city])
              )
            ),
            h.button
              .class("filters-toggle")
              .attrs({
                type: "button",
                "aria-label": "Filters",
                "aria-expanded": model.isFiltersOpen ? "true" : "false"
              })
              .on("click", AppMessage.ClickedFilters())
              .children(
                h.svg
                  .attrs({
                    viewBox: "0 0 24 24",
                    fill: "none",
                    stroke: "currentColor",
                    "stroke-width": "2",
                    "stroke-linecap": "round",
                    "stroke-linejoin": "round",
                    "aria-hidden": "true"
                  })
                  .children(
                    h.path.attr("d", "M12 3 2 8l10 5 10-5-10-5Z"),
                    h.path.attr("d", "m2 12 10 5 10-5"),
                    h.path.attr("d", "m2 16 10 5 10-5")
                  )
              )
          )
        )
      ),
      hasPanel(route) && SelectionPanel(h, {
        route,
        tripUrl: currentTripUrl,
        departures: h.queries.departures,
        trip: h.queries.trip,
        vehicle
      })
    )
  }
})

export const App = AppNoDeps.pipe(Component.provide([GetDepartures.layer, GetTrip.layer]))
