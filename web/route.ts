// The page's route: which list or thread is on screen, and which tab of a
// pull request's thread, kept in step with the address bar and history, and
// the scroll position a list or a reload returns to.

import { batch, signal } from "@preact/signals"
import { z } from "zod"
import { sleep } from "./gesture.ts"

export type List = "inbox" | "done"
export const LIST_PATHS: Record<List, string> = { inbox: "/", done: "/done" }
/** The list at a path: Done at its path, and the inbox at any other */
const listAt = (path: string): List => (path === LIST_PATHS.done ? "done" : "inbox")

/** The tabs of a pull request's thread page */
export type Tab = "activity" | "files" | "api"

export const threadPath = (id: number, tab: Tab = "activity") =>
  `/thread/${id}${tab === "activity" ? "" : `/${tab}`}`
/** The thread and tab at a path, `/thread/<id>`, `/thread/<id>/files`, or
 *  `/thread/<id>/api`, or null for a list at any other */
function threadAt(path: string): { id: number; tab: Tab } | null {
  const [, id, tab] = /^\/thread\/(\d+)(?:\/(files|api))?$/.exec(path) ?? []
  return id
    ? { id: Number(id), tab: tab === "files" || tab === "api" ? tab : "activity" }
    : null
}

/** What the page keeps in a history entry it adds: how many entries back is
 *  the list the thread was opened from, and whether the entry just before is
 *  the same thread's Activity */
const Entry = z.object({ list: z.number().optional(), activity: z.boolean().optional() })
type Entry = z.infer<typeof Entry>
const entry = () => Entry.catch({}).parse(history.state)

// An old link to a thread, `#thread/<id>`, is replaced by `/thread/<id>`
if (location.hash.startsWith("#thread/")) {
  history.replaceState(null, "", `/${location.hash.slice(1)}`)
}
const start = threadAt(location.pathname)
/** The thread on screen, or null when a list is */
export const threadId = signal(start?.id ?? null)
/** The tab on screen, when the thread is a pull request */
export const threadTab = signal<Tab>(start?.tab ?? "activity")
/** The tabs of the thread on screen, which only a pull request's page has. The
 *  thread view sets them. */
export const tabs = signal<Tab[]>([])
/** The list on screen, or the one the open thread was opened from */
export const list = signal(listAt(location.pathname))

/** Where the page was when it was last in view: its path, its scroll
 *  position, and its list's */
const Left = z.object({ path: z.string(), y: z.number(), listY: z.number() })
const LEFT_KEY = "left"

/** Keep where the page is for the tab's next load, which may be a reload */
export function saveScroll() {
  const listY = threadId.value === null ? scrollY : listScrollY
  const left: z.infer<typeof Left> = { path: location.pathname, y: scrollY, listY }
  sessionStorage.setItem(LEFT_KEY, JSON.stringify(left))
}

/** Where the page was, when this load is a reload of it or a return to it
 *  through history, or else null */
function savedScroll() {
  const [load] = performance.getEntriesByType("navigation")
  if (!load || !("type" in load) || load.type === "navigate") return null
  const left = Left.nullable().parse(JSON.parse(sessionStorage.getItem(LEFT_KEY) ?? "null"))
  return left?.path === location.pathname ? left : null
}

const saved = savedScroll()
/** The list's scroll position when the user last left it */
let listScrollY = saved?.listY ?? 0
/** The scroll position to give the view after a load or a route change, until
 *  applyScroll does */
let pendingScroll = saved?.y ?? null

/** Scroll to where the view starts after a load or a route change, once. The
 *  view calls it when its content is on the page. */
export function applyScroll() {
  if (pendingScroll !== null) scrollTo(0, pendingScroll)
  pendingScroll = null
}

/** While toSibling goes back one entry without showing it, a promise that
 *  settles when it arrives, and the function that settles it */
let goingBack: Promise<void> | null = null
let quietBack: (() => void) | null = null

/** Run `fn`, which reads or moves through history, once any back that
 *  toSibling started has arrived */
const afterBack = (fn: () => void) => void (goingBack ? goingBack.then(fn) : fn())

/** A move through history: show the view for its entry, unless toSibling
 *  went back to it on the way to another */
export function onPopState() {
  if (!quietBack) return onRouteChange()
  quietBack()
  quietBack = goingBack = null
}

/** Show the view for the page's path. Another tab of the same thread keeps
 *  the scroll position. */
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
  // Back from a thread, its list scrolls to where it was
  pendingScroll = nextId === null && nextList === list.value ? listScrollY : 0
  batch(() => {
    threadId.value = nextId
    threadTab.value = next?.tab ?? "activity"
    list.value = nextList
  })
}

/** How long a view stays up for the data of the one replacing it */
const READY_WAIT_MS = 250
/** Counts calls to `go` and route changes. Either one cancels a `go` that is
 *  still waiting for `ready`. */
let going = 0

/** Go to `path`, with `state` in its history entry. With `ready`, the view on
 *  screen stays up until `ready` settles, for up to READY_WAIT_MS, so that
 *  the next view has its data when it appears. */
async function go(
  path: string,
  replace: boolean,
  { ready, state = null }: { ready?: Promise<unknown>; state?: Entry | null } = {},
) {
  const n = ++going
  if (ready) await Promise.race([ready.catch(() => {}), sleep(READY_WAIT_MS)])
  // Only when there is a back to wait for, since without `ready` the route
  // changes at once
  if (goingBack) await goingBack
  if (n !== going) return
  if (replace) history.replaceState(state, "", path)
  else history.pushState(state, "", path)
  onRouteChange()
}

/** Go to a list, waiting up to READY_WAIT_MS for `ready` */
export function toList(name: List, ready?: Promise<unknown>) {
  if (threadId.value === null && list.value === name) return
  void go(LIST_PATHS[name], false, { ready })
}

/** Open a thread from a list, waiting up to READY_WAIT_MS for `ready`. Its
 *  back button then returns to the list. */
export function toThread(id: number, ready?: Promise<unknown>) {
  void go(threadPath(id), false, { ready, state: { list: 1 } })
}

/** Show the list: back in history to it when the thread was opened from it,
 *  or else in place of the thread */
export function goToList(useHistoryBack: boolean) {
  afterBack(() => {
    const back = useHistoryBack ? entry().list : undefined
    if (back) return history.go(-back)
    void go(LIST_PATHS[list.value], true)
  })
}

/** Show another thread of the list in place of the open one, waiting up to
 *  READY_WAIT_MS for `ready`. From another tab, the entry before it, the same
 *  thread's Activity, goes too, so Back returns to where it did before. */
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

/** Show a thread in place of the view on screen */
export function replaceWithThread(id: number) {
  void go(threadPath(id), true)
}

/** Show a tab of the open thread. Another tab is added to history after
 *  Activity, so that back returns to Activity, and one of the others takes the
 *  place of the other. Activity is back in history when the tab on screen was
 *  added after it, and in place of that tab otherwise. */
export function showTab(tab: Tab) {
  const id = threadId.value
  // Once toSibling has started, this thread is on its way out
  if (id === null || tab === threadTab.value || goingBack) return
  const { list, activity } = entry()
  if (threadTab.value === "activity") {
    void go(threadPath(id, tab), false, {
      state: { ...(list && { list: list + 1 }), activity: true },
    })
  } else if (tab === "activity" && activity) history.back()
  else void go(threadPath(id, tab), true, { state: entry() })
}
