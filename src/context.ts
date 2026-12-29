// Shared inbox context: store, rate-limited GitHub reads, viewer login, and UI change notifications.

import { RequestError, type GitHubReads } from "./github.ts"
import type { Me } from "./judge.ts"
import type { Store } from "./store.ts"
import type { Mode } from "./types.ts"

/** Default backoff when GitHub rate-limits a request without Retry-After. */
const RATE_LIMIT_MS = 60_000

/** Run `f` over `items` with at most `n` concurrent workers. */
export async function pool<T>(
  items: T[],
  n: number,
  f: (item: T) => Promise<void>,
): Promise<void> {
  const queue = [...items]
  const worker = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await f(item)
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker))
}

export class Context {
  readonly store: Store
  readonly mode: Mode
  /** Rate-limit-aware GitHub read client. Writes are passed separately to Inbox
   *  and Pulls so read-only modules cannot send mutations. */
  readonly github: GitHubReads
  /** True after close(); blocks further requests and store writes. */
  closed = false
  /** Monotonic counter incremented whenever UI-visible state changes. */
  version = 0
  #waiters = new Set<() => void>()
  #skipRepos: Set<string>
  /** Epoch ms before which no sync or send may start (set on rate limits). */
  notBefore = 0
  #me: Promise<Me> | null = null
  /** Cached result of who(), or null until resolved. */
  viewer: Me | null = null

  constructor(store: Store, github: GitHubReads, skipRepos: readonly string[] = []) {
    this.store = store
    this.mode = store.mode
    this.github = new Proxy(github, {
      get: (client, name) => {
        const member: unknown = Reflect.get(client, name)
        if (typeof member !== "function") return member
        return async (...args: unknown[]) => {
          try {
            return await Reflect.apply(member, client, args)
          } catch (e) {
            this.throttle(e)
            throw e
          }
        }
      },
    })
    this.#skipRepos = new Set(skipRepos.map((r) => r.toLowerCase()))
  }

  /** Throw if the inbox is closed. */
  open() {
    if (this.closed) throw new Error("Inbox is closed")
  }

  /** True if `repo` is in skipRepos (nothing is fetched or sent). */
  skips(repo: string): boolean {
    return this.#skipRepos.has(repo.toLowerCase())
  }

  /** Bump version and wake long-polling waiters. */
  changed() {
    this.version++
    for (const wake of this.#waiters) wake()
  }

  /** Wait for the next change, close(), or `ms` timeout. */
  wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer)
        this.#waiters.delete(wake)
        resolve()
      }
      const timer = setTimeout(wake, ms)
      this.#waiters.add(wake)
    })
  }

  close() {
    this.closed = true
    for (const wake of this.#waiters) wake()
  }

  /** True while requests are paused for a GitHub rate limit. */
  get throttled(): boolean {
    return Date.now() < this.notBefore
  }

  /** Record a rate-limit backoff if `e` is a throttle error; returns true if so. */
  throttle(e: unknown): boolean {
    const { rateLimit } = RequestError.catch({ message: "" }).parse(e)
    if (rateLimit) {
      const wait = Math.max(rateLimit.retryAfterMs ?? RATE_LIMIT_MS, 1000)
      this.notBefore = Math.max(this.notBefore, Date.now() + wait)
    }
    return !!rateLimit
  }

  /** Fetch and cache the authenticated viewer; retries on failure. */
  who(): Promise<Me> {
    return (this.#me ??= this.github
      .viewer()
      .then((user) => {
        // Refresh inbox row dots and news now that the viewer login is known.
        this.viewer = user
        this.changed()
        return user
      })
      .catch((e: Error) => {
        this.#me = null
        throw e
      }))
  }
}
