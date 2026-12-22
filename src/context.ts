// What the parts of the inbox share: the store, GitHub's reads, the repos
// to skip, the viewer, the throttle that holds every request back until
// GitHub's retry time, and the count of changes that the pages wait on.

import { RequestError, type GitHubReads } from "./github.ts"
import type { Me } from "./judge.ts"
import type { Store } from "./store.ts"
import type { Mode } from "./types.ts"

/** How long a throttle holds requests back when GitHub gives no retry time */
const RATE_LIMIT_MS = 60_000

/** Run `f` on each of `items`, at most `n` at a time */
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
  /** The store's mode, which is the inbox's */
  readonly mode: Mode
  /** GitHub's reads, with the throttle of any that fails noted (see
   *  throttle), so that a throttled read holds back every later request, as
   *  a throttled write does. Whoever sends a write is given it apart from
   *  the context (see Inbox and Pulls), so the code that only reads can't
   *  send one. */
  readonly github: GitHubReads
  /** Whether the inbox is closed, after which nothing is requested or stored */
  closed = false
  /** How many times what the pages show has changed */
  version = 0
  #waiters = new Set<() => void>()
  #skipRepos: Set<string>
  /** Until when GitHub throttles requests: no sync or send starts before then */
  notBefore = 0
  #me: Promise<Me> | null = null
  /** What who() resolved to */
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

  /** Throw when the inbox is closed */
  open() {
    if (this.closed) throw new Error("Inbox is closed")
  }

  /** Whether `repo` is in skipRepos, for which nothing is fetched or sent */
  skips(repo: string): boolean {
    return this.#skipRepos.has(repo.toLowerCase())
  }

  /** Note a change to what the pages show, and wake those waiting for one */
  changed() {
    this.version++
    for (const wake of this.#waiters) wake()
  }

  /** Resolves at the next change, at close, or after `ms` */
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

  /** Whether GitHub is throttling requests now */
  get throttled(): boolean {
    return Date.now() < this.notBefore
  }

  /** When `e` is a throttle, hold back every later sync and send until
   *  GitHub's retry time. Returns whether it is one. */
  throttle(e: unknown): boolean {
    const { rateLimit } = RequestError.catch({ message: "" }).parse(e)
    if (rateLimit) {
      const wait = Math.max(rateLimit.retryAfterMs ?? RATE_LIMIT_MS, 1000)
      this.notBefore = Math.max(this.notBefore, Date.now() + wait)
    }
    return !!rateLimit
  }

  /** The user, fetched once. A failed fetch is tried again at the next call. */
  who(): Promise<Me> {
    return (this.#me ??= this.github
      .viewer()
      .then((user) => {
        // Refresh the rows' dots and news now that the viewer is known (see Pages.row)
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
