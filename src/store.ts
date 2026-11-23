// SQLite store (node:sqlite) for sema.
//
// Notifications are kept per (thread_id, updated_at) sighting with a compact
// input snapshot, and every user or rule action is appended to the journal so
// any action can be reversed via liveIds. Thread state (inbox membership,
// cleared_through, unsubscribed, and GitHub sync progress) is derived from
// notifications and journal entries by #refresh.

import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { DatabaseSync, type SQLOutputValue } from "node:sqlite"
import { match, P } from "ts-pattern"
import { z } from "zod"
import {
  Act,
  Actor,
  Call,
  DIRECT_REASONS,
  GithubState,
  Origin,
  SendFailure,
  ThreadComment,
  ThreadSize,
  ThreadState,
  TimelineEvent,
  UNADDRESSED_REASONS,
  canonicalIso,
  errorMessage,
  type JournalEntry,
  type NotificationReason,
  type OpenWhat,
  type ShownThread,
  type SightingSnapshot,
  type ThreadKind,
  type ThreadNotification,
  type ThreadRow,
  type UndoOutcome,
  type UndoResult,
  type UserAct,
} from "./types.ts"

export const SCHEMA_VERSION = 2

const TABLES = `
  CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    subject_api_url TEXT,
    repo TEXT NOT NULL,
    kind TEXT NOT NULL,
    number INTEGER,
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    state TEXT,
    author TEXT,
    labels_json TEXT NOT NULL,
    size_json TEXT,
    body TEXT,
    body_html TEXT,
    comment_json TEXT,
    first_seen TEXT NOT NULL,
    -- Derived from notifications + journal by Store.#refresh
    latest INTEGER,
    updated_at TEXT,
    inbox INTEGER NOT NULL DEFAULT 0,
    unsubscribed INTEGER NOT NULL DEFAULT 0,
    cleared_through TEXT,
    cleared_by TEXT,
    subscribed INTEGER,
    done_through TEXT
  );
  CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads (id),
    updated_at TEXT NOT NULL,
    seen_at TEXT NOT NULL,
    reason TEXT NOT NULL,
    snapshot_json TEXT NOT NULL,
    -- 1 when everything since the thread's previous notification was only the
    -- user's own activity; 0 when someone else acted; null when not judged
    own INTEGER,
    UNIQUE (thread_id, updated_at)
  );
  CREATE INDEX IF NOT EXISTS notifications_thread ON notifications (thread_id, updated_at);
  CREATE TABLE IF NOT EXISTS journal (
    id INTEGER PRIMARY KEY,
    batch INTEGER NOT NULL,
    thread_id TEXT NOT NULL REFERENCES threads (id),
    at TEXT NOT NULL,
    actor TEXT NOT NULL,
    what TEXT NOT NULL,
    notification_id INTEGER NOT NULL REFERENCES notifications (id),
    reverses INTEGER REFERENCES journal (id),
    call TEXT,
    origin TEXT NOT NULL,
    github TEXT NOT NULL,
    send_at INTEGER,
    sent_at TEXT,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS journal_thread ON journal (thread_id);
  CREATE INDEX IF NOT EXISTS journal_github ON journal (github);
  CREATE INDEX IF NOT EXISTS journal_batch ON journal (batch);
  CREATE TABLE IF NOT EXISTS seen_items (
    thread_id TEXT NOT NULL REFERENCES threads (id),
    item_key TEXT NOT NULL,
    seen_at TEXT NOT NULL,
    PRIMARY KEY (thread_id, item_key)
  );
  CREATE TABLE IF NOT EXISTS opens (
    id INTEGER PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads (id),
    at TEXT NOT NULL,
    what TEXT NOT NULL,
    item_key TEXT
  );
  CREATE INDEX IF NOT EXISTS opens_thread ON opens (thread_id);
  CREATE TABLE IF NOT EXISTS timelines (
    thread_id TEXT PRIMARY KEY REFERENCES threads (id),
    updated_at TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    events_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`

const NEWEST_NOTE =
  "(SELECT id FROM notifications WHERE thread_id = ? ORDER BY updated_at DESC LIMIT 1)"

/** Calls that reached GitHub or may have */
const GONE: readonly GithubState[] = ["sending", "sent", "unknown"]
const GONE_OR_SIMULATED: readonly GithubState[] = [...GONE, "simulated"]

export interface SendOptions {
  delayMs: number
  origin: Origin
}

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
  snapshot: SightingSnapshot
  own: boolean | null
  mergedOwn?: boolean
  events?: TimelineEvent[] | null
}

