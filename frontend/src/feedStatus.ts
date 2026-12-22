import { Schema } from "effect"

export const FALLBACK_NOTICE_SECONDS = 4

export const Bounds = Schema.Tuple([Schema.Number, Schema.Number, Schema.Number, Schema.Number])
export type Bounds = typeof Bounds.Type

export const FeedKind = Schema.Literals(["vehicles", "tripUpdates", "alerts"])
export type FeedKind = typeof FeedKind.Type

export const FeedState = Schema.Literals(["ok", "idle", "checking", "fallback", "down"])
export type FeedState = typeof FeedState.Type

export const FeedTransport = Schema.Literals(["mqtt", "http"])
export type FeedTransport = typeof FeedTransport.Type

export const FeedEntry = Schema.Struct({
  id: Schema.String,
  city: Schema.String,
  label: Schema.String,
  kind: FeedKind,
  transport: FeedTransport,
  state: FeedState,
  since: Schema.Number,
  nextAt: Schema.optional(Schema.Number),
  bounds: Schema.optional(Bounds)
})
export type FeedEntry = typeof FeedEntry.Type

export interface FeedBanner {
  readonly key: string
  readonly text: string
  readonly detail: string | null
  readonly hasCountdown: boolean
  readonly isWaiting: boolean
}

export interface FeedStatusRow {
  readonly city: string
  readonly label: string
  readonly tone: "ok" | "idle" | "warn" | "down"
  readonly summary: string
  readonly hasCountdown: boolean
}

export interface FeedStatusSummary {
  readonly tone: "ok" | "idle" | "warn" | "down"
  readonly text: string
}

const intersects = (a: Bounds, b: Bounds): boolean =>
  a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1]

export const cityFromEntityId = (id: string | null): string | null => {
  if (id === null) return null
  const sep = id.indexOf(":")
  if (sep <= 0) return null
  const prefix = id.slice(0, sep)
  if (prefix === "place") {
    const rest = id.slice(sep + 1)
    const next = rest.indexOf(":")
    return next > 0 ? rest.slice(0, next) : null
  }
  return prefix
}

export const isFeedRelevant = (
  feed: FeedEntry,
  viewport: Bounds | null,
  selectedCity: string | null,
  modes: ReadonlyArray<string>
): boolean => {
  if (selectedCity !== null && feed.city === selectedCity) return true
  if (feed.city === "digitraffic") return modes.includes("train")
  if (feed.bounds === undefined || viewport === null) return false
  return intersects(feed.bounds, viewport)
}

export const formatRemaining = (nextAt: number | undefined, nowSec: number): string | null => {
  if (nextAt === undefined) return null
  const seconds = Math.max(0, Math.ceil(nextAt - nowSec))
  if (seconds <= 0) return null
  if (seconds < 60) return `${seconds}s`
  const mins = Math.floor(seconds / 60)
  const rem = seconds % 60
  return rem === 0 ? `${mins}m` : `${mins}m ${rem}s`
}

const earliestNextAt = (feeds: ReadonlyArray<FeedEntry>): number | undefined => {
  let earliest: number | undefined
  for (const feed of feeds) {
    if (feed.nextAt !== undefined && (earliest === undefined || feed.nextAt < earliest)) {
      earliest = feed.nextAt
    }
  }
  return earliest
}

const retryDetail = (
  feeds: ReadonlyArray<FeedEntry>,
  nowSec: number
): { readonly detail: string | null; readonly hasCountdown: boolean } => {
  const isAllMqtt = feeds.every((feed) => feed.transport === "mqtt")
  const verb = isAllMqtt ? "reconnecting" : "retrying"
  const earliest = earliestNextAt(feeds)
  if (earliest === undefined) {
    return { detail: null, hasCountdown: false }
  }
  const remaining = formatRemaining(earliest, nowSec)
  if (remaining !== null) {
    return { detail: `${verb} in ${remaining}`, hasCountdown: true }
  }
  return { detail: `${verb}…`, hasCountdown: true }
}

const bannerKey = (category: string, feeds: ReadonlyArray<FeedEntry>): string => {
  if (feeds.length === 1) {
    const feed = feeds[0]!
    return `${feed.id}:${feed.state}:${feed.since}`
  }
  let earliest = feeds[0]!.since
  for (const feed of feeds) {
    if (feed.since < earliest) earliest = feed.since
  }
  return `multi:${category}:${earliest}`
}

