// Inbox coordinator: syncs GitHub notifications into Store, with each pull
// request's changed files and the workflow runs of each repo with a new
// workflow run notification or a failed run on an inbox pull request. It puts
// each failed run's notification in its pull request's thread or a thread for
// its workflow and branch, judges the notifications for the automatic rules (a thread the user
// merged or closed, unsubscribed non-addressed, own-activity-only, and
// filters.json, which may need the changed files), sweeps the inbox with
// the filter rules at each sync, holds each user action in memory until its
// undo window ends, and assembles thread content. One queue runs the syncs
// and the sends of held actions one at a time, and in live mode a request is
// written as an action only once GitHub accepts it.

import { createHash } from "node:crypto"
import { stat } from "node:fs/promises"
import { match } from "ts-pattern"
import { z } from "zod"
import {
  evaluateFilters,
  readFiltersFile,
  type FilterInput,
  type LoadedFilters,
} from "./filters.ts"
import { RequestError, type GitHubClient, type RepoMerge, type Subject } from "./github.ts"
import { log, logError } from "./log.ts"
import {
  SCHEMA_VERSION,
  Store,
  subjectKey,
  type FetchedSighting,
  type Found,
  type PreviousSighting,
  type RuleDone,
  type StoredThread,
  type ThreadDetail,
  type ThreadRef,
  type TimelineTarget,
} from "./store.ts"
import {
  CLOSED,
  MERGED,
  NEWS_EVENTS,
  UNNOTIFIED_EVENTS,
  errorMessage,
  hasTextToRead,
  itemKey,
  latestCommentOf,
  newsOf,
  threadViewItems,
  toThreadItem,
  whyOf,
  type ActionKind,
  type ChangedFile,
  type ClearActor,
  type CommentRef,
  type DoneView,
  type Health,
  type InboxView,
  type AutoMerge,
  type MergeInfo,
  type MergeMethod,
  type Mode,
  type NewsItem,
  type Preview,
  type Reactors,
  type RuleMatch,
  type SendError,
  type ShownThread,
  type ThreadComment,
  type ThreadContent,
  type PullFiles,
  type ThreadItem,
  type ThreadNotification,
  type ThreadSize,
  type ThreadState,
  type TimelineEvent,
  type UserAct,
  type WorkflowRun,
} from "./types.ts"

/** How long after a user action its requests are sent */
export const UNDO_MS = 5000
/** How long before the send the page stops offering Undo, so that a tap on a
 *  visible Undo arrives in time */
const UNDO_GRACE_MS = 1000
/** How often to sync while a page is in view, unless GitHub's X-Poll-Interval is longer */
export const POLL_MS = 60_000
const RATE_LIMIT_MS = 60_000
const OPEN_MS = 90_000
const WAIT_MS = 25_000
/** How long a page open goes without reading a repo's merge settings again */
const REPO_MERGE_MS = 60 * 60_000
type RepoMergeEntry = {
  at: number
  value: RepoMerge | null
  pending: Promise<RepoMerge | null> | null
}
/** How long before a workflow run notification its run can have ended. GitHub
 *  lists the notification about 25 seconds after the run. */
const RUN_MATCH_MS = 5 * 60_000
/** How many syncs look for a workflow run notification's run before it is a
 *  thread of its own */
const RUN_TRIES = 3
/** How long after sema first finds `same` at a sighting before a sync judges
 *  the sighting again, since a timeline can lag its notification */
const SAME_AGAIN_MS = 30_000

/** The workflow and branch from a workflow run notification's title (such
 *  as "CI workflow run failed for main branch"), or null */
export function failedRunTitle(title: string): { workflow: string; branch: string } | null {
  const [, workflow, branch] =
    title.match(/^(.+) workflow run failed for (.+) branch$/) ?? []
  return workflow && branch ? { workflow, branch } : null
}

/** What sema keeps about a failed `run` that is for no pull request, the
 *  subject of the notification `n` */
const runSubject = (n: ThreadNotification, run: WorkflowRun) => ({
  repo: n.repo,
  kind: n.subject.kind,
  number: null,
  title: `${run.name} failed on ${run.branch} at ${run.headSha.slice(0, 7)}`,
  url: run.url,
  state: null,
  author: null,
  createdAt: null,
  labels: [],
  size: null,
  body: null,
  bodyHtml: null,
  comment: null,
  headSha: run.headSha,
})

const isIssueOrPr = (t: { kind: string; number: number | null }): boolean =>
  t.number !== null && (t.kind === "Issue" || t.kind === "PullRequest")

const isPull = <T extends { kind: string; number: number | null }>(
  t: T,
): t is T & { number: number } => t.number !== null && t.kind === "PullRequest"

/** A pull request whose changed files to get, at the head commit `headSha` */
type FilesTarget = ThreadRef & { number: number; headSha: string | null }

/** A file's place in a pull request's diff on GitHub, whose anchor is the
 *  SHA-256 of the file's path */
const diffUrl = (pullUrl: string, path: string) =>
  `${pullUrl}/files#diff-${createHash("sha256").update(path).digest("hex")}`

/** The new items of a thread with no timeline to judge: none for a release,
 *  which has no comments, and unknown (null) for any other kind, such as a
 *  Discussion or an issue without a number, whose comments sema can't list */
const newsWithoutTimeline = (kind: string): NewsItem[] | null =>
  kind === "Release" ? [] : null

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

const subjectLogin = (s: Subject | null): string | null =>
  s?.user?.login ?? s?.author?.login ?? null

/** A thread as the log names it: owner/repo#number, or sema's id for it when
 *  it has no number */
const nameOf = (t: ThreadRef) =>
  t.number !== null ? `${t.repo}#${t.number}` : t.id !== null ? `thread ${t.id}` : t.repo

