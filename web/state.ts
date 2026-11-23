// Page state and the actions that change it: the inbox view from the
// long-poll, the Done list, the route, threads acted on, and navigation
// between views.

import { batch, computed, effect, signal } from "@preact/signals"
import { checked, errorText, api, httpError, pageData, serial, HttpError } from "./api.ts"
import { fetchAhead } from "./content.ts"
import { sleep } from "./gesture.ts"
import { SeenQueue } from "./seen.ts"
import { hideToast, showToast, toast, toastGen } from "./toast.tsx"
import type { DoneView, InboxView, ThreadRow, UserAct } from "../src/types.ts"

export const view = signal<InboxView | null>(null)
export const loadError = signal("")
/** Threads acted on that the server may still list, each with the
 *  `updatedAt` of the sighting acted on */
export const gone = signal<ReadonlyMap<string, string>>(new Map())
/** The threads the list shows: the view's, less those acted on */
export const listed = computed(() =>
  (view.value?.rows ?? []).filter((r) => !gone.value.has(r.id)),
)
/** The Done list as far as it is loaded, or null before it first loads */
export const doneList = signal<DoneView | null>(null)
export const doneError = signal("")
/** The thread whose row is highlighted from the keyboard, or null */
export const current = signal<string | null>(null)

/** The thread to highlight when `id` leaves the list, going from the ids
 *  listed `before` to those listed `after`: the next one still listed, or
 *  else the previous one */
export function successor(before: readonly string[], after: readonly string[], id: string) {
  const i = before.indexOf(id)
  if (i < 0) return null
  const still = new Set(after)
  return (
    before.slice(i + 1).find((x) => still.has(x)) ??
    before.slice(0, i).findLast((x) => still.has(x)) ??
    null
  )
}

/** The thread at a path, `/thread/<id>`, or null for a list at any other */
function threadAt(path: string) {
  const id = /^\/thread\/([^/]+)$/.exec(path)?.[1]
  return id ? decodeURIComponent(id) : null
}

export type List = "inbox" | "done"
export const LIST_PATHS: Record<List, string> = { inbox: "/", done: "/done" }
/** The list at a path: Done at its path, and the inbox at any other */
const listAt = (path: string): List => (path === LIST_PATHS.done ? "done" : "inbox")

export const threadPath = (id: string) => `/thread/${encodeURIComponent(id)}`

// A link from before paths, `#thread/<id>`, is replaced by its path
if (location.hash.startsWith("#thread/")) {
  history.replaceState(null, "", `/${location.hash.slice(1)}`)
}
/** The thread on screen, or null when a list is */
export const threadId = signal(threadAt(location.pathname))
/** The list on screen, or the one the open thread was opened from */
export const list = signal(listAt(location.pathname))
/** The rows of that list */
export const listRows = computed(() =>
  list.value === "done" ? (doneList.value?.rows ?? []) : listed.value,
)

// When the highlighted thread leaves the list, the highlight moves to its successor
let order: string[] = []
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

interface Nav {
  /** Whether the current thread was opened from the list */
  fromList: boolean
  /** The list's scroll position when the user last left it */
  scrollY: number
  /** Scroll position to restore after the next render */
  pendingScroll: number | null
}
export const nav: Nav = {
  fromList: false,
  scrollY: 0,
  pendingScroll: null,
}

/** Hide a thread until the server drops the sighting at `updatedAt`, or
 *  show it again when `updatedAt` is null */
function setGone(id: string, updatedAt: string | null) {
  const next = new Map(gone.value)
  if (updatedAt === null) next.delete(id)
  else next.set(id, updatedAt)
  gone.value = next
}

export const seenQueue = new SeenQueue(async (thread, items, keepalive) => {
  const res = await api.seen.$post({ json: { thread, items } }, { init: { keepalive } })
  return res.status
})

/** Show the view for the page's path */
export function onRouteChange() {
  opening++
  const next = threadAt(location.pathname)
  const nextList = next === null ? listAt(location.pathname) : list.value
  if (next === threadId.value && nextList === list.value) return
  if (toast.value?.batch === null) hideToast()
  if (threadId.value === null) nav.scrollY = scrollY
  // Back from a thread, its list scrolls to where it was
  nav.pendingScroll = next === null && nextList === list.value ? nav.scrollY : 0
  batch(() => {
    threadId.value = next
    list.value = nextList
  })
}

/** Show a list in place of the view on screen */
export function showList(name: List) {
  if (threadId.value === null && list.value === name) return
  history.pushState(null, "", LIST_PATHS[name])
  onRouteChange()
}

