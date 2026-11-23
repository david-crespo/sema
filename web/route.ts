// The page's route: which list or thread is on screen, kept in step with the
// address bar and history, and the scroll position a list returns to.

import { batch, signal } from "@preact/signals"
import { sleep } from "./gesture.ts"

export type List = "inbox" | "done"
export const LIST_PATHS: Record<List, string> = { inbox: "/", done: "/done" }
/** The list at a path: Done at its path, and the inbox at any other */
const listAt = (path: string): List => (path === LIST_PATHS.done ? "done" : "inbox")

export const threadPath = (id: string) => `/thread/${encodeURIComponent(id)}`
/** The thread at a path, `/thread/<id>`, or null for a list at any other */
function threadAt(path: string) {
  const id = /^\/thread\/([^/]+)$/.exec(path)?.[1]
  return id ? decodeURIComponent(id) : null
}

// An old link to a thread, `#thread/<id>`, is replaced by `/thread/<id>`
if (location.hash.startsWith("#thread/")) {
  history.replaceState(null, "", `/${location.hash.slice(1)}`)
}
/** The thread on screen, or null when a list is */
export const threadId = signal(threadAt(location.pathname))
/** The list on screen, or the one the open thread was opened from */
export const list = signal(listAt(location.pathname))

/** Whether the thread on screen was opened from the list, so that history's
 *  previous entry is the list */
let fromList = false
/** The list's scroll position when the user last left it */
let listScrollY = 0
/** The scroll position to give the view after a route change, until
 *  takeScroll takes it */
let pendingScroll: number | null = null

/** The scroll position to give the view after a route change, once */
export function takeScroll() {
  const y = pendingScroll
  pendingScroll = null
  return y
}

/** Show the view for the page's path */
export function onRouteChange() {
  going++
  const next = threadAt(location.pathname)
  const nextList = next === null ? listAt(location.pathname) : list.value
  if (next === threadId.value && nextList === list.value) return
  if (threadId.value === null) listScrollY = scrollY
  // Back from a thread, its list scrolls to where it was
  pendingScroll = next === null && nextList === list.value ? listScrollY : 0
  batch(() => {
    threadId.value = next
    list.value = nextList
  })
}

/** How long a view stays up for the data of the one replacing it */
const READY_WAIT_MS = 250
/** Counts calls to `go` and route changes. Either one cancels a `go` that is
 *  still waiting for `ready`. */
let going = 0

/** Go to `path`. With `ready`, the view on screen stays up until `ready`
 *  settles, for up to READY_WAIT_MS, so that the next view has its data when
 *  it appears. Resolves to false when another `go` or a route change came
 *  first, and the page didn't go. */
async function go(path: string, replace: boolean, ready?: Promise<unknown>) {
  const n = ++going
  if (ready) await Promise.race([ready.catch(() => {}), sleep(READY_WAIT_MS)])
  if (n !== going) return false
  if (replace) history.replaceState(null, "", path)
  else history.pushState(null, "", path)
  onRouteChange()
  return true
}

/** Go to a list, waiting up to READY_WAIT_MS for `ready` */
export function toList(name: List, ready?: Promise<unknown>) {
  if (threadId.value === null && list.value === name) return
  void go(LIST_PATHS[name], false, ready)
}

/** Open a thread from a list, waiting up to READY_WAIT_MS for `ready`. Its
 *  back button then returns to the list. */
export async function toThread(id: string, ready?: Promise<unknown>) {
  if (await go(threadPath(id), false, ready)) fromList = true
}

/** Show the list: back in history to it when the thread was opened from it,
 *  or else in place of the thread */
export function goToList(useHistoryBack: boolean) {
  const back = useHistoryBack && fromList
  fromList = false
  if (back) return history.back()
  void go(LIST_PATHS[list.value], true)
}

/** Show a thread in place of the view on screen */
export function replaceWithThread(id: string) {
  void go(threadPath(id), true)
}
