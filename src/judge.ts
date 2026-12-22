// What sema concludes from a thread's timeline, as pure functions of its
// events: the news in it, which events are the user's own, what the user read
// on GitHub, whether the user closed the thread, and what a sighting found.

import { match } from "ts-pattern"
import {
  CLOSED,
  MERGED,
  NEWS_EVENTS,
  UNNOTIFIED_EVENTS,
  hasTextToRead,
  type ClearActor,
  type Found,
  type NewsEventKind,
  type NewsItem,
  type PreviousSighting,
  type RuleMatch,
  type TimelineEvent,
} from "./types.ts"

/** Stable key for a timeline item, used to track seen items across reloads */
export function itemKey(e: TimelineEvent): string {
  if (e.event === "committed" && e.sha) return `committed:${e.sha}`
  if (e.id != null) return `${e.event}:${e.id}`
  // GitHub records several assignees or labels added in one action as
  // separate events with the same time and actor
  const extra =
    e.sha ??
    e.requested ??
    e.assignee ??
    e.label ??
    e.milestone ??
    (e.path ? `${e.path}:${e.line ?? ""}` : "")
  return `${e.event}:${e.at ?? ""}:${e.who ?? ""}:${extra}`
}

/** The longest a close may be dated after a merge, in milliseconds, and
 *  still count as the close that came with it */
const MERGE_CLOSE_MS = 5_000

/** A lookup of the `merged` event in `events` that a `closed` event came
 *  with, if any. GitHub records a pull request's merge as a `merged` and a
 *  `closed` event by the same person, and dates the `closed` at the same time
 *  or a second later. */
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

/** A direct mention of the user in a post or comment */
export const mentionPattern = (login: string) =>
  login
    ? new RegExp(`(^|[^\\w/])@${login.replace(/[^\w-]/g, "\\$&")}(?![\\w/-])`, "i")
    : null

/** Extract all newsworthy events after `since`, sorted oldest first, each
 *  marked when it mentions `login`. A team mention is told by the
 *  notification's reason instead. The close that comes with a merge isn't
 *  news (see mergeOf). */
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

export const NOBODY: Me = { login: "", name: null }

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

/** A check of whether `me` performed an event in one timeline's `events`.
 *  An auto-merge's `merged` and `closed` events (see autoMergesIn) aren't
 *  `me`'s. GitHub records them as by whoever enabled auto-merge, but the pull
 *  request merges later, once its requirements are met, so the merge is news
 *  to the user. */
export function ownIn(
  events: readonly TimelineEvent[],
  me: Me,
): (e: TimelineEvent) => boolean {
  const auto = autoMergesIn(events).merges
  const merge = mergeOf(events)
  return (e) => {
    const m = merge(e) ?? e
    return byMe(e, me) && !(m.event === "merged" && m.at !== null && auto.has(m.at))
  }
}

/** The kinds of the user's own items that show they were on the thread's page
 *  on GitHub */
const READ_EVENTS: ReadonlySet<string> = new Set([
  "commented",
  "reviewed",
  "review_comment",
  "closed",
  "merged",
  "transferred",
])

/** How long before the user's comment or other action on GitHub an item with
 *  text to read isn't counted as read, since it may have arrived while the
 *  user was writing (see readByOwn) */
export const READ_MARGIN_MS = 2 * 60_000

/** When the user was last on the thread's page on GitHub, as far as its
 *  timeline `events` show, and whether they read someone else's item `e`
 *  there. `at` is the time of the user's newest comment, review, review
 *  comment, close, merge, or transfer to another repo (see ownIn), or null.
 *  A push or a label change can be made without the page. `readAt(posted)`
 *  is whether the user read text from that time, such as the opening post. An
 *  item was read when it is dated before `at`, or more than READ_MARGIN_MS
 *  before when it has text to read, since it can have come while the user was
 *  writing. A commit is dated when it was written, not when it was pushed. A
 *  comment in a pending review isn't visible to others until the review is
 *  submitted, so a review comment is dated by the later of its date and its
 *  review's. */
export function readByOwn(
  events: readonly TimelineEvent[],
  me: Me,
): {
  at: string | null
  readAt: (posted: string) => boolean
  read: (e: TimelineEvent) => boolean
} {
  const own = ownIn(events, me)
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

/** Whether `events` include the comment or review that a notification's
 *  latest_comment_url points to */
export function hasLatestComment(events: readonly TimelineEvent[], url: string): boolean {
  const m = url.match(/\/(issues\/comments|pulls\/comments|reviews)\/(\d+)$/)
  const event = m ? LATEST_EVENTS[m[1]!] : undefined
  return !!event && events.some((e) => e.event === event && e.id === Number(m![2]))
}

/** When `me` closed the thread and nobody else acted at or after that close,
 *  the close's time and what the merged rule records: MERGED when the close
 *  came with the user's merge (see mergeOf), and CLOSED otherwise. The close
 *  is the user's last close or merge, unless any reopen follows it. An
 *  undated event by someone else may be later, so it also counts. Commits
 *  don't count: GitHub adds no commits to a closed pull request, so a commit
 *  after the close comes with a reopen, which already rules out the close. An
 *  auto-merge isn't the user's merge (see ownIn). */
export function closedByOwn(
  events: readonly TimelineEvent[],
  me: Me,
): { match: RuleMatch; at: string } | null {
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
  const merge = mergeOf(events)
  const merged = ends.some(
    (e) => own(e) && e.at === closedAt && (merge(e) ?? e).event === "merged",
  )
  return { match: merged ? MERGED : CLOSED, at: closedAt }
}

/** True when the timeline shows `me` acting between the `previous` sighting
 *  and `updatedAt`, with no news by another actor in that window or after it,
 *  since a done would clear that too, and no undated news by another actor.
 *  On a first sighting (`previous` null), `me` must also have opened the
 *  thread or read its opening post on GitHub (see readByOwn), as when `me`
 *  transferred someone else's issue from an unwatched repo into a watched one. Other events by someone else, such as adding the thread to a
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
 *  was polled is new too. So can a timeline that RunOnlyPulls stored on
 *  finding a push. A commit is dated when it was written, so when the head
 *  has changed, a commit listed after the head at `previous` is new instead.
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
 *  decide). `readText` is in memory only, since the own rule checks a
 *  sighting only in the sync that stores it. */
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
export function newItems(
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
