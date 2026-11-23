// SQLite store (node:sqlite) for sema.
//
// Notifications are kept as sightings, one per (thread_id, updated_at). Every
// user or rule decision is an action, which is never changed, and any action
// can be reversed by a later undo action (see standingIds). Each action may
// own calls: the GitHub requests it needs, whose state only moves forward.
// The schema holds these rules. Thread state (inbox membership, the sighting a
// row shows, and unsubscribed) is derived from sightings and actions by
// #refresh into thread_state, so threads has only what GitHub says about each
// thread's subject.

import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { DatabaseSync, type SQLOutputValue } from "node:sqlite"
import { match, P } from "ts-pattern"
import { z } from "zod"
import {
  Action,
  ActionKind,
  Actor,
  Call,
  CallKind,
  CallState,
  ClearActor,
  DIRECT_REASONS,
  OWN,
  SendFailure,
  ThreadComment,
  ThreadSize,
  ThreadState,
  TimelineEvent,
  UNADDRESSED_REASONS,
  UNSUBSCRIBED,
  Why,
  errorMessage,
  latestCommentOf,
  whyOf,
  type Mode,
  type NewsItem,
  type RetryOutcome,
  type RuleMatch,
  type ShownThread,
  type ThreadContent,
  type ThreadKind,
  type ThreadNotification,
  type ThreadRow,
  type UndoOutcome,
  type UndoResult,
  type UserAct,
} from "./types.ts"

export const SCHEMA_VERSION = 5

/** A list of SQL string literals */
const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(", ")

/** States of a call the sender claimed for a live send */
const CLAIMED = list(["sending", "sent", "failed", "unknown", "throttled"])
/** States of a call that reached GitHub or may have, or was simulated */
const TOLD = list(["sending", "sent", "unknown", "simulated"])

const TABLES = `
  -- What GitHub says about each thread's subject
  CREATE TABLE threads (
    id TEXT PRIMARY KEY,
    repo TEXT NOT NULL,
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
    -- 1 when everything since the thread's previous notification was only the
    -- user's own activity; 0 when someone else acted; null when not judged
    own INTEGER CHECK (own IN (0, 1)),
    UNIQUE (thread_id, updated_at),
    UNIQUE (id, thread_id)
  ) STRICT;
  -- Derived from sightings + actions by Store.#refresh, which alone writes it
  CREATE TABLE thread_state (
    thread_id TEXT PRIMARY KEY REFERENCES threads (id),
    -- The sighting a row shows and its time, and the newest sighting's time.
    -- A row shows the newest sighting caused by someone else, so the shown
    -- sighting is older than the newest when the newest is only the user's
    -- own activity.
    shown_sighting_id INTEGER NOT NULL REFERENCES sightings (id),
    shown_at TEXT NOT NULL,
    newest_at TEXT NOT NULL,
    inbox INTEGER NOT NULL CHECK (inbox IN (0, 1)),
    unsubscribed INTEGER NOT NULL CHECK (unsubscribed IN (0, 1)),
    -- Where the user last cleared the thread: the sighting and actor of the
    -- last standing done or unsubscribe by the user, or done by a rule that
    -- clears for them
    cleared_through TEXT,
    cleared_by TEXT CHECK (cleared_by IN (${list(ClearActor.options)}))
  ) STRICT;
  -- Decisions by the user or a rule, never changed or deleted
  CREATE TABLE actions (
    id INTEGER PRIMARY KEY,
    batch INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    -- The thread's newest sighting when the action was taken
    sighting_id INTEGER NOT NULL,
    at TEXT NOT NULL,
    actor TEXT NOT NULL CHECK (actor IN (${list(Actor.options)})),
    kind TEXT NOT NULL CHECK (kind IN (${list(ActionKind.options)})),
    -- For an undo, the action it reverses, which no other undo reverses
    reverses INTEGER UNIQUE,
    -- For a rule's done, why it acted (a Why as JSON)
    why TEXT,
    UNIQUE (id, thread_id),
    FOREIGN KEY (sighting_id, thread_id) REFERENCES sightings (id, thread_id),
    FOREIGN KEY (reverses, thread_id) REFERENCES actions (id, thread_id),
    CHECK ((kind = 'undo') = (reverses IS NOT NULL)),
    -- A rule only marks done, and says why; the user never has a why
    CHECK (iif(actor = 'user', why IS NULL, kind = 'done' AND why IS NOT NULL))
  ) STRICT;
  CREATE INDEX actions_thread ON actions (thread_id);
  CREATE INDEX actions_batch ON actions (batch);
  CREATE TRIGGER actions_unchanged BEFORE UPDATE ON actions
  BEGIN SELECT RAISE(ABORT, 'An action is never changed'); END;
  CREATE TRIGGER actions_kept BEFORE DELETE ON actions
  BEGIN SELECT RAISE(ABORT, 'An action is never deleted'); END;
  -- GitHub requests that actions need, never deleted
  CREATE TABLE calls (
    id INTEGER PRIMARY KEY,
    action_id INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN (${list(CallKind.options)})),
    -- For a done, the sighting it marks done through
    sighting_id INTEGER,
    -- A call that must be sent first
    after_call INTEGER REFERENCES calls (id),
    -- The earliest time it may be sent
    send_at TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN (${list(CallState.options)})),
    -- When the sender claimed it for a live send
    claimed_at TEXT,
    ended_at TEXT,
    -- The action that cancelled or replaced it
    ended_by INTEGER REFERENCES actions (id),
    error TEXT,
    FOREIGN KEY (action_id, thread_id) REFERENCES actions (id, thread_id),
    FOREIGN KEY (sighting_id, thread_id) REFERENCES sightings (id, thread_id),
    CHECK ((kind = 'done') = (sighting_id IS NOT NULL)),
    CHECK ((claimed_at IS NOT NULL) = (state IN (${CLAIMED}))),
    CHECK ((ended_at IS NULL) = (state IN ('waiting', 'sending'))),
    CHECK ((ended_by IS NOT NULL) = (state IN ('cancelled', 'replaced')))
  ) STRICT;
  -- One waiting call per thread and channel (the done, or the subscription)
  CREATE UNIQUE INDEX calls_waiting ON calls (thread_id, kind = 'done')
    WHERE state = 'waiting';
  CREATE INDEX calls_thread ON calls (thread_id);
  CREATE INDEX calls_action ON calls (action_id);
  CREATE TRIGGER calls_kept BEFORE DELETE ON calls
  BEGIN SELECT RAISE(ABORT, 'A call is never deleted'); END;
  CREATE TRIGGER calls_start_waiting BEFORE INSERT ON calls WHEN NEW.state != 'waiting'
  BEGIN SELECT RAISE(ABORT, 'A call starts waiting'); END;
  -- A call's state moves only forward, through the states of the database's
  -- mode, and an ended call never changes
  CREATE TRIGGER calls_forward BEFORE UPDATE ON calls
  WHEN NOT (
      OLD.state = 'waiting' AND NEW.state IN ('waiting', 'sending', 'simulated',
        'cancelled', 'replaced', 'stale', 'blocked', 'refused', 'expired')
      OR OLD.state = 'sending' AND NEW.state IN ('sent', 'failed', 'unknown', 'throttled')
    )
    OR (SELECT value FROM meta WHERE key = 'mode') = CASE
      WHEN NEW.state = 'simulated' THEN 'live'
      WHEN NEW.state IN (${CLAIMED}) THEN 'simulate'
    END
  BEGIN
    SELECT RAISE(ABORT, 'A call can''t move from ' || OLD.state || ' to ' || NEW.state);
  END;
  CREATE TABLE seen_items (
    thread_id TEXT NOT NULL REFERENCES threads (id),
    item_key TEXT NOT NULL,
    seen_at TEXT NOT NULL,
    PRIMARY KEY (thread_id, item_key)
  ) STRICT;
  CREATE TABLE timelines (
    thread_id TEXT PRIMARY KEY REFERENCES threads (id),
    updated_at TEXT NOT NULL,
    events_json TEXT NOT NULL
  ) STRICT;
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT) STRICT;
`

