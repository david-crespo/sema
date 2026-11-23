// Inbox coordinator: syncs GitHub notifications into Store, applies automatic
// rules (own-activity-only, user-merged PR, unsubscribed non-addressed),
// evaluates read-time filters, assembles thread content, and drains the delayed
// send queue according to the configured write mode.

import { match } from "ts-pattern"
import { evaluateFilters, readFiltersFile, type LoadedFilters } from "./filters.ts"
import { RequestError, type GitHubClient, type Subject } from "./github.ts"
import {
  Store,
  type FetchedSighting,
  type SendOptions,
  type StoredThread,
  type TimelineTarget,
} from "./store.ts"
import {
  canonicalIso,
  errorMessage,
  itemKey,
  newsOf,
  threadViewItems,
  toSnapshotItems,
  toThreadItem,
  type Actor,
  type InboxView,
  type JournalEntry,
  type NewsItem,
  type OpenWhat,
  type ShownThread,
  type SightingSnapshot,
  type ThreadComment,
  type ThreadContent,
  type ThreadItem,
  type ThreadNotification,
  type ThreadSize,
  type ThreadState,
  type TimelineEvent,
  type UserAct,
  type WriteMode,
} from "./types.ts"

export const UNDO_MS = 4000
/** How often to sync while a page is open, unless GitHub's X-Poll-Interval is longer */
export const POLL_MS = 60_000
const RATE_LIMIT_MS = 60_000
const OPEN_MS = 90_000
const WAIT_MS = 25_000
const SIMULATED_MS = 50
const NO_FILTERS: LoadedFilters = { rules: [], error: null }

const isIssueOrPr = (t: { kind: string; number: number | null }): boolean =>
  t.number !== null && (t.kind === "Issue" || t.kind === "PullRequest")

const subjectLogin = (s: Subject | null): string | null =>
  s?.user?.login ?? s?.author?.login ?? null

/** The notification's latest comment URL, or null when it only points to the subject */
const latestCommentOf = (n: ThreadNotification): string | null =>
  n.subject.latestCommentUrl !== n.subject.url ? n.subject.latestCommentUrl : null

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
      .filter((e) => e.event === "merged" && e.who === login && e.at)
      .map((e) => canonicalIso(e.at) ?? e.at!)
      .sort()
      .at(-1) ?? null
  )
}

export interface Me {
  login: string
  name: string | null
  /** Qualified team names ("org/team"), or null when they couldn't be fetched */
  teams: string[] | null
}

const NOBODY: Me = { login: "", name: null, teams: [] }

/** `me` for matching mentions on display, where unknown teams match none */
const forDisplay = (me: Me) => ({ ...me, teams: me.teams ?? [] })

/** Whether `me` performed `e`. A commit's `who` is its git author name, so a
 *  commit is attributed by that name matching the login or profile name. */
const byMe = (e: TimelineEvent, me: Me): boolean =>
  e.who !== null && (e.who === me.login || (e.event === "committed" && e.who === me.name))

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

/** True when `me` merged the PR and nobody else acted at or after that merge.
 *  An undated event by someone else may be later, so it also counts. */
export function mergedByOwn(
  events: readonly TimelineEvent[],
  t: { kind: string },
  me: Me,
): boolean {
  const mergedAt = mergedByUserAt(events, t, me.login)
  if (!mergedAt) return false
  return events.every(
    (e) => byMe(e, me) || (e.at !== null && (canonicalIso(e.at) ?? e.at) < mergedAt),
  )
}

/** True when the timeline shows `me` acting between `previous` and `updatedAt`
 *  and nobody else: no other actor in that window, no undated event by someone
 *  else, and, on a first sighting (`previous` null), `me` opened the thread. */
export function onlyOwn(
  events: readonly TimelineEvent[],
  t: { author: string | null; updatedAt: string },
  previous: string | null,
  me: Me,
): boolean {
  if (!previous && t.author !== me.login) return false
  const prevIso = canonicalIso(previous) ?? ""
  const upIso = canonicalIso(t.updatedAt) ?? t.updatedAt
  const inWindow = events.filter((e) => {
    if (!e.at) return true
    const at = canonicalIso(e.at) ?? e.at
    return at > prevIso && at <= upIso
  })
  return inWindow.some((e) => e.at && byMe(e, me)) && inWindow.every((e) => byMe(e, me))
}

