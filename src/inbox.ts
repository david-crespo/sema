// Inbox coordinator: syncs GitHub notifications into Store and judges them
// for the automatic rules (a thread the user merged or closed, unsubscribed
// non-addressed, own-activity-only, and filters.json), sweeps the inbox with
// the filter rules when they change, assembles thread content, and drains the
// delayed send queue according to the configured write mode.

import { stat } from "node:fs/promises"
import { match } from "ts-pattern"
import { evaluateFilters, readFiltersFile, type LoadedFilters } from "./filters.ts"
import { RequestError, type GitHubClient, type Subject } from "./github.ts"
import { log, logError } from "./log.ts"
import {
  Store,
  type EndedCall,
  type FetchedSighting,
  type Recorded,
  type ThreadDetail,
  type ThreadRef,
  type TimelineTarget,
} from "./store.ts"
import {
  CLOSED,
  MERGED,
  errorMessage,
  itemKey,
  latestCommentOf,
  newsOf,
  threadViewItems,
  toThreadItem,
  whyOf,
  type ClearActor,
  type InboxView,
  type Mode,
  type NewsItem,
  type RetryOutcome,
  type RuleMatch,
  type ShownThread,
  type ThreadComment,
  type ThreadContent,
  type ThreadItem,
  type ThreadNotification,
  type ThreadSize,
  type ThreadState,
  type TimelineEvent,
  type UserAct,
  type Why,
} from "./types.ts"

export const UNDO_MS = 4000
/** How often to sync while a page is open, unless GitHub's X-Poll-Interval is longer */
export const POLL_MS = 60_000
const RATE_LIMIT_MS = 60_000
const OPEN_MS = 90_000
const WAIT_MS = 25_000
const SIMULATED_MS = 50

const isIssueOrPr = (t: { kind: string; number: number | null }): boolean =>
  t.number !== null && (t.kind === "Issue" || t.kind === "PullRequest")

const subjectLogin = (s: Subject | null): string | null =>
  s?.user?.login ?? s?.author?.login ?? null

/** A thread as the log names it: owner/repo#number, or its id when it has no number */
const nameOf = (t: ThreadRef) => (t.number === null ? t.id : `${t.repo}#${t.number}`)

/** Log a call that reached an end state, to standard error when it failed or
 *  may have reached GitHub */
function logCall(c: EndedCall) {
  const line = `call ${c.kind} ${nameOf(c.thread)} ${c.state}${c.error ? `: ${c.error}` : ""}`
  if (c.state === "failed" || c.state === "unknown") logError(line)
  else log(line)
}

/** Log each action and the calls it ended. A rule's sweep logs its own line
 *  for all its actions instead of one per action. */
function logActions(recorded: Recorded[], sweep = false) {
  for (const r of recorded) {
    if (!sweep) log(`action ${r.actor} ${r.kind} ${nameOf(r.thread)}`)
    r.ended.forEach(logCall)
  }
}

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
 *  also counts. */
export function closedByOwn(events: readonly TimelineEvent[], me: Me): RuleMatch | null {
  const ends = events.filter((e) => ["closed", "merged", "reopened"].includes(e.event))
  const closedAt = ends
    .flatMap((e) => (e.event !== "reopened" && e.who === me.login && e.at ? [e.at] : []))
    .sort()
    .at(-1)
  if (
    !closedAt ||
    ends.some((e) => e.event === "reopened" && (e.at ?? closedAt) >= closedAt) ||
    !events.every((e) => byMe(e, me) || (e.at !== null && e.at < closedAt))
  )
    return null
  const merged = ends.some(
    (e) => e.event === "merged" && e.who === me.login && e.at === closedAt,
  )
  return merged ? MERGED : CLOSED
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
  const inWindow = events.filter(
    (e) => !e.at || (e.at > (previous ?? "") && e.at <= t.updatedAt),
  )
  return inWindow.some((e) => e.at && byMe(e, me)) && inWindow.every((e) => byMe(e, me))
}

