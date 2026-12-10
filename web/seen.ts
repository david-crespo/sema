// Seen tracking: a thread's page reports that it is open with the content for
// its sightings up to one that arrived on screen. An item counts as seen once
// its end has been in or above the window for SEEN_DWELL_MS while the page is
// visible, so an item scrolled past counts, at any speed. An item whose end
// was above the window when the page jumped or its content changed, such as
// an item added above the reader, counts only once its end has been in the
// window. Reports are sent in batches and kept until the server acknowledges
// them.

import type { ShownThread } from "../src/types.ts"

const SEEN_DWELL_MS = 500
export const SEEN_BATCH_MS = 1500
export const SEEN_RETRY_MS = 10_000

/** Sends one thread's report, the last sighting to arrive that its page
 *  shows and the keys seen on it, and resolves to the response status */
export type SendSeen = (
  thread: ShownThread,
  items: string[],
  keepalive: boolean,
) => Promise<number>

export class SeenQueue {
  /** Each thread's report: the last sighting to arrive that its page has
   *  shown, and the keys seen */
  readonly pending = new Map<number, { arrived: number; keys: Set<string> }>()
  #timer: ReturnType<typeof setTimeout> | null = null
  #send: SendSeen

  constructor(send: SendSeen) {
    this.#send = send
  }

  /** Queue a report that the thread's page shows its content for when its
   *  sighting `arrived` had arrived last, with `keys` seen */
  add({ id, arrived }: ShownThread, keys: string[] = []) {
    const report = this.pending.get(id) ?? { arrived, keys: new Set() }
    if (arrived > report.arrived) report.arrived = arrived
    for (const key of keys) report.keys.add(key)
    this.pending.set(id, report)
    this.#timer ??= setTimeout(() => this.flush(false), SEEN_BATCH_MS)
  }

  /** Send pending reports, keeping each until the server acknowledges it. An
   *  acknowledgement removes only the keys it was for, and the report once
   *  nothing newer was added to it. A 4xx can never succeed, so it is logged
   *  and dropped, and only a server error or no response is retried. */
  flush(keepalive: boolean) {
    if (this.#timer) clearTimeout(this.#timer)
    this.#timer = null
    for (const [id, report] of this.pending) {
      const { arrived } = report
      const items = [...report.keys]
      this.#send({ id, arrived }, items, keepalive)
        .then((status) => {
          if (status >= 500) throw new Error(`HTTP ${status}`)
          if (status >= 400)
            console.error(
              `The server refused what was seen on thread ${id}: HTTP ${status}`,
            )
          for (const key of items) report.keys.delete(key)
          const done = !report.keys.size && report.arrived === arrived
          if (done && this.pending.get(id) === report) this.pending.delete(id)
        })
        .catch(() => {
          this.#timer ??= setTimeout(() => this.flush(false), SEEN_RETRY_MS)
        })
    }
  }
}

/** How much of the bottom of the window is covered: at phone width, the
 *  action bar */
const covered = () => (window.innerWidth >= 700 ? 0 : 66)

/** Watch the `.item-end[data-seen-key]` markers on a thread's page for the
 *  whole visit and queue each key as seen after its dwell time, and tell
 *  `onSeen`. Returns `scan`, to call each time the content changes with the
 *  element the markers are under and the thread the page shows, `jumped`, to
 *  call after the page jumps past items without showing them, and `stop`,
 *  which stops watching. */
export function watchSeen(
  queue: SeenQueue,
  onSeen: (key: string) => void,
): {
  scan: (root: Element, thread: ShownThread) => void
  jumped: () => void
  stop: () => void
} {
  if (typeof IntersectionObserver === "undefined")
    return { scan: () => {}, jumped: () => {}, stop: () => {} }
  let thread: ShownThread | null = null
  const elements = new Map<string, HTMLElement>()
  const intersecting = new Set<string>()
  const dwell = new Map<string, ReturnType<typeof setTimeout>>()
  const marked = new Set<string>()
  /** The keys of the markers that were above the window, and not yet
   *  counted, when the page jumped or its content changed */
  const skipped = new Set<string>()
  let stopped = false
  const visible = () => document.visibilityState === "visible"

  const schedule = (key: string, el: Element) => {
    if (!visible() || marked.has(key) || dwell.has(key)) return
    const timer = setTimeout(() => {
      dwell.delete(key)
      if (stopped || !visible() || !intersecting.has(key)) return
      marked.add(key)
      intersecting.delete(key)
      passed.unobserve(el)
      onScreen.unobserve(el)
      queue.add(thread!, [key])
      onSeen(key)
    }, SEEN_DWELL_MS)
    dwell.set(key, timer)
  }
  const cancel = (key: string) => {
    intersecting.delete(key)
    clearTimeout(dwell.get(key))
    dwell.delete(key)
  }

  const onEntries: IntersectionObserverCallback = (entries, observer) => {
    for (const entry of entries) {
      const key = entry.target instanceof HTMLElement ? entry.target.dataset.seenKey : null
      if (stopped || !key || marked.has(key) || elements.get(key) !== entry.target) continue
      // An entry that `passed` queued before the marker moved to `onScreen`
      if (observer === passed && skipped.has(key)) continue
      if (entry.isIntersecting) {
        intersecting.add(key)
        schedule(key, entry.target)
      } else cancel(key)
    }
  }
  const bottom = `-${covered()}px 0px`
  /** Has a marker intersect while it is in or above the window. A hidden
   *  marker has no box, so it never intersects. */
  const passed = new IntersectionObserver(onEntries, {
    rootMargin: `1000000px 0px ${bottom}`,
  })
  /** Has a marker intersect only while it is in the window */
  const onScreen = new IntersectionObserver(onEntries, { rootMargin: `0px 0px ${bottom}` })

  // The reader didn't scroll past the items above the window, so for the
  // rest of the visit the end of each must be in the window to count
  const skipAbove = () => {
    for (const [key, el] of elements) {
      if (marked.has(key) || skipped.has(key) || el.getBoundingClientRect().bottom >= 0)
        continue
      skipped.add(key)
      cancel(key)
      passed.unobserve(el)
      onScreen.observe(el)
    }
  }

  const onVisibility = () => {
    if (!visible()) {
      for (const timer of dwell.values()) clearTimeout(timer)
      dwell.clear()
      queue.flush(true)
    } else {
      for (const key of intersecting) {
        const el = elements.get(key)
        if (el) schedule(key, el)
      }
    }
  }
  document.addEventListener("visibilitychange", onVisibility)

  return {
    scan: (root, shown) => {
      thread = shown
      const found = new Map<string, HTMLElement>()
      for (const el of root.querySelectorAll<HTMLElement>(".item-end[data-seen-key]"))
        if (el.dataset.seenKey) found.set(el.dataset.seenKey, el)
      for (const [key, el] of elements) {
        if (found.get(key) === el) continue
        cancel(key)
        passed.unobserve(el)
        onScreen.unobserve(el)
        elements.delete(key)
      }
      for (const [key, el] of found) {
        if (marked.has(key) || elements.has(key)) continue
        elements.set(key, el)
        const observer = skipped.has(key) ? onScreen : passed
        observer.observe(el)
      }
      skipAbove()
    },
    jumped: skipAbove,
    stop: () => {
      stopped = true
      for (const timer of dwell.values()) clearTimeout(timer)
      passed.disconnect()
      onScreen.disconnect()
      document.removeEventListener("visibilitychange", onVisibility)
    },
  }
}
