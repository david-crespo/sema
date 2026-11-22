// Page state and the actions that change it: the inbox view from the
// long-poll, the route, threads acted on, and navigation between views.

import { signal } from "@preact/signals"
import { match } from "ts-pattern"
import { checked, errorText, api, httpError, serial, HttpError } from "./api.ts"
import {
  parseHash,
  sameRoute,
  undoMessage,
  undoWindowMs,
  type ListMode,
  type Route,
} from "./logic.ts"
import { SeenQueue } from "./seen.ts"
import { hideToast, showToast, toast, toastGen } from "./toast.tsx"
import type { InboxView, OpenWhat, ThreadRow, UserAct } from "../src/types.ts"

export const view = signal<InboxView | null>(null)
export const loadError = signal("")
/** Threads acted on that the server may still list, each with the
 *  `updatedAt` of the sighting acted on */
export const gone = signal<ReadonlyMap<string, string>>(new Map())

/** The route at a path: `/thread/<id>`, `/filtered`, or else the inbox */
function routeAt(path: string): Route {
  const id = /^\/thread\/([^/]+)$/.exec(path)?.[1]
  if (id) return { kind: "thread", id: decodeURIComponent(id) }
  return { kind: path === "/filtered" ? "filtered" : "inbox" }
}

export const routePath = (r: Route) =>
  match(r)
    .with({ kind: "thread" }, ({ id }) => `/thread/${encodeURIComponent(id)}`)
    .with({ kind: "filtered" }, () => "/filtered")
    .with({ kind: "inbox" }, () => "/")
    .exhaustive()

// A hash route, `#thread/<id>` or `#filtered`, is replaced by its path
const linked = parseHash(location.hash)
if (linked.kind !== "inbox") history.replaceState(null, "", routePath(linked))
export const route = signal(routeAt(location.pathname))

interface Nav {
  /** The list the user last viewed */
  lastList: ListMode
  /** Whether the current thread was opened from a list */
  fromList: boolean
  scrollY: Record<ListMode, number>
  /** Scroll position to restore after the next render */
  pendingScroll: number | null
  /** The thread whose view was last recorded */
  loggedOpen: string | null
  /** The thread content on screen, which an act from the thread refers to */
  shown: { id: string; updatedAt: string } | null
}
export const nav: Nav = {
  lastList: route.value.kind === "filtered" ? "filtered" : "inbox",
  fromList: false,
  scrollY: { inbox: 0, filtered: 0 },
  pendingScroll: null,
  loggedOpen: null,
  shown: null,
}

export const findRow = (id: string) => view.value?.rows.find((r) => r.id === id) ?? null

/** Hide a thread until the server drops the sighting at `updatedAt`, or
 *  show it again when `updatedAt` is null */
function setGone(id: string, updatedAt: string | null) {
  const next = new Map(gone.value)
  if (updatedAt === null) next.delete(id)
  else next.set(id, updatedAt)
  gone.value = next
}

/** The list a thread view returns to */
export const backList = (row: ThreadRow | null): ListMode =>
  nav.fromList ? nav.lastList : row?.filteredBy ? "filtered" : "inbox"

export const seenQueue = new SeenQueue(async (thread, items, keepalive) => {
  const res = await api.seen.$post({ json: { thread, items } }, { init: { keepalive } })
  return res.status
})

export function recordOpen(thread: string, what: OpenWhat, item: string | null = null) {
  const body = item ? { thread, what, item } : { thread, what }
  // A beacon survives the page unloading for a GitHub link
  if (what === "github" && navigator.sendBeacon) {
    const blob = new Blob([JSON.stringify(body)], { type: "application/json" })
    try {
      if (navigator.sendBeacon(api.opened.$url(), blob)) return
    } catch {}
  }
  void api.opened.$post({ json: body }, { init: { keepalive: true } }).catch(() => {})
}

/** Record a thread view once per visit */
export function noteOpen(id: string) {
  if (nav.loggedOpen === id) return
  nav.loggedOpen = id
  recordOpen(id, "thread")
}

function saveListScroll() {
  const kind = route.value.kind
  if (kind !== "thread") nav.scrollY[kind] = scrollY
}

