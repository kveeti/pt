import { Command, Component, Mount, Router, Subscription, UiSchema } from "@effect/ui"
import { Popover } from "@effect/ui-kit"
import { Html } from "@effect/ui/html"
import { Effect, Schema, Stream } from "effect"
import { CreditsContent, LoadMeta } from "./Credits.ts"
import { Debug, DebugMenu } from "./DebugPanel.ts"
import { Bounds, cityFromEntityId, FeedEntry, groupFeedsForInfo, isFeedRelevant, selectFeedBanner, trackFeedTransitions } from "./feedStatus.ts"
import { DebugStats } from "./map/debug.ts"
import { ConnectionStatus } from "./map/transport.ts"
import { AppRoute } from "./routes.ts"
import { Alert, AlertList, Area, AreaSheet, isInSamePlace, nextStopIndex, SelectionPanel, StopPanel, TripPanel, WarningIcon } from "./SelectionPanel.ts"
import { Sheet, SheetMetrics, SheetState } from "./Sheet.ts"
import { Mode, SelectedVehicle, ShowVehicles } from "./VehicleMap.ts"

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
  ChangedSheet: { metrics: SheetMetrics },
  ChangedStopPanel: { panel: StopPanel },
  ChangedTripPanel: { panel: TripPanel },
  ChangedAlerts: { alerts: Schema.Array(Alert) },
  ChangedFeeds: { feeds: Schema.Array(FeedEntry) },
  ChangedViewport: { bounds: Bounds },
  TickedFeeds: { nowSec: Schema.Number },
  ClickedDismissBanner: { key: Schema.String },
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

const panelCache = new WeakMap<AppRoute, { readonly kind: "stop" | "vehicle" | "trip"; readonly id: string; readonly key: string } | null>()
const panelOf = (route: AppRoute) => {
  if (panelCache.has(route)) return panelCache.get(route)!
  const value = route._tag === "Stop"
    ? { kind: "stop" as const, id: route.params.id, key: AppRoute.print(route) }
    : route._tag === "Vehicle" || route._tag === "VehicleRoute"
    ? { kind: "vehicle" as const, id: route.params.id, key: baseRouteKey(route) }
    : route._tag === "Trip" || route._tag === "TripRoute"
    ? { kind: "trip" as const, id: route.params.id, key: baseRouteKey(route) }
    : null
  panelCache.set(route, value)
  return value
}

const EMPTY_STRINGS: ReadonlyArray<string> = []
const EMPTY_TRIP_SLICES = {
  routeStopIds: EMPTY_STRINGS,
  passedStopIds: EMPTY_STRINGS,
  tripRoute: null as { readonly shape: string; readonly mode: string } | null
}
const tripSlicesCache = new WeakMap<TripPanel, typeof EMPTY_TRIP_SLICES>()
const tripMapSlices = (trip: TripPanel | null) => {
  if (trip?.value == null) return EMPTY_TRIP_SLICES
  const cached = tripSlicesCache.get(trip)
  if (cached !== undefined) return cached
  const stopIds = trip.value.stops.map((stop) => stop.id)
  const nextIndex = nextStopIndex(trip)
  const passedCount = nextIndex === -1 ? stopIds.length : nextIndex
  const slices = {
    routeStopIds: stopIds.slice(passedCount),
    passedStopIds: stopIds.slice(0, passedCount),
    tripRoute: trip.value.shape ? { shape: trip.value.shape, mode: trip.value.mode } : null
  }
  tripSlicesCache.set(trip, slices)
  return slices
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
    try {
      const registrations = await navigator.serviceWorker?.getRegistrations() ?? []
      await Promise.all(registrations.map((registration) => registration.unregister()))
      if (typeof caches !== "undefined") {
        const keys = await caches.keys()
        await Promise.all(keys.map((key) => caches.delete(key)))
      }
    } catch {
    } finally {
      location.reload()
    }
  }))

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

const ConnectionBannerMount = Mount.make(
  "ConnectionBanner",
  {
    args: {
      text: Schema.NullOr(Schema.String),
      detail: Schema.NullOr(Schema.String),
      isWaiting: Schema.Boolean
    }
  },
  (node: HTMLElement, initial, changes) =>
    Effect.gen(function*() {
      const textEl = document.createElement("span")
      textEl.setAttribute("role", "status")
      textEl.setAttribute("aria-live", "polite")
      const detailEl = document.createElement("span")
      detailEl.className = "connection-banner-detail"
      const closeIcon = document.createElementNS("http://www.w3.org/2000/svg", "svg")
      closeIcon.setAttribute("class", "connection-banner-close")
      closeIcon.setAttribute("viewBox", "0 0 12 12")
      closeIcon.setAttribute("fill", "none")
      closeIcon.setAttribute("stroke", "currentColor")
      closeIcon.setAttribute("stroke-width", "1.75")
      closeIcon.setAttribute("stroke-linecap", "round")
      closeIcon.setAttribute("aria-hidden", "true")
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path")
      path.setAttribute("d", "M3 3l6 6M9 3l-6 6")
      closeIcon.append(path)
      node.replaceChildren(textEl, detailEl, closeIcon)

      const apply = (next: {
        readonly text: string | null
        readonly detail: string | null
        readonly isWaiting: boolean
      }) => {
        const isVisible = next.text !== null
        if (isVisible) {
          textEl.textContent = next.text
          detailEl.textContent = next.detail ?? ""
          detailEl.hidden = next.detail === null
        }
        node.classList.toggle("is-visible", isVisible)
        node.classList.toggle("is-waiting", isVisible && next.isWaiting)
        if ("disabled" in node) (node as HTMLButtonElement).disabled = !isVisible
      }

      apply(initial)
      yield* Stream.runForEach(changes, (next) => Effect.sync(() => apply(next))).pipe(Effect.forkScoped)
      return Component.noop
    })
)

