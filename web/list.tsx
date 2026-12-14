// The inbox and Done lists, under their tabs. An inbox row swipes right for
// Done and left for Unsubscribe. Under a mouse, it has buttons for the same
// actions and a link to the thread on GitHub.

import { signal } from "@preact/signals"
import type { ComponentChildren } from "preact"
import { useEffect, useLayoutEffect, useRef } from "preact/hooks"
import {
  drag,
  isFlick,
  plainClick,
  prefersReducedMotion,
  sleep,
  swallowSwipeClick,
  transitionEnd,
} from "./gesture.ts"
import {
  ACT_LABELS,
  commitAction,
  current,
  dismiss,
  doneError,
  doneList,
  fetchListAhead,
  freshDone,
  listed,
  load,
  loadDone,
  loadError,
  openThread,
  refresh,
  setGone,
  showList,
  view,
} from "./state.ts"
import { fetchAhead } from "./content.ts"
import { applyScroll, LIST_PATHS, list, threadPath, type List } from "./route.ts"
import { Icon, ModePill, RowSummary, Status } from "./parts.tsx"
import type { DoneRow, InboxRow, ThreadRow, UserAct } from "../src/types.ts"

/** Touches this close to the screen edge are left to the browser's gestures */
const SWIPE_EDGE_PX = 22
/** Fraction of the row width past which a swipe acts */
const SWIPE_THRESHOLD = 0.35

/** Rows mid-swipe or animating out; the list holds still while any are */
const busy = signal(0)

export function ListView() {
  const v = view.value
  const done = list.value === "done"
  const latest = listed.value
  const rows = useRef(latest)
  if (!busy.value) rows.current = latest
  document.title = done
    ? "sema · Done"
    : v
      ? `sema · Inbox (${latest.length})`
      : "sema · Inbox"
  const error = loadError.value || v?.error
  const status = !v
    ? loadError.value
      ? "Couldn't load the inbox."
      : "Loading inbox…"
    : rows.current.length || (error && !v.syncedAt)
      ? null
      : v.syncing
        ? "Syncing inbox…"
        : "Inbox is clear."

  return (
    <>
      <header class="topbar row">
        <nav class="tabs row">
          <Tab name="inbox">
            Inbox
            {v && <span class="inbox-count muted">{latest.length}</span>}
          </Tab>
          <Tab name="done">Done</Tab>
        </nav>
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
          <button
            type="button"
            class="btn"
            onClick={loadError.value ? () => void load().catch(() => {}) : refresh}
          >
            Retry
          </button>
        </div>
      )}
      {v?.filterError && (
        <div class="banner-error" role="status">
          Filters are off. Fix {v.filterError}
        </div>
      )}
      {v?.failures.map((f) => (
        <div key={f.threadId} class="banner-error row">
          <span>{`Couldn't ${ACT_LABELS[f.kind].verb}: ${f.title} (${f.error})`}</span>
          <button
            type="button"
            class="btn banner-dismiss"
            title="Dismiss"
            aria-label="Dismiss"
            onClick={() => void dismiss(f.threadId)}
          >
            <Icon name="x" />
          </button>
        </div>
      ))}
      {done ? (
        <DoneList />
      ) : status ? (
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

/** A list's tab: the page's heading when the list is on screen, and a link
 *  to it otherwise */
function Tab({ name, children }: { name: List; children: ComponentChildren }) {
  if (name === list.value) return <h1 class="topbar-title">{children}</h1>
  return (
    <a
      class="topbar-title tab"
      href={LIST_PATHS[name]}
      onPointerEnter={() => void fetchListAhead(name)}
      onFocus={() => void fetchListAhead(name)}
      onClick={(e) => {
        if (!plainClick(e)) return
        e.preventDefault()
        showList(name)
      }}
    >
      {children}
    </a>
  )
}

/** The threads that aren't in the inbox, latest done first, loaded again
 *  whenever the inbox changes */
function DoneList() {
  const d = doneList.value
  const version = view.value?.version
  useEffect(() => void freshDone(), [version])
  useLayoutEffect(() => {
    if (d) applyScroll()
  }, [d])
  const error = doneError.value
  if (!d || (!d.rows.length && error)) {
    return error ? (
      <Status error text={error.message} retry={() => void loadDone(error.more)} />
    ) : (
      <Status text="Loading…" />
    )
  }
  if (!d.rows.length) return <Status text="No threads are done yet." />
  return (
    <div class="thread-list">
      {d.rows.map((r) => (
        <Row key={r.id} row={r} highlighted={r.id === current.value} />
      ))}
      {error ? (
        <div class="banner-error row" role="status">
          <span>{error.message}</span>
          <button type="button" class="btn" onClick={() => void loadDone(error.more)}>
            Retry
          </button>
        </div>
      ) : (
        d.more && (
          <button type="button" class="btn list-more" onClick={() => void loadDone(true)}>
            Show more
          </button>
        )
      )}
    </div>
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
      // A row with nothing to unsubscribe from, such as a release's, only
      // swipes to Done
      dx = Math.max(thread.unsubscribable ? -width : 0, Math.min(width, x))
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
  const wrap = document.querySelector(`.row-wrap[data-thread="${thread.id}"]`)
  const row = wrap?.querySelector(".thread-row")
  busy.value++
  // Its row stays up while `busy`, but the highlight can't go back to it
  setGone(thread.id, thread.arrived)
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

/** A thread's row, which has no actions when the thread is done */
function Row({ row, highlighted }: { row: InboxRow | DoneRow; highlighted: boolean }) {
  const done = "done" in row ? row.done : null
  return (
    <div class="row-wrap" data-thread={row.id}>
      {!done && (
        <div class="swipe-bg swipe-done row muted" aria-hidden="true">
          <span class="swipe-inner row">
            <Icon name="check" />
            <span>Done</span>
          </span>
        </div>
      )}
      {!done && row.unsubscribable && (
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
        onPointerEnter={() => void fetchAhead(row)}
        onFocus={() => void fetchAhead(row)}
        onPointerDown={(e) => !done && swipe(e, e.currentTarget, row)}
        onClick={(e) => {
          if (swallowSwipeClick(e) || !plainClick(e)) return
          e.preventDefault()
          void openThread(row)
        }}
      >
        <RowSummary row={row} />
      </a>
      {!done && (
        <div class="row-actions row">
          <a
            class="btn"
            href={row.url}
            target="_blank"
            rel="noreferrer"
            title="Open on GitHub"
            aria-label="Open on GitHub"
          >
            <Icon name="mark-github" />
          </a>
          {row.unsubscribable && (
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
      )}
    </div>
  )
}
