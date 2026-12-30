// SQLite store (node:sqlite) for threads, sightings, actions, and cached GitHub data.
//
// Each thread represents one subject (see subjectKey). A sighting records one
// notification listing at a new updated_at; all sightings for a notification
// belong to one thread. Actions are append-only records of accepted (or
// simulated) done/unsubscribe requests. Derived thread state (inbox membership,
// shown sighting, unsubscribed flag) lives in thread_state and is written only
// by #refresh.
//
// Sightings have two orders: time order (updated_at, id) determines what a done
// covers and which sighting a row shows, while arrival order (id) determines
// whether anything arrived since the UI displayed or opened a thread. The two
// diverge when a notification arrives with an earlier updated_at than another
// notification already in the same thread.

import { mkdirSync, rmSync } from "node:fs"
import { dirname } from "node:path"
import { DatabaseSync, type SQLOutputValue } from "node:sqlite"
import { match } from "ts-pattern"
import { z } from "zod"
import {
  Action,
  ActionKind,
  Actor,
  ChangedFile,
  ClearActor,
  DIRECT_REASONS,
  FailedRun,
  Found,
  Push,
  ThreadComment,
  ThreadSize,
  ThreadState,
  TimelineEvent,
  Why,
  WhyJson,
  errorMessage,
  latestCommentOf,
  type Done,
  type DoneRow,
  FAILED_CONCLUSIONS,
  type Mode,
  type PreviousSighting,
  type RuleActor,
  type ThreadKind,
  type ThreadNotification,
  type ThreadRow,
  type Timeline,
  type WorkflowRun,
  type ThreadDetail,
} from "./types.ts"

export const SCHEMA_VERSION = 20

const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(", ")

/** Days to keep completed workflow runs unless tied to an inbox PR. */
const RUN_DAYS = 28

const TABLES = `
  -- Subject metadata from GitHub.
  CREATE TABLE threads (
    id INTEGER PRIMARY KEY,
    -- Subject identity (see subjectKey).
    subject_key TEXT NOT NULL UNIQUE,
    repo TEXT NOT NULL,
    -- Whether the repo is private (null if not yet listed).
    private_repo INTEGER CHECK (private_repo IN (0, 1)),
    kind TEXT NOT NULL,
    number INTEGER,
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    state TEXT CHECK (state IN (${list(ThreadState.options)})),
    author TEXT,
    labels_json TEXT NOT NULL,
    size_json TEXT,
    body TEXT,
    body_html TEXT,
    comment_json TEXT,
    -- Subject open time (or release publish time); null when unavailable.
    created_at TEXT,
    head_sha TEXT
  ) STRICT;
  -- Notification sightings at each new updated_at; IDs reflect arrival order.
  CREATE TABLE sightings (
    id INTEGER PRIMARY KEY,
    thread_id INTEGER NOT NULL REFERENCES threads (id),
    notification_id TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    -- When the poller first recorded this sighting.
    polled_at TEXT NOT NULL,
    reason TEXT NOT NULL,
    latest_comment_url TEXT,
    -- Change classification since the previous sighting (see foundSince), or null if unjudged.
    found TEXT CHECK (found IN (${list(Found.options)})),
    -- PR head SHA when fetched; null for non-PRs or fetch failures.
    head_sha TEXT,
    UNIQUE (notification_id, updated_at),
    UNIQUE (id, thread_id)
  ) STRICT;
  CREATE INDEX sightings_thread ON sightings (thread_id, updated_at);
  CREATE TRIGGER sightings_one_thread BEFORE INSERT ON sightings
  WHEN EXISTS (SELECT 1 FROM sightings
    WHERE notification_id = NEW.notification_id AND thread_id != NEW.thread_id)
  BEGIN SELECT RAISE(ABORT, 'A notification is in one thread'); END;
  -- Derived from sightings and actions; written only by Store.#refresh.
  CREATE TABLE thread_state (
    thread_id INTEGER PRIMARY KEY REFERENCES threads (id),
    -- Shown and newest sightings in time order. Shown prefers the newest
    -- non-own sighting that adds something (see addsNothing).
    shown_sighting_id INTEGER NOT NULL REFERENCES sightings (id),
    shown_at TEXT NOT NULL,
    newest_sighting_id INTEGER NOT NULL REFERENCES sightings (id),
    newest_at TEXT NOT NULL,
    -- Latest sighting in arrival order.
    arrived_sighting_id INTEGER NOT NULL REFERENCES sightings (id),
    -- Newest unresolved sighting for rules, or null when out of the inbox.
    judged_sighting_id INTEGER REFERENCES sightings (id),
    -- Latest arrival among unresolved non-own sightings (or all unresolved if
    -- all are own). Opening the page at or after this sighting clears the unread dot.
    activity_sighting_id INTEGER REFERENCES sightings (id),
    inbox INTEGER NOT NULL GENERATED ALWAYS AS (judged_sighting_id IS NOT NULL) VIRTUAL,
    unsubscribed INTEGER NOT NULL CHECK (unsubscribed IN (0, 1)),
    -- Newest sighting covered by a clearing done (user, own, or merged) and its actor.
    cleared_through TEXT,
    cleared_by TEXT CHECK (cleared_by IN (${list(ClearActor.options)}))
  ) STRICT;
  -- Immutable log of accepted (or simulated) done and unsubscribe requests.
  CREATE TABLE actions (
    id INTEGER PRIMARY KEY,
    thread_id INTEGER NOT NULL,
    -- Notification's newest sighting at the time the action was recorded.
    sighting_id INTEGER NOT NULL,
    at TEXT NOT NULL,
    actor TEXT NOT NULL CHECK (actor IN (${list(Actor.options)})),
    kind TEXT NOT NULL CHECK (kind IN (${list(ActionKind.options)})),
    -- JSON-encoded Why for rule dones; null for user actions.
    why TEXT,
    FOREIGN KEY (sighting_id, thread_id) REFERENCES sightings (id, thread_id),
    CHECK (iif(actor = 'user', why IS NULL, kind = 'done' AND why IS NOT NULL))
  ) STRICT;
  CREATE INDEX actions_thread ON actions (thread_id);
  CREATE UNIQUE INDEX actions_once ON actions (sighting_id, kind);
  CREATE TRIGGER actions_unchanged BEFORE UPDATE ON actions
  BEGIN SELECT RAISE(ABORT, 'An action is never changed'); END;
  CREATE TRIGGER actions_kept BEFORE DELETE ON actions
  BEGIN SELECT RAISE(ABORT, 'An action is never deleted'); END;
  CREATE TABLE seen_items (
    thread_id INTEGER NOT NULL REFERENCES threads (id),
    item_key TEXT NOT NULL,
    seen_at TEXT NOT NULL,
    PRIMARY KEY (thread_id, item_key)
  ) STRICT;
  -- Latest arrived sighting when the user last opened a thread page (local only).
  CREATE TABLE thread_opens (
    thread_id INTEGER PRIMARY KEY REFERENCES threads (id),
    sighting_id INTEGER NOT NULL,
    opened_at TEXT NOT NULL,
    FOREIGN KEY (sighting_id, thread_id) REFERENCES sightings (id, thread_id)
  ) STRICT;
  CREATE TABLE timelines (
    thread_id INTEGER PRIMARY KEY REFERENCES threads (id),
    updated_at TEXT NOT NULL,
    events_json TEXT NOT NULL,
    -- JSON-encoded Push[] for a PR, oldest first, or null if never fetched. May be older
    -- than events_json, since a failed fetch keeps what an earlier one found.
    pushes_json TEXT
  ) STRICT;
  -- Cached PR changed files at a given head SHA.
  CREATE TABLE pull_files (
    thread_id INTEGER PRIMARY KEY REFERENCES threads (id),
    -- Head SHA from the sighting, or null if unknown.
    head_sha TEXT,
    -- JSON-encoded ChangedFile[], or null when GitHub returned no list.
    files_json TEXT
  ) STRICT;
  -- Latest completed workflow runs listed by GitHub per repo.
  CREATE TABLE workflow_runs (
    id INTEGER PRIMARY KEY,
    repo TEXT NOT NULL,
    head_sha TEXT NOT NULL,
    name TEXT NOT NULL,
    title TEXT NOT NULL,
    branch TEXT,
    -- Trigger event (e.g., 'pull_request', 'push').
    event TEXT NOT NULL,
    -- Associated PR number in this repo, if any.
    pull_number INTEGER,
    conclusion TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    url TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX workflow_runs_pull ON workflow_runs (repo, pull_number);
  CREATE INDEX workflow_runs_head ON workflow_runs (repo, head_sha);
  CREATE INDEX workflow_runs_workflow ON workflow_runs (repo, name, branch, updated_at);
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT) STRICT;
`

