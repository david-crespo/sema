// Shared domain types, JSON/API Zod schemas, and pure helpers.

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

/** Notification reasons where the user is directly addressed or participating. */
export const ADDRESSED_REASONS: ReadonlySet<string> = new Set<NotificationReason>([
  "author",
  "comment",
  "mention",
  "review_requested",
  "assign",
  "team_mention",
])

/** Reasons where someone else directly addressed the user. Transitioning to
 *  one of these brings back a thread that otherwise adds nothing, since the cause
 *  (e.g., an edited mention) may not appear in the timeline. */
export const DIRECT_REASONS: ReadonlySet<string> = new Set<NotificationReason>([
  "mention",
  "team_mention",
  "review_requested",
  "assign",
  // Failed workflow run; GitHub creates a separate notification for each failure.
  "ci_activity",
])

/** Passive notification reasons cleared by the unsubscribed rule. Excludes
 *  `author` and `comment` because follow-up activity there is still relevant. */
export const UNADDRESSED_REASONS: ReadonlySet<string> = new Set<NotificationReason>([
  "subscribed",
  "state_change",
])

/** Write mode: `simulate` records actions locally; `live` sends them to GitHub. */
export const Mode = z.enum(["simulate", "live"])
export type Mode = z.infer<typeof Mode>

/** Who initiated an action: the user or an automatic rule. No rule is `own`
 *  anymore, but a database can still hold its dones. */
export const Actor = z.enum(["user", "own", "merged", "unsubscribed", "filter"])
export type Actor = z.infer<typeof Actor>

/** Automatic rule actors (these only mark threads done). */
export const RuleActor = Actor.exclude(["user"])
export type RuleActor = z.infer<typeof RuleActor>

/** Actors whose done advances the thread's clear point. Dones by `unsubscribed`
 *  or `filter` don't clear, so earlier activity stays new if the thread returns. */
export const ClearActor = Actor.extract(["user", "own", "merged"])
export type ClearActor = z.infer<typeof ClearActor>

/** User-initiated actions accepted by the API. */
export const USER_ACTS = ["done", "unsubscribe"] as const
export type UserAct = (typeof USER_ACTS)[number]

/** Thread ID and latest arrived sighting ID as displayed when the user acted. */
export interface ShownThread {
  id: number
  arrived: number
}

/** Response for POST /api/act (`undoId` identifies the held action; `undoMs` is the Undo window). */
export const Acted = z.object({
  ok: z.literal(true),
  undoId: z.string(),
  undoMs: z.number(),
})

/** Kind of persisted notification action (`done` or `unsubscribe`). */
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

/** Closed/merged states eligible for the merged rule. */
export const ClosedState = ThreadState.exclude(["open", "draft"])

/** Change classification since a thread's previous sighting (see Found in AGENTS.md). */
export const Found = z.enum(["activity", "own", "changed", "same"])
export type Found = z.infer<typeof Found>

/** Prior sighting snapshot used to judge new activity. */
export interface PreviousSighting {
  updatedAt: string
  /** When the poller first recorded this sighting (after fetching its head SHA). */
  polledAt: string
  headSha: string | null
}

/** Timeline event kinds surfaced as news (other GitHub events are stored but not shown). */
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

/** News events GitHub never notifies on, so they only show up alongside other
 *  sightings. On their own, they don't count as external activity or dot a row. */
export const UNNOTIFIED_EVENTS: ReadonlySet<string> = new Set<NewsEventKind>([
  "labeled",
  "unlabeled",
  "milestoned",
  "demilestoned",
])

/** True for items with readable body text (comments and non-empty reviews).
 *  Duplicated in web/timeline.ts to keep Zod out of the browser bundle;
 *  src/page.test.ts asserts the two stay in sync. */
export const hasTextToRead = (e: {
  event: string
  body?: string | null
  bodyHtml?: string | null
}) =>
  ["commented", "review_comment", "reviewed"].includes(e.event) &&
  Boolean(e.bodyHtml?.trim() || e.body?.trim())

/** Normalized GitHub notification from the notifications listing (`id` is
 *  GitHub's notification thread ID). */
