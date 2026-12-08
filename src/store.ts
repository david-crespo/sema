// SQLite store (node:sqlite) for sema.
//
// A thread is about one subject (see subjectKey) and has an integer id of its
// own. Each listing of one of GitHub's notifications at a new updated_at is a
// sighting, and a notification's sightings are all in one thread, which is the
// notification's thread. An action is a request for one notification that
// GitHub accepted for the user or a rule (or, in a simulate database, one that
// would have been sent), and is never changed or deleted. Thread state (inbox
// membership, the sighting a row shows, and whether it is unsubscribed) is
// derived into thread_state by #refresh from the sightings and actions of all
// a thread's notifications, so threads has only the subject's fields from
// GitHub.
//
// Sightings have two orders. Their time order, by updated_at and then id, is
// when the activity happened on GitHub, and decides what a done covers and
// what a row shows. Their arrival order, by id, is when sema stored them, and
// decides whether anything is new since the page showed a thread or a rule
// decided on it.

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
  ClosedState,
  DIRECT_REASONS,
  FailedRun,
  OWN,
  ThreadComment,
  ThreadSize,
  ThreadState,
  TimelineEvent,
  UNADDRESSED_REASONS,
  UNSUBSCRIBED,
  Why,
  WhyJson,
  errorMessage,
  latestCommentOf,
  whyOf,
  type Done,
  type DoneRow,
  FAILED_CONCLUSIONS,
  type Mode,
  type NewsItem,
  type RuleActor,
  type RuleMatch,
  type ShownThread,
  type ThreadContent,
  type ThreadKind,
  type ThreadNotification,
  type ThreadRow,
  type WorkflowRun,
} from "./types.ts"

export const SCHEMA_VERSION = 17

/** A list of SQL string literals */
const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(", ")

/** Schema 7's table of the sighting each thread's page was last opened at */
const THREAD_OPENS_7 = `
  CREATE TABLE thread_opens (
    thread_id TEXT PRIMARY KEY REFERENCES threads (id),
    sighting_id INTEGER NOT NULL,
    opened_at TEXT NOT NULL,
    FOREIGN KEY (sighting_id, thread_id) REFERENCES sightings (id, thread_id)
  ) STRICT;
`

/** Schema 8's table of the files a pull request changes */
const PULL_FILES_8 = `
  CREATE TABLE pull_files (
    thread_id TEXT PRIMARY KEY REFERENCES threads (id),
    head_sha TEXT,
    files_json TEXT
  ) STRICT;
`

/** Schema 10's table of stored avatars, which schema 11 drops */
const AVATARS = `
  CREATE TABLE avatars (
    login TEXT PRIMARY KEY,
    fetched_at TEXT NOT NULL,
    content_type TEXT,
    image BLOB
  ) STRICT;
`

/** The threads column for whether the repo is private, null for a thread
 *  not listed since schema 12 added it */
const PRIVATE_REPO = "private_repo INTEGER CHECK (private_repo IN (0, 1))"

/** What sema found since a thread's previous sighting (see THREAD_TABLES) */
const FOUND = ["activity", "own", "changed", "same"] as const
export type Found = (typeof FOUND)[number]

/** The sightings column for what sema found. Schema 13 added it in place of
 *  the column `own`, which had only whether the user alone acted. */
const FOUND_COLUMN = `found TEXT CHECK (found IN (${list(FOUND)}))`

/** How long a workflow run stays stored after it ended, unless an inbox pull
 *  request has it */
const RUN_DAYS = 28

/** The threads column for when the subject was opened, or published for a
 *  release, added in schema 16. It is null for a subject with no such time,
 *  such as a failed run, and for one not fetched since schema 16. */
const CREATED_AT = "created_at TEXT"

/** The tables keyed by thread. Schema 14 rebuilt them when threads got ids of
 *  their own (see MIGRATIONS). */