function newItems(
  events: TimelineEvent[],
  t: { kind: string; author: string | null },
  clearedSince: string | null,
  clearedActor: Actor | null,
  me: { login: string; teams: string[] },
): { cleared: boolean; items: NewsItem[] } {
  const since = match(clearedActor)
    .with("merged", () => mergedByUserAt(events, t, me.login) ?? clearedSince)
    .with("user", "own", "rule", null, () => clearedSince)
    .exhaustive()
  const items = newsOf(events, since, me).filter((e) =>
    e.event === "committed" ? t.author !== me.login : e.who !== me.login,
  )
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
 *  When either is gone (404 or 410), its detail is the `stored` thread's. */
export async function fetchThreadSubject(
  github: Pick<GitHubClient, "getSubject">,
  n: ThreadNotification,
  stored: StoredThread | null = null,
): Promise<Omit<FetchedSighting, "snapshot" | "own" | "mergedOwn" | "events">> {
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
          labels: s?.labels?.map((l) => l.name) ?? [],
          size,
          body: s?.body ?? null,
          bodyHtml: s?.body_html ?? null,
        }
      : {
          url: stored.url,
          state: stored.state,
          author: stored.author,
          labels: stored.labels,
          size: stored.size,
          body: stored.body,
          bodyHtml: stored.bodyHtml,
        }

  return {
    repo,
    kind: subject.kind,
    number,
    title: subject.title,
    ...detail,
    comment: c || !commentUrl || !stored ? comment : stored.comment,
  }
}

export interface InboxOptions {
  store: Store
  github: GitHubClient
  mode: WriteMode
  skipRepos?: string[]
  filtersPath?: string | null
  undoMs?: number
  simulatedMs?: number
  waitMs?: number
  /** How often to sync while no page has requested the inbox recently. With 0,
   *  the default, the inbox syncs only while a page is open. */
  idleSyncMs?: number
}

export class Inbox {
  readonly mode: WriteMode
  #store: Store
  #github: GitHubClient
  #skipRepos: Set<string>
  #filtersPath: string | null
  #undoMs: number
  #simulatedMs: number
  #waitMs: number
  #idleSyncMs: number
  #version = 0
  #waiters = new Set<() => void>()
  #syncing: Promise<boolean> | null = null
  #syncTimer: ReturnType<typeof setTimeout> | undefined
  #pollMs = POLL_MS
  #lastAsked = 0
  #syncedAt = 0
  #notBefore = 0
  #error: string | null = null
  #sendTimer: ReturnType<typeof setTimeout> | undefined
  #sending: Promise<void> | null = null
  #closed = false
  #boot = `${Date.now()}`
  #me: Promise<Me> | null = null
  /** What #me resolved to */
  #viewer: Me | null = null
  #timelines = new Map<string, Promise<TimelineEvent[]>>()
  #checkedMerged = new Set<string>()
  #backfilling: Promise<void> | null = null
  #backfillTried = new Set<string>()

  constructor(options: InboxOptions) {
    this.mode = options.mode
    this.#store = options.store
    this.#github = options.github
    this.#skipRepos = new Set((options.skipRepos ?? []).map((r) => r.toLowerCase()))
    this.#filtersPath = options.filtersPath ?? null
    this.#undoMs = options.undoMs ?? UNDO_MS
    this.#simulatedMs = options.simulatedMs ?? SIMULATED_MS
    this.#waitMs = options.waitMs ?? WAIT_MS
    this.#idleSyncMs = options.idleSyncMs ?? 0
    // Resume any pending sends recovered on startup.
    this.#scheduleSends()
    this.#scheduleSync()
  }

  #changed() {
    this.#version++
    for (const wake of this.#waiters) wake()
  }

  #sendOptions(): SendOptions {
    return { delayMs: this.#undoMs, origin: this.mode }
  }