export interface ThreadNotification {
  id: string
  reason: NotificationReason
  /** Canonical UTC ISO-8601 timestamp. */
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

/** GitHub reaction names in display order. */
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

/** Non-zero reaction counts on a comment. */
export const Reactions = z.partialRecord(z.enum(REACTIONS), z.number())
export type Reactions = z.infer<typeof Reactions>

/** One update of a branch, moving it from commit `before` to `after`. */
export const Push = z.object({
  /** Login of whoever pushed, or null for a deleted account. */
  who: z.string().nullable(),
  /** Canonical UTC ISO-8601 timestamp. */
  at: z.string(),
  forced: z.boolean(),
  before: z.string(),
  after: z.string(),
})
export type Push = z.infer<typeof Push>

/** Response for GET /api/reactions: reactor logins per non-empty reaction, in order. */
export const Reactors = z.partialRecord(z.enum(REACTIONS), z.array(z.string()))
export type Reactors = z.infer<typeof Reactors>

/** Identifies a comment or review comment by GitHub ID. */
export interface CommentRef {
  event: "commented" | "review_comment"
  id: number
}

/** Stored timeline event or PR review comment. */
export const TimelineEvent = z.object({
  event: z.string(),
  id: z.number().optional(),
  /** Commit SHA, or new head SHA on a force push. */
  sha: z.string().optional(),
  /** GitHub login, or the Git author name on a commit. Use actorLogin to check
   *  who acted. */
  who: z.string().nullable(),
  /** Canonical UTC ISO-8601 timestamp. */
  at: z.string().nullable(),
  /** Markdown body or commit message. */
  body: z.string().nullish(),
  bodyHtml: z.string().nullish(),
  url: z.string().nullish(),
  /** Review state (e.g., APPROVED, CHANGES_REQUESTED). */
  state: z.string().optional(),
  /** User login ("alice") or qualified team ("org/team"). */
  requested: z.string().optional(),
  /** Review comment location (file path, line, and trailing diff hunk). */
  path: z.string().optional(),
  line: z.number().optional(),
  diffHunk: z.string().optional(),
  rename: z.object({ from: z.string(), to: z.string() }).optional(),
  /** Assignment, label (name and 6-digit hex color), and milestone metadata
   *  (absent on older stored events). */
  assignee: z.string().optional(),
  label: z.string().optional(),
  labelColor: z.string().optional(),
  milestone: z.string().optional(),
  /** Parent review ID and replied-to comment ID for review comments. */
  reviewId: z.number().optional(),
  inReplyTo: z.number().optional(),
  /** Resolved state on a review thread's root comment; omitted if unknown. */
  resolved: z.boolean().optional(),
  /** A commit's parent SHAs (absent on older stored events). */
  parents: z.array(z.string()).optional(),
  reactions: Reactions.optional(),
})
export type TimelineEvent = z.infer<typeof TimelineEvent>

/** What GitHub says happened on an issue or PR. */
export interface Timeline {
  /** Timeline events and PR review comments. */
  events: TimelineEvent[]
  /** Latest pushes to a PR's branch, oldest first, or null if unknown or not a PR. */
  pushes: Push[] | null
}

/** Return the GitHub login for an event, or null for `committed` events whose
 *  `who` is a Git author display name rather than a login (see ownIn). */
export const actorLogin = (e: Pick<TimelineEvent, "event" | "who">) =>
  e.event === "committed" ? null : e.who

/** Dated news event with mention detection. */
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

/** Stored PR changed file (`previousPath` is set for renames). */
export const ChangedFile = z.object({
  path: z.string(),
  previousPath: z.string().optional(),
  status: z.enum(["added", "removed", "modified", "renamed"]),
  additions: z.number(),
  deletions: z.number(),
})
export type ChangedFile = z.infer<typeof ChangedFile>

/** Completed workflow run from GitHub. */
export interface WorkflowRun {
  id: number
  name: string
  title: string
  /** Trigger event (e.g., `pull_request`, `push`). */
  event: string
  branch: string | null
  headSha: string
  /** Associated PR number in this repo, if any. */
  pullNumber: number | null
  conclusion: string
  attempt: number
  url: string
  createdAt: string
  updatedAt: string
}

/** Workflow run conclusions treated as failures. */
export const FAILED_CONCLUSIONS: ReadonlySet<string> = new Set([
  "failure",
  "timed_out",
  "startup_failure",
])

export const FailedRun = z.object({ name: z.string(), url: z.string() })
export type FailedRun = z.infer<typeof FailedRun>

export const ThreadComment = z.object({
  author: z.string().nullable(),
  url: z.string().nullable(),
  body: z.string().nullable(),
  bodyHtml: z.string().nullable(),
})
export type ThreadComment = z.infer<typeof ThreadComment>

/** Why an automatic rule matched: built-in rule name or filter ID/name,
 *  matched `condition`, and optional matched `term` or `items` count. */
export const RuleMatch = z.object({
  rule: z.string(),
  name: z.string().optional(),
  condition: z.string(),
  term: z.string().optional(),
  items: z.number().optional(),
})
export type RuleMatch = z.infer<typeof RuleMatch>

/** Max news items stored in a `Why` audit record. */
const WHY_NEWS = 10

/** Audit record stored with a rule's done action: the rule match, thread
 *  context, and up to WHY_NEWS newest items (with `newsTotal` if truncated). */
export const Why = RuleMatch.extend({
  reason: z.string(),
  title: z.string(),
  news: z
    .array(z.object({ who: z.string().nullable(), event: NewsEventKind, at: z.string() }))
    .nullable(),
  newsTotal: z.number().optional(),
})
export type Why = z.infer<typeof Why>

/** JSON-encoded `Why` stored on an action; falls back to null if unreadable. */
export const WhyJson = z
  .string()
  .transform((s): unknown => JSON.parse(s))
  .pipe(Why.nullable())
  .catch(null)

const ActionBase = {
  id: z.number(),
  threadId: z.number(),
  /** Notification's newest sighting at the time the action was recorded. */
  sightingId: z.number(),
  at: z.string(),
}

/** Immutable record of an accepted (or simulated) user or rule action. */
export const Action = z.union([
  z.object({ ...ActionBase, actor: z.literal("user"), kind: ActionKind }),
  z.object({ ...ActionBase, actor: RuleActor, kind: z.literal("done"), why: WhyJson }),
])
export type Action = z.infer<typeof Action>

export const MERGED: RuleMatch = { rule: "merged", condition: "mergedByYou" }
export const CLOSED: RuleMatch = { rule: "merged", condition: "closedByYou" }
export const UNSUBSCRIBED: RuleMatch = { rule: "unsubscribed", condition: "unaddressed" }

/** Build a `Why` audit record from a rule match and judged news (oldest first). */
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

/** Thread summary row used by the Inbox and Done lists. */
export const ThreadRow = z.object({
  /** Increments on subject/timeline updates and changes on server restart. */
  revision: z.number(),
  id: z.number(),
  repo: z.string(),
  kind: z.string(),
  number: z.number().nullable(),
  title: z.string(),
  url: z.string(),
  reason: z.string(),
  updatedAt: z.string(),
  /** Latest arrived sighting ID for the thread. */
  arrived: z.number(),
  headSha: z.string().nullable(),
  state: ThreadState.nullable(),
  author: z.string().nullable(),
  /** Open time (or publish time for releases), or null if unavailable. */
  createdAt: z.string().nullable(),
  labels: z.array(z.string()),
  size: ThreadSize.nullable(),
  unsubscribed: z.boolean(),
  /** False for releases and run-only threads, which have no thread subscription. */
  unsubscribable: z.boolean(),
  /** Workflows whose latest completed run on this PR failed. */
  failedRuns: z.array(FailedRun),
})
export type ThreadRow = z.infer<typeof ThreadRow>

/** Summary line shown under an inbox row title (see rowNews in src/news.ts).
 *  Represents a news event, `opened`, `mentioned` (without a matching event),
 *  or `failed` (workflow names in `who`); `more` counts other unseen items. */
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

/** Inbox row returned by GET /api/inbox, with unread state and optional news summary. */
export const InboxRow = ThreadRow.extend({
  unseen: z.boolean(),
  news: RowNews.nullable(),
})
export type InboxRow = z.infer<typeof InboxRow>

/** Latest done action on a thread (with `why` for automatic rules). */
export const Done = z.object({
  actionId: z.number(),
  at: z.string(),
  actor: Actor,
  unsubscribed: z.boolean(),
  why: Why.nullable(),
})
export type Done = z.infer<typeof Done>

/** Thread out of the inbox, paired with its latest done. */
export const DoneRow = ThreadRow.extend({ done: Done })
export type DoneRow = z.infer<typeof DoneRow>

/** Response for GET /api/done: done threads newest first, plus pagination flag. */
export const DoneView = z.object({ rows: z.array(DoneRow), more: z.boolean() })
export type DoneView = z.infer<typeof DoneView>

/** Timeline item returned by GET /api/thread. */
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
  /** Single-line text preview for items with readable text. */
  preview: z.string().optional(),
  /** Keys of the parent review and replied-to comment for review comments. */
  review: z.string().optional(),
  replyTo: z.string().optional(),
})
export type ThreadItem = z.infer<typeof ThreadItem>

