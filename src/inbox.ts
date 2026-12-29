// Coordinates inbox syncs, automatic rules, and user actions.
//
// Syncs and action sends share a single queue so they never overlap. In live
// mode, an action is recorded in Store only after GitHub accepts the request.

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

/** Delay before sending a user action, giving the UI time to offer Undo. */
export const UNDO_MS = 15_000
/** Stop offering Undo slightly before sending so a late tap still arrives in time. */
const UNDO_GRACE_MS = 1000
/** Sync interval while a page is open (floor: GitHub's X-Poll-Interval). */
export const POLL_MS = 60_000
const OPEN_MS = 90_000
const WAIT_MS = 25_000
/** Look back this far for a matching completed run; GitHub typically lists the
 *  notification ~25 seconds after the run ends. */
const RUN_MATCH_MS = 5 * 60_000
const TRIES = 3

class Tries<K> {
  #used = new Map<K, number>()
  spent(key: K): boolean {
    return (this.#used.get(key) ?? 0) >= TRIES
  }
  /** Record an attempt; returns true when `key` hits the retry limit. */
  use(key: K): boolean {
    this.#used.set(key, (this.#used.get(key) ?? 0) + 1)
    return this.spent(key)
  }
  reset(key?: K) {
    if (key === undefined) this.#used.clear()
    else this.#used.delete(key)
  }
}
/** Wait this long for a lagging timeline before storing a sighting anyway (see #settled). */
const JUDGE_AGAIN_MS = 30_000

/** Parse workflow and branch from titles like "CI workflow run failed for main branch". */
export function failedRunTitle(title: string): { workflow: string; branch: string } | null {
  const [, workflow, branch] =
    title.match(/^(.+) workflow run failed for (.+) branch$/) ?? []
  return workflow && branch ? { workflow, branch } : null
}

/** Subject record for a failed workflow run not tied to a PR. */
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

type FilesTarget = ThreadRef & { number: number; headSha: string | null }

/** Releases have no comments (empty news). Other timeline-less kinds (e.g., Discussions) are unknown. */
const newsWithoutTimeline = (kind: string): NewsItem[] | null =>
  kind === "Release" ? [] : null

export interface InboxOptions {
  store: Store
  github: GitHubClient
  skipRepos?: string[]
  filtersPath?: string | null
  /** Directory for cached API schema files; omit to disable API diffs. */
  schemaCacheDir?: string
  /** Delay before sending user actions (Undo hides UNDO_GRACE_MS earlier). */
  undoMs?: number
  waitMs?: number
  /** Sync interval when no page is open (0 disables idle syncing). */
  idleSyncMs?: number
  /** Owners with a fine-grained token (required for PR merges). */
  fineGrainedOwners?: Iterable<string>
}

/** Data fetched for a thread's latest arriving notification during a sync. */
interface Arrival {
  events: TimelineEvent[] | null
  files: ChangedFile[] | null | undefined
}

/** User action held in memory during its undo window. */
interface Held {
  act: UserAct
  threads: ShownThread[]
  undoable: boolean
  /** Timestamp (Date.now()) when the undo window closed. */
  dueAt: number
  /** Whether the action waits for a sync to judge a deferred sighting (see #deferred). */
  waiting: boolean
  /** Whether the sync it waited for was complete, or null if it needs its own. */
  synced: boolean | null
  timer: ReturnType<typeof setTimeout> | undefined
}

export class Inbox {
  readonly mode: Mode
  readonly pages: Pages
  readonly apiDiffs: ApiDiffs
  readonly pulls: Pulls
  #ctx: Context
  #store: Store
  #github: GitHubReads
  /** Notification writes; only #request calls these. */
  #writes: NotificationWrites
  #timelines: Timelines
  #runOnlyPulls: RunOnlyPulls
  #filtersPath: string | null
  #filters: LoadedFilters = { rules: [], error: null }
  /** Last loaded mtime of filters.json (null if missing, undefined if not loaded yet). */
  #filtersMtime: number | null | undefined
  #undoMs: number
  #waitMs: number
  #idleSyncMs: number
  /** Serializes syncs and action sends. */
  #queue: Promise<void> = Promise.resolve()
  #nextSync: Promise<boolean> | null = null
  /** Whether the queued sync bypasses If-Modified-Since. */
  #nextForce = false
  #syncing = false
  /** True while a user-triggered sync is queued or running. */
  #asked = false
  #syncTimer: ReturnType<typeof setTimeout> | undefined
  #pollMs = POLL_MS
  #lastAsked = 0
  #syncedAt = 0
  /** Start time and completeness of the last sync. */
  #pulled = { at: -1, complete: false }
  #error: string | null = null
  /** Pending user actions keyed by Undo batch ID. */
  #held = new Map<string, Held>()
  /** Set by flush(); blocks new actions and Undo during shutdown. */
  #flushing = false
  /** Last failed user action per thread; cleared on retry, dismiss, or inbox exit. */
  #errors = new Map<number, SendError>()
  #boot = `${Date.now()}`
  /** Keyed by sighting ID. */
  #timelineFailures = new Tries<number>()
  /** Keyed by owner/repo#number@headSha. */
  #fileFailures = new Tries<string>()
  /** Keyed by notification@updatedAt. */
  #runTries = new Tries<string>()
  /** Lagging sightings deferred for re-judging, keyed by notification ID. */
  #unsettled = new Map<string, { thread: number | null; updatedAt: string; at: number }>()
  /** Last updatedAt logged as kept, keyed by notification ID. */
  #keptAt = new Map<string, string>()
  /** Rule dones deferred by partial delivery, throttling, a held user action, or a 304 sync.
   *  Retried on the next full listing; dropped if a user action sends or RunOnlyPulls updates the PR. */
  #unfinished = new Map<number, RuleDone>()
  /** Notification updatedAt values from the latest GitHub listing (including skipped repos). */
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
    // Warm the viewer login so row dots have it even after a 304 sync.
    this.#ctx.who().catch(() => {})
    this.#scheduleSync()
  }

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

