// Client-side routing synced with browser history, plus scroll-position restoration.

import { batch, signal } from "@preact/signals"
import { z } from "zod"
import { sleep } from "./gesture.ts"

export type List = "inbox" | "done"
export const LIST_PATHS: Record<List, string> = { inbox: "/", done: "/done" }
const listAt = (path: string): List => (path === LIST_PATHS.done ? "done" : "inbox")

export type Tab = "activity" | "files" | "api"

export const threadPath = (id: number, tab: Tab = "activity") =>
  `/thread/${id}${tab === "activity" ? "" : `/${tab}`}`
/** Parse `/thread/<id>` and optional `/files` or `/api` suffix, or return null for non-thread paths. */
function threadAt(path: string): { id: number; tab: Tab } | null {
  const [, id, tab] = /^\/thread\/(\d+)(?:\/(files|api))?$/.exec(path) ?? []
  return id
    ? { id: Number(id), tab: tab === "files" || tab === "api" ? tab : "activity" }
    : null
}

/** History state tracking how many entries back the origin list is, and whether the previous entry is Activity. */
const Entry = z.object({ list: z.number().optional(), activity: z.boolean().optional() })
type Entry = z.infer<typeof Entry>
const entry = () => Entry.catch({}).parse(history.state)

// Upgrade legacy `#thread/<id>` links to `/thread/<id>`.
if (location.hash.startsWith("#thread/")) {
  history.replaceState(null, "", `/${location.hash.slice(1)}`)
}
const start = threadAt(location.pathname)
/** Active thread ID, or null when viewing a list. */
export const threadId = signal(start?.id ?? null)
/** Active tab on a PR thread page. */
export const threadTab = signal<Tab>(start?.tab ?? "activity")
/** Available tabs for the open thread (non-empty for PRs only; populated by ThreadView). */
export const tabs = signal<Tab[]>([])
/** Active list, or the list the current thread was opened from. */
export const list = signal(listAt(location.pathname))

/** Saved route and scroll positions persisted in sessionStorage across reloads. */
const Left = z.object({ path: z.string(), y: z.number(), listY: z.number() })
const LEFT_KEY = "left"

/** Persist the current path and scroll positions to sessionStorage. */
export function saveScroll() {
  const listY = threadId.value === null ? scrollY : listScrollY
  const left: z.infer<typeof Left> = { path: location.pathname, y: scrollY, listY }
  sessionStorage.setItem(LEFT_KEY, JSON.stringify(left))
}

/** Restore saved scroll positions on reload or back/forward navigation, if the path matches. */
function savedScroll() {
  const [load] = performance.getEntriesByType("navigation")
  if (!load || !("type" in load) || load.type === "navigate") return null
  const left = Left.nullable().parse(JSON.parse(sessionStorage.getItem(LEFT_KEY) ?? "null"))
  return left?.path === location.pathname ? left : null
}

const saved = savedScroll()
/** Scroll offset to restore when returning to the list. */
let listScrollY = saved?.listY ?? 0
/** Scroll offset queued for the next view render; consumed by `applyScroll`. */
let pendingScroll = saved?.y ?? null

/** Apply and clear `pendingScroll`; called by views once their content is mounted. */
export function applyScroll() {
  if (pendingScroll !== null) scrollTo(0, pendingScroll)
  pendingScroll = null
}

/** Coordinates silent history.back() calls used by `toSibling` when leaving a non-Activity tab. */
let goingBack: Promise<void> | null = null
let quietBack: (() => void) | null = null

/** Run `fn` after any in-flight silent `history.back()` completes. */
const afterBack = (fn: () => void) => void (goingBack ? goingBack.then(fn) : fn())

/** Handle browser back/forward, swallowing pops initiated silently by `toSibling`. */
export function onPopState() {
  if (!quietBack) return onRouteChange()
  quietBack()
  quietBack = goingBack = null
}

/** Sync route signals with `location.pathname`, preserving scroll across tabs of the same thread. */
function onRouteChange() {
  going++
  const next = threadAt(location.pathname)
  const nextId = next?.id ?? null
  const nextList = next === null ? listAt(location.pathname) : list.value
  if (nextId === threadId.value && nextList === list.value) {
    threadTab.value = next?.tab ?? "activity"
    return
  }
  if (threadId.value === null) listScrollY = scrollY
  // Returning from a thread restores the list's previous scroll offset.
  pendingScroll = nextId === null && nextList === list.value ? listScrollY : 0
  batch(() => {
    threadId.value = nextId
    threadTab.value = next?.tab ?? "activity"
    list.value = nextList
  })
}

/** Max time to hold the current view while waiting for the next view's data. */
const READY_WAIT_MS = 250
/** Monotonic counter used to cancel superseded async navigations. */
let going = 0

/** Navigate to `path`, optionally holding the current view up to READY_WAIT_MS for `ready` to settle. */
async function go(
  path: string,
  replace: boolean,
  { ready, state = null }: { ready?: Promise<unknown>; state?: Entry | null } = {},
) {
  const n = ++going
  if (ready) await Promise.race([ready.catch(() => {}), sleep(READY_WAIT_MS)])
  // Wait for any silent back navigation before mutating history.
  if (goingBack) await goingBack
  if (n !== going) return
  if (replace) history.replaceState(state, "", path)
  else history.pushState(state, "", path)
  onRouteChange()
}

/** Push a list route, waiting up to READY_WAIT_MS for `ready`. */
export function toList(name: List, ready?: Promise<unknown>) {
  if (threadId.value === null && list.value === name) return
  void go(LIST_PATHS[name], false, { ready })
}

/** Open a thread from a list so Back returns to the list. */
export function toThread(id: number, ready?: Promise<unknown>) {
  void go(threadPath(id), false, { ready, state: { list: 1 } })
}

/** Return to the list via history.back() when possible, or replace the current entry otherwise. */
export function goToList(useHistoryBack: boolean) {
  afterBack(() => {
    const back = useHistoryBack ? entry().list : undefined
    if (back) return history.go(-back)
    void go(LIST_PATHS[list.value], true)
  })
}

/** Replace the open thread with a neighbor, popping any extra tab entry first so Back still hits the list. */
export function toSibling(id: number, ready?: Promise<unknown>) {
  const { list: back, activity } = entry()
  if (activity) {
    goingBack ??= new Promise((resolve) => {
      quietBack = resolve
      history.back()
    })
  }
  const state = back ? { list: activity ? back - 1 : back } : null
  void go(threadPath(id), true, { ready, state })
}

/** Replace the current history entry with a thread route. */
export function replaceWithThread(id: number) {
  void go(threadPath(id), true)
}

/** Switch tabs on the open thread. Non-Activity tabs push once after Activity so Back
 *  returns to Activity, and replace each other when switching between Files and API. */
export function showTab(tab: Tab) {
  const id = threadId.value
  // Ignore tab switches once `toSibling` has started leaving this thread.
  if (id === null || tab === threadTab.value || goingBack) return
  const { list, activity } = entry()
  if (threadTab.value === "activity") {
    void go(threadPath(id, tab), false, {
      state: { ...(list && { list: list + 1 }), activity: true },
    })
  } else if (tab === "activity" && activity) history.back()
  else void go(threadPath(id, tab), true, { state: entry() })
}
