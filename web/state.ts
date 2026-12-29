// Client state: long-polled inbox, Done list, keyboard selection, pending actions, and thread peek.

import { computed, effect, signal } from "@preact/signals"
import { checked, errorText, api, httpError, pageData, serial, HttpError } from "./api.ts"
import { fetchAhead, threadVersion } from "./content.ts"
import {
  goToList,
  list,
  replaceWithThread,
  threadId,
  toList,
  toSibling,
  toThread,
  type List,
} from "./route.ts"
import { SeenQueue } from "./seen.ts"
import { showToast, toast, toastGen } from "./toast.tsx"
import type { DoneView, InboxView, ThreadRow, UserAct } from "../src/types.ts"

export const view = signal<InboxView | null>(null)
export const loadError = signal("")
/** Optimistically hidden thread IDs mapped to the `arrived` value acted on. */
export const gone = signal<ReadonlyMap<number, number>>(new Map())
/** Inbox rows excluding optimistically hidden threads. */
export const listed = computed(() =>
  (view.value?.rows ?? []).filter((r) => !gone.value.has(r.id)),
)
/** Loaded Done list pages, or null before the first fetch. */
export const doneList = signal<DoneView | null>(null)
export const doneError = signal<{ message: string; more: boolean } | null>(null)
/** Keyboard-highlighted thread ID, or null. */
export const current = signal<number | null>(null)

/** Pick the next thread to highlight after `id` leaves: the next surviving neighbor, or the previous one. */
export function successor(before: readonly number[], after: readonly number[], id: number) {
  const i = before.indexOf(id)
  if (i < 0) return null
  const still = new Set(after)
  return (
    before.slice(i + 1).find((x) => still.has(x)) ??
    before.slice(0, i).findLast((x) => still.has(x)) ??
    null
  )
}

export const listRows = computed(() =>
  list.value === "done" ? (doneList.value?.rows ?? []) : listed.value,
)

// Keep keyboard highlight on a surviving neighbor when the highlighted row leaves.
let order: number[] = []
effect(() => {
  const ids = listRows.value.map((r) => r.id)
  const id = current.value
  if (id !== null && !ids.includes(id)) current.value = successor(order, ids, id)
  order = ids
})

// Prefetch the highlighted row so Enter opens it immediately.
effect(() => {
  const row = listRows.value.find((r) => r.id === current.value)
  if (row && threadId.value === null) void fetchAhead(row)
})

/** Target thread ID of an in-flight `j`/`k` step so rapid presses chain from it. */
const stepping = signal<number | null>(null)
/** Active thread ID, preferring an in-flight step target. */
export const openId = computed(() => stepping.value ?? threadId.value)

/** Previous and next rows around the open thread in the active list, or null if not listed. */
export const neighbors = computed(() => {
  const id = openId.value
  const rows = listRows.value
  const i = id === null ? -1 : rows.findIndex((r) => r.id === id)
  return i < 0 ? null : { prev: rows[i - 1] ?? null, next: rows[i + 1] ?? null }
})

/** Navigation direction: 1 for next, -1 for previous. */
export type Direction = 1 | -1
/** Direction of the visible neighbor peek card, or null when hidden. */
export const peek = signal<Direction | null>(null)
/** Auto-hide delay for the neighbor peek card. */
const PEEK_MS = 2000
let peekTimer: ReturnType<typeof setTimeout> | undefined
/** True while the pointer hovers the peek card, pausing auto-hide. */
let peekHeld = false
/** True when the peek card closed by timeout rather than user dismissal. */
export const peekExpired = signal(false)

/** Show the neighbor peek card in direction `by` and reset its hide timer. */
function showPeek(by: Direction) {
  clearTimeout(peekTimer)
  peekExpired.value = false
  peek.value = by
  if (peekHeld) return
  peekTimer = setTimeout(() => {
    peekExpired.value = true
    peek.value = null
  }, PEEK_MS)
}

export function closePeek() {
  clearTimeout(peekTimer)
  peekHeld = false
  peekExpired.value = false
  peek.value = null
}

/** Pause or resume peek auto-hide on pointer hover. */
export function holdPeek(held: boolean) {
  peekHeld = held
  if (peek.value) showPeek(peek.value)
}

effect(() => {
  // Clear stepping state on route change; dismiss peek when returning to a list.
  if (threadId.value === null) closePeek()
  stepping.value = null
})

// Prefetch the peeked neighbor so the second j/k opens it immediately.
effect(() => {
  const by = peek.value
  const n = neighbors.value
  const row = by && n && (by > 0 ? n.next : n.prev)
  if (row) void fetchAhead(row)
})

/** Handle `j`/`k` on a thread page: peek first, then step on repeat press.
 *  Steps immediately at phone width, where neighbors are shown inline at the bottom. */
export function peekOrStep(by: Direction) {
  // Direct-linked threads may not appear in the current list.
  if (!neighbors.value) return
  if (peek.value === by || matchMedia("(max-width: 699px)").matches) step(by)
  else showPeek(by)
}

