import { Command, Mount, Router, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { AppRoute } from "./routes.ts"
import { Area, AreaSheet, nextStopIndex, Sheet, SelectionPanel, StopPanel, TripPanel } from "./SelectionPanel.ts"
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
  ChangedArea: { area: Area },
  ChangedStopPanel: { panel: StopPanel },
  ChangedTripPanel: { panel: TripPanel },
  ClickedFilters: {},
  ClickedLocate: {}
})

const panelOf = (route: AppRoute) =>
  route._tag === "Stop"
    ? { kind: "stop" as const, id: route.params.id, key: AppRoute.print(route) }
    : route._tag === "Vehicle"
    ? { kind: "vehicle" as const, id: route.params.id, key: AppRoute.print(route) }
    : route._tag === "Trip"
    ? { kind: "trip" as const, id: route.params.id, key: AppRoute.print(route) }
    : null

const toggle = <A>(items: ReadonlyArray<A>, item: A): Array<A> =>
  items.includes(item) ? items.filter((other) => other !== item) : [...items, item]

export const App = Html.component({
  name: "App",
  props: Schema.Struct({ route: AppRoute }),
  model: Schema.Struct({
    cities: Schema.Array(City),
    modes: Schema.Array(Mode),
    route: AppRoute,
    vehicle: Schema.NullOr(SelectedVehicle),
    isFocusing: Schema.Boolean,
    isFiltersOpen: Schema.Boolean,
    area: Schema.NullOr(Area),
    stopPanel: Schema.NullOr(StopPanel),
    tripPanel: Schema.NullOr(TripPanel),
    locateCount: Schema.Number
  }),
  message: AppMessage
}).make({
  init: ($) => ({
    cities: City.literals,
    modes: Mode.literals,
    route: $.props.route,
    vehicle: null,
    isFocusing: true,
    isFiltersOpen: false,
    area: null,
    stopPanel: null,
    tripPanel: null,
    locateCount: 0
  }),
  update: {
    ClickedCity: ($, { city }) => $.evolve({ cities: (cities) => toggle(cities, city) }),
    ClickedMode: ($, { mode }) => $.evolve({ modes: (modes) => toggle(modes, mode) }),
    ChangedRoute: ($, { route }) => {
      if (AppRoute.print(route) === AppRoute.print($.model.route)) {
        return $.model
      }
      return $.evolve({ route, isFocusing: true })
    },
    TappedMap: ($, { route }) =>
      $.evolve({ route, isFocusing: true, isFiltersOpen: false })
        .run(Router.push(AppRoute, route).pipe(Command.asNoop)),
    ChangedVehicle: ($, { vehicle }) => $.evolve({ vehicle }),
    ChangedArea: ($, { area }) => $.evolve({ area }),
    ChangedStopPanel: ($, { panel }) => $.evolve({ stopPanel: panel }),
    ChangedTripPanel: ($, { panel }) => $.evolve({ tripPanel: panel }),
    ClickedFilters: ($) => $.evolve({ isFiltersOpen: (isOpen) => !isOpen }),
    ClickedLocate: ($) => $.evolve({ locateCount: (count) => count + 1 })
  },
  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route }))
  ],
  view: (h, model) => {
    const { route } = model
    const panel = panelOf(route)
    const trip = model.tripPanel !== null && model.tripPanel.key === panel?.key ? model.tripPanel : null
    const selectedId = route._tag === "Stop" || route._tag === "Vehicle"
      ? route.params.id
      : trip?.value?.vehicle ?? null
    const vehicle = model.vehicle !== null && model.vehicle.id === selectedId ? model.vehicle : null
    const stopIds = trip?.value?.stops.map((stop) => stop.id) ?? []
    const nextIndex = trip === null ? -1 : nextStopIndex(trip)
    const passedCount = nextIndex === -1 ? stopIds.length : nextIndex
    const lines = model.area?.lines ?? []
    const departures = model.stopPanel !== null && model.stopPanel.key === panel?.key ? model.stopPanel.value?.departures ?? [] : []
    const listedDepartures = route._tag === "Home"
      ? lines.flatMap((line) => line.departures)
      : route._tag === "Stop"
      ? departures.filter((departure) => !departure.isPassed)
      : []
    const labeledIds = listedDepartures.flatMap((departure) => departure.vehicle === null ? [] : [departure.vehicle])
      .concat(route._tag === "Home" ? lines.flatMap((line) => line.leaving) : [])
    return h.main(
      h.div.class("map").onMount(
        ShowVehicles({
          cities: model.cities,
          modes: model.modes,
          selectedId,
          labeledIds,
          isShowingArea: route._tag === "Home",
          focusId: model.isFocusing ? selectedId : null,
          tripRoute: trip?.value?.shape ? { shape: trip.value.shape, mode: trip.value.mode } : null,
          routeStopIds: stopIds.slice(passedCount),
          passedStopIds: stopIds.slice(0, passedCount),
          locateCount: model.locateCount,
          panel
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
              case "ChangedArea":
                return AppMessage.ChangedArea({ area: event.area })
              case "ChangedStopPanel":
                return AppMessage.ChangedStopPanel({ panel: event.panel })
              case "ChangedTripPanel":
                return AppMessage.ChangedTripPanel({ panel: event.panel })
            }
          })
        )
      ),
      h.button
        .class(model.isFiltersOpen ? "locate is-hidden" : "locate")
        .attrs({ type: "button", "aria-label": "Show my location" })
        .on("click", AppMessage.ClickedLocate())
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
            .children(h.polygon.attr("points", "3 11 22 2 13 21 11 13 3 11"))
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
      route._tag !== "NotFound" && h.div
        .class("sheet")
        .onMount(Sheet({ key: AppRoute.print(route), isOpening: route._tag !== "Home" }))
        .children(
          h.i.class("sheet-fold"),
          h.i.class("sheet-half"),
          h.div.class("sheet-card").children(
            h.div.class("sheet-content").key(AppRoute.print(route)).children(
              route._tag === "Home"
                ? AreaSheet(h, model.area)
                : SelectionPanel(h, {
                  route,
                  key: panel?.key ?? "",
                  departures: model.stopPanel,
                  trip: model.tripPanel,
                  vehicle
                })
            )
          )
        )
    )
  }
})
