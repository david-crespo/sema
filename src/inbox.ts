// Inbox coordinator: syncs GitHub notifications into Store, with each pull
// request's changed files and the workflow runs of each repo with a new
// workflow run notification or a failed run on an inbox pull request. It puts
// each failed run's notification in its pull request's thread or a thread for
// its workflow and branch, judges the notifications for the automatic rules (a
// thread the user merged or closed, unsubscribed non-addressed,
// own-activity-only, and filters.json, which may need the changed files),
// sweeps the inbox with the filter rules at each sync, and holds each user
// action in memory until its undo window ends. One queue runs the syncs and
// the sends of held actions one at a time, and in live mode a request is
// written as an action only once GitHub accepts it. A thread's page is in
// page.ts, and what the user asks of a pull request is in pulls.ts.

import { stat } from "node:fs/promises"
import { match } from "ts-pattern"
import { Context, pool } from "./context.ts"
import {
  evaluateFilters,
  readFiltersFile,
  type FilterInput,
  type LoadedFilters,
} from "./filters.ts"
import type { GitHubClient, Subject } from "./github.ts"
import {
  NOBODY,
  closedByOwn,
  foundSince,
  hasLatestComment,
  newsOf,
  ownIn,
} from "./judge.ts"
import { log, logError } from "./log.ts"
import { Pages } from "./page.ts"
import { Pulls } from "./pulls.ts"
import {
  SCHEMA_VERSION,
  Store,
  subjectKey,
  type FetchedSighting,
  type RuleDone,
  type ThreadDetail,
} from "./store.ts"
import { Timelines } from "./timelines.ts"
import {
  errorMessage,
  isIssueOrPr,
  isPull,
  latestCommentOf,
  nameOf,
  whyOf,
  type ActionKind,
  type ChangedFile,
  type DoneView,
  type Found,
  type Health,
  type InboxView,
  type Mode,
  type NewsItem,
  type RuleMatch,
  type SendError,
  type ShownThread,
  type ThreadComment,
  type ThreadNotification,
  type ThreadRef,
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
const OPEN_MS = 90_000
const WAIT_MS = 25_000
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

/** A pull request whose changed files to get, at the head commit `headSha` */
type FilesTarget = ThreadRef & { number: number; headSha: string | null }

/** The new items of a thread with no timeline to judge: none for a release,
 *  which has no comments, and unknown (null) for any other kind, such as a
 *  Discussion or an issue without a number, whose comments sema can't list */
const newsWithoutTimeline = (kind: string): NewsItem[] | null =>
  kind === "Release" ? [] : null

const subjectLogin = (s: Subject | null): string | null =>
  s?.user?.login ?? s?.author?.login ?? null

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
  /** A thread's page, and what the user asks of a pull request */
  readonly pages: Pages
  readonly pulls: Pulls
  #ctx: Context
  #store: Store
  #github: GitHubClient
  #timelines: Timelines
  #filtersPath: string | null
  #filters: LoadedFilters = { rules: [], error: null }
  /** filters.json's modification time when it was loaded, null when it was
   *  absent, and undefined before the first load */
  #filtersMtime: number | null | undefined
  #undoMs: number
  #waitMs: number
  #idleSyncMs: number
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
  #error: string | null = null
  /** Held actions, by a random id that the page has for Undo */
  #held = new Map<string, Held>()
  /** Each thread's last failed user request, until the user acts on it again,
   *  the user dismisses the error, or the thread leaves the inbox */
  #errors = new Map<number, SendError>()
  #boot = `${Date.now()}`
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
  constructor(options: InboxOptions) {
    const ctx = new Context(options.store, options.github, options.skipRepos)
    this.#ctx = ctx
    this.mode = ctx.mode
    this.#store = ctx.store
    this.#github = ctx.github
    this.#timelines = new Timelines(ctx)
    this.pulls = new Pulls(ctx, options.fineGrainedOwners ?? [], () => this.wake())
    this.pages = new Pages(ctx, this.#timelines, this.pulls)
    this.#filtersPath = options.filtersPath ?? null
    this.#undoMs = options.undoMs ?? UNDO_MS
    this.#waitMs = options.waitMs ?? WAIT_MS
    this.#idleSyncMs = options.idleSyncMs ?? 0
    // Fetch the viewer now, since the rows' dots depend on it and a sync that
    // finds nothing new doesn't fetch it
    this.#ctx.who().catch(() => {})
    this.#scheduleSync()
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
    this.#ctx.open()
    if (!inBackground) {
      this.#lastAsked = Date.now()
      this.#scheduleSync()
    }
    if (since === this.#ctx.version) {
      await this.#ctx.wait(this.#waitMs)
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
          unseen: await this.pages.unseen(r.id, opened, r.updatedAt),
        })),
    )
    if (!this.#syncing) this.#timelines.backfill()

    return {
      boot: this.#boot,
      version: this.#ctx.version,
      mode: this.#ctx.mode,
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

  /** The sync status for GET /api/health. Unlike view, it doesn't count as a
   *  page asking, so the sync interval stays the idle one. */
  health(): Omit<Health, "uptimeSeconds"> {
    return {
      mode: this.#ctx.mode,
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

  /** A page of the threads that aren't in the inbox (see Store.doneRows) */
  done(before: number | null, limit: number): DoneView {
    this.#ctx.open()
    return this.#store.doneRows(before, limit)
  }

  /** Note that a page came back into view, so that syncs are at the poll
   *  interval again, and sync now if one is due (see #scheduleSync) */
  wake() {
    if (this.#ctx.closed) return
    this.#lastAsked = Date.now()
    this.#scheduleSync()
  }

  /** Queue a GitHub inbox sync, unless one is queued and hasn't started.
   *  `force` bypasses If-Modified-Since, also for a queued sync it joins.
   *  Resolves to whether the sync fetched everything. */
  sync(force = false): Promise<boolean> {
    if (this.#ctx.closed) return Promise.resolve(false)
    if (force) this.#timelines.retry()
    clearTimeout(this.#syncTimer)
    this.#nextForce ||= force
    this.#asked ||= force
    this.#nextSync ??= this.#run(() => {
      const forced = this.#nextForce
      this.#nextSync = null
      this.#nextForce = false
      return this.#sync(forced)
    })
    this.#ctx.changed()
    return this.#nextSync
  }

  /** Sync, as a task in the queue, and resolve to whether it fetched
   *  everything. A failure is the view's error. During a throttle or after
   *  close, it requests nothing and resolves to false, and a throttle's sync
   *  is scheduled for GitHub's retry time. */
  #sync(force = false): Promise<boolean> {
    if (this.#ctx.closed) return Promise.resolve(false)
    if (this.#ctx.throttled) {
      this.#ctx.changed()
      this.#scheduleSync()
      return Promise.resolve(false)
    }
    const started = performance.now()
    const at = Date.now()
    this.#syncing = true
    this.#ctx.changed()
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
        if (this.#ctx.closed) return
        this.#ctx.changed()
        this.#scheduleSync()
      })
  }

  /** Sync now if a sync is due, or set the timer for when it will be. A sync
   *  is due a poll interval after the last one ended while a page in view has
   *  requested the inbox recently, or an idle interval after it otherwise. It
   *  is never due before GitHub's poll interval or a rate limit's retry time. */
  #scheduleSync() {
    clearTimeout(this.#syncTimer)
    if (this.#ctx.closed || this.#syncing || this.#nextSync) return
    const open = Date.now() - this.#lastAsked < OPEN_MS
    const every = open ? this.#pollMs : this.#idleSyncMs
    if (!every) return
    const at = Math.max(this.#syncedAt + Math.max(every, this.#pollMs), this.#ctx.notBefore)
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
    const threads = (listing?.threads ?? []).filter((n) => !this.#ctx.skips(n.repo))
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
      if (this.#ctx.closed) return false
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
        if (this.#ctx.throttled) {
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
          if (this.#ctx.closed) return
          const storedId = db.threadOf(n.id, key)
          if (storedId !== null) fetchedIds.add(storedId)
          if (this.#ctx.throttled) {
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
            if (this.#ctx.closed) return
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

    if (this.#ctx.closed) return false
    if (listing) {
      // Judge again with a freshly fetched timeline, except a sighting this
      // sync just tried
      const candidates = unjudged().filter((c) => !fetchedIds.has(c.id))
      const me = candidates.length ? await this.#ctx.who().catch(() => null) : null
      if (me && !this.#ctx.closed) {
        await pool(candidates, 4, async (c) => {
          if (this.#ctx.throttled) return
          const n = listed.get(c.notification)!
          const events = await this.#timelines
            .fetch(c, latestCommentOf(n))
            .catch((e: unknown) => this.#closedFailed(c, c.sighting, e))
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

    if (!this.#ctx.closed) decided.push(...(await this.#sweepFilters(fetchedIds)))
    const marked = await this.#markDone(decided)

    if (this.#ctx.closed) return false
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
    this.#timelines.backfill()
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
    if (!t || this.#ctx.skips(t.detail.repo)) return false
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
      if (this.#ctx.closed) break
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
        if (this.#ctx.closed || this.#ctx.throttled) break
        if (
          this.#ctx.mode === "live" &&
          (await this.#request("done", notification, t)) !== null
        )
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
    const me = await this.#ctx.who().catch(() => null)
    if (!me || this.#ctx.closed) return []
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
    const me = thread.items ? await this.#ctx.who().catch(() => NOBODY) : NOBODY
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
    if (this.#ctx.throttled) return undefined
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
    if (!this.#ctx.closed && t.id !== null) this.#store.saveFiles(t.id, t.headSha, files)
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
        .flatMap((r) => (r.failedRuns.length && !this.#ctx.skips(r.repo) ? [r.repo] : [])),
    ])
    const tried = new Set<string>()
    const errors: string[] = []
    await pool([...repos], 4, async (repo) => {
      if (this.#ctx.closed || this.#ctx.throttled) return
      tried.add(repo)
      try {
        const runs = await this.#github.listRuns(repo)
        if (!this.#ctx.closed) this.#store.saveRuns(repo, runs)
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
        this.#ctx.who(),
        this.#timelines.fetch({ ...t, number: t.number! }, t.latestCommentUrl),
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
    this.#ctx.open()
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
    this.#ctx.changed()
    return { batch, undoMs: Math.max(0, this.#undoMs - UNDO_GRACE_MS) }
  }

  /** Drop a held action before its deadline. Returns its threads, or null
   *  when it is past its deadline or unknown. */
  undo(batch: string): number[] | null {
    this.#ctx.open()
    const held = this.#held.get(batch)
    if (!held?.undoable) return null
    clearTimeout(held.timer)
    this.#held.delete(batch)
    this.#ctx.changed()
    return held.threads.map((t) => t.id)
  }

  /** Drop the error from a thread's last failed user request, if any */
  dismiss(threadId: number) {
    if (this.#errors.delete(threadId)) this.#ctx.changed()
  }

  /** Record that the user has the thread's page open with its content for
   *  when its sighting `arrived` had arrived last, and has seen the items
   *  `keys`. Returns false for an unknown thread or sighting. */
  markSeen(threadId: number, arrived: number, keys: string[]): boolean {
    const changed = this.#store.markSeen(threadId, arrived, keys)
    if (changed) this.#ctx.changed()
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
    const wait = this.#ctx.notBefore - Date.now()
    if (wait > 0) {
      held.timer = setTimeout(() => this.#due(batch, held), wait)
      return
    }
    void this.#run(() => this.#send(batch, held)).catch((e: unknown) => {
      logError(`Sending stopped: ${errorMessage(e)}`)
      this.#held.delete(batch)
      this.#ctx.changed()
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
    if (this.#ctx.closed) return
    if (this.#ctx.throttled) return this.#due(batch, held)
    const live = this.#ctx.mode === "live"
    // A complete sync that started after the deadline, such as one for
    // another held action due at the same time, will do
    const synced =
      !live ||
      (this.#pulled.complete && this.#pulled.at >= held.dueAt) ||
      (await this.#sync())
    for (let next = held.threads[0]; next && !this.#ctx.closed; next = held.threads[0]) {
      if (this.#ctx.throttled) return this.#due(batch, held)
      const { detail } = this.#store.threadData(next.id)!
      const name = `user ${held.act} ${nameOf(detail)}`
      const kinds: ActionKind[] =
        held.act === "unsubscribe" ? ["unsubscribe", "done"] : ["done"]
      const repo = detail.repo.toLowerCase()
      const skipped = this.#ctx.skips(repo)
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
        if (this.#ctx.closed) break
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
      this.#ctx.changed()
    }
    this.#held.delete(batch)
    this.#ctx.changed()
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
      logError(`${line} ${this.#ctx.throttle(e) ? "throttled" : "failed"}: ${message}`)
      return message
    }
  }

  /** Wait until the queue is empty and no backfill is running */
  async idle(): Promise<void> {
    for (let tail; tail !== this.#queue || this.#timelines.backfilling;) {
      tail = this.#queue
      await Promise.allSettled([tail, this.#timelines.backfilling])
    }
  }

  /** Stop syncing and sending, drop the held actions, wait for a request in
   *  flight to be written, and close the store */
  async close() {
    if (this.#ctx.closed) return
    this.#ctx.close()
    clearTimeout(this.#syncTimer)
    for (const held of this.#held.values()) clearTimeout(held.timer)
    this.#held.clear()
    await this.#queue
    this.#store.close()
  }
}
