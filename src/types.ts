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
])

/** Notification reasons that never address the user: watching the repository,
 *  the user's own state change, and the user's own workflow run. The
 *  unsubscribed rule clears only these. `author` and `comment` are left out
 *  because other people's activity on those threads is still relevant. */
export const UNADDRESSED_REASONS: ReadonlySet<string> = new Set<NotificationReason>([
  "subscribed",
  "state_change",
  "ci_activity",
])

/** The write mode of a process and of the database it created: `simulate`
 *  completes calls locally, and `live` sends them to GitHub */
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

/** A thread the user acted on, with the sighting the page showed for it */
export interface ShownThread {
  id: string
  updatedAt: string
}

/** What undoing a batch did for one of its threads: stopped its calls before
 *  any was sent, restored only sema's state because a call had already gone
 *  out (or been simulated), or found nothing left to undo */
export const UndoOutcome = z.enum(["undone", "alreadySent", "nothing"])
export type UndoOutcome = z.infer<typeof UndoOutcome>

/** What POST /api/undo reports for each thread of the batch */
export const UndoResult = z.object({ id: z.string(), outcome: UndoOutcome })
export type UndoResult = z.infer<typeof UndoResult>

/** Responses to POST /api/act and POST /api/undo */
export const Acted = z.object({
  ok: z.literal(true),
  batch: z.number(),
  undoMs: z.number(),
})
export const Undone = z.object({ ok: z.literal(true), threads: z.array(UndoResult) })

/** What an action does: mark done, unsubscribe and mark done, or reverse an
 *  earlier action */
export const ActionKind = z.enum([...USER_ACTS, "undo"])
export type ActionKind = z.infer<typeof ActionKind>

/** Outbound GitHub API write calls */
export const CallKind = z.enum(["done", "unsubscribe", "subscribe"])
export type CallKind = z.infer<typeof CallKind>

/** Where a call is. It starts `waiting` and only moves forward. From
 *  `waiting`, the sender claims it as `sending` (live) or `simulated`
 *  (simulate), or it ends without being sent: `cancelled` by an undo or
 *  `replaced` by a later action first, `stale` when a newer sighting arrived
 *  before a done was sent, `blocked` when the call it follows did not go out,
 *  `refused` when its repo is in skipRepos, or `expired` when an earlier run
 *  of the process left it waiting. A `sending` call ends `sent`, `failed`,
 *  `unknown` (its request may have reached GitHub), or `throttled` (GitHub
 *  refused it for a rate limit, and a new call for the same action retries it). */
export const CallState = z.enum([
  "waiting",
  "sending",
  "sent",
  "simulated",
  "failed",
  "unknown",
  "throttled",
  "cancelled",
  "replaced",
  "stale",
  "blocked",
  "refused",
  "expired",
])
export type CallState = z.infer<typeof CallState>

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
])
export type NewsEventKind = z.infer<typeof NewsEventKind>
const NEWS_EVENTS: ReadonlySet<string> = new Set(NewsEventKind.options)

/** A notification as GitHub's listing has it, normalized at the GitHub
 *  boundary. GitHub lists notifications as threads, so its `id` is the thread
 *  id, and each listing of a thread at a new `updatedAt` is a sighting. */
export interface ThreadNotification {
  id: string
  reason: NotificationReason
  /** Canonical UTC ISO-8601 timestamp (YYYY-MM-DDTHH:mm:ss.sssZ) */
  updatedAt: string
  repo: string
  subject: {
    title: string
    kind: ThreadKind
    url: string | null
    latestCommentUrl: string | null
  }
}

/** Normalized timeline event or PR review comment, as stored */
export const TimelineEvent = z.object({
  event: z.string(),
  id: z.number().optional(),
  sha: z.string().optional(),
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
  /** For a review comment, the review it belongs to and the comment it replies to */
  reviewId: z.number().optional(),
  inReplyTo: z.number().optional(),
})
export type TimelineEvent = z.infer<typeof TimelineEvent>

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

const ActionBase = {
  id: z.number(),
  batch: z.number(),
  threadId: z.string(),
  /** The thread's newest sighting when the action was taken */
  sightingId: z.number(),
  at: z.string(),
}

/** A decision by the user or a rule, which is never changed. A user's
 *  unsubscribe also marks the thread done. An undo reverses one earlier
 *  action on the same thread, and an undo of an undo restores that action. A
 *  rule's done has why it acted, or null when that can't be read, since it is
 *  only for auditing. */
export const Action = z.union([
  z.object({ ...ActionBase, actor: z.literal("user"), kind: z.enum(USER_ACTS) }),
  z.object({
    ...ActionBase,
    actor: z.literal("user"),
    kind: z.literal("undo"),
    reverses: z.number(),
  }),
  z.object({
    ...ActionBase,
    actor: RuleActor,
    kind: z.literal("done"),
    why: z
      .string()
      .transform((s): unknown => JSON.parse(s))
      .pipe(Why.nullable())
      .catch(null),
  }),
])
export type Action = z.infer<typeof Action>

const CallBase = {
  id: z.number(),
  /** The action whose call it is */
  actionId: z.number(),
  threadId: z.string(),
  kind: CallKind,
  /** For a done, the sighting it marks done through */
  sightingId: z.number().nullable(),
  /** The call that must be sent before this one */
  afterCall: z.number().nullable(),
  /** The earliest time it may be sent */
  sendAt: z.string(),
  error: z.string().nullable(),
}