/** Navigate to the neighbor in direction `by` and sync the list highlight. */
export function step(by: Direction) {
  // Keep the peek card alive even when already at an end of the list.
  if (peek.value) showPeek(peek.value)
  const n = neighbors.value
  const row = n && (by > 0 ? n.next : n.prev)
  if (!row) return
  stepping.value = row.id
  current.value = row.id
  toSibling(row.id, fetchAhead(row))
}

/** Optimistically hide a thread until `arrived` is superseded, or unhide it with null. */
export function setGone(id: number, arrived: number | null) {
  const next = new Map(gone.value)
  if (arrived === null) next.delete(id)
  else next.set(id, arrived)
  gone.value = next
}

export const seenQueue = new SeenQueue(async ({ id, arrived }, items, keepalive) => {
  const json = { thread: id, arrived, items }
  const res = await api.seen.$post({ json }, { init: { keepalive } })
  return res.status
})

/** Prefetch a list before switching to it (no-op for Inbox, which stays live). */
export const fetchListAhead = (name: List) =>
  name === "done" ? freshDone() : Promise.resolve()

/** Navigate to a list, prefetching its rows first. */
export const showList = (name: List) => toList(name, fetchListAhead(name))

/** Navigate to a thread, prefetching its content first. */
export const openThread = (row: ThreadRow) => toThread(row.id, fetchAhead(row))

let reloading = false
/** Reload onto a new frontend build once no toast or undoable action is active.
 *  No-op in development builds. */
function reloadOnNewBuild(build: string | null) {
  const own = document
    .querySelector('script[type="module"][src^="/assets/"]')
    ?.getAttribute("src")
  if (reloading || !build || !own || build === own) return
  reloading = true
  effect(() => {
    if (!toast.value && !heldActions.value.length) location.reload()
  })
}

function apply(next: InboxView) {
  const v = view.value
  if (v && next.boot === v.boot && next.version < v.version) return
  reloadOnNewBuild(next.build)
  view.value = next
  loadError.value = ""
  // Keep threads hidden until dropped from the inbox or updated with a newer sighting.
  const listed = new Map(next.rows.map((r) => [r.id, r.arrived]))
  const kept = [...gone.value].filter(([id, at]) => {
    const now = listed.get(id)
    return now !== undefined && now <= at
  })
  if (kept.length < gone.value.size) gone.value = new Map(kept)
}

/** Hydrate initial inbox state from the server-embedded JSON block, if present. */
export function applyPageView() {
  const page = pageData<InboxView>("inbox-view", (s) => s.InboxView)
  if (page) apply(page)
}

export async function load(since: number | null = null) {
  const query = {
    ...(since !== null && { since: String(since) }),
    // Tell the server this tab is backgrounded so it can use its idle sync interval.
    ...(document.visibilityState !== "visible" && { hidden: "1" }),
  }
  const res = await api.inbox.$get({ query }, { init: { cache: "no-store" } })
  if (!res.ok) throw await httpError(res)
  apply(checked((s) => s.InboxView, await res.json()))
}

/** Long-poll `/api/inbox` for the lifetime of the page. */
export async function watch() {
  // Ignore fetch aborts caused by page navigation or reload.
  let leaving = false
  addEventListener("beforeunload", () => (leaving = true))
  addEventListener("pagehide", () => (leaving = true))
  addEventListener("pageshow", () => (leaving = false))
  // Wake the server on focus or visibility so it syncs if the poll interval has elapsed.
  const sync = () => {
    if (document.visibilityState === "visible") api.sync.$post().catch(() => {})
  }
  document.addEventListener("visibilitychange", sync)
  addEventListener("focus", sync)
  let failures = 0
  for (;;) {
    try {
      // After a failure, request an immediate snapshot instead of long-polling.
      await load(view.value && !failures ? view.value.version : null)
      failures = 0
    } catch (e) {
      // Retry the first failure quietly to absorb transient network blips.
      if (++failures > 1 && !leaving) loadError.value = `Can't reach inbox: ${errorText(e)}`
      await new Promise((r) => setTimeout(r, failures > 1 ? 2000 : 500))
    }
  }
}

const DONE_PAGE = 50

/** Refresh the Done list, or append the next page when `more` is true. */
export async function loadDone(more = false) {
  const shown = doneList.value?.rows ?? []
  const query = more
    ? { before: String(shown.at(-1)?.done.actionId), limit: String(DONE_PAGE) }
    : { limit: String(Math.max(DONE_PAGE, shown.length)) }
  try {
    const res = await api.done.$get({ query }, { init: { cache: "no-store" } })
    if (!res.ok) throw await httpError(res)
    const page = checked((s) => s.DoneView, await res.json())
    doneList.value = more ? { rows: [...shown, ...page.rows], more: page.more } : page
    doneError.value = null
  } catch (e) {
    doneError.value = { message: `Couldn't load done threads: ${errorText(e)}`, more }
  }
}

/** Deduplication handle for the latest Done fetch, keyed by inbox version. */
let doneLoad: { version: number | null; loading: Promise<void> } | null = null

