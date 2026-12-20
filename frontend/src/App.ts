import { Command, Mount, Router, UiSchema } from "@effect/ui"
import { Popover } from "@effect/ui-kit"
import { Html } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import { AppRoute } from "./routes.ts"
import { Debug, DebugMenu } from "./DebugPanel.ts"
import { Alert, AlertList, WarningIcon, Area, AreaSheet, isInSamePlace, nextStopIndex, Sheet, SheetState, SelectionPanel, StopPanel, TripPanel } from "./SelectionPanel.ts"
import { ConnectionStatus, DebugStats, Mode, SelectedVehicle, ShowVehicles } from "./VehicleMap.ts"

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
  ChangedSheet: { state: SheetState },
  ChangedStopPanel: { panel: StopPanel },
  ChangedTripPanel: { panel: TripPanel },
  ChangedAlerts: { alerts: Schema.Array(Alert) },
  RequestedOpenAlerts: {},
  RequestedCloseAlerts: {},
  RequestedOpenInfo: {},
  RequestedCloseInfo: {},
  LoadedMeta: { digitransitReceivedAt: Schema.NullOr(Schema.Number) },
  CollapsedAttribution: {},
  ChangedDebug: { debug: DebugStats },
  ChangedConnection: { status: ConnectionStatus },
  ClickedFilters: {},
  ClickedLocate: {},
  ClickedDebug: {},
  ClickedDebugStatus: {},
  ClickedDebugMenu: { menu: DebugMenu },
  ClickedDebugTiles: {},
  ClickedDebugStats: {},
  ClickedDebugReset: {},
  ClickedDebugReconnect: {},
  ClickedDebugUnreadAlerts: {},
  ClickedDebugReload: {},
  ClickedDebugClearCache: {},
  ClickedDebugJump: { place: Schema.String }
})

const baseRouteKey = (route: AppRoute) =>
  route._tag === "VehicleRoute"
    ? AppRoute.print(AppRoute.Vehicle({ params: route.params }))
    : route._tag === "TripRoute"
    ? AppRoute.print(AppRoute.Trip({ params: route.params }))
    : AppRoute.print(route)

let cachedRouteObj: AppRoute | null = null
let cachedPanelVal: ReturnType<typeof computePanelOf> = null
const computePanelOf = (route: AppRoute) =>
  route._tag === "Stop"
    ? { kind: "stop" as const, id: route.params.id, key: AppRoute.print(route) }
    : route._tag === "Vehicle" || route._tag === "VehicleRoute"
    ? { kind: "vehicle" as const, id: route.params.id, key: baseRouteKey(route) }
    : route._tag === "Trip" || route._tag === "TripRoute"
    ? { kind: "trip" as const, id: route.params.id, key: baseRouteKey(route) }
    : null
const panelOf = (route: AppRoute) => {
  if (route === cachedRouteObj) return cachedPanelVal
  cachedRouteObj = route
  cachedPanelVal = computePanelOf(route)
  return cachedPanelVal
}

const EMPTY_STRINGS: ReadonlyArray<string> = []
let cachedStopTrip: TripPanel | null = null
let cachedRouteStopIds: ReadonlyArray<string> = EMPTY_STRINGS
let cachedPassedStopIds: ReadonlyArray<string> = EMPTY_STRINGS
let cachedTripRoute: { readonly shape: string; readonly mode: string } | null = null
const tripMapSlices = (trip: TripPanel | null) => {
  if (trip === cachedStopTrip) {
    return { routeStopIds: cachedRouteStopIds, passedStopIds: cachedPassedStopIds, tripRoute: cachedTripRoute }
  }
  cachedStopTrip = trip
  if (trip?.value == null) {
    cachedRouteStopIds = EMPTY_STRINGS
    cachedPassedStopIds = EMPTY_STRINGS
    cachedTripRoute = null
  } else {
    const stopIds = trip.value.stops.map((stop) => stop.id)
    const nextIndex = nextStopIndex(trip)
    const passedCount = nextIndex === -1 ? stopIds.length : nextIndex
    cachedRouteStopIds = stopIds.slice(passedCount)
    cachedPassedStopIds = stopIds.slice(0, passedCount)
    cachedTripRoute = trip.value.shape ? { shape: trip.value.shape, mode: trip.value.mode } : null
  }
  return { routeStopIds: cachedRouteStopIds, passedStopIds: cachedPassedStopIds, tripRoute: cachedTripRoute }
}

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

