// Shared domain types, schemas for the shapes sema stores as JSON, and pure
// helpers.

import { z } from "zod"

export type NotificationReason =
  | "author"
  | "comment"
  | "mention"
  | "review_requested"
  | "assign"
  | "team_mention"
  | "subscribed"
  | "manual"
  | "state_change"
  | "ci_activity"
  | (string & {})

/** Notification reasons where the user is directly addressed or participating */
export const ADDRESSED_REASONS: ReadonlySet<string> = new Set<NotificationReason>([
  "author",
  "comment",
  "mention",
  "review_requested",
  "assign",
  "team_mention",
])

/** Notification reasons where someone else addressed the user. The own rule
 *  keeps a thread whose reason just became one of these, since the cause
 *  (such as a mention added to the description) may not be in the timeline. */
export const DIRECT_REASONS: ReadonlySet<string> = new Set<NotificationReason>([
  "mention",
  "team_mention",
  "review_requested",
  "assign",
  // A workflow run of the user's failed. GitHub lists each failure as a
  // notification of its own.
  "ci_activity",
])

/** Notification reasons that never address the user: watching the repository
 *  and the user's own state change. The unsubscribed rule clears only these. `author` and `comment` are left out
 *  because other people's activity on those threads is still relevant. */
export const UNADDRESSED_REASONS: ReadonlySet<string> = new Set<NotificationReason>([
  "subscribed",
  "state_change",
])

/** The write mode of a process and of the database it created: `simulate`
 *  records actions without sending them, and `live` sends them to GitHub */
export const Mode = z.enum(["simulate", "live"])
export type Mode = z.infer<typeof Mode>

/** Who decided an action: the user, or an automatic rule */
export const Actor = z.enum(["user", "own", "merged", "unsubscribed", "filter"])
export type Actor = z.infer<typeof Actor>

/** The automatic rules, each of which only marks a thread done */
export const RuleActor = Actor.exclude(["user"])
export type RuleActor = z.infer<typeof RuleActor>

/** Actors whose done is where the user last cleared a thread, so that what is
 *  new is shown since then. A done by the unsubscribed rule or a filter isn't:
 *  when the thread comes back, it shows everything since the user's own clear. */
export const ClearActor = Actor.extract(["user", "own", "merged"])
export type ClearActor = z.infer<typeof ClearActor>

/** User-initiated actions accepted by the API */
export const USER_ACTS = ["done", "unsubscribe"] as const
export type UserAct = (typeof USER_ACTS)[number]

/** A thread the user acted on, with the sighting that had arrived last when
 *  the page showed it (see ThreadRow) */
export interface ShownThread {
  id: number
  arrived: number
}

/** Responses to POST /api/act and POST /api/undo. `batch` is the held
 *  action's random id, `undoMs` is how long the page may offer Undo, and an
 *  undo returns the threads it brought back. */
export const Acted = z.object({
  ok: z.literal(true),
  batch: z.string(),
  undoMs: z.number(),
})
export const Undone = z.object({ ok: z.literal(true), threads: z.array(z.number()) })

/** What an action is: one GitHub request that GitHub accepted, to mark a
 *  notification done or to set its subscription to ignored */
export const ActionKind = z.enum(USER_ACTS)
export type ActionKind = z.infer<typeof ActionKind>

export type ThreadKind =
  | "PullRequest"
  | "Issue"
  | "Release"
  | "Discussion"
  | "Commit"
  | (string & {})

export const ThreadState = z.enum([
  "open",
  "draft",
  "merged",
  "closed",
  "completed",
  "not planned",
])
export type ThreadState = z.infer<typeof ThreadState>

/** The states of a merged or closed subject, the only ones the merged rule clears */
export const ClosedState = ThreadState.exclude(["open", "draft"])

/** What sema found since a thread's previous sighting (see Found in
 *  AGENTS.md) */
export const Found = z.enum(["activity", "own", "changed", "same"])
export type Found = z.infer<typeof Found>

