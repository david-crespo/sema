// SQLite store (node:sqlite) for sema.
//
// Notifications are kept as sightings, one per (thread_id, updated_at). An
// action is a GitHub request that GitHub accepted for the user or a rule (or,
// in a simulate database, one that would have been sent), and is never
// changed or deleted. Thread state (inbox membership, the sighting a row
// shows, and unsubscribed) is derived from sightings and actions by #refresh
// into thread_state, so threads has only what GitHub says about each
// thread's subject.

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
  type Mode,
  type NewsItem,
  type RuleActor,
  type RuleMatch,
  type ShownThread,
  type ThreadContent,
  type ThreadKind,
  type ThreadNotification,
  type ThreadRow,
} from "./types.ts"

export const SCHEMA_VERSION = 13

/** A list of SQL string literals */
const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(", ")

const THREAD_OPENS = `
  -- The sighting each thread's page was last opened at (local only)
  CREATE TABLE thread_opens (
    thread_id TEXT PRIMARY KEY REFERENCES threads (id),
    sighting_id INTEGER NOT NULL,
    opened_at TEXT NOT NULL,
    FOREIGN KEY (sighting_id, thread_id) REFERENCES sightings (id, thread_id)
  ) STRICT;
`

const PULL_FILES = `
  -- The files a pull request changes at a head commit
  CREATE TABLE pull_files (
    thread_id TEXT PRIMARY KEY REFERENCES threads (id),
    -- The head commit as the sightings have it, null when they have none
    head_sha TEXT,
    -- The files (ChangedFile list as JSON) in GitHub's order, or null when
    -- GitHub gives no list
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

/** What sema found since a thread's previous sighting (see TABLES) */
const FOUND = ["activity", "own", "changed", "same"] as const
export type Found = (typeof FOUND)[number]

/** The sightings column for what sema found. Schema 13 added it in place of
 *  the column `own`, which had only whether the user alone acted. */
const FOUND_COLUMN = `found TEXT CHECK (found IN (${list(FOUND)}))`

const TABLES = `
  -- What GitHub says about each thread's subject
  CREATE TABLE threads (
    id TEXT PRIMARY KEY,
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
    comment_json TEXT
  ) STRICT;
  CREATE TABLE sightings (
    id INTEGER PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads (id),
    updated_at TEXT NOT NULL,
    -- When the poller first saw the notification
    polled_at TEXT NOT NULL,
    reason TEXT NOT NULL,
    latest_comment_url TEXT,
    -- What sema found since the thread's previous sighting: 'activity' when
    -- someone other than the user acted, 'own' when only the user did,
    -- 'changed' when nothing is new but a review thread was resolved or the
    -- text of an item or the opening post was edited, 'same' when nothing
    -- differs, or null when sema couldn't judge the sighting
    ${FOUND_COLUMN},
    -- A pull request's head commit when its subject was fetched; null for
    -- anything else and when the subject couldn't be fetched
    head_sha TEXT,
    UNIQUE (thread_id, updated_at),
    UNIQUE (id, thread_id)
  ) STRICT;
  -- Derived from sightings + actions by Store.#refresh, which alone writes it
  CREATE TABLE thread_state (
    thread_id TEXT PRIMARY KEY REFERENCES threads (id),
    -- The sighting a row shows and its time, and the newest sighting's time.
    -- A row shows the newest sighting caused by someone else among those that
    -- add something (see addsNothing), so the shown sighting is older than
    -- the newest when the newest found only the user's own activity or adds
    -- nothing.
    shown_sighting_id INTEGER NOT NULL REFERENCES sightings (id),
    shown_at TEXT NOT NULL,
    newest_at TEXT NOT NULL,
    inbox INTEGER NOT NULL CHECK (inbox IN (0, 1)),
    unsubscribed INTEGER NOT NULL CHECK (unsubscribed IN (0, 1)),
    -- Where the user last cleared the thread: the sighting and actor of the
    -- last done by the user or by a rule that clears for them
    cleared_through TEXT,
    cleared_by TEXT CHECK (cleared_by IN (${list(ClearActor.options)}))
  ) STRICT;
  -- Requests that GitHub accepted, or that a simulate database would have
  -- sent, never changed or deleted
  CREATE TABLE actions (
    id INTEGER PRIMARY KEY,
    thread_id TEXT NOT NULL,
    -- The sighting it was made for, the thread's newest when it was written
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
    thread_id TEXT NOT NULL REFERENCES threads (id),
    item_key TEXT NOT NULL,
    seen_at TEXT NOT NULL,
    PRIMARY KEY (thread_id, item_key)
  ) STRICT;
  ${THREAD_OPENS}
  CREATE TABLE timelines (
    thread_id TEXT PRIMARY KEY REFERENCES threads (id),
    updated_at TEXT NOT NULL,
    events_json TEXT NOT NULL
  ) STRICT;
  ${PULL_FILES}
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT) STRICT;
`

/** The SQL that brings a database at each schema version to the next one */
const MIGRATIONS: Record<number, string> = {
  7: THREAD_OPENS,
  8: PULL_FILES,
  9: AVATARS,
  10: "DROP TABLE avatars;",
  11: `ALTER TABLE threads ADD COLUMN ${PRIVATE_REPO};`,
  12: `ALTER TABLE sightings ADD COLUMN ${FOUND_COLUMN};
    UPDATE sightings SET found = CASE own WHEN 1 THEN 'own' WHEN 0 THEN 'activity' END;
    ALTER TABLE sightings DROP COLUMN own;`,
}

/** Whether the sighting `s` (an SQL alias) newly addresses the user: its
 *  reason is a direct one, and the thread has no earlier sighting or one with
 *  another reason. GitHub repeats a direct reason on later
 *  notifications, so only a first one or a change to one means a new address,
 *  which may have no timeline event. */
const addressed = (s: string) =>
  `(${s}.reason IN (${list([...DIRECT_REASONS])}) AND ${s}.reason IS NOT (
     SELECT p.reason FROM sightings p
     WHERE p.thread_id = ${s}.thread_id AND p.updated_at < ${s}.updated_at
     ORDER BY p.updated_at DESC LIMIT 1))`

/** Whether the sighting `s` (an SQL alias) adds nothing to its thread's
 *  state: it found only changes to what the thread had ('changed') and
 *  doesn't newly address the user, such as by an edit that mentions them.
 *  Such a sighting doesn't put the thread in the inbox or change the sighting
 *  its row shows. No rule judges it. A thread's first sighting always adds
 *  something. */
const addsNothing = (s: string) =>
  // Provisional: a sighting that found 'same' adds something, since it looks
  // like a timeline that hasn't caught up. If rows get a dot with nothing new
  // on the page, fetch again a little later before counting 'same' as adding
  // nothing.
  `(${s}.found IS 'changed' AND NOT ${addressed(s)})`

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

export interface FetchedSighting {
  repo: string
  kind: ThreadKind
  number: number | null
  url: string
  title: string
  state: ThreadState | null
  author: string | null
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
  /** The first filter rule that matches */
  filter?: RuleMatch | null
  events?: TimelineEvent[] | null
  /** A pull request's changed files at `headSha` (see Store.files), when
   *  fetched */
  files?: ChangedFile[] | null
}

/** A thread's content as GET /api/thread has it, without the timeline and
 *  the changed files */
export type ThreadDetail = Omit<ThreadContent, "cleared" | "items" | "files">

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

/** An inbox thread's newest sighting for a filter sweep */
export interface FilterTarget {
  id: string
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
  id: string
  repo: string
  kind: string
  number: number
  updatedAt: string
}

/** A thread's id, and its repo and number when it has one */
export type ThreadRef = Pick<ThreadRow, "id" | "repo" | "number">

/** A rule's done of the thread `id` at its sighting at `updatedAt` */
export interface RuleDone {
  actor: RuleActor
  id: string
  updatedAt: string
  why: Why
}

/** An action to write: a user's request, or a rule's done */
export type NewAction =
  | { actor: "user"; id: string; updatedAt: string; kind: ActionKind }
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

/** A thread row's columns: the thread, and the reason of the sighting it shows */
const ROW_COLUMNS = `t.id, t.repo, t.kind, t.number, t.title, t.url, s.reason, ts.shown_at,
  t.state, t.author, t.labels_json, t.size_json, ts.unsubscribed`

/** Threads with their derived state */
const THREADS = "threads t JOIN thread_state ts ON ts.thread_id = t.id"

/** The thread `t`'s latest done, joined as `a`, when it isn't in the inbox */
const LATEST_DONE = `actions a ON ts.inbox = 0
  AND a.id = (SELECT max(id) FROM actions WHERE thread_id = t.id AND kind = 'done')`

/** A latest done's columns, with whether the user unsubscribed at its sighting */
const DONE_COLUMNS = `a.id AS done_id, a.at AS done_at, a.actor AS done_actor,
  a.why AS done_why, EXISTS (SELECT 1 FROM actions u
    WHERE u.sighting_id = a.sighting_id AND u.kind = 'unsubscribe') AS done_unsubscribed`

const doneOf = (r: Record<string, SQLOutputValue>): Done => ({
  actionId: Number(r.done_id),
  at: text(r.done_at),
  actor: Actor.parse(r.done_actor),
  unsubscribed: r.done_unsubscribed === 1,
  why: WhyJson.nullable().parse(r.done_why),
})

function rowOf(r: Record<string, SQLOutputValue>): ThreadRow {
  return {
    id: text(r.id),
    repo: text(r.repo),
    kind: text(r.kind),
    number: num(r.number),
    title: text(r.title),
    url: text(r.url),
    reason: text(r.reason),
    updatedAt: text(r.shown_at),
    state: ThreadState.nullable().parse(r.state),
    author: str(r.author),
    labels: json(Labels, r.labels_json),
    size: r.size_json ? json(ThreadSize, r.size_json) : null,
    unsubscribed: r.unsubscribed === 1,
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
      this.#tx(() =>
        this.#db.exec(`${steps.join("")} PRAGMA user_version = ${SCHEMA_VERSION};`),
      )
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

  /** A thread's state from its sightings and actions: the sighting its row
   *  shows, its newest sighting, the unresolved sightings (those after its last
   *  done), whether it is unsubscribed, and where the user last cleared it */
  #derive(threadId: string) {
    const sightings = this.#db
      .prepare(
        `SELECT id, updated_at, found, ${addsNothing("s")} AS adds_nothing FROM sightings s
         WHERE thread_id = ? ORDER BY updated_at`,
      )
      .all(threadId)
    const actions = this.#db
      .prepare(
        `SELECT a.actor, a.kind, s.updated_at FROM actions a
         JOIN sightings s ON s.id = a.sighting_id WHERE a.thread_id = ? ORDER BY a.id`,
      )
      .all(threadId)
    const dones = actions.filter((a) => a.kind === "done")
    const clearedThrough = str(dones.at(-1)?.updated_at) ?? ""
    const added = sightings.filter((n) => !n.adds_nothing)
    // Every sighting after the last done is in the inbox, own activity
    // included: the own rule's done is what clears it.
    const unresolved = added.filter((n) => text(n.updated_at) > clearedThrough)
    // The row shows the newest sighting caused by someone else, among the
    // unresolved ones when the thread is in the inbox.
    const candidates = unresolved.length ? unresolved : added
    const userClear = dones.findLast((a) => ClearActor.safeParse(a.actor).success)
    return {
      shown: candidates.findLast((n) => n.found !== "own") ?? candidates.at(-1)!,
      newest: text(sightings.at(-1)!.updated_at),
      unresolved: unresolved.map((n) => text(n.updated_at)),
      unsubscribed: actions.some((a) => a.kind === "unsubscribe"),
      clearedThrough: str(userClear?.updated_at),
      clearedBy: str(userClear?.actor),
    }
  }

  /** Recompute a thread's derived state into thread_state, and return it */
  #refresh(threadId: string) {
    const d = this.#derive(threadId)
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO thread_state (thread_id, shown_sighting_id, shown_at,
           newest_at, inbox, unsubscribed, cleared_through, cleared_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        threadId,
        Number(d.shown.id),
        text(d.shown.updated_at),
        d.newest,
        d.unresolved.length ? 1 : 0,
        d.unsubscribed ? 1 : 0,
        d.clearedThrough,
        d.clearedBy,
      )
    return d
  }

  /** Whether a rule's done may stand: its sighting is the thread's newest and
   *  unresolved, and for the merged rule, that rule hasn't handled the close
   *  (see closeHandled) and the sighting doesn't newly address the user, and
   *  for the other rules, it is the thread's sole unresolved sighting */
  #ruleMay({ actor, id, updatedAt }: RuleDone, unresolved: string[]): boolean {
    return (
      unresolved.at(-1) === updatedAt &&
      match(actor)
        .with("merged", () => !this.#closeHandled(id) && !this.#addressed(id, updatedAt))
        .with("own", "unsubscribed", "filter", () => unresolved.length === 1)
        .exhaustive()
    )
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

  /** A thread's sighting just before `updatedAt`, or null for its first */
  previousSighting(threadId: string, updatedAt: string): PreviousSighting | null {
    const row = this.#db
      .prepare(
        `SELECT updated_at, polled_at, head_sha FROM sightings
         WHERE thread_id = ? AND updated_at < ? ORDER BY updated_at DESC LIMIT 1`,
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
  previousSeen(threadId: string, updatedAt: string): string | null {
    return this.previousSighting(threadId, updatedAt)?.updatedAt ?? null
  }

  /** The latest comment URL of a thread's sighting at `updatedAt`, or null
   *  when it has none */
  latestCommentUrl(threadId: string, updatedAt: string): string | null {
    const row = this.#db
      .prepare(
        "SELECT latest_comment_url FROM sightings WHERE thread_id = ? AND updated_at = ?",
      )
      .get(threadId, updatedAt)
    return str(row?.latest_comment_url)
  }

  /** Newest sighting timestamp per thread ID */
  updatedAts(): Map<string, string> {
    const rows = this.#db.prepare("SELECT thread_id, newest_at FROM thread_state").all()
    return new Map(rows.map((r) => [text(r.thread_id), text(r.newest_at)]))
  }

  /** Record a fetched notification sighting, persist any timeline, and judge
   *  it for the automatic rules (a thread the user merged or closed,
   *  non-addressed activity on an unsubscribed thread, own-activity-only
   *  notification). Returns whether the sighting is new, and the done a rule
   *  decided, which is written only once GitHub accepts it (see write). */
  record(
    n: ThreadNotification,
    fetched: FetchedSighting,
  ): { sighted: boolean; rule: RuleDone | null } {
    const { updatedAt } = n
    return this.#tx(() => {
      const now = new Date().toISOString()
      // Update thread data only from a sighting at least as new as the newest
      // stored one
      this.#db
        .prepare(
          `INSERT INTO threads (
             id, repo, private_repo, kind, number, url, title, state, author,
             labels_json, size_json, body, body_html, comment_json
           )
           VALUES (?1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET
             repo = excluded.repo,
             private_repo = excluded.private_repo,
             number = coalesce(threads.number, excluded.number),
             url = excluded.url,
             title = excluded.title,
             state = excluded.state,
             author = coalesce(excluded.author, threads.author),
             labels_json = excluded.labels_json,
             size_json = excluded.size_json,
             body = excluded.body,
             body_html = excluded.body_html,
             comment_json = excluded.comment_json
           WHERE NOT EXISTS (SELECT 1 FROM sightings WHERE thread_id = ?1 AND updated_at > ?15)`,
        )
        .run(
          n.id,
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
        )

      if (fetched.events) this.saveTimeline(n.id, updatedAt, fetched.events)
      if (fetched.files !== undefined) this.saveFiles(n.id, fetched.headSha, fetched.files)

      const { changes } = this.#db
        .prepare(
          `INSERT INTO sightings (thread_id, updated_at, polled_at, reason, latest_comment_url, found, head_sha)
           VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        )
        .run(
          n.id,
          updatedAt,
          now,
          n.reason,
          latestCommentOf(n),
          fetched.found,
          fetched.headSha,
        )

      const { unsubscribed, unresolved } = this.#refresh(n.id)
      const sighted = changes > 0
      // Rules judge only a new sighting that is the thread's newest, so their
      // done covers what they judged.
      if (!sighted || unresolved.at(-1) !== updatedAt) return { sighted, rule: null }
      // The unsubscribed, own, and filter rules clear a sighting only when it
      // is the thread's sole unresolved one, so they never clear an earlier
      // sighting.
      const sole = unresolved.length === 1
      const addressed = this.#addressed(n.id, updatedAt)
      const { news, filter } = fetched
      const quiet =
        UNADDRESSED_REASONS.has(n.reason) && !!news && news.every((e) => !e.mentionsYou)
      const [actor, ruleMatch]: [RuleActor, RuleMatch] | [null, null] =
        fetched.closedOwn &&
        ClosedState.safeParse(fetched.state).success &&
        !addressed &&
        !this.#closeHandled(n.id)
          ? ["merged", fetched.closedOwn]
          : sole && unsubscribed && quiet
            ? ["unsubscribed", UNSUBSCRIBED]
            : sole && fetched.found === "own" && !addressed
              ? ["own", OWN]
              : sole && filter
                ? ["filter", filter]
                : [null, null]
      if (!actor) return { sighted, rule: null }
      const why = whyOf(ruleMatch, { reason: n.reason, title: fetched.title }, news)
      return { sighted, rule: { actor, id: n.id, updatedAt, why } }
    })
  }

  /** Whether a thread's sighting at `updatedAt` newly addresses the user (see
   *  addressed) */
  #addressed(threadId: string, updatedAt: string): boolean {
    const row = this.#db
      .prepare(
        `SELECT ${addressed("s")} AS a FROM sightings s WHERE thread_id = ? AND updated_at = ?`,
      )
      .get(threadId, updatedAt)
    return !!row?.a
  }

  #closeHandled(threadId: string): boolean {
    return !!this.#db.prepare(`SELECT ${closeHandled("?1")} AS h`).get(threadId)!.h
  }

  /** Inbox issues and PRs in a closed state that the merged rule has not
   *  handled (see closeHandled) */
  inboxClosed(): TimelineTarget[] {
    return this.#db
      .prepare(
        `SELECT t.id, t.repo, t.kind, t.number,
           ts.newest_at
         FROM ${THREADS}
         WHERE ts.inbox = 1
           AND t.kind IN ('Issue', 'PullRequest')
           AND t.number IS NOT NULL
           AND t.state IN (${list(ClosedState.options)})
           AND NOT ${closeHandled("t.id")}
         ORDER BY ts.shown_at`,
      )
      .all()
      .map((r) => ({
        id: text(r.id),
        repo: text(r.repo),
        kind: text(r.kind),
        number: Number(r.number),
        updatedAt: text(r.newest_at),
      }))
  }

  /** Whether a rule's done may stand (see #ruleMay) */
  mayMark(d: RuleDone): boolean {
    return this.#ruleMay(d, this.#derive(d.id).unresolved)
  }

  /** Write an action that GitHub accepted, or in a simulate database would
   *  have been sent, only while its sighting is still the thread's newest
   *  and, for a rule's done, while it may stand (see #ruleMay). Returns
   *  whether it was written. */
  write(a: NewAction): boolean {
    return this.#tx(() => {
      const { newest, unresolved } = this.#derive(a.id)
      if (newest !== a.updatedAt || (a.actor !== "user" && !this.#ruleMay(a, unresolved)))
        return false
      this.#db
        .prepare(
          `INSERT INTO actions (thread_id, sighting_id, at, actor, kind, why)
           VALUES (?1, (SELECT id FROM sightings WHERE thread_id = ?1 AND updated_at = ?2),
             ?3, ?4, ?5, ?6)`,
        )
        .run(
          a.id,
          a.updatedAt,
          new Date().toISOString(),
          a.actor,
          a.actor === "user" ? a.kind : "done",
          a.actor === "user" ? null : JSON.stringify(a.why),
        )
      this.#refresh(a.id)
      return true
    })
  }

  /** Set each known listed thread's repo to the name in the listing */
  setListedRepos(listed: readonly ThreadNotification[]) {
    const stmt = this.#db.prepare("UPDATE threads SET repo = ? WHERE id = ? AND repo != ?")
    this.#tx(() => {
      for (const n of listed) stmt.run(n.repo, n.id, n.repo)
    })
  }

  /** Current inbox threads, newest activity first, each with whether its
   *  page has been opened since the sighting its row shows */
  inboxRows(): (ThreadRow & { opened: boolean })[] {
    return this.#db
      .prepare(
        `SELECT ${ROW_COLUMNS}, EXISTS (SELECT 1 FROM thread_opens o
             JOIN sightings os ON os.id = o.sighting_id
             WHERE o.thread_id = t.id AND os.updated_at >= ts.shown_at) AS opened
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
  threadData(threadId: string): StoredThread | null {
    const r = this.#db
      .prepare(
        `SELECT ${ROW_COLUMNS}, ts.inbox, t.body, t.body_html, t.comment_json,
           t.private_repo, ts.newest_at, ns.head_sha, ts.cleared_through, ts.cleared_by, ${DONE_COLUMNS}
         FROM ${THREADS} JOIN sightings s ON s.id = ts.shown_sighting_id
           JOIN sightings ns ON ns.thread_id = t.id AND ns.updated_at = ts.newest_at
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

  hasThread(threadId: string): boolean {
    return !!this.#db.prepare("SELECT 1 FROM threads WHERE id = ?").get(threadId)
  }

  /** Persisted timeline events for `threadId` when fresh for `minUpdatedAt` */
  timeline(threadId: string, minUpdatedAt: string): TimelineEvent[] | null {
    const row = this.#db
      .prepare("SELECT events_json FROM timelines WHERE thread_id = ? AND updated_at >= ?")
      .get(threadId, minUpdatedAt)
    return row ? json(Events, row.events_json) : null
  }

  /** Persist a thread's timeline snapshot for notifications through `updatedAt` */
  saveTimeline(threadId: string, updatedAt: string, events: TimelineEvent[]) {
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
  files(threadId: string, headSha: string | null): ChangedFile[] | null | undefined {
    const row = this.#db
      .prepare("SELECT files_json FROM pull_files WHERE thread_id = ? AND head_sha IS ?")
      .get(threadId, headSha)
    if (!row) return undefined
    return row.files_json === null ? null : json(Files, row.files_json)
  }

  /** Store a pull request's changed files at the head commit `headSha`, in
   *  place of any stored before */
  saveFiles(threadId: string, headSha: string | null, files: ChangedFile[] | null) {
    this.#db
      .prepare(
        `INSERT INTO pull_files (thread_id, head_sha, files_json) VALUES (?, ?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET
           head_sha = excluded.head_sha,
           files_json = excluded.files_json`,
      )
      .run(threadId, headSha, files && JSON.stringify(files))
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
        id: text(r.id),
        repo: text(r.repo),
        kind: text(r.kind),
        number: Number(r.number),
        updatedAt: text(r.newest_at),
      }))
  }

  /** Each inbox thread's newest sighting, with what the filter rules look at
   *  and the thread's stored timeline when it is fresh for that sighting */
  filterTargets(): FilterTarget[] {
    return this.#db
      .prepare(
        `SELECT t.id, t.repo, t.kind, t.number, t.title, t.author, t.body,
           ts.cleared_through, s.reason, s.updated_at, s.latest_comment_url, s.head_sha,
           tl.events_json
         FROM ${THREADS}
           JOIN sightings s ON s.thread_id = t.id AND s.updated_at = ts.newest_at
           LEFT JOIN timelines tl ON tl.thread_id = t.id AND tl.updated_at >= ts.newest_at
         WHERE ts.inbox = 1
         ORDER BY ts.shown_at DESC, t.id`,
      )
      .all()
      .map((r) => ({
        id: text(r.id),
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

  /** Check threads as the page showed them. Returns each thread whose current
   *  sighting is the one shown, once, with its newest sighting's time (which
   *  is later than the shown one when the newest found only the user's own
   *  activity or adds nothing), and the threads that are unknown or stale. */
  current(shown: ShownThread[]): {
    threads: ShownThread[]
    stale: string[]
    unknown: string[]
  } {
    const get = this.#db.prepare(
      "SELECT shown_at, newest_at FROM thread_state WHERE thread_id = ?",
    )
    const threads = new Map<string, string>()
    const stale: string[] = []
    const unknown: string[] = []
    for (const { id, updatedAt } of shown) {
      const row = get.get(id)
      if (!row) unknown.push(id)
      else if (row.shown_at === updatedAt) threads.set(id, text(row.newest_at))
      else stale.push(id)
    }
    return {
      threads: [...threads].map(([id, updatedAt]) => ({ id, updatedAt })),
      stale,
      unknown,
    }
  }

  /** Record that the user opened a thread's page at its sighting at
   *  `updatedAt`, unless it was opened at a newer one, and has seen the
   *  timeline items `keys` (local only). Returns whether that changed
   *  anything, or null for an unknown thread or sighting. */
  markSeen(threadId: string, updatedAt: string, keys: string[]): boolean | null {
    return this.#tx(() => {
      const sighting = this.#db
        .prepare("SELECT id FROM sightings WHERE thread_id = ? AND updated_at = ?")
        .get(threadId, updatedAt)
      if (!sighting) return null
      const now = new Date().toISOString()
      const open = this.#db.prepare(
        `INSERT INTO thread_opens (thread_id, sighting_id, opened_at) VALUES (?1, ?2, ?3)
         ON CONFLICT (thread_id) DO UPDATE SET
           sighting_id = excluded.sighting_id,
           opened_at = excluded.opened_at
         WHERE ?4 > (SELECT updated_at FROM sightings WHERE id = thread_opens.sighting_id)`,
      )
      const put = this.#db.prepare(
        `INSERT INTO seen_items (thread_id, item_key, seen_at)
         VALUES (?, ?, ?) ON CONFLICT (thread_id, item_key) DO NOTHING`,
      )
      let changes = Number(open.run(threadId, Number(sighting.id), now, updatedAt).changes)
      for (const key of keys) changes += Number(put.run(threadId, key, now).changes)
      return changes > 0
    })
  }

  /** Seen timeline item keys for a thread */
  seenKeys(threadId: string): Set<string> {
    const rows = this.#db
      .prepare("SELECT item_key FROM seen_items WHERE thread_id = ?")
      .all(threadId)
    return new Set(rows.map((r) => text(r.item_key)))
  }

  /** A thread's actions (oldest first), for inspection and tests */
  actionsFor(threadId: string): Action[] {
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
