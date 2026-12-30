// Builds thread page content, PR file lists, Vercel previews, and inbox row status.

import { createHash } from "node:crypto"
import { z } from "zod"
import type { ApiDiffs } from "./api-diff.ts"
import type { Context } from "./context.ts"
import {
  READ_MARGIN_MS,
  autoMergesIn,
  itemKey,
  mentionPattern,
  newItems,
  newsOf,
  readByOwn,
  NOBODY,
  type Me,
} from "./judge.ts"
import { logError } from "./log.ts"
import { previewText, rowNews } from "./news.ts"
import type { Pulls } from "./pulls.ts"
import type { StoredThread } from "./store.ts"
import type { Timelines } from "./timelines.ts"
import {
  UNNOTIFIED_EVENTS,
  errorMessage,
  hasTextToRead,
  isIssueOrPr,
  isPull,
  nameOf,
  type CommentRef,
  type InboxRow,
  type NewsItem,
  type Preview,
  type PullFiles,
  type Reactors,
  type ThreadContent,
  type ThreadItem,
  type ThreadRef,
  type Timeline,
  type TimelineEvent,
} from "./types.ts"

/** GitHub PR diff anchor URL for `path` (keyed by SHA-256 of the path). */
const diffUrl = (pullUrl: string, path: string) =>
  `${pullUrl}/files#diff-${createHash("sha256").update(path).digest("hex")}`

/** Ephemeral signed GitHub upload URL; expires within minutes. */
const SIGNED_UPLOAD =
  /https:\/\/private-user-images\.githubusercontent\.com\/\d+\/\d+-([0-9a-f-]{36})\.\w+\?jwt=[\w.-]+/g

const hasSignedUpload = (html: string | null) => !!html && html.search(SIGNED_UPLOAD) >= 0

/** Rewrite signed upload URLs to permanent asset URLs (public repos only). */
const permanentUploads = (html: string | null) =>
  html && html.replace(SIGNED_UPLOAD, "https://github.com/user-attachments/assets/$1")

const withPermanentUploads = (c: ThreadContent): ThreadContent => ({
  ...c,
  bodyHtml: permanentUploads(c.bodyHtml),
  comment: c.comment && { ...c.comment, bodyHtml: permanentUploads(c.comment.bodyHtml) },
  items: c.items.map((e) => ({ ...e, bodyHtml: permanentUploads(e.bodyHtml) })),
})

/** Schema for the base64 JSON payload in vercel[bot] comments. */
const VercelDeployments = z.object({
  projects: z.array(
    z.object({
      previewUrl: z.string(),
      inspectorUrl: z.string(),
      nextCommitStatus: z.string(),
    }),
  ),
})

/** Find the newest vercel[bot] comment carrying a `[vc]: #<hash>:<base64>` header. */
const vercelComment = (events: TimelineEvent[]) =>
  events.findLast(
    (e) =>
      e.event === "commented" && e.who === "vercel[bot]" && e.body?.startsWith("[vc]:"),
  )

