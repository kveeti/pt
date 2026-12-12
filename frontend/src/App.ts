import { Command, Mount, Router, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { AppRoute } from "./routes.ts"
import { DebugPanel } from "./DebugPanel.ts"
import { Area, AreaSheet, nextStopIndex, Sheet, SelectionPanel, StopPanel, TripPanel } from "./SelectionPanel.ts"
import { DebugStats, Mode, SelectedVehicle, ShowVehicles } from "./VehicleMap.ts"

const MODE_LABELS: Record<Mode, string> = {
  bus: "Bus",
  tram: "Tram",
  metro: "Metro",
  train: "Train",
  ferry: "Ferry"
}

const AppMessage = UiSchema.TaggedEnum({
  ClickedMode: { mode: Mode },
  ChangedRoute: { route: AppRoute },
  TappedMap: { route: AppRoute },
  ChangedVehicle: { vehicle: Schema.NullOr(SelectedVehicle) },
  Focused: {},
  ChangedArea: { area: Area },
  ChangedStopPanel: { panel: StopPanel },
  ChangedTripPanel: { panel: TripPanel },
  ChangedDebug: { debug: DebugStats },
  ClickedFilters: {},
  ClickedLocate: {},
  ClickedDebug: {},
  ClickedDebugTiles: {},
  ClickedDebugReset: {}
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
    modes: Schema.Array(Mode),
    route: AppRoute,
    vehicle: Schema.NullOr(SelectedVehicle),
    isFocusing: Schema.Boolean,
    isFiltersOpen: Schema.Boolean,
    area: Schema.NullOr(Area),
    stopPanel: Schema.NullOr(StopPanel),
    tripPanel: Schema.NullOr(TripPanel),
    locateCount: Schema.Number,
    isDebugOpen: Schema.Boolean,
    isShowingDebugTiles: Schema.Boolean,
    debugResetCount: Schema.Number,
    debug: Schema.NullOr(DebugStats)
  }),
  message: AppMessage
}).make({
  init: ($) => ({
    modes: Mode.literals,
    route: $.props.route,
    vehicle: null,
    isFocusing: true,
    isFiltersOpen: false,
    area: null,
    stopPanel: null,
    tripPanel: null,
    locateCount: 0,
    isDebugOpen: false,
    isShowingDebugTiles: false,
    debugResetCount: 0,
    debug: null
  }),
  update: {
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
    Focused: ($) => $.evolve({ isFocusing: false }),
    ChangedArea: ($, { area }) => $.evolve({ area }),
    ChangedStopPanel: ($, { panel }) => $.evolve({ stopPanel: panel }),
    ChangedTripPanel: ($, { panel }) => $.evolve({ tripPanel: panel }),
    ChangedDebug: ($, { debug }) => $.evolve({ debug }),
    ClickedFilters: ($) => $.evolve({ isFiltersOpen: (isOpen) => !isOpen }),
    ClickedLocate: ($) => $.evolve({ locateCount: (count) => count + 1 }),
    ClickedDebug: ($) => $.evolve({ isDebugOpen: (isOpen) => !isOpen }),
    ClickedDebugTiles: ($) => $.evolve({ isShowingDebugTiles: (isShowing) => !isShowing }),
    ClickedDebugReset: ($) => $.evolve({ debugResetCount: (count) => count + 1 })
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
    return h.main(
      h.div.class("map").onMount(
        ShowVehicles({
          modes: model.modes,
          selectedId,
          isShowingArea: route._tag === "Home",
          focusId: model.isFocusing ? selectedId : null,
          tripRoute: trip?.value?.shape ? { shape: trip.value.shape, mode: trip.value.mode } : null,
          routeStopIds: stopIds.slice(passedCount),
          passedStopIds: stopIds.slice(0, passedCount),
          locateCount: model.locateCount,
          isDebugOpen: model.isDebugOpen,
          isShowingDebugTiles: model.isShowingDebugTiles,
          debugResetCount: model.debugResetCount,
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
              case "Focused":
                return AppMessage.Focused()
              case "ChangedArea":
                return AppMessage.ChangedArea({ area: event.area })
              case "ChangedStopPanel":
                return AppMessage.ChangedStopPanel({ panel: event.panel })
              case "ChangedTripPanel":
                return AppMessage.ChangedTripPanel({ panel: event.panel })
              case "ChangedDebug":
                return AppMessage.ChangedDebug({ debug: event.debug })
            }
          })
        )
      ),
      DebugPanel(h, {
        isOpen: model.isDebugOpen,
        isShowingTiles: model.isShowingDebugTiles,
        resetCount: model.debugResetCount,
        stats: model.debug,
        onToggle: AppMessage.ClickedDebug(),
        onToggleTiles: AppMessage.ClickedDebugTiles(),
        onReset: AppMessage.ClickedDebugReset()
      }),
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
      h.div
        .class("sheet")
        .onMount(Sheet({ key: AppRoute.print(route), isOpening: route._tag !== "Home" }))
        .children(
          h.i.class("sheet-fold"),
          h.i.class("sheet-half"),
          h.div.class("sheet-card").children(
            h.div.class("sheet-content").key(AppRoute.print(route)).children(
              route._tag === "Home"
                ? AreaSheet(h, model.area)
                : route._tag === "NotFound"
                ? h.section.class("panel").children(
                  h.header.class("panel-header").children(
                    h.h2.class("panel-trip-title").children("Not found"),
                    h.a
                      .class("panel-close")
                      .attrs({ href: AppRoute.Home.href(), "aria-label": "Home" })
                      .children("×")
                  ),
                  h.p.class("panel-empty").children("This page does not exist.")
                )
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
