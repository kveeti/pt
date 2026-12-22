import { Mount } from "@effect/ui"
import { Effect, Queue, Schema, Stream } from "effect"

const SHEET_GLIDE_MS = 250
const BUMP_MS = 250
const SHEET_HEIGHT_RATIO = 0.5
const FOLDED_SHEET_PADDING = 80

export const SheetState = Schema.Literals(["collapsed", "folded", "open"])
export type SheetState = typeof SheetState.Type

export const SheetMetrics = Schema.Struct({
  state: SheetState,
  bottomPadding: Schema.Number
})
export type SheetMetrics = typeof SheetMetrics.Type

export const Sheet = Mount.makeStream(
  "Sheet",
  { args: { key: Schema.String, isOpening: Schema.Boolean } },
  (sheet: HTMLElement, _args, changes) =>
    Stream.callback<SheetMetrics>(Effect.fnUntraced(function*(queue) {
      let measuredDetents: { min: number; fold: number; half: number; full: number; isCollapsible: boolean } | null = null
      const detents = () => {
        if (measuredDetents !== null) return measuredDetents
        const card = sheet.querySelector<HTMLElement>(".sheet-card")
        const fold = sheet.querySelector<HTMLElement>(".sheet-fold")
        const half = sheet.querySelector<HTMLElement>(".sheet-half")
        if (card === null || fold === null || half === null) return null
        measuredDetents = {
          min: sheet.clientHeight - card.offsetTop,
          fold: fold.offsetTop,
          half: half.offsetTop,
          full: card.offsetTop - parseFloat(getComputedStyle(card).scrollMarginTop),
          isCollapsible: fold.offsetTop > 0
        }
        return measuredDetents
      }

      const isWide = matchMedia("(min-width: 640px)")
      const isReducedMotion = matchMedia("(prefers-reduced-motion: reduce)")
      let visibleHeight = 0
      let frame = 0
      const stop = () => {
        cancelAnimationFrame(frame)
        sheet.style.scrollSnapType = ""
      }
      const glide = (top: number | (() => number), startFrom?: number) => {
        stop()
        const from = startFrom ?? sheet.scrollTop
        const start = performance.now()
        sheet.style.scrollSnapType = "none"
        if (startFrom !== undefined) sheet.scrollTop = from
        const step = (now: number) => {
          const progress = Math.min(1, (now - start) / SHEET_GLIDE_MS)
          const eased = 1 - (1 - progress) ** 3
          const target = typeof top === "number" ? top : top()
          const next = from + (target - from) * eased
          sheet.scrollTop = next
          const points = detents()
          if (points !== null) visibleHeight = points.min + next
          if (progress < 1) frame = requestAnimationFrame(step)
          else stop()
        }
        frame = requestAnimationFrame(step)
      }

      const paddingFor = (nextState: SheetState): number => {
        if (isWide.matches) return 0
        if (nextState === "open") return Math.round(sheet.clientHeight * SHEET_HEIGHT_RATIO)
        const points = detents()
        if (points === null || !Number.isFinite(points.min) || points.min <= 0 || points.min >= sheet.clientHeight) {
          return FOLDED_SHEET_PADDING
        }
        return nextState === "collapsed" ? Math.round(points.min) : Math.round(points.min + points.fold)
      }

      let state: SheetState | null = null
      let reportedPadding = -1
      const reportState = (nextState: SheetState) => {
        const bottomPadding = paddingFor(nextState)
        if (nextState === state && bottomPadding === reportedPadding) return
        state = nextState
        reportedPadding = bottomPadding
        Queue.offerUnsafe(queue, { state, bottomPadding })
      }

      let isFull = false
      let isCollapsed = false
      const setCollapsed = (next: boolean) => {
        if (next === isCollapsed) return
        isCollapsed = next
        sheet.toggleAttribute("data-collapsed", isCollapsed)
      }

      const card = sheet.querySelector<HTMLElement>(".sheet-card")
      let innerTransitions = 0
      const syncCardHeight = () => {
        if (!isWide.matches || card === null) return
        const content = sheet.querySelector<HTMLElement>(".sheet-content")
        if (content !== null) card.style.setProperty("--content-height", `${content.getBoundingClientRect().height}px`)
      }
      const onInnerTransitionStart = (event: TransitionEvent) => {
        if (event.propertyName !== "grid-template-rows" || !isWide.matches) return
        innerTransitions++
        card?.toggleAttribute("data-sync-height", true)
      }
      const onInnerTransitionDone = (event: TransitionEvent) => {
        if (event.propertyName !== "grid-template-rows") return
        innerTransitions = Math.max(0, innerTransitions - 1)
        if (innerTransitions === 0) {
          syncCardHeight()
          card?.removeAttribute("data-sync-height")
        }
      }
      const markFull = () => {
        const points = detents()
        if (points !== null && card !== null && sheet.clientHeight - card.offsetTop !== points.min) return
        const scrollTop = sheet.scrollTop
        if (points !== null) visibleHeight = points.min + scrollTop
        const isFullNow = points !== null && scrollTop >= points.full - 1
        if (isFullNow !== isFull) {
          isFull = isFullNow
          sheet.toggleAttribute("data-full", isFull)
        }
        setCollapsed(points !== null && points.isCollapsible && scrollTop <= points.fold * 0.35)
        if (sheet.style.scrollSnapType === "") {
          if (points === null) reportState("folded")
          else if (points.isCollapsible && scrollTop < points.fold / 2) reportState("collapsed")
          else if (scrollTop < (points.fold + points.half) / 2) reportState("folded")
          else reportState("open")
        }
      }

      const onCardClick = () => {
        if (!isCollapsed) return
        const points = detents()
        if (points === null || !points.isCollapsible) return
        setCollapsed(false)
        reportState("folded")
        glide(() => detents()?.fold ?? points.fold)
      }

      yield* Effect.acquireRelease(
        Effect.sync(() => {
          sheet.addEventListener("touchstart", stop, { passive: true })
          sheet.addEventListener("wheel", stop, { passive: true })
          sheet.addEventListener("scroll", markFull, { passive: true })
          card?.addEventListener("click", onCardClick)
          card?.addEventListener("transitionrun", onInnerTransitionStart)
          card?.addEventListener("transitionend", onInnerTransitionDone)
          card?.addEventListener("transitioncancel", onInnerTransitionDone)
        }),
        () =>
          Effect.sync(() => {
            stop()
            sheet.removeEventListener("touchstart", stop)
            sheet.removeEventListener("wheel", stop)
            sheet.removeEventListener("scroll", markFull)
            card?.removeEventListener("click", onCardClick)
            card?.removeEventListener("transitionrun", onInnerTransitionStart)
            card?.removeEventListener("transitionend", onInnerTransitionDone)
            card?.removeEventListener("transitioncancel", onInnerTransitionDone)
          })
      )

      let isCutFitted = false
      let isAreaFoldFitted = false
      const cutMidRow = () => {
        const isDesktop = isWide.matches
        const isArea = !isDesktop && card?.querySelector(".panel.area") !== null
        if (isCutFitted && (!isArea || isAreaFoldFitted)) return
        const box = isDesktop ? card?.querySelector<HTMLElement>(".panel") : card
        const half = sheet.querySelector<HTMLElement>(".sheet-half")
        const fold = sheet.querySelector<HTMLElement>(".sheet-fold")
        if (box == null || half === null) return
        const listScroll = box.querySelector(".panel-list")?.scrollTop ?? 0
        const boxTop = box.getBoundingClientRect().top - listScroll
        const line = isDesktop ? innerHeight * 0.6 : sheet.clientHeight / 2
        const rows = [...box.querySelectorAll<HTMLElement>(".panel-row")]
          .filter((row) => row.closest("details:not([open]) .panel-earlier-list") === null)
          .map((row) => row.getBoundingClientRect())
        if (isArea && !isCollapsed && fold !== null && !isAreaFoldFitted) {
          const foldRow = rows[Math.min(rows.length, 2) - 1]
          const main = sheet.parentElement
          if (foldRow !== undefined && foldRow.height > 0 && main !== null) {
            isAreaFoldFitted = rows.length >= 2
            const nextFolded = `${Math.ceil(foldRow.bottom - boxTop)}px`
            if (nextFolded !== main.style.getPropertyValue("--area-folded")) {
              const isRestingAtFold = sheet.style.scrollSnapType === "" && Math.abs(sheet.scrollTop - fold.offsetTop) < 2
              main.style.setProperty("--area-folded", nextFolded)
              measuredDetents = null
              if (state !== null) reportState(state)
              if (isRestingAtFold) glide(() => detents()?.fold ?? fold.offsetTop)
            }
          }
        }
        if (isCutFitted) return
        const crossing = rows.find((rect) => rect.height > 0 && rect.bottom - boxTop > line)
        const middle = crossing === undefined ? null : (crossing.top + crossing.bottom) / 2 - boxTop
        isCutFitted = middle !== null
        if (isDesktop) {
          if (middle === null) box.style.removeProperty("--panel-cut")
          else box.style.setProperty("--panel-cut", `${middle}px`)
          return
        }
        const nextTop = middle === null ? "" : `calc(${middle}px - var(--sheet-min))`
        if (nextTop === half.style.top) return
        const isRestingAtHalf = sheet.style.scrollSnapType === "" && Math.abs(sheet.scrollTop - half.offsetTop) < 2
        half.style.top = nextTop
        measuredDetents = null
        if (isRestingAtHalf) glide(() => detents()?.half ?? half.offsetTop)
      }

      const recut = () => {
        measuredDetents = null
        isCutFitted = false
        isAreaFoldFitted = false
        cutMidRow()
        markFull()
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => addEventListener("resize", recut)),
        () => Effect.sync(() => removeEventListener("resize", recut))
      )
      const contentSize = yield* Effect.acquireRelease(
        Effect.sync(() =>
          new ResizeObserver(([entry]) => {
            cutMidRow()
            if (!isWide.matches) return
            const size = entry?.borderBoxSize[0]
            if (size !== undefined) card?.style.setProperty("--content-height", `${size.blockSize}px`)
          })
        ),
        (observer) => Effect.sync(() => observer.disconnect())
      )

      let isFirst = true
      yield* Stream.runForEach(changes, ({ isOpening }) =>
        Effect.sync(() => {
          measuredDetents = null
          isCutFitted = false
          isAreaFoldFitted = false
          innerTransitions = 0
          card?.removeAttribute("data-sync-height")
          const content = sheet.querySelector(".sheet-content")
          contentSize.disconnect()
          if (content !== null) contentSize.observe(content)
          const points = detents()
          if (points === null) return
          const top = isOpening ? points.half : points.fold
          setCollapsed(false)
          reportState(isOpening ? "open" : "folded")
          const from = isFirst ? top : Math.max(0, visibleHeight - points.min)
          const isMoving = !isWide.matches && Math.abs(top - from) > 2
          if (isFirst) {
            sheet.scrollTop = top
            visibleHeight = points.min + top
          } else if (isMoving) {
            glide(isOpening ? () => detents()?.half ?? top : () => detents()?.fold ?? top, from)
          } else if (!isWide.matches) {
            visibleHeight = points.min + sheet.scrollTop
          }
          if (!isFirst && !isReducedMotion.matches && (isWide.matches || !isMoving)) {
            card?.animate([
              { easing: "cubic-bezier(0.37, 0, 0.63, 1)" },
              { ...(isWide.matches ? { scale: 0.98 } : { translate: "0 8px" }), offset: 0.4, easing: "cubic-bezier(0.37, 0, 0.63, 1)" },
              {}
            ], BUMP_MS)
          }
          isFirst = false
        }))
    }))
)