export const selectFeedBanner = (params: {
  readonly feeds: ReadonlyArray<FeedEntry>
  readonly viewport: Bounds | null
  readonly selectedCity: string | null
  readonly modes: ReadonlyArray<string>
  readonly fallbackNoticeUntil: Readonly<Record<string, number>>
  readonly nowSec: number
}): FeedBanner | null => {
  const { feeds, viewport, selectedCity, modes, fallbackNoticeUntil, nowSec } = params
  if (feeds.length === 0) return null

  const relevant = feeds.filter((feed) => isFeedRelevant(feed, viewport, selectedCity, modes))
  if (relevant.length === 0) return null

  const downVehicles = relevant.filter((feed) => feed.kind === "vehicles" && feed.state === "down")
  if (downVehicles.length > 0) {
    const text = downVehicles.length === 1
      ? downVehicles[0]!.label === "Trains"
        ? "No live train data"
        : `No live data from ${downVehicles[0]!.label}`
      : "No live data from multiple cities"
    const { detail, hasCountdown } = retryDetail(downVehicles, nowSec)
    return { key: bannerKey("vehicles:down", downVehicles), text, detail, hasCountdown, isWaiting: true }
  }

  const checkingVehicles = relevant.filter((feed) => feed.kind === "vehicles" && feed.state === "checking")
  if (checkingVehicles.length > 0) {
    const text = checkingVehicles.length === 1
      ? `Live data from ${checkingVehicles[0]!.label} stalled`
      : "Live data from multiple cities stalled"
    const nextAt = earliestNextAt(checkingVehicles)
    const remaining = formatRemaining(nextAt, nowSec)
    return {
      key: bannerKey("vehicles:checking", checkingVehicles),
      text,
      detail: remaining !== null ? `checking backup in ${remaining}` : "checking backup…",
      hasCountdown: nextAt !== undefined,
      isWaiting: true
    }
  }

  const activeFallbackNotices = relevant.filter(
    (feed) => feed.kind === "vehicles" && feed.state === "fallback" && (fallbackNoticeUntil[feed.id] ?? 0) > nowSec
  )
  if (activeFallbackNotices.length > 0) {
    const text = activeFallbackNotices.length === 1
      ? `Using backup data for ${activeFallbackNotices[0]!.label}`
      : "Using backup data"
    return {
      key: bannerKey("vehicles:fallback", activeFallbackNotices),
      text,
      detail: null,
      hasCountdown: false,
      isWaiting: false
    }
  }

  const downTripUpdates = relevant.filter((feed) => feed.kind === "tripUpdates" && feed.state === "down")
  const downAlerts = relevant.filter((feed) => feed.kind === "alerts" && feed.state === "down")
  if (downTripUpdates.length > 0 || downAlerts.length > 0) {
    const degraded = [...downTripUpdates, ...downAlerts]
    const cities = new Set(degraded.map((feed) => feed.city))
    let text: string
    if (cities.size === 1 && downTripUpdates.length > 0 && downAlerts.length > 0) {
      const label = downTripUpdates[0]!.label
      text = label === "Trains"
        ? "No live train times or alerts"
        : `No live times or alerts from ${label}`
    } else if (downTripUpdates.length > 0) {
      text = downTripUpdates.length === 1
        ? `No live times from ${downTripUpdates[0]!.label}`
        : "No live times from multiple cities"
    } else if (downAlerts.length === 1) {
      const label = downAlerts[0]!.label
      text = label === "Trains"
        ? "No train alerts"
        : `No alerts from ${label}`
    } else {
      text = "No alerts from multiple cities"
    }
    const activeDegraded = downTripUpdates.length > 0 && downAlerts.length === 0
      ? downTripUpdates
      : downAlerts.length > 0 && downTripUpdates.length === 0
      ? downAlerts
      : degraded
    const { detail, hasCountdown } = retryDetail(activeDegraded, nowSec)
    return { key: bannerKey("degraded", activeDegraded), text, detail, hasCountdown, isWaiting: true }
  }

  return null
}

export const trackFeedTransitions = (params: {
  readonly prevFeeds: ReadonlyArray<FeedEntry>
  readonly nextFeeds: ReadonlyArray<FeedEntry>
  readonly viewport: Bounds | null
  readonly selectedCity: string | null
  readonly modes: ReadonlyArray<string>
  readonly seenIssueIds: ReadonlyArray<string>
  readonly fallbackNoticeUntil: Readonly<Record<string, number>>
  readonly nowSec: number
}): {
  readonly seenIssueIds: Array<string>
  readonly fallbackNoticeUntil: Record<string, number>
} => {
  const prevStateById = new Map(params.prevFeeds.map((feed) => [feed.id, feed.state]))
  const seen = new Set(params.seenIssueIds)
  const notices: Record<string, number> = {}
  for (const [id, until] of Object.entries(params.fallbackNoticeUntil)) {
    if (until > params.nowSec) notices[id] = until
  }

  for (const feed of params.nextFeeds) {
    if (feed.kind !== "vehicles") continue
    const prevState = prevStateById.get(feed.id)
    if (feed.state === "checking" || feed.state === "down") {
      if (isFeedRelevant(feed, params.viewport, params.selectedCity, params.modes)) {
        seen.add(feed.id)
      }
      delete notices[feed.id]
    } else if (feed.state === "fallback") {
      if (prevState !== undefined && prevState !== "fallback" && seen.has(feed.id)) {
        notices[feed.id] = params.nowSec + FALLBACK_NOTICE_SECONDS
        seen.delete(feed.id)
      }
    } else {
      seen.delete(feed.id)
      delete notices[feed.id]
    }
  }

  return { seenIssueIds: [...seen], fallbackNoticeUntil: notices }
}