/** A thread's sighting before a new one, as the own rule compares them */
export interface PreviousSighting {
  updatedAt: string
  /** When the poller first saw it, which is after its head was fetched */
  polledAt: string
  headSha: string | null
}

/** Timeline events that count as news. GitHub sends many more, which a
 *  stored timeline keeps as they are. */
export const NewsEventKind = z.enum([
  "commented",
  "reviewed",
  "review_comment",
  "merged",
  "closed",
  "reopened",
  "committed",
  "head_ref_force_pushed",
  "review_requested",
  "ready_for_review",
  "convert_to_draft",
  "renamed",
  "assigned",
  "unassigned",
  "labeled",
  "unlabeled",
  "milestoned",
  "demilestoned",
])
export type NewsEventKind = z.infer<typeof NewsEventKind>
export const NEWS_EVENTS: ReadonlySet<string> = new Set(NewsEventKind.options)

/** News that GitHub sends no notification for, so sema finds it only at a
 *  sighting for something else. Someone else's news of these kinds doesn't
 *  make a sighting activity or dot a row. */
export const UNNOTIFIED_EVENTS: ReadonlySet<string> = new Set<NewsEventKind>([
  "labeled",
  "unlabeled",
  "milestoned",
  "demilestoned",
])

/** Whether an item has text to read (see Seen in AGENTS.md): a comment, a
 *  review with a body, or a comment in a review thread. The page has its
 *  own copy in web/timeline.ts, since importing a value from this file would
 *  put Zod in the page's bundle. A test in src/page.test.ts fails when the
 *  two differ. */
export const hasTextToRead = (e: {
  event: string
  body?: string | null
  bodyHtml?: string | null
}) =>
  ["commented", "review_comment", "reviewed"].includes(e.event) &&
  Boolean(e.bodyHtml?.trim() || e.body?.trim())

/** A notification as GitHub's listing has it, normalized at the GitHub
 *  boundary. GitHub lists notifications as threads of its own, so `id` is
 *  GitHub's id for one, and each listing of one at a new `updatedAt` is a
 *  sighting. Each belongs to one of sema's threads. */
export interface ThreadNotification {
  id: string
  reason: NotificationReason
  /** Canonical UTC ISO-8601 timestamp (YYYY-MM-DDTHH:mm:ss.sssZ) */
  updatedAt: string
  repo: string
  privateRepo: boolean
  subject: {
    title: string
    kind: ThreadKind
    url: string | null
    latestCommentUrl: string | null
  }
}

/** GitHub's reactions, in the order its pages show them */
export const REACTIONS = [
  "+1",
  "-1",
  "laugh",
  "hooray",
  "confused",
  "heart",
  "rocket",
  "eyes",
] as const

/** How many of each reaction a comment has, with only those it has */
export const Reactions = z.partialRecord(z.enum(REACTIONS), z.number())
export type Reactions = z.infer<typeof Reactions>

/** Response payload for GET /api/reactions: the logins of who reacted to a
 *  comment with each reaction, in the order they reacted, with only the
 *  reactions it has */
export const Reactors = z.partialRecord(z.enum(REACTIONS), z.array(z.string()))
export type Reactors = z.infer<typeof Reactors>

/** A comment or review comment, by GitHub's id, which is all a read of its
 *  reactions needs */
export interface CommentRef {
  event: "commented" | "review_comment"
  id: number
}

