// The Inbox and Filtered lists, with rows that swipe right for Done and left
// for Unsubscribe.

import { signal } from "@preact/signals"
import { useRef } from "preact/hooks"
import { match } from "ts-pattern"
import {
  drag,
  isFlick,
  prefersReducedMotion,
  sleep,
  swallowSwipeClick,
  transitionEnd,
} from "./gesture.ts"
import { ago, fullTime, kindInfo, partition, shortRepo, type ListMode } from "./logic.ts"
import {
  commitAction,
  gone,
  load,
  loadError,
  openList,
  openThread,
  refresh,
  routePath,
  view,
} from "./state.ts"
import { Icon, ModePill, Status, SwipeIcon } from "./parts.tsx"
import type { ThreadRow } from "../src/types.ts"

/** Touches this close to the screen edge are left to the browser's gestures */
const SWIPE_EDGE_PX = 22
/** Fraction of the row width past which a swipe acts */
const SWIPE_THRESHOLD = 0.35

/** Rows mid-swipe or animating out; the list holds still while any are */
const busy = signal(0)

/** Whether a click on a link is for the page, not for a new tab or window */
const plainClick = (e: MouseEvent) =>
  e.button === 0 && !(e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)

export function ListView({ mode }: { mode: ListMode }) {
  const v = view.value
  const lists = partition(v?.rows ?? [], gone.value)
  const latest = lists[mode]
  const rows = useRef(latest)
  if (!busy.value) rows.current = latest
  document.title = !v
    ? "Inbox"
    : mode === "filtered"
      ? `Filtered (${lists.filtered.length}) · Inbox`
      : `Inbox (${lists.inbox.length})`
  const error = loadError.value || v?.error || v?.filterError
  const status = !v
    ? loadError.value
      ? "Couldn't load the inbox."
      : "Loading inbox…"
    : rows.current.length
      ? null
      : v.syncing
        ? "Syncing inbox…"
        : mode === "filtered"
          ? "No filtered threads."
          : "Inbox is clear."

  const tab = (m: ListMode, label: string) => (
    <a
      class={`view-tab${mode === m ? " active" : ""}`}
      href={routePath({ kind: m })}
      aria-current={mode === m ? "page" : undefined}
      onClick={(e) => {
        if (!plainClick(e)) return
        e.preventDefault()
        openList(m)
      }}
    >
      {label}
      {v && <span class="tab-count">{lists[m].length}</span>}
    </a>
  )

  return (
    <>
      <header class="topbar">
        <nav class="view-tabs" aria-label="Views">
          {tab("inbox", "Inbox")}
          {tab("filtered", "Filtered")}
        </nav>
        <span class="topbar-spacer"></span>
        {v?.syncing && <span class="sync-note">Syncing…</span>}
        <ModePill />
        <button type="button" class="btn" disabled={v?.syncing} onClick={refresh}>
          Refresh
        </button>
      </header>
      {error && (
        <div class="banner-error">
          <span>{error}</span>
          <button type="button" class="btn" onClick={() => void load().catch(() => {})}>
            Retry
          </button>
        </div>
      )}
      {v?.failures.map((f) => (
        <div class="banner-error">
          <span>{`${match(f.github)
            .with("unknown", () => "Outcome unknown")
            .with("failed", () => "Failed")
            .exhaustive()}: ${f.call ?? "call"} on ${f.title}${f.error ? ` (${f.error})` : ""}`}</span>
        </div>
      ))}
      {status ? (
        <Status text={status} error={!v && Boolean(loadError.value)} />
      ) : (
        <div class="thread-list">
          {rows.current.map((r) => (
            <Row key={r.id} row={r} />
          ))}
        </div>
      )}
    </>
  )
}

/** Follow a touch drag on a row: past SWIPE_THRESHOLD of its width, or on a
 *  flick, it slides out and collapses, then the act is sent for `thread` as
 *  the row showed it when the drag began */