const THREAD_TABLES = `
  -- What GitHub says about each thread's subject
  CREATE TABLE threads (
    id INTEGER PRIMARY KEY,
    -- What the thread is about (see subjectKey)
    subject_key TEXT NOT NULL UNIQUE,
    repo TEXT NOT NULL,
    ${PRIVATE_REPO},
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
    ${CREATED_AT}
  ) STRICT;
  -- Each listing of a notification at a new updated_at. A thread's sightings
  -- are those of its notifications. Their ids are in the order they arrived.
  CREATE TABLE sightings (
    id INTEGER PRIMARY KEY,
    thread_id INTEGER NOT NULL REFERENCES threads (id),
    -- GitHub's id for the notification
    notification_id TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    -- When the poller first saw the notification
    polled_at TEXT NOT NULL,
    reason TEXT NOT NULL,
    latest_comment_url TEXT,
    -- What sema found since the thread's previous sighting, judged from the
    -- items the thread page lists: 'activity' when someone other than the
    -- user has a new item, 'own' when only the user did anything new,
    -- 'changed' when nothing is new but a review thread was resolved, the
    -- text of an item or the opening post was edited, or an item is gone,
    -- 'same' when nothing the page lists differs, or null when sema couldn't
    -- judge the sighting (see foundSince)
    ${FOUND_COLUMN},
    -- A pull request's head commit when its subject was fetched; null for
    -- anything else and when the subject couldn't be fetched
    head_sha TEXT,
    UNIQUE (notification_id, updated_at),
    UNIQUE (id, thread_id)
  ) STRICT;
  CREATE INDEX sightings_thread ON sightings (thread_id, updated_at);
  CREATE TRIGGER sightings_one_thread BEFORE INSERT ON sightings
  WHEN EXISTS (SELECT 1 FROM sightings
    WHERE notification_id = NEW.notification_id AND thread_id != NEW.thread_id)
  BEGIN SELECT RAISE(ABORT, 'A notification is in one thread'); END;
  -- Derived from sightings + actions by Store.#refresh, which alone writes it
  CREATE TABLE thread_state (
    thread_id INTEGER PRIMARY KEY REFERENCES threads (id),
    -- The sighting a row shows and its time, and the newest sighting and its
    -- time, in time order. A row shows the newest sighting caused by someone
    -- else among those that add something (see addsNothing), so the shown
    -- sighting is older than the newest when the newest found only the
    -- user's own activity or adds nothing.
    shown_sighting_id INTEGER NOT NULL REFERENCES sightings (id),
    shown_at TEXT NOT NULL,
    newest_sighting_id INTEGER NOT NULL REFERENCES sightings (id),
    newest_at TEXT NOT NULL,
    -- The sighting that arrived last, which changes whenever one arrives
    arrived_sighting_id INTEGER NOT NULL REFERENCES sightings (id),
    -- The newest unresolved sighting, which the rules judge, or null when
    -- none is unresolved and the thread is out of the inbox
    judged_sighting_id INTEGER REFERENCES sightings (id),
    -- The last to arrive of the unresolved sightings caused by someone else,
    -- or of all of them when the user caused each. The row counts as opened
    -- once the page was opened at it or a later arrival.
    activity_sighting_id INTEGER REFERENCES sightings (id),
    inbox INTEGER NOT NULL GENERATED ALWAYS AS (judged_sighting_id IS NOT NULL) VIRTUAL,
    unsubscribed INTEGER NOT NULL CHECK (unsubscribed IN (0, 1)),
    -- Where the user last cleared the thread: the newest sighting that a done
    -- by the user or by a rule that clears for them covers, and its actor
    cleared_through TEXT,
    cleared_by TEXT CHECK (cleared_by IN (${list(ClearActor.options)}))
  ) STRICT;
  -- Requests that GitHub accepted, or that a simulate database would have
  -- sent, never changed or deleted. Each is for the notification of its
  -- sighting.
  CREATE TABLE actions (
    id INTEGER PRIMARY KEY,
    thread_id INTEGER NOT NULL,
    -- The sighting it was made for: its notification's newest when it was
    -- written
    sighting_id INTEGER NOT NULL,
    at TEXT NOT NULL,
    actor TEXT NOT NULL CHECK (actor IN (${list(Actor.options)})),
    kind TEXT NOT NULL CHECK (kind IN (${list(ActionKind.options)})),
    -- For a rule's done, why it acted (a Why as JSON)
    why TEXT,
    FOREIGN KEY (sighting_id, thread_id) REFERENCES sightings (id, thread_id),
    -- A rule only marks done, and says why; the user never has a why
    CHECK (iif(actor = 'user', why IS NULL, kind = 'done' AND why IS NOT NULL))
  ) STRICT;
  CREATE INDEX actions_thread ON actions (thread_id);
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
  -- The sighting that had arrived last when each thread's page was last
  -- opened (local only)
  CREATE TABLE thread_opens (
    thread_id INTEGER PRIMARY KEY REFERENCES threads (id),
    sighting_id INTEGER NOT NULL,
    opened_at TEXT NOT NULL,
    FOREIGN KEY (sighting_id, thread_id) REFERENCES sightings (id, thread_id)
  ) STRICT;
  CREATE TABLE timelines (
    thread_id INTEGER PRIMARY KEY REFERENCES threads (id),
    updated_at TEXT NOT NULL,
    events_json TEXT NOT NULL
  ) STRICT;
  -- The files a pull request changes at a head commit
  CREATE TABLE pull_files (
    thread_id INTEGER PRIMARY KEY REFERENCES threads (id),
    -- The head commit as the sightings have it, null when they have none
    head_sha TEXT,
    -- The files (ChangedFile list as JSON) in GitHub's order, or null when
    -- GitHub gives no list
    files_json TEXT
  ) STRICT;
`

const WORKFLOW_RUNS = `
  -- The completed workflow runs GitHub listed for each repo, as GitHub has
  -- them at the latest listing
  CREATE TABLE workflow_runs (
    id INTEGER PRIMARY KEY,
    repo TEXT NOT NULL,
    head_sha TEXT NOT NULL,
    -- The workflow's name, such as 'CI'
    name TEXT NOT NULL,
    title TEXT NOT NULL,
    branch TEXT,
    -- What started the run, such as 'pull_request' or 'push'
    event TEXT NOT NULL,
    -- The pull request in the repo that GitHub lists the run for, if any
    pull_number INTEGER,
    -- How it ended, such as 'success' or 'failure'
    conclusion TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    url TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX workflow_runs_pull ON workflow_runs (repo, pull_number);
  CREATE INDEX workflow_runs_head ON workflow_runs (repo, head_sha);
  CREATE INDEX workflow_runs_workflow ON workflow_runs (repo, name, branch, updated_at);
`

const TABLES = `
  ${THREAD_TABLES}
  ${WORKFLOW_RUNS}
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT) STRICT;
`

/** The tables schema 14 rebuilds, children first */
const REBUILT = [
  "actions",
  "thread_opens",
  "thread_state",
  "seen_items",
  "timelines",
  "pull_files",
  "sightings",
  "threads",
]