/** Normalized timeline event or PR review comment, as stored */
export const TimelineEvent = z.object({
  event: z.string(),
  id: z.number().optional(),
  /** Commit SHA, or the head SHA after a force push */
  sha: z.string().optional(),
  /** GitHub login, or the Git author name on a commit. Use actorLogin to check
   *  who acted. */
  who: z.string().nullable(),
  /** Canonical UTC ISO-8601 timestamp (YYYY-MM-DDTHH:mm:ss.sssZ) */
  at: z.string().nullable(),
  /** Markdown source body, or commit message */
  body: z.string().nullish(),
  /** GitHub-rendered HTML body */
  bodyHtml: z.string().nullish(),
  url: z.string().nullish(),
  /** Review state, such as APPROVED or CHANGES_REQUESTED */
  state: z.string().optional(),
  /** User login ("alice") or qualified team ("org/team") */
  requested: z.string().optional(),
  /** File path, line, and trailing diff hunk for review comments */
  path: z.string().optional(),
  line: z.number().optional(),
  diffHunk: z.string().optional(),
  rename: z.object({ from: z.string(), to: z.string() }).optional(),
  /** The login assigned or unassigned, the name and six-digit hex color of
   *  the label added or removed, and the title of the milestone set or
   *  cleared. Events stored before sema kept these fields lack them. */
  assignee: z.string().optional(),
  label: z.string().optional(),
  labelColor: z.string().optional(),
  milestone: z.string().optional(),
  /** For a review comment, the review it belongs to and the comment it replies to */
  reviewId: z.number().optional(),
  inReplyTo: z.number().optional(),
  /** On the first comment of a review thread, true when GitHub has it
   *  resolved and false when it doesn't. Absent when that is unknown. */
  resolved: z.boolean().optional(),
  /** On a comment or review comment, its reactions. Absent when it has none. */
  reactions: Reactions.optional(),
})
export type TimelineEvent = z.infer<typeof TimelineEvent>

/** A commit's Git author name is display text, even when it looks like a
 *  login. The timeline identifies who pushed a commit only when it was a
 *  force push (see ownIn). */
export const actorLogin = (e: Pick<TimelineEvent, "event" | "who">) =>
  e.event === "committed" ? null : e.who

/** A dated news event enriched with mention detection */
export type NewsItem = TimelineEvent & {
  event: NewsEventKind
  at: string
  mentionsYou: boolean
}

export const ThreadSize = z.object({
  additions: z.number(),
  deletions: z.number(),
  files: z.number(),
})
export type ThreadSize = z.infer<typeof ThreadSize>

/** A file a pull request changes, as stored. A renamed file has its old path
 *  in `previousPath`. */
export const ChangedFile = z.object({
  path: z.string(),
  previousPath: z.string().optional(),
  status: z.enum(["added", "removed", "modified", "renamed"]),
  additions: z.number(),
  deletions: z.number(),
})
export type ChangedFile = z.infer<typeof ChangedFile>

/** A completed workflow run as GitHub lists it, and as stored */
export interface WorkflowRun {
  id: number
  /** The workflow's name, such as "CI" */
  name: string
  title: string
  /** What started it, such as `pull_request` or `push` */
  event: string
  branch: string | null
  headSha: string
  /** The pull request in the run's repo that GitHub lists it for, if any */
  pullNumber: number | null
  /** How it ended, such as `success` or `failure` */
  conclusion: string
  attempt: number
  url: string
  createdAt: string
  updatedAt: string
}

/** The conclusions with which a workflow run counts as failed */
export const FAILED_CONCLUSIONS: ReadonlySet<string> = new Set([
  "failure",
  "timed_out",
  "startup_failure",
])

/** A failed workflow run of a pull request, as its row has it */
export const FailedRun = z.object({ name: z.string(), url: z.string() })
export type FailedRun = z.infer<typeof FailedRun>

export const ThreadComment = z.object({
  author: z.string().nullable(),
  url: z.string().nullable(),
  body: z.string().nullable(),
  bodyHtml: z.string().nullable(),
})
export type ThreadComment = z.infer<typeof ThreadComment>

/** What made an automatic rule act. `rule` is merged, unsubscribed, or own,
 *  or a filter rule's id with its `name`. `condition` is what matched, with
 *  the `term` it matched on or the number of `items` it judged. */
export const RuleMatch = z.object({
  rule: z.string(),
  name: z.string().optional(),
  condition: z.string(),
  term: z.string().optional(),
  items: z.number().optional(),
})
export type RuleMatch = z.infer<typeof RuleMatch>