/** How long the list stays up for a thread's content after the thread is opened */
const OPEN_WAIT_MS = 250
/** Counts thread openings and route changes, either of which ends an opening
 *  that is waiting for its content */
let opening = 0

/** Open a thread from its row, so its back button returns to the list. The
 *  list stays up until the thread's content has loaded, for up to
 *  OPEN_WAIT_MS, so that the thread appears whole. */
export async function openThread(row: ThreadRow) {
  const n = ++opening
  await Promise.race([fetchAhead(row), sleep(OPEN_WAIT_MS)])
  if (n !== opening) return
  nav.fromList = true
  history.pushState(null, "", threadPath(row.id))
  onRouteChange()
}

/** Show the list: back in history to it when the thread was opened from it,
 *  or else in place of the thread */
export function goToList(useHistoryBack: boolean) {
  const back = useHistoryBack && nav.fromList
  nav.fromList = false
  if (back) return history.back()
  history.replaceState(null, "", LIST_PATHS[list.value])
  onRouteChange()
}

function apply(next: InboxView) {
  const v = view.value
  if (v && next.boot === v.boot && next.version < v.version) return
  view.value = next
  loadError.value = ""
  // A thread stays hidden while the view still has the sighting acted on, or
  // an older one. A view without it, or with newer activity, ends the hiding.
  const listed = new Map(next.rows.map((r) => [r.id, r.updatedAt]))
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
  const query = since === null ? {} : { since: String(since) }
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
    doneError.value = ""
  } catch (e) {
    doneError.value = `Couldn't load done threads: ${errorText(e)}`
  }
}

export async function refresh() {
  try {
    const res = await serial(() => api.refresh.$post())
    if (!res.ok) throw await httpError(res)
  } catch (e) {
    showToast(`Couldn't refresh: ${errorText(e)}`, { ms: 4000 })
  }
}

export const ACT_LABELS: Record<UserAct, { past: string; verb: string }> = {
  done: { past: "Marked done", verb: "mark done" },
  unsubscribe: { past: "Unsubscribed", verb: "unsubscribe" },
}

/** Act on a thread as the page showed it. The server refuses the act when the
 *  thread has changed since `shown`. */
export async function commitAction(shown: ThreadRow, act: UserAct, fromThread: boolean) {
  const { id, updatedAt, title } = shown
  const { past, verb } = ACT_LABELS[act]
  setGone(id, updatedAt)
  if (fromThread) goToList(false)
  const text = `${past}: ${title}`
  showToast(text, { ms: 0 })
  const g = toastGen()
  const started = Date.now()
  try {
    const res = await serial(() =>
      api.act.$post({ json: { threads: [{ id, updatedAt }], act } }),
    )
    if (!res.ok) throw await httpError(res)
    const { batch, undoMs } = checked((s) => s.Acted, await res.json())
    if (toastGen() !== g) return
    // Offer Undo until the server's deadline, less the round trip and 300 ms
    // for an undo request to arrive
    const ms = undoMs - (Date.now() - started) - 300
    showToast(text, ms > 0 ? { ms, batch } : {})
  } catch (e) {
    setGone(id, null)
    if (!(e instanceof HttpError && e.status === 409)) {
      showToast(`Couldn't ${verb}: ${errorText(e)}`, { ms: 5000 })
      return
    }
    // The thread changed since it was shown: show it again instead of acting
    await load().catch(() => {})
    if (fromThread) {
      history.replaceState(null, "", threadPath(id))
      onRouteChange()
    }
    showToast(`New activity, not changed: ${title}`, { ms: 5000 })
  }
}

export async function undo() {
  const t = toast.value
  if (!t?.batch || Date.now() >= t.deadline) return hideToast()
  const { batch } = t
  showToast("Undoing…", { ms: 0 })
  try {
    const res = await serial(() => api.undo.$post({ json: { batch } }))
    if (res.status === 409) {
      const sent = view.value?.mode === "simulate" ? "recorded" : "sent to GitHub"
      return showToast(`Too late to undo: already ${sent}`, { ms: 4000 })
    }
    if (!res.ok) throw await httpError(res)
    const { threads } = checked((s) => s.Undone, await res.json())
    for (const id of threads) setGone(id, null)
    await load().catch(() => {})
    showToast("Undone", { ms: 2500 })
  } catch (e) {
    showToast(`Couldn't undo: ${errorText(e)}`, { ms: 5000 })
  }
}
