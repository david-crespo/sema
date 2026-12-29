// Pure timeline analysis: news extraction, own-activity detection, GitHub read
// inference, and sighting diffs.

import { match } from "ts-pattern"
import {
  CLOSED,
  MERGED,
  NEWS_EVENTS,
  UNNOTIFIED_EVENTS,
  actorLogin,
  hasTextToRead,
  type ClearActor,
  type Found,
  type NewsEventKind,
  type NewsItem,
  type PreviousSighting,
  type RuleMatch,
  type TimelineEvent,
} from "./types.ts"

/** Stable key for a timeline item, used to track seen items across reloads. */
export function itemKey(e: TimelineEvent): string {
  if (e.event === "committed" && e.sha) return `committed:${e.sha}`
  if (e.id != null) return `${e.event}:${e.id}`
  // GitHub emits separate events with identical timestamp and actor for bulk labels/assignees.
  const extra =
    e.sha ??
    e.requested ??
    e.assignee ??
    e.label ??
    e.milestone ??
    (e.path ? `${e.path}:${e.line ?? ""}` : "")
  return `${e.event}:${e.at ?? ""}:${e.who ?? ""}:${extra}`
}

/** Max delay between a `merged` event and its paired `closed` event. */
const MERGE_CLOSE_MS = 5_000

/** Return a lookup mapping each `closed` event to its paired `merged` event.
 *  GitHub emits both by the same actor, often a second apart. */
export function mergeOf(
  events: readonly TimelineEvent[],
): (e: TimelineEvent) => TimelineEvent | undefined {
  const merges = events.filter((e) => e.event === "merged" && e.at !== null)
  return (e) => {
    if (e.event !== "closed" || e.at === null) return undefined
    const at = Date.parse(e.at)
    return merges.find((m) => {
      const after = at - Date.parse(m.at!)
      return m.who === e.who && after >= 0 && after <= MERGE_CLOSE_MS
    })
  }
}

/** Regex matching a direct `@login` mention. */
export const mentionPattern = (login: string) =>
  login
    ? new RegExp(`(^|[^\\w/])@${login.replace(/[^\w-]/g, "\\$&")}(?![\\w/-])`, "i")
    : null

/** Return newsworthy events after `since` (oldest first), flagging direct `@login`
 *  mentions and excluding the `closed` event paired with a merge. */