/** How many of the new items a why keeps */
const WHY_NEWS = 10

/** Why an automatic rule marked a notification done, as its action keeps
 *  it: the match, and what the rule looked at. `news` is the newest of
 *  the new items since the previous sighting, at most WHY_NEWS of them, or
 *  null without a timeline. `newsTotal` is how many there were, when some are
 *  left out. */
export const Why = RuleMatch.extend({
  reason: z.string(),
  title: z.string(),
  news: z
    .array(z.object({ who: z.string().nullable(), event: NewsEventKind, at: z.string() }))
    .nullable(),
  newsTotal: z.number().optional(),
})
export type Why = z.infer<typeof Why>

/** A why as stored with its action, in JSON, or null when it can't be read,
 *  since it is only for auditing */
export const WhyJson = z
  .string()
  .transform((s): unknown => JSON.parse(s))
  .pipe(Why.nullable())
  .catch(null)

const ActionBase = {
  id: z.number(),
  threadId: z.number(),
  /** The sighting it was made for, its notification's newest when it was
   *  written */
  sightingId: z.number(),
  at: z.string(),
}

/** A request that GitHub accepted for the user or a rule, which is never
 *  changed. A rule's done has why it acted. */
export const Action = z.union([
  z.object({ ...ActionBase, actor: z.literal("user"), kind: ActionKind }),
  z.object({ ...ActionBase, actor: RuleActor, kind: z.literal("done"), why: WhyJson }),
])
export type Action = z.infer<typeof Action>

export const MERGED: RuleMatch = { rule: "merged", condition: "mergedByYou" }
export const CLOSED: RuleMatch = { rule: "merged", condition: "closedByYou" }
export const UNSUBSCRIBED: RuleMatch = { rule: "unsubscribed", condition: "unaddressed" }
export const OWN: RuleMatch = { rule: "own", condition: "onlyYou" }

/** The why for a done, from all the news the rule judged (oldest first) */
export const whyOf = (
  match: RuleMatch,
  { reason, title }: { reason: string; title: string },
  news: readonly NewsItem[] | null,
): Why => ({
  ...match,
  reason,
  title,
  news:
    news && news.slice(-WHY_NEWS).map((e) => ({ who: e.who, event: e.event, at: e.at })),
  ...(news && news.length > WHY_NEWS && { newsTotal: news.length }),
})

/** A thread row, as the inbox and Done lists have it */
export const ThreadRow = z.object({
  /** Changes with the thread's subject and timeline, and when the server
   *  restarts */
  revision: z.number(),
  /** Sema's id for the thread */
  id: z.number(),
  repo: z.string(),
  kind: z.string(),
  number: z.number().nullable(),
  title: z.string(),
  url: z.string(),
  reason: z.string(),
  updatedAt: z.string(),
  /** Sema's id for the thread's sighting that arrived last, which is higher
   *  whenever something new arrives */
  arrived: z.number(),
  headSha: z.string().nullable(),
  state: ThreadState.nullable(),
  author: z.string().nullable(),
  /** When the subject was opened, or published for a release. Null for a
   *  subject with no such time or not fetched since schema 16. */
  createdAt: z.string().nullable(),
  labels: z.array(z.string()),
  size: ThreadSize.nullable(),
  unsubscribed: z.boolean(),
  /** Whether Unsubscribe has a notification to unsubscribe from: false for a
   *  release and for a thread whose only notifications are of workflow runs */
  unsubscribable: z.boolean(),
  /** For a pull request, each workflow whose newest completed run for it
   *  failed, by name */
  failedRuns: z.array(FailedRun),
})
export type ThreadRow = z.infer<typeof ThreadRow>

/** What an inbox row says happened in its thread (see rowNews in src/news.ts):
 *  a news item, `opened` for the opening post, `mentioned` for a mention
 *  without a matching item, or `failed` for failed runs,
 *  whose workflows are in `who`. `mentionsYou` is true when it is addressed to
 *  the user, `text` is the start of its text, and `more` counts the other
 *  unseen news that matters. */