  /** Return the inbox view, long-polling up to `waitMs` when `since` matches the current version.
   *  Background-tab polls don't count as active viewing, so syncing stays on the idle interval. */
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
    // Clear stale send errors for threads no longer in the inbox.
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
      // Show the syncing indicator only for manual refreshes and the initial sync.
      syncing:
        (this.#syncing || this.#nextSync !== null) &&
        (this.#asked || this.#store.meta("synced_at") === null),
      syncedAt: this.#store.meta("synced_at"),
      error: this.#error,
      filterError: this.#filters.error,
      failures: [...this.#errors.values()],
    }
  }

  /** Sync status for GET /api/health (does not count as active viewing). */
  health(): Omit<Health, "uptimeSeconds"> {
    return {
      mode: this.#ctx.mode,
      schemaVersion: SCHEMA_VERSION,
      syncedAt: this.#store.meta("synced_at"),
      error: this.#error,
    }
  }

  #heldThreads(): ShownThread[] {
    return [...this.#held.values()].flatMap((h) => h.threads)
  }

  /** Held-action threads with no newer arrivals, hidden from the inbox view. */
  #hidden(): Set<number> {
    return new Set(
      this.#heldThreads().flatMap((t) =>
        this.#store.unchanged(t.id, t.arrived) ? [t.id] : [],
      ),
    )
  }

  done(before: number | null, limit: number): DoneView {
    this.#ctx.open()
    return this.#store.doneRows(before, limit)
  }

  /** Resume active polling when a page becomes visible and sync if one is due. */
  wake() {
    if (this.#ctx.closed) return
    this.#lastAsked = Date.now()
    this.#scheduleSync()
  }

  /** Queue an inbox sync, coalescing with any sync already queued.
   *  With `force`, bypasses If-Modified-Since. Resolves to whether the sync completed cleanly. */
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

  /** Runs on #queue; resolves to whether every changed notification was fetched. */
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
      .then((complete) => {
        for (const [batch, held] of this.#held) {
          if (!held.waiting || this.#ctx.closed) continue
          held.synced = complete
          this.#due(batch, held)
        }
        return complete
      })
  }

  /** Run or schedule the next sync, respecting GitHub's poll interval and rate-limit backoff. */
  #scheduleSync() {
    clearTimeout(this.#syncTimer)
    if (this.#ctx.closed || this.#syncing || this.#nextSync) return
    const open = Date.now() - this.#lastAsked < OPEN_MS
    const waiting = [...this.#held.values()].some((h) => h.waiting)
    const every = open || waiting ? this.#pollMs : this.#idleSyncMs
    if (!every) return
    const at = Math.max(this.#syncedAt + Math.max(every, this.#pollMs), this.#ctx.notBefore)
    if (at <= Date.now()) void this.sync()
    else this.#syncTimer = setTimeout(() => this.#scheduleSync(), at - Date.now())
  }

  /** Fetch new notifications, update Store, and apply automatic rules. */
  async #pull(force: boolean, started: number): Promise<boolean> {
    const db = this.#store
    await this.#loadFilters()
    const listing = await this.#github.listInbox(force ? null : db.meta("last_modified"))
    const failed: string[] = []
    // Subset of `failed` deferred by rate limiting.
    let held = 0
    let newSightings = 0
    const arrivals = new Map<number, Arrival>()
    const threads = (listing?.threads ?? []).filter((n) => !this.#ctx.skips(n.repo))
    if (listing) {
      this.#pollMs = listing.pollSeconds * 1000
      this.#listed = new Map(listing.threads.map((n) => [n.id, n.updatedAt]))
      if (this.#ctx.closed) return false
      // Record repos for all listed threads (including skipped ones) so pending sends respect skipRepos.
      db.setListedRepos(listing.threads)
    }
    const known = db.notificationsAt()
    const changed = threads.filter((n) => known.get(n.id) !== n.updatedAt)
    const runs = await this.#listRuns(changed)
    // Workflow run notifications still waiting for a matching run.
    let waiting = 0
    // Lagging sightings deferred for re-judging.
    let judgeAgain = 0

    // Process workflow runs second so PRs in the same listing already have headSha stored.
    // Run notifications for the same subject sequentially so each builds on the previous sighting.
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
            // A failed CI run always counts as external activity, regardless of the timeline.
            const found = n.reason === "ci_activity" ? "activity" : judged.found
            if ((found === "same" || judged.behind) && !this.#settled(n, storedId)) {
              judgeAgain++
              continue
            }
            this.#unsettled.delete(n.id)
            if (this.#ctx.closed) return
            const { failure, events = null } = judged
            const { id, sighting } = db.record(n, { ...subject, found, events, files }, key)
            arrivals.set(id, { events, files })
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
    // Drop deferred rule dones for PRs that changed outside notifications.
    for (const id of checked.updated) this.#unfinished.delete(id)
    const marked = await this.#markDone(
      await this.#decide(arrivals, checked.errors),
      !!listing,
      checked.errors,
    )

    if (this.#ctx.closed) return false
    // Force a full listing next sync while runs, unsettled sightings, or deferred dones remain.
    if (waiting || judgeAgain || this.#unfinished.size) db.setMeta("last_modified", null)
    else if (listing && !failed.length) db.setMeta("last_modified", listing.lastModified)
    // Re-evaluate delayed filter rules on the next sync since filters or thread text may change.
    for (const [id, d] of this.#unfinished)
      if (d.actor === "filter") this.#unfinished.delete(id)
    db.setMeta("synced_at", new Date().toISOString())
    // Surface run-listing and PR-check errors, but still treat the sync as complete.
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

  /** True if the thread is not skipped, has no newer stored or unstored GitHub arrivals
   *  since `arrived`, and (with `listed`) every pending notification is still in GitHub's
   *  latest listing. GitHub omits notifications marked done elsewhere, which rules leave alone. */
  #unchanged(id: number, { arrived, listed }: { arrived?: number; listed?: boolean } = {}) {
    const t = this.#store.threadData(id)
    if (!t || this.#ctx.skips(t.detail.repo)) return false
    if (arrived !== undefined && !this.#store.unchanged(id, arrived)) return false
    if (this.#deferred(id)) return false
    for (const [notification, at] of this.#store.notificationsAt(id)) {
      const time = this.#listed?.get(notification)
      if (time !== undefined && time !== at) return false
    }
    const pending = listed && this.#listed ? this.#store.pending(id, ["done"]) : []
    return pending.every((p) => this.#listed!.has(p.notification))
  }

  /** Send new and previously deferred rule dones, returning those delivered in full.
   *  Defers everything when `listed` is false (304), since only a full listing shows
   *  notifications already marked done elsewhere. */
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
      // Already covered by another done (e.g., from the user).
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

  /** Evaluate automatic rules across inbox threads and return any resulting dones.
   *  Timeline-dependent rules only act on a timeline fetched in this sync that
   *  includes the sighting's latest comment, so an unnotified reply keeps the thread
   *  in the inbox. On an arrival, a failed timeline fetch still lets timeline-independent
   *  filters run; on a sweep of non-arriving threads, the stored timeline only gates
   *  whether to refetch (e.g., after editing filters.json), and a failed refetch skips
   *  all rules for that thread. */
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
        const closedOwn = events && closedByOwn(events, me)
        const done = decide({ ...t, closedOwn, news, filter })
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

  /** Fetch a fresh timeline for rule evaluation and store it against the thread's newest sighting. */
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

  #timelineFailed(t: ThreadRef, sighting: number, error: unknown): null {
    if (this.#timelineFailures.use(sighting))
      logError(
        `rules gave up on ${nameOf(t)} after ${TRIES} failed timeline fetches`,
        error,
      )
    return null
  }

  /** Evaluate filter rules, lazily loading PR changed files (including previous paths
   *  for renames) only if a rule needs them. Logs a keep once per sighting. */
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

  /** Return cached or freshly fetched PR changed files at `t.headSha`.
   *  Returns `undefined` on transient failures or throttling (retry next sync),
   *  `null` when GitHub has no list (persisted), or `null` after TRIES failures
   *  (not persisted so the thread page can still try). */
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

  /** Refresh completed workflow runs for repos with new run notifications or inbox PRs
   *  currently showing failed runs (so passing re-runs clear them). */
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

  /** Resolve a workflow run notification to its PR (rewriting subject to PullRequest),
   *  its standalone failed run, or null to retry next sync while waiting for the run to appear.
   *  Falls back to the raw notification after TRIES attempts or an unrecognized title. */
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

  /** Fetch a fresh timeline for an arriving issue/PR sighting and classify what changed
   *  since the previous sighting (see foundSince). */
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
    /** True when the timeline does not yet include the PR's new head commit. */
    behind?: boolean
    events?: TimelineEvent[]
    failure?: unknown
  }> {
    if (!isIssueOrPr(t)) return { found: null }
    const previous = this.#store.previousSighting(t.id, t.updatedAt)
    const before = previous && this.#store.timeline(t.id!, previous.updatedAt)
    try {
      const [me, events] = await Promise.all([
        this.#ctx.who(),
        this.#timelines.fetch(t, t.latestCommentUrl),
      ])
      const { found, added } = foundSince(
        events,
        t,
        previous,
        { events: before, body: t.previousBody },
        me,
      )
      const on = `${nameOf(t)} at ${t.updatedAt}`
      // Failed CI runs are overridden to "activity" in #pull, so skip timeline logging.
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
      return { found, events, behind: lacksHead(events, previous, t.headSha) }
    } catch (e) {
      return { found: null, failure: e }
    }
  }

  /** Hold off storing a sighting whose timeline looks behind GitHub's notification
   *  until JUDGE_AGAIN_MS has elapsed, giving the timeline API time to catch up. */
  #settled(n: ThreadNotification, thread: number | null): boolean {
    const first = this.#unsettled.get(n.id)
    if (first?.updatedAt === n.updatedAt) return Date.now() - first.at >= JUDGE_AGAIN_MS
    this.#unsettled.set(n.id, { thread, updatedAt: n.updatedAt, at: Date.now() })
    return false
  }

  /** True if GitHub lists the thread at a sighting that is yet to be judged (see #settled).
   *  The sighting may be the first of its notification, which then isn't stored at all. */
  #deferred(id: number): boolean {
    return [...this.#unsettled].some(
      ([notification, u]) =>
        u.thread === id && this.#listed?.get(notification) === u.updatedAt,
    )
  }

  /** Hold a user action for the undo window before sending.
   *  Refuses if any thread is unknown, has newer arrivals, or already has a held action. */
  act(shown: ShownThread[], act: UserAct) {
    this.#ctx.open()
    if (this.#flushing) throw new Error("sema is shutting down")
    const { threads, stale, unknown } = this.#store.current(shown)
    if (unknown.length) return { unknown }
    const hidden = this.#hidden()
    stale.push(...threads.flatMap((t) => (hidden.has(t.id) ? [t.id] : [])))
    if (stale.length) return { stale }
    const batch = crypto.randomUUID()
    const held: Held = {
      act,
      threads,
      undoable: true,
      dueAt: 0,
      waiting: false,
      synced: null,
      timer: undefined,
    }
    held.timer = setTimeout(() => this.#due(batch, held), this.#undoMs)
    this.#held.set(batch, held)
    for (const t of threads) this.#errors.delete(t.id)
    this.#ctx.changed()
    return { batch, undoMs: Math.max(0, this.#undoMs - UNDO_GRACE_MS) }
  }

  /** Cancel a held action before its undo deadline, returning its thread IDs or null. */
  undo(batch: string): number[] | null {
    this.#ctx.open()
    const held = this.#held.get(batch)
    if (!held?.undoable) return null
    clearTimeout(held.timer)
    this.#held.delete(batch)
    this.#ctx.changed()
    return held.threads.map((t) => t.id)
  }

  dismiss(threadId: number) {
    if (this.#errors.delete(threadId)) this.#ctx.changed()
  }

  /** Record that the user opened a thread at `arrived` and saw `keys`. Returns false if unknown. */
  markSeen(threadId: number, arrived: number, keys: string[]): boolean {
    const changed = this.#store.markSeen(threadId, arrived, keys)
    if (changed) this.#ctx.changed()
    return changed !== null
  }

  /** Enqueue a task on #queue so syncs and sends never overlap. */
  #run<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task)
    this.#queue = run.then(
      () => {},
      () => {},
    )
    return run
  }

  /** Enqueue a held action once its undo window closes, or delay/drop if throttled. */
  #due(batch: string, held: Held) {
    if (held.undoable) held.dueAt = Date.now()
    held.undoable = false
    held.waiting = false
    held.timer = undefined
    const wait = this.#ctx.notBefore - Date.now()
    if (wait > 0) held.synced = null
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

  /** Deliver a held user action thread by thread after a fresh sync (live mode only).
   *  Skips threads with newer arrivals, pauses remaining threads if throttled, and keeps
   *  holding threads with a deferred sighting until a later sync judges it. */
  async #send(batch: string, held: Held) {
    if (this.#ctx.closed) return
    if (this.#ctx.throttled) return this.#due(batch, held)
    const live = this.#ctx.mode === "live"
    // Reuse a complete sync that already started after the deadline.
    const synced =
      held.synced ??
      (!live ||
        (this.#pulled.complete && this.#pulled.at >= held.dueAt) ||
        (await this.#sync()))
    held.synced = null
    for (const next of held.threads) {
      if (this.#ctx.closed) break
      if (this.#ctx.throttled) return this.#due(batch, held)
      const { detail } = this.#store.threadData(next.id)!
      const name = `user ${held.act} ${nameOf(detail)}`
      const kinds: ActionKind[] =
        held.act === "unsubscribe" ? ["unsubscribe", "done"] : ["done"]
      const repo = detail.repo.toLowerCase()
      const skipped = this.#ctx.skips(repo)
      const newer = !skipped && !this.#unchanged(next.id, { arrived: next.arrived })
      // Whether the newer sighting adds anything isn't known until it is judged.
      const deferred =
        synced &&
        newer &&
        this.#store.unchanged(next.id, next.arrived) &&
        this.#deferred(next.id)
      if (deferred && !this.#flushing) continue
      const drop = !synced
        ? "the sync failed"
        : skipped
          ? `${repo} is in skipRepos`
          : deferred
            ? "sema is shutting down before judging a newer update"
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
      // Throttled mid-batch; reschedule the remaining threads.
      else if (stopped && !this.#ctx.closed) return this.#due(batch, held)
      // Drop any rule done decided before these requests; the next sync will re-evaluate.
      if (!drop) this.#unfinished.delete(next.id)
      held.threads = held.threads.filter((t) => t !== next)
      this.#ctx.changed()
    }
    if (held.threads.length && !this.#ctx.closed) {
      // During shutdown, there is no later sync to wait for.
      if (this.#flushing) return this.#due(batch, held)
      held.waiting = true
      return this.#scheduleSync()
    }
    this.#held.delete(batch)
    this.#ctx.changed()
  }

  /** Sole chokepoint for sending and recording done/unsubscribe actions.
   *  Callers must verify #unchanged first; #queue guarantees no sync overlaps delivery.
   *  Returns null if every pending notification succeeded, or where delivery stopped. */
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

  /** Send one notification write in live mode (no-op in simulate). Returns an error string or null. */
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

  async idle(): Promise<void> {
    for (let tail; tail !== this.#queue;) {
      tail = this.#queue
      await tail.catch(() => {})
    }
  }

  /** Flush all held actions immediately for shutdown, dropping any blocked by throttling. */
  async flush() {
    if (this.#flushing || this.#ctx.closed) return
    this.#flushing = true
    // Skip actions with neither a timer nor a sync to wait for; they are already queued.
    for (const [batch, held] of this.#held) {
      if (held.timer === undefined && !held.waiting) continue
      clearTimeout(held.timer)
      this.#due(batch, held)
    }
    await this.idle()
  }

  /** Stop syncing, drop remaining held actions, wait for in-flight work, and close the store. */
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
