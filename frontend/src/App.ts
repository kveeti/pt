import { Command, Mount, Router, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import { AppRoute } from "./routes.ts"
import { DebugPanel } from "./DebugPanel.ts"
import { Alert, AlertList, WarningIcon, Area, AreaSheet, isInSamePlace, nextStopIndex, Sheet, SelectionPanel, StopPanel, TripPanel } from "./SelectionPanel.ts"
import { DebugStats, Mode, SelectedVehicle, ShowVehicles } from "./VehicleMap.ts"

const READ_ALERTS_KEY = "readAlerts"
const MAX_READ_ALERTS = 500

const MODE_LABELS: Record<Mode, string> = {
  bus: "Bus",
  tram: "Tram",
  metro: "Metro",
  train: "Train",
  ferry: "Ferry"
}

const AppMessage = UiSchema.TaggedEnum({
  ClickedMode: { mode: Mode },
  ChangedRoute: { route: AppRoute, isHistory: Schema.Boolean },
  TappedMap: { route: AppRoute },
  ChangedVehicle: { vehicle: Schema.NullOr(SelectedVehicle) },
  Focused: {},
  ChangedBearing: { bearing: Schema.Number },
  ClickedResetNorth: {},
  ClickedFollow: {},
  StoppedFollowing: {},
  ChangedArea: { area: Area },
  ChangedStopPanel: { panel: StopPanel },
  ChangedTripPanel: { panel: TripPanel },
  ChangedAlerts: { alerts: Schema.Array(Alert) },
  ClickedAlerts: {},
  ChangedDebug: { debug: DebugStats },
  ClickedFilters: {},
  ClickedLocate: {},
  ClickedDebug: {},
  ClickedDebugTiles: {},
  ClickedDebugReset: {},
  ClickedDebugJump: { place: Schema.String }
})

const baseRouteKey = (route: AppRoute) =>
  route._tag === "VehicleRoute"
    ? AppRoute.print(AppRoute.Vehicle({ params: route.params }))
    : route._tag === "TripRoute"
    ? AppRoute.print(AppRoute.Trip({ params: route.params }))
    : AppRoute.print(route)

const panelOf = (route: AppRoute) =>
  route._tag === "Stop"
    ? { kind: "stop" as const, id: route.params.id, key: AppRoute.print(route) }
    : route._tag === "Vehicle" || route._tag === "VehicleRoute"
    ? { kind: "vehicle" as const, id: route.params.id, key: baseRouteKey(route) }
    : route._tag === "Trip" || route._tag === "TripRoute"
    ? { kind: "trip" as const, id: route.params.id, key: baseRouteKey(route) }
    : null

const nextSheetKey = (
  model: { readonly route: AppRoute; readonly sheetKey: string; readonly stopPanel: StopPanel | null },
  route: AppRoute
) => {
  const shownStop = model.stopPanel !== null && model.stopPanel.key === panelOf(model.route)?.key ? model.stopPanel : null
  const isSamePlace = route._tag === "Stop" && isInSamePlace(shownStop, route.params.id)
  return isSamePlace ? model.sheetKey : baseRouteKey(route)
}

const storedReadAlertIds = (): Array<string> => {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(READ_ALERTS_KEY) ?? "[]")
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []
  } catch {
    return []
  }
}

const SaveReadAlerts = Command.make("SaveReadAlerts", { args: { ids: Schema.Array(Schema.String) } }, ({ ids }) =>
  Effect.try(() => localStorage.setItem(READ_ALERTS_KEY, JSON.stringify(ids))).pipe(Effect.ignore))

const withRead = (readIds: ReadonlyArray<string>, alerts: ReadonlyArray<Alert>) => {
  const unread = alerts.map((alert) => alert.id).filter((id) => !readIds.includes(id))
  return unread.length === 0 ? readIds : [...readIds, ...unread].slice(-MAX_READ_ALERTS)
}

const toggle = <A>(items: ReadonlyArray<A>, item: A): Array<A> =>
  items.includes(item) ? items.filter((other) => other !== item) : [...items, item]