export const RowNews = z.object({
  event: z.enum([...NewsEventKind.options, "opened", "mentioned", "failed"]),
  who: z.string().nullable(),
  state: z.string().optional(),
  requested: z.string().optional(),
  assignee: z.string().optional(),
  rename: TimelineEvent.shape.rename,
  mentionsYou: z.boolean(),
  text: z.string(),
  more: z.number(),
})
export type RowNews = z.infer<typeof RowNews>

/** An inbox thread row returned by GET /api/inbox, with whether the thread has
 *  activity the user hasn't seen, and what happened in it, or null when sema
 *  has nothing to say, as for a release */
export const InboxRow = ThreadRow.extend({
  unseen: z.boolean(),
  news: RowNews.nullable(),
})
export type InboxRow = z.infer<typeof InboxRow>

/** A thread's latest done: its action's id and time, who marked it done,
 *  whether the user unsubscribed with it, and for a rule, why */
export const Done = z.object({
  actionId: z.number(),
  at: z.string(),
  actor: Actor,
  unsubscribed: z.boolean(),
  why: Why.nullable(),
})
export type Done = z.infer<typeof Done>

/** A thread that isn't in the inbox, with its latest done */
export const DoneRow = ThreadRow.extend({ done: Done })
export type DoneRow = z.infer<typeof DoneRow>

/** Response payload for GET /api/done: a page of done threads, latest done
 *  first, and whether there are more */
export const DoneView = z.object({ rows: z.array(DoneRow), more: z.boolean() })
export type DoneView = z.infer<typeof DoneView>

/** Explicit API shape for a timeline item returned by GET /api/thread */
export const ThreadItem = TimelineEvent.pick({
  who: true,
  at: true,
  state: true,
  requested: true,
  path: true,
  line: true,
  diffHunk: true,
  rename: true,
  assignee: true,
  label: true,
  labelColor: true,
  milestone: true,
  resolved: true,
  reactions: true,
}).extend({
  event: NewsEventKind,
  key: z.string(),
  body: z.string().nullable(),
  bodyHtml: z.string().nullable(),
  url: z.string().nullable(),
  mentionsYou: z.boolean(),
  seen: z.boolean(),
  /** The start of its text on one line, when it has text to read */
  preview: z.string().optional(),
  /** For a review comment, the keys of its review and of the comment it replies to */
  review: z.string().optional(),
  replyTo: z.string().optional(),
})
export type ThreadItem = z.infer<typeof ThreadItem>

/** A changed file as GET /api/thread has it, with a link to its diff on GitHub */
export const ThreadFile = ChangedFile.extend({ url: z.string() })
export type ThreadFile = z.infer<typeof ThreadFile>

/** A pull request's changed files for its page, as GET /api/thread and GET
 *  /api/files have them: the list in GitHub's order, null when GitHub gives
 *  no list, or the error from fetching it */
export const PullFiles = z.union([
  z.object({ list: z.array(ThreadFile).nullable() }),
  z.object({ error: z.string() }),
])
export type PullFiles = z.infer<typeof PullFiles>

/** A pull request's Vercel preview, from the comment by Vercel's bot. `state`
 *  is `ready` once the preview is deployed, `failed` when the deploy failed,
 *  and `pending` until either. `url` is the preview's address, or the
 *  deployment's page on Vercel when the deploy failed or there is no preview
 *  yet. */
export const Preview = z.object({
  url: z.string(),
  state: z.enum(["ready", "pending", "failed"]),
})
export type Preview = z.infer<typeof Preview>

/** A commit's full SHA in lowercase hex: SHA-1's 40 characters, or
 *  SHA-256's 64 */
export const CommitSha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)

/** How a pull request can merge, from first choice to last */
export const MergeMethod = z.enum(["squash", "merge", "rebase"])
export type MergeMethod = z.infer<typeof MergeMethod>

