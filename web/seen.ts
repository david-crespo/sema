// Seen-item tracking: an item counts as seen once its end has been on screen
// for SEEN_DWELL_MS while the page is visible. Keys are sent in batches and
// kept until the server acknowledges them.

const SEEN_DWELL_MS = 1000
export const SEEN_BATCH_MS = 1500
export const SEEN_RETRY_MS = 10_000

/** Sends one thread's keys and resolves to the response status */
export type SendSeen = (
  thread: string,
  items: string[],
  keepalive: boolean,
) => Promise<number>

export class SeenQueue {
  readonly pending = new Map<string, Set<string>>()
  #timer: ReturnType<typeof setTimeout> | null = null
  #send: SendSeen

  constructor(send: SendSeen) {
    this.#send = send
  }

  add(thread: string, key: string) {
    const keys = this.pending.get(thread) ?? new Set()
    this.pending.set(thread, keys.add(key))
    this.#timer ??= setTimeout(() => this.flush(false), SEEN_BATCH_MS)
  }

  /** Send pending keys, keeping each until the server acknowledges it. An
   *  acknowledgement removes only the keys it was for. A 4xx can never
   *  succeed, so only a server error or no response is retried. */
  flush(keepalive: boolean) {
    if (this.#timer) clearTimeout(this.#timer)
    this.#timer = null
    for (const [thread, keys] of this.pending) {
      const items = [...keys]
      this.#send(thread, items, keepalive)
        .then((status) => {
          if (status >= 500) throw new Error(`HTTP ${status}`)
          const left = this.pending.get(thread)
          for (const key of items) left?.delete(key)
          if (left?.size === 0) this.pending.delete(thread)
        })
        .catch(() => {
          this.#timer ??= setTimeout(() => this.flush(false), SEEN_RETRY_MS)
        })
    }
  }
}

/** Watch the `.item-end[data-seen-key]` markers under `root` and queue each
 *  key as seen after its dwell time. Returns a function that stops watching
 *  and flushes the queue. */
export function watchSeen(root: Element, thread: string, queue: SeenQueue): () => void {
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
      queue.add(thread, key)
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
    queue.flush(true)
    for (const timer of dwell.values()) clearTimeout(timer)
    observer.disconnect()
    document.removeEventListener("visibilitychange", onVisibility)
  }
}