const ReloadPage = Command.make("ReloadPage", { args: {} }, () => Effect.sync(() => location.reload()))

const ClearCacheAndReload = Command.make("ClearCacheAndReload", { args: {} }, () =>
  Effect.promise(async () => {
    const registrations = await navigator.serviceWorker?.getRegistrations() ?? []
    await Promise.all(registrations.map((registration) => registration.unregister()))
    const keys = await caches.keys()
    await Promise.all(keys.map((key) => caches.delete(key)))
    location.reload()
  }))

const LoadMeta = Command.make("LoadMeta", { args: {} }, () =>
  Effect.tryPromise(async () => {
    const response = await fetch("/api/meta")
    if (!response.ok) return null
    const body: unknown = await response.json()
    if (typeof body !== "object" || body === null || !("digitransitReceivedAt" in body)) return null
    const value = (body as { digitransitReceivedAt: unknown }).digitransitReceivedAt
    return typeof value === "number" && Number.isFinite(value) ? value : null
  }).pipe(Effect.catch(() => Effect.succeed(null))))

const withRead = (readIds: ReadonlyArray<string>, alerts: ReadonlyArray<Alert>) => {
  const unread = alerts.map((alert) => alert.id).filter((id) => !readIds.includes(id))
  return unread.length === 0 ? readIds : [...readIds, ...unread].slice(-MAX_READ_ALERTS)
}

const toggle = <A>(items: ReadonlyArray<A>, item: A): Array<A> =>
  items.includes(item) ? items.filter((other) => other !== item) : [...items, item]

const CollapseAttribution = Mount.make(
  "CollapseAttribution",
  { args: {} },
  () => Effect.sleep("5 seconds")
)

