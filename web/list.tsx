// The inbox and Done lists, under their tabs. An inbox row swipes right for
// Done and left for Unsubscribe. Under a mouse, it has buttons for the same
// actions. It has a dot before its time when the thread has activity the user
// hasn't seen, and a pull request's row has a red mark beside its number when
// the newest completed run of a workflow for it failed. A Done row has a badge
// with who marked the thread done and why, and its time is when the thread was
// marked done.

import { signal } from "@preact/signals"
import type { ComponentChildren } from "preact"
import { useEffect, useRef } from "preact/hooks"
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
  showList,
  view,
} from "./state.ts"
import { fetchAhead } from "./content.ts"
import { LIST_PATHS, list, threadPath, type List } from "./route.ts"
import { ago, DoneBadge, fullTime, Icon, kindInfo, ModePill, Status } from "./parts.tsx"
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
  const error = doneError.value
  if (!d) {
    return error ? (
      <Status error text={error} retry={() => void loadDone()} />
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
      {d.more && (
        <button type="button" class="btn list-more" onClick={() => void loadDone(true)}>
          Show more
        </button>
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

/** A red cross beside a pull request's number when the newest completed run
 *  of a workflow for it failed */
function FailedMark({ row }: { row: ThreadRow }) {
  const label = `CI failed: ${row.failedRuns.map((r) => r.name).join(", ")}`
  return (
    <span class="ci-cross shrink-0" role="img" aria-label={label} title={label}>
      ✕
    </span>
  )
}

/** A thread's row. A done thread's row has a badge with who marked it done,
 *  the time of that in place of the thread's latest activity, and no actions. */
function Row({ row, highlighted }: { row: InboxRow | DoneRow; highlighted: boolean }) {
  const k = kindInfo(row)
  const done = "done" in row ? row.done : null
  // A done row's time is when it was marked done, which the list is ordered by
  const at = done?.at ?? row.updatedAt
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
            {row.failedRuns.length > 0 && <FailedMark row={row} />}
            {k.stateWord && k.stateWord !== "open" && (
              <span class={`row-state shrink-0 state-${k.color}`}>{k.stateWord}</span>
            )}
            {"unseen" in row && row.unseen && (
              <span class="row-unseen shrink-0" role="img" aria-label="Unseen activity" />
            )}
            <time class="row-time nowrap shrink-0" title={fullTime(at)}>
              {ago(at)}
            </time>
          </span>
          <div class="row-subject">{row.title}</div>
          {done && <DoneBadge done={done} />}
        </span>
      </a>
      {!done && (
        <div class="row-actions row">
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