function newItems(
  events: TimelineEvent[],
  t: { kind: string; author: string | null },
  clearedSince: string | null,
  clearedActor: ClearActor | null,
  me: Me,
): { cleared: boolean; items: NewsItem[] } {
  const since = match(clearedActor)
    .with("merged", () => mergedByUserAt(events, t, me.login) ?? clearedSince)
    .with("user", "own", null, () => clearedSince)
    .exhaustive()
  const items = newsOf(events, since, me.login).filter((e) =>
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
  stored: ThreadDetail | null = null,
): Promise<Omit<FetchedSighting, "news" | "own" | "closedOwn" | "filter" | "events">> {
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
  /** The store, whose mode is the inbox's */
  store: Store
  github: GitHubClient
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
  readonly mode: Mode
  #store: Store
  #github: GitHubClient
  #skipRepos: Set<string>
  #filtersPath: string | null
  #filters: LoadedFilters = { rules: [], error: null }
  /** filters.json's modification time when it was loaded, null when it was
   *  absent, and undefined before the first load */
  #filtersMtime: number | null | undefined
  #sweepDue = false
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
  /** Timeline fetches for display in flight, by `id@updatedAt` */
  #fetching = new Map<string, Promise<TimelineEvent[]>>()
  #checkedClosed = new Set<string>()
  #backfilling: Promise<void> | null = null
  #backfillTried = new Set<string>()

  constructor(options: InboxOptions) {
    this.mode = options.store.mode
    this.#store = options.store
    this.#github = options.github
    this.#skipRepos = new Set((options.skipRepos ?? []).map((r) => r.toLowerCase()))
    this.#filtersPath = options.filtersPath ?? null
    this.#undoMs = options.undoMs ?? UNDO_MS
    this.#simulatedMs = options.simulatedMs ?? SIMULATED_MS
    this.#waitMs = options.waitMs ?? WAIT_MS
    this.#idleSyncMs = options.idleSyncMs ?? 0
    options.store.recovered.forEach(logCall)
    this.#scheduleSync()
  }

  #changed() {
    this.#version++
    for (const wake of this.#waiters) wake()
  }

  /** Load filters.json when it is new or its modification time changed, and
   *  then sweep the inbox with it once the sync has recorded the listing */
  async #loadFilters() {
    if (!this.#filtersPath) return
    const mtime = await stat(this.#filtersPath).then(
      (s) => s.mtimeMs,
      () => null,
    )
    if (this.#filtersMtime !== undefined && mtime === this.#filtersMtime) return
    this.#filtersMtime = mtime
    this.#filters = await readFiltersFile(this.#filtersPath)
    this.#sweepDue = true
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

    const rows = this.#store.inboxRows()
    if (!this.#syncing) this.#backfillTimelines()

    return {
      boot: this.#boot,
      version: this.#version,
      mode: this.mode,
      rows,
      syncing: this.#syncing !== null,
      syncedAt: this.#store.meta("synced_at"),
      error: this.#error,
      filterError: this.#filters.error,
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
    const d = t.detail

    let cleared = t.clearedSince !== null
    let items: ThreadItem[] = []
    if (isIssueOrPr(d)) {
      const [me, events] = await Promise.all(
        storedOnly
          ? [this.#viewer, this.#store.timeline(id, t.newestUpdatedAt)]
          : [
              this.#who().catch(() => NOBODY),
              this.#events({ ...d, number: d.number!, updatedAt: t.newestUpdatedAt }),
            ],
      )
      if (!me || !events) return null
      const news = newItems(events, d, t.clearedSince, t.clearedActor, me)
      cleared = news.cleared
      const seen = this.#store.seenKeys(id)
      items = threadViewItems(
        news.items.map((e) => toThreadItem(e, seen.has(itemKey(e)))),
        cleared,
        newsOf(events, null, me.login),
      )
    }
    return { ...d, cleared, items }
  }

  /** Trigger a GitHub inbox sync if none is running. `force` bypasses
   *  If-Modified-Since. Resolves to whether the sync fetched everything. */
  sync(force = false): Promise<boolean> {
    if (this.#closed) return Promise.resolve(false)
    if (force) this.#backfillTried.clear()
    clearTimeout(this.#syncTimer)
    const started = performance.now()
    this.#syncing ??= this.#sync(force, started)
      .catch((e: unknown) => {
        const { message, rateLimit } = RequestError.catch({
          message: errorMessage(e),
        }).parse(e)
        this.#error = message
        logError(`sync ${Math.round(performance.now() - started)}ms failed: ${message}`)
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

  /** Sync, and log what the sync did: how many notifications GitHub listed
   *  and how many were new sightings, what the rules marked done, and how long
   *  it took since `started` */
  async #sync(force: boolean, started: number): Promise<boolean> {
    const db = this.#store
    await this.#loadFilters()
    const listing = await this.#github.listInbox(force ? null : db.meta("last_modified"))
    const failed: string[] = []
    const fetchedIds = new Set<string>()
    let newSightings = 0
    const ruled: Recorded[] = []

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
          const stored = db.threadData(n.id)
          const subject = await fetchThreadSubject(this.#github, n, stored?.detail)
          const judged = await this.#judge({
            id: n.id,
            repo: subject.repo,
            kind: subject.kind,
            number: subject.number,
            author: subject.author,
            updatedAt: n.updatedAt,
            latestCommentUrl: latestCommentOf(n),
          })
          const filter = evaluateFilters(this.#filters.rules, {
            ...subject,
            reason: n.reason,
            body: subject.body ?? "",
            cleared: !!stored?.clearedSince,
            items: judged.news,
          })
          if (!this.#closed) {
            const fetched = { ...subject, ...judged, filter }
            const { sighted, recorded } = db.record(n, fetched, this.#undoMs)
            if (sighted) newSightings++
            logActions(recorded)
            ruled.push(...recorded)
          }
        } catch (e) {
          failed.push(errorMessage(e))
        }
      })

      if (this.#closed) return false
      if (!failed.length) db.setMeta("last_modified", listing.lastModified)

      // Retry the merged rule on closed inbox issues and PRs it hasn't judged
      // at their newest sighting, when this listing still has that
      // notification, using a freshly fetched timeline.
      const listed = new Map(threads.map((n) => [n.id, n]))
      const candidates = db
        .inboxClosed()
        .filter(
          (c) =>
            listed.get(c.id)?.updatedAt === c.updatedAt &&
            !fetchedIds.has(c.id) &&
            !this.#checkedClosed.has(`${c.id}@${c.updatedAt}`),
        )
      const me = candidates.length ? await this.#who().catch(() => null) : null
      if (me && !this.#closed) {
        const done: { id: string; updatedAt: string; why: Why }[] = []
        await pool(candidates, 4, async (c) => {
          const n = listed.get(c.id)!
          const events = await this.#fetchEvents(c, latestCommentOf(n)).catch(() => null)
          if (!events) return
          this.#checkedClosed.add(`${c.id}@${c.updatedAt}`)
          const closed = closedByOwn(events, me)
          if (!closed) return
          const news = newsOf(events, db.previousSeen(c.id, c.updatedAt), me.login)
          const why = whyOf(closed, { reason: n.reason, title: n.subject.title }, news)
          done.push({ ...c, why })
        })
        if (!this.#closed && done.length) {
          const recorded = db.markDone("merged", done, this.#undoMs)
          const n = recorded.length
          if (n) log(`action merged done on ${n} closed inbox thread${n === 1 ? "" : "s"}`)
          logActions(recorded, true)
          ruled.push(...recorded)
        }
      }
    }

    if (this.#sweepDue && !this.#closed) ruled.push(...(await this.#sweepFilters()))

    if (this.#closed) return false
    db.setMeta("synced_at", new Date().toISOString())
    this.#error = failed.length
      ? `Couldn't fetch ${failed.length} thread${failed.length === 1 ? "" : "s"}: ${failed[0]}`
      : null
    const rules = Object.entries(Object.groupBy(ruled, (r) => r.actor)).map(
      ([actor, dones]) => `${actor} ${dones?.length}`,
    )
    const parts = [
      listing ? `${listing.threads.length} listed, ${newSightings} new` : "not modified",
      ...(ruled.length ? [`rules marked ${ruled.length} done (${rules.join(", ")})`] : []),
      ...(this.#error ? [this.#error] : []),
    ]
    const line = `sync ${Math.round(performance.now() - started)}ms: ${parts.join(", ")}`
    if (this.#error) logError(line)
    else log(line)
    this.#scheduleSends()
    this.#backfillTimelines()
    return !failed.length
  }

  /** Judge each inbox thread's newest sighting against the filter rules, as on
   *  arrival, and mark the matches done as one batch. The items an issue or
   *  pull request is judged on come from a timeline stored fresh for that
   *  sighting, with its latest comment; a thread without one is left as it is.
   *  Returns the dones. */
  async #sweepFilters(): Promise<Recorded[]> {
    const me = await this.#who().catch(() => null)
    if (!me || this.#closed) return []
    this.#sweepDue = false
    const { rules } = this.#filters
    if (!rules.length) return []
    const done = this.#store.filterTargets().flatMap((t) => {
      if (this.#skipRepos.has(t.repo.toLowerCase())) return []
      const complete =
        !!t.events &&
        (!t.latestCommentUrl || hasLatestComment(t.events, t.latestCommentUrl))
      if (isIssueOrPr(t) && !complete) return []
      const previous = this.#store.previousSeen(t.id, t.updatedAt)
      const news = t.events ? newsOf(t.events, previous, me.login) : []
      const match = evaluateFilters(rules, { ...t, items: news })
      return match ? [{ id: t.id, updatedAt: t.updatedAt, why: whyOf(match, t, news) }] : []
    })
    if (!done.length) return []
    const ids = [...new Set(done.map((d) => d.why.rule))].join(", ")
    const recorded = this.#store.markDone("filter", done, this.#undoMs)
    const n = recorded.length
    if (n)
      log(`action filter done on ${n} inbox thread${n === 1 ? "" : "s"} (rules ${ids})`)
    logActions(recorded, true)
    return recorded
  }

  #who() {
    return (this.#me ??= this.#github
      .viewer()
      .then((user) => (this.#viewer = user))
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

  /** A thread's timeline for display: stored when fresh for `t.updatedAt`,
   *  otherwise fetched and stored, sharing a fetch already in flight */
  #events(t: TimelineTarget): Promise<TimelineEvent[]> {
    const stored = this.#closed ? null : this.#store.timeline(t.id, t.updatedAt)
    if (stored) return Promise.resolve(stored)
    const key = `${t.id}@${t.updatedAt}`
    let fetching = this.#fetching.get(key)
    if (!fetching) {
      fetching = this.#fetchEvents(t)
        .then((all) => {
          if (!this.#closed && this.#store.hasThread(t.id)) {
            this.#store.saveTimeline(t.id, t.updatedAt, all)
          }
          return all
        })
        .finally(() => this.#fetching.delete(key))
      this.#fetching.set(key, fetching)
    }
    return fetching
  }

  /** Judge a new sighting for the automatic rules from a freshly fetched
   *  timeline. When the timeline can't be fetched or is behind the
   *  notification, `news`, `own`, and `closedOwn` are null. */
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
    closedOwn: RuleMatch | null
    events?: TimelineEvent[] | null
  }> {
    if (!isIssueOrPr(t)) return { news: [], own: null, closedOwn: null }
    const previous = this.#store.previousSeen(t.id, t.updatedAt)
    try {
      const [me, events] = await Promise.all([
        this.#who(),
        this.#fetchEvents({ ...t, number: t.number! }, t.latestCommentUrl),
      ])
      // The closed-thread sweep retries only a sighting that couldn't be judged here.
      this.#checkedClosed.add(`${t.id}@${t.updatedAt}`)
      return {
        news: newsOf(events, previous, me.login),
        own: onlyOwn(events, t, previous, me),
        closedOwn: closedByOwn(events, me),
        events,
      }
    } catch {
      return { news: null, own: null, closedOwn: null }
    }
  }

  /** Record a user action. `undoMs` is how long it can be undone before a
   *  call it queued may start to go out. */
  act(shown: ShownThread[], act: UserAct) {
    if (this.#closed) throw new Error("Inbox is closed")
    const { batch, stale, unknown, recorded } = this.#store.act(shown, act, this.#undoMs)
    logActions(recorded)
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
    const { threads, recorded } = this.#store.undo(batch, this.#undoMs)
    logActions(recorded)
    this.#didWrite()
    return threads
  }

  /** Send a listed failure's calls again (see Store.retry) */
  retry(callId: number): RetryOutcome {
    if (this.#closed) throw new Error("Inbox is closed")
    const outcome = this.#store.retry(callId)
    if (outcome === "queued") this.#didWrite()
    return outcome
  }

  markSeen(threadId: string, keys: string[]): boolean {
    return this.#store.markSeen(threadId, keys)
  }

  #didWrite() {
    this.#changed()
    this.#scheduleSends()
  }

  #scheduleSends() {
    clearTimeout(this.#sendTimer)
    if (this.#closed) return
    const at = this.#store.nextSendAt()
    if (at === null) return
    this.#sendTimer = setTimeout(
      () => {
        this.#sending ??= this.#sendDue()
          .catch((err: unknown) => logError(`Sending stopped: ${errorMessage(err)}`))
          .finally(() => {
            this.#sending = null
            this.#scheduleSends()
          })
      },
      Math.max(0, at - Date.now()),
    )
  }

  async #sendDue() {
    // A live send first syncs, so that claim() can see newer activity on
    // GitHub. While a rate limit holds syncs back, or when the sync fails,
    // sends wait for the next poll or the rate limit's retry time if later.
    if (this.mode === "live" && this.#store.due().length) {
      await this.#syncing
      if (Date.now() < this.#notBefore || !(await this.sync())) {
        this.#store.postpone(Math.max(Date.now() + this.#pollMs, this.#notBefore))
        return
      }
    }
    for (const call of this.#store.due()) {
      if (this.#closed) return
      const detail = this.#store.threadData(call.threadId)?.detail
      const repo = detail?.repo.toLowerCase()
      const skipped = !repo || this.#skipRepos.has(repo)
      const claimed = this.#store.claim(
        call,
        skipped ? `Not sent: ${repo} is in skipRepos` : null,
      )
      const ending = {
        thread: detail ?? { id: call.threadId, repo: "", number: null },
        kind: call.kind,
      }
      if (claimed && claimed.state !== "sending") logCall({ ...ending, ...claimed })
      if (claimed?.state === "simulated" && this.#simulatedMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, this.#simulatedMs))
      }
      if (claimed?.state !== "sending") {
        if (claimed) this.#changed()
        continue
      }
      try {
        await this.#github.write(call.kind, call.threadId)
      } catch (err) {
        const { message, rateLimit, unknownOutcome } = RequestError.catch({
          message: errorMessage(err),
        }).parse(err)
        if (rateLimit) {
          // Retry when GitHub says to, holding back the rest of the queue
          const wait = Math.max(rateLimit.retryAfterMs ?? RATE_LIMIT_MS, 1000)
          this.#store.throttle(call, Date.now() + wait, message)
          logCall({ ...ending, state: "throttled", error: message })
          this.#changed()
          return
        }
        const state = unknownOutcome ? "unknown" : "failed"
        this.#store.finish(call, { state, error: message })
        logCall({ ...ending, state, error: message })
        this.#changed()
        continue
      }
      // An error here ends the drain with the call still `sending`, which the
      // next startup records as unknown
      this.#store.finish(call, "sent")
      logCall({ ...ending, state: "sent", error: null })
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