/** Schema 14's step: each thread gets its old row's rowid as its id, and its
 *  sightings the id the thread had as their notification's. Each thread's
 *  state is derived again after the steps (see Store). An issue or pull
 *  request is keyed `owner/repo#number` unless an earlier row has that key.
 *  Those that do, and all other threads, are keyed by their notification (see
 *  subjectKey). A release is too, since no subject URL is stored for it. */
const OWN_IDS = `
  DROP INDEX actions_thread;
  DROP TRIGGER actions_unchanged;
  DROP TRIGGER actions_kept;
  ${REBUILT.map((t) => `ALTER TABLE ${t} RENAME TO ${t}_13;`).join("\n")}
  ${THREAD_TABLES.replace(`,\n    ${CREATED_AT}`, "")}
  INSERT INTO threads SELECT t.rowid,
    iif(t.kind IN ('Issue', 'PullRequest') AND t.number IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM threads_13 o WHERE o.repo = t.repo AND o.number = t.number
          AND o.kind IN ('Issue', 'PullRequest') AND o.rowid < t.rowid),
      t.repo || '#' || t.number, 'notification/' || t.id),
    t.repo, t.private_repo, t.kind, t.number, t.url, t.title, t.state, t.author,
    t.labels_json, t.size_json, t.body, t.body_html, t.comment_json
    FROM threads_13 t;
  INSERT INTO sightings SELECT s.id, t.rowid, s.thread_id, s.updated_at, s.polled_at,
    s.reason, s.latest_comment_url, s.found, s.head_sha
    FROM sightings_13 s JOIN threads_13 t ON t.id = s.thread_id;
  INSERT INTO actions SELECT a.id, t.rowid, a.sighting_id, a.at, a.actor, a.kind, a.why
    FROM actions_13 a JOIN threads_13 t ON t.id = a.thread_id;
  ${Object.entries({
    seen_items: "item_key, x.seen_at",
    thread_opens: "sighting_id, x.opened_at",
    timelines: "updated_at, x.events_json",
    pull_files: "head_sha, x.files_json",
  })
    .map(
      ([table, rest]) => `INSERT INTO ${table} SELECT t.rowid, x.${rest}
    FROM ${table}_13 x JOIN threads_13 t ON t.id = x.thread_id;`,
    )
    .join("\n")}
  ${REBUILT.map((t) => `DROP TABLE ${t}_13;`).join("\n")}
`

/** The SQL that brings a database at each schema version to the next one */
const MIGRATIONS: Record<number, string> = {
  7: THREAD_OPENS_7,
  8: PULL_FILES_8,
  9: AVATARS,
  10: "DROP TABLE avatars;",
  11: `ALTER TABLE threads ADD COLUMN ${PRIVATE_REPO};`,
  12: `ALTER TABLE sightings ADD COLUMN ${FOUND_COLUMN};
    UPDATE sightings SET found = CASE own WHEN 1 THEN 'own' WHEN 0 THEN 'activity' END;
    ALTER TABLE sightings DROP COLUMN own;`,
  13: OWN_IDS,
  14: WORKFLOW_RUNS,
  15: `ALTER TABLE threads ADD COLUMN ${CREATED_AT};`,
  // A sighting with 'same' adds nothing since schema 17, which changes
  // only the state derived after the steps
  16: "/* addsNothing */",
}

/** Whether the sighting `s` (an SQL alias) newly addresses the user: its
 *  reason is a direct one, and its notification has no earlier sighting or
 *  one with another reason. GitHub repeats a direct reason on later
 *  notifications, so only a first one or a change to one means a new address,
 *  which may have no timeline event. A failed run's sighting (`ci_activity`)
 *  always addresses the user, since each is of a new failure. */
const addressed = (s: string) =>
  `(${s}.reason = 'ci_activity' OR ${s}.reason IN (${list([...DIRECT_REASONS])}) AND ${s}.reason IS NOT (
     SELECT p.reason FROM sightings p
     WHERE p.notification_id = ${s}.notification_id AND p.updated_at < ${s}.updated_at
     ORDER BY p.updated_at DESC LIMIT 1))`

/** Whether the sighting `s` (an SQL alias) adds nothing to its thread's
 *  state: sema found nothing new on the thread page ('changed' or 'same')
 *  and the sighting doesn't newly address the user, such as by an edit that
 *  mentions them. Such a sighting doesn't put the thread in the inbox or
 *  change the sighting its row shows, and the rules aren't run for it. A
 *  thread's first sighting always adds something. A sighting is stored as
 *  'same' only after sema found 'same' again at a later sync, in case the
 *  timeline lagged (see Inbox.#sameStands). */
const addsNothing = (s: string) =>
  `((${s}.found IS 'changed' OR ${s}.found IS 'same') AND NOT ${addressed(s)})`

/** Whether the merged rule has marked the thread `thread` (an SQL expression)
 *  done since someone else last acted on it: at or after its newest sighting
 *  that found more than the user's own activity and adds something (see
 *  addsNothing). The rule acts once per close, and a later close by the user
 *  follows someone else's activity, such as a reopen. */
const closeHandled = (thread: string) =>
  `EXISTS (SELECT 1 FROM actions a JOIN sightings s ON s.id = a.sighting_id
     WHERE a.thread_id = ${thread} AND a.actor = 'merged'
       AND s.updated_at >= coalesce((SELECT max(n.updated_at) FROM sightings n
         WHERE n.thread_id = ${thread} AND n.found IS NOT 'own' AND NOT ${addsNothing("n")}), ''))`

