// Threads' timelines: fetched from GitHub with a pull request's review
// comments, stored for the sighting they are fresh for, and fetched ahead for
// the inbox threads that lack one.

import { pool, type Context } from "./context.ts"
import { hasLatestComment } from "./judge.ts"
import { logError } from "./log.ts"
import type { TimelineTarget } from "./store.ts"
import { errorMessage, nameOf, type ThreadRef, type TimelineEvent } from "./types.ts"

export class Timelines {
  #ctx: Context
  /** Timeline fetches for display in flight, by `id@updatedAt` */
  #fetching = new Map<string, Promise<TimelineEvent[]>>()
  /** The backfill in flight, if any */
  backfilling: Promise<void> | null = null
  #backfillTried = new Set<string>()

  constructor(ctx: Context) {
    this.#ctx = ctx
  }

  /** Let the next backfill try again the threads an earlier one tried */
  retry() {
    this.#backfillTried.clear()
  }

  /** Fetch the timeline of each inbox issue and pull request whose stored
   *  one is missing or stale, each tried once until retry(), unless a
   *  backfill is running */
  backfill() {
    if (this.#ctx.closed || this.backfilling || this.#ctx.throttled) return
    const candidates = this.#ctx.store
      .missingTimelines()
      .filter(
        (c) =>
          !this.#ctx.skips(c.repo) && !this.#backfillTried.has(`${c.id}@${c.updatedAt}`),
      )
    if (!candidates.length) return
    for (const c of candidates) this.#backfillTried.add(`${c.id}@${c.updatedAt}`)
    this.backfilling = pool(candidates, 4, async (c) => {
      if (this.#ctx.closed) return
      // A later backfill tries again a thread a throttle held back
      if (this.#ctx.throttled) {
        this.#backfillTried.delete(`${c.id}@${c.updatedAt}`)
        return
      }
      await this.events(c).catch(() => null)
    }).finally(() => {
      this.backfilling = null
    })
  }

  /** Fetch a thread's timeline and PR review comments from GitHub. With a
   *  `latestCommentUrl`, rejects a timeline that doesn't include that comment
   *  yet, since it is behind the notification. */
  async fetch(
    t: ThreadRef & { kind: string; number: number },
    latestCommentUrl: string | null = null,
  ): Promise<TimelineEvent[]> {
    const [timeline, reviewComments] = await Promise.all([
      this.#ctx.github.getTimeline(t.repo, t.number),
      t.kind === "PullRequest" ? this.#reviewComments(t) : Promise.resolve([]),
    ])
    const events = [...timeline, ...reviewComments]
    if (latestCommentUrl && !hasLatestComment(events, latestCommentUrl)) {
      throw new Error(`The timeline of ${t.repo}#${t.number} lacks its latest comment`)
    }
    return events
  }

  /** A pull request's review comments, with `resolved` on the first comment of
   *  each review thread: true when GitHub has the thread resolved, and false
   *  otherwise. The resolved threads are asked for only when there are
   *  comments. When they can't be read, no comment has `resolved`. */
  async #reviewComments(t: ThreadRef & { number: number }): Promise<TimelineEvent[]> {
    const comments = await this.#ctx.github.getReviewComments(t.repo, t.number)
    if (!comments.length) return comments
    const resolved = await this.#ctx.github
      .getResolvedThreads(t.repo, t.number)
      .catch((e: unknown) => {
        logError(`couldn't read the review threads of ${nameOf(t)}: ${errorMessage(e)}`)
        return null
      })
    if (!resolved) return comments
    const ids = new Set(resolved)
    return comments.map((c) =>
      c.id !== undefined && c.inReplyTo === undefined
        ? { ...c, resolved: ids.has(c.id) }
        : c,
    )
  }

  /** A thread's timeline for display: stored when fresh for `t.updatedAt`,
   *  otherwise fetched, sharing a fetch already in flight. A fetched timeline
   *  is stored as fresh only when it has the latest comment of the sighting
   *  at `t.updatedAt`, as on arrival, which changes the inbox view; one behind
   *  it is fetched again next time. */
  events(t: TimelineTarget): Promise<TimelineEvent[]> {
    const stored = this.#ctx.closed ? null : this.#ctx.store.timeline(t.id, t.updatedAt)
    if (stored) return Promise.resolve(stored)
    const key = `${t.id}@${t.updatedAt}`
    let fetching = this.#fetching.get(key)
    if (!fetching) {
      fetching = this.fetch(t)
        .then((all) => {
          if (this.#ctx.closed || !this.#ctx.store.hasThread(t.id)) return all
          const latest = this.#ctx.store.latestCommentUrl(t.id, t.updatedAt)
          if (!latest || hasLatestComment(all, latest)) {
            this.#ctx.store.saveTimeline(t.id, t.updatedAt, all)
            this.#ctx.changed()
          }
          return all
        })
        .finally(() => this.#fetching.delete(key))
      this.#fetching.set(key, fetching)
    }
    return fetching
  }
}
