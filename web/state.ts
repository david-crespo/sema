// Page state and the actions that change it: the inbox view from the
// long-poll, the Done list, the highlighted row, threads acted on, and on a
// thread page, the neighbor shown and moving to it.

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
/** Threads acted on that the server may still list, each with the
 *  `arrived` the page acted on */
export const gone = signal<ReadonlyMap<number, number>>(new Map())
/** The threads the list shows: the view's, less those acted on */
export const listed = computed(() =>
  (view.value?.rows ?? []).filter((r) => !gone.value.has(r.id)),
)
/** The Done list as far as it is loaded, or null before it first loads */
export const doneList = signal<DoneView | null>(null)
export const doneError = signal<{ message: string; more: boolean } | null>(null)
/** The thread whose row is highlighted from the keyboard, or null */
export const current = signal<number | null>(null)

/** The thread to highlight when `id` leaves the list, going from the ids
 *  listed `before` to those listed `after`: the next one still listed, or
 *  else the previous one */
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

/** The rows of that list */
export const listRows = computed(() =>
  list.value === "done" ? (doneList.value?.rows ?? []) : listed.value,
)

// When the highlighted thread leaves the list, the highlight moves to its successor
let order: number[] = []
effect(() => {
  const ids = listRows.value.map((r) => r.id)
  const id = current.value
  if (id !== null && !ids.includes(id)) current.value = successor(order, ids, id)
  order = ids
})

// The highlighted thread is the one Enter opens, so its content is fetched
effect(() => {
  const row = listRows.value.find((r) => r.id === current.value)
  if (row && threadId.value === null) void fetchAhead(row)
})

/** The thread a step is on its way to, until the route shows it, so that a
 *  second step taken before then goes on from it */
const stepping = signal<number | null>(null)
/** The open thread, or the one a step is on its way to */
export const openId = computed(() => stepping.value ?? threadId.value)

/** The threads before and after the open one in its list, as the list is
 *  now, or null when the list doesn't have it */
export const neighbors = computed(() => {
  const id = openId.value
  const rows = listRows.value
  const i = id === null ? -1 : rows.findIndex((r) => r.id === id)
  return i < 0 ? null : { prev: rows[i - 1] ?? null, next: rows[i + 1] ?? null }
})

/** After the open thread with 1, before it with -1 */
export type Direction = 1 | -1
/** Which neighbor the thread page shows, after with 1 and before with -1, or
 *  null when it shows neither */
export const peek = signal<Direction | null>(null)
/** How long a neighbor stays shown with no key pressed and no pointer over it */
const PEEK_MS = 2000
let peekTimer: ReturnType<typeof setTimeout> | undefined
/** Whether the pointer is over the neighbor shown, which keeps it up */
let peekHeld = false
/** Whether the neighbor last shown went away by itself and not by a key, a
 *  scroll, or a click */
export const peekExpired = signal(false)

/** Show the neighbor in direction `by` for a full period from now */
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

/** The pointer has come over the neighbor shown, or has left it */
export function holdPeek(held: boolean) {
  peekHeld = held
  if (peek.value) showPeek(peek.value)
}

effect(() => {
  // A step has arrived, and the peek ends with the thread page
  if (threadId.value === null) closePeek()
  stepping.value = null
})

// The thread the peek shows is the one j or k goes to, so its content is fetched
effect(() => {
  const by = peek.value
  const n = neighbors.value
  const row = by && n && (by > 0 ? n.next : n.prev)
  if (row) void fetchAhead(row)
})

/** j or k on a thread page: show the neighbor in that direction, or once it
 *  shows, go to it, leaving its own neighbor in that direction shown. The
 *  neighbor goes away by itself a while after the last of these. At
 *  phone width, where the page has both neighbors at its end, go at once. */
export function peekOrStep(by: Direction) {
  // A thread opened from its address may not be in the list
  if (!neighbors.value) return
  if (peek.value === by || matchMedia("(max-width: 699px)").matches) step(by)
  else showPeek(by)
}

/** Show the neighbor in direction `by`, with its row highlighted for when
 *  the list is back */
export function step(by: Direction) {
  // A neighbor that is shown stays up, whether or not there is one to go to
  if (peek.value) showPeek(peek.value)
  const n = neighbors.value
  const row = n && (by > 0 ? n.next : n.prev)
  if (!row) return
  stepping.value = row.id
  current.value = row.id
  toSibling(row.id, fetchAhead(row))
}

/** Hide a thread until the server drops it at `arrived` or something new
 *  arrives on it, or show it again when `arrived` is null */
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

/** Fetch a list's rows ahead of showing it. Only Done needs a fetch, since the
 *  inbox is kept current. */
export const fetchListAhead = (name: List) =>
  name === "done" ? freshDone() : Promise.resolve()

/** Go to a list. The view on screen stays up briefly while the list's rows
 *  load. */
