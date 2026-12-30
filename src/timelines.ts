// Fetches and caches thread timelines (including PR review comments, resolved states, and pushes).

import type { Context } from "./context.ts"
import { hasLatestComment } from "./judge.ts"
import { logError } from "./log.ts"
import type { TimelineTarget } from "./store.ts"
import {
  nameOf,
  type Push,
  type ThreadRef,
  type Timeline,
  type TimelineEvent,
} from "./types.ts"

export class Timelines {
  #ctx: Context
  /** In-flight display timeline fetches keyed by `id@updatedAt`. */
  #fetching = new Map<string, Promise<Timeline>>()
  constructor(ctx: Context) {
    this.#ctx = ctx
  }

  /** Fetch a thread's timeline from GitHub, with a PR's review comments and pushes.
   *  When `latestCommentUrl` is given, throws if that comment is missing (lagging timeline). */
  async fetch(
    t: ThreadRef & { kind: string; number: number },
    latestCommentUrl: string | null = null,
  ): Promise<Timeline> {
    const isPull = t.kind === "PullRequest"
    const [timeline, reviewComments, pushes] = await Promise.all([
      this.#ctx.github.getTimeline(t.repo, t.number),
      isPull ? this.#reviewComments(t) : [],
      isPull ? this.#pushes(t) : null,
    ])
    const events = [...timeline, ...reviewComments]
    if (latestCommentUrl && !hasLatestComment(events, latestCommentUrl)) {
      throw new Error(`The timeline of ${t.repo}#${t.number} lacks its latest comment`)
    }
    return { events, pushes }
  }

  /** Fetch a PR's pushes, or null on error. */
  #pushes(t: ThreadRef & { number: number }): Promise<Push[] | null> {
    return this.#ctx.github.getPushes(t.repo, t.number).catch((e: unknown) => {
      logError(`couldn't read the pushes of ${nameOf(t)}`, e)
      return null
    })
  }

  /** Fetch PR review comments and annotate thread roots with `resolved` when available.
   *  Skips the resolved-threads query if there are no comments and leaves `resolved` unset on error. */
  async #reviewComments(t: ThreadRef & { number: number }): Promise<TimelineEvent[]> {
    const comments = await this.#ctx.github.getReviewComments(t.repo, t.number)
    if (!comments.length) return comments
    const resolved = await this.#ctx.github
      .getResolvedThreads(t.repo, t.number)
      .catch((e: unknown) => {
        logError(`couldn't read the review threads of ${nameOf(t)}`, e)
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

  /** Return the timeline for display, using the store when fresh for `t.updatedAt` or
   *  deduplicating an in-flight fetch. Persists only if the fetched timeline includes
   *  the sighting's latest comment so lagging timelines are retried next time. */
  get(t: TimelineTarget): Promise<Timeline> {
    const stored = this.#ctx.closed ? null : this.#ctx.store.timeline(t.id, t.updatedAt)
    if (stored) return Promise.resolve(stored)
    const key = `${t.id}@${t.updatedAt}`
    let fetching = this.#fetching.get(key)
    if (!fetching) {
      fetching = this.fetch(t)
        .then((timeline) => {
          if (this.#ctx.closed || !this.#ctx.store.hasThread(t.id)) return timeline
          const latest = this.#ctx.store.latestCommentUrl(t.id, t.updatedAt)
          if (!latest || hasLatestComment(timeline.events, latest)) {
            this.#ctx.store.saveTimeline(t.id, t.updatedAt, timeline)
            this.#ctx.changed()
          }
          return timeline
        })
        .finally(() => this.#fetching.delete(key))
      this.#fetching.set(key, fetching)
    }
    return fetching
  }
}
