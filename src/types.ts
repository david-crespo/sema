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

export const WRITE_MODES = ["simulate", "live"] as const
export type WriteMode = (typeof WRITE_MODES)[number]

/** Where a journal entry came from: the write mode of the process that
 *  created it, or the gh-notif import. Only `live` entries are ever sent. */
export const Origin = z.enum([...WRITE_MODES, "import"])
export type Origin = z.infer<typeof Origin>

/** Who recorded a journal entry */
export const Actor = z.enum(["user", "own", "merged", "rule"])
export type Actor = z.infer<typeof Actor>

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

/** Journal action kinds */
export const Act = z.enum([...USER_ACTS, "undo"])
export type Act = z.infer<typeof Act>

/** Outbound GitHub API write calls */
export const Call = z.enum(["done", "unsubscribe", "subscribe"])
export type Call = z.infer<typeof Call>

/** Delivery state for a journal entry's GitHub call. `simulated` is a call
 *  completed locally without any GitHub delivery; `sent` is a confirmed one;
 *  `unknown` is a live send interrupted before its outcome was recorded. */
export const GithubState = z.enum([
  "none",
  "waiting",
  "sending",
  "sent",
  "simulated",
  "unknown",
  "failed",
  "superseded",
  "stale",
])
export type GithubState = z.infer<typeof GithubState>

export const OPEN_WHATS = ["thread", "github"] as const
export type OpenWhat = (typeof OPEN_WHATS)[number]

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

export type NewsEventKind =
  | "commented"
  | "reviewed"
  | "review_comment"
  | "merged"
  | "closed"
  | "reopened"
  | "committed"
  | "head_ref_force_pushed"
  | "review_requested"
  | "ready_for_review"
  | "convert_to_draft"
  | "renamed"

/** Append-only journal record */
export interface JournalEntry {
  id: number
  batch: number
  threadId: string
  at: string
  actor: Actor
  what: Act
  notificationId: number
  reverses: number | null
  call: Call | null
  origin: Origin
  github: GithubState
  sendAt: number | null
  sentAt: string | null
  error: string | null
}

/** Normalized notification listing entry produced at the GitHub boundary */
export interface ThreadNotification {
  id: string
  reason: NotificationReason
  unread: boolean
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
  /** Fallback commit author name when no login is present */
  name: z.string().optional(),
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

/** A timeline event enriched with mention detection */
export type NewsItem = TimelineEvent & { mentionsYou: boolean }

/** Compact item stored in a per-sighting input snapshot */
export interface SnapshotItem {
  key: string
  event: string
  who: string | null
  at: string | null
  body: string | null
  mentionsYou: boolean
  state?: string
  requested?: string
  path?: string
  line?: number
  diffHunk?: string
  rename?: { from: string; to: string }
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

/** Compact per-sighting snapshot retained for offline filter evaluation */
export interface SightingSnapshot {
  v: 1
  repo: string
  kind: ThreadKind
  number: number | null
  title: string
  body: string | null
  comment: { author: string | null; body: string | null } | null
  state: ThreadState | null
  author: string | null
  labels: string[]
  size: ThreadSize | null
  reason: NotificationReason
  unsubscribed: boolean
  /** News since the previous sighting, or null when it couldn't be judged: the
   *  timeline was unavailable or the user's teams unknown */
  items: SnapshotItem[] | null
}

/** A filter rule match attached to an inbox thread or hidden timeline item */
export const FilterMatch = z.object({
  id: z.string(),
  name: z.string(),
  scope: z.enum(["thread", "item", "all_items"]).optional(),
  reason: z.string().optional(),
})
export type FilterMatch = z.infer<typeof FilterMatch>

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
  filteredBy: FilterMatch.nullable(),
})
export type ThreadRow = z.infer<typeof ThreadRow>

