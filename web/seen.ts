// Seen tracking: a thread's page reports that it is open with the content for
// a sighting on screen, and an item counts as seen once its end has been on
// screen for SEEN_DWELL_MS while the page is visible. Reports are sent in
// batches and kept until the server acknowledges them.

import type { ShownThread } from "../src/types.ts"

const SEEN_DWELL_MS = 1000
export const SEEN_BATCH_MS = 1500
export const SEEN_RETRY_MS = 10_000

/** Sends one thread's report, the sighting its page shows and the keys seen
 *  on it, and resolves to the response status */
export type SendSeen = (
  thread: ShownThread,
  items: string[],
  keepalive: boolean,
) => Promise<number>

export class SeenQueue {
  /** Each thread's report: the newest sighting its page has shown, and the
   *  keys seen */
  readonly pending = new Map<string, { updatedAt: string; keys: Set<string> }>()
  #timer: ReturnType<typeof setTimeout> | null = null
  #send: SendSeen

  constructor(send: SendSeen) {
    this.#send = send
  }

  /** Queue a report that the thread's page shows its content for the
   *  sighting at `updatedAt`, with `keys` seen */
  add({ id, updatedAt }: ShownThread, keys: string[] = []) {
    const report = this.pending.get(id) ?? { updatedAt, keys: new Set() }
    if (updatedAt > report.updatedAt) report.updatedAt = updatedAt
    for (const key of keys) report.keys.add(key)
    this.pending.set(id, report)
    this.#timer ??= setTimeout(() => this.flush(false), SEEN_BATCH_MS)
  }

  /** Send pending reports, keeping each until the server acknowledges it. An
   *  acknowledgement removes only the keys it was for, and the report once
   *  nothing newer was added to it. A 4xx can never succeed, so only a server
   *  error or no response is retried. */
  flush(keepalive: boolean) {
    if (this.#timer) clearTimeout(this.#timer)
    this.#timer = null
    for (const [id, report] of this.pending) {
      const { updatedAt } = report
      const items = [...report.keys]
      this.#send({ id, updatedAt }, items, keepalive)
        .then((status) => {
          if (status >= 500) throw new Error(`HTTP ${status}`)
          for (const key of items) report.keys.delete(key)
          const done = !report.keys.size && report.updatedAt === updatedAt
          if (done && this.pending.get(id) === report) this.pending.delete(id)
        })
        .catch(() => {
          this.#timer ??= setTimeout(() => this.flush(false), SEEN_RETRY_MS)
        })
    }
  }
}

/** Watch the `.item-end[data-seen-key]` markers under `root` and queue each
 *  key as seen on the `thread` page after its dwell time, and tell `onSeen`.
 *  Returns a function that stops watching. */
export function watchSeen(
  root: Element,
  thread: ShownThread,
  queue: SeenQueue,
  onSeen: (key: string) => void,
): () => void {
  const markers = [...root.querySelectorAll<HTMLElement>(".item-end[data-seen-key]")]
  if (!markers.length || typeof IntersectionObserver === "undefined") return () => {}
  const elements = new Map<string, HTMLElement>()
  const intersecting = new Set<string>()
  const dwell = new Map<string, ReturnType<typeof setTimeout>>()
  const marked = new Set<string>()
  let stopped = false
  const visible = () => document.visibilityState === "visible"

  const schedule = (key: string, el: Element) => {
    if (!visible() || marked.has(key) || dwell.has(key)) return
    const timer = setTimeout(() => {
      dwell.delete(key)
      if (stopped || !visible() || !intersecting.has(key)) return
      marked.add(key)
      intersecting.delete(key)
      observer.unobserve(el)
      queue.add(thread, [key])
      onSeen(key)
    }, SEEN_DWELL_MS)
    dwell.set(key, timer)
  }

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const key =
          entry.target instanceof HTMLElement ? entry.target.dataset.seenKey : null
        if (stopped || !key || marked.has(key)) continue
        if (entry.isIntersecting) {
          intersecting.add(key)
          schedule(key, entry.target)
        } else {
          intersecting.delete(key)
          clearTimeout(dwell.get(key))
          dwell.delete(key)
        }
      }
    },
    { rootMargin: window.innerWidth < 700 ? "0px 0px -66px 0px" : "0px", threshold: 0 },
  )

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
  for (const el of markers) {
    const key = el.dataset.seenKey
    if (!key) continue
    elements.set(key, el)
    observer.observe(el)
  }

  return () => {
    stopped = true
    for (const timer of dwell.values()) clearTimeout(timer)
    observer.disconnect()
    document.removeEventListener("visibilitychange", onVisibility)
  }
}
