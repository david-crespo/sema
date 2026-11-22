// One-time read-only importer from a legacy gh-notif SQLite database into a
// fresh sema database (at the current schema version). Kept outside sema's runtime code path.
// It imports into a temporary database next to the destination, verifies it,
// and only then moves it into place, keeping any previous destination as a backup.

import { existsSync, renameSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { Store, liveIds } from "../src/store.ts"
import {
  canonicalIso,
  itemKey,
  type Act,
  type Actor,
  type Call,
  type GithubState,
  type NotificationReason,
  type SightingSnapshot,
  type SnapshotItem,
  type ThreadComment,
  type ThreadKind,
  type ThreadSize,
  type ThreadState,
  type TimelineEvent,
} from "../src/types.ts"

const DEFAULT_SOURCE = join(homedir(), ".local/state/ah/gh-notif/sandbox-prototype.db")
const DEFAULT_DEST = join(homedir(), ".local/state/sema/sema.db")
const DEFAULT_SKIP_REPOS = ["oxidecomputer/customer-support"]
const VALID_ACTORS = new Set<string>(["user", "own", "merged", "rule"])
const VALID_ACTS = new Set<string>(["done", "unsubscribe", "undo"])
const VALID_GITHUB = new Set<string>([
  "none",
  "waiting",
  "sending",
  "sent",
  "simulated",
  "failed",
  "superseded",
  "stale",
])
const VALID_CALLS = new Set<string>(["done", "unsubscribe", "subscribe"])
const LEGACY_STANCES = new Set(["follow", "aware", "ignore"])

interface LegacyThreadRow {
  id: string
  url: string | null
  repo: string
  kind: string
  number: number | null
  first_seen: string
  stance: string | null
  archived_through: string | null
}

interface LegacyNotificationRow {
  id: number
  thread_id: string
  updated_at: string
  seen_at: string
  reason: string
  case_json: string
  detail_json: string | null
  own: number | null
}

interface LegacyJournalRow {
  id: number
  batch: number
  thread_id: string
  at: string
  actor: string
  what: string
  notification_id: number
  reverses: number | null
  call: string | null
  github: string
  send_at: number | null
  sent_at: string | null
  error: string | null
}

interface LegacyCase {
  repo?: string
  kind?: string
  number?: number | null
  title?: string
  url?: string
  reason?: string
  state?: string | null
  author?: string | null
  labels?: string[]
  size?: ThreadSize | null
  body?: string | null
  comment?: { author?: string | null; body?: string | null } | null
  news?: Array<{
    event: string
    who?: string | null
    at?: string | null
    body?: string | null
    mentionsYou?: boolean
    state?: string | null
    requested?: string | null
    path?: string | null
    line?: number | null
    diffHunk?: string | null
    rename?: { from: string; to: string } | null
  }>
}

interface LegacyDetail {
  bodyHtml?: string | null
  comment?: {
    author?: string | null
    url?: string | null
    bodyHtml?: string | null
  } | null
}

export interface ImportOptions {
  sourcePath: string
  destPath: string
  skipRepos?: string[]
  force?: boolean
}

export interface InvariantMismatch {
  threadId: string
  field: "inbox" | "cleared_through" | "unsubscribed" | "missing"
  expected: unknown
  actual: unknown
}

export interface ImportReport {
  /** Whether every check passed, so the import replaced the destination */
  ok: boolean
  sourcePath: string
  destPath: string
  threads: {
    source: number
    skippedRepo: number
    imported: number
    inbox: number
    unsubscribed: number
  }
  notifications: { source: number; imported: number }
  timelines: { source: number; imported: number }
  seenItems: { source: number; imported: number }
  opens: { source: number; imported: number }
  metaKeys: string[]
  journal: {
    source: number
    imported: number
    keptDone: number
    keptUndo: number
    classifierDoneToRule: number
    awareToUnsubscribe: number
    ignoreToUnsubscribe: number
    restoreToUndo: number
    resolvedFollowToUndo: number
    droppedFollowNoop: number
    droppedRead: number
    droppedOrphanRestore: number
    droppedUndoOfDropped: number
    heldToLocalOnly: number
    droppedGithubToLocalOnly: number
    pendingToLocalOnly: number
    untranslatable: Record<string, number>
  }
  invariant: {
    checkedThreads: number
    mismatches: InvariantMismatch[]
    pendingCalls: number
    legacyValues: number
    seenItemsMatch: boolean
    opensMatch: boolean
  }
}

const mapActor = (raw: string): Actor => (raw === "classifier" ? "rule" : (raw as Actor))

function validCall(raw: string | null): Call | null {
  return raw && VALID_CALLS.has(raw) ? (raw as Call) : null
}

function normalizeGithub(
  entry: LegacyJournalRow,
  stats: ImportReport["journal"],
): { call: Call | null; github: GithubState; sentAt: string | null } {
  const call = validCall(entry.call)
  if (entry.github === "held") {
    stats.heldToLocalOnly++
    return { call: null, github: "none", sentAt: null }
  }
  if (entry.github === "dropped") {
    stats.droppedGithubToLocalOnly++
    return { call: null, github: "none", sentAt: null }
  }
  if (
    entry.github === "waiting" ||
    entry.github === "sending" ||
    entry.github === "failed" ||
    entry.github === "error"
  ) {
    stats.pendingToLocalOnly++
    return { call: null, github: "none", sentAt: null }
  }
  if (entry.github === "sent") {
    if (!call) return { call: null, github: "none", sentAt: null }
    return {
      call,
      // sema never confirmed this delivery, so it counts as local only
      github: "simulated",
      sentAt: canonicalIso(entry.sent_at) ?? entry.sent_at,
    }
  }
  if (entry.github === "superseded" || entry.github === "stale") {
    return { call, github: entry.github, sentAt: null }
  }
  return { call: null, github: "none", sentAt: null }
}

function buildSnapshotItems(news: LegacyCase["news"]): SnapshotItem[] {
  if (!Array.isArray(news)) return []
  return news.map((e) => {
    const at = canonicalIso(e.at) ?? e.at ?? null
    const who = e.who ?? null
    const item: SnapshotItem = {
      key: itemKey({ event: e.event, who, at }),
      event: e.event,
      who,
      at,
      body: e.body ?? null,
      mentionsYou: Boolean(e.mentionsYou),
    }
    if (e.state) item.state = e.state
    if (e.requested) item.requested = e.requested
    if (e.path) item.path = e.path
    if (e.line != null) item.line = e.line
    if (e.diffHunk) item.diffHunk = e.diffHunk
    if (e.rename) item.rename = e.rename
    return item
  })
}

function normalizeTimelineEvents(events: TimelineEvent[]): TimelineEvent[] {
  return events.map((e) => ({
    ...e,
    at: canonicalIso(e.at) ?? e.at ?? null,
  }))
}

/** Derive the thread state sema should have directly from legacy notifications
 *  + journal: any sighting after the last live done is in the inbox. */
function deriveLegacyState(
  notes: readonly LegacyNotificationRow[],
  entries: readonly LegacyJournalRow[],
): { inbox: boolean; archivedThrough: string | null; unsubscribed: boolean } {
  const sortedNotes = [...notes].sort((a, b) => a.updated_at.localeCompare(b.updated_at))
  const updatedAtById = new Map(sortedNotes.map((n) => [n.id, n.updated_at]))
  const live = liveIds(entries)
  const lastLive = (whats: Set<string>) =>
    entries.findLast((e) => live.has(e.id) && whats.has(e.what))
  const done = lastLive(new Set(["done"]))
  const archivedThrough = done ? (updatedAtById.get(done.notification_id) ?? null) : null
  const inbox = sortedNotes.at(-1)!.updated_at > (archivedThrough ?? "")
  const stance = lastLive(LEGACY_STANCES)?.what ?? null
  return {
    inbox,
    archivedThrough,
    unsubscribed: stance === "aware" || stance === "ignore",
  }
}

/** Whether a legacy thread was unsubscribed as of `asOfIso` */
function wasUnsubscribedAt(entries: readonly LegacyJournalRow[], asOfIso: string): boolean {
  const prior = entries.filter((e) => (canonicalIso(e.at) ?? e.at) <= asOfIso)
  if (!prior.length) return false
  const live = liveIds(prior)
  const stance =
    prior.findLast((e) => live.has(e.id) && LEGACY_STANCES.has(e.what))?.what ?? null
  return stance === "aware" || stance === "ignore"
}

export function importFromLegacyDb(options: ImportOptions): ImportReport {
  const sourcePath = resolve(options.sourcePath)
  const destPath = resolve(options.destPath)
  const skipSet = new Set(
    (options.skipRepos ?? DEFAULT_SKIP_REPOS).map((r) => r.toLowerCase()),
  )

  if (!existsSync(sourcePath)) {
    throw new Error(`Source database not found: ${sourcePath}`)
  }
  if (sourcePath === destPath) {
    throw new Error("Source and destination paths must differ")
  }
  if (existsSync(destPath) && !options.force) {
    throw new Error(`Destination already exists: ${destPath} (pass --force to overwrite)`)
  }

  // Hold sema's lock on the destination, so sema can't have it open or start
  // while the import runs.
  const lock = new DatabaseSync(`${destPath}.lock`)
  try {
    lock.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT")
  } catch {
    lock.close()
    throw new Error(`Destination is in use: stop sema first (${destPath})`)
  }
  const time = new Date().toISOString().replace(/[:.]/g, "-")
  const tempPath = `${destPath}.import-${time}`
  try {
    const report = importInto(sourcePath, tempPath, skipSet)
    report.destPath = destPath
    if (report.ok) {
      toOneFile(tempPath)
      if (existsSync(destPath)) {
        try {
          toOneFile(destPath)
        } catch {
          throw new Error(`Destination is in use: close it first (${destPath})`)
        }
        renameSync(destPath, `${destPath}.pre-import-${time}`)
      }
      renameSync(tempPath, destPath)
    }
    return report
  } finally {
    lock.close()
    // After a replacement, only the temporary database's lock file is left.
    for (const suffix of ["", "-wal", "-shm", ".lock"])
      rmSync(`${tempPath}${suffix}`, { force: true })
  }
}

/** Take a database out of WAL mode so that it is a single file. SQLite
 *  refuses this while another connection has the database open. */
function toOneFile(path: string) {
  const db = new DatabaseSync(path)
  try {
    db.exec("PRAGMA journal_mode = DELETE")
  } finally {
    db.close()
  }
}

/** Import `sourcePath` into a new sema database at `destPath` and verify it */
function importInto(
  sourcePath: string,
  destPath: string,
  skipSet: ReadonlySet<string>,
): ImportReport {
  const src = new DatabaseSync(sourcePath, { readOnly: true })
  try {
    // Initialize a fresh sema schema via Store.
    const initStore = new Store(destPath)
    initStore.close()

    // Read every source table in one transaction, so from one snapshot.
    src.exec("BEGIN")
    const allThreads = src
      .prepare(
        "SELECT id, url, repo, kind, number, first_seen, stance, archived_through FROM threads ORDER BY id",
      )
      .all() as unknown as LegacyThreadRow[]
    const keptThreads = allThreads.filter((t) => !skipSet.has(t.repo.toLowerCase()))
    const keptIds = new Set(keptThreads.map((t) => t.id))

    const allNotifications = src
      .prepare(
        "SELECT id, thread_id, updated_at, seen_at, reason, case_json, detail_json, own FROM notifications ORDER BY id",
      )
      .all() as unknown as LegacyNotificationRow[]
    const notesByThread = new Map<string, LegacyNotificationRow[]>()
    for (const n of allNotifications) {
      if (!keptIds.has(n.thread_id)) continue
      const list = notesByThread.get(n.thread_id) ?? []
      list.push(n)
      notesByThread.set(n.thread_id, list)
    }

    const allJournal = src
      .prepare("SELECT * FROM journal ORDER BY id")
      .all() as unknown as LegacyJournalRow[]
    const journalByThread = new Map<string, LegacyJournalRow[]>()
    for (const j of allJournal) {
      if (!keptIds.has(j.thread_id)) continue
      const list = journalByThread.get(j.thread_id) ?? []
      list.push(j)
      journalByThread.set(j.thread_id, list)
    }

    const allTimelines = src
      .prepare(
        "SELECT thread_id, updated_at, fetched_at, events_json FROM timelines ORDER BY thread_id",
      )
      .all() as Array<{
      thread_id: string
      updated_at: string
      fetched_at: string
      events_json: string
    }>

    const allSeen = src
      .prepare(
        "SELECT thread_id, item_key, seen_at FROM seen_items ORDER BY thread_id, item_key",
      )
      .all() as Array<{ thread_id: string; item_key: string; seen_at: string }>

    const allOpens = src
      .prepare("SELECT id, thread_id, at, what, item_key FROM opens ORDER BY id")
      .all() as Array<{
      id: number
      thread_id: string
      at: string
      what: string
      item_key: string | null
    }>

    const allMeta = src
      .prepare(
        "SELECT key, value FROM meta WHERE key IN ('last_modified', 'synced_at') ORDER BY key",
      )
      .all() as Array<{ key: string; value: string }>
    src.exec("COMMIT")

    const report: ImportReport = {
      ok: false,
      sourcePath,
      destPath,
      threads: {
        source: allThreads.length,
        skippedRepo: allThreads.length - keptThreads.length,
        imported: 0,
        inbox: 0,
        unsubscribed: 0,
      },
      notifications: { source: allNotifications.length, imported: 0 },
      timelines: { source: allTimelines.length, imported: 0 },
      seenItems: { source: allSeen.length, imported: 0 },
      opens: { source: allOpens.length, imported: 0 },
      metaKeys: allMeta.map((m) => m.key),
      journal: {
        source: allJournal.length,
        imported: 0,
        keptDone: 0,
        keptUndo: 0,
        classifierDoneToRule: 0,
        awareToUnsubscribe: 0,
        ignoreToUnsubscribe: 0,
        restoreToUndo: 0,
        resolvedFollowToUndo: 0,
        droppedFollowNoop: 0,
        droppedRead: 0,
        droppedOrphanRestore: 0,
        droppedUndoOfDropped: 0,
        heldToLocalOnly: 0,
        droppedGithubToLocalOnly: 0,
        pendingToLocalOnly: 0,
        untranslatable: {},
      },
      invariant: {
        checkedThreads: 0,
        mismatches: [],
        pendingCalls: 0,
        legacyValues: 0,
        seenItemsMatch: false,
        opensMatch: false,
      },
    }

    const dst = new DatabaseSync(destPath)
    dst.exec("PRAGMA foreign_keys = ON")

    const insertThread = dst.prepare(
      `INSERT INTO threads (
         id, subject_api_url, repo, kind, number, url, title, state, author,
         labels_json, size_json, body, body_html, comment_json, first_seen
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    const insertNotif = dst.prepare(
      `INSERT INTO notifications (id, thread_id, updated_at, seen_at, reason, snapshot_json, own)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    const insertJournal = dst.prepare(
      `INSERT INTO journal (
         id, batch, thread_id, at, actor, what, notification_id,
         reverses, call, origin, github, send_at, sent_at, error
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'import', ?, ?, ?, ?)`,
    )
    const insertTimeline = dst.prepare(
      `INSERT INTO timelines (thread_id, updated_at, fetched_at, events_json)
       VALUES (?, ?, ?, ?)`,
    )
    const insertSeen = dst.prepare(
      "INSERT INTO seen_items (thread_id, item_key, seen_at) VALUES (?, ?, ?)",
    )
    const insertOpen = dst.prepare(
      "INSERT INTO opens (id, thread_id, at, what, item_key) VALUES (?, ?, ?, ?, ?)",
    )
    const insertMeta = dst.prepare("INSERT INTO meta (key, value) VALUES (?, ?)")

    dst.exec("BEGIN")
    try {
      // 1. Threads & notifications
      for (const t of keptThreads) {
        const notes = notesByThread.get(t.id) ?? []
        if (!notes.length) continue
        const sortedNotes = [...notes].sort((a, b) =>
          (canonicalIso(a.updated_at) ?? a.updated_at).localeCompare(
            canonicalIso(b.updated_at) ?? b.updated_at,
          ),
        )
        const newest = sortedNotes.at(-1)!
        const newestCase = JSON.parse(newest.case_json) as LegacyCase
        const newestDetail = newest.detail_json
          ? (JSON.parse(newest.detail_json) as LegacyDetail)
          : null

        const comment: ThreadComment | null =
          newestCase.comment || newestDetail?.comment
            ? {
                author: newestDetail?.comment?.author ?? newestCase.comment?.author ?? null,
                url: newestDetail?.comment?.url ?? null,
                body: newestCase.comment?.body ?? null,
                bodyHtml: newestDetail?.comment?.bodyHtml ?? null,
              }
            : null

        insertThread.run(
          t.id,
          t.url,
          t.repo,
          t.kind,
          t.number,
          newestCase.url ?? `https://github.com/${t.repo}`,
          newestCase.title ?? "",
          newestCase.state ?? null,
          newestCase.author ?? null,
          JSON.stringify(Array.isArray(newestCase.labels) ? newestCase.labels : []),
          newestCase.size ? JSON.stringify(newestCase.size) : null,
          newestCase.body ?? null,
          newestDetail?.bodyHtml ?? null,
          comment ? JSON.stringify(comment) : null,
          canonicalIso(t.first_seen) ?? t.first_seen,
        )
        report.threads.imported++

        const threadJournal = journalByThread.get(t.id) ?? []
        for (const n of notes) {
          const c = JSON.parse(n.case_json) as LegacyCase
          const seenIso = canonicalIso(n.seen_at) ?? n.seen_at
          const snapshot: SightingSnapshot = {
            v: 1,
            repo: c.repo ?? t.repo,
            kind: (c.kind ?? t.kind) as ThreadKind,
            number: c.number ?? t.number ?? null,
            title: c.title ?? "",
            body: c.body ?? null,
            comment: c.comment
              ? { author: c.comment.author ?? null, body: c.comment.body ?? null }
              : null,
            state: (c.state ?? null) as ThreadState | null,
            author: c.author ?? null,
            labels: Array.isArray(c.labels) ? c.labels : [],
            size: c.size ?? null,
            reason: (c.reason ?? n.reason) as NotificationReason,
            unsubscribed: wasUnsubscribedAt(threadJournal, seenIso),
            items: buildSnapshotItems(c.news),
          }
          insertNotif.run(
            n.id,
            n.thread_id,
            canonicalIso(n.updated_at) ?? n.updated_at,
            seenIso,
            n.reason,
            JSON.stringify(snapshot),
            n.own,
          )
          report.notifications.imported++
        }
      }

      // 2. Journal translation (preserving chronological ID order across threads)
      let nextJournalId = 1
      const idMap = new Map<number, number>()
      const batchMap = new Map<number, number>()
      const emittedByThread = new Map<
        string,
        Array<{ id: number; what: Act; reverses: number | null }>
      >()

      const emit = (
        e: LegacyJournalRow,
        actor: Actor,
        what: Act,
        reverses: number | null,
        gh: { call: Call | null; github: GithubState; sentAt: string | null },
      ) => {
        const newId = nextJournalId++
        const batch = batchMap.get(e.batch) ?? newId
        batchMap.set(e.batch, batch)
        idMap.set(e.id, newId)
        insertJournal.run(
          newId,
          batch,
          e.thread_id,
          canonicalIso(e.at) ?? e.at,
          actor,
          what,
          e.notification_id,
          reverses,
          gh.call,
          gh.github,
          null,
          gh.sentAt,
          null,
        )
        const list = emittedByThread.get(e.thread_id) ?? []
        list.push({ id: newId, what, reverses })
        emittedByThread.set(e.thread_id, list)
        report.journal.imported++
      }

      for (const e of allJournal) {
        if (!keptIds.has(e.thread_id)) continue
        const threadEmitted = emittedByThread.get(e.thread_id) ?? []
        const key = `${e.actor}:${e.what}`
        const untranslatable = () => {
          report.journal.untranslatable[key] = (report.journal.untranslatable[key] ?? 0) + 1
        }

        if (e.actor !== "classifier" && !VALID_ACTORS.has(e.actor)) {
          untranslatable()
          continue
        }

        if (e.what === "read") {
          report.journal.droppedRead++
          continue
        }

        if (e.what === "follow") {
          const live = liveIds(threadEmitted)
          const liveUnsub = threadEmitted.findLast(
            (x) => live.has(x.id) && x.what === "unsubscribe",
          )
          if (!liveUnsub) {
            report.journal.droppedFollowNoop++
            continue
          }
          // `follow` cleared an active mute: represent it as an undo of that unsubscribe.
          report.journal.resolvedFollowToUndo++
          emit(
            e,
            mapActor(e.actor),
            "undo",
            liveUnsub.id,
            normalizeGithub(e, report.journal),
          )
          continue
        }

        if (e.what === "aware" || e.what === "ignore") {
          if (e.what === "aware") report.journal.awareToUnsubscribe++
          else report.journal.ignoreToUnsubscribe++
          emit(
            e,
            mapActor(e.actor),
            "unsubscribe",
            null,
            normalizeGithub(e, report.journal),
          )
          continue
        }

        if (e.what === "restore") {
          const target = e.reverses !== null ? (idMap.get(e.reverses) ?? null) : null
          if (target === null) {
            report.journal.droppedOrphanRestore++
            continue
          }
          report.journal.restoreToUndo++
          emit(e, mapActor(e.actor), "undo", target, normalizeGithub(e, report.journal))
          continue
        }

        if (e.what === "undo") {
          const target = e.reverses !== null ? (idMap.get(e.reverses) ?? null) : null
          if (target === null) {
            report.journal.droppedUndoOfDropped++
            continue
          }
          report.journal.keptUndo++
          emit(e, mapActor(e.actor), "undo", target, normalizeGithub(e, report.journal))
          continue
        }

        if (e.what === "done") {
          if (e.actor === "classifier") report.journal.classifierDoneToRule++
          else report.journal.keptDone++
          emit(e, mapActor(e.actor), "done", null, normalizeGithub(e, report.journal))
          continue
        }

        untranslatable()
      }

      // 3. Timelines, seen_items, opens, and sync meta
      for (const tl of allTimelines) {
        if (!keptIds.has(tl.thread_id)) continue
        const events = normalizeTimelineEvents(
          JSON.parse(tl.events_json) as TimelineEvent[],
        )
        insertTimeline.run(
          tl.thread_id,
          canonicalIso(tl.updated_at) ?? tl.updated_at,
          canonicalIso(tl.fetched_at) ?? tl.fetched_at,
          JSON.stringify(events),
        )
        report.timelines.imported++
      }

      for (const s of allSeen) {
        if (!keptIds.has(s.thread_id)) continue
        insertSeen.run(s.thread_id, s.item_key, s.seen_at)
        report.seenItems.imported++
      }

      for (const o of allOpens) {
        if (!keptIds.has(o.thread_id)) continue
        insertOpen.run(o.id, o.thread_id, o.at, o.what, o.item_key)
        report.opens.imported++
      }

      for (const m of allMeta) {
        insertMeta.run(m.key, m.value)
      }

      dst.exec("COMMIT")
    } catch (err) {
      dst.exec("ROLLBACK")
      throw err
    } finally {
      dst.close()
    }

    // 4. Recompute all derived thread state using sema's own Store logic
    const store = new Store(destPath)
    store.recomputeAll()
    store.close()

    // 5. Verify invariants against ah's derived state
    const verify = new DatabaseSync(destPath, { readOnly: true })
    try {
      const semaRows = verify
        .prepare("SELECT id, inbox, unsubscribed, cleared_through FROM threads")
        .all() as Array<{
        id: string
        inbox: number
        unsubscribed: number
        cleared_through: string | null
      }>
      const semaById = new Map(semaRows.map((r) => [r.id, r]))

      for (const t of keptThreads) {
        const notes = notesByThread.get(t.id) ?? []
        if (!notes.length) continue
        report.invariant.checkedThreads++
        const expected = deriveLegacyState(notes, journalByThread.get(t.id) ?? [])
        const actual = semaById.get(t.id)
        if (!actual) {
          report.invariant.mismatches.push({
            threadId: t.id,
            field: "missing",
            expected,
            actual: null,
          })
          continue
        }
        const expectedCleared = canonicalIso(expected.archivedThrough)
        if ((actual.inbox === 1) !== expected.inbox) {
          report.invariant.mismatches.push({
            threadId: t.id,
            field: "inbox",
            expected: expected.inbox,
            actual: actual.inbox === 1,
          })
        }
        if (actual.cleared_through !== expectedCleared) {
          report.invariant.mismatches.push({
            threadId: t.id,
            field: "cleared_through",
            expected: expectedCleared,
            actual: actual.cleared_through,
          })
        }
        if ((actual.unsubscribed === 1) !== expected.unsubscribed) {
          report.invariant.mismatches.push({
            threadId: t.id,
            field: "unsubscribed",
            expected: expected.unsubscribed,
            actual: actual.unsubscribed === 1,
          })
        }
        if (actual.inbox === 1) report.threads.inbox++
        if (actual.unsubscribed === 1) report.threads.unsubscribed++
      }

      report.invariant.pendingCalls = Number(
        verify
          .prepare(
            "SELECT count(*) AS n FROM journal WHERE github IN ('waiting', 'sending')",
          )
          .get()!.n,
      )

      const journalValues = verify
        .prepare("SELECT actor, what, github FROM journal")
        .all() as Array<{ actor: string; what: string; github: string }>
      report.invariant.legacyValues = journalValues.filter(
        (r) =>
          !VALID_ACTORS.has(r.actor) ||
          !VALID_ACTS.has(r.what) ||
          !VALID_GITHUB.has(r.github),
      ).length

      const expectedSeen = allSeen.filter((s) => keptIds.has(s.thread_id))
      const actualSeen = verify
        .prepare(
          "SELECT thread_id, item_key, seen_at FROM seen_items ORDER BY thread_id, item_key",
        )
        .all()
      report.invariant.seenItemsMatch =
        JSON.stringify(actualSeen) === JSON.stringify(expectedSeen)

      const expectedOpens = allOpens.filter((o) => keptIds.has(o.thread_id))
      const actualOpens = verify
        .prepare("SELECT id, thread_id, at, what, item_key FROM opens ORDER BY id")
        .all()
      report.invariant.opensMatch =
        JSON.stringify(actualOpens) === JSON.stringify(expectedOpens)
    } finally {
      verify.close()
    }

    const { invariant } = report
    report.ok =
      invariant.mismatches.length === 0 &&
      invariant.pendingCalls === 0 &&
      invariant.legacyValues === 0 &&
      invariant.seenItemsMatch &&
      invariant.opensMatch &&
      Object.keys(report.journal.untranslatable).length === 0
    return report
  } finally {
    src.close()
  }
}

function parseArgs(argv: string[]): ImportOptions {
  let sourcePath = DEFAULT_SOURCE
  let destPath = DEFAULT_DEST
  const skipRepos: string[] = []
  let force = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--source" && argv[i + 1]) {
      sourcePath = argv[++i]!
    } else if (arg === "--dest" && argv[i + 1]) {
      destPath = argv[++i]!
    } else if (arg === "--skip-repo" && argv[i + 1]) {
      for (const r of argv[++i]!.split(",")) {
        if (r.trim()) skipRepos.push(r.trim())
      }
    } else if (arg === "--force") {
      force = true
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        `Usage: node scripts/import-gh-notif.ts [--source <db>] [--dest <db>] [--skip-repo <owner/repo>] [--force]`,
      )
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  return {
    sourcePath,
    destPath,
    skipRepos: skipRepos.length ? skipRepos : DEFAULT_SKIP_REPOS,
    force,
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = parseArgs(process.argv.slice(2))
  const report = importFromLegacyDb(options)
  console.log(JSON.stringify(report, null, 2))
  if (!report.ok) {
    console.error(`Import verification failed: ${report.destPath} is unchanged`)
    process.exit(1)
  }
}