/** Explicit API shape for a timeline item returned by GET /api/thread */
export const ThreadItem = TimelineEvent.pick({
  event: true,
  who: true,
  at: true,
  state: true,
  requested: true,
  path: true,
  line: true,
  diffHunk: true,
  rename: true,
}).extend({
  key: z.string(),
  body: z.string().nullable(),
  bodyHtml: z.string().nullable(),
  url: z.string().nullable(),
  mentionsYou: z.boolean(),
  seen: z.boolean(),
  hiddenBy: FilterMatch.nullable(),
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

/** A GitHub call that failed or whose outcome is unknown, listed until a later
 *  action on the thread replaces it */
export const SendFailure = z.object({
  threadId: z.string(),
  title: z.string(),
  call: Call.nullable(),
  github: GithubState.extract(["failed", "unknown"]),
  error: z.string().nullable(),
})
export type SendFailure = z.infer<typeof SendFailure>

/** Response payload for GET /api/inbox */
export const InboxView = z.object({
  boot: z.string(),
  version: z.number(),
  mode: z.enum(WRITE_MODES),
  rows: z.array(ThreadRow),
  syncing: z.boolean(),
  syncedAt: z.string().nullable(),
  error: z.string().nullable(),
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

/** Normalize an ISO-8601 timestamp to canonical UTC (YYYY-MM-DDTHH:mm:ss.sssZ)
 *  so lexicographical comparisons and SQLite ORDER BY match chronological order. */
export function canonicalIso(raw: string | null | undefined): string | null {
  if (!raw) return null
  const ms = Date.parse(raw)
  return Number.isNaN(ms) ? raw : new Date(ms).toISOString()
}

/** Stable key for a timeline item, used to track seen items across reloads */
export function itemKey(e: TimelineEvent): string {
  if (e.event === "committed" && e.sha) return `committed:${e.sha}`
  if (e.id != null) return `${e.event}:${e.id}`
  const extra = e.sha ?? e.requested ?? (e.path ? `${e.path}:${e.line ?? ""}` : "")
  return `${e.event}:${e.at ?? ""}:${e.who ?? e.name ?? ""}:${extra}`
}

const NEWS_EVENTS: ReadonlySet<string> = new Set<NewsEventKind>([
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

export const NEWS_FIRST = 20
export const NEWS_MAX = 50

/** Extract all newsworthy events after `since`, sorted oldest first */
export function newsOf(
  events: TimelineEvent[],
  since: string | null,
  me: { login: string; teams: string[] },
): NewsItem[] {
  const sinceIso = canonicalIso(since) ?? ""
  const names = [me.login, ...me.teams]
    .filter((n) => n.length > 0)
    .map((n) => n.replace(/[^\w/-]/g, "\\$&"))
  const mention = names.length
    ? new RegExp(`(^|[^\\w/])@(${names.join("|")})(?![\\w/-])`, "i")
    : null
  return events
    .filter((e) => {
      if (!NEWS_EVENTS.has(e.event) || !e.at) return false
      return (canonicalIso(e.at) ?? e.at) > sinceIso
    })
    .map((e) => ({ e, at: canonicalIso(e.at) ?? e.at! }))
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
    .map(({ e, at }) => ({
      ...e,
      at,
      who: e.who ?? e.name ?? null,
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
  const kept = trimThreadItems(items, cleared)
  const known = new Map(items.map((e) => [e.key, e]))
  const comments = timeline
    .filter((e) => e.event === "review_comment")
    .map((e) => known.get(itemKey(e)) ?? toThreadItem(e, true, null))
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

/** Trim rendered thread items after item-level filtering so hidden items cannot
 *  crowd out visible items. Keeps up to `limit` items, prioritizing unhidden
 *  items when the list exceeds the cap. */
function trimThreadItems(items: ThreadItem[], cleared: boolean): ThreadItem[] {
  const limit = cleared ? NEWS_MAX : NEWS_FIRST
  if (items.length <= limit) return items
  const visible = items.filter((e) => !e.hiddenBy)
  if (!visible.length) return items.slice(-limit)
  const keptVisible = new Set(visible.slice(-limit))
  // Keep every item from the earliest kept visible item onward, capped if
  // hidden items would still make the tail huge.
  const firstVisibleIdx = items.findIndex((e) => keptVisible.has(e))
  const tail = items.slice(firstVisibleIdx)
  if (tail.length <= limit * 2) return tail
  return tail.filter((e, i) => keptVisible.has(e) || i >= tail.length - limit)
}

/** Build an explicit API ThreadItem without leaking internal event fields */
export function toThreadItem(
  e: NewsItem,
  seen: boolean,
  hiddenBy: FilterMatch | null,
): ThreadItem {
  return {
    key: itemKey(e),
    event: e.event,
    who: e.who ?? e.name ?? null,
    at: canonicalIso(e.at),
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
    hiddenBy,
  }
}

/** Convert timeline items into compact sighting snapshot items */
export function toSnapshotItems(items: readonly NewsItem[]): SnapshotItem[] {
  return items.map((e) => ({
    key: itemKey(e),
    event: e.event,
    who: e.who ?? e.name ?? null,
    at: canonicalIso(e.at),
    body: e.body ?? null,
    mentionsYou: e.mentionsYou,
    ...(e.state && { state: e.state }),
    ...(e.requested && { requested: e.requested }),
    ...(e.path && { path: e.path }),
    ...(e.line !== undefined && { line: e.line }),
    ...(e.diffHunk && { diffHunk: e.diffHunk }),
    ...(e.rename && { rename: e.rename }),
  }))
}