export const showList = (name: List) => toList(name, fetchListAhead(name))

/** Open a thread from its row. The list stays up briefly while the thread's
 *  content loads. */
export const openThread = (row: ThreadRow) => toThread(row.id, fetchAhead(row))

/** Reload onto a build of the page other than this one once no toast is up
 *  and no action can still be undone. In development the page has no build,
 *  and never reloads. */
let reloading = false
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
  // A thread stays hidden while nothing has arrived on it since the page acted
  // on it. A view without it, or with something new, ends the hiding.
  const listed = new Map(next.rows.map((r) => [r.id, r.arrived]))
  const kept = [...gone.value].filter(([id, at]) => {
    const now = listed.get(id)
    return now !== undefined && now <= at
  })
  if (kept.length < gone.value.size) gone.value = new Map(kept)
}

/** Show the inbox view the server put in the page, if it is there and parses */
export function applyPageView() {
  const page = pageData<InboxView>("inbox-view", (s) => s.InboxView)
  if (page) apply(page)
}

export async function load(since: number | null = null) {
  const query = {
    ...(since !== null && { since: String(since) }),
    // The server syncs less often while no page is in view
    ...(document.visibilityState !== "visible" && { hidden: "1" }),
  }
  const res = await api.inbox.$get({ query }, { init: { cache: "no-store" } })
  if (!res.ok) throw await httpError(res)
  apply(checked((s) => s.InboxView, await res.json()))
}

/** Long-poll the inbox for as long as the page is open */
export async function watch() {
  // A reload or navigation cuts the open request off, which is not an error
  let leaving = false
  addEventListener("beforeunload", () => (leaving = true))
  addEventListener("pagehide", () => (leaving = true))
  addEventListener("pageshow", () => (leaving = false))
  // A page that comes back into view asks for a sync, which the server runs
  // at once unless one ran within GitHub's poll interval. A failure can wait
  // for the next sync.
  const sync = () => {
    if (document.visibilityState === "visible") api.sync.$post().catch(() => {})
  }
  document.addEventListener("visibilitychange", sync)
  addEventListener("focus", sync)
  let failures = 0
  for (;;) {
    try {
      // After a failure, the view comes back at once instead of at the next change
      await load(view.value && !failures ? view.value.version : null)
      failures = 0
    } catch (e) {
      // A single failure is retried quietly: it is usually a network blip
      if (++failures > 1 && !leaving) loadError.value = `Can't reach inbox: ${errorText(e)}`
      await new Promise((r) => setTimeout(r, failures > 1 ? 2000 : 500))
    }
  }
}

const DONE_PAGE = 50

/** Reload the rows the Done list shows, or with `more`, load the next page
 *  after them */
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

/** The Done list's latest load, and the inbox version it was for */
let doneLoad: { version: number | null; loading: Promise<void> } | null = null

/** Load the Done list, unless a load for the inbox's current version is in
 *  flight or has succeeded. The Done list changes only when the inbox does. */
export function freshDone(): Promise<void> {
  const version = view.value?.version ?? null
  if (doneLoad?.version !== version) {
    const load = { version, loading: loadDone() }
    doneLoad = load
    // A load that failed is tried again the next time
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

/** Dismiss a thread's failed-action error on every open page */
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

/** An action the server holds until `deadline`, when the page stops offering
 *  to undo it */
interface HeldAction {
  batch: string
  deadline: number
  shown: ThreadRow
  act: UserAct
}

/** Held actions from this page, newest first */
const heldActions = signal<HeldAction[]>([])

/** Remove Undo for `batch`, even on a toast held up by a finger */
function forget(batch: string) {
  heldActions.value = heldActions.value.filter((a) => a.batch !== batch)
  const t = toast.peek()
  if (t?.batch === batch) toast.value = { ...t, batch: null }
}

/** Acts and undos from this page still waiting for a response */
let inFlight = 0
async function send<T>(request: () => Promise<T>) {
  inFlight++
  try {
    return await serial(request)
  } finally {
    inFlight--
  }
}

/** The action Undo and `z` undo: the newest held one, which is the toast's
 *  while it offers Undo. None while a request is in flight, since `z` then
 *  means the act just taken. */
export const undoable = () =>
  inFlight ? undefined : heldActions.value.find((a) => a.deadline > Date.now())

/** Act on a thread as the page showed it. The server refuses the act when the
 *  thread has changed since `shown`. Each toast starts with `note` when there
 *  is one, such as what came before the act. */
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
    // Offer Undo until the server's deadline, less the round trip and 300 ms
    // for an undo request to arrive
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
    // The thread changed since it was shown: show it again instead of acting
    await load().catch(() => {})
    if (fromThread) replaceWithThread(id)
    showToast(`${lead}New activity, not changed: ${title}`, { ms: 5000 })
  }
}

/** Undo the newest held action, if there is one */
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