async function pool<T>(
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

/** Timestamp when `login` merged a PR, or null if not a PR or not merged by them */
export function mergedByUserAt(
  events: readonly TimelineEvent[],
  t: { kind: string },
  login: string,
): string | null {
  if (t.kind !== "PullRequest") return null
  return (
    events
      .flatMap((e) => (e.event === "merged" && e.who === login && e.at ? [e.at] : []))
      .sort()
      .at(-1) ?? null
  )
}

export interface Me {
  login: string
  name: string | null
}

const NOBODY: Me = { login: "", name: null }

/** Whether `me` performed `e`. A commit's `who` is its git author name, so a
 *  commit is attributed by that name matching the login or profile name. */
const byMe = (e: TimelineEvent, me: Me): boolean =>
  e.who !== null && (e.who === me.login || (e.event === "committed" && e.who === me.name))

const AUTO_MERGE_ENABLED = new Set([
  "auto_merge_enabled",
  "auto_squash_enabled",
  "auto_rebase_enabled",
])

/** The auto-merges in a timeline's `events`: the times of its merges that
 *  were auto-merges, and whether auto-merge is enabled after its last event.
 *  Auto-merge is enabled at a point when the latest event before it that
 *  enables or disables auto-merge is an enable. */
function autoMergesIn(events: readonly TimelineEvent[]) {
  const merges = new Set<string>()
  let enabled = false
  const dated = events.filter((e) => e.at !== null)
  for (const e of dated.sort((a, b) => (a.at! < b.at! ? -1 : a.at! > b.at! ? 1 : 0))) {
    if (AUTO_MERGE_ENABLED.has(e.event)) enabled = true
    else if (e.event === "auto_merge_disabled") enabled = false
    else if (e.event === "merged" && enabled) merges.add(e.at!)
  }
  return { merges, enabled }
}

/** A check of whether `me` performed an event in one timeline's `events`.
 *  An auto-merge's `merged` and `closed` events (see autoMergesIn) aren't
 *  `me`'s. GitHub records them as by whoever enabled auto-merge, but the pull
 *  request merges later, once its requirements are met, so the merge is news
 *  to the user. */
function ownIn(events: readonly TimelineEvent[], me: Me): (e: TimelineEvent) => boolean {
  const auto = autoMergesIn(events).merges
  return (e) =>
    byMe(e, me) &&
    !((e.event === "merged" || e.event === "closed") && e.at !== null && auto.has(e.at))
}

/** The kinds of the user's own items that show they were on the thread's page
 *  on GitHub */
const READ_EVENTS: ReadonlySet<string> = new Set([
  "commented",
  "reviewed",
  "review_comment",
  "closed",
  "merged",
])

/** How long before the user's comment or other action on GitHub an item with
 *  text to read isn't counted as read, since it may have arrived while the
 *  user was writing (see readByOwn) */
const READ_MARGIN_MS = 2 * 60_000

/** When the user was last on the thread's page on GitHub, as far as its
 *  timeline `events` show, and whether they read someone else's item `e`
 *  there. `at` is the time of the user's newest comment, review, review
 *  comment, close, or merge (see ownIn), or null. A push or a label change
 *  can be made without the page. An item was read when it is dated before
 *  `at`, or more than READ_MARGIN_MS before when it has text to read, since
 *  it can have come while the user was writing. A comment in a pending
 *  review isn't visible to others until the review is submitted, so a review
 *  comment is dated by the later of its date and its review's. */
export function readByOwn(
  events: readonly TimelineEvent[],
  me: Me,
): { at: string | null; read: (e: TimelineEvent) => boolean } {
  const own = ownIn(events, me)
  const at =
    events
      .flatMap((e) => (READ_EVENTS.has(e.event) && e.at && own(e) ? [e.at] : []))
      .sort()
      .at(-1) ?? null
  const reviews = new Map(
    events.flatMap((e) => (e.event === "reviewed" ? [[e.id, e.at] as const] : [])),
  )
  const read = (e: TimelineEvent) => {
    const review = e.reviewId === undefined ? null : reviews.get(e.reviewId)
    const shown = review && e.at && review > e.at ? review : e.at
    if (!at || !shown) return false
    return hasTextToRead(e)
      ? Date.parse(shown) + READ_MARGIN_MS < Date.parse(at)
      : shown < at
  }
  return { at, read }
}

const LATEST_EVENTS: Record<string, string> = {
  "issues/comments": "commented",
  "pulls/comments": "review_comment",
  reviews: "reviewed",
}

/** Whether `events` include the comment or review that a notification's
 *  latest_comment_url points to */
export function hasLatestComment(events: readonly TimelineEvent[], url: string): boolean {
  const m = url.match(/\/(issues\/comments|pulls\/comments|reviews)\/(\d+)$/)
  const event = m ? LATEST_EVENTS[m[1]!] : undefined
  return !!event && events.some((e) => e.event === event && e.id === Number(m![2]))
}

/** When `me` closed the thread and nobody else acted at or after that close,
 *  what the merged rule records: MERGED when the close came with the user's
 *  merge, which GitHub records as a merge and a close at the same time, and
 *  CLOSED otherwise. The close is the user's last close or merge, unless any
 *  reopen follows it. An undated event by someone else may be later, so it
 *  also counts. Commits don't count: GitHub adds no commits to a closed pull
 *  request, so a commit after the close comes with a reopen, which already
 *  rules out the close. An auto-merge isn't the user's merge (see ownIn). */
export function closedByOwn(events: readonly TimelineEvent[], me: Me): RuleMatch | null {
  const own = ownIn(events, me)
  const ends = events.filter((e) => ["closed", "merged", "reopened"].includes(e.event))
  const closedAt = ends
    .flatMap((e) => (e.event !== "reopened" && own(e) && e.at ? [e.at] : []))
    .sort()
    .at(-1)
  if (
    !closedAt ||
    ends.some((e) => e.event === "reopened" && (e.at ?? closedAt) >= closedAt) ||
    !events.every(
      (e) => e.event === "committed" || own(e) || (e.at !== null && e.at < closedAt),
    )
  )
    return null
  const merged = ends.some((e) => e.event === "merged" && own(e) && e.at === closedAt)
  return merged ? MERGED : CLOSED
}

/** True when the timeline shows `me` acting between the `previous` sighting
 *  and `updatedAt`, with no news by another actor in that window or after it,
 *  since a done would clear that too, and no undated news by another actor.
 *  On a first sighting (`previous` null), `me` must also have opened the
 *  thread. Other events by someone else, such as adding the thread to a
 *  project, don't count, since the thread page doesn't show them. Nor do
 *  label and milestone changes (see UNNOTIFIED_EVENTS), or items other than
 *  commits that the user read on GitHub (see readByOwn). Any event
 *  by `me` counts as acting. A commit is dated when it was written, not
 *  pushed, so a later sighting of a pull request needs both sightings' heads.
 *  With the same head, commits dated after the previous sighting was polled
 *  weren't pushed since, so they are left out. With a new head, it must be
 *  `me`'s commit. It shows only who pushed last, so the commits dated since
 *  still count. */
export function onlyOwn(
  events: readonly TimelineEvent[],
  t: { kind: string; author: string | null; updatedAt: string; headSha: string | null },
  previous: PreviousSighting | null,
  me: Me,
): boolean {
  if (!previous && t.author !== me.login) return false
  const own = ownIn(events, me)
  const pr = t.kind === "PullRequest" && previous
  if (pr && (!pr.headSha || !t.headSha)) return false
  const head = events.find((e) => e.event === "committed" && e.sha === t.headSha)
  const pushed = pr && pr.headSha !== t.headSha
  if (pushed && !(head && own(head))) return false
  const unpushed = pr && !pushed ? pr.polledAt : null
  const since = events.filter(
    (e) =>
      (!e.at || e.at > (previous?.updatedAt ?? "")) &&
      !(unpushed && e.event === "committed" && e.at && e.at > unpushed),
  )
  const { read } = readByOwn(events, me)
  return (
    since.some((e) => e.at && e.at <= t.updatedAt && own(e)) &&
    since.every(
      (e) =>
        own(e) ||
        !NEWS_EVENTS.has(e.event) ||
        UNNOTIFIED_EVENTS.has(e.event) ||
        (e.event !== "committed" && read(e)),
    )
  )
}

/** What sema found at a sighting since the `previous` one (see Found in
 *  AGENTS.md), from its timeline `events` and opening post, and `before`,
 *  the timeline stored for `previous` and the opening post then. Only the
 *  items the thread page lists (see newsOf) can make it `activity`,
 *  `changed`, or `same`.
 *
 *  An event is new when its key (see itemKey) isn't in the stored timeline.
 *  When the fetch at `previous` failed, the stored timeline was fetched later
 *  and can already have what came since, so an event dated after `previous`
 *  was polled is new too. A commit is dated when it was written, so only its
 *  key counts.
 *
 *  - `activity`: a new item by someone else, other than a label or
 *    milestone change, which GitHub sends no notification for (see
 *    UNNOTIFIED_EVENTS)
 *  - `own`: anything new by the user, of any kind, and no new item by
 *    someone else that is activity
 *  - `changed`: the only new items are someone else's label or milestone
 *    changes, or nothing is new and a listed item's text or resolved state,
 *    or the opening post, differs, or an item is gone
 *  - `same`: nothing the page lists differs other than reactions
 *
 *  Someone else's new item that the user read on GitHub (see readByOwn)
 *  counts as a label or milestone change does, unless it is a commit, which
 *  can be pushed after the user read the page. That holds with or without a
 *  stored timeline (see onlyOwn).
 *
 *  A first sighting, or a later one with no stored timeline to compare, is
 *  `own` when onlyOwn holds and `activity` otherwise. `added` has the keys of
 *  the new items that make it activity, by date when there is nothing to
 *  compare. `readText` is whether someone else has a new item with text to
 *  read that the user read, which keeps the own rule from acting (see
 *  Store.record). */
export function foundSince(
  events: TimelineEvent[],
  t: {
    kind: string
    author: string | null
    updatedAt: string
    headSha: string | null
    body: string | null
  },
  previous: PreviousSighting | null,
  before: { events: TimelineEvent[] | null; body: string | null },
  me: Me,
): { found: Found; added: string[]; readText: boolean } {
  const listed = (es: TimelineEvent[]) => newsOf(es, null, me.login)
  const own = ownIn(events, me)
  const byOthers = (es: TimelineEvent[]) =>
    listed(es).flatMap((e) =>
      own(e) || UNNOTIFIED_EVENTS.has(e.event) ? [] : [itemKey(e)],
    )
  // A commit is dated when it was written, so it can be pushed after the
  // user read the page
  const { read } = readByOwn(events, me)
  const unread = (e: TimelineEvent) => e.event === "committed" || !read(e)
  const readTextIn = (es: TimelineEvent[]) =>
    es.some((e) => !own(e) && hasTextToRead(e) && read(e))
  if (!previous || !before.events) {
    const dated = events.filter((e) => e.at && e.at > (previous?.updatedAt ?? ""))
    const found = onlyOwn(events, t, previous, me) ? "own" : "activity"
    return { found, added: byOthers(dated.filter(unread)), readText: readTextIn(dated) }
  }
  const was = new Map(before.events.map((e) => [itemKey(e), e]))
  const fresh = events.filter(
    (e) =>
      !was.has(itemKey(e)) ||
      (e.event !== "committed" && !!e.at && e.at > previous.polledAt),
  )
  const added = byOthers(fresh.filter(unread))
  const readText = readTextIn(fresh)
  if (added.length) return { found: "activity", added, readText }
  if (fresh.some(own)) return { found: "own", added, readText }
  const items = listed(events)
  const keys = new Set(items.map(itemKey))
  // A review thread's resolved state is unknown when it couldn't be read,
  // and in a timeline stored before sema kept unresolved ones
  const edited = items.some((e) => {
    const w = was.get(itemKey(e))
    const known = e.resolved !== undefined && w?.resolved !== undefined
    return !!w && (e.body !== w.body || (known && e.resolved !== w.resolved))
  })
  // With nothing new by the user or that is activity, a new listed item is
  // someone else's label or milestone change, or an item the user read
  const changed =
    listed(fresh).length > 0 ||
    edited ||
    listed(before.events).some((w) => !keys.has(itemKey(w))) ||
    (before.body !== null && t.body !== null && t.body !== before.body)
  return { found: changed ? "changed" : "same", added, readText }
}

/** The news since the user last cleared the thread, without the user's own items */
function newItems(
  events: TimelineEvent[],
  t: { kind: string },
  clearedSince: string | null,
  clearedActor: ClearActor | null,
  me: Me,
): { cleared: boolean; items: NewsItem[] } {
  const since = match(clearedActor)
    .with("merged", () => mergedByUserAt(events, t, me.login) ?? clearedSince)
    .with("user", "own", null, () => clearedSince)
    .exhaustive()
  const own = ownIn(events, me)
  const items = newsOf(events, since, me.login).filter((e) => !own(e))
  return { cleared: since !== null, items }
}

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

/** Fetch a notification's subject and optional latest comment from GitHub.
 *  When either is gone (404 or 410), its detail is the `stored` thread's.
 *  The body of a subject never fetched is null, unlike an empty one (""). */
export async function fetchThreadSubject(
  github: Pick<GitHubClient, "getSubject">,
  n: ThreadNotification,
  stored: ThreadDetail | null = null,
): Promise<Omit<FetchedSighting, "news" | "found" | "closedOwn" | "filter" | "events">> {
  const { subject, repo } = n
  const number = Number(subject.url?.match(/\/(?:issues|pulls)\/(\d+)$/)?.[1]) || null
  const s = subject.url ? await github.getSubject(subject.url) : null
  const commentUrl = latestCommentOf(n)
  const c = commentUrl ? await github.getSubject(commentUrl) : null

  const size: ThreadSize | null =
    s?.additions !== undefined
      ? { additions: s.additions, deletions: s.deletions ?? 0, files: s.changed_files ?? 0 }
      : null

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
      ? {
          url: s?.html_url ?? `https://github.com/${repo}`,
          state: normalizeState(s, subject.kind),
          author: subjectLogin(s),
          createdAt: s?.published_at ?? s?.created_at ?? null,
          labels: s?.labels?.map((l) => l.name) ?? [],
          size,
          body: s ? (s.body ?? "") : null,
          bodyHtml: s?.body_html ?? null,
        }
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

export interface InboxOptions {
  /** The store, whose mode is the inbox's */
  store: Store
  github: GitHubClient
  skipRepos?: string[]
  filtersPath?: string | null
  /** How long after a user action its requests are sent. The page offers
   *  Undo until UNDO_GRACE_MS before then. */
  undoMs?: number
  waitMs?: number
  /** How often to sync while no page has requested the inbox recently. With 0,
   *  the default, the inbox syncs only while a page is in view. */
  idleSyncMs?: number
  /** The owners with a fine-grained token, which a merge needs */
  fineGrainedOwners?: Iterable<string>
}

/** A user action held in memory until its requests are sent: the threads not
 *  yet sent, each with the sighting it was made for (its newest when the user
 *  acted), and its timer */
interface Held {
  act: UserAct
  threads: ShownThread[]
  /** Whether Undo can still drop it, which ends at its deadline */
  undoable: boolean
  /** When it was past its deadline, by Date.now() */
  dueAt: number
  timer: ReturnType<typeof setTimeout> | undefined
}

export class Inbox {
  readonly mode: Mode
  #store: Store
  #github: GitHubClient
  #skipRepos: Set<string>
  /** The lowercase owners with a fine-grained token */
  #fineGrainedOwners: Set<string>
  #filtersPath: string | null
  #filters: LoadedFilters = { rules: [], error: null }
  /** filters.json's modification time when it was loaded, null when it was
   *  absent, and undefined before the first load */
  #filtersMtime: number | null | undefined
  #undoMs: number
  #waitMs: number
  #idleSyncMs: number
  #version = 0
  #waiters = new Set<() => void>()
  /** The end of the queue, which runs syncs and the sends of held actions one
   *  at a time */
  #queue: Promise<void> = Promise.resolve()
  /** A sync that sync() queued and that hasn't started */
  #nextSync: Promise<boolean> | null = null
  /** Whether the queued sync bypasses If-Modified-Since, as asked by any of
   *  the callers it is for */
  #nextForce = false
  /** Whether a sync is running */
  #syncing = false
  /** Whether a sync the user asked for is queued or running */
  #asked = false
  #syncTimer: ReturnType<typeof setTimeout> | undefined
  #pollMs = POLL_MS
  #lastAsked = 0
  #syncedAt = 0
  /** When the last sync that listed the inbox started, and whether it
   *  fetched everything */
  #pulled = { at: -1, complete: false }
  /** Until when GitHub throttles requests: no sync or send starts before then */
  #notBefore = 0
  /** Each repo's merge settings, by its lowercase name: when they were last
   *  read, the `value` of the last read that settled, and the read in
   *  flight, if any. In memory only, since GitHub has them and they rarely
   *  change. */
  #repoMerge = new Map<string, RepoMergeEntry>()
  #error: string | null = null
  /** Held actions, by a random id that the page has for Undo */
  #held = new Map<string, Held>()
  /** Each thread's last failed user request, until the user acts on it again,
   *  the user dismisses the error, or the thread leaves the inbox */
  #errors = new Map<number, SendError>()
  #closed = false
  #boot = `${Date.now()}`
  #me: Promise<Me> | null = null
  /** What #me resolved to */
  #viewer: Me | null = null
  /** Timeline fetches for display in flight, by `id@updatedAt` */
  #fetching = new Map<string, Promise<TimelineEvent[]>>()
  /** Sightings, by id, that the merged rule has judged or gave up on */
  #checkedClosed = new Set<number>()
  /** Failed timeline fetches for the merged rule, by sighting */
  #closedFailures = new Map<number, number>()
  /** Failed fetches of pull requests' changed files, by `owner/repo#number@headSha` */
  #fileFailures = new Map<string, number>()
  /** How many syncs have found no run for a workflow run notification, by
   *  `notification@updatedAt` */
  #runTries = new Map<string, number>()
  /** For each notification with a sighting that isn't stored yet because
   *  sema found `same` there, the sighting's time and when, by Date.now(),
   *  sema first found `same` (see #sameStands) */
  #sameAt = new Map<string, { updatedAt: string; at: number }>()
  /** The sighting at which each notification was last logged as kept */
  #keptAt = new Map<string, string>()
  /** Rules' dones that GitHub accepted only some requests of, or that a held
   *  action or a throttle kept from being sent, by thread, to send at the
   *  next sync */
  #unfinished = new Map<number, RuleDone>()
  /** The time of each notification in GitHub's latest listing, by GitHub's
   *  id, including those in skipped repos */
  #listed: Map<string, string> | null = null
  #backfilling: Promise<void> | null = null
  #backfillTried = new Set<string>()
  /** Whether each inbox thread has activity the user hasn't seen (see
   *  #unseen), for the inbox at #unseenVersion */
  #unseenItems = new Map<number, boolean>()
  #unseenVersion = -1

  constructor(options: InboxOptions) {
    this.mode = options.store.mode
    this.#store = options.store
    // A throttled read holds back every later request, as a throttled write does
    const github = options.github
    const read = <T>(request: Promise<T>) =>
      request.catch((e: unknown) => {
        this.#throttle(e)
        throw e
      })
    this.#github = {
      listInbox: (since) => read(github.listInbox(since)),
      getSubject: (url) => read(github.getSubject(url)),
      getBodyHtml: (repo, number, item) => read(github.getBodyHtml(repo, number, item)),
      getComment: (repo, id) => read(github.getComment(repo, id)),
      getReactors: (repo, comment) => read(github.getReactors(repo, comment)),
      getTimeline: (repo, number) => read(github.getTimeline(repo, number)),
      getReviewComments: (repo, number) => read(github.getReviewComments(repo, number)),
      getFiles: (repo, number) => read(github.getFiles(repo, number)),
      getResolvedThreads: (repo, number) => read(github.getResolvedThreads(repo, number)),
      listRuns: (repo) => read(github.listRuns(repo)),
      viewer: () => read(github.viewer()),
      getMergeInfo: (repo, number) => read(github.getMergeInfo(repo, number)),
      getAutoMerge: (repo, number) => read(github.getAutoMerge(repo, number)),
      getRepoMerge: (repo) => read(github.getRepoMerge(repo)),
      merge: (repo, number, sha, method) => github.merge(repo, number, sha, method),
      enableAutoMerge: (repo, nodeId, sha, method) =>
        github.enableAutoMerge(repo, nodeId, sha, method),
      disableAutoMerge: (repo, nodeId) => github.disableAutoMerge(repo, nodeId),
      write: (op, notificationId) => github.write(op, notificationId),
    }
    this.#skipRepos = new Set((options.skipRepos ?? []).map((r) => r.toLowerCase()))
    this.#fineGrainedOwners = new Set(
      [...(options.fineGrainedOwners ?? [])].map((o) => o.toLowerCase()),
    )
    this.#filtersPath = options.filtersPath ?? null
    this.#undoMs = options.undoMs ?? UNDO_MS
    this.#waitMs = options.waitMs ?? WAIT_MS
    this.#idleSyncMs = options.idleSyncMs ?? 0
    // Fetch the viewer now, since the rows' dots depend on it and a sync that
    // finds nothing new doesn't fetch it
    this.#who().catch(() => {})
    this.#scheduleSync()
  }

  #changed() {
    this.#version++
    for (const wake of this.#waiters) wake()
  }

  /** Load filters.json when it is new or its modification time changed */
  async #loadFilters() {
    if (!this.#filtersPath) return
    const mtime = await stat(this.#filtersPath).then(
      (s) => s.mtimeMs,
      () => null,
    )
    if (this.#filtersMtime !== undefined && mtime === this.#filtersMtime) return
    this.#filtersMtime = mtime
    this.#filters = await readFiltersFile(this.#filtersPath)
  }

  /** Return the current inbox view. When `since` matches the current version,
   *  waits up to `waitMs` for the next state change before responding. A
   *  request from a page `inBackground`, such as one in a background tab,
   *  doesn't count as a page asking, so it leaves syncs at the idle interval. */
  async view(
    since: number | null = null,
    inBackground = false,
  ): Promise<Omit<InboxView, "build">> {
    if (this.#closed) throw new Error("Inbox is closed")
    if (!inBackground) {
      this.#lastAsked = Date.now()
      this.#scheduleSync()
    }
    if (since === this.#version) {
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer)
          this.#waiters.delete(wake)
          resolve()
        }
        const timer = setTimeout(wake, this.#waitMs)
        this.#waiters.add(wake)
      })
    }
    if (!inBackground) this.#lastAsked = Date.now()

    const hidden = this.#hidden()
    const inbox = this.#store.inboxRows()
    // A thread that left the inbox some other way has nothing left to retry
    const present = new Set(inbox.map((r) => r.id))
    for (const id of this.#errors.keys()) if (!present.has(id)) this.#errors.delete(id)
    const rows = await Promise.all(
      inbox
        .filter((r) => !hidden.has(r.id))
        .map(async ({ opened, ...r }) => ({
          ...r,
          unseen: await this.#unseen(r.id, opened, r.updatedAt),
        })),
    )
    if (!this.#syncing) this.#backfillTimelines()

    return {
      boot: this.#boot,
      version: this.#version,
      mode: this.mode,
      rows,
      // Only a sync the user asked for, or the first one, is the page's business
      syncing:
        (this.#syncing || this.#nextSync !== null) &&
        (this.#asked || this.#store.meta("synced_at") === null),
      syncedAt: this.#store.meta("synced_at"),
      error: this.#error,
      filterError: this.#filters.error,
      failures: [...this.#errors.values()],
    }
  }

  /** Whether an inbox thread has activity the user hasn't seen. It has none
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
  async #unseen(id: number, opened: boolean, shownAt: string): Promise<boolean> {
    const version = this.#version
    if (this.#unseenVersion !== version) {
      this.#unseenItems.clear()
      this.#unseenVersion = version
    }
    let unseen = this.#unseenItems.get(id)
    if (unseen === undefined) {
      const t = this.#store.threadData(id)
      const activity = t && (await this.#activity(t, true))
      const readAt = activity?.readAt
      const read =
        opened || (!!readAt && Date.parse(shownAt) + READ_MARGIN_MS < Date.parse(readAt))
      unseen =
        !read || !!activity?.items.some((e) => !e.seen && !UNNOTIFIED_EVENTS.has(e.event))
      if (this.#unseenVersion === version) this.#unseenItems.set(id, unseen)
    }
    return unseen
  }

  /** The sync status for GET /api/health. Unlike view, it doesn't count as a
   *  page asking, so the sync interval stays the idle one. */
  health(): Omit<Health, "uptimeSeconds"> {
    return {
      mode: this.mode,
      schemaVersion: SCHEMA_VERSION,
      syncedAt: this.#store.meta("synced_at"),
      error: this.#error,
    }
  }

  /** The threads of held actions, each with the sighting it was made for */
  #heldThreads(): ShownThread[] {
    return [...this.#held.values()].flatMap((h) => h.threads)
  }

  /** The threads of held actions on which nothing has arrived since the
   *  page showed them (see Store.unchanged), which the view leaves out */
  #hidden(): Set<number> {
    return new Set(
      this.#heldThreads().flatMap((t) =>
        this.#store.unchanged(t.id, t.arrived) ? [t.id] : [],
      ),
    )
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
    if (this.#closed) throw new Error("Inbox is closed")
    const t = this.#store.threadData(id)
    if (!t) return null
    const d = t.detail
    const refreshable = t.privateRepo !== false && isIssueOrPr(d)
    const refresh = refreshable && !storedOnly
    const canMerge = d.inbox && d.state === "open" && this.#mergeRefusal(d) === null
    const [activity, files, bodyHtml, repoMerge] = await Promise.all([
      this.#activity(t, storedOnly, refresh),
      this.#pageFiles(t, storedOnly),
      refresh ? this.#freshHtml(d, d.bodyHtml) : d.bodyHtml,
      canMerge ? this.#repoMergeOf(d.repo, storedOnly) : null,
    ])
    if (!activity || files === undefined) return null
    if (storedOnly && activity.preview && activity.preview.state !== "ready") return null
    const { readAt: _readAt, ...shown } = activity
    const content = {
      ...d,
      bodyHtml,
      ...shown,
      files,
      canMerge,
      mergeMethods: repoMerge?.methods ?? null,
      autoMergeAllowed: repoMerge?.autoMergeAllowed ?? null,
    }
    if (t.privateRepo === false) return withPermanentUploads(content)
    const stale = [bodyHtml, ...activity.items.map((e) => e.bodyHtml)].some(hasSignedUpload)
    return storedOnly && refreshable && stale ? null : content
  }

  /** `html` as it is, or when it has a signed upload address, as GitHub
   *  renders it now for the opening post of the issue or pull request `t`, or
   *  for its `item`. It stays as it is during a throttle or when the fetch
   *  fails. A failed fetch is logged. */
  async #freshHtml(
    t: ThreadRef,
    html: string | null,
    item?: { event: string; id: number },
  ): Promise<string | null> {
    if (!hasSignedUpload(html) || Date.now() < this.#notBefore) return html
    try {
      return (await this.#github.getBodyHtml(t.repo, t.number!, item)) ?? html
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
   *  from the comment as GitHub has it now. The stored one stays during a
   *  throttle or when the fetch fails. A failed fetch is logged. */
  async #preview(
    t: ThreadRef,
    events: TimelineEvent[],
    fetch: boolean,
  ): Promise<Preview | null> {
    const comment = vercelComment(events)
    const stored = previewOf(comment?.body)
    const id = comment?.id
    if (!fetch || !stored || stored.state === "ready" || id === undefined) return stored
    if (Date.now() < this.#notBefore) return stored
    try {
      return previewOf(await this.#github.getComment(t.repo, id)) ?? stored
    } catch (e) {
      logError(`couldn't refresh the Vercel preview of ${nameOf(t)}: ${errorMessage(e)}`)
      return stored
    }
  }

  /** A pull request's changed files for its page (see #pageFiles), or null
   *  for an unknown thread or anything but a pull request */
  async files(id: number): Promise<PullFiles | null> {
    if (this.#closed) throw new Error("Inbox is closed")
    const t = this.#store.threadData(id)
    return t && ((await this.#pageFiles(t, false)) ?? null)
  }

  /** Who reacted to `comment` in the thread `id`, as GitHub has it now, or
   *  null when the thread is unknown or isn't an issue or pull request.
   *  Nothing is stored. Throws GitHub's error. */
  async reactors(id: number, comment: CommentRef): Promise<Reactors | null> {
    if (this.#closed) throw new Error("Inbox is closed")
    const t = this.#store.threadData(id)?.detail
    return t && isIssueOrPr(t) ? this.#github.getReactors(t.repo, comment) : null
  }

  /** Whether the user has cleared a thread, the items its page lists, its
   *  Vercel preview (see #preview), and when the user was last on its page
   *  on GitHub (see readByOwn).
   *  With `storedOnly`, they come from what is already known, and are null
   *  when that isn't enough. With `refresh`, the items have fresh HTML (see
   *  #freshHtml). */
  async #activity(
    t: StoredThread,
    storedOnly: boolean,
    refresh = false,
  ): Promise<{
    cleared: boolean
    items: ThreadItem[]
    preview: Preview | null
    autoMerge: boolean
    readAt: string | null
  } | null> {
    const d = t.detail
    if (!isIssueOrPr(d))
      return {
        cleared: t.clearedSince !== null,
        items: [],
        preview: null,
        autoMerge: false,
        readAt: null,
      }
    const [me, events] = await Promise.all(
      storedOnly
        ? [this.#viewer, this.#store.timeline(d.id, t.newestUpdatedAt)]
        : [
            this.#who().catch(() => NOBODY),
            this.#events({ ...d, number: d.number!, updatedAt: t.newestUpdatedAt }),
          ],
    )
    if (!me || !events) return null
    if (this.#closed) throw new Error("Inbox is closed")
    const { cleared, items: news } = newItems(events, d, t.clearedSince, t.clearedActor, me)
    const seen = this.#store.seenKeys(d.id)
    // All the activity, with the user's own, what came before the last clear,
    // and what the user read on GitHub (see readByOwn) as seen
    const fresh = new Set(news.map(itemKey))
    const all = newsOf(events, null, me.login)
    const { at: readAt, read } = readByOwn(events, me)
    const items = all.map((e) =>
      toThreadItem(e, seen.has(itemKey(e)) || !fresh.has(itemKey(e)) || read(e)),
    )
    const listed = threadViewItems(items, cleared, all)
    const preview = await this.#preview(d, events, !storedOnly)
    const { enabled: autoMerge } = autoMergesIn(events)
    if (!refresh) return { cleared, items: listed, preview, autoMerge, readAt }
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
      preview,
      autoMerge,
      readAt,
    }
  }

  /** A pull request's changed files for its page, each with its place in the
   *  diff on GitHub: stored for the head commit of its newest sighting, or
   *  else fetched and stored, or the error from fetching them. Null for
   *  anything but a pull request. With `storedOnly`, undefined when none are
   *  stored. */
  async #pageFiles(
    t: StoredThread,
    storedOnly: boolean,
  ): Promise<PullFiles | null | undefined> {
    const d = t.detail
    if (!isPull(d)) return null
    let files = this.#store.files(d.id, t.headSha)
    if (files === undefined) {
      if (storedOnly) return undefined
      try {
        files = await this.#github.getFiles(d.repo, d.number)
      } catch (e) {
        return { error: errorMessage(e) }
      }
      if (!this.#closed) this.#store.saveFiles(d.id, t.headSha, files)
    }
    return { list: files && files.map((f) => ({ ...f, url: diffUrl(d.url, f.path) })) }
  }

  /** The merge settings of `repo` for a page that offers Merge, as last read.
   *  They are read again from GitHub when they are an hour old or were never
   *  read, except for `storedOnly`, which never reads or waits for a read in
   *  flight. Other pages share a read in flight. A failed read is logged,
   *  keeps the settings as they were, or null, and isn't tried again for an
   *  hour. */
  async #repoMergeOf(repo: string, storedOnly: boolean): Promise<RepoMerge | null> {
    const key = repo.toLowerCase()
    const known = this.#repoMerge.get(key)
    if (known?.pending && !storedOnly) return known.pending
    const fresh = known && Date.now() - known.at < REPO_MERGE_MS
    if (storedOnly || fresh || Date.now() < this.#notBefore) return known?.value ?? null
    const entry: RepoMergeEntry = {
      at: Date.now(),
      value: known?.value ?? null,
      pending: null,
    }
    entry.pending = this.#github
      .getRepoMerge(repo)
      .then(
        (value) => (entry.value = value),
        (e: unknown) => {
          logError(`couldn't read the merge settings of ${repo}: ${errorMessage(e)}`)
          return entry.value
        },
      )
      .finally(() => (entry.pending = null))
    this.#repoMerge.set(key, entry)
    return entry.pending
  }

  /** Keep `repo`'s merge settings from a read of what a merge needs */
  #noteRepoMerge(repo: string, { methods, autoMergeAllowed }: RepoMerge) {
    const value = { methods, autoMergeAllowed }
    this.#repoMerge.set(repo.toLowerCase(), { at: Date.now(), value, pending: null })
  }

  /** Why sema can't ask GitHub to merge `t`, or null when it can: it isn't a
   *  pull request, its repo is in skipRepos, for which nothing is sent, or
   *  sema has no fine-grained token for its owner */
  #mergeRefusal(t: ThreadRef & { kind: string }) {
    const owner = t.repo.split("/")[0]!
    return !isPull(t)
      ? "it isn't a pull request"
      : this.#skipRepos.has(t.repo.toLowerCase())
        ? `${t.repo} is in skipRepos`
        : !this.#fineGrainedOwners.has(owner.toLowerCase())
          ? `sema has no fine-grained token for ${owner}`
          : null
  }

  /** The pull request `id` when sema can ask GitHub to merge it, or why it
   *  can't (see #mergeRefusal), or null for an unknown thread */
  #mergeable(id: number) {
    if (this.#closed) throw new Error("Inbox is closed")
    const t = this.#store.threadData(id)?.detail
    if (!t) return null
    const why = this.#mergeRefusal(t)
    return isPull(t) && !why ? t : { refused: `Can't merge ${nameOf(t)}: ${why}` }
  }

  /** What the merge of the pull request `id` needs from GitHub (see
   *  GitHubClient.getMergeInfo), why sema can't merge it, or null for an
   *  unknown thread. Throws GitHub's error. */
  async mergeInfo(id: number): Promise<MergeInfo | { refused: string } | null> {
    const m = this.#mergeable(id)
    if (!m || "refused" in m) return m
    const info = await this.#github.getMergeInfo(m.repo, m.number)
    this.#noteRepoMerge(m.repo, info)
    return { headSha: info.headSha, state: info.state, methods: info.methods }
  }

  /** Merge the pull request `id` at its head commit `sha` with `method`, and
   *  wake the sync when GitHub accepts it (see wake), or in simulate, only
   *  log that it would have been sent. Nothing is stored: the merge comes in
   *  the pull request's timeline at its next notification. Returns why sema can't merge it, or
   *  null for an unknown thread. Throws GitHub's error. */
  async merge(
    id: number,
    sha: string,
    method: MergeMethod,
  ): Promise<{ ok: true } | { refused: string } | null> {
    const m = this.#mergeable(id)
    if (!m || "refused" in m) return m
    const { repo, number } = m
    await this.#sendAtOnce(`merge ${nameOf(m)}`, `by ${method} at ${sha}`, () =>
      this.#github.merge(repo, number, sha, method),
    )
    return { ok: true }
  }

  /** Enable the auto-merge of the pull request `id` with the first merge
   *  method its repo allows, or disable it, and wake the sync when GitHub
   *  accepts it (see wake), or in simulate, only log that it would have been
   *  sent. What GitHub has decides first: enabling refuses a pull request
   *  that is a draft, is merged or closed, or has conflicts, or whose repo
   *  doesn't allow auto-merge, and sends nothing when auto-merge is already
   *  as asked. It also refuses one that can merge now, clean or unstable,
   *  which GitHub would refuse. A refusal is in words that follow "Couldn't
   *  enable auto-merge: ". Nothing is stored. Returns the method of the
   *  auto-merge, null once it is disabled, why sema refused, or null for an
   *  unknown thread. Throws GitHub's error. */
  async autoMerge(
    id: number,
    enable: boolean,
  ): Promise<AutoMerge | { refused: string } | null> {
    const m = this.#mergeable(id)
    if (!m || "refused" in m) return m
    const { repo, number } = m
    if (!enable) {
      const { nodeId, autoMerge } = await this.#github.getAutoMerge(repo, number)
      if (autoMerge) {
        await this.#sendAtOnce(`disable auto-merge ${nameOf(m)}`, "", () =>
          this.#github.disableAutoMerge(repo, nodeId),
        )
      }
      return { method: null }
    }
    const info = await this.#github.getMergeInfo(repo, number)
    this.#noteRepoMerge(repo, info)
    if (info.autoMerge) return { method: info.autoMerge }
    const method = info.methods[0]
    const name = nameOf(m)
    const refused = !info.autoMergeAllowed
      ? `${repo} doesn't allow auto-merge`
      : match(info.state)
          .with("draft", () => `${name} is a draft`)
          .with("merged", () => `${name} is already merged`)
          .with("closed", () => `${name} is closed`)
          .with("dirty", () => `${name} has conflicts with its base branch`)
          .with(
            "clean",
            "unstable",
            () => `${name} can merge now, so auto-merge has nothing to wait for`,
          )
          .otherwise(() => null)
    if (refused) return { refused }
    if (!method) return { refused: `${repo} allows no merge method` }
    await this.#sendAtOnce(
      `enable auto-merge ${nameOf(m)}`,
      `by ${method} at ${info.headSha}`,
      () => this.#github.enableAutoMerge(repo, info.nodeId, info.headSha, method),
    )
    return { method }
  }

  /** Send a merge or auto-merge request for the user with `send` now, not
   *  held as Done is, log it as `what` and then `how`, and wake the sync
   *  when GitHub accepts it (see wake), or in simulate, only log that it
   *  would have been sent */
  async #sendAtOnce(what: string, how: string, send: () => Promise<void>) {
    const line = `user ${what}${how && ` ${how}`}`
    if (this.mode === "simulate") {
      log(`action ${line}, simulated: nothing sent`)
      return
    }
    try {
      await send()
    } catch (e) {
      const result = this.#throttle(e) ? "throttled" : "failed"
      logError(`request ${what} ${result}: ${errorMessage(e)}`)
      throw e
    }
    log(`action ${line}`)
    this.wake()
  }

  /** A page of the threads that aren't in the inbox (see Store.doneRows) */
  done(before: number | null, limit: number): DoneView {
    if (this.#closed) throw new Error("Inbox is closed")
    return this.#store.doneRows(before, limit)
  }

  /** Note that a page came back into view, so that syncs are at the poll
   *  interval again, and sync now if one is due (see #scheduleSync) */
  wake() {
    if (this.#closed) return
    this.#lastAsked = Date.now()
    this.#scheduleSync()
  }

  /** Queue a GitHub inbox sync, unless one is queued and hasn't started.
   *  `force` bypasses If-Modified-Since, also for a queued sync it joins.
   *  Resolves to whether the sync fetched everything. */
  sync(force = false): Promise<boolean> {
    if (this.#closed) return Promise.resolve(false)
    if (force) this.#backfillTried.clear()
    clearTimeout(this.#syncTimer)
    this.#nextForce ||= force
    this.#asked ||= force
    this.#nextSync ??= this.#run(() => {
      const forced = this.#nextForce
      this.#nextSync = null
      this.#nextForce = false
      return this.#sync(forced)
    })
    this.#changed()
    return this.#nextSync
  }

  /** Sync, as a task in the queue, and resolve to whether it fetched
   *  everything. A failure is the view's error. During a throttle or after
   *  close, it requests nothing and resolves to false, and a throttle's sync
   *  is scheduled for GitHub's retry time. */
  #sync(force = false): Promise<boolean> {
    if (this.#closed) return Promise.resolve(false)
    if (Date.now() < this.#notBefore) {
      this.#changed()
      this.#scheduleSync()
      return Promise.resolve(false)
    }
    const started = performance.now()
    const at = Date.now()
    this.#syncing = true
    this.#changed()
    return this.#pull(force, started)
      .then((complete) => {
        this.#pulled = { at, complete }
        return complete
      })
      .catch((e: unknown) => {
        const message = errorMessage(e)
        this.#error = message
        logError(`sync ${Math.round(performance.now() - started)}ms failed: ${message}`)
        return false
      })
      .finally(() => {
        this.#syncing = false
        if (force) this.#asked = false
        this.#syncedAt = Date.now()
        if (this.#closed) return
        this.#changed()
        this.#scheduleSync()
      })
  }

  /** Sync now if a sync is due, or set the timer for when it will be. A sync
   *  is due a poll interval after the last one ended while a page in view has
   *  requested the inbox recently, or an idle interval after it otherwise. It
   *  is never due before GitHub's poll interval or a rate limit's retry time. */
  #scheduleSync() {
    clearTimeout(this.#syncTimer)
    if (this.#closed || this.#syncing || this.#nextSync) return
    const open = Date.now() - this.#lastAsked < OPEN_MS
    const every = open ? this.#pollMs : this.#idleSyncMs
    if (!every) return
    const at = Math.max(this.#syncedAt + Math.max(every, this.#pollMs), this.#notBefore)
    if (at <= Date.now()) void this.sync()
    else this.#syncTimer = setTimeout(() => this.#scheduleSync(), at - Date.now())
  }

  /** List and record the inbox, mark done what the rules decide (see
   *  #markDone), and log what the sync did: how many notifications GitHub
   *  listed and how many were new sightings, what the rules marked done, and
   *  how long it took since `started` */
  async #pull(force: boolean, started: number): Promise<boolean> {
    const db = this.#store
    await this.#loadFilters()
    const listing = await this.#github.listInbox(force ? null : db.meta("last_modified"))
    const failed: string[] = []
    const fetchedIds = new Set<number>()
    let newSightings = 0
    const decided: RuleDone[] = []
    const threads = (listing?.threads ?? []).filter(
      (n) => !this.#skipRepos.has(n.repo.toLowerCase()),
    )
    const listed = new Map(threads.map((n) => [n.id, n]))
    // Closed inbox issues and PRs that the merged rule hasn't judged at the
    // sighting it judges (see Store.inboxClosed), while sema has all of the
    // thread and this listing has the notifications a done would be for (see
    // #unchanged): one whose timeline couldn't be fetched, or one whose
    // decision a later arrival voided
    const unjudged = () =>
      db
        .inboxClosed()
        .filter(
          (c) =>
            this.#unchanged(c.id, { listed: true }) && !this.#checkedClosed.has(c.sighting),
        )

    if (listing) {
      this.#pollMs = listing.pollSeconds * 1000
      this.#listed = new Map(listing.threads.map((n) => [n.id, n.updatedAt]))
      if (this.#closed) return false
      // Every listed thread, including those in skipped repos, so that a
      // request for a thread now listed in a skipped repo is not sent
      db.setListedRepos(listing.threads)
    }
    const known = db.notificationsAt()
    const changed = threads.filter((n) => known.get(n.id) !== n.updatedAt)
    const runs = await this.#listRuns(changed)
    // Workflow run notifications whose run this sync didn't find
    let waiting = 0
    // Sightings that found nothing, to judge again (see #sameStands)
    let judgeAgain = 0

    // Workflow run notifications go after the others, so that a pull request
    // in the same listing has its head commit stored. Notifications about the
    // same subject go one after another, so that each is judged with the one
    // before it stored.
    const isRun = (n: ThreadNotification) => n.subject.kind === "CheckSuite"
    const batches = [changed.filter((n) => !isRun(n)), changed.filter(isRun)]
    for (const batch of listing ? batches : []) {
      const bySubject = new Map<string, { n: ThreadNotification; run?: WorkflowRun }[]>()
      for (const listed of batch) {
        if (Date.now() < this.#notBefore) {
          failed.push("held until GitHub's retry time")
          continue
        }
        const about = isRun(listed)
          ? this.#runOf(listed, runs.tried.has(listed.repo))
          : { n: listed }
        if (!about) {
          waiting++
          continue
        }
        const key = subjectKey(about.n, about.run)
        bySubject.set(key, [...(bySubject.get(key) ?? []), about])
      }
      await pool([...bySubject], 8, async ([key, group]) => {
        for (const { n, run } of group) {
          if (this.#closed) return
          const storedId = db.threadOf(n.id, key)
          if (storedId !== null) fetchedIds.add(storedId)
          if (Date.now() < this.#notBefore) {
            failed.push("held until GitHub's retry time")
            continue
          }
          try {
            const stored = storedId === null ? null : db.threadData(storedId)
            const subject = run
              ? runSubject(n, run)
              : await fetchThreadSubject(this.#github, n, stored?.detail)
            const t = { ...subject, id: storedId, updatedAt: n.updatedAt }
            const [judged, files] = await Promise.all([
              this.#judge({
                ...t,
                reason: n.reason,
                latestCommentUrl: latestCommentOf(n),
                previousBody: stored?.detail.body ?? null,
              }),
              isPull(t) ? this.#changedFiles(t) : undefined,
            ])
            // A failed run is activity by someone other than the user,
            // whatever else the timeline has
            const found = n.reason === "ci_activity" ? "activity" : judged.found
            if (found === "same" && !this.#sameStands(n)) {
              judgeAgain++
              continue
            }
            this.#sameAt.delete(n.id)
            const filter = await this.#filter(
              {
                ...t,
                notification: n.id,
                reason: n.reason,
                cleared: !!stored?.clearedSince,
                events: judged.events ?? null,
                items: judged.news,
              },
              async () => files,
            )
            if (this.#closed) return
            const fetched = { ...subject, ...judged, found, filter, files }
            const { id, sighting, rule } = db.record(n, fetched, key)
            fetchedIds.add(id)
            if (sighting !== null) {
              newSightings++
              // The closed-thread sweep retries only a sighting that couldn't
              // be judged here
              if (judged.events) this.#checkedClosed.add(sighting)
              else if (judged.failure)
                this.#closedFailed({ ...t, id }, sighting, judged.failure)
            }
            if (rule) decided.push(rule)
          } catch (e) {
            failed.push(errorMessage(e))
          }
        }
      })
    }

    if (this.#closed) return false
    if (listing) {
      // Judge again with a freshly fetched timeline, except a sighting this
      // sync just tried
      const candidates = unjudged().filter((c) => !fetchedIds.has(c.id))
      const me = candidates.length ? await this.#who().catch(() => null) : null
      if (me && !this.#closed) {
        await pool(candidates, 4, async (c) => {
          if (Date.now() < this.#notBefore) return
          const n = listed.get(c.notification)!
          const events = await this.#fetchEvents(c, latestCommentOf(n)).catch(
            (e: unknown) => this.#closedFailed(c, c.sighting, e),
          )
          if (!events) return
          this.#checkedClosed.add(c.sighting)
          const closed = closedByOwn(events, me)
          if (!closed) return
          const news = newsOf(events, db.previousSeen(c.id, c.updatedAt), me.login)
          const why = whyOf(closed, { reason: n.reason, title: n.subject.title }, news)
          const done = db.ruleDone({ actor: "merged", id: c.id, sighting: c.sighting, why })
          if (done) decided.push(done)
        })
      }
    }

    if (!this.#closed) decided.push(...(await this.#sweepFilters(fetchedIds)))
    const marked = await this.#markDone(decided)

    if (this.#closed) return false
    // A full listing at the next sync while the merged rule has a thread to
    // judge again, a notification has no run yet, or a sighting is to be
    // judged again
    if (listing && !failed.length) {
      const again = unjudged().length || waiting || judgeAgain
      db.setMeta("last_modified", again ? null : listing.lastModified)
    }
    db.setMeta("synced_at", new Date().toISOString())
    // A failed listing of runs is shown, but the sync still counts as
    // complete, since it has every notification it could have
    const fetchError =
      failed.length &&
      `Couldn't fetch ${failed.length} thread${failed.length === 1 ? "" : "s"}: ${failed[0]}`
    this.#error = [fetchError || [], ...runs.errors].flat().join("; ") || null
    const rules = Object.entries(Object.groupBy(marked, (r) => r.actor)).map(
      ([actor, dones]) => `${actor} ${dones?.length}`,
    )
    const parts = [
      listing ? `${listing.threads.length} listed, ${newSightings} new` : "not modified",
      ...(waiting ? [`${waiting} waiting for their workflow run`] : []),
      ...(judgeAgain ? [`${judgeAgain} to judge again`] : []),
      ...(marked.length
        ? [`rules marked ${marked.length} done (${rules.join(", ")})`]
        : []),
      ...(this.#error ? [this.#error] : []),
    ]
    const line = `sync ${Math.round(performance.now() - started)}ms: ${parts.join(", ")}`
    if (this.#error) logError(line)
    else log(line)
    this.#backfillTimelines()
    return !failed.length
  }

  /** Whether nothing has arrived on the thread `id` since the sighting
   *  `arrived`, when given: sema stored none since (see Store.unchanged), and
   *  GitHub's latest listing has none that sema couldn't store, since it
   *  lists each of the thread's notifications at most at the time stored. A
   *  thread in a skipped repo never is. A request sent for it then covers
   *  only what sema has. With `listed`, the listing must also have each
   *  notification that a done would be for (see Store.pending), once sema
   *  has had a listing: GitHub drops a notification marked done elsewhere,
   *  and a rule leaves those. */
  #unchanged(id: number, { arrived, listed }: { arrived?: number; listed?: boolean } = {}) {
    const t = this.#store.threadData(id)
    if (!t || this.#skipRepos.has(t.detail.repo.toLowerCase())) return false
    if (arrived !== undefined && !this.#store.unchanged(id, arrived)) return false
    for (const [notification, at] of this.#store.notificationsAt(id)) {
      const time = this.#listed?.get(notification)
      if (time !== undefined && time !== at) return false
    }
    const pending = listed && this.#listed ? this.#store.pending(id, ["done"]) : []
    return pending.every((p) => this.#listed!.has(p.notification))
  }

  /** Mark done what the rules decided, and the unfinished dones of earlier
   *  syncs, one thread at a time: send each done on whose thread nothing has
   *  arrived since it was decided (see #unchanged), and write it once
   *  GitHub accepts it, or at once in simulate. Nothing arrives while it is
   *  sent, since syncs and sends take turns, so each accepted request is
   *  written. A done that a held action, a failed request, or a throttle
   *  keeps from being sent in full is sent at the next sync, while nothing
   *  arrives on its thread. A throttle stops the rest. A merged rule's done
   *  that something arrived after is judged again by a later sync. Returns
   *  the dones sent in full. */
  async #markDone(decided: RuleDone[]): Promise<RuleDone[]> {
    const marked: RuleDone[] = []
    const tried = new Set<number>()
    const dones = [...decided, ...this.#unfinished.values()]
    this.#unfinished.clear()
    for (const d of dones) {
      if (this.#closed) break
      if (tried.has(d.id)) continue
      tried.add(d.id)
      if (!this.#unchanged(d.id, { arrived: d.arrived, listed: true })) {
        if (d.actor === "merged") this.#checkedClosed.delete(d.sighting)
        continue
      }
      const t = this.#store.threadData(d.id)!.detail
      const held = this.#heldThreads().some((h) => h.id === d.id)
      const pending = held ? [] : this.#store.pending(d.id, ["done"])
      // Another done, such as the user's, covered it
      if (!held && !pending.length) continue
      const accepted: string[] = []
      for (const { notification } of pending) {
        if (this.#closed || Date.now() < this.#notBefore) break
        if (this.mode === "live" && (await this.#request("done", notification, t)) !== null)
          break
        accepted.push(notification)
      }
      if (accepted.length) this.#store.write(d, accepted)
      if (held || accepted.length < pending.length) this.#unfinished.set(d.id, d)
      else {
        log(`action ${d.actor} done ${nameOf(t)}`)
        marked.push(d)
      }
    }
    return marked
  }

  /** Judge the sighting that the rules judge on each inbox thread (see
   *  Store.ruleDone) against the filter rules, as on arrival, when sema has
   *  all of the thread (see #unchanged), except the threads in `judged`,
   *  which this sync judged on arrival. The items an issue or pull request is
   *  judged on come from a timeline stored fresh for that sighting, with its
   *  latest comment; a thread without one is left as it is. Returns the
   *  dones the rules decide. */
  async #sweepFilters(judged: ReadonlySet<number>): Promise<RuleDone[]> {
    if (!this.#filters.rules.length) return []
    const me = await this.#who().catch(() => null)
    if (!me || this.#closed) return []
    const decided: RuleDone[] = []
    await pool(this.#store.filterTargets(), 4, async (t) => {
      if (judged.has(t.id) || !this.#unchanged(t.id, { listed: true })) return
      const complete =
        !!t.events &&
        (!t.latestCommentUrl || hasLatestComment(t.events, t.latestCommentUrl))
      if (isIssueOrPr(t) && !complete) return
      const previous = this.#store.previousSeen(t.id, t.updatedAt)
      const news = t.events
        ? newsOf(t.events, previous, me.login)
        : newsWithoutTimeline(t.kind)
      const match = await this.#filter({ ...t, items: news }, async () =>
        isPull(t) ? this.#changedFiles(t) : null,
      )
      const why = match && whyOf(match, t, news)
      const done =
        why &&
        this.#store.ruleDone({ actor: "filter", id: t.id, sighting: t.sighting, why })
      if (done) decided.push(done)
    })
    return decided
  }

  /** The filter rules' done for a sighting, or null. When the rules need a
   *  pull request's changed files, they come from `files` (see #changedFiles),
   *  where a renamed file has its old path too. A keep is logged once per
   *  sighting, once no later fetch can change it. */
  async #filter(
    thread: Omit<FilterInput, "files" | "items"> &
      ThreadRef & {
        notification: string
        updatedAt: string
        events: TimelineEvent[] | null
        items: NewsItem[] | null
      },
    files: () => Promise<ChangedFile[] | null | undefined>,
  ): Promise<RuleMatch | null> {
    const { rules } = this.#filters
    const me = thread.items ? await this.#who().catch(() => NOBODY) : NOBODY
    const own = ownIn(thread.events ?? [], me)
    const t = {
      ...thread,
      items: thread.items?.map((e) => ({ ...e, own: own(e) })) ?? null,
    }
    let result = evaluateFilters(rules, { ...t, files: null })
    let known: ChangedFile[] | null | undefined = null
    if (result.needsFiles) {
      known = await files()
      const paths = known?.flatMap((f) => [
        f.path,
        ...(f.previousPath ? [f.previousPath] : []),
      ])
      if (paths) result = evaluateFilters(rules, { ...t, files: paths })
    }
    if (
      result.kept &&
      known !== undefined &&
      this.#keptAt.get(t.notification) !== t.updatedAt
    ) {
      this.#keptAt.set(t.notification, t.updatedAt)
      log(`kept ${nameOf(t)}: rule ${result.kept}`)
    }
    return result.done
  }

  /** A pull request's changed files at the head commit `t.headSha` (see
   *  Store.files): stored, or else fetched, and stored once the thread is.
   *  They are undefined after a failed fetch or during a throttle, and a
   *  later sync tries again. After the third failed fetch at the same head,
   *  they are null, as when GitHub gives no list, and no sync fetches them
   *  again. Nothing is stored, so the page still fetches them. */
  async #changedFiles(t: FilesTarget): Promise<ChangedFile[] | null | undefined> {
    const stored = t.id === null ? undefined : this.#store.files(t.id, t.headSha)
    if (stored !== undefined) return stored
    const key = `${nameOf(t)}@${t.headSha}`
    const failures = this.#fileFailures.get(key) ?? 0
    if (failures >= 3) return null
    if (Date.now() < this.#notBefore) return undefined
    let files: ChangedFile[] | null
    try {
      files = await this.#github.getFiles(t.repo, t.number)
    } catch (e) {
      this.#fileFailures.set(key, failures + 1)
      if (failures < 2) return undefined
      logError(
        `gave up on the changed files of ${nameOf(t)} after 3 failed fetches: ${errorMessage(e)}`,
      )
      return null
    }
    this.#fileFailures.delete(key)
    if (!this.#closed && t.id !== null) this.#store.saveFiles(t.id, t.headSha, files)
    return files
  }

  /** List and store the workflow runs of each repo with a workflow run
   *  notification in `changed` or an inbox pull request that shows a failed
   *  run, so that a re-run that passed clears it. Each repo is listed once,
   *  except during a throttle. A failed listing leaves the stored runs as
   *  they were. Returns the repos it tried to list, which a throttle leaves
   *  out, and an error for each failed listing. */
  async #listRuns(
    changed: readonly ThreadNotification[],
  ): Promise<{ tried: Set<string>; errors: string[] }> {
    const repos = new Set([
      ...changed.flatMap((n) => (n.subject.kind === "CheckSuite" ? [n.repo] : [])),
      ...this.#store
        .inboxRows()
        .flatMap((r) =>
          r.failedRuns.length && !this.#skipRepos.has(r.repo.toLowerCase()) ? [r.repo] : [],
        ),
    ])
    const tried = new Set<string>()
    const errors: string[] = []
    await pool([...repos], 4, async (repo) => {
      if (this.#closed || Date.now() < this.#notBefore) return
      tried.add(repo)
      try {
        const runs = await this.#github.listRuns(repo)
        if (!this.#closed) this.#store.saveRuns(repo, runs)
      } catch (e) {
        errors.push(`Couldn't list the workflow runs of ${repo}: ${errorMessage(e)}`)
      }
    })
    return { tried, errors }
  }

  /** What the workflow run notification `n` is about: the pull request whose
   *  thread has it already, or else the pull request its failed run is for,
   *  as a notification of that pull request, or else the run (see
   *  subjectKey). The pull request is the one GitHub lists for the run, or
   *  else a stored open one with the run's head commit. A notification in a
   *  thread that isn't a pull request's stays there. It is null while no
   *  stored run matches, so that a later sync looks again, and a try counts
   *  only when this sync `tried` to list the repo's runs, which a throttle
   *  prevents. After RUN_TRIES tries, or with a title that has no workflow
   *  and branch, the notification is about itself. */
  #runOf(
    n: ThreadNotification,
    tried: boolean,
  ): { n: ThreadNotification; run?: WorkflowRun } | null {
    const asPull = (number: number) => {
      const url = `https://api.github.com/repos/${n.repo}/pulls/${number}`
      return { n: { ...n, subject: { ...n.subject, kind: "PullRequest", url } } }
    }
    const storedId = this.#store.threadOf(n.id)
    const stored = storedId === null ? null : this.#store.threadData(storedId)!.detail
    if (stored && isPull(stored)) return asPull(stored.number)
    const title = failedRunTitle(n.subject.title)
    const run =
      title &&
      this.#store.failedRunAt(
        n.repo,
        title.workflow,
        title.branch,
        n.updatedAt,
        RUN_MATCH_MS,
      )
    const key = `${n.id}@${n.updatedAt}`
    if (title && !run) {
      if (!tried) return null
      const tries = (this.#runTries.get(key) ?? 0) + 1
      this.#runTries.set(key, tries)
      if (tries < RUN_TRIES) return null
    }
    this.#runTries.delete(key)
    if (!run) return { n }
    const pull = stored ? null : (run.pullNumber ?? this.#store.pullAt(n.repo, run.headSha))
    return pull === null ? { n, run } : asPull(pull)
  }

  #who() {
    return (this.#me ??= this.#github
      .viewer()
      .then((user) => {
        // Refresh the rows' dots now that the viewer is known (see #unseen)
        this.#viewer = user
        this.#changed()
        return user
      })
      .catch((e: Error) => {
        this.#me = null
        throw e
      }))
  }

  #backfillTimelines() {
    if (this.#closed || this.#backfilling || Date.now() < this.#notBefore) return
    const candidates = this.#store
      .missingTimelines()
      .filter(
        (c) =>
          !this.#skipRepos.has(c.repo.toLowerCase()) &&
          !this.#backfillTried.has(`${c.id}@${c.updatedAt}`),
      )
    if (!candidates.length) return
    for (const c of candidates) this.#backfillTried.add(`${c.id}@${c.updatedAt}`)
    this.#backfilling = pool(candidates, 4, async (c) => {
      if (this.#closed) return
      // A later backfill tries again a thread a throttle held back
      if (Date.now() < this.#notBefore) {
        this.#backfillTried.delete(`${c.id}@${c.updatedAt}`)
        return
      }
      await this.#events(c).catch(() => null)
    }).finally(() => {
      this.#backfilling = null
    })
  }

  /** Fetch a thread's timeline and PR review comments from GitHub. With a
   *  `latestCommentUrl`, rejects a timeline that doesn't include that comment
   *  yet, since it is behind the notification. */
  async #fetchEvents(
    t: ThreadRef & { kind: string; number: number },
    latestCommentUrl: string | null = null,
  ): Promise<TimelineEvent[]> {
    const [timeline, reviewComments] = await Promise.all([
      this.#github.getTimeline(t.repo, t.number),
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
    const comments = await this.#github.getReviewComments(t.repo, t.number)
    if (!comments.length) return comments
    const resolved = await this.#github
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
  #events(t: TimelineTarget): Promise<TimelineEvent[]> {
    const stored = this.#closed ? null : this.#store.timeline(t.id, t.updatedAt)
    if (stored) return Promise.resolve(stored)
    const key = `${t.id}@${t.updatedAt}`
    let fetching = this.#fetching.get(key)
    if (!fetching) {
      fetching = this.#fetchEvents(t)
        .then((all) => {
          if (this.#closed || !this.#store.hasThread(t.id)) return all
          const latest = this.#store.latestCommentUrl(t.id, t.updatedAt)
          if (!latest || hasLatestComment(all, latest)) {
            this.#store.saveTimeline(t.id, t.updatedAt, all)
            this.#changed()
          }
          return all
        })
        .finally(() => this.#fetching.delete(key))
      this.#fetching.set(key, fetching)
    }
    return fetching
  }

  /** Judge a new sighting for the automatic rules from a freshly fetched
   *  timeline, and find what happened since the previous sighting (see
   *  foundSince, which compares with the stored timeline and `previousBody`,
   *  the opening post at the previous sighting). What sema found at a later
   *  sighting is logged, with the new items when it is `activity`. When the
   *  timeline can't be fetched or is behind the notification, `news`,
   *  `found`, and `closedOwn` are null, and `failure` has why. A thread with no timeline
   *  has the news of newsWithoutTimeline, and `found` and `closedOwn` are
   *  null. A thread not stored yet (`id` null) has no previous sighting.
   *  `readText` is foundSince's. */
  async #judge(t: {
    id: number | null
    repo: string
    kind: string
    number: number | null
    author: string | null
    updatedAt: string
    reason: string
    latestCommentUrl: string | null
    headSha: string | null
    body: string | null
    previousBody: string | null
  }): Promise<{
    news: NewsItem[] | null
    found: Found | null
    closedOwn: RuleMatch | null
    readText?: boolean
    events?: TimelineEvent[] | null
    failure?: unknown
  }> {
    if (!isIssueOrPr(t))
      return { news: newsWithoutTimeline(t.kind), found: null, closedOwn: null }
    const previous = this.#store.previousSighting(t.id, t.updatedAt)
    const before = previous && this.#store.timeline(t.id!, previous.updatedAt)
    try {
      const [me, events] = await Promise.all([
        this.#who(),
        this.#fetchEvents({ ...t, number: t.number! }, t.latestCommentUrl),
      ])
      const { found, added, readText } = foundSince(
        events,
        t,
        previous,
        { events: before, body: t.previousBody },
        me,
      )
      const on = `${nameOf(t)} at ${t.updatedAt}`
      // A failed run is activity whatever the timeline has (see #pull)
      if (previous && t.reason !== "ci_activity")
        match(found)
          .with("activity", () => {
            const compared = before ? "" : " (no stored timeline)"
            log(`activity on ${on}${compared}: ${added.join(", ") || "nothing listed"}`)
          })
          .with("changed", () => log(`nothing new on ${on}, only changes`))
          .with("same", () => log(`nothing new on ${on}, and no change found`))
          .with("own", () => {})
          .exhaustive()
      return {
        news: newsOf(events, previous?.updatedAt ?? null, me.login),
        found,
        closedOwn: closedByOwn(events, me),
        readText,
        events,
      }
    } catch (e) {
      return { news: null, found: null, closedOwn: null, failure: e }
    }
  }

  /** Whether a finding of `same` at the sighting of `n` stands: a sync at
   *  least SAME_AGAIN_MS earlier found `same` for it too. Otherwise the time
   *  of this first finding is kept and the sighting isn't stored, so a later
   *  sync judges it again with a fresh timeline. A comment that the timeline
   *  lacked at first then makes it `activity`. Until the sighting is stored,
   *  GitHub lists the notification at a time sema hasn't stored, so no done
   *  is sent for the thread (see #unchanged). The first finding is only in
   *  memory, so after a restart the sighting is judged once more. */
  #sameStands(n: ThreadNotification): boolean {
    const first = this.#sameAt.get(n.id)
    if (first?.updatedAt === n.updatedAt) return Date.now() - first.at >= SAME_AGAIN_MS
    this.#sameAt.set(n.id, { updatedAt: n.updatedAt, at: Date.now() })
    return false
  }

  /** Count a failed timeline fetch for the merged rule at the `sighting` of
   *  `t`, and give up on it after the third, leaving the thread in the
   *  inbox. Returns null. */
  #closedFailed(t: ThreadRef, sighting: number, error: unknown): null {
    const failures = (this.#closedFailures.get(sighting) ?? 0) + 1
    this.#closedFailures.set(sighting, failures)
    if (failures === 3) {
      this.#checkedClosed.add(sighting)
      logError(
        `merged rule gave up on ${nameOf(t)} after 3 failed timeline fetches: ${errorMessage(error)}`,
      )
    }
    return null
  }

  /** Hold a user action on threads as the page showed them, to be sent at
   *  its deadline unless it is undone first. Refuses it when a thread is
   *  unknown, or stale: something arrived on it since the page showed it, or
   *  a held action on it has nothing newer. */
  act(shown: ShownThread[], act: UserAct) {
    if (this.#closed) throw new Error("Inbox is closed")
    const { threads, stale, unknown } = this.#store.current(shown)
    if (unknown.length) return { unknown }
    const hidden = this.#hidden()
    stale.push(...threads.flatMap((t) => (hidden.has(t.id) ? [t.id] : [])))
    if (stale.length) return { stale }
    const batch = crypto.randomUUID()
    const held: Held = { act, threads, undoable: true, dueAt: 0, timer: undefined }
    held.timer = setTimeout(() => this.#due(batch, held), this.#undoMs)
    this.#held.set(batch, held)
    for (const t of threads) this.#errors.delete(t.id)
    this.#changed()
    return { batch, undoMs: Math.max(0, this.#undoMs - UNDO_GRACE_MS) }
  }

  /** Drop a held action before its deadline. Returns its threads, or null
   *  when it is past its deadline or unknown. */
  undo(batch: string): number[] | null {
    if (this.#closed) throw new Error("Inbox is closed")
    const held = this.#held.get(batch)
    if (!held?.undoable) return null
    clearTimeout(held.timer)
    this.#held.delete(batch)
    this.#changed()
    return held.threads.map((t) => t.id)
  }

  /** Drop the error from a thread's last failed user request, if any */
  dismiss(threadId: number) {
    if (this.#errors.delete(threadId)) this.#changed()
  }

  /** Record that the user has the thread's page open with its content for
   *  when its sighting `arrived` had arrived last, and has seen the items
   *  `keys`. Returns false for an unknown thread or sighting. */
  markSeen(threadId: number, arrived: number, keys: string[]): boolean {
    const changed = this.#store.markSeen(threadId, arrived, keys)
    if (changed) this.#changed()
    return changed !== null
  }

  /** Run `task` once every task queued before it has ended, so that no sync
   *  and send overlap */
  #run<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task)
    this.#queue = run.then(
      () => {},
      () => {},
    )
    return run
  }

  /** At a held action's deadline, queue its send, or wait until GitHub's
   *  throttle ends */
  #due(batch: string, held: Held) {
    if (held.undoable) held.dueAt = Date.now()
    held.undoable = false
    const wait = this.#notBefore - Date.now()
    if (wait > 0) {
      held.timer = setTimeout(() => this.#due(batch, held), wait)
      return
    }
    void this.#run(() => this.#send(batch, held)).catch((e: unknown) => {
      logError(`Sending stopped: ${errorMessage(e)}`)
      this.#held.delete(batch)
      this.#changed()
    })
  }

  /** Send a held action's requests after a sync that started at or after
   *  its deadline, thread by thread. A thread's requests are sent only while
   *  nothing has arrived on it since the page showed it (see #unchanged),
   *  one for each request
   *  Store.pending returns (for Unsubscribe, a notification's `unsubscribe`
   *  before its `done`). Each request GitHub accepts is written as an action
   *  at once. A thread whose requests GitHub only partly accepted stays in
   *  the inbox, so the user's next action on it sends only the rest. A failed
   *  request or write stops the thread's remaining requests and gives the
   *  thread the error. So does dropping a thread for a failed sync or a
   *  skipped repo. A throttle holds the threads not yet sent until GitHub's
   *  time. In simulate, nothing is synced or sent, and the actions are
   *  written. */
  async #send(batch: string, held: Held) {
    if (this.#closed) return
    if (Date.now() < this.#notBefore) return this.#due(batch, held)
    const live = this.mode === "live"
    // A complete sync that started after the deadline, such as one for
    // another held action due at the same time, will do
    const synced =
      !live ||
      (this.#pulled.complete && this.#pulled.at >= held.dueAt) ||
      (await this.#sync())
    for (let next = held.threads[0]; next && !this.#closed; next = held.threads[0]) {
      if (Date.now() < this.#notBefore) return this.#due(batch, held)
      const { detail } = this.#store.threadData(next.id)!
      const name = `user ${held.act} ${nameOf(detail)}`
      const kinds: ActionKind[] =
        held.act === "unsubscribe" ? ["unsubscribe", "done"] : ["done"]
      const repo = detail.repo.toLowerCase()
      const skipped = this.#skipRepos.has(repo)
      const newer = !skipped && !this.#unchanged(next.id, { arrived: next.arrived })
      const drop = !synced
        ? `the sync failed: ${this.#error}`
        : skipped
          ? `${repo} is in skipRepos`
          : newer
            ? "newer activity"
            : null
      const fail = (kind: ActionKind, error: string) =>
        this.#errors.set(next.id, { threadId: next.id, title: detail.title, kind, error })
      if (drop) log(`dropped ${name}: ${drop}`)
      if (!synced) fail(kinds[0]!, this.#error ?? "the sync failed")
      else if (skipped) fail(kinds[0]!, `${detail.repo} is in skipRepos, nothing was sent`)
      for (const { notification, kind } of drop
        ? []
        : this.#store.pending(next.id, kinds)) {
        if (this.#closed) break
        const error = live ? await this.#request(kind, notification, detail) : null
        if (error !== null) {
          fail(kind, error)
          break
        }
        try {
          const action = {
            actor: "user" as const,
            id: next.id,
            arrived: next.arrived,
            kind,
          }
          if (this.#store.write(action, [notification]))
            log(`action user ${kind} ${nameOf(detail)}`)
        } catch (e) {
          const accepted = live ? "GitHub accepted the request, but " : ""
          fail(kind, `${accepted}sema couldn't record it: ${errorMessage(e)}`)
          logError(`couldn't write ${name} ${kind}: ${errorMessage(e)}`)
          break
        }
      }
      held.threads.shift()
      this.#changed()
    }
    this.#held.delete(batch)
    this.#changed()
  }

  /** Send one request for a notification of `thread`, log how it ended, and
   *  hold back every later sync and send for a throttle. Returns its error,
   *  or null when GitHub accepted it. */
  async #request(
    kind: ActionKind,
    notification: string,
    thread: ThreadRef,
  ): Promise<string | null> {
    const line = `request ${kind} ${nameOf(thread)}`
    try {
      await this.#github.write(kind, notification)
      log(`${line} accepted`)
      return null
    } catch (e) {
      const message = errorMessage(e)
      logError(`${line} ${this.#throttle(e) ? "throttled" : "failed"}: ${message}`)
      return message
    }
  }

  /** When `e` is a throttle, hold back every later sync and send until
   *  GitHub's retry time. Returns whether it is one. */
  #throttle(e: unknown): boolean {
    const { rateLimit } = RequestError.catch({ message: "" }).parse(e)
    if (rateLimit) {
      const wait = Math.max(rateLimit.retryAfterMs ?? RATE_LIMIT_MS, 1000)
      this.#notBefore = Math.max(this.#notBefore, Date.now() + wait)
    }
    return !!rateLimit
  }

  /** Wait until the queue is empty and no backfill is running */
  async idle(): Promise<void> {
    for (let tail; tail !== this.#queue || this.#backfilling;) {
      tail = this.#queue
      await Promise.allSettled([tail, this.#backfilling])
    }
  }

  /** Stop syncing and sending, drop the held actions, wait for a request in
   *  flight to be written, and close the store */
  async close() {
    if (this.#closed) return
    this.#closed = true
    clearTimeout(this.#syncTimer)
    for (const held of this.#held.values()) clearTimeout(held.timer)
    this.#held.clear()
    for (const wake of this.#waiters) wake()
    await this.#queue
    this.#store.close()
  }
}