/** Per-version SQL migration steps (literal SQL; never reference TABLES).
 *  Starts at the oldest live or rollback schema version (src/schema-17.sql). */
const MIGRATIONS: Record<number, string> = {
  19: "ALTER TABLE timelines ADD COLUMN pushes_json TEXT;",
  18: `ALTER TABLE threads ADD COLUMN head_sha TEXT;
       UPDATE threads SET head_sha = (SELECT head_sha FROM sightings
         WHERE thread_id = threads.id ORDER BY updated_at DESC, id DESC LIMIT 1);`,
  17: "CREATE UNIQUE INDEX actions_once ON actions (sighting_id, kind);",
}

/** SQL predicate: true when sighting `s` newly addresses the user.
 *  GitHub repeats direct reasons on subsequent updates, so only the first
 *  occurrence or a reason change counts (`ci_activity` always counts, since
 *  each notification is a new failure). */
const addressed = (s: string) =>
  `(${s}.reason = 'ci_activity' OR ${s}.reason IN (${list([...DIRECT_REASONS])}) AND ${s}.reason IS NOT (
     SELECT p.reason FROM sightings p
     WHERE p.notification_id = ${s}.notification_id AND p.updated_at < ${s}.updated_at
     ORDER BY p.updated_at DESC LIMIT 1))`

/** SQL predicate: true when sighting `s` adds nothing (`changed`/`same`
 *  without newly addressing the user). These sightings don't reopen the inbox,
 *  change the shown sighting, or trigger rules. */
const addsNothing = (s: string) =>
  `((${s}.found IS 'changed' OR ${s}.found IS 'same') AND NOT ${addressed(s)})`

/** Stable key grouping notifications into one thread:
 *  - `owner/repo#123` for issues and PRs (parsed from subject URL)
 *  - `owner/repo/releases/456` for releases
 *  - `owner/repo/actions?workflow=...&branch=...` for standalone failed workflow runs
 *  - `notification/<id>` for anything else or subjects without a URL */
export function subjectKey(n: ThreadNotification, run?: WorkflowRun): string {
  if (run) {
    const query = new URLSearchParams({ workflow: run.name, branch: run.branch ?? "" })
    return `${n.repo}/actions?${query}`
  }
  const [, path, id] =
    n.subject.url?.match(/\/repos\/[^/]+\/[^/]+\/(issues|pulls|releases)\/(\d+)$/) ?? []
  return match(path)
    .with("issues", "pulls", () => `${n.repo}#${id}`)
    .with("releases", () => `${n.repo}/releases/${id}`)
    .otherwise(() => `notification/${n.id}`)
}

export interface FetchedSighting {
  repo: string
  kind: ThreadKind
  number: number | null
  url: string
  title: string
  state: ThreadState | null
  author: string | null
  /** Open time (or publish time for releases), if known. */
  createdAt: string | null
  labels: string[]
  size: ThreadSize | null
  body: string | null
  bodyHtml: string | null
  comment: ThreadComment | null
  /** PR head SHA, or null for non-PRs or fetch failures. */
  headSha: string | null
  /** Change classification since the previous sighting (see foundSince), or null if unjudged. */
  found: Found | null
  /** Timeline fetched for this sighting, if available. */
  timeline?: Timeline | null
  /** PR changed files at `headSha`, if fetched. */
  files?: ChangedFile[] | null
}

export interface StoredThread {
  detail: ThreadDetail
  /** Whether the user has ever opened this thread page. */
  visited: boolean
  /** Whether the shown sighting newly mentions the user. */
  mentioned: boolean
  /** Whether the repo is private, or null if not yet listed. */
  privateRepo: boolean | null
  /** Timestamp of the newest sighting (may be newer than `detail.updatedAt`). */
  newestUpdatedAt: string
  /** Timestamp of the newest sighting covered by a clearing done. */
  clearedSince: string | null
  clearedActor: ClearActor | null
}