const formatCreditTimestamp = (date: Date): string => {
  const pad = (n: number) => String(n).padStart(2, "0")
  const offsetMin = -date.getTimezoneOffset()
  const sign = offsetMin >= 0 ? "+" : "-"
  const absMin = Math.abs(offsetMin)
  const offsetH = Math.floor(absMin / 60)
  const offsetM = absMin % 60
  const tz = offsetM === 0 ? `UTC${sign}${offsetH}` : `UTC${sign}${offsetH}:${pad(offsetM)}`
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())} ${tz}`
}

const creditLink = <M>(h: Html.H<M>, href: string, label: string) =>
  h.a.attrs({ href, target: "_blank", rel: "noopener noreferrer" }).children(label)

const ccByLink = <M>(h: Html.H<M>) =>
  creditLink(h, "https://creativecommons.org/licenses/by/4.0/", "CC BY 4.0")

const CreditsContent = <M>(h: Html.H<M>, digitransitReceivedAt: number | null) => {
  const digitransitDate = digitransitReceivedAt !== null
    ? formatCreditTimestamp(new Date(digitransitReceivedAt * 1000))
    : String(new Date().getFullYear())
  return h.div.class("info-content").children(
    h.h2.class("info-title").children("Data sources & credits"),
    h.section.class("info-section").children(
      h.h3.class("info-heading").children("Map"),
      h.p.class("info-text").children(
        creditLink(h, "https://openfreemap.org/", "OpenFreeMap"),
        " · ",
        creditLink(h, "https://openmaptiles.org/", "© OpenMapTiles"),
        " · ",
        creditLink(h, "https://www.openstreetmap.org/copyright", "© OpenStreetMap contributors"),
        " (",
        creditLink(h, "https://opendatacommons.org/licenses/odbl/", "ODbL"),
        ")"
      )
    ),
    h.section.class("info-section").children(
      h.h3.class("info-heading").children("Transit data"),
      h.ul.class("info-list").children(
        h.li(
          "© ",
          creditLink(h, "https://digitransit.fi/", "Digitransit"),
          ` (${digitransitDate}, `,
          ccByLink(h),
          ") — live vehicle positions & routing data. Geographic & address data based on OpenStreetMap (",
          creditLink(h, "https://opendatacommons.org/licenses/odbl/", "ODbL"),
          ")."
        ),
        h.li(
          "© ",
          creditLink(h, "https://www.hsl.fi/", "HSL"),
          " (",
          ccByLink(h),
          ") — Helsinki region timetables, live positions (HFP), trip updates & alerts."
        ),
        h.li(
          "Source: ",
          creditLink(h, "https://www.digitraffic.fi/", "Fintraffic / Digitraffic"),
          " (",
          ccByLink(h),
          ") — Finnish rail timetables, live train locations & passenger notices."
        ),
        h.li(
          "© ",
          creditLink(h, "https://opendata.waltti.fi/", "Waltti"),
          " & regional transit authorities (",
          ccByLink(h),
          ") — Oulu (OSL), Jyväskylä (Linkki), Lahti (LSL), Kuopio (Vilkku), Joensuu, Lappeenranta, Hämeenlinna, Vaasa, Mikkeli, Pori, Kouvola (Koutsi), Kotka, Rovaniemi (Linkkari), Salo & Kajaani; Tampere service alerts."
        ),
        h.li(
          "© ",
          creditLink(h, "https://data.foli.fi/", "Föli / Turku Region Public Transport"),
          " (",
          ccByLink(h),
          ") — timetables & alerts."
        ),
        h.li(
          "© ",
          creditLink(h, "https://www.nysse.fi/", "Nysse / City of Tampere"),
          " (",
          ccByLink(h),
          ") — timetables & trip updates."
        ),
        h.li(
          "© ",
          creditLink(h, "https://www.matkahuolto.fi/", "Oy Matkahuolto Ab"),
          " (",
          ccByLink(h),
          ") — timetables for Korsisaari, Ingves & Svanbäck, and Pahkakankaan Liikenne."
        ),
        h.li(
          creditLink(h, "https://www.traficom.fi/", "Liikenne- ja viestintävirasto Traficom"),
          " (",
          ccByLink(h),
          ", VARELY) & ",
          creditLink(h, "https://www.rauma.fi/", "Rauman joukkoliikenne"),
          " (",
          ccByLink(h),
          ", Rauma) via Digitransit."
        ),
        h.li(
          creditLink(h, "https://harmanliikenne.fi/", "Härmän Liikenne Oy"),
          " (feed published by ",
          creditLink(h, "https://buspay.fi/", "Buspay Oy"),
          ")."
        )
      ),
      h.p.class("info-note").children(
        "Transit data from these sources is combined, processed, and adapted for live map display."
      )
    )
  )
}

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
    isInfoOpen: Schema.Boolean,
    isAttributionExpanded: Schema.Boolean,
    digitransitReceivedAt: Schema.NullOr(Schema.Number),
    readAlertIds: Schema.Array(Schema.String),
    locateCount: Schema.Number,
    sheetState: SheetState,
    isDebugOpen: Schema.Boolean,
    isShowingDebugStatus: Schema.Boolean,
    debugMenu: Schema.NullOr(DebugMenu),
    isShowingDebugTiles: Schema.Boolean,
    isShowingDebugStats: Schema.Boolean,
    debugResetCount: Schema.Number,
    debugReconnectCount: Schema.Number,
    debugJump: Schema.NullOr(Schema.Struct({ place: Schema.String, count: Schema.Number })),
    debug: Schema.NullOr(DebugStats),
    connectionStatus: ConnectionStatus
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
    isInfoOpen: false,
    isAttributionExpanded: true,
    digitransitReceivedAt: null,
    readAlertIds: storedReadAlertIds(),
    locateCount: 0,
    sheetState: "folded",
    isDebugOpen: import.meta.env.DEV,
    isShowingDebugStatus: false,
    debugMenu: null,
    isShowingDebugTiles: false,
    isShowingDebugStats: false,
    debugResetCount: 0,
    debugReconnectCount: 0,
    debugJump: null,
    debug: null,
    connectionStatus: "connecting"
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
    TappedMap: ($, { route }) => {
      const isAlreadyClear = AppRoute.print(route) === AppRoute.print($.model.route) &&
        !$.model.isFiltersOpen &&
        !$.model.isAlertsOpen &&
        !$.model.isInfoOpen &&
        !$.model.isAttributionExpanded &&
        !$.model.isFollowing
      if (isAlreadyClear) {
        return $.model
      }
      return $.evolve({
        route,
        sheetKey: nextSheetKey($.model, route),
        isFocusing: true,
        focusContextId: null,
        isFollowing: false,
        isFiltersOpen: false,
        isAlertsOpen: false,
        isInfoOpen: false,
        isAttributionExpanded: false
      })
        .run(Router.push(AppRoute, route).pipe(Command.asNoop))
    },
    ChangedVehicle: ($, { vehicle }) => $.evolve({ vehicle }),
    Focused: ($) => $.evolve({ isFocusing: false, focusContextId: null }),
    ChangedBearing: ($, { bearing }) => $.evolve({ mapBearing: bearing }),
    ClickedResetNorth: ($) => $.evolve({ resetNorthCount: (count) => count + 1 }),
    ClickedFollow: ($) => $.evolve({ isFollowing: (following) => !following, isFocusing: false }),
    StoppedFollowing: ($) => $.evolve({ isFollowing: false }),
    ChangedArea: ($, { area }) => $.evolve({ area }),
    ChangedSheet: ($, { state }) => $.evolve({ sheetState: state }),
    ChangedStopPanel: ($, { panel }) => $.evolve({ stopPanel: panel }),
    ChangedTripPanel: ($, { panel }) => $.evolve({ tripPanel: panel }),
    ChangedAlerts: ($, { alerts }) => {
      const isAlertsOpen = $.model.isAlertsOpen && alerts.length > 0
      const readAlertIds = isAlertsOpen ? withRead($.model.readAlertIds, alerts) : $.model.readAlertIds
      const step = $.evolve({ alerts, isAlertsOpen, readAlertIds })
      return readAlertIds === $.model.readAlertIds ? step : step.run(SaveReadAlerts.make({ ids: readAlertIds }).pipe(Command.asNoop))
    },
    RequestedOpenAlerts: ($) => {
      const readAlertIds = withRead($.model.readAlertIds, $.model.alerts)
      const step = $.evolve({ isAlertsOpen: true, readAlertIds, isFiltersOpen: false, isInfoOpen: false })
      return readAlertIds === $.model.readAlertIds ? step : step.run(SaveReadAlerts.make({ ids: readAlertIds }).pipe(Command.asNoop))
    },
    RequestedCloseAlerts: ($) => $.evolve({ isAlertsOpen: false }),
    RequestedOpenInfo: ($) => $.evolve({
      isInfoOpen: true,
      isAttributionExpanded: false,
      isFiltersOpen: false,
      isAlertsOpen: false
    }).run(LoadMeta.make({}).pipe(Command.map((digitransitReceivedAt) => AppMessage.LoadedMeta({ digitransitReceivedAt })))),
    RequestedCloseInfo: ($) => $.evolve({ isInfoOpen: false }),
    LoadedMeta: ($, { digitransitReceivedAt }) => $.evolve({ digitransitReceivedAt }),
    CollapsedAttribution: ($) => $.model.isAttributionExpanded ? $.evolve({ isAttributionExpanded: false }) : $.model,
    ChangedDebug: ($, { debug }) => $.evolve({ debug }),
    ChangedConnection: ($, { status }) => $.evolve({ connectionStatus: status }),
    ClickedFilters: ($) => $.evolve({ isFiltersOpen: (isOpen) => !isOpen, isAlertsOpen: false, isInfoOpen: false }),
    ClickedLocate: ($) => $.evolve({ locateCount: (count) => count + 1, isFollowing: false }),
    ClickedDebug: ($) => $.evolve({ isDebugOpen: (isOpen) => !isOpen, debugMenu: null }),
    ClickedDebugStatus: ($) => $.evolve({ isShowingDebugStatus: (isShowing) => !isShowing }),
    ClickedDebugMenu: ($, { menu }) => $.evolve({ debugMenu: (open) => open === menu ? null : menu }),
    ClickedDebugStats: ($) => $.evolve({ isShowingDebugStats: (isShowing) => !isShowing }),
    ClickedDebugTiles: ($) => $.evolve({ isShowingDebugTiles: (isShowing) => !isShowing }),
    ClickedDebugReset: ($) => $.evolve({ debugResetCount: (count) => count + 1, debugMenu: null }),
    ClickedDebugReconnect: ($) => $.evolve({ debugReconnectCount: (count) => count + 1, debugMenu: null }),
    ClickedDebugUnreadAlerts: ($) => $.evolve({ readAlertIds: [], debugMenu: null }).run(SaveReadAlerts.make({ ids: [] }).pipe(Command.asNoop)),
    ClickedDebugReload: ($) => $.run(ReloadPage.make({}).pipe(Command.asNoop)),
    ClickedDebugClearCache: ($) => $.run(ClearCacheAndReload.make({}).pipe(Command.asNoop)),
    ClickedDebugJump: ($, { place }) => $.evolve({
      debugJump: (jump) => ({ place, count: (jump?.count ?? 0) + 1 }),
      debugMenu: null
    })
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
    const { routeStopIds, passedStopIds, tripRoute } = tripMapSlices(trip)
    const unreadAlertCount = model.alerts.filter((alert) => !model.readAlertIds.includes(alert.id)).length
    return h.main(
      h.div.class("map").onMount(
        ShowVehicles({
          modes: model.modes,
          selectedId,
          isShowingArea: route._tag === "Home" && model.sheetState !== "collapsed",
          focusId: model.isFocusing && !isRouteOverview ? selectedId : null,
          focusContextId: model.isFocusing && !isRouteOverview ? model.focusContextId : null,
          isFittingRoute: model.isFocusing && isRouteOverview,
          isFollowing: model.isFollowing,
          resetNorthCount: model.resetNorthCount,
          tripRoute,
          routeLine: isRouteOverview && trip?.value ? { route: trip.value.route, mode: trip.value.mode } : null,
          routeStopIds,
          passedStopIds,
          sheetState: model.sheetState,
          locateCount: model.locateCount,
          isDebugOpen: model.isDebugOpen,
          isShowingDebugStatus: model.isDebugOpen && model.isShowingDebugStatus,
          isShowingDebugStats: model.isDebugOpen && model.isShowingDebugStats,
          isShowingDebugTiles: model.isShowingDebugTiles,
          debugResetCount: model.debugResetCount,
          debugReconnectCount: model.debugReconnectCount,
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
              case "ChangedConnection":
                return AppMessage.ChangedConnection({ status: event.status })
              case "InteractedMap":
                return AppMessage.CollapsedAttribution()
            }
          })
        )
      ),
      (model.connectionStatus === "unsupported" || model.connectionStatus === "reconnecting") &&
        h.div
          .class("connection-banner")
          .attrs({ role: "status", "aria-live": "polite" })
          .children(
            model.connectionStatus === "unsupported"
              ? "Live updates require WebTransport (unsupported in this browser)"
              : "Reconnecting to live feed…"
          ),
      Debug(h, {
        isOpen: model.isDebugOpen,
        isShowingStatus: model.isShowingDebugStatus,
        menu: model.debugMenu,
        isShowingTiles: model.isShowingDebugTiles,
        isShowingStats: model.isShowingDebugStats,
        resetCount: model.debugResetCount,
        stats: model.debug,
        onToggle: AppMessage.ClickedDebug(),
        onToggleStatus: AppMessage.ClickedDebugStatus(),
        onToggleMenu: (menu: DebugMenu) => AppMessage.ClickedDebugMenu({ menu }),
        onToggleTiles: AppMessage.ClickedDebugTiles(),
        onToggleStats: AppMessage.ClickedDebugStats(),
        onReset: AppMessage.ClickedDebugReset(),
        onReconnect: AppMessage.ClickedDebugReconnect(),
        onUnreadAlerts: AppMessage.ClickedDebugUnreadAlerts(),
        onReload: AppMessage.ClickedDebugReload(),
        onClearCache: AppMessage.ClickedDebugClearCache(),
        onJump: (place: string) => AppMessage.ClickedDebugJump({ place })
      }),
      Popover(h, {
        key: "info",
        props: { open: model.isInfoOpen, side: "bottom", align: "end", sideOffset: 8, collisionPadding: 12 },
        onEmit: {
          RequestedOpen: () => AppMessage.RequestedOpenInfo(),
          RequestedClose: () => AppMessage.RequestedCloseInfo(),
          Settled: () => undefined
        },
        view: (popover) =>
          h.div
            .class("info")
            .onMount(CollapseAttribution({}).pipe(Mount.map(() => AppMessage.CollapsedAttribution())))
            .children(
              popover.trigger({ element: h.button })
                .class(model.isAttributionExpanded ? "info-toggle is-expanded" : "info-toggle")
                .attr("aria-label", "Data sources and credits")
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
                      h.circle.attrs({ cx: "12", cy: "12", r: "9" }),
                      h.path.attr("d", "M12 16v-4"),
                      h.path.attr("d", "M12 8h.01")
                    ),
                  h.span.class("info-label").children("© OpenStreetMap")
                ),
              popover.portal(h.div)?.children(
                popover.positioner(h.div).children(
                  popover.popup(h.div).class("info-popover").children(CreditsContent(h, model.digitransitReceivedAt))
                )
              )
            )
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
      model.alerts.length > 0 && Popover(h, {
        key: "alerts",
        props: { open: model.isAlertsOpen, side: "top", align: "end", sideOffset: 8, collisionPadding: 12 },
        onEmit: {
          RequestedOpen: () => AppMessage.RequestedOpenAlerts(),
          RequestedClose: () => AppMessage.RequestedCloseAlerts(),
          Settled: () => undefined
        },
        view: (popover) =>
          h.div.class("alerts").children(
            popover.trigger({ element: h.button })
              .class(model.isFiltersOpen ? "alerts-toggle is-hidden" : "alerts-toggle")
              .attr("aria-label", "Alerts")
              .children(
                WarningIcon(h),
                unreadAlertCount > 0 && h.span.class("alerts-count").children(String(unreadAlertCount))
              ),
            popover.portal(h.div)?.children(
              popover.positioner(h.div).children(
                popover.popup(h.div).class("alerts-popover").children(AlertList(h, model.alerts))
              )
            )
          )
      }),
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
        .onMount(
          Sheet({ key: model.sheetKey, isOpening: route._tag !== "Home" }).pipe(
            Mount.map((state) => AppMessage.ChangedSheet({ state }))
          )
        )
        .children(
          h.i.class("sheet-collapse"),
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