export interface StoredThread {
  id: string
  repo: string
  kind: ThreadKind
  number: number | null
  url: string
  title: string
  reason: NotificationReason
  updatedAt: string
  newestUpdatedAt: string
  state: ThreadState | null
  author: string | null
  labels: string[]
  size: ThreadSize | null
  inbox: boolean
  unsubscribed: boolean
  body: string | null
  bodyHtml: string | null
  comment: ThreadComment | null
  clearedSince: string | null
  clearedActor: Actor | null
}

export interface InboxFilterContext {
  body: string
  clearedSince: string | null
  clearedActor: Actor | null
  events: TimelineEvent[] | null
}

export interface TimelineTarget {
  id: string
  repo: string
  kind: string
  number: number
  updatedAt: string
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
const json = <T>(schema: z.ZodType<T>, v: Value): T => schema.parse(JSON.parse(text(v)))
const Labels = z.array(z.string())
const Events = z.array(TimelineEvent)

/** Return IDs of entries not reversed by another live entry. Entries must be
 *  ordered ascending by ID so each entry's reversers appear after it. */
export function liveIds(
  entries: readonly { id: number; reverses: number | null }[],
): Set<number> {
  const live = new Set<number>()
  const reversed = new Set<number>()
  for (const e of entries.toReversed()) {
    if (reversed.has(e.id)) continue
    live.add(e.id)
    if (e.reverses !== null) reversed.add(e.reverses)
  }
  return live
}

function channelOf(e: JournalEntry, byId: Map<number, JournalEntry>): Channel {
  return match<Act, Channel>(e.what)
    .with("undo", () => channelOf(byId.get(e.reverses!)!, byId))
    .with("done", () => "done")
    .with("unsubscribe", () => "subscription")
    .exhaustive()
}

/** Whether a live done by `actor` is where the user last cleared the thread */
const clears = (actor: Actor): boolean =>
  match(actor)
    .with("user", "own", "merged", () => true)
    .with("rule", () => false)
    .exhaustive()

export class Store {
  #db: DatabaseSync
  #lock: DatabaseSync | null = null
  #path: string
  #timelines = new Map<string, { updatedAt: string; events: TimelineEvent[] }>()

  constructor(path: string) {
    this.#path = path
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
    if (version > SCHEMA_VERSION) {
      throw new Error(`${path} is from a newer sema (schema ${version})`)
    }
    if (version > 0 && version < SCHEMA_VERSION) {
      this.backup(`schema-${version}`)
    }
    // Schema 1 had no origin. Every entry it holds came from the import or a
    // simulate run, so none is live, and a `sent` there was only simulated.
    if (version === 1) {
      this.#tx(() => {
        this.#db.exec(`
          ALTER TABLE journal ADD COLUMN origin TEXT NOT NULL DEFAULT 'simulate';
          UPDATE journal SET github = 'simulated' WHERE github = 'sent';
          UPDATE journal SET github = 'none', call = NULL, send_at = NULL WHERE github = 'held';
          PRAGMA user_version = ${SCHEMA_VERSION};`)
        this.#refreshAll()
      })
    }
    this.#db.exec(`${TABLES} PRAGMA user_version = ${SCHEMA_VERSION};`)
    // A live send interrupted by a crash may or may not have reached GitHub,
    // so it is never sent again. An interrupted simulation can simply rerun.
    this.#db
      .exec(`UPDATE journal SET github = 'unknown' WHERE github = 'sending' AND origin = 'live';
      UPDATE journal SET github = 'waiting' WHERE github = 'sending'`)
  }

  /** Create a point-in-time SQLite backup next to the database file */
  backup(change: string) {
    if (this.#path === ":memory:") return
    const time = new Date().toISOString().replace(/[:.]/g, "-")
    this.#db.prepare("VACUUM INTO ?").run(`${this.#path}.pre-${change}-${time}`)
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
      this.#db.prepare("SELECT coalesce(max(id), 0) + 1 AS id FROM journal").get()!.id,
    )
  }

  #entries(where: string, ...params: (string | number)[]): JournalEntry[] {
    return this.#db
      .prepare(`SELECT * FROM journal WHERE ${where} ORDER BY id`)
      .all(...params)
      .map((r) => ({
        id: Number(r.id),
        batch: Number(r.batch),
        threadId: text(r.thread_id),
        at: text(r.at),
        actor: Actor.parse(r.actor),
        what: Act.parse(r.what),
        notificationId: Number(r.notification_id),
        reverses: r.reverses === null ? null : Number(r.reverses),
        // A call sema doesn't know reads as no call, which write() refuses
        call: Call.nullable().catch(null).parse(r.call),
        origin: Origin.parse(r.origin),
        github: GithubState.parse(r.github),
        sendAt: r.send_at === null ? null : Number(r.send_at),
        sentAt: str(r.sent_at),
        error: str(r.error),
      }))
  }

