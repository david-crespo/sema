// What a thread's page shows: the thread, the items of its activity with
// what the user has seen, a pull request's changed files, Vercel preview, and
// merge settings, and whether its row in the inbox has a dot. Uploads get
// addresses that load.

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
  type TimelineEvent,
} from "./types.ts"

/** A file's place in a pull request's diff on GitHub, whose anchor is the
 *  SHA-256 of the file's path */
const diffUrl = (pullUrl: string, path: string) =>
  `${pullUrl}/files#diff-${createHash("sha256").update(path).digest("hex")}`

/** The address GitHub renders for an uploaded image or video, with the
 *  upload's id. It is signed and stops working within minutes. */
const SIGNED_UPLOAD =
  /https:\/\/private-user-images\.githubusercontent\.com\/\d+\/\d+-([0-9a-f-]{36})\.\w+\?jwt=[\w.-]+/g

const hasSignedUpload = (html: string | null) => !!html && html.search(SIGNED_UPLOAD) >= 0

/** HTML with each upload at its permanent address, which loads without
 *  signing in when the repo is public */
const permanentUploads = (html: string | null) =>
  html && html.replace(SIGNED_UPLOAD, "https://github.com/user-attachments/assets/$1")

const withPermanentUploads = (c: ThreadContent): ThreadContent => ({
  ...c,
  bodyHtml: permanentUploads(c.bodyHtml),
  comment: c.comment && { ...c.comment, bodyHtml: permanentUploads(c.comment.bodyHtml) },
  items: c.items.map((e) => ({ ...e, bodyHtml: permanentUploads(e.bodyHtml) })),
})

/** The fields sema needs from the JSON in the first line of a comment by
 *  Vercel's bot. A project's `previewUrl` is a host, empty when the project
 *  has no deployment. Its `inspectorUrl` is the deployment's page on Vercel. */
const VercelDeployments = z.object({
  projects: z.array(
    z.object({
      previewUrl: z.string(),
      inspectorUrl: z.string(),
      nextCommitStatus: z.string(),
    }),
  ),
})

/** The newest comment by Vercel's bot. Its first line is
 *  `[vc]: #<hash>:<base64 JSON>`, where the JSON has each project's
 *  deployment. */
const vercelComment = (events: TimelineEvent[]) =>
  events.findLast(
    (e) =>
      e.event === "commented" && e.who === "vercel[bot]" && e.body?.startsWith("[vc]:"),
  )

/** A pull request's Vercel preview, from the Markdown of a comment by
 *  Vercel's bot (see vercelComment), or null when its JSON isn't as expected
 *  or has no project. The preview is of the first project with a preview
 *  host, or else of the first project. */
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

/** How many of the newest items a thread page lists: NEWS_FIRST until the
 *  thread's first clear, and NEWS_MAX after it */
export const NEWS_FIRST = 20
export const NEWS_MAX = 50

/** The items a thread view gets: the newest of `items` up to the cap, and every
 *  other comment of each review thread a kept comment is in, from `items` or
 *  else from `timeline` (the whole stored timeline's news, oldest first). The
 *  added comments come as seen, since they are context for the kept ones. A
 *  comment's thread is that of the oldest comment its reply links reach in
 *  `timeline`. */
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

/** Build an explicit API ThreadItem without leaking internal event fields */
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

/** Derive the same activity window for a stored inbox dot and a full page. */
function activityOf(
  t: StoredThread,
  events: TimelineEvent[],
  me: Me,
  seen: ReadonlySet<string>,
) {
  const d = t.detail
  const { cleared, items: news } = newItems(events, d, t.clearedSince, t.clearedActor, me)
  // All the activity, with the user's own, what came before the last clear,
  // and what the user read on GitHub (see readByOwn) treated as seen
  // without being stored
  const all = newsOf(events, null, me.login)
  const { at: readAt, read } = readByOwn(events, me)
  const fresh = new Set(news.map(itemKey))
  const items = all.map((e) =>
    toThreadItem(e, seen.has(itemKey(e)) || !fresh.has(itemKey(e)) || read(e)),
  )
  const listed = threadViewItems(items, cleared, all)
  return { cleared, listed, all, readAt, fresh }
}

/** A visit counts for the opening post even on a page with no items to mark
 *  seen. An edit can mention the user without adding a timeline item. */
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
    // The page shows it when there is no timeline, as for a discussion
    comment: activity || d.comment?.author === me.login ? null : d.comment,
  })
}

export class Pages {
  #ctx: Context
  #timelines: Timelines
  #pulls: Pulls
  #apiDiffs: ApiDiffs
  /** What each inbox thread's row says of its activity (see row), for the
   *  inbox at #rowsVersion */
  #rows = new Map<number, Pick<InboxRow, "unseen" | "news">>()
  #rowsVersion = -1

