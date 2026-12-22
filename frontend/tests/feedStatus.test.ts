import assert from "node:assert/strict"
import test from "node:test"
import {
  FALLBACK_NOTICE_SECONDS,
  type Bounds,
  type FeedEntry,
  groupFeedsForInfo,
  selectFeedBanner,
  summarizeFeeds,
  trackFeedTransitions
} from "../src/feedStatus.ts"

const OULU_BOUNDS: Bounds = [25.0, 64.8, 26.0, 65.2]
const HELSINKI_BOUNDS: Bounds = [24.2, 60.0, 25.5, 60.6]
const KUOPIO_BOUNDS: Bounds = [27.3, 62.7, 28.0, 63.1]
const PORI_BOUNDS: Bounds = [21.5, 61.3, 22.1, 61.6]
const FINLAND_VIEW: Bounds = [20.0, 59.8, 30.0, 67.0]
const ALL_MODES = ["bus", "tram", "metro", "train", "ferry"]

const makeFeed = (
  overrides: Partial<FeedEntry> & Pick<FeedEntry, "id" | "city" | "label" | "kind" | "transport">
): FeedEntry => ({
  state: "ok",
  since: 1000,
  ...overrides
})

test("hides fallback banner when app opens with fallback already active", () => {
  const feeds: ReadonlyArray<FeedEntry> = [
    makeFeed({
      id: "oulu:vehicles",
      city: "oulu",
      label: "Oulu",
      kind: "vehicles",
      transport: "http",
      state: "fallback",
      bounds: OULU_BOUNDS
    })
  ]

  const state = trackFeedTransitions({
    prevFeeds: [],
    nextFeeds: feeds,
    viewport: OULU_BOUNDS,
    selectedCity: null,
    modes: ALL_MODES,
    seenIssueIds: [],
    fallbackNoticeUntil: {},
    nowSec: 1010
  })

  assert.deepEqual(state.fallbackNoticeUntil, {})
  assert.equal(
    selectFeedBanner({
      feeds,
      viewport: OULU_BOUNDS,
      selectedCity: null,
      modes: ALL_MODES,
      fallbackNoticeUntil: state.fallbackNoticeUntil,
      nowSec: 1010
    }),
    null
  )
})

test("shows checking countdown then brief backup notice after switching to fallback", () => {
  const checkingFeeds: ReadonlyArray<FeedEntry> = [
    makeFeed({
      id: "oulu:vehicles",
      city: "oulu",
      label: "Oulu",
      kind: "vehicles",
      transport: "http",
      state: "checking",
      nextAt: 1030,
      bounds: OULU_BOUNDS
    })
  ]

  const afterChecking = trackFeedTransitions({
    prevFeeds: [],
    nextFeeds: checkingFeeds,
    viewport: OULU_BOUNDS,
    selectedCity: null,
    modes: ALL_MODES,
    seenIssueIds: [],
    fallbackNoticeUntil: {},
    nowSec: 1020
  })

  assert.deepEqual(
    selectFeedBanner({
      feeds: checkingFeeds,
      viewport: OULU_BOUNDS,
      selectedCity: null,
      modes: ALL_MODES,
      fallbackNoticeUntil: afterChecking.fallbackNoticeUntil,
      nowSec: 1020
    }),
    {
      key: "oulu:vehicles:checking:1000",
      text: "Live data from Oulu stalled",
      detail: "checking backup in 10s",
      hasCountdown: true,
      isWaiting: true
    }
  )

  const fallbackFeeds: ReadonlyArray<FeedEntry> = [
    { ...checkingFeeds[0]!, state: "fallback", nextAt: undefined }
  ]

  const afterFallback = trackFeedTransitions({
    prevFeeds: checkingFeeds,
    nextFeeds: fallbackFeeds,
    viewport: OULU_BOUNDS,
    selectedCity: null,
    modes: ALL_MODES,
    seenIssueIds: afterChecking.seenIssueIds,
    fallbackNoticeUntil: afterChecking.fallbackNoticeUntil,
    nowSec: 1031
  })

  assert.deepEqual(
    selectFeedBanner({
      feeds: fallbackFeeds,
      viewport: OULU_BOUNDS,
      selectedCity: null,
      modes: ALL_MODES,
      fallbackNoticeUntil: afterFallback.fallbackNoticeUntil,
      nowSec: 1032
    }),
    {
      key: "oulu:vehicles:fallback:1000",
      text: "Using backup data for Oulu",
      detail: null,
      hasCountdown: false,
      isWaiting: false
    }
  )

  assert.equal(
    selectFeedBanner({
      feeds: fallbackFeeds,
      viewport: OULU_BOUNDS,
      selectedCity: null,
      modes: ALL_MODES,
      fallbackNoticeUntil: afterFallback.fallbackNoticeUntil,
      nowSec: 1031 + FALLBACK_NOTICE_SECONDS
    }),
    null
  )
})