/** The key of a notification's subject, which decides its thread:
 *  - `owner/repo#123` for an issue or a pull request, which share numbers
 *  - `owner/repo/releases/456` for a release, by the release's id
 *  - `owner/repo/actions?workflow=CI&branch=main` for the failed `run` of a
 *    workflow run notification whose run is for no pull request, by its
 *    workflow and branch, URL-encoded
 *  - `notification/789` for anything else, by GitHub's id for the
 *    notification
 *
 *  The number or release id is parsed from the subject URL. A subject with
 *  no URL is keyed by its notification. */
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
  /** When the subject was opened, or published for a release, when known */
  createdAt: string | null
  labels: string[]
  size: ThreadSize | null
  body: string | null
  bodyHtml: string | null
  comment: ThreadComment | null
  /** A pull request's head commit, or null for anything else and when the
   *  subject couldn't be fetched */
  headSha: string | null
  /** New items since the previous sighting, or null when the timeline was
   *  unavailable or behind the notification */
  news: NewsItem[] | null
  /** What sema found since the previous sighting (see TABLES), or null when it
   *  couldn't judge the sighting */
  found: Found | null
  /** What the merged rule records, when the user closed the thread and nobody
   *  else acted since */
  closedOwn?: RuleMatch | null
  /** Whether someone else has a new item with text to read that the user
   *  read on GitHub (see foundSince). The own rule doesn't act then, since
   *  the user may reply again. */
  readText?: boolean
  /** The first filter rule that matches */
  filter?: RuleMatch | null
  events?: TimelineEvent[] | null
  /** A pull request's changed files at `headSha` (see Store.files), when
   *  fetched */
  files?: ChangedFile[] | null
}

/** A thread's content as GET /api/thread has it, without the timeline and
 *  the changed files */
export type ThreadDetail = Omit<
  ThreadContent,
  | "cleared"
  | "items"
  | "preview"
  | "files"
  | "canMerge"
  | "autoMerge"
  | "mergeMethods"
  | "autoMergeAllowed"
>

export interface StoredThread {
  detail: ThreadDetail
  /** Whether the repo is private, or null when unknown (see PRIVATE_REPO) */
  privateRepo: boolean | null
  /** The newest sighting, which may be newer than the one the row shows */
  newestUpdatedAt: string
  /** The newest sighting's head commit, for a pull request */
  headSha: string | null
  /** Where the user last cleared the thread */
  clearedSince: string | null
  clearedActor: ClearActor | null
}

/** The sighting of an inbox thread that the rules judge, for a filter sweep */
export interface FilterTarget {
  id: number
  sighting: number
  /** GitHub's id for the sighting's notification */
  notification: string
  repo: string
  kind: string
  number: number | null
  title: string
  author: string | null
  /** The opening body, or null when its subject was never fetched */
  body: string | null
  /** Whether the user has cleared the thread before */
  cleared: boolean
  reason: string
  updatedAt: string
  latestCommentUrl: string | null
  /** The sighting's head commit, for a pull request */
  headSha: string | null
  /** The stored timeline, when fresh for this sighting */
  events: TimelineEvent[] | null
}

/** A thread's sighting before a new one, as the own rule compares them */
export interface PreviousSighting {
  updatedAt: string
  /** When the poller first saw it, which is after its head was fetched */
  polledAt: string
  headSha: string | null
}

export interface TimelineTarget {
  id: number
  repo: string
  kind: string
  number: number
  updatedAt: string
}

/** A thread's id, or null for one not stored yet, and its repo and number
 *  when it has one */
export type ThreadRef = Pick<ThreadRow, "repo" | "number"> & { id: number | null }

/** A rule's done of the thread `id` that judged its `sighting`, decided
 *  when `arrived` was the thread's last sighting to arrive */
export interface RuleDone {
  actor: RuleActor
  id: number
  sighting: number
  arrived: number
  why: Why
}

/** What the threads table has from a fetched subject */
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
>

/** An action to write: a user's request, or a rule's done */
export type NewAction =
  | { actor: "user"; id: number; arrived: number; kind: ActionKind }
  | RuleDone

type Value = SQLOutputValue | undefined

/** A TEXT column's value */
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
const Files = z.array(ChangedFile)
const Runs = z.array(FailedRun)

/** Whether the run `r` (an SQL alias) is for the pull request of the thread
 *  `t`: GitHub lists it for the pull request, or for no pull request and it
 *  ran at the head commit of the thread's newest sighting, as a run for a
 *  fork's pull request does */
const runOfPull = (r: string) => `(${r}.repo = t.repo AND (${r}.pull_number = t.number
  OR ${r}.pull_number IS NULL
    AND ${r}.head_sha = (SELECT head_sha FROM sightings WHERE id = ts.newest_sighting_id)))`

/** A thread row's failed runs: for a pull request, each workflow's newest
 *  completed run for it that failed, by name */
const FAILED_RUNS_JSON = `(SELECT json_group_array(json_object('name', r.name, 'url', r.url)
    ORDER BY r.name)
  FROM workflow_runs r
  WHERE t.kind = 'PullRequest' AND ${runOfPull("r")}
    AND r.conclusion IN (${list([...FAILED_CONCLUSIONS])})
    AND NOT EXISTS (SELECT 1 FROM workflow_runs n WHERE n.name = r.name AND ${runOfPull("n")}
      AND (n.created_at, n.id) > (r.created_at, r.id))) AS failed_runs_json`

