// Inbox coordinator: syncs GitHub notifications into Store, with each pull
// request's changed files and the workflow runs of each repo with a new
// workflow run notification or a failed run on an inbox pull request. It puts
// each failed run's notification in its pull request's thread or a thread for
// its workflow and branch, stores what it found at each sighting, and checks
// the inbox pull requests with only failed-run notifications for changes (see
// RunOnlyPulls). Then at each sync it judges every inbox thread by the
// automatic rules (see rules.ts), marks done what they decide, and holds each
// user action in memory until its undo window ends. One queue runs the syncs
// and the sends of held actions one at a time, and in live mode a request is
// written as an action only once GitHub accepts it. A thread's page is in
// page.ts, and what the user asks of a pull request is in pulls.ts.

import { stat } from "node:fs/promises"
import { match } from "ts-pattern"
import { ApiDiffs } from "./api-diff.ts"
import { Context, pool } from "./context.ts"
import {
  evaluateFilters,
  readFiltersFile,
  type FilterInput,
  type LoadedFilters,
} from "./filters.ts"
import type { GitHubClient, GitHubReads, NotificationWrites } from "./github.ts"
import {
  NOBODY,
  closedByOwn,
  foundSince,
  hasLatestComment,
  lacksHead,
  newsOf,
  ownIn,
  unknownPush,
} from "./judge.ts"
import { log, logError } from "./log.ts"
import { Pages } from "./page.ts"
import { Pulls } from "./pulls.ts"
import { decide } from "./rules.ts"
import { SCHEMA_VERSION, Store, subjectKey, type RuleDone } from "./store.ts"
import { fetchThreadSubject, RunOnlyPulls } from "./subjects.ts"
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
  type ThreadNotification,
  type ThreadRef,
  type TimelineEvent,
  type UserAct,
  type WorkflowRun,
} from "./types.ts"

/** How long after a user action its requests are sent */
export const UNDO_MS = 15_000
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
/** How many times sema tries a fetch that keeps failing, or looks for a
 *  workflow run notification's run, before it gives up */
const TRIES = 3

/** Counts tries by key, such as failed fetches by sighting, up to TRIES for
 *  each key */