const selectedCityOf = (model: {
  readonly route: AppRoute
  readonly tripPanel: TripPanel | null
}): string | null => {
  const panel = panelOf(model.route)
  const trip = model.tripPanel !== null && model.tripPanel.key === panel?.key ? model.tripPanel : null
  const selectedId = model.route._tag === "Stop" ||
      model.route._tag === "Vehicle" ||
      model.route._tag === "VehicleRoute"
    ? model.route.params.id
    : trip?.value?.vehicle ?? null
  return cityFromEntityId(selectedId ?? panel?.id ?? null)
}

const activeBannerOf = (model: {
  readonly route: AppRoute
  readonly tripPanel: TripPanel | null
  readonly connectionStatus: ConnectionStatus
  readonly feeds: ReadonlyArray<FeedEntry>
  readonly viewport: Bounds | null
  readonly modes: ReadonlyArray<Mode>
  readonly fallbackNoticeUntil: Readonly<Record<string, number>>
  readonly dismissedBannerKeys: ReadonlyArray<string>
  readonly feedNowSec: number
}) => {
  const raw = model.connectionStatus === "unsupported"
    ? {
      key: "connection:unsupported",
      text: "Live updates require WebTransport (unsupported in this browser)",
      detail: null,
      hasCountdown: false,
      isWaiting: false
    }
    : model.connectionStatus === "reconnecting"
    ? {
      key: "connection:reconnecting",
      text: "Reconnecting to live feed…",
      detail: null,
      hasCountdown: false,
      isWaiting: true
    }
    : model.connectionStatus === "connected"
    ? selectFeedBanner({
      feeds: model.feeds,
      viewport: model.viewport,
      selectedCity: selectedCityOf(model),
      modes: model.modes,
      fallbackNoticeUntil: model.fallbackNoticeUntil,
      nowSec: model.feedNowSec
    })
    : null
  return raw !== null && !model.dismissedBannerKeys.includes(raw.key) ? raw : null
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
    feeds: Schema.Array(FeedEntry),
    viewport: Schema.NullOr(Bounds),
    seenIssueIds: Schema.Array(Schema.String),
    fallbackNoticeUntil: Schema.Record(Schema.String, Schema.Number),
    dismissedBannerKeys: Schema.Array(Schema.String),
    feedNowSec: Schema.Number,
    isAlertsOpen: Schema.Boolean,
    isInfoOpen: Schema.Boolean,
    isAttributionExpanded: Schema.Boolean,
    digitransitReceivedAt: Schema.NullOr(Schema.Number),
    readAlertIds: Schema.Array(Schema.String),
    locateCount: Schema.Number,
    sheetState: SheetState,
    sheetBottomPadding: Schema.Number,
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
    feeds: [],
    viewport: null,
    seenIssueIds: [],
    fallbackNoticeUntil: {},
    dismissedBannerKeys: [],
    feedNowSec: Math.floor(Date.now() / 1000),
    isAlertsOpen: false,
    isInfoOpen: false,
    isAttributionExpanded: true,
    digitransitReceivedAt: null,
    readAlertIds: storedReadAlertIds(),
    locateCount: 0,
    sheetState: "folded",
    sheetBottomPadding: 0,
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
    ChangedSheet: ($, { metrics }) => $.evolve({ sheetState: metrics.state, sheetBottomPadding: metrics.bottomPadding }),
    ChangedStopPanel: ($, { panel }) => $.evolve({ stopPanel: panel }),
    ChangedTripPanel: ($, { panel }) => {
      const isUnlinkedTrip = $.model.isFocusing &&
        $.model.route._tag === "Trip" &&
        panel.key === panelOf($.model.route)?.key &&
        (panel.value === null || panel.value.vehicle === null)
      return isUnlinkedTrip
        ? $.evolve({ tripPanel: panel, isFocusing: false, focusContextId: null })
        : $.evolve({ tripPanel: panel })
    },
    ChangedAlerts: ($, { alerts }) => {
      const isAlertsOpen = $.model.isAlertsOpen && alerts.length > 0
      const readAlertIds = isAlertsOpen ? withRead($.model.readAlertIds, alerts) : $.model.readAlertIds
      const step = $.evolve({ alerts, isAlertsOpen, readAlertIds })
      return readAlertIds === $.model.readAlertIds ? step : step.run(SaveReadAlerts.make({ ids: readAlertIds }).pipe(Command.asNoop))
    },
    ChangedFeeds: ($, { feeds }) => {
      const nowSec = Math.floor(Date.now() / 1000)
      const { seenIssueIds, fallbackNoticeUntil } = trackFeedTransitions({
        prevFeeds: $.model.feeds,
        nextFeeds: feeds,
        viewport: $.model.viewport,
        selectedCity: selectedCityOf($.model),
        modes: $.model.modes,
        seenIssueIds: $.model.seenIssueIds,
        fallbackNoticeUntil: $.model.fallbackNoticeUntil,
        nowSec
      })
      return $.evolve({ feeds, seenIssueIds, fallbackNoticeUntil, feedNowSec: nowSec })
    },
    ChangedViewport: ($, { bounds }) => {
      const nowSec = Math.floor(Date.now() / 1000)
      const selectedCity = selectedCityOf($.model)
      const seen = new Set($.model.seenIssueIds)
      let isSeenChanged = false
      for (const feed of $.model.feeds) {
        if (
          feed.kind === "vehicles" &&
          (feed.state === "checking" || feed.state === "down") &&
          !seen.has(feed.id) &&
          isFeedRelevant(feed, bounds, selectedCity, $.model.modes)
        ) {
          seen.add(feed.id)
          isSeenChanged = true
        }
      }
      return $.evolve({
        viewport: bounds,
        seenIssueIds: isSeenChanged ? [...seen] : $.model.seenIssueIds,
        feedNowSec: nowSec
      })
    },
    TickedFeeds: ($, { nowSec }) => {
      const nextNotices: Record<string, number> = {}
      let isPruned = false
      for (const [id, until] of Object.entries($.model.fallbackNoticeUntil)) {
        if (until > nowSec) {
          nextNotices[id] = until
        } else {
          isPruned = true
        }
      }
      return $.evolve({
        feedNowSec: nowSec,
        fallbackNoticeUntil: isPruned ? nextNotices : $.model.fallbackNoticeUntil
      })
    },
    ClickedDismissBanner: ($, { key }) =>
      key.length === 0 || $.model.dismissedBannerKeys.includes(key)
        ? $.model
        : $.evolve({ dismissedBannerKeys: (keys) => [...keys, key] }),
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
      isAlertsOpen: false,
      feedNowSec: Math.floor(Date.now() / 1000)
    }).run(LoadMeta.make({}).pipe(Command.map((digitransitReceivedAt) => AppMessage.LoadedMeta({ digitransitReceivedAt })))),
    RequestedCloseInfo: ($) => $.evolve({ isInfoOpen: false }),
    LoadedMeta: ($, { digitransitReceivedAt }) => $.evolve({ digitransitReceivedAt }),
    CollapsedAttribution: ($) => $.model.isAttributionExpanded ? $.evolve({ isAttributionExpanded: false }) : $.model,
    ChangedDebug: ($, { debug }) => $.evolve({ debug }),
    ChangedConnection: ($, { status }) =>
      status === "connected"
        ? $.evolve({
          connectionStatus: status,
          dismissedBannerKeys: (keys) => keys.filter((key) => key !== "connection:reconnecting")
        })
        : $.evolve({ connectionStatus: status }),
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
  subscriptions: ({ model }) => {
    const banner = activeBannerOf(model)
    const hasPendingNotice = Object.values(model.fallbackNoticeUntil).some((until) => until > model.feedNowSec)
    const isInfoCounting = model.isInfoOpen &&
      groupFeedsForInfo(model.feeds, model.feedNowSec).some((row) => row.hasCountdown)
    const isFeedClockActive = hasPendingNotice || (banner !== null && banner.hasCountdown) || isInfoCounting
    return [
      Router.subscription(AppRoute, model.route, (route, location) => AppMessage.ChangedRoute({ route, isHistory: location.action === "pop" })),
      isFeedClockActive && Subscription.make(
        "feed-clock",
        Stream.tick("1 second").pipe(Stream.map(() => AppMessage.TickedFeeds({ nowSec: Math.floor(Date.now() / 1000) })))
      )
    ]
  },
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
    const banner = activeBannerOf(model)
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
          sheetBottomPadding: model.sheetBottomPadding,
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
              case "ChangedFeeds":
                return AppMessage.ChangedFeeds({ feeds: event.feeds })
              case "ChangedViewport":
                return AppMessage.ChangedViewport({ bounds: event.bounds })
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
      h.button
        .class("connection-banner")
        .attrs({
          type: "button",
          "aria-hidden": banner === null ? "true" : "false",
          "aria-label": banner !== null ? `${banner.text}, dismiss` : "Dismiss",
          title: "Dismiss"
        })
        .on("click", AppMessage.ClickedDismissBanner({ key: banner?.key ?? "" }))
        .onMount(
          ConnectionBannerMount({
            text: banner?.text ?? null,
            detail: banner?.detail ?? null,
            isWaiting: banner?.isWaiting ?? false
          })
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
                  popover.popup(h.div).class("info-popover").children(
                    CreditsContent(h, model.digitransitReceivedAt, model.feeds, model.feedNowSec)
                  )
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
            Mount.map((metrics) => AppMessage.ChangedSheet({ metrics }))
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
