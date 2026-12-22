import { Command } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Effect } from "effect"
import { type FeedEntry, groupFeedsForInfo, summarizeFeeds } from "./feedStatus.ts"
import { SmoothClose } from "./SelectionPanel.ts"

export const LoadMeta = Command.make("LoadMeta", { args: {} }, () =>
  Effect.tryPromise(async () => {
    const response = await fetch("/api/meta")
    if (!response.ok) return null
    const body: unknown = await response.json()
    if (typeof body !== "object" || body === null || !("digitransitReceivedAt" in body)) return null
    const value = (body as { digitransitReceivedAt: unknown }).digitransitReceivedAt
    return typeof value === "number" && Number.isFinite(value) ? value : null
  }).pipe(Effect.catch(() => Effect.succeed(null))))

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

export const CreditsContent = <M>(
  h: Html.H<M>,
  digitransitReceivedAt: number | null,
  feeds: ReadonlyArray<FeedEntry>,
  nowSec: number
) => {
  const digitransitDate = digitransitReceivedAt !== null
    ? formatCreditTimestamp(new Date(digitransitReceivedAt * 1000))
    : String(new Date().getFullYear())
  const feedRows = groupFeedsForInfo(feeds, nowSec)
  const feedSummary = feedRows.length > 0 ? summarizeFeeds(feedRows) : null
  return h.div.class("info-content").children(
    feedSummary !== null && h.details.class("feed-status-details").children(
      h.summary.class("feed-status-summary").onMount(SmoothClose({})).children(
        h.span.class("feed-status-summary-title").children(
          h.span.class(`feed-status-dot is-${feedSummary.tone}`).attr("aria-hidden", "true"),
          "Live feeds"
        ),
        h.span.class("feed-status-summary-value").children(feedSummary.text)
      ),
      h.div.class("feed-status-body").children(
        h.ul.class("feed-status-list").children(
          ...feedRows.map((row) =>
            h.li.class("feed-status-row").children(
              h.span.class("feed-status-name").children(
                h.span.class(`feed-status-dot is-${row.tone}`).attr("aria-hidden", "true"),
                row.label
              ),
              h.span.class("feed-status-value").children(row.summary)
            )
          )
        )
      )
    ),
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