class Tries<K> {
  #used = new Map<K, number>()
  /** Whether `key` has no tries left */
  spent(key: K): boolean {
    return (this.#used.get(key) ?? 0) >= TRIES
  }
  /** Count a try for `key` and return whether it was the last */
  use(key: K): boolean {
    this.#used.set(key, (this.#used.get(key) ?? 0) + 1)
    return this.spent(key)
  }
  /** Forget the tries of `key`, or of every key when none is given */
  reset(key?: K) {
    if (key === undefined) this.#used.clear()
    else this.#used.delete(key)
  }
}
/** How long to wait for a lagging timeline before storing a sighting anyway
 *  (see #settled) */
const JUDGE_AGAIN_MS = 30_000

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

export interface InboxOptions {
  /** The store, whose mode is the inbox's */
  store: Store
  github: GitHubClient
  skipRepos?: string[]
  filtersPath?: string | null
  /** The directory for the schema files that API diffs are made from (see
   *  SchemaCache). Without it, no pull request has an API diff. */
  schemaCacheDir?: string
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

/** What a sync fetched for a thread at the last of its notifications to
 *  arrive in it: the id of the sighting it stored, if it stored one, the
 *  timeline (null when it couldn't be fetched or the thread has none), what
 *  sema found, and a pull request's changed files (see #changedFiles) */
interface Arrival {
  sighting: number | null
  events: TimelineEvent[] | null
  found: Found | null
  readText: boolean
  files: ChangedFile[] | null | undefined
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
  /** A thread's page, a pull request's API diff, and what the user asks of a
   *  pull request */
  readonly pages: Pages
  readonly apiDiffs: ApiDiffs
  readonly pulls: Pulls
  #ctx: Context
  #store: Store
  #github: GitHubReads
  /** The writes to notifications, which only #request sends */
  #writes: NotificationWrites
  #timelines: Timelines
  #runOnlyPulls: RunOnlyPulls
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
  /** Whether flush() has started, after which Undo and new actions are refused */
  #flushing = false
  /** Each thread's last failed user request, until the user acts on it again,
   *  the user dismisses the error, or the thread leaves the inbox */
  #errors = new Map<number, SendError>()
  #boot = `${Date.now()}`
  /** Failed timeline fetches, by sighting */
  #timelineFailures = new Tries<number>()
  /** Failed fetches of pull requests' changed files, by `owner/repo#number@headSha` */
  #fileFailures = new Tries<string>()
  /** How many syncs have found no run for a workflow run notification, by
   *  `notification@updatedAt` */
  #runTries = new Tries<string>()
  /** Unstored sightings whose timelines may be lagging, keyed by notification
   *  id, with the sighting's `updatedAt` and the `Date.now()` timestamp when
   *  sema first judged it (see #settled) */
  #unsettled = new Map<string, { updatedAt: string; at: number }>()
  /** The sighting at which each notification was last logged as kept */
  #keptAt = new Map<string, string>()
  /** Rules' dones that GitHub accepted only some requests of, or that a held
   *  action, a throttle, or a sync without a listing kept from being sent, by
   *  thread, to send at the next sync that lists the inbox. A done that
   *  waited for a held action is dropped once that action's requests are
   *  sent, in full or in part (see #send). One for a pull request is also
   *  dropped once RunOnlyPulls stores a change to it, since no sighting
   *  records that change. */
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
    this.#writes = options.github
    this.#timelines = new Timelines(ctx)
    this.#runOnlyPulls = new RunOnlyPulls(ctx, this.#timelines)
    this.pulls = new Pulls(ctx, options.github, options.fineGrainedOwners ?? [], () =>
      this.wake(),
    )
    this.apiDiffs = new ApiDiffs(ctx, options.schemaCacheDir ?? null)
    this.pages = new Pages(ctx, this.#timelines, this.pulls, this.apiDiffs)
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
    const rows = inbox
      .filter((r) => !hidden.has(r.id))
      .map(({ opened, ...r }) => ({
        ...r,
        ...this.pages.row(r.id, opened, r.updatedAt),
      }))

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
    if (force) this.#timelineFailures.reset()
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
        this.#error = errorMessage(e)
        logError(`sync ${Math.round(performance.now() - started)}ms failed`, e)
        return false
      })
      .finally(() => {
        this.#syncing = false
        if (force) this.#asked = false
        this.#syncedAt = Date.now()
        if (this.#ctx.closed) return
        this.#ctx.changed()
        this.#scheduleSync()
        void this.apiDiffs.sweep()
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

  /** List and record the inbox, mark done what the rules decide (see #decide
   *  and #markDone), and log what the sync did: how many notifications GitHub
   *  listed and how many were new sightings, what the rules marked done, and
   *  how long it took since `started` */
  async #pull(force: boolean, started: number): Promise<boolean> {
    const db = this.#store
    await this.#loadFilters()
    const listing = await this.#github.listInbox(force ? null : db.meta("last_modified"))
    const failed: string[] = []
    // Notifications left for a later sync by a throttle, also in `failed`
    let held = 0
    let newSightings = 0
    const arrivals = new Map<number, Arrival>()
    const threads = (listing?.threads ?? []).filter((n) => !this.#ctx.skips(n.repo))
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
    // Sightings to judge again with a later timeline (see #settled)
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
          held++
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
          if (this.#ctx.throttled) {
            failed.push("held until GitHub's retry time")
            held++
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
            if ((found === "same" || judged.behind) && !this.#settled(n)) {
              judgeAgain++
              continue
            }
            this.#unsettled.delete(n.id)
            if (this.#ctx.closed) return
            const { failure, readText, events = null } = judged
            const { id, sighting } = db.record(n, { ...subject, found, events, files }, key)
            arrivals.set(id, { sighting, events, found, readText, files })
            if (sighting !== null) {
              newSightings++
              if (failure) this.#timelineFailed({ ...t, id }, sighting, failure)
            }
          } catch (e) {
            failed.push(errorMessage(e))
            logError(`couldn't fetch ${key}`, e)
          }
        }
      })
    }

    if (this.#ctx.closed) return false
    const checked = await this.#runOnlyPulls.check(new Set(arrivals.keys()))
    if (this.#ctx.closed) return false
    // Drop a waiting rule done whose pull request changed since
    for (const id of checked.updated) this.#unfinished.delete(id)
    const marked = await this.#markDone(
      await this.#decide(arrivals, checked.errors),
      !!listing,
      checked.errors,
    )

    if (this.#ctx.closed) return false
    // A full listing at the next sync while a notification has no run yet, a
    // sighting is to be judged again, or a rule's done is left to send
    if (waiting || judgeAgain || this.#unfinished.size) db.setMeta("last_modified", null)
    else if (listing && !failed.length) db.setMeta("last_modified", listing.lastModified)
    // A delayed filter needs a full listing, but both the rules and the
    // matching text may change before then. Judge it anew on the next sync.
    for (const [id, d] of this.#unfinished)
      if (d.actor === "filter") this.#unfinished.delete(id)
    db.setMeta("synced_at", new Date().toISOString())
    // A failed listing of runs or check of a pull request is shown, but the
    // sync still counts as complete, since it has every notification it could
    // have
    const fetchError =
      failed.length &&
      `Couldn't fetch ${failed.length} thread${failed.length === 1 ? "" : "s"}: ${failed[0]}`
    this.#error =
      [fetchError || [], ...runs.errors, ...checked.errors.values()].flat().join("; ") ||
      null
    const rules = Object.entries(Object.groupBy(marked, (r) => r.actor)).map(
      ([actor, dones]) => `${actor} ${dones?.length}`,
    )
    const failures = failed.length - held + runs.errors.length + checked.errors.size
    const parts = [
      listing ? `${listing.threads.length} listed, ${newSightings} new` : "not modified",
      ...(waiting ? [`${waiting} waiting for their workflow run`] : []),
      ...(judgeAgain ? [`${judgeAgain} to judge again`] : []),
      ...(marked.length
        ? [`rules marked ${marked.length} done (${rules.join(", ")})`]
        : []),
      ...(held ? [`${held} held until GitHub's retry time`] : []),
      ...(failures ? [`${failures} failed`] : []),
    ]
    const line = `sync ${Math.round(performance.now() - started)}ms: ${parts.join(", ")}`
    if (this.#error) logError(line)
    else log(line)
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
   *  arrived since it was decided (see #unchanged and #deliver). A done that
   *  a held action, a failed request, or a throttle keeps from being sent in
   *  full is sent at the next sync, while nothing arrives on its thread. A
   *  throttle stops the rest. A thread that something arrived on is judged
   *  again by the next sync. Nothing is sent in a sync that got no `listed`
   *  inbox, since only a listing shows which notifications were marked done
   *  elsewhere: its dones wait for the next sync, which lists in full (see
   *  #pull). Returns the dones sent in full. */
  async #markDone(
    decided: RuleDone[],
    listed: boolean,
    failedChecks: ReadonlyMap<number, string>,
  ): Promise<RuleDone[]> {
    if (!listed) {
      for (const d of decided) this.#unfinished.set(d.id, d)
      return []
    }
    const marked: RuleDone[] = []
    const tried = new Set<number>()
    const dones = [...decided, ...this.#unfinished.values()]
    this.#unfinished.clear()
    for (const d of dones) {
      if (this.#ctx.closed) break
      if (tried.has(d.id)) continue
      tried.add(d.id)
      if (!this.#unchanged(d.id, { arrived: d.arrived, listed: true })) continue
      const t = this.#store.threadData(d.id)!.detail
      const held = this.#heldThreads().some((h) => h.id === d.id)
      // Another done, such as the user's, covered it
      if (!held && !this.#store.pending(d.id, ["done"]).length) continue
      if (failedChecks.has(d.id) || held || (await this.#deliver(d, ["done"], t)) !== null)
        this.#unfinished.set(d.id, d)
      else {
        log(`action ${d.actor} done ${nameOf(t)}`)
        marked.push(d)
      }
    }
    return marked
  }

  /** The dones the rules decide (see decide), one for each inbox thread that
   *  a rule marks done. A thread is judged at the sighting Store.judged has
   *  for it, and only when sema has stored everything GitHub lists for it
   *  (see #unchanged) and it has no done waiting to be sent that still
   *  stands: nothing arrived on the thread since that done was decided (see
   *  Store.unchanged). A done that no longer stands is dropped, so that the
   *  thread is judged at what arrived, in the sync that stored it.
   *
   *  A rule that depends on an issue's or pull request's timeline decides
   *  only from one fetched in this sync that has the sighting's latest
   *  comment, so that a reply whose notification GitHub hasn't listed yet
   *  keeps the thread in the inbox. For a thread with a notification in this
   *  sync's `arrivals`, that is the timeline fetched for the arrival. When
   *  that fetch failed, the news and the user's close are unknown, so only a
   *  filter rule that needs neither can act. For any other thread, the stored
   *  timeline is used only to tell whether to fetch. Sema fetches and stores
   *  the timeline when none is stored for the sighting, or when a rule would
   *  mark the thread done going by the stored one, as after a change to
   *  filters.json. It then decides from the fetched one. When that fetch
   *  fails, no rule acts. */
  async #decide(
    arrivals: ReadonlyMap<number, Arrival>,
    failedChecks: ReadonlyMap<number, string>,
  ): Promise<RuleDone[]> {
    const me = await this.#ctx.who().catch(() => null)
    if (!me || this.#ctx.closed) return []
    const decided: RuleDone[] = []
    await pool(this.#store.judged(), 4, async (t) => {
      if (failedChecks.has(t.id)) return
      const unfinished = this.#unfinished.get(t.id)
      if (unfinished && this.#store.unchanged(t.id, unfinished.arrived)) return
      this.#unfinished.delete(t.id)
      if (!this.#unchanged(t.id, { listed: true })) return
      const arrival = arrivals.get(t.id)
      const has = (events: TimelineEvent[] | null) =>
        !!events && (!t.latestCommentUrl || hasLatestComment(events, t.latestCommentUrl))
      const previous = this.#store.previousSighting(t.id, t.updatedAt)
      const rule = async (events: TimelineEvent[] | null): Promise<RuleDone | null> => {
        const news = events
          ? newsOf(events, previous?.updatedAt ?? null, me.login)
          : newsWithoutTimeline(t.kind)
        const filter = await this.#filter(
          {
            ...t,
            events,
            items: news,
            unknownPush: unknownPush(events ?? [], previous, t.headSha, me),
            timelineMissing: !events && isIssueOrPr(t),
          },
          async () => (!isPull(t) ? null : arrival ? arrival.files : this.#changedFiles(t)),
        )
        const now = arrival?.sighting === t.sighting ? arrival : null
        const found = now?.found ?? null
        const readText = !!now?.readText
        const closedOwn = events && closedByOwn(events, me)
        const done = decide({ ...t, found, readText, closedOwn, news, filter })
        return (
          done && {
            actor: done.actor,
            id: t.id,
            arrived: t.arrived,
            why: whyOf(done.match, t, news),
          }
        )
      }
      let events: TimelineEvent[] | null = null
      if (arrival) events = has(arrival.events) ? arrival.events : null
      else if (isIssueOrPr(t)) {
        if (!has(t.events) || (await rule(t.events))) events = await this.#refetch(t)
        if (!events) return
      }
      const done = await rule(events)
      if (done && !this.#ctx.closed) decided.push(done)
    })
    return decided
  }

  /** Fetch the timeline of an inbox issue or pull request for the sighting
   *  the rules judge, and store it as fresh for the thread's newest sighting,
   *  since it was fetched after every stored sighting arrived. Null
   *  during a throttle, when the fetch fails, and once three fetches for the
   *  sighting have failed in a row (see #timelineFailed). */
  async #refetch(
    t: ThreadRef & {
      id: number
      kind: string
      number: number
      sighting: number
      newestAt: string
      latestCommentUrl: string | null
    },
  ): Promise<TimelineEvent[] | null> {
    if (this.#timelineFailures.spent(t.sighting) || this.#ctx.throttled) return null
    try {
      const events = await this.#timelines.fetch(t, t.latestCommentUrl)
      this.#timelineFailures.reset(t.sighting)
      if (this.#ctx.closed) return null
      this.#store.saveTimeline(t.id, t.newestAt, events)
      this.#ctx.changed()
      return events
    } catch (e) {
      return this.#timelineFailed(t, t.sighting, e)
    }
  }

  /** Count a failed timeline fetch for the `sighting` of `t`. After the
   *  third in a row, no sync fetches the timeline for that sighting again until a
   *  Refresh. The thread stays in the inbox unless a later sighting is
   *  judged. Returns null. */
  #timelineFailed(t: ThreadRef, sighting: number, error: unknown): null {
    if (this.#timelineFailures.use(sighting))
      logError(
        `rules gave up on ${nameOf(t)} after ${TRIES} failed timeline fetches`,
        error,
      )
    return null
  }

  /** The filter rules' done for a sighting, or null. When the rules need a
   *  pull request's changed files, they come from `files` (see #changedFiles),
   *  where a renamed file has its old path too. A keep is logged once per
   *  sighting, once no later fetch can change it. */
  async #filter(
    thread: Omit<FilterInput, "files" | "items"> &
      ThreadRef & {
        notification: string
        createdAt: string | null
        updatedAt: string
        events: TimelineEvent[] | null
        items: NewsItem[] | null
      },
    files: () => Promise<ChangedFile[] | null | undefined>,
  ): Promise<RuleMatch | null> {
    const { rules } = this.#filters
    const me = thread.items ? await this.#ctx.who().catch(() => NOBODY) : NOBODY
    const own = ownIn(thread.events ?? [], thread, me)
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
    if (this.#fileFailures.spent(key)) return null
    if (this.#ctx.throttled) return undefined
    let files: ChangedFile[] | null
    try {
      files = await this.#github.getFiles(t.repo, t.number)
    } catch (e) {
      if (!this.#fileFailures.use(key)) return undefined
      logError(
        `gave up on the changed files of ${nameOf(t)} after ${TRIES} failed fetches`,
        e,
      )
      return null
    }
    this.#fileFailures.reset(key)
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
        logError(`couldn't list the workflow runs of ${repo}`, e)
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
   *  prevents. After TRIES tries, or with a title that has no workflow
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
      if (!this.#runTries.use(key)) return null
    }
    this.#runTries.reset(key)
    if (!run) return { n }
    const pull = stored ? null : (run.pullNumber ?? this.#store.pullAt(n.repo, run.headSha))
    return pull === null ? { n, run } : asPull(pull)
  }

  /** What sema found at a new sighting of an issue or pull request, from a
   *  freshly fetched timeline (see foundSince, which compares it with the
   *  stored timeline and `previousBody`, the opening post at the previous
   *  sighting). What sema found at a later sighting is logged, with the new
   *  items when it is `activity`. When the timeline can't be fetched or is
   *  behind the notification, `found` is null and `failure` has why. A
   *  thread with no timeline has `found` null too. A thread not stored yet
   *  (`id` null) has no previous sighting. `readText` is foundSince's. */
  async #judge(t: {
    id: number | null
    repo: string
    kind: string
    number: number | null
    author: string | null
    createdAt: string | null
    updatedAt: string
    reason: string
    latestCommentUrl: string | null
    headSha: string | null
    body: string | null
    previousBody: string | null
  }): Promise<{
    found: Found | null
    readText: boolean
    /** Whether the timeline lacks a new head commit (see lacksHead) */
    behind?: boolean
    events?: TimelineEvent[]
    failure?: unknown
  }> {
    if (!isIssueOrPr(t)) return { found: null, readText: false }
    const previous = this.#store.previousSighting(t.id, t.updatedAt)
    const before = previous && this.#store.timeline(t.id!, previous.updatedAt)
    try {
      const [me, events] = await Promise.all([
        this.#ctx.who(),
        this.#timelines.fetch(t, t.latestCommentUrl),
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
      return { found, readText, events, behind: lacksHead(events, previous, t.headSha) }
    } catch (e) {
      return { found: null, readText: false, failure: e }
    }
  }

  /** Whether to store the sighting of `n` when its timeline may be lagging (sema
   *  found `same`, or the timeline lacks the new head commit). The first call for
   *  an `updatedAt` records the time and returns false, so a later sync judges the
   *  sighting again with a fresh timeline that may have the missing comment or
   *  commit. Returns true once JUDGE_AGAIN_MS has passed since that call. Until
   *  the sighting is stored, GitHub lists the notification at a time sema hasn't
   *  stored, so no done is sent for the thread (see #unchanged). The time is only
   *  in memory, so a restart starts the wait over. */
  #settled(n: ThreadNotification): boolean {
    const first = this.#unsettled.get(n.id)
    if (first?.updatedAt === n.updatedAt) return Date.now() - first.at >= JUDGE_AGAIN_MS
    this.#unsettled.set(n.id, { updatedAt: n.updatedAt, at: Date.now() })
    return false
  }

  /** Hold a user action on threads as the page showed them, to be sent at
   *  its deadline unless it is undone first. Refuses it when a thread is
   *  unknown, or stale: something arrived on it since the page showed it, or
   *  a held action on it has nothing newer. */
  act(shown: ShownThread[], act: UserAct) {
    this.#ctx.open()
    if (this.#flushing) throw new Error("sema is shutting down")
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
   *  throttle ends. During a flush, drop it instead if throttled. */
  #due(batch: string, held: Held) {
    if (held.undoable) held.dueAt = Date.now()
    held.undoable = false
    held.timer = undefined
    const wait = this.#ctx.notBefore - Date.now()
    if (wait > 0 && this.#flushing) {
      for (const t of held.threads) {
        const { detail } = this.#store.threadData(t.id)!
        log(`dropped user ${held.act} ${nameOf(detail)}: GitHub is throttling requests`)
      }
      this.#held.delete(batch)
      return
    }
    if (wait > 0) {
      held.timer = setTimeout(() => this.#due(batch, held), wait)
      return
    }
    void this.#run(() => this.#send(batch, held)).catch((e: unknown) => {
      logError("Sending stopped", e)
      this.#held.delete(batch)
      this.#ctx.changed()
    })
  }

  /** Send a held action's requests after a sync that started at or after
   *  its deadline, thread by thread. A thread's requests are sent only while
   *  nothing has arrived on it since the page showed it (see #unchanged and
   *  #deliver; for Unsubscribe, a notification's `unsubscribe` goes before
   *  its `done`). A thread whose requests GitHub only partly accepted stays
   *  in the inbox, so the user's next action on it sends only the rest. A
   *  rule's done that waited for the action is dropped once the action's
   *  requests are sent (see #unfinished), since the rule judged a sighting
   *  that the action may have resolved. A failed request or write gives the thread the error. So does dropping a
   *  thread for a failed sync or a skipped repo. A throttle holds the threads
   *  not yet sent until GitHub's time. In simulate, nothing is synced. */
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
        ? "the sync failed"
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
      const stopped = drop
        ? null
        : await this.#deliver({ actor: "user", ...next }, kinds, detail)
      if (stopped?.error !== undefined) fail(stopped.kind, stopped.error)
      // A throttle that began between a thread's requests holds the rest
      else if (stopped && !this.#ctx.closed) return this.#due(batch, held)
      // A rule's done that was decided while this action was held is from
      // before these requests. The next sync judges the thread as they left it.
      if (!drop) this.#unfinished.delete(next.id)
      held.threads.shift()
      this.#ctx.changed()
    }
    this.#held.delete(batch)
    this.#ctx.changed()
  }

  /** Send the requests that an action on the thread `t` still needs, and
   *  record each as an action once GitHub accepts it: one request for each
   *  notification with no action of that kind at its newest sighting (see
   *  Store.pending), in the order of `kinds`. This is the only code that
   *  sends or records a done or an unsubscribe, for a rule and for the user.
   *  The caller has checked that nothing arrived on the thread since the rule
   *  decided or the page showed the thread (see #unchanged). Nothing arrives
   *  while the requests are sent, since a sync and a send never overlap. A
   *  failed request, a failed write to the store, a throttle, or the inbox
   *  closing stops the rest. A later call sends only what is left. Returns
   *  null when nothing is left to send, and otherwise the kind it stopped at,
   *  with the error when one stopped it. */
  async #deliver(
    a: { actor: "user"; id: number; arrived: number } | RuleDone,
    kinds: readonly ActionKind[],
    t: ThreadRef,
  ): Promise<{ kind: ActionKind; error?: string } | null> {
    for (const { notification, kind } of this.#store.pending(a.id, kinds)) {
      if (this.#ctx.closed || this.#ctx.throttled) return { kind }
      const refused = await this.#request(kind, notification, t)
      if (refused !== null) return { kind, error: refused }
      try {
        const action = a.actor === "user" ? { ...a, kind } : a
        if (this.#store.write(action, [notification]) && a.actor === "user")
          log(`action user ${kind} ${nameOf(t)}`)
      } catch (e) {
        const accepted =
          this.#ctx.mode === "live" ? "GitHub accepted the request, but " : ""
        logError(`couldn't write ${a.actor} ${kind} ${nameOf(t)}`, e)
        return { kind, error: `${accepted}sema couldn't record it: ${errorMessage(e)}` }
      }
    }
    return null
  }

  /** Send one request for a notification of `thread`, log how it ended, and
   *  hold back every later sync and send for a throttle. Returns its error,
   *  or null when GitHub accepted it. In simulate, nothing is sent, and it
   *  returns null. */
  async #request(
    kind: ActionKind,
    notification: string,
    thread: ThreadRef,
  ): Promise<string | null> {
    if (this.#ctx.mode !== "live") return null
    const line = `request ${kind} ${nameOf(thread)}`
    try {
      await this.#writes.write(kind, notification)
      log(`${line} accepted`)
      return null
    } catch (e) {
      logError(`${line} ${this.#ctx.throttle(e) ? "throttled" : "failed"}`, e)
      return errorMessage(e)
    }
  }

  /** Wait until the queue is empty */
  async idle(): Promise<void> {
    for (let tail; tail !== this.#queue;) {
      tail = this.#queue
      await tail.catch(() => {})
    }
  }

  /** Send every held action now, as at its deadline, and resolve once the
   *  queue is empty. From then on, Undo and new actions are refused. A held
   *  action blocked by GitHub's throttle is dropped. */
  async flush() {
    if (this.#flushing || this.#ctx.closed) return
    this.#flushing = true
    // A held action with no timer is already queued to be sent
    for (const [batch, held] of this.#held) {
      if (held.timer === undefined) continue
      clearTimeout(held.timer)
      this.#due(batch, held)
    }
    await this.idle()
  }

  /** Stop syncing and sending, drop the held actions, wait for a request in
   *  flight to be written, and close the store. A shutdown calls flush() first
   *  so that the held actions are sent. */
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