/** Changed file with its GitHub diff URL. */
export const ThreadFile = ChangedFile.extend({ url: z.string() })
export type ThreadFile = z.infer<typeof ThreadFile>

/** PR changed files for GET /api/thread and GET /api/files: file list, null if unavailable, or fetch error. */
export const PullFiles = z.union([
  z.object({ list: z.array(ThreadFile).nullable() }),
  z.object({ error: z.string() }),
])
export type PullFiles = z.infer<typeof PullFiles>

/** Vercel preview parsed from the Vercel bot comment. `url` points to the
 *  preview when `ready`, or to the Vercel deployment page otherwise. */
export const Preview = z.object({
  url: z.string(),
  state: z.enum(["ready", "pending", "failed"]),
})
export type Preview = z.infer<typeof Preview>

/** Full lowercase hex commit SHA (40-char SHA-1 or 64-char SHA-256). */
export const CommitSha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)

/** PR merge methods in preference order. */
export const MergeMethod = z.enum(["squash", "merge", "rebase"])
export type MergeMethod = z.infer<typeof MergeMethod>

/** Normalized PR mergeability derived from GitHub's PR state and `mergeable_state`. */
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

/** Response for GET /api/merge: head SHA, mergeability, and allowed methods in preference order. */
export const MergeInfo = z.object({
  headSha: z.string(),
  state: MergeState,
  methods: z.array(MergeMethod),
})
export type MergeInfo = z.infer<typeof MergeInfo>

