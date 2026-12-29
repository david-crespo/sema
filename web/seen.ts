// Seen tracking for thread timelines.
// Items with text count as seen once their end stays in or above the viewport for
// SEEN_DWELL_MS while visible. Items already above the viewport after a jump or
// live update must enter the viewport to count. Reports batch and retry on 5xx/network errors.

import type { ShownThread } from "../src/types.ts"

const SEEN_DWELL_MS = 500
export const SEEN_BATCH_MS = 1500
export const SEEN_RETRY_MS = 10_000

/** POST one thread's seen report and return the HTTP status code. */
export type SendSeen = (
  thread: ShownThread,
  items: string[],
  keepalive: boolean,
) => Promise<number>

export class SeenQueue {
  /** Queued reports by thread ID: newest `arrived` shown and unacknowledged seen keys. */
  readonly pending = new Map<number, { arrived: number; keys: Set<string> }>()
  #timer: ReturnType<typeof setTimeout> | null = null
  #send: SendSeen

  constructor(send: SendSeen) {
    this.#send = send
  }

  /** Queue an open/seen report for `thread` and schedule a batched flush. */
  add({ id, arrived }: ShownThread, keys: string[] = []) {
    const report = this.pending.get(id) ?? { arrived, keys: new Set() }
    if (arrived > report.arrived) report.arrived = arrived
    for (const key of keys) report.keys.add(key)
    this.pending.set(id, report)
    this.#timer ??= setTimeout(() => this.flush(false), SEEN_BATCH_MS)
  }

  /** Flush pending reports. Retries 5xx and network failures; logs and drops 4xx.
   *  Only removes keys included in the acknowledged request. */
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

/** Bottom viewport inset in pixels (height of the fixed phone action bar). */
const covered = () => (window.innerWidth >= 700 ? 0 : 66)

/** Observe `.item-end[data-seen-key]` markers and report each key after SEEN_DWELL_MS.
 *  Call `scan` after DOM updates, `jumped` after programmatic scrolls, and `stop` on unmount. */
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
  /** Keys above the viewport on jump or content change; must intersect the viewport directly. */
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
      // Ignore entries queued by `passed` before the marker moved to `onScreen`.
      if (observer === passed && skipped.has(key)) continue
      if (entry.isIntersecting) {
        intersecting.add(key)
        schedule(key, entry.target)
      } else cancel(key)
    }
  }
  const bottom = `-${covered()}px 0px`
  /** Matches markers in or above the viewport (hidden markers have no box and never intersect). */
  const passed = new IntersectionObserver(onEntries, {
    rootMargin: `1000000px 0px ${bottom}`,
  })
  /** Matches markers strictly inside the viewport. */
  const onScreen = new IntersectionObserver(onEntries, { rootMargin: `0px 0px ${bottom}` })

  /** Move uncounted markers above the viewport to `onScreen` so jumping past them doesn't mark them seen. */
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
