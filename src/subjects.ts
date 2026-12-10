// Threads' subjects: what sema stores from the issue, pull request, or
// release that a notification is about. A sync fetches the subject at each
// new sighting. GitHub lists no notification when an inbox pull request whose
// every notification is a failed run's changes, as when the user merges it,
// so each sync also checks those pull requests (see RunOnlyPulls).

import { pool, type Context } from "./context.ts"
import type { GitHubClient, Subject } from "./github.ts"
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

/** What the thread of a subject of `kind` in `repo` has from GitHub's `s`
 *  for it, or from nothing when `s` is null */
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
 *  When either is gone (404 or 410), its detail is the `stored` thread's.
 *  The body of a subject never fetched is null, unlike an empty one (""). */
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

/** The checks of the inbox pull requests whose every notification is a
 *  failed run's (see Store.runOnlyPulls) */
export class RunOnlyPulls {
  #ctx: Context
  #timelines: Timelines
  /** For each pull request's thread, GitHub's ETag at the last check that
   *  stored everything, and the state and head commit it stored the timeline
   *  for. They are kept in memory only, so after a restart each first check
   *  asks for the whole pull request and compares it with the stored thread. */
  #checked = new Map<
    number,
    { etag: string | null; state: ThreadState | null; headSha: string | null }
  >()
  constructor(ctx: Context, timelines: Timelines) {
    this.#ctx = ctx
    this.#timelines = timelines
  }

  /** Check each such pull request, except those in `skip`, with the ETag of
   *  its last check. When it changed, store its subject. When its state or
   *  head commit changed too, fetch its timeline first and store it as fresh
   *  for the thread's newest sighting. The rules then judge it from that
   *  timeline (see Inbox.#decide), so the merged rule marks it done when the
   *  user merged or closed it. Nothing is checked during a throttle or in a
   *  skipped repo. Nothing is stored from a failed check, so the next sync
   *  repeats it in full. Returns the threads whose stored subject or
   *  timeline changed, and an error for each failed check. */
  async check(skip: ReadonlySet<number>): Promise<{ updated: number[]; errors: string[] }> {
    const { store } = this.#ctx
    const ids = store.runOnlyPulls()
    for (const id of this.#checked.keys()) if (!ids.includes(id)) this.#checked.delete(id)
    const updated: number[] = []
    const errors: string[] = []
    await pool(
      ids.filter((id) => !skip.has(id)),
      4,
      async (id) => {
        const t = store.threadData(id)
        if (!t?.detail.number || this.#ctx.closed || this.#ctx.throttled) return
        const pull = { ...t.detail, number: t.detail.number }
        if (this.#ctx.skips(pull.repo)) return
        const last = this.#checked.get(id) ?? {
          etag: null,
          state: pull.state,
          headSha: t.headSha,
        }
        try {
          const got = await this.#ctx.github.getPull(pull.repo, pull.number, last.etag)
          if (!got?.subject || this.#ctx.closed) return
          const s = got.subject
          const subject = {
            ...pull,
            title: s.title ?? pull.title,
            ...detailOf(s, pull.repo, pull.kind),
          }
          const headSha = s.head?.sha ?? null
          const events =
            subject.state !== last.state || headSha !== last.headSha
              ? await this.#timelines.fetch(pull)
              : null
          if (this.#ctx.closed) return
          if (events) store.saveTimeline(id, t.newestUpdatedAt, events)
          if (store.saveSubject(id, subject) || events) {
            updated.push(id)
            this.#ctx.changed()
          }
          this.#checked.set(id, { etag: got.etag, state: subject.state, headSha })
        } catch (e) {
          errors.push(`Couldn't check ${nameOf(pull)} for changes: ${errorMessage(e)}`)
        }
      },
    )
    return { updated, errors }
  }
}