export function newsOf(
  events: TimelineEvent[],
  since: string | null,
  login: string,
): NewsItem[] {
  const mention = mentionPattern(login)
  const merge = mergeOf(events)
  return events
    .filter(
      (e): e is TimelineEvent & { event: NewsEventKind; at: string } =>
        NEWS_EVENTS.has(e.event) && e.at !== null && e.at > (since ?? "") && !merge(e),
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

/** Timestamp when `login` merged a PR, or null. */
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
}

export const NOBODY: Me = { login: "" }

const AUTO_MERGE_ENABLED = new Set([
  "auto_merge_enabled",
  "auto_squash_enabled",
  "auto_rebase_enabled",
])

/** Identify auto-merged timestamps and whether auto-merge is currently enabled,
 *  tracking enable/disable events in chronological order. */
export function autoMergesIn(events: readonly TimelineEvent[]) {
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

/** SHAs of commits force-pushed by `me`. Because a force push rewrites the branch,
 *  the new head and all preceding commits belong to that push; later commits have no pusher. */
function forcePushedBy(events: readonly TimelineEvent[], me: Me): ReadonlySet<string> {
  const heads = new Set(
    events.flatMap((e) => (e.sha && isForcePush(e) && e.who === me.login ? [e.sha] : [])),
  )
  const last = events.findLastIndex(
    (e) => e.event === "committed" && !!e.sha && heads.has(e.sha),
  )
  return new Set(
    events
      .slice(0, last + 1)
      .flatMap((e) => (e.event === "committed" && e.sha ? [e.sha] : [])),
  )
}

const isForcePush = (e: TimelineEvent) => e.event === "head_ref_force_pushed"

/** Return a predicate for non-commit events performed by `me`. Excludes auto-merges
 *  (and their paired close), which GitHub attributes to the enabler even though they happen later. */
function actedIn(events: readonly TimelineEvent[], me: Me): (e: TimelineEvent) => boolean {
  const auto = autoMergesIn(events).merges
  const merge = mergeOf(events)
  return (e) => {
    const m = merge(e) ?? e
    return (
      actorLogin(e) === me.login &&
      !(m.event === "merged" && m.at !== null && auto.has(m.at))
    )
  }
}

interface Opening {
  author: string | null
  createdAt: string | null
}

/** Return a predicate for events belonging to `me`: own non-commit actions, own
 *  force-pushed commits, and commits dated at or before `me` opened the PR.
 *  Later pushes of older commits are caught by `unknownPush`. */
export function ownIn(
  events: readonly TimelineEvent[],
  t: Opening,
  me: Me,
): (e: TimelineEvent) => boolean {
  const acted = actedIn(events, me)
  const pushed = forcePushedBy(events, me)
  const opened = t.author === me.login && t.createdAt ? Date.parse(t.createdAt) : null
  return (e) =>
    e.event === "committed"
      ? (!!e.sha && pushed.has(e.sha)) ||
        (opened !== null && e.at !== null && Date.parse(e.at) <= opened)
      : acted(e)
}

/** Own event types that imply the user visited the thread page on GitHub. */
const READ_EVENTS: ReadonlySet<string> = new Set([
  "commented",
  "reviewed",
  "review_comment",
  "closed",
  "merged",
  "transferred",
])

/** Grace window before an own action during which other items with text stay unread. */
export const READ_MARGIN_MS = 2 * 60_000

/** Infer when the user last visited the thread on GitHub (`at`) from own page-based
 *  actions, and whether earlier items were read there. Text items need READ_MARGIN_MS
 *  before `at` so replies arriving while writing stay unread; review comments use the
 *  later of their own timestamp and their review's submission time. */
export function readByOwn(
  events: readonly TimelineEvent[],
  me: Me,
): {
  at: string | null
  readAt: (posted: string) => boolean
  read: (e: TimelineEvent) => boolean
} {
  const own = actedIn(events, me)
  const at =
    events
      .flatMap((e) => (READ_EVENTS.has(e.event) && e.at && own(e) ? [e.at] : []))
      .sort()
      .at(-1) ?? null
  const reviews = new Map(
    events.flatMap((e) => (e.event === "reviewed" ? [[e.id, e.at] as const] : [])),
  )
  const readAt = (posted: string) =>
    !!at && Date.parse(posted) + READ_MARGIN_MS < Date.parse(at)
  const read = (e: TimelineEvent) => {
    const review = e.reviewId === undefined ? null : reviews.get(e.reviewId)
    const shown = review && e.at && review > e.at ? review : e.at
    if (!at || !shown) return false
    return hasTextToRead(e) ? readAt(shown) : shown < at
  }
  return { at, readAt, read }
}

const LATEST_EVENTS: Record<string, string> = {
  "issues/comments": "commented",
  "pulls/comments": "review_comment",
  reviews: "reviewed",
}

/** True if `events` contains the comment or review referenced by `latest_comment_url`. */
export function hasLatestComment(events: readonly TimelineEvent[], url: string): boolean {
  const m = url.match(/\/(issues\/comments|pulls\/comments|reviews)\/(\d+)$/)
  const event = m ? LATEST_EVENTS[m[1]!] : undefined
  return !!event && events.some((e) => e.event === event && e.id === Number(m![2]))
}

/** Return the user's latest close or merge (as MERGED or CLOSED) if nobody else acted
 *  at or after it and the thread was not reopened. Undated external events disqualify
 *  it; commits are ignored since GitHub disallows commits on closed PRs without a reopen. */
export function closedByOwn(
  events: readonly TimelineEvent[],
  me: Me,
): { match: RuleMatch; at: string } | null {
  const own = actedIn(events, me)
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
  const merge = mergeOf(events)
  const merged = ends.some(
    (e) => own(e) && e.at === closedAt && (merge(e) ?? e).event === "merged",
  )
  return { match: merged ? MERGED : CLOSED, at: closedAt }
}

/** True if `me` acted between `previous` and `updatedAt` with no undated or unread external news
 *  in or after that window (ignoring label/milestone changes and non-commit items read on GitHub).
 *  First sightings require `me` to have opened the thread or read its opening post; later PR
 *  sightings require known heads and no unattributed push. */
export function onlyOwn(
  events: readonly TimelineEvent[],
  t: {
    kind: string
    author: string | null
    createdAt: string | null
    updatedAt: string
    headSha: string | null
  },
  previous: PreviousSighting | null,
  me: Me,
): boolean {
  const { readAt, read } = readByOwn(events, me)
  const opened = t.author === me.login || (!!t.createdAt && readAt(t.createdAt))
  if (!previous && !opened) return false
  const own = ownIn(events, t, me)
  const pr = t.kind === "PullRequest" && previous
  if (pr && (!pr.headSha || !t.headSha || unknownPush(events, pr, t.headSha, me)))
    return false
  const since = events.filter(
    (e) =>
      (!e.at || e.at > (previous?.updatedAt ?? "")) &&
      !(pr && e.event === "committed" && e.at && e.at > pr.polledAt),
  )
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

/** True if `head` changed since `previous` without a force push by `me` to `head`.
 *  Catches pushes whose commits predate `previous` or are not in the timeline yet. */
export const unknownPush = (
  events: readonly TimelineEvent[],
  previous: PreviousSighting | null,
  head: string | null,
  me: Me,
) =>
  !!previous?.headSha &&
  !!head &&
  head !== previous.headSha &&
  !events.some((e) => isForcePush(e) && e.who === me.login && e.sha === head)

/** True if the PR head changed since `previous` and the new commit is missing from `events`. */
export const lacksHead = (
  events: readonly TimelineEvent[],
  previous: PreviousSighting | null,
  head: string | null,
) =>
  !!previous?.headSha &&
  !!head &&
  head !== previous.headSha &&
  !events.some((e) => e.event === "committed" && e.sha === head)

/** Classify what changed since `previous` (`activity`, `own`, `changed`, or `same`;
 *  see Found in AGENTS.md) by comparing `events` and opening body against `before`.
 *
 *  Also returns keys of new external activity (`added`) and whether `me` read any new
 *  external text on GitHub (`readText`, which suppresses the `own` rule). Falls back to
 *  `onlyOwn` when there is no prior stored timeline. Events newer than `previous.polledAt`
 *  (or commits after the prior head) still count as new when an earlier fetch lagged. */
export function foundSince(
  events: TimelineEvent[],
  t: {
    kind: string
    author: string | null
    createdAt: string | null
    updatedAt: string
    headSha: string | null
    body: string | null
  },
  previous: PreviousSighting | null,
  before: { events: TimelineEvent[] | null; body: string | null },
  me: Me,
): { found: Found; added: string[]; readText: boolean } {
  const listed = (es: TimelineEvent[]) => newsOf(es, null, me.login)
  const own = ownIn(events, t, me)
  const byOthers = (es: TimelineEvent[]) =>
    listed(es).flatMap((e) =>
      own(e) || UNNOTIFIED_EVENTS.has(e.event) ? [] : [itemKey(e)],
    )
  // Commits use author dates, so one can be pushed after the user read the page.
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
  const oldHead =
    t.headSha === previous.headSha
      ? -1
      : events.findIndex((e) => e.event === "committed" && e.sha === previous.headSha)
  const fresh = events.filter(
    (e, i) =>
      !was.has(itemKey(e)) ||
      (e.event === "committed"
        ? oldHead >= 0 && i > oldHead
        : !!e.at && e.at > previous.polledAt),
  )
  const added = byOthers(fresh.filter(unread))
  const readText = readTextIn(fresh)
  // Head SHA can advance before the timeline lists the new commits.
  if (added.length || unknownPush(events, previous, t.headSha, me))
    return { found: "activity", added, readText }
  if (fresh.some(own)) return { found: "own", added, readText }
  const items = listed(events)
  const keys = new Set(items.map(itemKey))
  // Resolved state is undefined when unavailable or from older stored timelines.
  const edited = items.some((e) => {
    const w = was.get(itemKey(e))
    const known = e.resolved !== undefined && w?.resolved !== undefined
    return !!w && (e.body !== w.body || (known && e.resolved !== w.resolved))
  })
  // Remaining new listed items are label/milestone changes or items already read on GitHub.
  const changed =
    listed(fresh).length > 0 ||
    edited ||
    listed(before.events).some((w) => !keys.has(itemKey(w))) ||
    (before.body !== null && t.body !== null && t.body !== before.body)
  return { found: changed ? "changed" : "same", added, readText }
}

/** Return external news since the user's last clear. */
export function newItems(
  events: TimelineEvent[],
  t: Opening & { kind: string },
  clearedSince: string | null,
  clearedActor: ClearActor | null,
  me: Me,
): { cleared: boolean; items: NewsItem[] } {
  const since = match(clearedActor)
    .with("merged", () => mergedByUserAt(events, t, me.login) ?? clearedSince)
    .with("user", "own", null, () => clearedSince)
    .exhaustive()
  const own = ownIn(events, t, me)
  const items = newsOf(events, since, me.login).filter((e) => !own(e))
  return { cleared: since !== null, items }
}