/** The newest sighting of the thread `thread` (an SQL expression) */
const newestSighting = (thread: string) =>
  `(SELECT id FROM sightings WHERE thread_id = ${thread} ORDER BY updated_at DESC LIMIT 1)`

/** Whether the merged rule has marked the thread `thread` (an SQL expression)
 *  done since someone else last acted on it: at or after its newest sighting
 *  that isn't only the user's own activity. The rule acts once per close, and
 *  a later close by the user follows someone else's activity, such as a
 *  reopen. */
const closeHandled = (thread: string) =>
  `EXISTS (SELECT 1 FROM actions a JOIN sightings s ON s.id = a.sighting_id
     WHERE a.thread_id = ${thread} AND a.actor = 'merged'
       AND s.updated_at >= coalesce((SELECT max(updated_at) FROM sightings
         WHERE thread_id = ${thread} AND own IS NOT 1), ''))`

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
  /** New items since the previous sighting, or null when the timeline was
   *  unavailable or behind the notification */
  news: NewsItem[] | null
  own: boolean | null
  /** What the merged rule records, when the user closed the thread and nobody
   *  else acted since */
  closedOwn?: RuleMatch | null
  /** The first filter rule that matches */
  filter?: RuleMatch | null
  events?: TimelineEvent[] | null
}

/** A thread's content as GET /api/thread has it, without the timeline */
export type ThreadDetail = Omit<ThreadContent, "cleared" | "items">