/** An intended GitHub request, with the times its state implies */
export const Call = z.discriminatedUnion("state", [
  z.object({ ...CallBase, state: z.literal("waiting") }),
  z.object({ ...CallBase, state: z.literal("sending"), claimedAt: z.string() }),
  z.object({
    ...CallBase,
    state: CallState.extract(["sent", "failed", "unknown", "throttled"]),
    claimedAt: z.string(),
    endedAt: z.string(),
  }),
  z.object({
    ...CallBase,
    state: CallState.extract(["simulated", "stale", "blocked", "refused", "expired"]),
    endedAt: z.string(),
  }),
  z.object({
    ...CallBase,
    state: CallState.extract(["cancelled", "replaced"]),
    endedAt: z.string(),
    /** The action that cancelled or replaced it */
    endedBy: z.number(),
  }),
])
export type Call = z.infer<typeof Call>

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

/** An inbox thread row returned by GET /api/inbox */
export const ThreadRow = z.object({
  id: z.string(),
  repo: z.string(),
  kind: z.string(),
  number: z.number().nullable(),
  title: z.string(),
  url: z.string(),
  reason: z.string(),
  updatedAt: z.string(),
  state: ThreadState.nullable(),
  author: z.string().nullable(),
  labels: z.array(z.string()),
  size: ThreadSize.nullable(),
  unsubscribed: z.boolean(),
})
export type ThreadRow = z.infer<typeof ThreadRow>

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
}).extend({
  event: NewsEventKind,
  key: z.string(),
  body: z.string().nullable(),
  bodyHtml: z.string().nullable(),
  url: z.string().nullable(),
  mentionsYou: z.boolean(),
  seen: z.boolean(),
  /** For a review comment, the keys of its review and of the comment it replies to */
  review: z.string().optional(),
  replyTo: z.string().optional(),
})
export type ThreadItem = z.infer<typeof ThreadItem>

/** Full thread payload returned by GET /api/thread */
export const ThreadContent = ThreadRow.extend({
  inbox: z.boolean(),
  cleared: z.boolean(),
  body: z.string().nullable(),
  bodyHtml: z.string().nullable(),
  comment: ThreadComment.nullable(),
  items: z.array(ThreadItem),
})
export type ThreadContent = z.infer<typeof ThreadContent>

/** A GitHub call that did not go out or whose outcome is unknown, listed
 *  until a later action on the thread affects the call's channel (the done,
 *  or the subscription), a later call on that channel replaces it, or, for
 *  one that did not go out, GitHub has been told what the user wants on that
 *  channel. `id` is the call's. */
export const SendFailure = z.object({
  id: z.number(),
  threadId: z.string(),
  title: z.string(),
  call: CallKind,
  github: CallState.extract(["failed", "unknown", "blocked", "refused", "expired"]),
  error: z.string().nullable(),
})
export type SendFailure = z.infer<typeof SendFailure>

/** What a retry of a failure did: queued calls for its action again, found
 *  nothing to send, or refused one whose outcome is unknown */
export const RetryOutcome = z.enum(["queued", "nothing", "unknown"])
export type RetryOutcome = z.infer<typeof RetryOutcome>

/** Response to POST /api/retry */
export const Retried = z.object({
  ok: z.literal(true),
  outcome: RetryOutcome.exclude(["unknown"]),
})

/** Response payload for GET /api/inbox */
export const InboxView = z.object({
  boot: z.string(),
  version: z.number(),
  mode: Mode,
  rows: z.array(ThreadRow),
  syncing: z.boolean(),
  syncedAt: z.string().nullable(),
  error: z.string().nullable(),
  /** Why filters.json couldn't be loaded, while no filter acts */
  filterError: z.string().nullable(),
  failures: z.array(SendFailure),
})
export type InboxView = z.infer<typeof InboxView>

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

/** Stable key for a timeline item, used to track seen items across reloads */
export function itemKey(e: TimelineEvent): string {
  if (e.event === "committed" && e.sha) return `committed:${e.sha}`
  if (e.id != null) return `${e.event}:${e.id}`
  const extra = e.sha ?? e.requested ?? (e.path ? `${e.path}:${e.line ?? ""}` : "")
  return `${e.event}:${e.at ?? ""}:${e.who ?? ""}:${extra}`
}

export const NEWS_FIRST = 20
export const NEWS_MAX = 50

/** Extract all newsworthy events after `since`, sorted oldest first, each
 *  marked when it mentions `login`. A team mention is told by the
 *  notification's reason instead. */
export function newsOf(
  events: TimelineEvent[],
  since: string | null,
  login: string,
): NewsItem[] {
  const mention = login
    ? new RegExp(`(^|[^\\w/])@${login.replace(/[^\w-]/g, "\\$&")}(?![\\w/-])`, "i")
    : null
  return events
    .filter(
      (e): e is TimelineEvent & { event: NewsEventKind; at: string } =>
        NEWS_EVENTS.has(e.event) && e.at !== null && e.at > (since ?? ""),
    )
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
    .map((e) => ({
      ...e,
      mentionsYou: !mention
        ? false
        : e.event === "review_requested"
          ? !!e.requested && mention.test(`@${e.requested}`)
          : !!e.body && e.event !== "committed" && mention.test(e.body),
    }))
}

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
    ...(e.reviewId !== undefined && { review: `reviewed:${e.reviewId}` }),
    ...(e.inReplyTo !== undefined && { replyTo: `review_comment:${e.inReplyTo}` }),
    mentionsYou: e.mentionsYou,
    seen,
  }
}