  #loadFilters(): Promise<LoadedFilters> {
    if (!this.#filtersPath) return Promise.resolve(NO_FILTERS)
    return readFiltersFile(this.#filtersPath)
  }

  /** Return the current inbox view. When `since` matches the current version,
   *  waits up to `waitMs` for the next state change before responding. */
  async view(since: number | null = null): Promise<InboxView> {
    if (this.#closed) throw new Error("Inbox is closed")
    this.#lastAsked = Date.now()
    this.#scheduleSync()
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
    this.#lastAsked = Date.now()

    const loaded = await this.#loadFilters()
    const who = loaded.rules.length ? await this.#who().catch(() => NOBODY) : NOBODY
    // Nothing below awaits, so the rows, contexts, and version are of one state
    const rows = this.#store.inboxRows()

    if (loaded.rules.length) {
      const me = forDisplay(who)
      const contexts = this.#store.inboxFilterData()
      for (const r of rows) {
        const ctx = contexts.get(r.id)
        if (ctx?.events) {
          const { cleared, items } = newItems(
            ctx.events,
            r,
            ctx.clearedSince,
            ctx.clearedActor,
            me,
          )
          r.filteredBy = evaluateFilters(loaded.rules, {
            repo: r.repo,
            reason: r.reason,
            title: r.title,
            author: r.author,
            body: ctx.body,
            cleared,
            items,
          }).filteredBy
        } else {
          r.filteredBy = evaluateFilters(loaded.rules, {
            repo: r.repo,
            reason: r.reason,
            title: r.title,
            author: r.author,
            body: ctx?.body ?? "",
            cleared: ctx?.clearedSince !== null && ctx?.clearedSince !== undefined,
            items: null,
          }).filteredBy
        }
      }
    }

    if (!this.#syncing) this.#backfillTimelines()

    return {
      boot: this.#boot,
      version: this.#version,
      mode: this.mode,
      rows,
      syncing: this.#syncing !== null,
      syncedAt: this.#store.meta("synced_at"),
      error: this.#error,
      filterError: loaded.error,
      failures: this.#store.failures(),
    }
  }

  /** Full thread content for the thread detail view in one call, or null for
   *  an unknown thread. With `storedOnly`, the content comes from what is
   *  already known, without asking GitHub, and is null when that isn't enough. */
  async thread(id: string, { storedOnly = false } = {}): Promise<ThreadContent | null> {
    if (this.#closed) throw new Error("Inbox is closed")
    const t = this.#store.threadData(id)
    if (!t) return null

    const loaded = await this.#loadFilters()
    let cleared = t.clearedSince !== null
    let items: ThreadItem[] = []
    let filteredBy = null

    if (isIssueOrPr(t)) {
      const [who, events] = await Promise.all(
        storedOnly
          ? [this.#viewer, this.#store.timeline(t.id, t.newestUpdatedAt)]
          : [
              this.#who().catch(() => NOBODY),
              this.#events({
                id: t.id,
                repo: t.repo,
                kind: t.kind,
                number: t.number!,
                updatedAt: t.newestUpdatedAt,
              }),
            ],
      )
      if (!who || !events) return null
      const me = forDisplay(who)
      const computed = newItems(events, t, t.clearedSince, t.clearedActor, me)
      cleared = computed.cleared
      const evalResult = loaded.rules.length
        ? evaluateFilters(loaded.rules, {
            repo: t.repo,
            reason: t.reason,
            title: t.title,
            author: t.author,
            body: t.body ?? "",
            cleared,
            items: computed.items,
          })
        : { filteredBy: null, hiddenBy: computed.items.map(() => null) }
      filteredBy = evalResult.filteredBy
      const seen = this.#store.seenKeys(id)
      const allItems = computed.items.map((e, i) =>
        toThreadItem(e, seen.has(itemKey(e)), evalResult.hiddenBy[i] ?? null),
      )
      items = threadViewItems(allItems, cleared, newsOf(events, null, me))
    } else if (loaded.rules.length) {
      filteredBy = evaluateFilters(loaded.rules, {
        repo: t.repo,
        reason: t.reason,
        title: t.title,
        author: t.author,
        body: t.body ?? "",
        cleared,
        items: null,
      }).filteredBy
    }

    return {
      id: t.id,
      repo: t.repo,
      kind: t.kind,
      number: t.number,
      title: t.title,
      url: t.url,
      reason: t.reason,
      updatedAt: t.updatedAt,
      state: t.state,
      author: t.author,
      labels: t.labels,
      size: t.size,
      inbox: t.inbox,
      unsubscribed: t.unsubscribed,
      filteredBy,
      cleared,
      body: t.body,
      bodyHtml: t.bodyHtml,
      comment: t.comment,
      items,
    }
  }

  /** Trigger a GitHub inbox sync if none is running. `force` bypasses
   *  If-Modified-Since. Resolves to whether the sync fetched everything. */
  sync(force = false): Promise<boolean> {
    if (this.#closed) return Promise.resolve(false)
    if (force) this.#backfillTried.clear()
    clearTimeout(this.#syncTimer)
    this.#syncing ??= this.#sync(force)
      .catch((e: unknown) => {
        const { message, rateLimit } = RequestError.catch({
          message: errorMessage(e),
        }).parse(e)
        this.#error = message
        if (rateLimit) {
          this.#notBefore = Date.now() + (rateLimit.retryAfterMs ?? RATE_LIMIT_MS)
        }
        return false
      })
      .finally(() => {
        this.#syncing = null
        this.#syncedAt = Date.now()
        if (this.#closed) return
        this.#changed()
        this.#scheduleSync()
      })
    this.#changed()
    return this.#syncing
  }

  /** Sync now if a sync is due, or set the timer for when it will be. A sync
   *  is due a poll interval after the last one ended while a page has
   *  requested the inbox recently, or an idle interval after it otherwise. It
   *  is never due before GitHub's poll interval or a rate limit's retry time. */
  #scheduleSync() {
    clearTimeout(this.#syncTimer)
    if (this.#closed || this.#syncing) return
    const open = Date.now() - this.#lastAsked < OPEN_MS
    const every = open ? this.#pollMs : this.#idleSyncMs
    if (!every) return
    const at = Math.max(this.#syncedAt + Math.max(every, this.#pollMs), this.#notBefore)
    if (at <= Date.now()) void this.sync()
    else this.#syncTimer = setTimeout(() => this.#scheduleSync(), at - Date.now())
  }

  async #sync(force: boolean): Promise<boolean> {
    const db = this.#store
    // Teams that couldn't be fetched are asked for again once per sync
    if (this.#viewer && !this.#viewer.teams) this.#me = null
    const listing = await this.#github.listInbox(force ? null : db.meta("last_modified"))
    const failed: string[] = []
    const fetchedIds = new Set<string>()

    if (listing) {
      this.#pollMs = listing.pollSeconds * 1000
      if (this.#closed) return false
      // Every listed thread, including those in skipped repos, so that a call
      // for a thread now listed in a skipped repo is not sent
      db.setListedRepos(listing.threads)
      const threads = this.#skipRepos.size
        ? listing.threads.filter((n) => !this.#skipRepos.has(n.repo.toLowerCase()))
        : listing.threads
      const known = db.updatedAts()
      const changed = threads.filter((n) => known.get(n.id) !== n.updatedAt)

      await pool(changed, 8, async (n) => {
        fetchedIds.add(n.id)
        try {
          const subject = await fetchThreadSubject(this.#github, n, db.threadData(n.id))
          const { news, own, mergedOwn, events } = await this.#judge({
            id: n.id,
            repo: subject.repo,
            kind: subject.kind,
            number: subject.number,
            author: subject.author,
            updatedAt: n.updatedAt,
            latestCommentUrl: latestCommentOf(n),
          })
          const snapshot: SightingSnapshot = {
            v: 1,
            repo: subject.repo,
            kind: subject.kind,
            number: subject.number,
            title: subject.title,
            body: subject.body,
            comment: subject.comment
              ? { author: subject.comment.author, body: subject.comment.body }
              : null,
            state: subject.state,
            author: subject.author,
            labels: subject.labels,
            size: subject.size,
            reason: n.reason,
            unsubscribed: db.isUnsubscribed(n.id),
            items: news && toSnapshotItems(news),
          }
          if (!this.#closed) {
            db.record(
              n,
              { ...subject, snapshot, own, mergedOwn, events },
              this.#sendOptions(),
            )
          }
        } catch (e) {
          failed.push(errorMessage(e))
        }
      })

      if (this.#closed) return false
      db.setListedUrls(threads)
      if (!failed.length) db.setMeta("last_modified", listing.lastModified)

      // Retry the merge rule on merged inbox PRs it hasn't judged at their
      // newest sighting, when this listing still has that notification, using
      // a freshly fetched timeline.
      const listed = new Map(threads.map((n) => [n.id, n]))
      const candidates = db
        .inboxMergedPrs()
        .filter(
          (c) =>
            listed.get(c.id)?.updatedAt === c.updatedAt &&
            !fetchedIds.has(c.id) &&
            !this.#checkedMerged.has(`${c.id}@${c.updatedAt}`),
        )
      const me = candidates.length ? await this.#who().catch(() => null) : null
      if (me && !this.#closed) {
        const done: TimelineTarget[] = []
        await pool(candidates, 4, async (c) => {
          const latest = latestCommentOf(listed.get(c.id)!)
          const events = await this.#fetchEvents(c, latest).catch(() => null)
          if (!events) return
          this.#checkedMerged.add(`${c.id}@${c.updatedAt}`)
          if (mergedByOwn(events, c, me)) done.push(c)
        })
        if (!this.#closed && done.length) db.markMerged(done, this.#sendOptions())
      }
    }

    if (this.#closed) return false
    db.setMeta("synced_at", new Date().toISOString())
    this.#error = failed.length
      ? `Couldn't fetch ${failed.length} thread${failed.length === 1 ? "" : "s"}: ${failed[0]}`
      : null
    this.#scheduleSends()
    this.#backfillTimelines()
    return !failed.length
  }

  #who() {
    return (this.#me ??= Promise.all([
      this.#github.viewer(),
      this.#github.myTeams().catch(() => null),
    ])
      .then(([user, teams]) => {
        this.#viewer = { ...user, teams }
        return this.#viewer
      })
      .catch((e: Error) => {
        this.#me = null
        throw e
      }))
  }

  #backfillTimelines() {
    if (this.#closed || this.#backfilling) return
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
      const events = await this.#events(c).catch(() => null)
      if (events && !this.#closed) this.#changed()
    }).finally(() => {
      this.#backfilling = null
    })
  }

  /** Fetch a thread's timeline and PR review comments from GitHub. With a
   *  `latestCommentUrl`, rejects a timeline that doesn't include that comment
   *  yet, since it is behind the notification. */
  async #fetchEvents(
    t: TimelineTarget,
    latestCommentUrl: string | null = null,
  ): Promise<TimelineEvent[]> {
    const [timeline, reviewComments] = await Promise.all([
      this.#github.getTimeline(t.repo, t.number),
      t.kind === "PullRequest"
        ? this.#github.getReviewComments(t.repo, t.number)
        : Promise.resolve([]),
    ])
    const events = [...timeline, ...reviewComments]
    if (latestCommentUrl && !hasLatestComment(events, latestCommentUrl)) {
      throw new Error(`The timeline of ${t.repo}#${t.number} lacks its latest comment`)
    }
    return events
  }

  /** A thread's timeline for display: cached, stored, or fetched and stored */
  #events(t: TimelineTarget): Promise<TimelineEvent[]> {
    const key = `${t.id}@${t.updatedAt}`
    let events = this.#timelines.get(key)
    if (!events) {
      const stored = this.#closed ? null : this.#store.timeline(t.id, t.updatedAt)
      events = stored
        ? Promise.resolve(stored)
        : this.#fetchEvents(t).then(
            (all) => {
              if (!this.#closed && this.#store.hasThread(t.id)) {
                this.#store.saveTimeline(t.id, t.updatedAt, all)
              }
              return all
            },
            (e: Error) => {
              this.#timelines.delete(key)
              throw e
            },
          )
      this.#timelines.set(key, events)
    }
    return events
  }

  /** Judge a new sighting for the automatic rules from a freshly fetched
   *  timeline. When the timeline can't be fetched or is behind the
   *  notification, `news` and `own` are null and `mergedOwn` is false. While
   *  the user's teams are unknown, `news` is null, since a team mention can't
   *  be told from no mention. */
  async #judge(t: {
    id: string
    repo: string
    kind: string
    number: number | null
    author: string | null
    updatedAt: string
    latestCommentUrl: string | null
  }): Promise<{
    news: NewsItem[] | null
    own: boolean | null
    mergedOwn: boolean
    events?: TimelineEvent[] | null
  }> {
    if (!isIssueOrPr(t)) return { news: [], own: null, mergedOwn: false }
    const previous = this.#store.previousSeen(t.id, t.updatedAt)
    try {
      const [me, events] = await Promise.all([
        this.#who(),
        this.#fetchEvents({ ...t, number: t.number! }, t.latestCommentUrl),
      ])
      // The merged-PR sweep retries only a sighting that couldn't be judged here.
      this.#checkedMerged.add(`${t.id}@${t.updatedAt}`)
      return {
        news: me.teams ? newsOf(events, previous, { ...me, teams: me.teams }) : null,
        own: onlyOwn(events, t, previous, me),
        mergedOwn: mergedByOwn(events, t, me),
        events,
      }
    } catch {
      return { news: null, own: null, mergedOwn: false }
    }
  }

  /** Record a user action. `undoMs` is how long it can be undone before a
   *  call it queued may start to go out. */
  act(shown: ShownThread[], act: UserAct) {
    if (this.#closed) throw new Error("Inbox is closed")
    const { batch, stale, unknown } = this.#store.act(shown, act, this.#sendOptions())
    if (unknown.length) return { unknown }
    if (batch === null) return { batch, stale, undoMs: 0 }
    this.#didWrite()
    const at = this.#store.sendAt(batch)
    return {
      batch,
      stale,
      undoMs: at === null ? this.#undoMs : Math.max(0, at - Date.now()),
    }
  }

  undo(batch: number) {
    if (this.#closed) throw new Error("Inbox is closed")
    const threads = this.#store.undo(batch, this.#sendOptions())
    this.#didWrite()
    return threads
  }

  markSeen(threadId: string, keys: string[]): boolean {
    return this.#store.markSeen(threadId, keys)
  }

  recordOpen(threadId: string, what: OpenWhat, itemKey: string | null = null): boolean {
    return this.#store.recordOpen(threadId, what, itemKey)
  }

  #didWrite() {
    this.#changed()
    this.#scheduleSends()
  }

  #scheduleSends() {
    clearTimeout(this.#sendTimer)
    if (this.#closed) return
    const at = this.#store.nextSendAt(this.mode)
    if (at === null) return
    this.#sendTimer = setTimeout(
      () => {
        this.#sending ??= this.#sendDue()
          .catch((err: unknown) => console.error(`Sending stopped: ${errorMessage(err)}`))
          .finally(() => {
            this.#sending = null
            this.#scheduleSends()
          })
      },
      Math.max(0, at - Date.now()),
    )
  }

  /** Send a claimed entry, or simulate it in simulate mode */
  async #deliver(e: JournalEntry): Promise<"sent" | "simulated"> {
    if (e.origin !== this.mode) throw new Error(`Entry ${e.id} is from ${e.origin} mode`)
    const repo = this.#store.threadData(e.threadId)?.repo.toLowerCase()
    if (!repo || this.#skipRepos.has(repo))
      throw new Error(`Not sent: ${repo} is in skipRepos`)
    return match<WriteMode, Promise<"sent" | "simulated">>(this.mode)
      .with("live", async () => {
        await this.#github.write(e.call!, e.threadId)
        return "sent"
      })
      .with("simulate", async () => {
        if (this.#simulatedMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, this.#simulatedMs))
        }
        return "simulated"
      })
      .exhaustive()
  }

  async #sendDue() {
    // A live send first syncs, so that claim() can see newer activity on
    // GitHub. While a rate limit holds syncs back, or when the sync fails,
    // sends wait for the next poll or the rate limit's retry time if later.
    if (this.mode === "live" && this.#store.due("live").length) {
      await this.#syncing
      if (Date.now() < this.#notBefore || !(await this.sync())) {
        this.#store.postpone("live", Math.max(Date.now() + this.#pollMs, this.#notBefore))
        return
      }
    }
    for (const e of this.#store.due(this.mode)) {
      if (this.#closed) return
      if (!this.#store.claim(e)) continue
      let delivered: "sent" | "simulated"
      try {
        delivered = await this.#deliver(e)
      } catch (err) {
        const { message, rateLimit, unknownOutcome } = RequestError.catch({
          message: errorMessage(err),
        }).parse(err)
        if (rateLimit) {
          // Retry when GitHub says to, holding back the rest of the queue
          const wait = Math.max(rateLimit.retryAfterMs ?? RATE_LIMIT_MS, 1000)
          this.#store.retry(e, Date.now() + wait, message)
          this.#changed()
          return
        }
        this.#store.finish(e, {
          github: unknownOutcome ? "unknown" : "failed",
          error: message,
        })
        this.#changed()
        continue
      }
      // An error here ends the drain with the entry still `sending`, which the
      // next startup records as unknown for a live entry
      this.#store.finish(e, delivered)
      this.#changed()
    }
  }

  /** Wait until no background sync or backfill is running */
  async idle(): Promise<void> {
    while (this.#syncing || this.#backfilling) {
      await Promise.allSettled([this.#syncing, this.#backfilling])
    }
  }

  /** Stop syncing and sending, wait for an in-flight send to be recorded,
   *  and close the store. */
  async close() {
    if (this.#closed) return
    this.#closed = true
    clearTimeout(this.#syncTimer)
    clearTimeout(this.#sendTimer)
    for (const wake of this.#waiters) wake()
    await this.#sending
    this.#store.close()
  }
}