  /** Recompute derived columns for one thread; if `added` is given, also
   *  compute its outbound GitHub call and supersede older unsent calls on the
   *  same channel. */
  #refresh(threadId: string, added?: { id: number } & SendOptions) {
    const db = this.#db
    const notes = db
      .prepare(
        "SELECT id, updated_at, own FROM notifications WHERE thread_id = ? ORDER BY updated_at",
      )
      .all(threadId)
    if (!notes.length) return { unsubscribed: false, unresolved: [] }

    const updatedAtById = new Map(notes.map((n) => [Number(n.id), text(n.updated_at)]))

    const entries = this.#entries("thread_id = ?", threadId)
    const byId = new Map(entries.map((e) => [e.id, e]))
    const live = liveIds(entries)

    const done = entries.findLast((e) => live.has(e.id) && e.what === "done")
    const clearedThrough = done ? updatedAtById.get(done.notificationId)! : null
    // Every sighting after the last live done is in the inbox, own activity
    // included: the own rule's done is what clears it, so undoing that done
    // brings the thread back.
    const unresolved = notes.filter((n) => text(n.updated_at) > (clearedThrough ?? ""))
    const inbox = unresolved.length > 0
    // The row shows the newest sighting caused by someone else, among the
    // unresolved ones when the thread is in the inbox.
    const shown = inbox ? unresolved : notes
    const latest = shown.findLast((n) => n.own !== 1) ?? shown.at(-1)!
    const unsubscribed = entries.some((e) => live.has(e.id) && e.what === "unsubscribe")

    const gone = entries.filter((e) => GONE.includes(e.github))
    const subscription = gone.findLast(
      (e) => e.call === "subscribe" || e.call === "unsubscribe",
    )?.call
    const doneThrough =
      gone
        .filter((e) => e.call === "done")
        .map((e) => updatedAtById.get(e.notificationId)!)
        .sort()
        .at(-1) ?? null

    if (added) {
      const e = byId.get(added.id)!
      const channel = channelOf(e, byId)
      const { kind } = db.prepare("SELECT kind FROM threads WHERE id = ?").get(threadId)!
      e.call = match<Channel, Call | null>(channel)
        .with("subscription", () =>
          kind === "Release" || unsubscribed === (subscription === "unsubscribe")
            ? null
            : unsubscribed
              ? "unsubscribe"
              : "subscribe",
        )
        .with("done", () =>
          !inbox && clearedThrough !== null && clearedThrough > (doneThrough ?? "")
            ? "done"
            : null,
        )
        .exhaustive()
      e.github = e.call ? "waiting" : "none"
      e.sendAt = e.call ? Date.now() + added.delayMs : null
      db.prepare("UPDATE journal SET call = ?, github = ?, send_at = ? WHERE id = ?").run(
        e.call,
        e.github,
        e.sendAt,
        e.id,
      )
    }

    const lastByChannel = new Map<Channel, number>()
    for (const e of entries) lastByChannel.set(channelOf(e, byId), e.id)
    const supersede = db.prepare("UPDATE journal SET github = 'superseded' WHERE id = ?")
    for (const e of entries) {
      if (e.github === "waiting" && e.id !== lastByChannel.get(channelOf(e, byId))) {
        supersede.run(e.id)
      }
    }

    db.prepare(
      `UPDATE threads SET latest = ?, updated_at = ?, inbox = ?, unsubscribed = ?,
         cleared_through = ?, cleared_by = ?, subscribed = ?, done_through = ?
       WHERE id = ?`,
    ).run(
      Number(latest.id),
      text(latest.updated_at),
      inbox ? 1 : 0,
      unsubscribed ? 1 : 0,
      clearedThrough,
      done?.actor ?? null,
      subscription === undefined ? null : subscription === "subscribe" ? 1 : 0,
      doneThrough,
      threadId,
    )

    return { unsubscribed, unresolved: unresolved.map((n) => text(n.updated_at)) }
  }

  /** Recompute derived state for every thread */
  recomputeAll() {
    this.#tx(() => this.#refreshAll())
  }