export interface StoredThread {
  detail: ThreadDetail
  /** The newest sighting, which may be newer than the one the row shows */
  newestUpdatedAt: string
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
  body: string
  /** Whether the user has cleared the thread before */
  cleared: boolean
  reason: string
  updatedAt: string
  latestCommentUrl: string | null
  /** The stored timeline, when fresh for this sighting */
  events: TimelineEvent[] | null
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

/** A call that reached an end state, with its thread */
export interface EndedCall {
  thread: ThreadRef
  kind: CallKind
  state: CallState
  error: string | null
}

/** An action as recorded, with its thread and the waiting calls it ended */
export interface Recorded {
  thread: ThreadRef
  actor: Actor
  kind: ActionKind
  ended: EndedCall[]
}

type Channel = "subscription" | "done"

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

/** A thread row's columns: the thread, and the reason of the sighting it shows */
const ROW_COLUMNS = `t.id, t.repo, t.kind, t.number, t.title, t.url, s.reason, ts.shown_at,
  t.state, t.author, t.labels_json, t.size_json, ts.unsubscribed`

/** Threads with their derived state */
const THREADS = "threads t JOIN thread_state ts ON ts.thread_id = t.id"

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

const endedCall = (thread: ThreadRef, r: Record<string, SQLOutputValue>): EndedCall => ({
  thread,
  kind: CallKind.parse(r.kind),
  state: CallState.parse(r.state),
  error: str(r.error),
})

/** Return IDs of actions not reversed by another standing action. Actions
 *  must be ordered ascending by ID so each action's reversers appear after it. */
export function standingIds(
  actions: readonly { id: number; reverses?: number }[],
): Set<number> {
  const standing = new Set<number>()
  const reversed = new Set<number>()
  for (const a of actions.toReversed()) {
    if (reversed.has(a.id)) continue
    standing.add(a.id)
    if (a.reverses !== undefined) reversed.add(a.reverses)
  }
  return standing
}

/** The channels an action affects: an undo affects those of what it reverses,
 *  and an unsubscribe affects the subscription before the done */
function channelsOf(a: Action, byId: Map<number, Action>): Channel[] {
  return match(a)
    .with({ kind: "undo" }, (u) => channelsOf(byId.get(u.reverses)!, byId))
    .with({ kind: "done" }, () => ["done" as const])
    .with({ kind: "unsubscribe" }, () => ["subscription" as const, "done" as const])
    .exhaustive()
}

/** Whether a standing done or unsubscribe by `actor` is where the user last
 *  cleared the thread */
const clears = (actor: Actor): boolean =>
  match(actor)
    .with("user", "own", "merged", () => true)
    .with("unsubscribed", "filter", () => false)
    .exhaustive()

export class Store {
  /** The mode the database was created in, which is the only one it opens in */
  readonly mode: Mode
  /** The calls of an earlier run that opening the database ended */
  readonly recovered: EndedCall[]
  #db: DatabaseSync
  #lock: DatabaseSync | null = null