test("scopes city outages to single city vs multiple feeds and hides in Helsinki", () => {
  const feeds: ReadonlyArray<FeedEntry> = [
    makeFeed({
      id: "kuopio:vehicles",
      city: "kuopio",
      label: "Kuopio",
      kind: "vehicles",
      transport: "mqtt",
      state: "down",
      nextAt: 1018,
      bounds: KUOPIO_BOUNDS
    }),
    makeFeed({
      id: "pori:vehicles",
      city: "pori",
      label: "Pori",
      kind: "vehicles",
      transport: "mqtt",
      state: "down",
      nextAt: 1018,
      bounds: PORI_BOUNDS
    })
  ]

  assert.equal(
    selectFeedBanner({
      feeds,
      viewport: HELSINKI_BOUNDS,
      selectedCity: null,
      modes: ALL_MODES,
      fallbackNoticeUntil: {},
      nowSec: 1000
    }),
    null
  )

  assert.deepEqual(
    selectFeedBanner({
      feeds,
      viewport: KUOPIO_BOUNDS,
      selectedCity: null,
      modes: ALL_MODES,
      fallbackNoticeUntil: {},
      nowSec: 1000
    }),
    {
      key: "kuopio:vehicles:down:1000",
      text: "No live data from Kuopio",
      detail: "reconnecting in 18s",
      hasCountdown: true,
      isWaiting: true
    }
  )

  assert.deepEqual(
    selectFeedBanner({
      feeds,
      viewport: FINLAND_VIEW,
      selectedCity: null,
      modes: ALL_MODES,
      fallbackNoticeUntil: {},
      nowSec: 1000
    }),
    {
      key: "multi:vehicles:down:1000",
      text: "No live data from multiple cities",
      detail: "reconnecting in 18s",
      hasCountdown: true,
      isWaiting: true
    }
  )
})

test("surfaces degraded trip updates and alerts in banner and info rows", () => {
  const feeds: ReadonlyArray<FeedEntry> = [
    makeFeed({
      id: "hsl:vehicles",
      city: "hsl",
      label: "Helsinki",
      kind: "vehicles",
      transport: "mqtt",
      state: "ok",
      bounds: HELSINKI_BOUNDS
    }),
    makeFeed({
      id: "hsl:tripUpdates",
      city: "hsl",
      label: "Helsinki",
      kind: "tripUpdates",
      transport: "mqtt",
      state: "down",
      nextAt: 1005,
      bounds: HELSINKI_BOUNDS
    }),
    makeFeed({
      id: "hsl:alerts",
      city: "hsl",
      label: "Helsinki",
      kind: "alerts",
      transport: "http",
      state: "down",
      nextAt: 1040,
      bounds: HELSINKI_BOUNDS
    })
  ]

  assert.deepEqual(
    selectFeedBanner({
      feeds,
      viewport: HELSINKI_BOUNDS,
      selectedCity: null,
      modes: ALL_MODES,
      fallbackNoticeUntil: {},
      nowSec: 1000
    }),
    {
      key: "multi:degraded:1000",
      text: "No live times or alerts from Helsinki",
      detail: "retrying in 5s",
      hasCountdown: true,
      isWaiting: true
    }
  )

  assert.deepEqual(groupFeedsForInfo(feeds, 1000), [
    {
      city: "hsl",
      label: "Helsinki",
      tone: "warn",
      summary: "Live · times down (5s), alerts down (40s)",
      hasCountdown: true
    }
  ])
})

test("renders idle feeds as no active vehicles without triggering a banner", () => {
  const feeds: ReadonlyArray<FeedEntry> = [
    makeFeed({
      id: "linkki:vehicles",
      city: "linkki",
      label: "Jyväskylä",
      kind: "vehicles",
      transport: "http",
      state: "idle",
      bounds: [25.5, 62.1, 26.0, 62.4]
    })
  ]

  assert.equal(
    selectFeedBanner({
      feeds,
      viewport: FINLAND_VIEW,
      selectedCity: null,
      modes: ALL_MODES,
      fallbackNoticeUntil: {},
      nowSec: 1000
    }),
    null
  )

  assert.deepEqual(groupFeedsForInfo(feeds, 1000), [
    {
      city: "linkki",
      label: "Jyväskylä",
      tone: "idle",
      summary: "No active vehicles",
      hasCountdown: false
    }
  ])

  assert.deepEqual(
    summarizeFeeds([
      { city: "hsl", label: "Helsinki", tone: "ok", summary: "Live", hasCountdown: false },
      { city: "oulu", label: "Oulu", tone: "warn", summary: "Backup (HTTP)", hasCountdown: false },
      { city: "kuopio", label: "Kuopio", tone: "down", summary: "Unavailable", hasCountdown: false },
      { city: "pori", label: "Pori", tone: "down", summary: "Unavailable", hasCountdown: false }
    ]),
    { tone: "down", text: "2 unavailable, 1 backup" }
  )
})
