// The inbox list, with rows that swipe right for Done and left for
// Unsubscribe. Under a mouse, a row has buttons for the same actions.

import { signal } from "@preact/signals"
import { useRef } from "preact/hooks"
import {
  drag,
  isFlick,
  prefersReducedMotion,
  sleep,
  swallowSwipeClick,
  transitionEnd,
} from "./gesture.ts"
import {
  ACT_LABELS,
  commitAction,
  current,
  listed,
  load,
  loadError,
  openThread,
  refresh,
  threadPath,
  view,
} from "./state.ts"
import { ago, fullTime, Icon, kindInfo, ModePill, Status } from "./parts.tsx"
import type { ThreadRow, UserAct } from "../src/types.ts"

/** Touches this close to the screen edge are left to the browser's gestures */
const SWIPE_EDGE_PX = 22
/** Fraction of the row width past which a swipe acts */
const SWIPE_THRESHOLD = 0.35

/** Rows mid-swipe or animating out; the list holds still while any are */
const busy = signal(0)

/** Whether a click on a link is for the page, not for a new tab or window */
const plainClick = (e: MouseEvent) =>
  e.button === 0 && !(e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)

export function ListView() {
  const v = view.value
  const latest = listed.value
  const rows = useRef(latest)
  if (!busy.value) rows.current = latest
  document.title = v ? `sema · Inbox (${latest.length})` : "sema · Inbox"
  const error = loadError.value || v?.error || v?.filterError
  const status = !v
    ? loadError.value
      ? "Couldn't load the inbox."
      : "Loading inbox…"
    : rows.current.length
      ? null
      : v.syncing
        ? "Syncing inbox…"
        : "Inbox is clear."

  return (
    <>
      <header class="topbar row">
        <h1 class="topbar-title">
          Inbox
          {v && <span class="inbox-count muted">{latest.length}</span>}
        </h1>
        <span class="topbar-spacer"></span>
        {v?.syncing && <span class="sync-note muted nowrap">Syncing…</span>}
        <ModePill mode={v?.mode} />
        <button type="button" class="btn" disabled={v?.syncing} onClick={refresh}>
          Refresh
        </button>
      </header>
      {error && (
        <div class="banner-error row">
          <span>{error}</span>
          <button type="button" class="btn" onClick={() => void load().catch(() => {})}>
            Retry
          </button>
        </div>
      )}
      {v?.failures.map((f) => (
        <div key={f.threadId} class="banner-error row">
          <span>{`Couldn't ${ACT_LABELS[f.kind].verb}: ${f.title} (${f.error})`}</span>
        </div>
      ))}
      {status ? (
        <Status text={status} error={!v && Boolean(loadError.value)} />
      ) : (
        <div class="thread-list">
          {rows.current.map((r) => (
            <Row key={r.id} row={r} highlighted={r.id === current.value} />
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
      // A release has no subscription, so its row only swipes to Done
      dx = Math.max(thread.kind === "Release" ? 0 : -width, Math.min(width, x))
      row.style.transform = `translate3d(${dx}px, 0, 0)`
      wrap.classList.toggle("swiping-right", dx > 0)
      wrap.classList.toggle("swiping-left", dx < 0)
      wrap.classList.toggle("armed", Math.abs(dx) >= width * SWIPE_THRESHOLD)
    },
    async end(d, cancelled) {
      if (d.locked !== "x") return
      wrap.classList.remove("swiping")
      const passed = Math.abs(dx) >= width * SWIPE_THRESHOLD || isFlick(dx, d.vx)
      if (!cancelled && passed) await leave(thread, dx > 0 ? "done" : "unsubscribe")
      else {
        wrap.classList.remove("armed")
        if (!prefersReducedMotion()) {
          wrap.classList.add("settling")
          row.style.transform = "translate3d(0, 0, 0)"
          await transitionEnd(row, 240)
        }
        wrap.classList.remove("settling", "swiping-right", "swiping-left")
        row.style.transform = ""
      }
      busy.value--
    },
  })
}

/** Slide a thread's row out, right for Done and left for Unsubscribe, and
 *  collapse it, then send the act for `thread` as the row showed it */
export async function leave(thread: ThreadRow, act: UserAct) {
  const wrap = document.querySelector(`.row-wrap[data-thread="${CSS.escape(thread.id)}"]`)
  const row = wrap?.querySelector(".thread-row")
  busy.value++
  if (
    wrap instanceof HTMLElement &&
    row instanceof HTMLElement &&
    !prefersReducedMotion()
  ) {
    const right = act === "done"
    wrap.classList.add("committing", "armed", right ? "swiping-right" : "swiping-left")
    row.style.transform = `translate3d(${right ? 100 : -100}%, 0, 0)`
    await sleep(150)
    wrap.style.height = `${wrap.getBoundingClientRect().height}px`
    void wrap.offsetHeight
    wrap.classList.add("collapsing")
    wrap.style.height = "0px"
    wrap.style.borderBottomWidth = "0px"
    await sleep(170)
  }
  busy.value--
  void commitAction(thread, act, false)
}

function Row({ row, highlighted }: { row: ThreadRow; highlighted: boolean }) {
  const k = kindInfo(row)
  return (
    <div class="row-wrap" data-thread={row.id}>
      <div class="swipe-bg swipe-done row muted" aria-hidden="true">
        <span class="swipe-inner row">
          <Icon name="check" />
          <span>Done</span>
        </span>
      </div>
      {row.kind !== "Release" && (
        <div class="swipe-bg swipe-unsub row" aria-hidden="true">
          <span class="swipe-inner row">
            <span>Unsubscribe</span>
            <Icon name="bell-slash" />
          </span>
        </div>
      )}
      <a
        class={highlighted ? "thread-row is-current" : "thread-row"}
        href={threadPath(row.id)}
        onPointerDown={(e) => swipe(e, e.currentTarget, row)}
        onClick={(e) => {
          if (swallowSwipeClick(e) || !plainClick(e)) return
          e.preventDefault()
          openThread(row.id)
        }}
      >
        <span class="row-icon row shrink-0">
          {k.icon && <Icon name={k.icon} color={k.color} title={k.label} />}
        </span>
        <span class="row-main">
          <span class="row-top muted">
            <span class="row-repo truncate" title={row.repo}>
              {row.repo.split("/").at(-1)}
            </span>
            <span class="shrink-0">
              {row.number ? `#${row.number}` : k.kindWord.toLowerCase()}
            </span>
            {k.stateWord && k.stateWord !== "open" && (
              <span class={`row-state shrink-0 state-${k.color}`}>{k.stateWord}</span>
            )}
            <time class="row-time nowrap shrink-0" title={fullTime(row.updatedAt)}>
              {ago(row.updatedAt)}
            </time>
          </span>
          <div class="row-subject">{row.title}</div>
        </span>
      </a>
      <div class="row-actions row">
        {row.kind !== "Release" && (
          <button
            type="button"
            class="btn"
            title="Unsubscribe"
            aria-label="Unsubscribe"
            onClick={() => void leave(row, "unsubscribe")}
          >
            <Icon name="bell-slash" />
          </button>
        )}
        <button
          type="button"
          class="btn"
          title="Done"
          aria-label="Done"
          onClick={() => void leave(row, "done")}
        >
          <Icon name="check" />
        </button>
      </div>
    </div>
  )
}