  constructor(path: string, mode: Mode) {
    this.mode = mode
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true })
      // Hold an exclusive lock on a sibling file for the life of this store, so
      // only one process at a time can recover or send from this database.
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
      throw new Error(
        `${path} has schema ${version}, and this sema uses schema ${SCHEMA_VERSION}. ${moveAside}`,
      )
    }
    const created = this.meta("mode")
    if (created === null) throw new Error(`${path} has no recorded mode. ${moveAside}`)
    if (created !== mode) {
      throw new Error(
        `${path} was created in ${created} mode, and this sema runs in ${mode} mode. Use another database file for ${mode} mode.`,
      )
    }
    // A call from an earlier run is never sent. A live send it interrupted
    // may or may not have reached GitHub, so its outcome is unknown. Every
    // call it left waiting expires.
    this.recovered = this.#db
      .prepare(
        `UPDATE calls SET state = iif(state = 'sending', 'unknown', 'expired'), ended_at = ?,
           error = iif(state = 'sending', error, ?)
         WHERE state IN ('sending', 'waiting')
         RETURNING thread_id, kind, state, error,
           (SELECT repo FROM threads WHERE id = thread_id) AS repo,
           (SELECT number FROM threads WHERE id = thread_id) AS number`,
      )
      .all(new Date().toISOString(), "Not sent: sema stopped before sending it")
      .map((r) =>
        endedCall({ id: text(r.thread_id), repo: text(r.repo), number: num(r.number) }, r),
      )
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

  #nextBatch(): number {
    return Number(
      this.#db.prepare("SELECT coalesce(max(batch), 0) + 1 AS id FROM actions").get()!.id,
    )
  }

  #actions(where: string, ...params: (string | number)[]): Action[] {
    return this.#db
      .prepare(
        `SELECT id, batch, thread_id AS threadId, sighting_id AS sightingId, at, actor,
           kind, reverses, why
         FROM actions WHERE ${where} ORDER BY id`,
      )
      .all(...params)
      .map((r) => Action.parse(r))
  }

  /** Calls in the order their actions were taken, each action's done after
   *  the subscription call it follows */
  #calls(where: string, ...params: (string | number)[]): Call[] {
    return this.#db
      .prepare(
        `SELECT id, action_id AS actionId, thread_id AS threadId, kind,
           sighting_id AS sightingId, after_call AS afterCall, send_at AS sendAt, state,
           claimed_at AS claimedAt, ended_at AS endedAt, ended_by AS endedBy, error
         FROM calls WHERE ${where} ORDER BY action_id, kind = 'done', id`,
      )
      .all(...params)
      .map((r) => Call.parse(r))
  }

  /** Derive a thread's state from its sightings and actions: what the user
   *  wants, the call each channel needs so that GitHub has been told that
   *  (`needs`), and the latest action that affects each channel */
  #derive(threadId: string) {
    const db = this.#db
    const sightings = db
      .prepare(
        "SELECT id, updated_at, own FROM sightings WHERE thread_id = ? ORDER BY updated_at",
      )
      .all(threadId)
    if (!sightings.length) return null

    const updatedAtById = new Map(sightings.map((n) => [Number(n.id), text(n.updated_at)]))

    const actions = this.#actions("thread_id = ?", threadId)
    const byId = new Map(actions.map((a) => [a.id, a]))
    const standingSet = standingIds(actions)
    const standing = actions.filter((a) => standingSet.has(a.id))

    // A standing unsubscribe is also the user's clear at its sighting
    const cleared = standing.findLast((a) => a.kind !== "undo")
    const clearedThrough = cleared ? updatedAtById.get(cleared.sightingId)! : null
    // Every sighting after the last standing clear is in the inbox, own
    // activity included: the own rule's done is what clears it, so undoing
    // that done brings the thread back.
    const unresolved = sightings.filter((n) => text(n.updated_at) > (clearedThrough ?? ""))
    const inbox = unresolved.length > 0
    // The row shows the newest sighting caused by someone else, among the
    // unresolved ones when the thread is in the inbox.
    const candidates = inbox ? unresolved : sightings
    const shown = candidates.findLast((n) => n.own !== 1) ?? candidates.at(-1)!
    const unsubscribed = standing.some((a) => a.kind === "unsubscribe")
    const userClear = standing.findLast((a) => a.kind !== "undo" && clears(a.actor))

    const told = this.#calls(`thread_id = ? AND state IN (${TOLD})`, threadId)
    const subscription = told.findLast((c) => c.kind !== "done")?.kind
    const doneThrough =
      told
        .flatMap((c) => (c.sightingId === null ? [] : [updatedAtById.get(c.sightingId)!]))
        .sort()
        .at(-1) ?? ""
    const t = db
      .prepare("SELECT kind, repo, number FROM threads WHERE id = ?")
      .get(threadId)!
    const thread = { id: threadId, repo: text(t.repo), number: num(t.number) }
    const needs: Record<Channel, CallKind | null> = {
      subscription:
        t.kind === "Release" || unsubscribed === (subscription === "unsubscribe")
          ? null
          : unsubscribed
            ? "unsubscribe"
            : "subscribe",
      done:
        !inbox && clearedThrough !== null && clearedThrough > doneThrough ? "done" : null,
    }
    const latest: Partial<Record<Channel, number>> = {}
    for (const a of actions) for (const c of channelsOf(a, byId)) latest[c] = a.id

    return {
      thread,
      sightings,
      byId,
      cleared,
      unresolved,
      inbox,
      shown,
      unsubscribed,
      userClear,
      updatedAtById,
      told,
      needs,
      latest,
    }
  }

  /** Recompute derived columns for one thread. With `queue`, an action that
   *  was just appended or has a failed call to retry, also queue the calls it
   *  needs: on each channel the action affects and no later action does, end
   *  the waiting call, and add a call where what the user wants differs from
   *  what GitHub has been told. Returns the thread, how many calls it added,
   *  and the waiting calls it ended. */
  #refresh(threadId: string, queue?: { id: number; delayMs: number }) {
    const db = this.#db
    const d = this.#derive(threadId)
    if (!d)
      return { thread: null, unsubscribed: false, unresolved: [], queued: 0, ended: [] }

    let queued = 0
    const ended: EndedCall[] = []
    if (queue) {
      const action = d.byId.get(queue.id)!
      const now = new Date().toISOString()
      const end = db.prepare(
        `UPDATE calls SET state = ?, ended_at = ?, ended_by = ?
         WHERE thread_id = ? AND state = 'waiting' AND (kind = 'done') = ?
         RETURNING kind, state, error`,
      )
      const put = db.prepare(
        `INSERT INTO calls (action_id, thread_id, kind, sighting_id, after_call, send_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      // A subscription call follows one still in flight, so it goes out only
      // if that one did, and an unsubscribe's done follows the subscription
      // call it adds
      const inFlight = d.told.findLast((c) => c.kind !== "done" && c.state === "sending")
      let previous: number | null = null
      for (const channel of channelsOf(action, d.byId)) {
        if (d.latest[channel] !== action.id) continue
        ended.push(
          ...end
            .all(
              action.kind === "undo" ? "cancelled" : "replaced",
              now,
              action.id,
              threadId,
              channel === "done" ? 1 : 0,
            )
            .map((r) => endedCall(d.thread, r)),
        )
        const call = d.needs[channel]
        if (!call) continue
        previous = Number(
          put.run(
            action.id,
            threadId,
            call,
            call === "done" ? d.cleared!.sightingId : null,
            channel === "done" ? previous : (inFlight?.id ?? null),
            new Date(Date.now() + queue.delayMs).toISOString(),
          ).lastInsertRowid,
        )
        queued++
      }
    }

    const { shown, sightings, userClear } = d
    db.prepare(
      `INSERT OR REPLACE INTO thread_state (thread_id, shown_sighting_id, shown_at,
         newest_at, inbox, unsubscribed, cleared_through, cleared_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      threadId,
      Number(shown.id),
      text(shown.updated_at),
      text(sightings.at(-1)!.updated_at),
      d.inbox ? 1 : 0,
      d.unsubscribed ? 1 : 0,
      userClear ? d.updatedAtById.get(userClear.sightingId)! : null,
      userClear?.actor ?? null,
    )

    return {
      thread: d.thread,
      unsubscribed: d.unsubscribed,
      unresolved: d.unresolved.map((n) => text(n.updated_at)),
      queued,
      ended,
    }
  }

  #append(
    actor: Actor,
    actions: { threadId: string; kind: ActionKind; reverses?: number; why?: Why }[],
    delayMs: number,
  ): { batch: number; recorded: Recorded[] } {
    const batch = this.#nextBatch()
    const put = this.#db.prepare(
      `INSERT INTO actions (batch, thread_id, sighting_id, at, actor, kind, reverses, why)
       VALUES (?, ?, ${newestSighting("?")}, ?, ?, ?, ?, ?)`,
    )
    const recorded = actions.map((a) => {
      const { lastInsertRowid } = put.run(
        batch,
        a.threadId,
        a.threadId,
        new Date().toISOString(),
        actor,
        a.kind,
        a.reverses ?? null,
        a.why ? JSON.stringify(a.why) : null,
      )
      const { thread, ended } = this.#refresh(a.threadId, {
        id: Number(lastInsertRowid),
        delayMs,
      })
      return { thread: thread!, actor, kind: a.kind, ended }
    })
    return { batch, recorded }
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

  /** Previous sighting timestamp strictly before `updatedAt`, or null for first sighting */
  previousSeen(threadId: string, updatedAt: string): string | null {
    const row = this.#db
      .prepare(
        "SELECT max(updated_at) AS at FROM sightings WHERE thread_id = ? AND updated_at < ?",
      )
      .get(threadId, updatedAt)
    return str(row?.at)
  }

  /** Newest sighting timestamp per thread ID */
  updatedAts(): Map<string, string> {
    const rows = this.#db.prepare("SELECT thread_id, newest_at FROM thread_state").all()
    return new Map(rows.map((r) => [text(r.thread_id), text(r.newest_at)]))
  }

  /** Record a fetched notification sighting, persist any timeline, and apply
   *  automatic rules (a thread the user merged or closed, non-addressed
   *  activity on an unsubscribed thread, own-activity-only notification).
   *  Returns whether the sighting is new, and the rule's done when one acted. */
  record(
    n: ThreadNotification,
    fetched: FetchedSighting,
    delayMs: number,
  ): { sighted: boolean; recorded: Recorded[] } {
    const { updatedAt } = n
    return this.#tx(() => {
      const now = new Date().toISOString()
      this.#db
        .prepare(
          `INSERT INTO threads (
             id, repo, kind, number, url, title, state, author,
             labels_json, size_json, body, body_html, comment_json
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET
             repo = excluded.repo,
             url = excluded.url,
             title = excluded.title,
             state = excluded.state,
             author = coalesce(excluded.author, threads.author),
             labels_json = excluded.labels_json,
             size_json = excluded.size_json,
             body = excluded.body,
             body_html = excluded.body_html,
             comment_json = excluded.comment_json`,
        )
        .run(
          n.id,
          fetched.repo,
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
        )

      if (fetched.events) this.saveTimeline(n.id, updatedAt, fetched.events)

      const { changes } = this.#db
        .prepare(
          `INSERT INTO sightings (thread_id, updated_at, polled_at, reason, latest_comment_url, own)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        )
        .run(
          n.id,
          updatedAt,
          now,
          n.reason,
          latestCommentOf(n),
          fetched.own === null ? null : Number(fetched.own),
        )

      const { unsubscribed, unresolved } = this.#refresh(n.id)
      const sighted = changes > 0
      // Rules judge only a new sighting that is the thread's newest, so the
      // done they append (bound to the newest sighting) covers what they judged.
      if (!sighted || unresolved.at(-1) !== updatedAt) return { sighted, recorded: [] }
      // The unsubscribed, own, and filter rules clear a sighting only when it
      // is the thread's sole unresolved one, so they never clear an earlier
      // sighting.
      const sole = unresolved.length === 1
      const addressed = this.#addressed(n.id, updatedAt)
      const { news, filter } = fetched
      const quiet =
        UNADDRESSED_REASONS.has(n.reason) && !!news && news.every((e) => !e.mentionsYou)
      const [actor, ruleMatch]: [Actor, RuleMatch] | [null, null] =
        fetched.closedOwn && !addressed && !this.#closeHandled(n.id)
          ? ["merged", fetched.closedOwn]
          : sole && unsubscribed && quiet
            ? ["unsubscribed", UNSUBSCRIBED]
            : sole && fetched.own && !addressed
              ? ["own", OWN]
              : sole && filter
                ? ["filter", filter]
                : [null, null]
      if (!actor) return { sighted, recorded: [] }
      const why = whyOf(ruleMatch, { reason: n.reason, title: fetched.title }, news)
      const { recorded } = this.#append(
        actor,
        [{ threadId: n.id, kind: "done", why }],
        delayMs,
      )
      return { sighted, recorded }
    })
  }

  /** Whether a sighting newly addresses the user: its reason is a direct one,
   *  and the thread's previous sighting has another reason or there is none.
   *  GitHub repeats a direct reason on later notifications, so only a first
   *  one or a change to one means a new address, which may have no timeline
   *  event. */
  #addressed(threadId: string, updatedAt: string): boolean {
    const row = this.#db
      .prepare(
        `SELECT reason, (
           SELECT p.reason FROM sightings p
           WHERE p.thread_id = s.thread_id AND p.updated_at < s.updated_at
           ORDER BY p.updated_at DESC LIMIT 1
         ) AS previous
         FROM sightings s WHERE thread_id = ? AND updated_at = ?`,
      )
      .get(threadId, updatedAt)
    return !!row && DIRECT_REASONS.has(text(row.reason)) && row.previous !== row.reason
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
           AND t.state NOT IN ('open', 'draft')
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

  /** Mark inbox threads done as one batch for a rule's sweep, each only while
   *  `updatedAt` is still its newest sighting and unresolved: for the merged
   *  rule, unless that rule has handled the close (see closeHandled) or that
   *  sighting newly addresses the user, and for a filter, only while that
   *  sighting is the thread's sole unresolved one. Returns the dones. */
  markDone(
    actor: "merged" | "filter",
    threads: { id: string; updatedAt: string; why: Why }[],
    delayMs: number,
  ): Recorded[] {
    return this.#tx(() => {
      const todo = threads.filter((t) => {
        const { unresolved } = this.#refresh(t.id)
        return (
          unresolved.at(-1) === t.updatedAt &&
          match(actor)
            .with(
              "merged",
              () => !this.#closeHandled(t.id) && !this.#addressed(t.id, t.updatedAt),
            )
            .with("filter", () => unresolved.length === 1)
            .exhaustive()
        )
      })
      return this.#append(
        actor,
        todo.map((t) => ({ threadId: t.id, kind: "done" as const, why: t.why })),
        delayMs,
      ).recorded
    })
  }

  /** Set each known listed thread's repo to the name in the listing */
  setListedRepos(listed: readonly ThreadNotification[]) {
    const stmt = this.#db.prepare("UPDATE threads SET repo = ? WHERE id = ? AND repo != ?")
    this.#tx(() => {
      for (const n of listed) stmt.run(n.repo, n.id, n.repo)
    })
  }

  /** Current inbox threads, newest activity first */
  inboxRows(): ThreadRow[] {
    return this.#db
      .prepare(
        `SELECT ${ROW_COLUMNS} FROM ${THREADS} JOIN sightings s ON s.id = ts.shown_sighting_id
         WHERE ts.inbox = 1
         ORDER BY ts.shown_at DESC, t.id`,
      )
      .all()
      .map(rowOf)
  }

  /** Full stored data for one thread */
  threadData(threadId: string): StoredThread | null {
    const r = this.#db
      .prepare(
        `SELECT ${ROW_COLUMNS}, ts.inbox, t.body, t.body_html, t.comment_json,
           ts.newest_at, ts.cleared_through, ts.cleared_by
         FROM ${THREADS} JOIN sightings s ON s.id = ts.shown_sighting_id
         WHERE t.id = ?`,
      )
      .get(threadId)
    if (!r) return null
    return {
      detail: {
        ...rowOf(r),
        inbox: r.inbox === 1,
        body: str(r.body),
        bodyHtml: str(r.body_html),
        comment: r.comment_json ? json(ThreadComment, r.comment_json) : null,
      },
      newestUpdatedAt: text(r.newest_at),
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
           ts.cleared_through, s.reason, s.updated_at, s.latest_comment_url, tl.events_json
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
        body: str(r.body) ?? "",
        cleared: r.cleared_through !== null,
        reason: text(r.reason),
        updatedAt: text(r.updated_at),
        latestCommentUrl: str(r.latest_comment_url),
        events: r.events_json === null ? null : json(Events, r.events_json),
      }))
  }

  /** Record a user action (`done`, or `unsubscribe`, which also marks done)
   *  on one or more threads as a single undoable batch, once for a thread
   *  listed more than once. When a thread is unknown, or its current sighting
   *  is not the one the user was shown, records nothing and returns those
   *  threads as unknown or stale. */
  act(
    shown: ShownThread[],
    act: UserAct,
    delayMs: number,
  ): { batch: number | null; stale: string[]; unknown: string[]; recorded: Recorded[] } {
    return this.#tx(() => {
      const current = this.#db.prepare(
        "SELECT shown_at FROM thread_state WHERE thread_id = ?",
      )
      const ids = new Set<string>()
      const stale: string[] = []
      const unknown: string[] = []
      for (const { id, updatedAt } of shown) {
        const row = current.get(id)
        if (!row) unknown.push(id)
        else if (row.shown_at === updatedAt) ids.add(id)
        else stale.push(id)
      }
      if (stale.length || unknown.length || !ids.size) {
        return { batch: null, stale, unknown, recorded: [] }
      }
      const appended = this.#append(
        "user",
        [...ids].map((threadId) => ({ threadId, kind: act })),
        delayMs,
      )
      return { ...appended, stale, unknown }
    })
  }

  /** Reverse the standing actions of `batch`, and say what that did per thread
   *  and which undos it recorded */
  undo(batch: number, delayMs: number): { threads: UndoResult[]; recorded: Recorded[] } {
    return this.#tx(() => {
      const told = this.#db.prepare(
        `SELECT 1 FROM calls WHERE action_id = ? AND state IN (${TOLD})`,
      )
      const threadIds = new Set(this.#actions("batch = ?", batch).map((a) => a.threadId))
      const results = [...threadIds].map((id) => {
        const actions = this.#actions("thread_id = ?", id)
        const standing = standingIds(actions)
        const reversedBy = new Map(
          actions.flatMap((a) => (a.kind === "undo" ? [[a.reverses, a.id] as const] : [])),
        )
        const targets = actions.filter((a) => a.batch === batch && standing.has(a.id))
        const outcome: UndoOutcome = !targets.length
          ? "nothing"
          : targets.some((a) => told.get(a.id))
            ? "alreadySent"
            : "undone"
        // An action is reversed at most once, so a target that an undo of its
        // undo restored is reversed through the last undo of that chain
        const reverses = targets.map((a) => {
          let last = a.id
          while (reversedBy.has(last)) last = reversedBy.get(last)!
          return last
        })
        return { id, outcome, reverses }
      })
      const undos = results.flatMap((r) =>
        r.reverses.map((reverses) => ({ threadId: r.id, kind: "undo" as const, reverses })),
      )
      return {
        threads: results.map(({ id, outcome }) => ({ id, outcome })),
        recorded: this.#append("user", undos, delayMs).recorded,
      }
    })
  }

  /** When the first of `batch`'s waiting calls is due (ms), or null if none is */
  sendAt(batch: number): number | null {
    const { at } = this.#db
      .prepare(
        `SELECT min(c.send_at) AS at FROM calls c JOIN actions a ON a.id = c.action_id
         WHERE a.batch = ? AND c.state = 'waiting'`,
      )
      .get(batch)!
    return at === null ? null : Date.parse(text(at))
  }

  /** Record timeline item keys the user has seen in a thread (local only) */
  markSeen(threadId: string, keys: string[]): boolean {
    return this.#tx(() => {
      if (!this.hasThread(threadId)) return false
      if (!keys.length) return true
      const now = new Date().toISOString()
      const put = this.#db.prepare(
        `INSERT INTO seen_items (thread_id, item_key, seen_at)
         VALUES (?, ?, ?) ON CONFLICT (thread_id, item_key) DO NOTHING`,
      )
      for (const key of keys) put.run(threadId, key, now)
      return true
    })
  }

  /** Seen timeline item keys for a thread */
  seenKeys(threadId: string): Set<string> {
    const rows = this.#db
      .prepare("SELECT item_key FROM seen_items WHERE thread_id = ?")
      .all(threadId)
    return new Set(rows.map((r) => text(r.item_key)))
  }

  /** Waiting calls whose send time has passed */
  due(): Call[] {
    return this.#calls("state = 'waiting' AND send_at <= ?", new Date().toISOString())
  }

  /** Earliest send time in ms of waiting calls */
  nextSendAt(): number | null {
    const { at } = this.#db
      .prepare("SELECT min(send_at) AS at FROM calls WHERE state = 'waiting'")
      .get()!
    return at === null ? null : Date.parse(text(at))
  }

  /** Delay waiting calls until at least `until` (ms) */
  postpone(until: number) {
    this.#db
      .prepare("UPDATE calls SET send_at = max(send_at, ?) WHERE state = 'waiting'")
      .run(new Date(until).toISOString())
  }

  /** The only way to start a send: move a waiting call whose send time has
   *  passed to `sending` (live) or `simulated` (simulate), and return the new
   *  state. A call that follows another that did not go out is `blocked`
   *  instead, a done whose thread has since received a newer sighting is
   *  `stale`, and with a `refusal` the call is `refused`. A call whose
   *  predecessor is still waiting or sending stays waiting, and null is
   *  returned. */
  claim(
    call: Call,
    refusal: string | null,
  ): { state: CallState; error: string | null } | null {
    const row = this.#db
      .prepare(
        `WITH next AS (
           SELECT c.id, CASE
               WHEN p.state NOT IN ('sent', 'simulated') THEN 'blocked'
               WHEN c.kind = 'done' AND c.sighting_id != ${newestSighting("c.thread_id")}
                 THEN 'stale'
               WHEN :refusal IS NOT NULL THEN 'refused'
               ELSE :claimed
             END AS state,
             'Not sent: the ' || p.kind || ' before it is ' || p.state AS blocker
           FROM calls c LEFT JOIN calls p ON p.id = c.after_call
           WHERE c.id = :id AND c.state = 'waiting' AND c.send_at <= :now
             AND coalesce(p.state NOT IN ('waiting', 'sending'), true)
         )
         UPDATE calls SET
           state = next.state,
           claimed_at = iif(next.state = 'sending', :now, NULL),
           ended_at = iif(next.state = 'sending', NULL, :now),
           error = CASE next.state WHEN 'blocked' THEN next.blocker
             WHEN 'refused' THEN :refusal END
         FROM next WHERE calls.id = next.id
         RETURNING calls.state, calls.error`,
      )
      .get({
        id: call.id,
        now: new Date().toISOString(),
        refusal,
        claimed: this.mode === "live" ? "sending" : "simulated",
      })
    return row ? { state: CallState.parse(row.state), error: str(row.error) } : null
  }

  /** Record a live send's outcome */
  finish(call: Call, outcome: "sent" | { state: "failed" | "unknown"; error: string }) {
    const [state, error] = match<typeof outcome, [CallState, string | null]>(outcome)
      .with("sent", () => ["sent", null])
      .with({ state: P._ }, (o) => [o.state, o.error])
      .exhaustive()
    this.#db
      .prepare("UPDATE calls SET state = ?, ended_at = ?, error = ? WHERE id = ?")
      .run(state, new Date().toISOString(), error, call.id)
  }

  /** Record that GitHub throttled a live send, and send it again with a new call
   *  for the same action at `at` (ms), which the calls that followed it then
   *  follow. A later action that put a waiting call on the same channel while
   *  it was sending has already taken its place, so it gets no retry. Holds
   *  back the other waiting calls until `at` too. */
  throttle(call: Call, at: number, error: string) {
    this.#tx(() => {
      this.#db
        .prepare(
          "UPDATE calls SET state = 'throttled', ended_at = ?, error = ? WHERE id = ?",
        )
        .run(new Date().toISOString(), error, call.id)
      const retried = this.#db
        .prepare(
          `INSERT INTO calls (action_id, thread_id, kind, sighting_id, after_call, send_at)
           SELECT action_id, thread_id, kind, sighting_id, after_call, ? FROM calls WHERE id = ?
           ON CONFLICT DO NOTHING
           RETURNING id`,
        )
        .get(new Date(at).toISOString(), call.id)
      if (retried) {
        this.#db
          .prepare(
            "UPDATE calls SET after_call = ? WHERE after_call = ? AND state = 'waiting'",
          )
          .run(Number(retried.id), call.id)
      }
      this.postpone(at)
    })
  }

  /** Calls that did not go out or have an unknown outcome, except those on a
   *  channel that a later action on the thread affects (an undo or a new
   *  action) or that a later call on the thread replaces, and those that did
   *  not go out on a channel where GitHub has been told what the user wants */
  failures(): SendFailure[] {
    const title = this.#db.prepare("SELECT title FROM threads WHERE id = ?")
    return this.#calls(
      `state IN (${list(SendFailure.shape.github.options)}) AND NOT EXISTS (
         SELECT 1 FROM calls n WHERE n.thread_id = calls.thread_id
           AND (n.kind = 'done') = (calls.kind = 'done') AND n.id > calls.id)`,
    )
      .filter((c) => {
        const d = this.#derive(c.threadId)
        const channel = c.kind === "done" ? "done" : "subscription"
        return (
          d?.latest[channel] === c.actionId &&
          (c.state === "unknown" || d.needs[channel] !== null)
        )
      })
      .map((c) => ({
        id: c.id,
        threadId: c.threadId,
        title: text(title.get(c.threadId)?.title),
        call: c.kind,
        github: SendFailure.shape.github.parse(c.state),
        error: c.error,
      }))
  }

  /** Retry a listed failure: queue its action's calls again through the
   *  reconciliation that follows an action (see #refresh), to be sent at once
   *  and claimed like any other. A failure whose outcome is unknown is
   *  refused, since its request may have reached GitHub. */
  retry(callId: number): RetryOutcome {
    return this.#tx(() => {
      const failure = this.failures().find((f) => f.id === callId)
      if (!failure) return "nothing"
      if (failure.github === "unknown") return "unknown"
      const [call] = this.#calls("id = ?", callId)
      const { queued } = this.#refresh(call!.threadId, { id: call!.actionId, delayMs: 0 })
      return queued ? "queued" : "nothing"
    })
  }

  /** A thread's actions (oldest first), for inspection and tests */
  actionsFor(threadId: string): Action[] {
    return this.#actions("thread_id = ?", threadId)
  }

  /** A thread's calls in the order they are sent, for inspection and tests */
  callsFor(threadId: string): Call[] {
    return this.#calls("thread_id = ?", threadId)
  }

  close() {
    this.#db.close()
    this.#lock?.close()
  }
}