/** Newest unresolved sighting of an inbox thread, with the inputs rules need. */
export interface Judged {
  id: number
  sighting: number
  /** GitHub notification ID. */
  notification: string
  repo: string
  kind: string
  number: number | null
  title: string
  author: string | null
  createdAt: string | null
  state: ThreadState | null
  /** Opening body, or null if the subject was never fetched. */
  body: string | null
  /** Whether the thread has a previous clearing done. */
  cleared: boolean
  reason: string
  updatedAt: string
  latestCommentUrl: string | null
  headSha: string | null
  /** True if this is the thread's only unresolved sighting. */
  sole: boolean
  /** True if this sighting newly addresses the user (see addressed). */
  addressed: boolean
  /** Time of the newest unresolved sighting that newly addresses the user, if any. */
  addressedAt: string | null
  unsubscribed: boolean
  /** Latest arrived sighting ID for the thread. */
  arrived: number
  /** Timestamp of the thread's newest sighting (freshness baseline for timeline refetches). */
  newestAt: string
  /** Stored timeline if at least as fresh as `updatedAt`. */
  timeline: Timeline | null
}

export interface TimelineTarget {
  id: number
  repo: string
  kind: string
  number: number
  updatedAt: string
}

/** Rule-initiated done for thread `id`, decided at arrival `arrived`. */
export interface RuleDone {
  actor: RuleActor
  id: number
  arrived: number
  why: Why
}

export type ThreadSubject = Pick<
  FetchedSighting,
  | "repo"
  | "kind"
  | "number"
  | "url"
  | "title"
  | "state"
  | "author"
  | "createdAt"
  | "labels"
  | "size"
  | "body"
  | "bodyHtml"
  | "comment"
  | "headSha"
>

export type NewAction =
  | { actor: "user"; id: number; arrived: number; kind: ActionKind }
  | RuleDone

type Value = SQLOutputValue | undefined

function text(v: Value): string {
  if (typeof v !== "string")
    throw new Error(`Expected text in the database, got ${typeof v}`)
  return v
}
const str = (v: Value): string | null => (v === null || v === undefined ? null : text(v))
const num = (v: Value): number | null => (v === null || v === undefined ? null : Number(v))
const json = <T>(schema: z.ZodType<T>, v: Value): T => schema.parse(JSON.parse(text(v)))
const Labels = z.array(z.string())
const Events = z.array(TimelineEvent)
const Pushes = z.array(Push)
const timelineOf = (r: Record<string, Value>): Timeline | null =>
  r.events_json === null
    ? null
    : {
        events: json(Events, r.events_json!),
        pushes: r.pushes_json === null ? null : json(Pushes, r.pushes_json!),
      }
const Files = z.array(ChangedFile)
const Runs = z.array(FailedRun)

/** SQL predicate: true when workflow run `r` belongs to PR thread `t`
 *  (matched by PR number, or by current head SHA when GitHub omits the PR
 *  number, as with fork PRs). */
const runOfPull = (r: string) => `(${r}.repo = t.repo AND (${r}.pull_number = t.number
  OR ${r}.pull_number IS NULL
    AND ${r}.head_sha = t.head_sha))`

/** SQL column: JSON array of workflows whose latest completed run on a PR failed. */
const FAILED_RUNS_JSON = `(SELECT json_group_array(json_object('name', r.name, 'url', r.url)
    ORDER BY r.name)
  FROM workflow_runs r
  WHERE t.kind = 'PullRequest' AND ${runOfPull("r")}
    AND r.conclusion IN (${list([...FAILED_CONCLUSIONS])})
    AND NOT EXISTS (SELECT 1 FROM workflow_runs n WHERE n.name = r.name AND ${runOfPull("n")}
      AND (n.created_at, n.id) > (r.created_at, r.id))) AS failed_runs_json`

/** SQL predicate: true when sighting `s` is its notification's newest in time order. */
const newestOf = (s: string) => `${s}.id = (SELECT id FROM sightings
  WHERE notification_id = ${s}.notification_id ORDER BY updated_at DESC, id DESC LIMIT 1)`

/** SQL predicate: true when sighting `n` in thread `t` can be unsubscribed
 *  (excludes releases and `ci_activity` runs, which have no thread subscription). */
const unsubscribable = (n: string) =>
  `(t.kind IS NOT 'Release' AND ${n}.reason IS NOT 'ci_activity')`

/** Common SELECT columns for ThreadRow queries. */
const ROW_COLUMNS = `t.id, t.repo, t.kind, t.number, t.title, t.url, s.reason, ts.shown_at,
  ts.arrived_sighting_id, t.head_sha, t.state, t.author, t.created_at, t.labels_json, t.size_json, ts.unsubscribed,
  ${FAILED_RUNS_JSON}, EXISTS (SELECT 1 FROM sightings n WHERE n.thread_id = t.id
    AND ${newestOf("n")} AND ${unsubscribable("n")}) AS unsubscribable`

const THREADS = "threads t JOIN thread_state ts ON ts.thread_id = t.id"

/** JOIN condition for thread `t`'s latest done action (`a`) when out of the inbox. */
const LATEST_DONE = `actions a ON ts.inbox = 0
  AND a.id = (SELECT max(id) FROM actions WHERE thread_id = t.id AND kind = 'done')`

/** SELECT columns for a thread's latest done, including whether the user
 *  unsubscribed after that sighting arrived. */
const DONE_COLUMNS = `a.id AS done_id, a.at AS done_at, a.actor AS done_actor,
  a.why AS done_why, EXISTS (SELECT 1 FROM actions u
    WHERE u.thread_id = a.thread_id AND u.kind = 'unsubscribe'
      AND u.at >= (SELECT polled_at FROM sightings WHERE id = a.sighting_id))
    AS done_unsubscribed`

const doneOf = (r: Record<string, SQLOutputValue>): Done => ({
  actionId: Number(r.done_id),
  at: text(r.done_at),
  actor: Actor.parse(r.done_actor),
  unsubscribed: r.done_unsubscribed === 1,
  why: WhyJson.nullable().parse(r.done_why),
})

function rowOf(r: Record<string, SQLOutputValue>, revision: number): ThreadRow {
  return {
    id: Number(r.id),
    revision,
    repo: text(r.repo),
    kind: text(r.kind),
    number: num(r.number),
    title: text(r.title),
    url: text(r.url),
    reason: text(r.reason),
    updatedAt: text(r.shown_at),
    arrived: Number(r.arrived_sighting_id),
    headSha: str(r.head_sha),
    state: ThreadState.nullable().parse(r.state),
    author: str(r.author),
    createdAt: str(r.created_at),
    labels: json(Labels, r.labels_json),
    size: r.size_json ? json(ThreadSize, r.size_json) : null,
    unsubscribed: r.unsubscribed === 1,
    unsubscribable: r.unsubscribable === 1,
    failedRuns: json(Runs, r.failed_runs_json),
  }
}