export const groupFeedsForInfo = (
  feeds: ReadonlyArray<FeedEntry>,
  nowSec: number
): ReadonlyArray<FeedStatusRow> => {
  const byCity = new Map<string, { label: string; entries: Array<FeedEntry> }>()
  for (const feed of feeds) {
    const existing = byCity.get(feed.city)
    if (existing !== undefined) {
      existing.entries.push(feed)
    } else {
      byCity.set(feed.city, { label: feed.label, entries: [feed] })
    }
  }

  const rows: Array<FeedStatusRow> = []
  for (const [city, { label, entries }] of byCity) {
    const vehicles = entries.find((entry) => entry.kind === "vehicles")
    const tripUpdates = entries.find((entry) => entry.kind === "tripUpdates")
    const alerts = entries.find((entry) => entry.kind === "alerts")
    const isTripDown = tripUpdates?.state === "down"
    const isAlertsDown = alerts?.state === "down"

    let tone: "ok" | "idle" | "warn" | "down" = "ok"
    let primary = "Live"
    let hasCountdown = false

    if (vehicles?.state === "down") {
      tone = "down"
      if (vehicles.nextAt === undefined) {
        primary = "Unavailable"
      } else {
        const remaining = formatRemaining(vehicles.nextAt, nowSec)
        const verb = vehicles.transport === "mqtt" ? "Reconnecting" : "Retrying"
        primary = remaining !== null ? `${verb} in ${remaining}` : `${verb}…`
        hasCountdown = true
      }
    } else if (vehicles?.state === "checking") {
      tone = "warn"
      const remaining = formatRemaining(vehicles.nextAt, nowSec)
      primary = remaining !== null ? `Checking backup in ${remaining}` : "Checking backup…"
      hasCountdown = vehicles.nextAt !== undefined
    } else if (vehicles?.state === "fallback") {
      tone = "warn"
      primary = "Backup (HTTP)"
    } else if (vehicles?.state === "idle") {
      tone = "idle"
      primary = "No active vehicles"
    }

    const extras: Array<string> = []
    if (isTripDown) {
      const rem = formatRemaining(tripUpdates.nextAt, nowSec)
      extras.push(rem !== null ? `times down (${rem})` : "times down")
      if (tripUpdates.nextAt !== undefined) hasCountdown = true
    }
    if (isAlertsDown) {
      const rem = formatRemaining(alerts.nextAt, nowSec)
      extras.push(rem !== null ? `alerts down (${rem})` : "alerts down")
      if (alerts.nextAt !== undefined) hasCountdown = true
    }
    if (extras.length > 0 && (tone === "ok" || tone === "idle")) {
      tone = "warn"
    }

    const summary = extras.length > 0 ? `${primary} · ${extras.join(", ")}` : primary
    rows.push({ city, label, tone, summary, hasCountdown })
  }
  return rows
}

export const summarizeFeeds = (rows: ReadonlyArray<FeedStatusRow>): FeedStatusSummary => {
  let downCount = 0
  let backupCount = 0
  let degradedCount = 0
  let okCount = 0
  for (const row of rows) {
    if (row.tone === "down") {
      downCount++
    } else if (row.tone === "warn") {
      if (row.summary === "Backup (HTTP)") backupCount++
      else degradedCount++
    } else if (row.tone === "ok") {
      okCount++
    }
  }
  const parts: Array<string> = []
  if (downCount > 0) parts.push(`${downCount} unavailable`)
  if (degradedCount > 0) parts.push(`${degradedCount} degraded`)
  if (backupCount > 0) parts.push(`${backupCount} backup`)
  if (parts.length > 0) {
    return {
      tone: downCount > 0 ? "down" : "warn",
      text: parts.join(", ")
    }
  }
  return okCount > 0
    ? { tone: "ok", text: "All live" }
    : { tone: "idle", text: "No active vehicles" }
}