  constructor(ctx: Context, timelines: Timelines, pulls: Pulls, apiDiffs: ApiDiffs) {
    this.#ctx = ctx
    this.#timelines = timelines
    this.#pulls = pulls
    this.#apiDiffs = apiDiffs
  }

  /** What an inbox thread's row says of its activity: what happened (see
   *  rowNews), and whether the user hasn't seen some of it. It is all seen
   *  only when two things hold. Its page was `opened` at or after the
   *  sighting it needs to be opened at, or the user was on its page on
   *  GitHub more than READ_MARGIN_MS after `shownAt`, the time of the
   *  sighting its row shows (see readByOwn). That sighting is the newest, in
   *  time order, of those the opening is judged by. The margin keeps the dot
   *  for a failed run or an edit that mentions the user, neither of which
   *  adds an item to the page. And every item on its page is seen, other than a label or
   *  milestone change (see UNNOTIFIED_EVENTS). When what is stored isn't
   *  enough for the page, or the thread isn't an issue or pull request,
   *  opening it is enough. */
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
      const events = t && isIssueOrPr(t.detail) && store.timeline(id, t.newestUpdatedAt)
      const activity =
        events && viewer ? activityOf(t, events, viewer, store.seenKeys(id)) : null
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

  /** Full thread content for the thread detail view in one call, or null for
   *  an unknown thread. With `storedOnly`, the content comes from what is
   *  already known, without asking GitHub, and is null when that isn't enough.
   *  Uploads in a public repo are at their permanent addresses. In any other
   *  repo, an upload loads only from the signed address GitHub renders, so
   *  the opening post and each listed item of an issue or pull request whose
   *  stored HTML has a signed address gets fresh HTML (see #freshHtml). With
   *  `storedOnly`, stored HTML with a signed address isn't enough. Neither is
   *  a stored Vercel preview that isn't ready (see #preview). */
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

  /** `html` as it is, or when it has a signed upload address, as GitHub
   *  renders it now for the opening post of the issue or pull request `t`, or
   *  for its `item`. Nothing is stored. It stays as it is during a throttle
   *  or when the fetch fails. A failed fetch is logged. */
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
      logError(`couldn't refresh the uploads in ${what}: ${errorMessage(e)}`)
      return html
    }
  }

  /** The Vercel preview of the pull request `t`, whose timeline is `events`,
   *  or null when it has none. The preview's address is for the branch, so it
   *  has the newest deploy even when the stored comment is out of date.
   *  GitHub sends no notification when Vercel's bot edits its comment, so
   *  with `fetch`, a stored preview that isn't ready is replaced by the one
   *  from the comment as GitHub has it now. Nothing is stored. The stored one
   *  stays during a throttle or when the fetch fails. A failed fetch is
   *  logged. */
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
      logError(`couldn't refresh the Vercel preview of ${nameOf(t)}: ${errorMessage(e)}`)
      return stored
    }
  }

  /** A pull request's changed files for its page (see #pageFiles), or null
   *  for an unknown thread or anything but a pull request */
  async files(id: number): Promise<PullFiles | null> {
    this.#ctx.open()
    const t = this.#ctx.store.threadData(id)
    return t && ((await this.#pageFiles(t, false)) ?? null)
  }

  /** Who reacted to `comment` in the thread `id`, as GitHub has it now, or
   *  null when the thread is unknown or isn't an issue or pull request.
   *  Nothing is stored. Throws GitHub's error. */
  async reactors(id: number, comment: CommentRef): Promise<Reactors | null> {
    this.#ctx.open()
    const t = this.#ctx.store.threadData(id)?.detail
    return t && isIssueOrPr(t) ? this.#ctx.github.getReactors(t.repo, comment) : null
  }

  /** Whether the user has cleared a thread, the items its page lists, its
   *  Vercel preview (see #preview), and when the user was last on its page
   *  on GitHub (see readByOwn).
   *  With `storedOnly`, they come from what is already known, and are null
   *  when that isn't enough. Private uploads on a full fetch get fresh HTML (see
   *  #freshHtml). */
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
    const [me, events] = await Promise.all(
      storedOnly
        ? [this.#ctx.viewer, this.#ctx.store.timeline(d.id, t.newestUpdatedAt)]
        : [
            this.#ctx.who().catch(() => NOBODY),
            this.#timelines.events({ ...d, updatedAt: t.newestUpdatedAt }),
          ],
    )
    if (!me || !events) return null
    this.#ctx.open()
    const { cleared, listed, all, readAt } = activityOf(
      t,
      events,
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

  /** A pull request's changed files for its page, each with its place in the
   *  diff on GitHub: stored for the current head commit, or
   *  else fetched and stored, or the error from fetching them. Null for
   *  anything but a pull request. With `storedOnly`, undefined when none are
   *  stored. */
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