/** Load the Done list if not already loaded or in flight for the current inbox version. */
export function freshDone(): Promise<void> {
  const version = view.value?.version ?? null
  if (doneLoad?.version !== version) {
    const load = { version, loading: loadDone() }
    doneLoad = load
    // Clear failed loads so the next call retries.
    void load.loading.then(() => {
      if (doneError.value && doneLoad === load) doneLoad = null
    })
  }
  return doneLoad.loading
}

export async function refresh() {
  try {
    const res = await serial(() => api.refresh.$post())
    if (!res.ok) throw await httpError(res)
  } catch (e) {
    showToast(`Couldn't refresh: ${errorText(e)}`, { ms: 4000 })
  }
}

/** Dismiss a failed-action error banner across all open tabs. */
export async function dismiss(thread: number) {
  try {
    const res = await serial(() => api.dismiss.$post({ json: { thread } }))
    if (!res.ok) throw await httpError(res)
  } catch (e) {
    showToast(`Couldn't dismiss: ${errorText(e)}`, { ms: 4000 })
  }
}

export const ACT_LABELS: Record<UserAct, { name: string; past: string; verb: string }> = {
  done: { name: "Done", past: "Marked done", verb: "mark done" },
  unsubscribe: { name: "Unsubscribe", past: "Unsubscribed", verb: "unsubscribe" },
}

/** Action held on the server until `deadline`, available for Undo. */
interface HeldAction {
  batch: string
  deadline: number
  shown: ThreadRow
  act: UserAct
}

/** Undoable actions from this tab, newest first. */
const heldActions = signal<HeldAction[]>([])

/** Remove Undo eligibility for `batch`, including on a held toast. */
function forget(batch: string) {
  heldActions.value = heldActions.value.filter((a) => a.batch !== batch)
  const t = toast.peek()
  if (t?.batch === batch) toast.value = { ...t, batch: null }
}

/** Count of pending act/undo requests from this tab. */
let inFlight = 0
async function send<T>(request: () => Promise<T>) {
  inFlight++
  try {
    return await serial(request)
  } finally {
    inFlight--
  }
}

/** Return the newest held action eligible for Undo, or undefined while an act/undo is in flight. */
export const undoable = () =>
  inFlight ? undefined : heldActions.value.find((a) => a.deadline > Date.now())

/** Optimistically hide `shown` and send a Done or Unsubscribe action.
 *  On 409 (newer activity arrived), restores the thread instead. `note` prefixes the toast. */
export async function commitAction(
  shown: ThreadRow,
  act: UserAct,
  fromThread: boolean,
  note?: string,
) {
  const { id, arrived, title } = shown
  const { past, verb } = ACT_LABELS[act]
  const lead = note ? `${note} · ` : ""
  setGone(id, arrived)
  if (fromThread) goToList(false)
  const text = `${lead}${past}: ${title}`
  showToast(text, { ms: 0 })
  const g = toastGen()
  const started = Date.now()
  try {
    const { batch, undoMs } = await send(async () => {
      const res = await api.act.$post({ json: { threads: [{ id, arrived }], act } })
      if (!res.ok) throw await httpError(res)
      return checked((s) => s.Acted, await res.json())
    })
    // Subtract round-trip time plus a 300ms margin so late Undo clicks still arrive in time.
    const deadline = started + undoMs - 300
    const ms = deadline - Date.now()
    if (ms > 0) {
      heldActions.value = [{ batch, deadline, shown, act }, ...heldActions.value]
      setTimeout(() => forget(batch), ms)
    }
    if (toastGen() === g) showToast(text, ms > 0 ? { ms: Math.min(ms, 4000), batch } : {})
  } catch (e) {
    setGone(id, null)
    if (!(e instanceof HttpError && e.status === 409)) {
      showToast(`${lead}Couldn't ${verb}: ${errorText(e)}`, { ms: 5000 })
      return
    }
    // Newer activity arrived; refresh and restore the thread.
    await load().catch(() => {})
    if (fromThread) replaceWithThread(id)
    showToast(`${lead}New activity, not changed: ${title}`, { ms: 5000 })
  }
}

/** Undo the newest held action, if any. */
export async function undo() {
  const action = undoable()
  if (!action) return
  const { batch, shown, act } = action
  showToast("Undoing…", { ms: 0 })
  const g = toastGen()
  try {
    const res = await send(() => api.undo.$post({ json: { batch } }))
    if (res.ok || res.status === 409) forget(batch)
    if (res.status === 409) {
      const sent = view.value?.mode === "simulate" ? "recorded" : "sent to GitHub"
      return showToast(`Too late to undo: already ${sent}`, { ms: 4000 })
    }
    if (!res.ok) throw await httpError(res)
    const { threads } = checked((s) => s.Undone, await res.json())
    for (const id of threads) setGone(id, null)
    await load().catch(() => {})
    if (toastGen() !== g) return
    const redo = () => {
      const row = listed.value.find((r) => r.id === shown.id)
      if (!row || threadVersion(row) !== threadVersion(shown))
        return showToast("Couldn't redo because the thread changed")
      void commitAction(shown, act, false)
    }
    showToast(`Undone · ${ACT_LABELS[act].name} · ${shown.title}`, { redo })
  } catch (e) {
    showToast(`Couldn't undo: ${errorText(e)}`, { ms: 5000 })
  }
}
