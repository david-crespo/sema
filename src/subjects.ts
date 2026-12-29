// Fetches and normalizes thread subjects (issues, PRs, releases).
// Also polls inbox PRs that only have failed-run notifications (RunOnlyPulls),
// since GitHub doesn't update those notifications when the PR is merged or pushed.

import { pool, type Context } from "./context.ts"
import type { GitHubClient, Subject } from "./github.ts"
import { logError } from "./log.ts"
import type { FetchedSighting } from "./store.ts"
import type { Timelines } from "./timelines.ts"
import {
  errorMessage,
  latestCommentOf,
  nameOf,
  type ThreadComment,
  type ThreadDetail,
  type ThreadNotification,
  type ThreadState,
} from "./types.ts"

const subjectLogin = (s: Subject | null): string | null =>
  s?.user?.login ?? s?.author?.login ?? null

function normalizeState(s: Subject | null, kind: string): ThreadState | null {
  if (!s?.state) return null
  if (s.merged) return "merged"
  if (s.draft && s.state === "open") return "draft"
  if (s.state === "closed" && kind === "Issue") {
    return s.state_reason === "not_planned" ? "not planned" : "completed"
  }
  if (s.state === "open" || s.state === "closed") return s.state
  return null
}

/** Normalize a GitHub subject payload into stored thread detail fields. */
const detailOf = (s: Subject | null, repo: string, kind: string) => ({
  url: s?.html_url ?? `https://github.com/${repo}`,
  state: normalizeState(s, kind),
  author: subjectLogin(s),
  createdAt: s?.published_at ?? s?.created_at ?? null,
  labels: s?.labels?.map((l) => l.name) ?? [],
  size:
    s?.additions !== undefined
      ? { additions: s.additions, deletions: s.deletions ?? 0, files: s.changed_files ?? 0 }
      : null,
  body: s ? (s.body ?? "") : null,
  bodyHtml: s?.body_html ?? null,
})

/** Fetch a notification's subject and optional latest comment from GitHub.
 *  Falls back to `stored` fields on 404/410; an unfetched body is null (unlike empty ""). */
export async function fetchThreadSubject(
  github: Pick<GitHubClient, "getSubject">,
  n: ThreadNotification,
  stored: ThreadDetail | null = null,
): Promise<Omit<FetchedSighting, "found" | "events">> {
  const { subject, repo } = n
  const number = Number(subject.url?.match(/\/(?:issues|pulls)\/(\d+)$/)?.[1]) || null
  const s = subject.url ? await github.getSubject(subject.url) : null
  const commentUrl = latestCommentOf(n)
  const c = commentUrl ? await github.getSubject(commentUrl) : null

  const comment: ThreadComment | null = c
    ? {
        author: subjectLogin(c),
        url: c.html_url ?? null,
        body: c.body ?? null,
        bodyHtml: c.body_html ?? null,
      }
    : null

  const detail =
    s || !stored
      ? detailOf(s, repo, subject.kind)
      : {
          url: stored.url,
          state: stored.state,
          author: stored.author,
          createdAt: stored.createdAt,
          labels: stored.labels,
          size: stored.size,
          body: stored.body,
          bodyHtml: stored.bodyHtml,
        }

  return {
    repo,
    kind: subject.kind,
    number,
    title: s?.title ?? stored?.title ?? subject.title,
    ...detail,
    comment: c || !commentUrl || !stored ? comment : stored.comment,
    headSha: s?.head?.sha ?? null,
  }
}

/** Polls inbox PRs whose only notifications are failed workflow runs (see Store.runOnlyPulls). */
export class RunOnlyPulls {
  #ctx: Context
  #timelines: Timelines
  #etags = new Map<number, string>()
  constructor(ctx: Context, timelines: Timelines) {
    this.#ctx = ctx
    this.#timelines = timelines
  }

  /** Conditionally fetch each run-only PR (except `skip`) using cached ETags.
   *  Updates stored subject on changes and fetches a fresh timeline when state or head SHA
   *  changes so automatic rules (such as `merged`) can evaluate it. */
  async check(skip: ReadonlySet<number>) {
    const { store } = this.#ctx
    const ids = store.runOnlyPulls()
    for (const id of this.#etags.keys())
      if (!ids.includes(id) || skip.has(id)) this.#etags.delete(id)
    const updated: number[] = []
    const errors = new Map<number, string>()
    await pool(
      ids.filter((id) => !skip.has(id)),
      4,
      async (id) => {
        const t = store.threadData(id)
        if (!t?.detail.number || this.#ctx.closed || this.#ctx.throttled) return
        const pull = { ...t.detail, number: t.detail.number }
        if (this.#ctx.skips(pull.repo)) return
        try {
          const got = await this.#ctx.github.getPull(
            pull.repo,
            pull.number,
            this.#etags.get(id) ?? null,
          )
          if (!got?.subject || this.#ctx.closed) return
          const s = got.subject
          const subject = {
            ...pull,
            headSha: s.head?.sha ?? null,
            title: s.title ?? pull.title,
            ...detailOf(s, pull.repo, pull.kind),
          }
          const events =
            subject.state !== pull.state || subject.headSha !== pull.headSha
              ? await this.#timelines.fetch(pull)
              : null
          if (this.#ctx.closed) return
          if (events) store.saveTimeline(id, t.newestUpdatedAt, events)
          if (store.saveSubject(id, subject) || events) {
            updated.push(id)
            this.#ctx.changed()
          }
          if (got.etag) this.#etags.set(id, got.etag)
          else this.#etags.delete(id)
        } catch (e) {
          errors.set(id, `Couldn't check ${nameOf(pull)} for changes: ${errorMessage(e)}`)
          logError(`couldn't check ${nameOf(pull)} for changes`, e)
        }
      },
    )
    return { updated, errors }
  }
}