/** What a pull request's merge would meet, from GitHub's `mergeable_state`:
 *  `clean` when it can merge, `unstable` with checks failing or running,
 *  `blocked` by a required review or check, `behind` its base branch, `dirty`
 *  with conflicts, a `draft`, `unknown` when GitHub hasn't said, and
 *  `merged` or `closed` when it isn't open */
export const MergeState = z.enum([
  "clean",
  "unstable",
  "blocked",
  "behind",
  "dirty",
  "draft",
  "unknown",
  "merged",
  "closed",
])
export type MergeState = z.infer<typeof MergeState>

/** Response payload for GET /api/merge: the head commit a merge is for, what
 *  it would meet, and the merge methods the repo allows, in MergeMethod's
 *  order */
export const MergeInfo = z.object({
  headSha: z.string(),
  state: MergeState,
  methods: z.array(MergeMethod),
})
export type MergeInfo = z.infer<typeof MergeInfo>

/** Response to POST /api/merge */
export const Merged = z.object({ ok: z.literal(true) })

/** Response to POST /api/auto-merge: the method of the pull request's
 *  auto-merge, or null once it is disabled */
export const AutoMerge = z.union([
  z.object({ method: MergeMethod.nullable() }),
  z.object({ changed: CommitSha }),
])
export type AutoMerge = z.infer<typeof AutoMerge>

/** A thread as the store has it for its page: its row, whether it is in the
 *  inbox, and its opening post and latest comment */
export const ThreadDetail = ThreadRow.extend({
  inbox: z.boolean(),
  /** The latest done, when the thread isn't in the inbox */
  done: Done.nullable(),
  body: z.string().nullable(),
  bodyHtml: z.string().nullable(),
  comment: ThreadComment.nullable(),
})
export type ThreadDetail = z.infer<typeof ThreadDetail>

/** A repo's merge settings: the merge methods it allows, in MergeMethod's
 *  order, and whether it allows auto-merge */
export const RepoMerge = z.object({
  methods: z.array(MergeMethod),
  autoMergeAllowed: z.boolean(),
})
export type RepoMerge = z.infer<typeof RepoMerge>

/** Some lines of an API diff that are near each other, each starting with its
 *  sign, or a space for an unchanged line. `within` is the type or method the
 *  change is in, unless the lines show it or it isn't in one. */
export const ApiHunk = z.object({
  within: z.string().nullable(),
  lines: z.array(z.string()),
})
export type ApiHunk = z.infer<typeof ApiHunk>

/** Response payload for GET /api/api-diff: what a pull request changes in the
 *  client generated from the Nexus API's schema, between the versions `from`
 *  and `to`. They are the same for a pull request that edits its latest
 *  version in place, or that has no change to it. */
export const ApiDiff = z.object({
  from: z.string(),
  to: z.string(),
  hunks: z.array(ApiHunk),
})
export type ApiDiff = z.infer<typeof ApiDiff>

/** What only a pull request's page has */
export const PullContent = z.object({
  files: PullFiles,
  /** Whether the page asks for an API diff: null when it doesn't, `expected`
   *  when the files sema has for the pull request include schemas, and
   *  `possible` when they don't, though a later push may have added one */
  apiDiff: z.enum(["expected", "possible"]).nullable(),
  /** Its Vercel preview, or null when it has none */
  preview: Preview.nullable(),
  /** Whether the timeline has auto-merge enabled: the latest of its events
   *  that enable or disable auto-merge is an enable */
  autoMerge: z.boolean(),
  /** Whether the page offers Merge: for an open pull request in the inbox
   *  whose repo isn't skipped and whose owner has a fine-grained token. The
   *  merge may still be refused. */
  canMerge: z.boolean(),
  /** The repo's merge settings as sema last read them, or null when the
   *  page doesn't offer Merge or sema hasn't read them */
  repoMerge: RepoMerge.nullable(),
})
export type PullContent = z.infer<typeof PullContent>