/** Response for POST /api/merge. */
export const Merged = z.object({ ok: z.literal(true) })

/** Response for POST /api/auto-merge: active method (or null when disabled), or `changed` head SHA on mismatch. */
export const AutoMerge = z.union([
  z.object({ method: MergeMethod.nullable() }),
  z.object({ changed: CommitSha }),
])
export type AutoMerge = z.infer<typeof AutoMerge>

/** Stored thread row plus inbox flag, opening body, and latest comment. */
export const ThreadDetail = ThreadRow.extend({
  inbox: z.boolean(),
  /** Latest done action when out of the inbox. */
  done: Done.nullable(),
  body: z.string().nullable(),
  bodyHtml: z.string().nullable(),
  comment: ThreadComment.nullable(),
})
export type ThreadDetail = z.infer<typeof ThreadDetail>

/** Repo merge settings (allowed methods in preference order, plus auto-merge flag). */
export const RepoMerge = z.object({
  methods: z.array(MergeMethod),
  autoMergeAllowed: z.boolean(),
})
export type RepoMerge = z.infer<typeof RepoMerge>

/** Contiguous hunk of an API diff (`lines` have `+`/`-`/` ` prefixes).
 *  `within` names the enclosing type or method when not shown in `lines`. */
export const ApiHunk = z.object({
  within: z.string().nullable(),
  lines: z.array(z.string()),
})
export type ApiHunk = z.infer<typeof ApiHunk>