/** Parse a Vercel preview link and status from a vercel[bot] comment body. */
function previewOf(body: string | null | undefined): Preview | null {
  const encoded = body?.match(/^\[vc\]: #[^:\s]*:(\S+)/)?.[1]
  if (!encoded) return null
  try {
    const json: unknown = JSON.parse(Buffer.from(encoded, "base64").toString())
    const { projects } = VercelDeployments.parse(json)
    const p = projects.find((p) => p.previewUrl) ?? projects[0]
    if (!p) return null
    const state =
      p.nextCommitStatus === "DEPLOYED"
        ? "ready"
        : p.nextCommitStatus === "FAILED"
          ? "failed"
          : "pending"
    const url =
      state !== "failed" && p.previewUrl ? `https://${p.previewUrl}` : p.inspectorUrl
    return new URL(url).protocol === "https:" ? { url: new URL(url).href, state } : null
  } catch {
    return null
  }
}

/** Max timeline items shown on a thread page before and after the first clear. */
export const NEWS_FIRST = 20
export const NEWS_MAX = 50

/** Slice `items` to the display cap, pulling in earlier comments from any kept
 *  review thread as seen context so threads stay intact. */
export function threadViewItems(
  items: ThreadItem[],
  cleared: boolean,
  timeline: NewsItem[],
): ThreadItem[] {
  const kept = items.slice(-(cleared ? NEWS_MAX : NEWS_FIRST))
  const known = new Map(items.map((e) => [e.key, e]))
  const comments = timeline
    .filter((e) => e.event === "review_comment")
    .map((e) => known.get(itemKey(e)) ?? toThreadItem(e, true))
  const root = new Map<string, string>()
  for (const c of comments) root.set(c.key, root.get(c.replyTo ?? "") ?? c.key)
  const roots = new Set(kept.flatMap((e) => root.get(e.key) ?? []))
  const keys = new Set(kept.map((e) => e.key))
  const added = comments
    .filter((c) => roots.has(root.get(c.key)!) && !keys.has(c.key))
    .map((c) => ({ ...c, seen: true }))
  if (!added.length) return kept
  const order = new Map(timeline.map((e, i) => [itemKey(e), i]))
  return [...kept, ...added].sort((a, b) => order.get(a.key)! - order.get(b.key)!)
}

/** Project a NewsItem into the public ThreadItem API shape. */
export function toThreadItem(e: NewsItem, seen: boolean): ThreadItem {
  const preview = hasTextToRead(e) && previewText(e)
  return {
    key: itemKey(e),
    event: e.event,
    who: e.who,
    at: e.at,
    body: e.body ?? null,
    bodyHtml: e.bodyHtml ?? null,
    url: e.url ?? null,
    ...(e.state && { state: e.state }),
    ...(e.requested && { requested: e.requested }),
    ...(e.path && { path: e.path }),
    ...(e.line !== undefined && { line: e.line }),
    ...(e.diffHunk && { diffHunk: e.diffHunk }),
    ...(e.rename && { rename: e.rename }),
    ...(e.assignee && { assignee: e.assignee }),
    ...(e.label && { label: e.label }),
    ...(e.labelColor && { labelColor: e.labelColor }),
    ...(e.milestone && { milestone: e.milestone }),
    ...(e.reviewId !== undefined && { review: `reviewed:${e.reviewId}` }),
    ...(e.inReplyTo !== undefined && { replyTo: `review_comment:${e.inReplyTo}` }),
    ...(e.resolved && { resolved: true }),
    ...(e.reactions && { reactions: e.reactions }),
    ...(preview && { preview }),
    mentionsYou: e.mentionsYou,
    seen,
  }
}

/** Compute the thread's activity list and seen flags shared by inbox rows and thread pages. */
function activityOf(
  t: StoredThread,
  timeline: Timeline,
  me: Me,
  seen: ReadonlySet<string>,
) {
  const d = t.detail
  const { events } = timeline
  const { cleared, items: news } = newItems(timeline, d, t.clearedSince, t.clearedActor, me)
  // Treat own items, pre-clear items, and items read on GitHub as seen without storing them.
  const all = newsOf(events, null, me.login)
  const { at: readAt, read } = readByOwn(events, me)
  const fresh = new Set(news.map(itemKey))
  const items = all.map((e) =>
    toThreadItem(e, seen.has(itemKey(e)) || !fresh.has(itemKey(e)) || read(e)),
  )
  const listed = threadViewItems(items, cleared, all)
  return { cleared, listed, all, readAt, fresh }
}

/** Build row news for a thread, treating a page visit as seeing the opening post. */
function newsFor(
  t: StoredThread,
  activity: ReturnType<typeof activityOf> | null,
  me: Me,
  read: boolean,
) {
  const d = t.detail
  const opened =
    activity && !activity.cleared && d.author && d.author !== me.login
      ? {
          author: d.author,
          body: d.body,
          bodyHtml: d.bodyHtml,
          seen: t.visited || !!activity.readAt,
          mentionsYou: !!mentionPattern(me.login)?.test(d.body ?? ""),
        }
      : null
  return rowNews({
    items: activity?.listed.filter((e) => activity.fresh.has(e.key)) ?? [],
    login: me.login,
    opened,
    mentioned: t.mentioned && isIssueOrPr(d) ? { seen: read } : null,
    failed: d.reason === "ci_activity" ? d.failedRuns.map((r) => r.name) : [],
    // Show the latest comment snippet only when no timeline exists (e.g., Discussions).
    comment: activity || d.comment?.author === me.login ? null : d.comment,
  })
}

export class Pages {
  #ctx: Context
  #timelines: Timelines
  #pulls: Pulls
  #apiDiffs: ApiDiffs
  /** Cached inbox row summaries for `#rowsVersion`. */
  #rows = new Map<number, Pick<InboxRow, "unseen" | "news">>()
  #rowsVersion = -1

  constructor(ctx: Context, timelines: Timelines, pulls: Pulls, apiDiffs: ApiDiffs) {
    this.#ctx = ctx
    this.#timelines = timelines
    this.#pulls = pulls
    this.#apiDiffs = apiDiffs
  }

  /** Return inbox row news and unseen-dot state for thread `id`, cached per context version.
   *  A thread is seen only when opened (or read on GitHub more than READ_MARGIN_MS after
   *  `shownAt`) and every listed non-label/milestone item is seen. */
  row(id: number, opened: boolean, shownAt: string): Pick<InboxRow, "unseen" | "news"> {
    const version = this.#ctx.version
    if (this.#rowsVersion !== version) {
      this.#rows.clear()
      this.#rowsVersion = version
    }
    let row = this.#rows.get(id)
    if (row === undefined) {
      const { store, viewer } = this.#ctx
      const t = store.threadData(id)
      const timeline = t && isIssueOrPr(t.detail) && store.timeline(id, t.newestUpdatedAt)
      const activity =
        timeline && viewer ? activityOf(t, timeline, viewer, store.seenKeys(id)) : null
      const readAt = activity?.readAt
      const read =
        opened || (!!readAt && Date.parse(shownAt) + READ_MARGIN_MS < Date.parse(readAt))
      const unseen =
        !read || !!activity?.listed.some((e) => !e.seen && !UNNOTIFIED_EVENTS.has(e.event))
      row = { unseen, news: t && viewer && newsFor(t, activity, viewer, read) }
      this.#rows.set(id, row)
    }
    return row
  }

  /** Build full thread page content, or null if unknown. With `storedOnly`, avoids GitHub
   *  requests and returns null when stored data is incomplete (missing timeline or files,
   *  stale private uploads, or a non-ready Vercel preview). */
  async thread(id: number, { storedOnly = false } = {}): Promise<ThreadContent | null> {
    this.#ctx.open()
    const t = this.#ctx.store.threadData(id)
    if (!t) return null
    const d = t.detail
    const refreshable = t.privateRepo !== false && isIssueOrPr(d)
    const refresh = refreshable && !storedOnly
    const canMerge = d.inbox && d.state === "open" && this.#pulls.refusal(d) === null
    const [activity, files, bodyHtml, repoMerge] = await Promise.all([
      this.#activity(t, storedOnly),
      this.#pageFiles(t, storedOnly),
      refresh ? this.#freshHtml(d, d.bodyHtml) : d.bodyHtml,
      canMerge ? this.#pulls.settings(d.repo, storedOnly) : null,
    ])
    if (!activity || files === undefined) return null
    if (storedOnly && activity.preview && activity.preview.state !== "ready") return null
    const { cleared, items, omitted, preview, autoMerge } = activity
    const apiDiff =
      files && this.#apiDiffs.outlook(d.repo, "list" in files ? files.list : null)
    const pull = files && { files, apiDiff, preview, autoMerge, canMerge, repoMerge }
    const content = { ...d, bodyHtml, cleared, items, omitted, pull }
    if (t.privateRepo === false) return withPermanentUploads(content)
    const stale = [bodyHtml, ...activity.items.map((e) => e.bodyHtml)].some(hasSignedUpload)
    return storedOnly && refreshable && stale ? null : content
  }

  /** Re-fetch rendered HTML when `html` contains expiring signed upload URLs.
   *  Returns `html` unchanged if throttled or if the fetch fails; never persists. */
  async #freshHtml(
    t: ThreadRef & { number: number },
    html: string | null,
    item?: { event: string; id: number },
  ): Promise<string | null> {
    if (!hasSignedUpload(html) || this.#ctx.throttled) return html
    try {
      return (await this.#ctx.github.getBodyHtml(t.repo, t.number, item)) ?? html
    } catch (e) {
      const what = item ? `${item.event} ${item.id} of ${nameOf(t)}` : nameOf(t)
      logError(`couldn't refresh the uploads in ${what}`, e)
      return html
    }
  }

  /** Extract a PR's Vercel preview. When `fetch` is true and the stored status is not
   *  ready, re-fetches the bot comment (GitHub doesn't notify on comment edits). */
  async #preview(
    t: ThreadRef,
    events: TimelineEvent[],
    fetch: boolean,
  ): Promise<Preview | null> {
    const comment = vercelComment(events)
    const stored = previewOf(comment?.body)
    const id = comment?.id
    if (!fetch || !stored || stored.state === "ready" || id === undefined) return stored
    if (this.#ctx.throttled) return stored
    try {
      return previewOf(await this.#ctx.github.getComment(t.repo, id)) ?? stored
    } catch (e) {
      logError(`couldn't refresh the Vercel preview of ${nameOf(t)}`, e)
      return stored
    }
  }

  /** Return changed files with GitHub diff URLs for PR `id`, or null. */
  async files(id: number): Promise<PullFiles | null> {
    this.#ctx.open()
    const t = this.#ctx.store.threadData(id)
    return t && ((await this.#pageFiles(t, false)) ?? null)
  }

  /** Fetch current reactors for a comment on thread `id` without storing them. */
  async reactors(id: number, comment: CommentRef): Promise<Reactors | null> {
    this.#ctx.open()
    const t = this.#ctx.store.threadData(id)?.detail
    return t && isIssueOrPr(t) ? this.#ctx.github.getReactors(t.repo, comment) : null
  }

  /** Load activity items, seen state, Vercel preview, and auto-merge status for `t`.
   *  Returns null under `storedOnly` if required data is not cached. */
  async #activity(
    t: StoredThread,
    storedOnly: boolean,
  ): Promise<{
    cleared: boolean
    items: ThreadItem[]
    omitted: number
    preview: Preview | null
    autoMerge: boolean
    readAt: string | null
  } | null> {
    const d = t.detail
    if (!isIssueOrPr(d))
      return {
        cleared: t.clearedSince !== null,
        items: [],
        omitted: 0,
        preview: null,
        autoMerge: false,
        readAt: null,
      }
    const [me, timeline] = await Promise.all(
      storedOnly
        ? [this.#ctx.viewer, this.#ctx.store.timeline(d.id, t.newestUpdatedAt)]
        : [
            this.#ctx.who().catch(() => NOBODY),
            this.#timelines.get({ ...d, updatedAt: t.newestUpdatedAt }),
          ],
    )
    if (!me || !timeline) return null
    this.#ctx.open()
    const { events } = timeline
    const { cleared, listed, all, readAt } = activityOf(
      t,
      timeline,
      me,
      this.#ctx.store.seenKeys(d.id),
    )
    const omitted = all.length - listed.length
    const preview = await this.#preview(d, events, !storedOnly)
    const { enabled: autoMerge } = autoMergesIn(events)
    if (storedOnly || t.privateRepo === false)
      return { cleared, items: listed, omitted, preview, autoMerge, readAt }
    const ids = new Map(all.map((e) => [itemKey(e), e.id]))
    const refreshed = listed.map(async (e) => {
      const id = ids.get(e.key)
      if (id === undefined) return e
      return {
        ...e,
        bodyHtml: await this.#freshHtml(d, e.bodyHtml, { event: e.event, id }),
      }
    })
    return {
      cleared,
      items: await Promise.all(refreshed),
      omitted,
      preview,
      autoMerge,
      readAt,
    }
  }

  /** Return PR changed files with diff URLs (from store or fetched and cached).
   *  Returns null for non-PRs and undefined under `storedOnly` when uncached. */
  async #pageFiles(
    t: StoredThread,
    storedOnly: boolean,
  ): Promise<PullFiles | null | undefined> {
    const d = t.detail
    if (!isPull(d)) return null
    let files = this.#ctx.store.files(d.id, d.headSha)
    if (files === undefined) {
      if (storedOnly) return undefined
      try {
        files = await this.#ctx.github.getFiles(d.repo, d.number)
      } catch (e) {
        return { error: errorMessage(e) }
      }
      if (!this.#ctx.closed) this.#ctx.store.saveFiles(d.id, d.headSha, files)
    }
    return { list: files && files.map((f) => ({ ...f, url: diffUrl(d.url, f.path) })) }
  }
}