function swipe(e: PointerEvent, row: HTMLElement, thread: ThreadRow) {
  const wrap = row.parentElement
  if (!wrap || wrap.classList.contains("committing")) return
  if (e.clientX <= SWIPE_EDGE_PX || e.clientX >= innerWidth - SWIPE_EDGE_PX) return
  const width = wrap.getBoundingClientRect().width || innerWidth
  let dx = 0
  drag(e, wrap, {
    scrollsY: true,
    lock(x, y) {
      if (Math.abs(y) >= Math.abs(x)) return "y"
      busy.value++
      wrap.classList.add("swiping")
      wrap.classList.remove("settling")
      return "x"
    },
    move(_, x) {
      dx = Math.max(-width, Math.min(width, x))
      row.style.transform = `translate3d(${dx}px, 0, 0)`
      wrap.classList.toggle("swiping-right", dx > 0)
      wrap.classList.toggle("swiping-left", dx < 0)
      wrap.classList.toggle("armed", Math.abs(dx) >= width * SWIPE_THRESHOLD)
    },
    async end(d, cancelled) {
      if (d.locked !== "x") return
      wrap.classList.remove("swiping")
      const passed = Math.abs(dx) >= width * SWIPE_THRESHOLD || isFlick(dx, d.vx)
      const act = cancelled || !passed ? null : dx > 0 ? "done" : "unsubscribe"
      const motion = !prefersReducedMotion()
      if (!act) {
        wrap.classList.remove("armed")
        if (motion) {
          wrap.classList.add("settling")
          row.style.transform = "translate3d(0, 0, 0)"
          await transitionEnd(row, 240)
        }
        wrap.classList.remove("settling", "swiping-right", "swiping-left")
        row.style.transform = ""
      } else if (motion) {
        wrap.classList.add("committing", "armed")
        row.style.transform = `translate3d(${dx > 0 ? 100 : -100}%, 0, 0)`
        await sleep(150)
        wrap.style.height = `${wrap.getBoundingClientRect().height}px`
        void wrap.offsetHeight
        wrap.classList.add("collapsing")
        wrap.style.height = "0px"
        wrap.style.borderBottomWidth = "0px"
        await sleep(170)
      }
      busy.value--
      if (act) void commitAction(thread, act, false)
    },
  })
}

function Row({ row }: { row: ThreadRow }) {
  const k = kindInfo(row)
  const rule = row.filteredBy
  return (
    <div class="row-wrap" data-thread={row.id}>
      <div class="swipe-bg swipe-done" aria-hidden="true">
        <span class="swipe-inner">
          <SwipeIcon name="check" />
          <span>Done</span>
        </span>
      </div>
      <div class="swipe-bg swipe-unsub" aria-hidden="true">
        <span class="swipe-inner">
          <span>Unsubscribe</span>
          <SwipeIcon name="bell-slash" />
        </span>
      </div>
      <a
        class="thread-row"
        href={routePath({ kind: "thread", id: row.id })}
        onPointerDown={(e) => swipe(e, e.currentTarget, row)}
        onClick={(e) => {
          if (swallowSwipeClick(e) || !plainClick(e)) return
          e.preventDefault()
          openThread(row.id)
        }}
      >
        <span class="row-icon">
          {k.icon && <Icon name={k.icon} color={k.color} title={k.label} />}
        </span>
        <span class="row-main">
          <span class="row-top">
            <span class="row-repo" title={row.repo}>
              {shortRepo(row.repo)}
            </span>
            <span class="row-num">
              {row.number ? `#${row.number}` : k.kindWord.toLowerCase()}
            </span>
            {k.stateWord && k.stateWord !== "open" && (
              <span class={`row-state state-${k.color}`}>{k.stateWord}</span>
            )}
            <time class="row-time" title={fullTime(row.updatedAt)}>
              {ago(row.updatedAt)}
            </time>
          </span>
          <div class="row-subject">{row.title}</div>
          {rule && (
            <div class="row-rule">
              <span class="rule-badge">{rule.name}</span>
            </div>
          )}
        </span>
      </a>
    </div>
  )
}