/** Response for GET /api/api-diff: generated Nexus TypeScript client diff
 *  between schema versions `from` and `to` (equal for in-place edits or no change). */
export const ApiDiff = z.object({
  from: z.string(),
  to: z.string(),
  hunks: z.array(ApiHunk),
})
export type ApiDiff = z.infer<typeof ApiDiff>

/** Pull-request-specific section of ThreadContent. */
export const PullContent = z.object({
  files: PullFiles,
  /** Whether to request an API diff: `expected` if known files touch schemas,
   *  `possible` if a later push might have, or null. */
  apiDiff: z.enum(["expected", "possible"]).nullable(),
  preview: Preview.nullable(),
  /** True if the latest auto-merge timeline event enabled auto-merge. */
  autoMerge: z.boolean(),
  /** True when the UI offers Merge (open inbox PR in a non-skipped repo with
   *  an owner fine-grained token). */
  canMerge: z.boolean(),
  /** Cached repo merge settings, or null if not fetched or Merge is unavailable. */
  repoMerge: RepoMerge.nullable(),
})
export type PullContent = z.infer<typeof PullContent>

/** Response for GET /api/thread. Kind-specific data belongs in a nullable
 *  section (like `pull`) rather than top-level fields. */
export const ThreadContent = ThreadDetail.extend({
  omitted: z.number(),
  cleared: z.boolean(),
  items: z.array(ThreadItem),
  pull: PullContent.nullable(),
})
export type ThreadContent = z.infer<typeof ThreadContent>

/** Failed or dropped user action, kept in memory until retried, dismissed,
 *  removed from the inbox, or cleared by restart. */
export const SendError = z.object({
  threadId: z.number(),
  title: z.string(),
  kind: ActionKind,
  error: z.string(),
})
export type SendError = z.infer<typeof SendError>

/** Response for GET /api/inbox. */
export const InboxView = z.object({
  boot: z.string(),
  /** Hashed entry script path for the served UI bundle, or null in tests.
   *  Clients reload when this changes. */
  build: z.string().nullable(),
  version: z.number(),
  mode: Mode,
  rows: z.array(InboxRow),
  syncing: z.boolean(),
  syncedAt: z.string().nullable(),
  error: z.string().nullable(),
  /** Load error for filters.json (filters are paused while non-null). */
  filterError: z.string().nullable(),
  failures: z.array(SendError),
})
export type InboxView = z.infer<typeof InboxView>

/** Response for GET /api/health. */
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

/** Extract the Node system error `code` (e.g., "ENOENT"), if present. */
export const errorCode = (e: unknown): unknown =>
  e instanceof Error && "code" in e ? e.code : undefined

export const errorMessage = (e: unknown): string =>
  e instanceof Error ? e.message : String(e)

/** ISO-8601 timestamp normalized to canonical UTC (`YYYY-MM-DDTHH:mm:ss.sssZ`)
 *  at API boundaries so lexicographical and SQLite ordering match time order. */
export const CanonicalIso = z
  .string()
  .refine((raw) => !Number.isNaN(Date.parse(raw)), "Expected an ISO-8601 timestamp")
  .transform((raw) => new Date(raw).toISOString())

/** Latest comment URL if distinct from the subject URL, else null. */
export const latestCommentOf = (n: ThreadNotification): string | null =>
  n.subject.latestCommentUrl !== n.subject.url ? n.subject.latestCommentUrl : null

/** Minimal thread reference for logging (`id` is null before storage). */
export type ThreadRef = Pick<ThreadRow, "repo" | "number"> & { id: number | null }

/** Format a thread for logs (`owner/repo#123`, `thread <id>`, or `owner/repo`). */
export const nameOf = (t: ThreadRef) =>
  t.number !== null ? `${t.repo}#${t.number}` : t.id !== null ? `thread ${t.id}` : t.repo

export const isIssueOrPr = <T extends { kind: string; number: number | null }>(
  t: T,
): t is T & { number: number } =>
  t.number !== null && (t.kind === "Issue" || t.kind === "PullRequest")

export const isPull = <T extends { kind: string; number: number | null }>(
  t: T,
): t is T & { number: number } => t.number !== null && t.kind === "PullRequest"