export const App = Html.component({
  name: "App",
  props: Schema.Struct({ route: AppRoute }),
  model: Schema.Struct({
    modes: Schema.Array(Mode),
    route: AppRoute,
    sheetKey: Schema.String,
    vehicle: Schema.NullOr(SelectedVehicle),
    isFocusing: Schema.Boolean,
    focusContextId: Schema.NullOr(Schema.String),
    isFollowing: Schema.Boolean,
    mapBearing: Schema.Number,
    resetNorthCount: Schema.Number,
    isFiltersOpen: Schema.Boolean,
    area: Schema.NullOr(Area),
    stopPanel: Schema.NullOr(StopPanel),
    tripPanel: Schema.NullOr(TripPanel),
    alerts: Schema.Array(Alert),
    isAlertsOpen: Schema.Boolean,
    readAlertIds: Schema.Array(Schema.String),
    locateCount: Schema.Number,
    isDebugOpen: Schema.Boolean,
    isShowingDebugTiles: Schema.Boolean,
    debugResetCount: Schema.Number,
    debugJump: Schema.NullOr(Schema.Struct({ place: Schema.String, count: Schema.Number })),
    debug: Schema.NullOr(DebugStats)
  }),
  message: AppMessage
}).make({
  init: ($) => ({
    modes: Mode.literals,
    route: $.props.route,
    sheetKey: baseRouteKey($.props.route),
    vehicle: null,
    isFocusing: true,
    focusContextId: null,
    isFollowing: false,
    mapBearing: 0,
    resetNorthCount: 0,
    isFiltersOpen: false,
    area: null,
    stopPanel: null,
    tripPanel: null,
    alerts: [],
    isAlertsOpen: false,
    readAlertIds: storedReadAlertIds(),
    locateCount: 0,
    isDebugOpen: false,
    isShowingDebugTiles: false,
    debugResetCount: 0,
    debugJump: null,
    debug: null
  }),
  update: {
    ClickedMode: ($, { mode }) => $.evolve({ modes: (modes) => toggle(modes, mode) }),
    ChangedRoute: ($, { route, isHistory }) => {
      if (AppRoute.print(route) === AppRoute.print($.model.route)) {
        return $.model
      }
      const prevRoute = $.model.route
      const prevPanel = panelOf(prevRoute)
      const prevTrip = $.model.tripPanel !== null && $.model.tripPanel.key === prevPanel?.key ? $.model.tripPanel : null
      const prevSelectedId = prevRoute._tag === "Stop" || prevRoute._tag === "Vehicle" || prevRoute._tag === "VehicleRoute"
        ? prevRoute.params.id
        : prevTrip?.value?.vehicle ?? null
      const isSameEntity = baseRouteKey(prevRoute) === baseRouteKey(route)
      return $.evolve({
        route,
        sheetKey: nextSheetKey($.model, route),
        isFocusing: true,
        focusContextId: isSameEntity || isHistory ? null : prevSelectedId,
        isFollowing: false
      })
    },
    TappedMap: ($, { route }) =>
      $.evolve({
        route,
        sheetKey: nextSheetKey($.model, route),
        isFocusing: true,
        focusContextId: null,
        isFollowing: false,
        isFiltersOpen: false,
        isAlertsOpen: false
      })
        .run(Router.push(AppRoute, route).pipe(Command.asNoop)),
    ChangedVehicle: ($, { vehicle }) => $.evolve({ vehicle }),
    Focused: ($) => $.evolve({ isFocusing: false, focusContextId: null }),
    ChangedBearing: ($, { bearing }) => $.evolve({ mapBearing: bearing }),
    ClickedResetNorth: ($) => $.evolve({ resetNorthCount: (count) => count + 1 }),
    ClickedFollow: ($) => $.evolve({ isFollowing: (following) => !following, isFocusing: false }),
    StoppedFollowing: ($) => $.evolve({ isFollowing: false }),
    ChangedArea: ($, { area }) => $.evolve({ area }),
    ChangedStopPanel: ($, { panel }) => $.evolve({ stopPanel: panel }),
    ChangedTripPanel: ($, { panel }) => $.evolve({ tripPanel: panel }),
    ChangedAlerts: ($, { alerts }) => {
      const isAlertsOpen = $.model.isAlertsOpen && alerts.length > 0
      const readAlertIds = isAlertsOpen ? withRead($.model.readAlertIds, alerts) : $.model.readAlertIds
      const step = $.evolve({ alerts, isAlertsOpen, readAlertIds })
      return readAlertIds === $.model.readAlertIds ? step : step.run(SaveReadAlerts.make({ ids: readAlertIds }).pipe(Command.asNoop))
    },
    ClickedAlerts: ($) => {
      const isAlertsOpen = !$.model.isAlertsOpen
      const readAlertIds = isAlertsOpen ? withRead($.model.readAlertIds, $.model.alerts) : $.model.readAlertIds
      const step = $.evolve({ isAlertsOpen, readAlertIds, isFiltersOpen: false })
      return readAlertIds === $.model.readAlertIds ? step : step.run(SaveReadAlerts.make({ ids: readAlertIds }).pipe(Command.asNoop))
    },
    ChangedDebug: ($, { debug }) => $.evolve({ debug }),
    ClickedFilters: ($) => $.evolve({ isFiltersOpen: (isOpen) => !isOpen, isAlertsOpen: false }),
    ClickedLocate: ($) => $.evolve({ locateCount: (count) => count + 1, isFollowing: false }),
    ClickedDebug: ($) => $.evolve({ isDebugOpen: (isOpen) => !isOpen }),
    ClickedDebugTiles: ($) => $.evolve({ isShowingDebugTiles: (isShowing) => !isShowing }),
    ClickedDebugReset: ($) => $.evolve({ debugResetCount: (count) => count + 1 }),
    ClickedDebugJump: ($, { place }) => $.evolve({ debugJump: (jump) => ({ place, count: (jump?.count ?? 0) + 1 }) })
  },
  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route, location) => AppMessage.ChangedRoute({ route, isHistory: location.action === "pop" }))
  ],
  view: (h, model) => {
    const { route } = model
    const panel = panelOf(route)
    const isRouteOverview = route._tag === "VehicleRoute" || route._tag === "TripRoute"
    const trip = model.tripPanel !== null && model.tripPanel.key === panel?.key ? model.tripPanel : null
    const selectedId = route._tag === "Stop" || route._tag === "Vehicle" || route._tag === "VehicleRoute"
      ? route.params.id
      : trip?.value?.vehicle ?? null
    const vehicle = model.vehicle !== null && model.vehicle.id === selectedId ? model.vehicle : null
    const stopIds = trip?.value?.stops.map((stop) => stop.id) ?? []
    const nextIndex = trip === null ? -1 : nextStopIndex(trip)
    const passedCount = nextIndex === -1 ? stopIds.length : nextIndex
    const unreadAlertCount = model.alerts.filter((alert) => !model.readAlertIds.includes(alert.id)).length
    return h.main(
      h.div.class("map").onMount(
        ShowVehicles({
          modes: model.modes,
          selectedId,
          isShowingArea: route._tag === "Home",
          focusId: model.isFocusing && !isRouteOverview ? selectedId : null,
          focusContextId: model.isFocusing && !isRouteOverview ? model.focusContextId : null,
          isFittingRoute: model.isFocusing && isRouteOverview,
          isFollowing: model.isFollowing,
          resetNorthCount: model.resetNorthCount,
          tripRoute: trip?.value?.shape ? { shape: trip.value.shape, mode: trip.value.mode } : null,
          routeLine: isRouteOverview && trip?.value ? { route: trip.value.route, mode: trip.value.mode } : null,
          routeStopIds: stopIds.slice(passedCount),
          passedStopIds: stopIds.slice(0, passedCount),
          locateCount: model.locateCount,
          isDebugOpen: model.isDebugOpen,
          isShowingDebugTiles: model.isShowingDebugTiles,
          debugResetCount: model.debugResetCount,
          debugJump: model.debugJump,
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
              case "ChangedBearing":
                return AppMessage.ChangedBearing({ bearing: event.bearing })
              case "StoppedFollowing":
                return AppMessage.StoppedFollowing()
              case "ChangedArea":
                return AppMessage.ChangedArea({ area: event.area })
              case "ChangedStopPanel":
                return AppMessage.ChangedStopPanel({ panel: event.panel })
              case "ChangedTripPanel":
                return AppMessage.ChangedTripPanel({ panel: event.panel })
              case "ChangedAlerts":
                return AppMessage.ChangedAlerts({ alerts: event.alerts })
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
        onReset: AppMessage.ClickedDebugReset(),
        onJump: (place: string) => AppMessage.ClickedDebugJump({ place })
      }),
      h.button
        .class(model.isFiltersOpen || Math.abs(model.mapBearing) < 1 ? "compass is-hidden" : "compass")
        .attrs({ type: "button", "aria-label": "Reset north" })
        .on("click", AppMessage.ClickedResetNorth())
        .children(
          h.svg
            .attrs({
              viewBox: "0 0 24 24",
              style: `rotate:${Math.round(-model.mapBearing)}deg`,
              "aria-hidden": "true"
            })
            .children(
              h.polygon.attrs({ points: "12 3 16 12 12 10.5 8 12", fill: "#e03131" }),
              h.polygon.attrs({ points: "12 21 16 12 12 13.5 8 12", fill: "currentColor", opacity: "0.45" })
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
      model.alerts.length > 0 && h.div.class("alerts").children(
        model.isAlertsOpen && h.div.class("alerts-popover").children(AlertList(h, model.alerts)),
        h.button
          .class(model.isFiltersOpen ? "alerts-toggle is-hidden" : "alerts-toggle")
          .attrs({
            type: "button",
            "aria-label": "Alerts",
            "aria-expanded": model.isAlertsOpen ? "true" : "false"
          })
          .on("click", AppMessage.ClickedAlerts())
          .children(
            WarningIcon(h),
            unreadAlertCount > 0 && h.span.class("alerts-count").children(String(unreadAlertCount))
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
        .onMount(Sheet({ key: model.sheetKey, isOpening: route._tag !== "Home" }))
        .children(
          h.i.class("sheet-fold"),
          h.i.class("sheet-half"),
          h.div.class("sheet-card").children(
            h.div.class("sheet-content").key(model.sheetKey).children(
              route._tag === "Home"
                ? AreaSheet(h, model.area, model.mapBearing)
                : route._tag === "NotFound"
                ? h.section.class("panel").children(
                  h.header.class("panel-header").children(
                    h.h2.class("panel-trip-title").children("Not found"),
                    h.a
                      .class("panel-close")
                      .attrs({ href: AppRoute.Home.href(), "aria-label": "Home" })
                  ),
                  h.p.class("panel-empty").children("This page does not exist.")
                )
                : SelectionPanel(h, {
                  route,
                  key: panel?.key ?? "",
                  departures: model.stopPanel,
                  trip: model.tripPanel,
                  vehicle,
                  mapBearing: model.mapBearing,
                  isFollowing: model.isFollowing,
                  onToggleFollow: AppMessage.ClickedFollow()
                })
            )
          )
        )
    )
  }
})