export function onRouteChange() {
  const next = routeAt(location.pathname)
  if (sameRoute(next, route.value)) return
  nav.loggedOpen = null
  if (toast.value && !toast.value.canUndo) hideToast()
  saveListScroll()
  if (next.kind !== "thread") nav.lastList = next.kind
  nav.pendingScroll = next.kind === "thread" ? 0 : nav.scrollY[next.kind]
  route.value = next
}

/** Show a route in a new history entry */
function push(next: Route) {
  history.pushState(null, "", routePath(next))
  onRouteChange()
}

/** Switch lists from a tab, keeping the history entry */
export function openList(mode: ListMode) {
  if (mode !== route.value.kind) push({ kind: mode })
}

/** Open a thread from a row, so its back button returns to the list */
export function openThread(id: string) {
  nav.fromList = true
  push({ kind: "thread", id })
}

export function goToList(useHistoryBack: boolean, target?: ListMode) {
  nav.loggedOpen = null
  if (useHistoryBack && nav.fromList) {
    nav.fromList = false
    history.back()
    return
  }
  const r = route.value
  const mode = target ?? backList(r.kind === "thread" ? findRow(r.id) : null)
  nav.fromList = false
  nav.lastList = mode
  history.replaceState(null, "", routePath({ kind: mode }))
  nav.pendingScroll = nav.scrollY[mode]
  route.value = { kind: mode }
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
  const text = document.getElementById("inbox-view")?.textContent
  if (!text) return
  try {
    apply(checked((s) => s.InboxView, JSON.parse(text)))
  } catch {}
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

export async function refresh() {
  try {
    const res = await serial(() => api.refresh.$post())
    if (!res.ok) throw await httpError(res)
  } catch (e) {
    showToast(`Couldn't refresh: ${errorText(e)}`, { ms: 4000 })
  }
}

const ACT_LABELS: Record<UserAct, { past: string; verb: string }> = {
  done: { past: "Marked done", verb: "mark done" },
  unsubscribe: { past: "Unsubscribed", verb: "unsubscribe" },
}

export async function commitAction(id: string, act: UserAct, fromThread: boolean) {
  const row = findRow(id)
  const shown = fromThread && nav.shown?.id === id ? nav.shown : row
  if (!shown) return
  const { past, verb } = ACT_LABELS[act]
  setGone(id, shown.updatedAt)
  if (fromThread) goToList(false, backList(row))
  const text = row ? `${past}: ${row.title}` : past
  showToast(text, { ms: 0 })
  const g = toastGen()
  const started = Date.now()
  try {
    const res = await serial(() =>
      api.act.$post({ json: { threads: [{ id, updatedAt: shown.updatedAt }], act } }),
    )
    if (!res.ok) throw await httpError(res)
    const { batch, undoMs } = checked((s) => s.Acted, await res.json())
    if (toastGen() !== g) return
    const ms = undoWindowMs(undoMs, Date.now() - started)
    showToast(text, ms > 0 ? { canUndo: true, ms, batch } : {})
  } catch (e) {
    setGone(id, null)
    if (!(e instanceof HttpError && e.status === 409)) {
      showToast(`Couldn't ${verb}: ${errorText(e)}`, { ms: 5000 })
      return
    }
    // The thread changed since it was shown: show it again instead of acting
    await load().catch(() => {})
    if (fromThread) {
      history.replaceState(null, "", routePath({ kind: "thread", id }))
      onRouteChange()
    }
    showToast(`New activity, not changed: ${row?.title ?? "thread"}`, { ms: 5000 })
  }
}

export async function undo() {
  const t = toast.value
  if (!t?.batch || Date.now() >= t.deadline) return hideToast()
  const { batch } = t
  showToast("Undoing…", { ms: 0 })
  try {
    const res = await serial(() => api.undo.$post({ json: { batch } }))
    if (!res.ok) throw await httpError(res)
    const { threads } = checked((s) => s.Undone, await res.json())
    for (const thread of threads) setGone(thread.id, null)
    await load().catch(() => {})
    showToast(undoMessage(threads, view.value?.mode), { ms: 2500 })
  } catch (e) {
    showToast(`Couldn't undo: ${errorText(e)}`, { ms: 5000 })
  }
}