/** Whether the sighting `s` (an SQL alias) is its notification's newest */
const newestOf = (s: string) => `${s}.id = (SELECT id FROM sightings
  WHERE notification_id = ${s}.notification_id ORDER BY updated_at DESC, id DESC LIMIT 1)`

/** Whether Unsubscribe has a request to send for the notification of the
 *  sighting `n` (an SQL alias), its newest, in the thread `t`: the thread
 *  isn't a release, which has no subscription, and the notification isn't of
 *  a failed workflow run, since Unsubscribe is from the pull request */
const unsubscribable = (n: string) =>
  `(t.kind IS NOT 'Release' AND ${n}.reason IS NOT 'ci_activity')`

/** A thread row's columns: the thread, the reason of the sighting it shows,
 *  and its failed runs */
const ROW_COLUMNS = `t.id, t.repo, t.kind, t.number, t.title, t.url, s.reason, ts.shown_at,
  ts.arrived_sighting_id, t.state, t.author, t.created_at, t.labels_json, t.size_json, ts.unsubscribed,
  ${FAILED_RUNS_JSON}, EXISTS (SELECT 1 FROM sightings n WHERE n.thread_id = t.id
    AND ${newestOf("n")} AND ${unsubscribable("n")}) AS unsubscribable`

/** Threads with their derived state */
const THREADS = "threads t JOIN thread_state ts ON ts.thread_id = t.id"

/** The thread `t`'s latest done, joined as `a`, when it isn't in the inbox */
const LATEST_DONE = `actions a ON ts.inbox = 0
  AND a.id = (SELECT max(id) FROM actions WHERE thread_id = t.id AND kind = 'done')`

/** A latest done's columns, with whether the user unsubscribed from the
 *  thread once the done's sighting had arrived, as Unsubscribe does with the
 *  thread's dones */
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