export class Store {
  /** Mode the database was created in (refuses to open in any other mode). */
  readonly mode: Mode
  #db: DatabaseSync
  /** Baseline thread revision set at open time so open pages refetch after a
   *  restart. Revisions track subject/timeline edits without a new sighting;
   *  seen reports never advance them. */
  readonly #firstRevision = Date.now()
  #revisions = new Map<number, number>()
  #revisionOf(id: number) {
    return this.#revisions.get(id) ?? this.#firstRevision
  }
  #revised(id: number) {
    this.#revisions.set(id, this.#revisionOf(id) + 1)
  }
  #lock: DatabaseSync | null = null

  constructor(path: string, mode: Mode) {
    this.mode = mode
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true })
      // Hold an exclusive lock on a sibling file so only one process uses this
      // database at a time. The OS releases it if the process dies.
      this.#lock = new DatabaseSync(`${path}.lock`)
      try {
        this.#lock.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT")
      } catch (e) {
        this.#lock.close()
        throw new Error(`${path} is in use by another sema process (${errorMessage(e)})`)
      }
    }
    this.#db = new DatabaseSync(path)
    this.#db.exec("PRAGMA foreign_keys = ON")
    this.#db.exec("PRAGMA journal_mode = WAL")
    const version = Number(this.#db.prepare("PRAGMA user_version").get()?.user_version)
    const moveAside = "Move the file aside to start with a new database."
    if (version === 0) {
      this.#tx(() => {
        this.#db.exec(`${TABLES} PRAGMA user_version = ${SCHEMA_VERSION};`)
        this.setMeta("mode", mode)
      })
    } else if (version !== SCHEMA_VERSION) {
      const steps = Array.from(
        { length: SCHEMA_VERSION - version },
        (_, i) => MIGRATIONS[version + i],
      )
      if (version > SCHEMA_VERSION || !steps.every(Boolean)) {
        throw new Error(
          `${path} has schema ${version}, and this sema uses schema ${SCHEMA_VERSION}. ${moveAside}`,
        )
      }
      // Back up the pre-migration database for rollbacks.
      const copy = `${path}.v${version}`
      rmSync(copy, { force: true })
      this.#db.prepare("VACUUM INTO ?").run(copy)
      this.#tx(() => {
        this.#db.exec(`${steps.join("")} PRAGMA user_version = ${SCHEMA_VERSION};`)
        for (const r of this.#db.prepare("SELECT DISTINCT thread_id FROM sightings").all())
          this.#refresh(Number(r.thread_id))
      })
    }
    const created = this.meta("mode")
    if (created === null) throw new Error(`${path} has no recorded mode. ${moveAside}`)
    if (created !== mode) {
      throw new Error(
        `${path} was created in ${created} mode, and this sema runs in ${mode} mode. Use another database file for ${mode} mode.`,
      )
    }
  }

  #tx<T>(f: () => T): T {
    this.#db.exec("BEGIN")
    try {
      const result = f()
      this.#db.exec("COMMIT")
      return result
    } catch (e) {
      this.#db.exec("ROLLBACK")
      throw e
    }
  }

  /** Derive a thread's rule facts and `thread_state` row from its sightings and actions. */
  #derive(threadId: number) {
    const sightings = this.#db
      .prepare(
        `SELECT id, notification_id, updated_at, found, ${addsNothing("s")} AS adds_nothing,
           ${addressed("s")} AS addressed
         FROM sightings s WHERE thread_id = ? ORDER BY updated_at, id`,
      )
      .all(threadId)
    const dones = this.#db
      .prepare(
        `SELECT a.actor, s.notification_id, s.updated_at FROM actions a
         JOIN sightings s ON s.id = a.sighting_id
         WHERE a.thread_id = ? AND a.kind = 'done' ORDER BY s.updated_at, a.id`,
      )
      .all(threadId)
    const doneThrough = new Map(dones.map((a) => [a.notification_id, text(a.updated_at)]))
    const added = sightings.filter((n) => !n.adds_nothing)
    const unresolved = added.filter(
      (n) => text(n.updated_at) > (doneThrough.get(n.notification_id) ?? ""),
    )
    // Prefer the newest non-own sighting (from unresolved sightings if in the inbox).
    const candidates = unresolved.length ? unresolved : added
    const shown = candidates.findLast((n) => n.found !== "own") ?? candidates.at(-1)!
    const newest = sightings.at(-1)!
    const others = unresolved.filter((n) => n.found !== "own")
    const lastOf = (ns: typeof sightings) =>
      ns.length ? Math.max(...ns.map((n) => Number(n.id))) : null
    const userClear = dones.findLast((a) => ClearActor.safeParse(a.actor).success)
    const unsubscribed = this.#db
      .prepare("SELECT 1 FROM actions WHERE thread_id = ? AND kind = 'unsubscribe'")
      .get(threadId)
    return {
      /** What rules need to know about all unresolved sightings. */
      facts: {
        sole: unresolved.length === 1,
        addressedAt: str(unresolved.findLast((n) => n.addressed)?.updated_at),
      },
      /** Row for thread_state (excluding generated columns). */
      state: {
        thread_id: threadId,
        shown_sighting_id: Number(shown.id),
        shown_at: text(shown.updated_at),
        newest_sighting_id: Number(newest.id),
        newest_at: text(newest.updated_at),
        arrived_sighting_id: lastOf(sightings)!,
        judged_sighting_id: unresolved.length ? Number(unresolved.at(-1)!.id) : null,
        activity_sighting_id: lastOf(others.length ? others : unresolved),
        unsubscribed: unsubscribed ? 1 : 0,
        cleared_through: str(userClear?.updated_at),
        cleared_by: str(userClear?.actor),
      },
    }
  }

  /** Recompute and write a thread's `thread_state` row. */
  #refresh(threadId: number) {
    const d = this.#derive(threadId)
    const row = d.state
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO thread_state (${Object.keys(row)})
         VALUES (${Object.keys(row).map(() => "?")})`,
      )
      .run(...Object.values(row))
    return d
  }

  /** Audit stored-state invariants across all threads (tests only). Returns descriptions of any violations. */
  check(): string[] {
    const all = (sql: string) => this.#db.prepare(sql).all()
    const problems = all("PRAGMA foreign_key_check").map(
      (r) => `foreign key broken: ${JSON.stringify(r)}`,
    )
    const each = (sql: string, problem: (r: Record<string, SQLOutputValue>) => string) =>
      problems.push(...all(sql).map(problem))
    each(
      "SELECT id FROM threads t WHERE NOT EXISTS (SELECT 1 FROM sightings WHERE thread_id = t.id)",
      (r) => `thread ${r.id} has no sighting`,
    )
    each(
      `SELECT a.id FROM actions a JOIN threads t ON t.id = a.thread_id
         JOIN sightings n ON n.id = a.sighting_id
       WHERE a.kind = 'unsubscribe' AND NOT ${unsubscribable("n")}`,
      (r) => `action ${r.id} unsubscribes from a notification that has no subscription`,
    )
    // Notification-keyed threads only contain sightings for that notification ID,
    // and any with a ci_activity sighting must have kind = 'CheckSuite'. Schema 14
    // could also key an issue or PR this way if an earlier thread held its number.
    each(
      `SELECT t.id, t.subject_key FROM threads t WHERE NOT CASE
         WHEN t.subject_key LIKE 'notification/%' THEN NOT EXISTS (
           SELECT 1 FROM sightings s WHERE s.thread_id = t.id
             AND (s.notification_id != substr(t.subject_key, 14)
               OR s.reason = 'ci_activity' AND t.kind != 'CheckSuite'))
         WHEN t.subject_key LIKE '%/actions?%' THEN t.kind = 'CheckSuite' AND t.number IS NULL
         WHEN t.subject_key LIKE '%/releases/%' THEN t.kind = 'Release'
         ELSE t.kind IN ('Issue', 'PullRequest')
           AND substr(t.subject_key, instr(t.subject_key, '#') + 1) = CAST(t.number AS TEXT)
       END`,
      (r) => `thread ${r.id}'s kind or number doesn't fit its subject ${r.subject_key}`,
    )
    each(
      `SELECT t.id FROM threads t JOIN sightings s ON s.id = (SELECT id FROM sightings
         WHERE thread_id = t.id ORDER BY updated_at, id LIMIT 1)
       WHERE ${addsNothing("s")}`,
      (r) => `thread ${r.id}'s first sighting adds nothing`,
    )
    for (const r of all("SELECT id FROM threads")) {
      const id = Number(r.id)
      const { state } = this.#derive(id)
      const columns = Object.keys(state)
      const [was, is] = [
        this.#db.prepare(`SELECT ${columns} FROM thread_state WHERE thread_id = ?`).get(id),
        state,
      ].map((s) => JSON.stringify(s))
      if (was !== is)
        problems.push(`thread ${id}'s stored state ${was} differs from the derived ${is}`)
    }
    return problems
  }

  /** True if `arrived` exists on `threadId` and every sighting that has arrived since is
   *  own or adds nothing, without newly addressing the user. Such sightings (e.g., after a
   *  merge) don't invalidate the user's pending action. Rules never act on a decision from
   *  an earlier sync, so nothing arrives between their decision and its done. */
  unchanged(threadId: number, arrived: number): boolean {
    const newer = this.#db
      .prepare(
        `SELECT
           EXISTS (SELECT 1 FROM sightings WHERE id = ?2 AND thread_id = ?1) AS known,
           EXISTS (SELECT 1 FROM sightings s WHERE thread_id = ?1 AND id > ?2
             AND (${addressed("s")}
               OR found IS NOT 'own' AND NOT ${addsNothing("s")})) AS newer`,
      )
      .get(threadId, arrived)
    return newer?.known === 1 && newer.newer === 0
  }

  meta(key: string): string | null {
    const row = this.#db.prepare("SELECT value FROM meta WHERE key = ?").get(key)
    return str(row?.value)
  }

  setMeta(key: string, value: string | null) {
    this.#db
      .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
      .run(key, value)
  }

  /** Sighting immediately before `updatedAt` in time order, or null if none. */
  previousSighting(threadId: number | null, updatedAt: string): PreviousSighting | null {
    const row = this.#db
      .prepare(
        `SELECT updated_at, polled_at, head_sha FROM sightings
         WHERE thread_id = ? AND updated_at < ? ORDER BY updated_at DESC, id DESC LIMIT 1`,
      )
      .get(threadId, updatedAt)
    return row
      ? {
          updatedAt: text(row.updated_at),
          polledAt: text(row.polled_at),
          headSha: str(row.head_sha),
        }
      : null
  }

  /** Latest comment URL among sightings for `threadId` at `updatedAt`, or null. */
  latestCommentUrl(threadId: number, updatedAt: string): string | null {
    const row = this.#db
      .prepare(
        `SELECT latest_comment_url FROM sightings WHERE thread_id = ? AND updated_at = ?
           AND latest_comment_url IS NOT NULL
         ORDER BY id DESC LIMIT 1`,
      )
      .get(threadId, updatedAt)
    return str(row?.latest_comment_url)
  }

  /** Map each GitHub notification ID to its newest sighting timestamp (all threads or one). */
  notificationsAt(threadId: number | null = null): Map<string, string> {
    const rows = this.#db
      .prepare(
        `SELECT notification_id, max(updated_at) AS at FROM sightings
         WHERE ?1 IS NULL OR thread_id = ?1 GROUP BY 1`,
      )
      .all(threadId)
    return new Map(rows.map((r) => [text(r.notification_id), text(r.at)]))
  }

  /** Look up a thread ID by notification ID, falling back to `key` (see subjectKey). */
  threadOf(notification: string, key: string | null = null): number | null {
    const row = this.#db
      .prepare(
        `SELECT coalesce((SELECT thread_id FROM sightings WHERE notification_id = ? LIMIT 1),
           (SELECT id FROM threads WHERE subject_key = ?)) AS id`,
      )
      .get(notification, key)
    return num(row?.id)
  }

  /** Record a fetched sighting (creating its thread if needed), update subject
   *  fields unless a newer sighting exists, and persist any timeline or files.
   *  Returns the thread ID and the new sighting ID (or null if duplicate). */
  record(
    n: ThreadNotification,
    fetched: FetchedSighting,
    key = subjectKey(n),
  ): { id: number; sighting: number | null } {
    const { updatedAt } = n
    return this.#tx(() => {
      // Subject columns are populated by #writeSubject below.
      const id =
        this.threadOf(n.id, key) ??
        Number(
          this.#db
            .prepare(
              `INSERT INTO threads (subject_key, repo, kind, url, title, labels_json)
               VALUES (?, '', '', '', '', '[]') RETURNING id`,
            )
            .get(key)!.id,
        )
      this.#writeSubject(id, fetched, n.privateRepo, updatedAt)
      if (fetched.timeline) this.saveTimeline(id, updatedAt, fetched.timeline)
      if (fetched.files !== undefined) this.saveFiles(id, fetched.headSha, fetched.files)

      const { changes, lastInsertRowid } = this.#db
        .prepare(
          `INSERT INTO sightings (thread_id, notification_id, updated_at, polled_at, reason,
             latest_comment_url, found, head_sha)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        )
        .run(
          id,
          n.id,
          updatedAt,
          new Date().toISOString(),
          n.reason,
          latestCommentOf(n),
          fetched.found,
          fetched.headSha,
        )

      this.#refresh(id)
      return { id, sighting: changes > 0 ? Number(lastInsertRowid) : null }
    })
  }

  /** Update subject metadata without recording a sighting (e.g., for PRs
   *  polled directly by RunOnlyPulls). Returns true if any column changed. */
  saveSubject(threadId: number, s: ThreadSubject): boolean {
    const row = this.#db.prepare("SELECT * FROM threads WHERE id = ?")
    return this.#tx(() => {
      const before = JSON.stringify(row.get(threadId))
      this.#writeSubject(threadId, s, null)
      if (JSON.stringify(row.get(threadId)) === before) return false
      this.#revised(threadId)
      return true
    })
  }

  /** Update subject columns on a thread. When `at` is given, skips the update
   *  if a sighting with a later updated_at already exists. */
  #writeSubject(
    id: number,
    s: ThreadSubject,
    privateRepo: boolean | null,
    at: string | null = null,
  ) {
    this.#db
      .prepare(
        `UPDATE threads SET
           repo = ?2,
           private_repo = coalesce(?3, private_repo),
           kind = ?4,
           number = coalesce(number, ?5),
           url = ?6,
           title = ?7,
           state = ?8,
           author = coalesce(?9, author),
           labels_json = ?10,
           size_json = ?11,
           body = ?12,
           body_html = ?13,
           comment_json = ?14,
           created_at = coalesce(?16, created_at), head_sha = ?17
         WHERE id = ?1 AND (?15 IS NULL
           OR NOT EXISTS (SELECT 1 FROM sightings WHERE thread_id = ?1 AND updated_at > ?15))`,
      )
      .run(
        id,
        s.repo,
        privateRepo === null ? null : Number(privateRepo),
        s.kind,
        s.number,
        s.url,
        s.title,
        s.state,
        s.author,
        JSON.stringify(s.labels),
        s.size ? JSON.stringify(s.size) : null,
        s.body,
        s.bodyHtml,
        s.comment ? JSON.stringify(s.comment) : null,
        at,
        s.createdAt,
        s.headSha,
      )
  }

  /** Return unsent `(notification, kind)` pairs at each notification's newest
   *  sighting, ordered by notification then kind. Skips non-unsubscribable
   *  notifications for `unsubscribe`. */
  pending(
    threadId: number,
    kinds: readonly ActionKind[],
  ): { notification: string; kind: ActionKind }[] {
    return this.#db
      .prepare(
        `SELECT n.notification_id, k.value AS kind
         FROM threads t JOIN sightings n ON n.thread_id = t.id, json_each(?2) k
         WHERE t.id = ?1 AND ${newestOf("n")}
           AND (k.value IS NOT 'unsubscribe' OR ${unsubscribable("n")})
           AND NOT EXISTS (SELECT 1 FROM actions a WHERE a.kind = k.value AND a.sighting_id = n.id)
         ORDER BY (SELECT min(id) FROM sightings WHERE notification_id = n.notification_id),
           k.key`,
      )
      .all(threadId, JSON.stringify(kinds))
      .map((r) => ({
        notification: text(r.notification_id),
        kind: ActionKind.parse(r.kind),
      }))
  }

  /** Record an accepted (or simulated) action for `notifications` (defaulting
   *  to pending ones) at each notification's newest sighting. Returns false
   *  without writing if the thread changed since `a.arrived`. */
  write(a: NewAction, notifications?: readonly string[]): boolean {
    const kind = a.actor === "user" ? a.kind : "done"
    return this.#tx(() => {
      if (!this.unchanged(a.id, a.arrived)) return false
      const put = this.#db.prepare(
        `INSERT INTO actions (thread_id, sighting_id, at, actor, kind, why)
         VALUES (?1, (SELECT id FROM sightings s WHERE thread_id = ?1 AND notification_id = ?2
             AND ${newestOf("s")}), ?3, ?4, ?5, ?6)`,
      )
      const at = new Date().toISOString()
      const why = a.actor === "user" ? null : JSON.stringify(a.why)
      const ids = notifications ?? this.pending(a.id, [kind]).map((p) => p.notification)
      for (const id of ids) put.run(a.id, id, at, a.actor, kind, why)
      this.#refresh(a.id)
      return true
    })
  }

  /** Sync stored repo names from the unfiltered listing so transfers or renames
   *  into `skipRepos` update `threads.repo` before pending sends check it. */
  setListedRepos(listed: readonly ThreadNotification[]) {
    const stmt = this.#db.prepare(
      `UPDATE threads SET repo = ?1
       WHERE id = (SELECT thread_id FROM sightings WHERE notification_id = ?2 LIMIT 1)
         AND repo != ?1`,
    )
    this.#tx(() => {
      for (const n of listed) stmt.run(n.repo, n.id)
    })
  }

  /** Inbox threads newest activity first, with whether each has been opened
   *  since its latest non-own activity arrived (own non-addressing sightings
   *  also count as opened). */
  inboxRows(): (ThreadRow & { opened: boolean })[] {
    return this.#db
      .prepare(
        `SELECT ${ROW_COLUMNS}, EXISTS (SELECT 1 FROM thread_opens o
             WHERE o.thread_id = t.id AND o.sighting_id >= ts.activity_sighting_id)
           OR (s.found IS 'own' AND NOT ${addressed("s")}) AS opened
         FROM ${THREADS} JOIN sightings s ON s.id = ts.shown_sighting_id
         WHERE ts.inbox = 1
         ORDER BY ts.shown_at DESC, t.id`,
      )
      .all()
      .map((r) => ({ ...rowOf(r, this.#revisionOf(Number(r.id))), opened: r.opened === 1 }))
  }

  /** Inbox PR IDs with only `ci_activity` sightings unresolved. GitHub doesn't update
   *  those notifications when the PR changes (e.g., on merge or push). It may update the
   *  PR's own notification, but not if that was marked done on GitHub before the next sync. */
  runOnlyPulls(): number[] {
    return this.#db
      .prepare(
        `SELECT t.id FROM ${THREADS}
         WHERE ts.inbox = 1 AND t.kind = 'PullRequest' AND t.number IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM sightings s
             WHERE s.thread_id = t.id AND s.reason IS NOT 'ci_activity' AND NOT ${addsNothing("s")}
               AND NOT EXISTS (SELECT 1 FROM actions a JOIN sightings d ON d.id = a.sighting_id
                 WHERE a.kind = 'done' AND d.notification_id = s.notification_id
                   AND d.updated_at >= s.updated_at))
         ORDER BY t.id`,
      )
      .all()
      .map((r) => Number(r.id))
  }

  /** Paginated done threads, newest done first, before action ID `before`. */
  doneRows(before: number | null, limit: number): { rows: DoneRow[]; more: boolean } {
    const rows = this.#db
      .prepare(
        `SELECT ${ROW_COLUMNS}, ${DONE_COLUMNS}
         FROM ${THREADS} JOIN sightings s ON s.id = ts.shown_sighting_id JOIN ${LATEST_DONE}
         WHERE ?1 IS NULL OR a.id < ?1
         ORDER BY a.id DESC LIMIT ?2`,
      )
      .all(before, limit + 1)
      .map((r) => ({ ...rowOf(r, this.#revisionOf(Number(r.id))), done: doneOf(r) }))
    return { rows: rows.slice(0, limit), more: rows.length > limit }
  }

  threadData(threadId: number): StoredThread | null {
    const r = this.#db
      .prepare(
        `SELECT ${ROW_COLUMNS}, ts.inbox, t.body, t.body_html, t.comment_json,
           t.private_repo, ts.newest_at, ts.cleared_through, ts.cleared_by, ${DONE_COLUMNS},
           EXISTS (SELECT 1 FROM thread_opens WHERE thread_id = t.id) AS visited,
           s.reason = 'mention' AND ${addressed("s")} AS mentioned
         FROM ${THREADS} JOIN sightings s ON s.id = ts.shown_sighting_id
           LEFT JOIN ${LATEST_DONE}
         WHERE t.id = ?`,
      )
      .get(threadId)
    if (!r) return null
    return {
      detail: {
        ...rowOf(r, this.#revisionOf(Number(r.id))),
        inbox: r.inbox === 1,
        done: r.done_id === null ? null : doneOf(r),
        body: str(r.body),
        bodyHtml: str(r.body_html),
        comment: r.comment_json ? json(ThreadComment, r.comment_json) : null,
      },
      visited: r.visited === 1,
      mentioned: r.mentioned === 1,
      privateRepo: r.private_repo === null ? null : r.private_repo === 1,
      newestUpdatedAt: text(r.newest_at),
      clearedSince: str(r.cleared_through),
      clearedActor: ClearActor.nullable().parse(r.cleared_by),
    }
  }

  hasThread(threadId: number): boolean {
    return !!this.#db.prepare("SELECT 1 FROM threads WHERE id = ?").get(threadId)
  }

  /** Stored timeline for `threadId` if at least as fresh as `minUpdatedAt`. */
  timeline(threadId: number, minUpdatedAt: string): Timeline | null {
    const row = this.#db
      .prepare("SELECT * FROM timelines WHERE thread_id = ? AND updated_at >= ?")
      .get(threadId, minUpdatedAt)
    return row ? timelineOf(row) : null
  }

  /** Persist a timeline snapshot through `updatedAt` (ignores older snapshots). Unknown
   *  pushes leave the stored ones in place. */
  saveTimeline(threadId: number, updatedAt: string, { events, pushes }: Timeline) {
    const result = this.#db
      .prepare(
        `INSERT INTO timelines (thread_id, updated_at, events_json, pushes_json)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET
           updated_at = excluded.updated_at,
           events_json = excluded.events_json,
           pushes_json = coalesce(excluded.pushes_json, timelines.pushes_json)
         WHERE excluded.updated_at > timelines.updated_at OR
           (excluded.updated_at = timelines.updated_at AND
             (excluded.events_json != timelines.events_json OR
               excluded.pushes_json IS NOT NULL AND
               excluded.pushes_json IS NOT timelines.pushes_json))`,
      )
      .run(threadId, updatedAt, JSON.stringify(events), pushes && JSON.stringify(pushes))
    if (result.changes) this.#revised(threadId)
  }

  /** Cached PR changed files at `headSha`: list, null (GitHub had no list), or undefined (cache miss). */
  files(threadId: number, headSha: string | null): ChangedFile[] | null | undefined {
    const row = this.#db
      .prepare("SELECT files_json FROM pull_files WHERE thread_id = ? AND head_sha IS ?")
      .get(threadId, headSha)
    if (!row) return undefined
    return row.files_json === null ? null : json(Files, row.files_json)
  }

  saveFiles(threadId: number, headSha: string | null, files: ChangedFile[] | null) {
    this.#db
      .prepare(
        `INSERT INTO pull_files (thread_id, head_sha, files_json) VALUES (?, ?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET
           head_sha = excluded.head_sha,
           files_json = excluded.files_json`,
      )
      .run(threadId, headSha, files && JSON.stringify(files))
  }

  /** Upsert completed workflow runs for `repo` and prune runs older than
   *  RUN_DAYS unless linked to an inbox PR. */
  saveRuns(repo: string, runs: readonly WorkflowRun[]) {
    const put = this.#db.prepare(
      `INSERT OR REPLACE INTO workflow_runs (id, repo, head_sha, name, title, branch, event,
         pull_number, conclusion, attempt, url, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    this.#tx(() => {
      for (const r of runs) {
        put.run(
          r.id,
          repo,
          r.headSha,
          r.name,
          r.title,
          r.branch,
          r.event,
          r.pullNumber,
          r.conclusion,
          r.attempt,
          r.url,
          r.createdAt,
          r.updatedAt,
        )
      }
      this.#db
        .prepare(
          `DELETE FROM workflow_runs AS r WHERE r.repo = ? AND r.updated_at < ?
             AND NOT EXISTS (SELECT 1 FROM ${THREADS}
               WHERE ts.inbox = 1 AND t.kind = 'PullRequest' AND ${runOfPull("r")})`,
        )
        .run(repo, new Date(Date.now() - RUN_DAYS * 86_400_000).toISOString())
    })
  }

  /** Latest failed run of `workflow` on `branch` within `withinMs` before `at`, or null. */
  failedRunAt(
    repo: string,
    workflow: string,
    branch: string,
    at: string,
    withinMs: number,
  ): WorkflowRun | null {
    const r = this.#db
      .prepare(
        `SELECT * FROM workflow_runs WHERE repo = ? AND name = ? AND branch = ?
           AND conclusion IN (${list([...FAILED_CONCLUSIONS])})
           AND updated_at <= ? AND updated_at >= ?
         ORDER BY updated_at DESC, id DESC LIMIT 1`,
      )
      .get(repo, workflow, branch, at, new Date(Date.parse(at) - withinMs).toISOString())
    return r
      ? {
          id: Number(r.id),
          name: text(r.name),
          title: text(r.title),
          event: text(r.event),
          branch: str(r.branch),
          headSha: text(r.head_sha),
          pullNumber: num(r.pull_number),
          conclusion: text(r.conclusion),
          attempt: Number(r.attempt),
          url: text(r.url),
          createdAt: text(r.created_at),
          updatedAt: text(r.updated_at),
        }
      : null
  }

  /** Find an open or draft PR in `repo` matching `sha` at its current head or
   *  any prior sighting (a run can fail after a newer push). Prefers current
   *  head, then newest sighting. */
  pullAt(repo: string, sha: string): number | null {
    const r = this.#db
      .prepare(
        `SELECT t.number FROM ${THREADS}
         WHERE t.repo = ?1 AND t.kind = 'PullRequest' AND t.number IS NOT NULL
           AND t.state IN ('open', 'draft') AND (t.head_sha = ?2 OR EXISTS (
             SELECT 1 FROM sightings s WHERE s.thread_id = t.id AND s.head_sha = ?2))
         ORDER BY t.head_sha IS ?2 DESC, ts.newest_at DESC LIMIT 1`,
      )
      .get(repo, sha)
    return num(r?.number)
  }

  /** Return rule inputs for each inbox thread, including its stored timeline if fresh. */
  judged(): Judged[] {
    return this.#db
      .prepare(
        `SELECT t.id, t.repo, t.kind, t.number, t.title, t.author, t.created_at,
           t.state, t.body, ts.cleared_through, ts.unsubscribed, ts.arrived_sighting_id, ts.newest_at,
           s.id AS sighting, s.notification_id, s.reason, s.updated_at,
           s.latest_comment_url, t.head_sha,
           ${addressed("s")} AS addressed,
           tl.events_json, tl.pushes_json
         FROM ${THREADS}
           JOIN sightings s ON s.id = ts.judged_sighting_id
           LEFT JOIN timelines tl ON tl.thread_id = t.id AND tl.updated_at >= s.updated_at
         ORDER BY ts.shown_at DESC, t.id`,
      )
      .all()
      .map((r) => ({
        id: Number(r.id),
        sighting: Number(r.sighting),
        notification: text(r.notification_id),
        repo: text(r.repo),
        kind: text(r.kind),
        number: num(r.number),
        title: text(r.title),
        author: str(r.author),
        createdAt: str(r.created_at),
        state: ThreadState.nullable().parse(r.state),
        body: str(r.body),
        cleared: r.cleared_through !== null,
        reason: text(r.reason),
        updatedAt: text(r.updated_at),
        latestCommentUrl: str(r.latest_comment_url),
        headSha: str(r.head_sha),
        ...this.#derive(Number(r.id)).facts,
        addressed: r.addressed === 1,
        unsubscribed: r.unsubscribed === 1,
        arrived: Number(r.arrived_sighting_id),
        newestAt: text(r.newest_at),
        timeline: timelineOf(r),
      }))
  }

  /** Record a thread open at `arrived` (monotonically) and mark `keys` seen.
   *  Returns whether anything changed, or null if the thread or sighting is unknown. */
  markSeen(threadId: number, arrived: number, keys: string[]): boolean | null {
    return this.#tx(() => {
      const sighting = this.#db
        .prepare("SELECT 1 FROM sightings WHERE id = ? AND thread_id = ?")
        .get(arrived, threadId)
      if (!sighting) return null
      const now = new Date().toISOString()
      const open = this.#db.prepare(
        `INSERT INTO thread_opens (thread_id, sighting_id, opened_at) VALUES (?1, ?2, ?3)
         ON CONFLICT (thread_id) DO UPDATE SET
           sighting_id = excluded.sighting_id,
           opened_at = excluded.opened_at
         WHERE excluded.sighting_id > thread_opens.sighting_id`,
      )
      const put = this.#db.prepare(
        `INSERT INTO seen_items (thread_id, item_key, seen_at)
         VALUES (?, ?, ?) ON CONFLICT (thread_id, item_key) DO NOTHING`,
      )
      let changes = Number(open.run(threadId, arrived, now).changes)
      for (const key of keys) changes += Number(put.run(threadId, key, now).changes)
      return changes > 0
    })
  }

  seenKeys(threadId: number): Set<string> {
    const rows = this.#db
      .prepare("SELECT item_key FROM seen_items WHERE thread_id = ?")
      .all(threadId)
    return new Set(rows.map((r) => text(r.item_key)))
  }

  /** Latest arrived sighting ID at `updatedAt` (for inspection and tests). */
  sightingAt(threadId: number, updatedAt: string): number | null {
    const row = this.#db
      .prepare("SELECT max(id) AS id FROM sightings WHERE thread_id = ? AND updated_at = ?")
      .get(threadId, updatedAt)
    return num(row?.id)
  }

  /** All actions on a thread, oldest first (for inspection and tests). */
  actionsFor(threadId: number): Action[] {
    return this.#db
      .prepare(
        `SELECT id, thread_id AS threadId, sighting_id AS sightingId, at, actor, kind, why
         FROM actions WHERE thread_id = ? ORDER BY id`,
      )
      .all(threadId)
      .map((r) => Action.parse(r))
  }

  close() {
    this.#db.close()
    this.#lock?.close()
  }
}