  #refreshAll() {
    for (const row of this.#db.prepare("SELECT id FROM threads").all()) {
      this.#refresh(text(row.id))
    }
  }

  #append(
    actor: Actor,
    entries: { threadId: string; what: Act; reverses?: number }[],
    options: SendOptions,
  ): number {
    const batch = this.#nextBatch()
    const put = this.#db.prepare(
      `INSERT INTO journal (batch, thread_id, at, actor, what, notification_id, reverses, origin, github)
       VALUES (?, ?, ?, ?, ?, ${NEWEST_NOTE}, ?, ?, 'none')`,
    )
    for (const e of entries) {
      const { lastInsertRowid } = put.run(
        batch,
        e.threadId,
        new Date().toISOString(),
        actor,
        e.what,
        e.threadId,
        e.reverses ?? null,
        options.origin,
      )
      this.#refresh(e.threadId, { id: Number(lastInsertRowid), ...options })
    }
    return batch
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
    const iso = canonicalIso(updatedAt) ?? updatedAt
    const row = this.#db
      .prepare(
        "SELECT max(updated_at) AS at FROM notifications WHERE thread_id = ? AND updated_at < ?",
      )
      .get(threadId, iso)
    return str(row?.at)
  }

  /** Whether a thread is currently unsubscribed locally */
  isUnsubscribed(threadId: string): boolean {
    const row = this.#db
      .prepare("SELECT unsubscribed FROM threads WHERE id = ?")
      .get(threadId)
    return row?.unsubscribed === 1
  }

  /** Newest sighting timestamp per thread ID */
  updatedAts(): Map<string, string> {
    const rows = this.#db
      .prepare(
        "SELECT thread_id AS id, max(updated_at) AS updated_at FROM notifications GROUP BY thread_id",
      )
      .all()
    return new Map(rows.map((r) => [text(r.id), text(r.updated_at)]))
  }

  /** Record a fetched notification sighting, persist any timeline, and apply
   *  automatic rules (merged PR by user, non-addressed activity on unsubscribed
   *  thread, own-activity-only notification). */
  record(n: ThreadNotification, fetched: FetchedSighting, options: SendOptions) {
    const updatedAt = canonicalIso(n.updatedAt) ?? n.updatedAt
    this.#tx(() => {
      const now = new Date().toISOString()
      this.#db
        .prepare(
          `INSERT INTO threads (
             id, subject_api_url, repo, kind, number, url, title, state, author,
             labels_json, size_json, body, body_html, comment_json, first_seen
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET
             subject_api_url = coalesce(excluded.subject_api_url, threads.subject_api_url),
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
          n.subject.url,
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
          now,
        )

      if (fetched.events) this.saveTimeline(n.id, updatedAt, fetched.events)

      const previous = this.#db
        .prepare(
          `SELECT reason FROM notifications WHERE thread_id = ? AND updated_at < ?
           ORDER BY updated_at DESC LIMIT 1`,
        )
        .get(n.id, updatedAt)
      // GitHub repeats a direct-address reason on later notifications, so only
      // a change to one means a new address, which may have no timeline event
      const addressed =
        !!previous && previous.reason !== n.reason && DIRECT_REASONS.has(n.reason)

      const { changes } = this.#db
        .prepare(
          `INSERT INTO notifications (thread_id, updated_at, seen_at, reason, snapshot_json, own)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        )
        .run(
          n.id,
          updatedAt,
          now,
          n.reason,
          JSON.stringify(fetched.snapshot),
          fetched.own === null ? null : Number(fetched.own),
        )

      const { unsubscribed, unresolved } = this.#refresh(n.id)
      // Rules judge only a new sighting that is the thread's newest, so the
      // done they append (bound to the newest sighting) covers what they judged.
      if (!changes || unresolved.at(-1) !== updatedAt) return
      // The unsubscribed and own rules clear a sighting only when it is the
      // thread's sole unresolved one, so they never clear an earlier sighting.
      const sole = unresolved.length === 1
      const items = fetched.snapshot.items
      const quiet =
        UNADDRESSED_REASONS.has(n.reason) && !!items && items.every((i) => !i.mentionsYou)
      const actor: Actor | null =
        fetched.mergedOwn && !this.#hasMergedDone(n.id)
          ? "merged"
          : sole && unsubscribed && quiet
            ? "rule"
            : sole && fetched.own && !addressed
              ? "own"
              : null
      if (actor) this.#append(actor, [{ threadId: n.id, what: "done" }], options)
    })
  }

  #hasMergedDone(threadId: string): boolean {
    return !!this.#db
      .prepare(
        "SELECT 1 FROM journal WHERE thread_id = ? AND actor = 'merged' AND what = 'done'",
      )
      .get(threadId)
  }

  /** Inbox PRs in merged state that the merged rule has not archived before */
  inboxMergedPrs(): TimelineTarget[] {
    return this.#db
      .prepare(
        `SELECT t.id, t.repo, t.kind, t.number,
           (SELECT max(updated_at) FROM notifications WHERE thread_id = t.id) AS newest_at
         FROM threads t
         WHERE t.inbox = 1
           AND t.kind = 'PullRequest'
           AND t.number IS NOT NULL
           AND t.state = 'merged'
           AND NOT EXISTS (
             SELECT 1 FROM journal j
             WHERE j.thread_id = t.id AND j.actor = 'merged' AND j.what = 'done'
           )
         ORDER BY t.updated_at`,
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

  /** Mark merged inbox PRs done as one batch by the merged rule, each only
   *  while `updatedAt` is still its newest sighting; returns count */
  markMerged(threads: { id: string; updatedAt: string }[], options: SendOptions): number {
    return this.#tx(() => {
      const check = this.#db.prepare(
        `SELECT t.inbox,
           (SELECT max(updated_at) FROM notifications WHERE thread_id = t.id) AS newest_at
         FROM threads t
         WHERE t.id = ?
           AND NOT EXISTS (
             SELECT 1 FROM journal j
             WHERE j.thread_id = t.id AND j.actor = 'merged' AND j.what = 'done'
           )`,
      )
      const todo = threads.filter((t) => {
        const row = check.get(t.id)
        return row?.inbox === 1 && row.newest_at === t.updatedAt
      })
      if (todo.length) {
        this.#append(
          "merged",
          todo.map((t) => ({ threadId: t.id, what: "done" as const })),
          options,
        )
      }
      return todo.length
    })
  }

  /** Backfill subject_api_url from a listing if previously missing */
  setListedUrls(listed: readonly ThreadNotification[]) {
    const stmt = this.#db.prepare(
      "UPDATE threads SET subject_api_url = coalesce(subject_api_url, ?) WHERE id = ?",
    )
    this.#tx(() => {
      for (const n of listed) {
        if (n.subject.url) stmt.run(n.subject.url, n.id)
      }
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
        `SELECT t.id, t.repo, t.kind, t.number, t.title, t.url, n.reason,
           t.updated_at, t.state, t.author, t.labels_json, t.size_json,
           t.unsubscribed
         FROM threads t
           JOIN notifications n ON n.id = t.latest
         WHERE t.inbox = 1
         ORDER BY t.updated_at DESC, t.id`,
      )
      .all()
      .map((r) => ({
        id: text(r.id),
        repo: text(r.repo),
        kind: text(r.kind),
        number: r.number === null ? null : Number(r.number),
        title: text(r.title),
        url: text(r.url),
        reason: text(r.reason),
        updatedAt: text(r.updated_at),
        state: ThreadState.nullable().parse(r.state),
        author: str(r.author),
        labels: json(Labels, r.labels_json),
        size: r.size_json ? json(ThreadSize, r.size_json) : null,
        unsubscribed: r.unsubscribed === 1,
        filteredBy: null,
      }))
  }

  /** Full stored data for one thread, including last user/own/merged clear time */
  threadData(threadId: string): StoredThread | null {
    const r = this.#db
      .prepare(
        `SELECT t.id, t.repo, t.kind, t.number, t.url, t.title, n.reason,
           t.updated_at, t.state, t.author, t.labels_json, t.size_json,
           t.inbox, t.unsubscribed, t.body, t.body_html, t.comment_json,
           (SELECT max(updated_at) FROM notifications WHERE thread_id = t.id) AS newest_at
         FROM threads t
           JOIN notifications n ON n.id = t.latest
         WHERE t.id = ?`,
      )
      .get(threadId)
    if (!r) return null

    const entries = this.#entries("thread_id = ?", threadId)
    const live = liveIds(entries)
    const done = entries.findLast(
      (e) => e.what === "done" && live.has(e.id) && clears(e.actor),
    )
    const clearedRow = done
      ? this.#db
          .prepare("SELECT updated_at FROM notifications WHERE id = ?")
          .get(done.notificationId)
      : null

    return {
      id: text(r.id),
      repo: text(r.repo),
      kind: text(r.kind),
      number: r.number === null ? null : Number(r.number),
      url: text(r.url),
      title: text(r.title),
      reason: text(r.reason),
      updatedAt: text(r.updated_at),
      newestUpdatedAt: text(r.newest_at),
      state: ThreadState.nullable().parse(r.state),
      author: str(r.author),
      labels: json(Labels, r.labels_json),
      size: r.size_json ? json(ThreadSize, r.size_json) : null,
      inbox: r.inbox === 1,
      unsubscribed: r.unsubscribed === 1,
      body: str(r.body),
      bodyHtml: str(r.body_html),
      comment: r.comment_json ? json(ThreadComment, r.comment_json) : null,
      clearedSince: str(clearedRow?.updated_at),
      clearedActor: done?.actor ?? null,
    }
  }

  hasThread(threadId: string): boolean {
    return !!this.#db.prepare("SELECT 1 FROM threads WHERE id = ?").get(threadId)
  }

  /** Persisted timeline events for `threadId` when fresh for `minUpdatedAt` */
  timeline(threadId: string, minUpdatedAt: string): TimelineEvent[] | null {
    const minIso = canonicalIso(minUpdatedAt) ?? minUpdatedAt
    const cached = this.#timelines.get(threadId)
    if (cached && cached.updatedAt >= minIso) return cached.events
    const row = this.#db
      .prepare("SELECT updated_at, events_json FROM timelines WHERE thread_id = ?")
      .get(threadId)
    if (!row) return null
    const updatedAt = canonicalIso(text(row.updated_at)) ?? text(row.updated_at)
    const events = json(Events, row.events_json)
    this.#timelines.set(threadId, { updatedAt, events })
    return updatedAt >= minIso ? events : null
  }

  /** Persist a thread's timeline snapshot for notifications through `updatedAt` */
  saveTimeline(threadId: string, updatedAt: string, events: TimelineEvent[]) {
    const iso = canonicalIso(updatedAt) ?? updatedAt
    this.#db
      .prepare(
        `INSERT INTO timelines (thread_id, updated_at, fetched_at, events_json)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET
           updated_at = excluded.updated_at,
           fetched_at = excluded.fetched_at,
           events_json = excluded.events_json
         WHERE excluded.updated_at >= timelines.updated_at`,
      )
      .run(threadId, iso, new Date().toISOString(), JSON.stringify(events))
    const cached = this.#timelines.get(threadId)
    if (!cached || iso >= cached.updatedAt) {
      this.#timelines.set(threadId, { updatedAt: iso, events })
    }
  }

  /** Inbox issues and PRs whose persisted timeline is missing or stale */
  missingTimelines(): TimelineTarget[] {
    return this.#db
      .prepare(
        `SELECT t.id, t.repo, t.kind, t.number,
           (SELECT max(updated_at) FROM notifications WHERE thread_id = t.id) AS newest_at
         FROM threads t
           LEFT JOIN timelines tl ON tl.thread_id = t.id
         WHERE t.inbox = 1
           AND t.number IS NOT NULL
           AND t.kind IN ('Issue', 'PullRequest')
           AND (tl.updated_at IS NULL
             OR tl.updated_at < (SELECT max(updated_at) FROM notifications WHERE thread_id = t.id))
         ORDER BY t.updated_at DESC, t.id`,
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

  /** Opening body, clear state, and fresh timeline for every inbox thread */
  inboxFilterData(): Map<string, InboxFilterContext> {
    const db = this.#db
    const threads = db
      .prepare(
        `SELECT t.id, coalesce(t.body, '') AS body,
           (SELECT max(updated_at) FROM notifications WHERE thread_id = t.id) AS newest_at,
           tl.updated_at AS tl_updated_at
         FROM threads t
           LEFT JOIN timelines tl ON tl.thread_id = t.id
         WHERE t.inbox = 1`,
      )
      .all()

    const journalRows = db
      .prepare(
        `SELECT j.id, j.thread_id, j.actor, j.what, j.reverses, n.updated_at AS note_at
         FROM journal j
           JOIN threads t ON t.id = j.thread_id
           JOIN notifications n ON n.id = j.notification_id
         WHERE t.inbox = 1
           AND EXISTS (SELECT 1 FROM journal d WHERE d.thread_id = t.id AND d.what = 'done')
         ORDER BY j.thread_id, j.id`,
      )
      .all()

    const byThread = new Map<
      string,
      { id: number; actor: Actor; what: Act; reverses: number | null; noteAt: string }[]
    >()
    for (const r of journalRows) {
      const tid = text(r.thread_id)
      let list = byThread.get(tid)
      if (!list) byThread.set(tid, (list = []))
      list.push({
        id: Number(r.id),
        actor: Actor.parse(r.actor),
        what: Act.parse(r.what),
        reverses: r.reverses === null ? null : Number(r.reverses),
        noteAt: text(r.note_at),
      })
    }

    const clearedByThread = new Map<string, { since: string; actor: Actor }>()
    for (const [tid, entries] of byThread) {
      const live = liveIds(entries)
      const done = entries.findLast(
        (e) => e.what === "done" && live.has(e.id) && clears(e.actor),
      )
      if (done) clearedByThread.set(tid, { since: done.noteAt, actor: done.actor })
    }

    const getEventsJson = db.prepare(
      "SELECT events_json FROM timelines WHERE thread_id = ?",
    )
    const out = new Map<string, InboxFilterContext>()
    for (const r of threads) {
      const id = text(r.id)
      const newestAt = text(r.newest_at)
      const tlUpdatedAt = str(r.tl_updated_at)
      let events: TimelineEvent[] | null = null
      if (tlUpdatedAt && tlUpdatedAt >= newestAt) {
        const cached = this.#timelines.get(id)
        if (cached && cached.updatedAt === tlUpdatedAt) {
          events = cached.events
        } else {
          const raw = getEventsJson.get(id)
          if (raw) {
            events = json(Events, raw.events_json)
            this.#timelines.set(id, { updatedAt: tlUpdatedAt, events })
          }
        }
      }
      const cleared = clearedByThread.get(id)
      out.set(id, {
        body: text(r.body),
        clearedSince: cleared?.since ?? null,
        clearedActor: cleared?.actor ?? null,
        events,
      })
    }
    return out
  }

  /** Record a user action (`done` or `unsubscribe`, which also marks `done`)
   *  on one or more threads as a single undoable batch, once for a thread
   *  listed more than once. When a thread is unknown, or its current sighting
   *  is not the one the user was shown, records nothing and returns those
   *  threads as unknown or stale. */
  act(
    shown: ShownThread[],
    act: UserAct,
    options: SendOptions,
  ): { batch: number | null; stale: string[]; unknown: string[] } {
    return this.#tx(() => {
      const current = this.#db.prepare("SELECT updated_at FROM threads WHERE id = ?")
      const ids = new Set<string>()
      const stale: string[] = []
      const unknown: string[] = []
      for (const { id, updatedAt } of shown) {
        const row = current.get(id)
        if (!row) unknown.push(id)
        else if (row.updated_at === (canonicalIso(updatedAt) ?? updatedAt)) ids.add(id)
        else stale.push(id)
      }
      if (stale.length || unknown.length) return { batch: null, stale, unknown }
      const acts = match<UserAct, Act[]>(act)
        .with("unsubscribe", () => ["unsubscribe", "done"])
        .with("done", () => ["done"])
        .exhaustive()
      const entries = [...ids].flatMap((threadId) =>
        acts.map((what) => ({ threadId, what })),
      )
      return {
        batch: entries.length ? this.#append("user", entries, options) : null,
        stale,
        unknown,
      }
    })
  }

  /** Reverse the live entries of `batch` and say what that did per thread */
  undo(batch: number, options: SendOptions): UndoResult[] {
    return this.#tx(() => {
      const threadIds = new Set(this.#entries("batch = ?", batch).map((e) => e.threadId))
      const results = [...threadIds].map((id) => {
        const entries = this.#entries("thread_id = ?", id)
        const live = liveIds(entries)
        const targets = entries.filter((e) => e.batch === batch && live.has(e.id))
        const outcome: UndoOutcome = !targets.length
          ? "nothing"
          : targets.some((e) => GONE_OR_SIMULATED.includes(e.github))
            ? "alreadySent"
            : "undone"
        return { id, outcome, targets }
      })
      const targets = results.flatMap((r) => r.targets)
      if (targets.length) {
        this.#append(
          "user",
          targets.map((e) => ({
            threadId: e.threadId,
            what: "undo" as const,
            reverses: e.id,
          })),
          options,
        )
      }
      return results.map(({ id, outcome }) => ({ id, outcome }))
    })
  }

  /** When the first of `batch`'s waiting calls is due, or null if none is */
  sendAt(batch: number): number | null {
    const { at } = this.#db
      .prepare(
        "SELECT min(send_at) AS at FROM journal WHERE batch = ? AND github = 'waiting'",
      )
      .get(batch)!
    return at === null ? null : Number(at)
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

  /** Record that the user opened a thread or followed a GitHub link (local only) */
  recordOpen(threadId: string, what: OpenWhat, itemKey: string | null = null): boolean {
    return this.#tx(() => {
      if (!this.hasThread(threadId)) return false
      this.#db
        .prepare("INSERT INTO opens (thread_id, at, what, item_key) VALUES (?, ?, ?, ?)")
        .run(threadId, new Date().toISOString(), what, itemKey)
      return true
    })
  }

  /** Waiting entries created with `origin` whose delay has elapsed */
  due(origin: Origin): JournalEntry[] {
    return this.#entries(
      "github = 'waiting' AND origin = ? AND send_at <= ?",
      origin,
      Date.now(),
    )
  }

  /** Earliest send timestamp in ms of waiting entries created with `origin` */
  nextSendAt(origin: Origin): number | null {
    const { at } = this.#db
      .prepare(
        "SELECT min(send_at) AS at FROM journal WHERE github = 'waiting' AND origin = ?",
      )
      .get(origin)!
    return at === null ? null : Number(at)
  }

  /** Delay waiting entries created with `origin` until at least `until` (ms) */
  postpone(origin: Origin, until: number) {
    this.#db
      .prepare(
        "UPDATE journal SET send_at = max(send_at, ?) WHERE github = 'waiting' AND origin = ?",
      )
      .run(until, origin)
  }

  /** Transition a waiting entry to `sending`. A `done` whose thread has since
   *  received a newer sighting is marked `stale` instead, and an entry after a
   *  call in its batch that failed or has an unknown outcome is marked
   *  `failed`; both return false. */
  claim(e: JournalEntry): boolean {
    const db = this.#db
    const { id } = db.prepare(`SELECT ${NEWEST_NOTE} AS id`).get(e.threadId)!
    const blocker = db
      .prepare(
        `SELECT call, github FROM journal
         WHERE batch = ? AND thread_id = ? AND id < ? AND github IN ('failed', 'unknown')`,
      )
      .get(e.batch, e.threadId, e.id)
    const [github, error]: [GithubState, string | null] = blocker
      ? ["failed", `Not sent: the ${blocker.call} before it is ${blocker.github}`]
      : e.call === "done" && Number(id) !== e.notificationId
        ? ["stale", null]
        : ["sending", null]
    const { changes } = db
      .prepare(
        "UPDATE journal SET github = ?, error = ? WHERE id = ? AND github = 'waiting'",
      )
      .run(github, error, e.id)
    return github === "sending" && Number(changes) > 0
  }

  /** Record a claimed entry's outcome and refresh derived thread state */
  finish(
    e: JournalEntry,
    outcome: "sent" | "simulated" | { github: "failed" | "unknown"; error: string },
  ) {
    const [github, error] = match<typeof outcome, [GithubState, string | null]>(outcome)
      .with("sent", "simulated", (o) => [o, null])
      .with({ github: P._ }, (o) => [o.github, o.error])
      .exhaustive()
    this.#tx(() => {
      this.#db
        .prepare("UPDATE journal SET github = ?, sent_at = ?, error = ? WHERE id = ?")
        .run(github, new Date().toISOString(), error, e.id)
      this.#refresh(e.threadId)
    })
  }

  /** Return a claimed entry to waiting until `at` (ms), and hold back the
   *  other waiting entries of its origin until then too */
  retry(e: JournalEntry, at: number, error: string) {
    this.#tx(() => {
      this.#db
        .prepare(
          "UPDATE journal SET github = 'waiting', send_at = ?, error = ? WHERE id = ?",
        )
        .run(at, error, e.id)
      this.postpone(e.origin, at)
      this.#refresh(e.threadId)
    })
  }

  /** Calls that failed or have an unknown outcome, except those that a later
   *  entry on the same thread and channel (an undo or a new action) replaced */
  failures(): SendFailure[] {
    const title = this.#db.prepare("SELECT title FROM threads WHERE id = ?")
    return this.#entries("github IN ('failed', 'unknown')")
      .filter((e) => {
        const entries = this.#entries("thread_id = ?", e.threadId)
        const byId = new Map(entries.map((x) => [x.id, x]))
        const channel = channelOf(e, byId)
        return !entries.some((x) => x.id > e.id && channelOf(x, byId) === channel)
      })
      .map((e) => ({
        threadId: e.threadId,
        title: text(title.get(e.threadId)?.title),
        call: e.call,
        github: SendFailure.shape.github.parse(e.github),
        error: e.error,
      }))
  }

  /** All journal entries for a thread (oldest first), primarily for inspection and tests */
  journalFor(threadId: string): JournalEntry[] {
    return this.#entries("thread_id = ?", threadId)
  }

  close() {
    this.#db.close()
    this.#lock?.close()
  }
}