/** Full thread payload returned by GET /api/thread: the stored thread, its
 *  activity, and for a pull request, what only a pull request has. A new
 *  kind of content for one kind of thread goes in a section of its own, as
 *  `pull` is, and not in more fields here. */
export const ThreadContent = ThreadDetail.extend({
  omitted: z.number(),
  cleared: z.boolean(),
  items: z.array(ThreadItem),
  pull: PullContent.nullable(),
})
export type ThreadContent = z.infer<typeof ThreadContent>

/** A user action's request that failed, or a user action dropped because
 *  the sync before it failed, kept for the thread until the user acts on it
 *  again, the user dismisses the error, the thread leaves the inbox, or sema
 *  restarts. `kind` is the request it tried. */
export const SendError = z.object({
  threadId: z.number(),
  title: z.string(),
  kind: ActionKind,
  error: z.string(),
})
export type SendError = z.infer<typeof SendError>

/** Response payload for GET /api/inbox */
export const InboxView = z.object({
  boot: z.string(),
  /** The build of the page the server serves: the path of its entry script,
   *  whose name has a hash of the page's code. A page from another build
   *  reloads. Null when the built page has no entry script, as in tests. */
  build: z.string().nullable(),
  version: z.number(),
  mode: Mode,
  rows: z.array(InboxRow),
  syncing: z.boolean(),
  syncedAt: z.string().nullable(),
  error: z.string().nullable(),
  /** Why filters.json couldn't be loaded, while no filter acts */
  filterError: z.string().nullable(),
  failures: z.array(SendError),
})
export type InboxView = z.infer<typeof InboxView>

/** Response payload for GET /api/health: `syncedAt` is when the last sync
 *  finished, `error` is that sync's error, and `uptimeSeconds` is the process's */
export const Health = z.object({
  mode: Mode,
  schemaVersion: z.number(),
  syncedAt: z.string().nullable(),
  error: z.string().nullable(),
  uptimeSeconds: z.number(),
})
export type Health = z.infer<typeof Health>

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

/** The `code` of a Node system error, such as "ENOENT" */
export const errorCode = (e: unknown): unknown =>
  e instanceof Error && "code" in e ? e.code : undefined

export const errorMessage = (e: unknown): string =>
  e instanceof Error ? e.message : String(e)

/** An ISO-8601 timestamp normalized to canonical UTC (YYYY-MM-DDTHH:mm:ss.sssZ)
 *  so lexicographical comparisons and SQLite ORDER BY match chronological order.
 *  A string that doesn't parse as a date is rejected. Timestamps are
 *  normalized where they enter: in GitHub responses and in request bodies. */
export const CanonicalIso = z
  .string()
  .refine((raw) => !Number.isNaN(Date.parse(raw)), "Expected an ISO-8601 timestamp")
  .transform((raw) => new Date(raw).toISOString())

/** The notification's latest comment URL, or null when it only points to the subject */
export const latestCommentOf = (n: ThreadNotification): string | null =>
  n.subject.latestCommentUrl !== n.subject.url ? n.subject.latestCommentUrl : null

/** A thread's id, or null for one not stored yet, and its repo and number
 *  when it has one */
export type ThreadRef = Pick<ThreadRow, "repo" | "number"> & { id: number | null }

/** A thread as the log names it: owner/repo#number, or sema's id for it when
 *  it has no number */
export const nameOf = (t: ThreadRef) =>
  t.number !== null ? `${t.repo}#${t.number}` : t.id !== null ? `thread ${t.id}` : t.repo

export const isIssueOrPr = <T extends { kind: string; number: number | null }>(
  t: T,
): t is T & { number: number } =>
  t.number !== null && (t.kind === "Issue" || t.kind === "PullRequest")

export const isPull = <T extends { kind: string; number: number | null }>(
  t: T,
): t is T & { number: number } => t.number !== null && t.kind === "PullRequest"