function rowOf(r: Record<string, SQLOutputValue>): ThreadRow {
  return {
    id: Number(r.id),
    repo: text(r.repo),
    kind: text(r.kind),
    number: num(r.number),
    title: text(r.title),
    url: text(r.url),
    reason: text(r.reason),
    updatedAt: text(r.shown_at),
    arrived: Number(r.arrived_sighting_id),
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
  /** The mode the database was created in, which is the only one it opens in */
  readonly mode: Mode
  #db: DatabaseSync
  #lock: DatabaseSync | null = null

  constructor(path: string, mode: Mode) {
    this.mode = mode
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true })
      // Hold an exclusive lock on a sibling file for the life of this store, so
      // only one process at a time sends from this database.
      // The OS releases it if the process dies.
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
      // Bring an older database up to date, one step per version, all at once
      const steps = Array.from(
        { length: SCHEMA_VERSION - version },
        (_, i) => MIGRATIONS[version + i],
      )
      if (version > SCHEMA_VERSION || !steps.every(Boolean)) {
        throw new Error(
          `${path} has schema ${version}, and this sema uses schema ${SCHEMA_VERSION}. ${moveAside}`,
        )
      }
      // A copy as it was, to put back when rolling back to the older release
      const copy = `${path}.v${version}`
      rmSync(copy, { force: true })
      this.#db.prepare("VACUUM INTO ?").run(copy)
      this.#tx(() => {
        this.#db.exec(`${steps.join("")} PRAGMA user_version = ${SCHEMA_VERSION};`)
        // The steps leave the derived state to be derived again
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

  /** A thread's state from its sightings and actions: its unresolved
   *  sightings (those after the last done of their notification, in time
   *  order, less those that add nothing), and its thread_state row */
  #derive(threadId: number) {
    const sightings = this.#db
      .prepare(
        `SELECT id, notification_id, updated_at, found, ${addsNothing("s")} AS adds_nothing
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
    // Every sighting after its notification's last done is in the inbox, own
    // activity included: the own rule's done is what clears it.
    const unresolved = added.filter(
      (n) => text(n.updated_at) > (doneThrough.get(n.notification_id) ?? ""),
    )
    // The row shows the newest sighting caused by someone else, among the
    // unresolved ones when the thread is in the inbox.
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
      unresolved,
      /** The thread's thread_state row, less its generated columns */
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

  /** Recompute a thread's derived state into thread_state, and return it */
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

  /** The invariants that the stored state breaks, each as a sentence, or none
   *  when it is sound. It reads every thread, so only tests run it. */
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
      "SELECT notification_id FROM sightings GROUP BY 1 HAVING count(DISTINCT thread_id) > 1",
      (r) => `notification ${r.notification_id} is in more than one thread`,
    )
    each(
      `SELECT sighting_id, kind FROM actions GROUP BY 1, 2 HAVING count(*) > 1`,
      (r) => `sighting ${r.sighting_id} has more than one ${r.kind}`,
    )
    each(
      `SELECT a.id FROM actions a JOIN threads t ON t.id = a.thread_id
         JOIN sightings n ON n.id = a.sighting_id
       WHERE a.kind = 'unsubscribe' AND NOT ${unsubscribable("n")}`,
      (r) => `action ${r.id} unsubscribes from a notification that has no subscription`,
    )
    // A thread keyed by its notification has only that notification, and is
    // a failed run's when that is. Schema 14 keyed an issue's or pull
    // request's thread so when an earlier thread had its number.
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

  /** Whether no sighting has arrived on a thread after its sighting
   *  `arrived`, except sightings with only the user's own activity that don't
   *  newly address the user. When true, what was decided or shown at
   *  `arrived` still holds, and a done covers those sightings too, such as
   *  the one for a merge that arrives while the user's Done is held. */
  unchanged(threadId: number, arrived: number): boolean {
    const newer = this.#db
      .prepare(
        `SELECT
           EXISTS (SELECT 1 FROM sightings WHERE id = ?2 AND thread_id = ?1) AS known,
           EXISTS (SELECT 1 FROM sightings s WHERE thread_id = ?1 AND id > ?2
             AND (found IS NOT 'own' OR ${addressed("s")})) AS newer`,
      )
      .get(threadId, arrived)
    return newer?.known === 1 && newer.newer === 0
  }

  /** A rule's done, as it stands now: its sighting is the one the rules judge
   *  (see thread_state), and for the merged rule, that rule hasn't handled
   *  the close (see closeHandled) and the sighting doesn't newly address the
   *  user, and for the other rules, it is the thread's sole unresolved
   *  sighting. Null when it doesn't stand. */
  ruleDone(d: Omit<RuleDone, "arrived">): RuleDone | null {
    const { state, unresolved } = this.#derive(d.id)
    const stands =
      state.judged_sighting_id === d.sighting &&
      match(d.actor)
        .with("merged", () => !this.#closeHandled(d.id) && !this.#addressed(d.sighting))
        .with("own", "unsubscribed", "filter", () => unresolved.length === 1)
        .exhaustive()
    return stands ? { ...d, arrived: state.arrived_sighting_id } : null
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

  /** A thread's sighting just before `updatedAt` in time order, or null for
   *  its first or for no thread (null) */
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

  /** Previous sighting timestamp strictly before `updatedAt`, or null for first sighting */
  previousSeen(threadId: number, updatedAt: string): string | null {
    return this.previousSighting(threadId, updatedAt)?.updatedAt ?? null
  }

  /** The latest comment URL of a thread's sightings at `updatedAt`, or null
   *  when they have none */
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

  /** Newest sighting timestamp per notification, by GitHub's id, of every
   *  thread or of the thread `threadId` */
  notificationsAt(threadId: number | null = null): Map<string, string> {
    const rows = this.#db
      .prepare(
        `SELECT notification_id, max(updated_at) AS at FROM sightings
         WHERE ?1 IS NULL OR thread_id = ?1 GROUP BY 1`,
      )
      .all(threadId)
    return new Map(rows.map((r) => [text(r.notification_id), text(r.at)]))
  }

  /** The thread of the notification with GitHub's id `notification`: the one
   *  its sightings are in, or else the one with the subject key `key` (see
   *  subjectKey), or null when there is none */
  threadOf(notification: string, key: string | null = null): number | null {
    const row = this.#db
      .prepare(
        `SELECT coalesce((SELECT thread_id FROM sightings WHERE notification_id = ? LIMIT 1),
           (SELECT id FROM threads WHERE subject_key = ?)) AS id`,
      )
      .get(notification, key)
    return num(row?.id)
  }

  /** Record a fetched notification sighting in the thread of the
   *  notification `n` (see threadOf), new when there is none, with the
   *  thread's data from `fetched` unless the thread has a sighting newer
   *  than `n`'s. Persist any timeline and files, and judge the sighting for
   *  the automatic rules (a thread the user merged or closed, non-addressed
   *  activity on an unsubscribed thread, own-activity-only notification).
   *  Returns the thread's id, the sighting's id when it is new, and the done
   *  a rule decided, which is written only once GitHub accepts it (see
   *  write). */
  record(
    n: ThreadNotification,
    fetched: FetchedSighting,
    key = subjectKey(n),
  ): { id: number; sighting: number | null; rule: RuleDone | null } {
    const { updatedAt } = n
    return this.#tx(() => {
      // A new thread's columns are set below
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
      this.#db
        .prepare(
          `UPDATE threads SET
             repo = ?2,
             private_repo = ?3,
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
             created_at = coalesce(?16, created_at)
           WHERE id = ?1
             AND NOT EXISTS (SELECT 1 FROM sightings WHERE thread_id = ?1 AND updated_at > ?15)`,
        )
        .run(
          id,
          fetched.repo,
          Number(n.privateRepo),
          fetched.kind,
          fetched.number,
          fetched.url,
          fetched.title,
          fetched.state,
          fetched.author,
          JSON.stringify(fetched.labels),
          fetched.size ? JSON.stringify(fetched.size) : null,
          fetched.body,
          fetched.bodyHtml,
          fetched.comment ? JSON.stringify(fetched.comment) : null,
          updatedAt,
          fetched.createdAt,
        )
      if (fetched.events) this.saveTimeline(id, updatedAt, fetched.events)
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

      const { state, unresolved } = this.#refresh(id)
      const sighting = changes > 0 ? Number(lastInsertRowid) : null
      // Rules judge only a new sighting that is the one the rules judge (see
      // thread_state), so their done covers what they judged.
      if (sighting === null || state.judged_sighting_id !== sighting)
        return { id, sighting, rule: null }
      // The unsubscribed, own, and filter rules clear a sighting only when it
      // is the thread's sole unresolved one, so they never clear an earlier
      // sighting.
      const sole = unresolved.length === 1
      const addressed = this.#addressed(sighting)
      const { news, filter } = fetched
      const quiet =
        UNADDRESSED_REASONS.has(n.reason) && !!news && news.every((e) => !e.mentionsYou)
      const [actor, ruleMatch]: [RuleActor, RuleMatch] | [null, null] =
        fetched.closedOwn &&
        ClosedState.safeParse(fetched.state).success &&
        !addressed &&
        !this.#closeHandled(id)
          ? ["merged", fetched.closedOwn]
          : sole && state.unsubscribed && quiet
            ? ["unsubscribed", UNSUBSCRIBED]
            : sole && fetched.found === "own" && !fetched.readText && !addressed
              ? ["own", OWN]
              : sole && filter
                ? ["filter", filter]
                : [null, null]
      if (!actor) return { id, sighting, rule: null }
      const why = whyOf(ruleMatch, { reason: n.reason, title: fetched.title }, news)
      const arrived = state.arrived_sighting_id
      return { id, sighting, rule: { actor, id, sighting, arrived, why } }
    })
  }

  /** Whether a sighting newly addresses the user (see addressed) */
  #addressed(sighting: number): boolean {
    const row = this.#db
      .prepare(`SELECT ${addressed("s")} AS a FROM sightings s WHERE id = ?`)
      .get(sighting)
    return !!row?.a
  }

  #closeHandled(threadId: number): boolean {
    return !!this.#db.prepare(`SELECT ${closeHandled("?1")} AS h`).get(threadId)!.h
  }

  /** Inbox issues and PRs in a closed state that the merged rule has not
   *  handled (see closeHandled), each with the sighting the rules judge */
  inboxClosed(): (TimelineTarget & { notification: string; sighting: number })[] {
    return this.#db
      .prepare(
        `SELECT t.id, t.repo, t.kind, t.number, s.id AS sighting, s.updated_at,
           s.notification_id
         FROM ${THREADS} JOIN sightings s ON s.id = ts.judged_sighting_id
         WHERE t.kind IN ('Issue', 'PullRequest')
           AND t.number IS NOT NULL
           AND t.state IN (${list(ClosedState.options)})
           AND NOT ${closeHandled("t.id")}
         ORDER BY ts.shown_at`,
      )
      .all()
      .map((r) => ({
        id: Number(r.id),
        repo: text(r.repo),
        kind: text(r.kind),
        number: Number(r.number),
        updatedAt: text(r.updated_at),
        notification: text(r.notification_id),
        sighting: Number(r.sighting),
      }))
  }

  /** The requests not yet sent for a thread's action of each of `kinds`,
   *  ordered by notification and then by kind: one for each notification
   *  with no action of that kind at its newest sighting, and for
   *  `unsubscribe`, only those with a subscription (see unsubscribable) */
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

  /** Write an action for each of the thread's `notifications`, by default
   *  those that need one (see pending), at its newest sighting, for requests
   *  that GitHub accepted, or that a simulate database would have sent. They
   *  are written only while nothing has arrived on the thread since the
   *  action's `arrived` (see unchanged), which is what sema checks before
   *  sending them. Returns whether they were written. */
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

  /** Set each known listed notification's thread's repo to the name in the
   *  listing */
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

  /** Current inbox threads, newest activity first, each with whether its
   *  page has been opened since the activity it shows arrived (see
   *  thread_state). Its page also counts as opened when the sighting the row
   *  shows found `own` and doesn't newly address the user. */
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
      .map((r) => ({ ...rowOf(r), opened: r.opened === 1 }))
  }

  /** Threads that aren't in the inbox, latest done first, at most `limit` of
   *  them from before the done with id `before`, and whether there are more */
  doneRows(before: number | null, limit: number): { rows: DoneRow[]; more: boolean } {
    const rows = this.#db
      .prepare(
        `SELECT ${ROW_COLUMNS}, ${DONE_COLUMNS}
         FROM ${THREADS} JOIN sightings s ON s.id = ts.shown_sighting_id JOIN ${LATEST_DONE}
         WHERE ?1 IS NULL OR a.id < ?1
         ORDER BY a.id DESC LIMIT ?2`,
      )
      .all(before, limit + 1)
      .map((r) => ({ ...rowOf(r), done: doneOf(r) }))
    return { rows: rows.slice(0, limit), more: rows.length > limit }
  }

  /** Full stored data for one thread */
  threadData(threadId: number): StoredThread | null {
    const r = this.#db
      .prepare(
        `SELECT ${ROW_COLUMNS}, ts.inbox, t.body, t.body_html, t.comment_json,
           t.private_repo, ts.newest_at, ns.head_sha, ts.cleared_through, ts.cleared_by, ${DONE_COLUMNS}
         FROM ${THREADS} JOIN sightings s ON s.id = ts.shown_sighting_id
           JOIN sightings ns ON ns.id = ts.newest_sighting_id
           LEFT JOIN ${LATEST_DONE}
         WHERE t.id = ?`,
      )
      .get(threadId)
    if (!r) return null
    return {
      detail: {
        ...rowOf(r),
        inbox: r.inbox === 1,
        done: r.done_id === null ? null : doneOf(r),
        body: str(r.body),
        bodyHtml: str(r.body_html),
        comment: r.comment_json ? json(ThreadComment, r.comment_json) : null,
      },
      privateRepo: r.private_repo === null ? null : r.private_repo === 1,
      newestUpdatedAt: text(r.newest_at),
      headSha: str(r.head_sha),
      clearedSince: str(r.cleared_through),
      clearedActor: ClearActor.nullable().parse(r.cleared_by),
    }
  }

  hasThread(threadId: number): boolean {
    return !!this.#db.prepare("SELECT 1 FROM threads WHERE id = ?").get(threadId)
  }

  /** Persisted timeline events for `threadId` when fresh for `minUpdatedAt` */
  timeline(threadId: number, minUpdatedAt: string): TimelineEvent[] | null {
    const row = this.#db
      .prepare("SELECT events_json FROM timelines WHERE thread_id = ? AND updated_at >= ?")
      .get(threadId, minUpdatedAt)
    return row ? json(Events, row.events_json) : null
  }

  /** Persist a thread's timeline snapshot for notifications through `updatedAt` */
  saveTimeline(threadId: number, updatedAt: string, events: TimelineEvent[]) {
    this.#db
      .prepare(
        `INSERT INTO timelines (thread_id, updated_at, events_json)
         VALUES (?, ?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET
           updated_at = excluded.updated_at,
           events_json = excluded.events_json
         WHERE excluded.updated_at >= timelines.updated_at`,
      )
      .run(threadId, updatedAt, JSON.stringify(events))
  }

  /** A pull request's changed files when stored for the head commit
   *  `headSha`: the files, null when GitHub gave no list, or undefined when
   *  none are stored for that head */
  files(threadId: number, headSha: string | null): ChangedFile[] | null | undefined {
    const row = this.#db
      .prepare("SELECT files_json FROM pull_files WHERE thread_id = ? AND head_sha IS ?")
      .get(threadId, headSha)
    if (!row) return undefined
    return row.files_json === null ? null : json(Files, row.files_json)
  }

  /** Store a pull request's changed files at the head commit `headSha`, in
   *  place of any stored before */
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

  /** Store the runs GitHub lists for a repo, in place of what was stored for
   *  the same runs, and drop the repo's runs that ended over RUN_DAYS ago,
   *  except those of inbox pull requests */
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

  /** The stored run of the workflow `workflow` on `branch` that failed
   *  nearest before `at`, within `withinMs`, or null */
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

  /** The number of the stored open or draft pull request in `repo` with the
   *  newest sighting at the head commit `sha`, or null */
  pullAt(repo: string, sha: string): number | null {
    const r = this.#db
      .prepare(
        `SELECT t.number FROM threads t JOIN sightings s ON s.thread_id = t.id
         WHERE t.repo = ? AND t.kind = 'PullRequest' AND t.number IS NOT NULL
           AND t.state IN ('open', 'draft') AND s.head_sha = ?
         ORDER BY s.updated_at DESC LIMIT 1`,
      )
      .get(repo, sha)
    return num(r?.number)
  }

  /** Inbox issues and PRs whose persisted timeline is missing or stale */
  missingTimelines(): TimelineTarget[] {
    return this.#db
      .prepare(
        `SELECT t.id, t.repo, t.kind, t.number,
           ts.newest_at
         FROM ${THREADS}
           LEFT JOIN timelines tl ON tl.thread_id = t.id
         WHERE ts.inbox = 1
           AND t.number IS NOT NULL
           AND t.kind IN ('Issue', 'PullRequest')
           AND (tl.updated_at IS NULL
             OR tl.updated_at < ts.newest_at)
         ORDER BY ts.shown_at DESC, t.id`,
      )
      .all()
      .map((r) => ({
        id: Number(r.id),
        repo: text(r.repo),
        kind: text(r.kind),
        number: Number(r.number),
        updatedAt: text(r.newest_at),
      }))
  }

  /** Each inbox thread's sighting that the rules judge (see thread_state),
   *  with what the filter rules look at and the thread's stored timeline when
   *  it is fresh for that sighting */
  filterTargets(): FilterTarget[] {
    return this.#db
      .prepare(
        `SELECT t.id, t.repo, t.kind, t.number, t.title, t.author, t.body,
           ts.cleared_through, s.id AS sighting, s.notification_id, s.reason, s.updated_at,
           s.latest_comment_url, s.head_sha, tl.events_json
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
        body: str(r.body),
        cleared: r.cleared_through !== null,
        reason: text(r.reason),
        updatedAt: text(r.updated_at),
        latestCommentUrl: str(r.latest_comment_url),
        headSha: str(r.head_sha),
        events: r.events_json === null ? null : json(Events, r.events_json),
      }))
  }

  /** Check threads as the page showed them. Returns each thread on which
   *  nothing has arrived since (see unchanged), once, and the threads that
   *  are unknown or stale. */
  current(shown: ShownThread[]): {
    threads: ShownThread[]
    stale: number[]
    unknown: number[]
  } {
    const threads = new Map<number, ShownThread>()
    const stale: number[] = []
    const unknown: number[] = []
    for (const t of shown) {
      if (!this.hasThread(t.id)) unknown.push(t.id)
      else if (this.unchanged(t.id, t.arrived)) threads.set(t.id, t)
      else stale.push(t.id)
    }
    return { threads: [...threads.values()], stale, unknown }
  }

  /** Record that the user opened a thread's page when its sighting `arrived`
   *  had arrived last, unless it was opened after a later one arrived, and
   *  has seen the timeline items `keys` (local only). Returns whether that
   *  changed anything, or null for an unknown thread or sighting. */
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

  /** Seen timeline item keys for a thread */
  seenKeys(threadId: number): Set<string> {
    const rows = this.#db
      .prepare("SELECT item_key FROM seen_items WHERE thread_id = ?")
      .all(threadId)
    return new Set(rows.map((r) => text(r.item_key)))
  }

  /** The id of a thread's last sighting to arrive at `updatedAt`, or null,
   *  for inspection and tests */
  sightingAt(threadId: number, updatedAt: string): number | null {
    const row = this.#db
      .prepare("SELECT max(id) AS id FROM sightings WHERE thread_id = ? AND updated_at = ?")
      .get(threadId, updatedAt)
    return num(row?.id)
  }

  /** A thread's actions (oldest first), for inspection and tests */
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
