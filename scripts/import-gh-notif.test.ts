import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, test } from "vitest"
import { Store } from "../src/store.ts"
import { importFromLegacyDb } from "./import-gh-notif.ts"

const LEGACY_SCHEMA = `
  CREATE TABLE threads (
    id TEXT PRIMARY KEY,
    url TEXT,
    repo TEXT NOT NULL,
    kind TEXT NOT NULL,
    number INTEGER,
    first_seen TEXT NOT NULL,
    unread INTEGER NOT NULL,
    latest INTEGER,
    updated_at TEXT,
    stance TEXT,
    archived_through TEXT,
    archived_by TEXT,
    subscribed INTEGER,
    done_through TEXT
  );
  CREATE TABLE notifications (
    id INTEGER PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads (id),
    updated_at TEXT NOT NULL,
    seen_at TEXT NOT NULL,
    reason TEXT NOT NULL,
    notification_json TEXT,
    subject_json TEXT,
    case_json TEXT NOT NULL,
    detail_json TEXT,
    own INTEGER,
    UNIQUE (thread_id, updated_at)
  );
  CREATE TABLE journal (
    id INTEGER PRIMARY KEY,
    batch INTEGER NOT NULL,
    thread_id TEXT NOT NULL REFERENCES threads (id),
    at TEXT NOT NULL,
    actor TEXT NOT NULL,
    what TEXT NOT NULL,
    notification_id INTEGER NOT NULL REFERENCES notifications (id),
    reverses INTEGER REFERENCES journal (id),
    call TEXT,
    github TEXT NOT NULL,
    send_at INTEGER,
    sent_at TEXT,
    error TEXT
  );
  CREATE TABLE timelines (
    thread_id TEXT PRIMARY KEY REFERENCES threads (id),
    updated_at TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    events_json TEXT NOT NULL
  );
  CREATE TABLE seen_items (
    thread_id TEXT NOT NULL REFERENCES threads (id),
    item_key TEXT NOT NULL,
    seen_at TEXT NOT NULL,
    PRIMARY KEY (thread_id, item_key)
  );
  CREATE TABLE opens (
    id INTEGER PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads (id),
    at TEXT NOT NULL,
    what TEXT NOT NULL,
    item_key TEXT
  );
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
`

function buildLegacyDb(path: string) {
  const db = new DatabaseSync(path)
  db.exec(LEGACY_SCHEMA)

  const addThread = db.prepare(
    `INSERT INTO threads (id, url, repo, kind, number, first_seen, unread, stance, archived_through)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  )
  const addNotif = db.prepare(
    `INSERT INTO notifications (id, thread_id, updated_at, seen_at, reason, case_json, detail_json, own)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const addJournal = db.prepare(
    `INSERT INTO journal (id, batch, thread_id, at, actor, what, notification_id, reverses, call, github, send_at, sent_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )

  // 1. Thread in skipped customer-support repo (must be completely excluded)
  addThread.run(
    "cs-1",
    "https://api.github.com/repos/oxidecomputer/customer-support/issues/1",
    "oxidecomputer/customer-support",
    "Issue",
    1,
    "2026-11-20T09:00:00Z",
    null,
    null,
  )
  addNotif.run(
    1,
    "cs-1",
    "2026-11-20T09:00:00Z",
    "2026-11-20T09:05:00Z",
    "subscribed",
    JSON.stringify({ repo: "oxidecomputer/customer-support", title: "Private" }),
    null,
    0,
  )
  db.prepare("INSERT INTO seen_items VALUES (?, ?, ?)").run(
    "cs-1",
    "commented:1",
    "2026-11-20T09:10:00.000Z",
  )

  // 2. Thread with classifier:done -> rule:restore -> user:aware + user:done (held)
  addThread.run(
    "t-aware",
    "https://api.github.com/repos/acme/core/pulls/10",
    "acme/core",
    "PullRequest",
    10,
    "2026-11-20T10:00:00Z",
    "aware",
    "2026-11-20T10:00:00Z",
  )
  addNotif.run(
    2,
    "t-aware",
    "2026-11-20T10:00:00Z",
    "2026-11-20T10:05:00Z",
    "subscribed",
    JSON.stringify({
      repo: "acme/core",
      kind: "PullRequest",
      number: 10,
      title: "Refactor runtime",
      url: "https://github.com/acme/core/pull/10",
      reason: "subscribed",
      state: "open",
      author: "alice",
      labels: ["perf"],
      size: { additions: 50, deletions: 10, files: 2 },
      body: "Opening **md**",
      comment: { author: "bob", body: "Latest md" },
      news: [{ event: "commented", who: "bob", at: "2026-11-20T10:00:00Z", body: "hi" }],
    }),
    JSON.stringify({
      bodyHtml: "<p>Opening <strong>md</strong></p>",
      comment: {
        author: "bob",
        url: "https://github.com/acme/core/pull/10#c1",
        bodyHtml: "<p>Latest md</p>",
      },
    }),
    0,
  )
  addJournal.run(
    1,
    1,
    "t-aware",
    "2026-11-20T10:06:00Z",
    "classifier",
    "done",
    2,
    null,
    "done",
    "superseded",
    null,
    null,
  )
  addJournal.run(
    2,
    2,
    "t-aware",
    "2026-11-20T10:07:00Z",
    "rule",
    "restore",
    2,
    1,
    null,
    "none",
    null,
    null,
  )
  addJournal.run(
    3,
    3,
    "t-aware",
    "2026-11-20T10:08:00Z",
    "user",
    "aware",
    2,
    null,
    "unsubscribe",
    "held",
    null,
    null,
  )
  addJournal.run(
    4,
    3,
    "t-aware",
    "2026-11-20T10:08:00Z",
    "user",
    "done",
    2,
    null,
    "done",
    "held",
    null,
    null,
  )

  // 3. Thread where user:ignore is later overridden by user:follow (must end up unsubscribed=false)
  //    plus a legacy read entry and an undone user:done so it remains in inbox.
  addThread.run(
    "t-follow-override",
    "https://api.github.com/repos/acme/core/issues/20",
    "acme/core",
    "Issue",
    20,
    "2026-11-20T11:00:00Z",
    "follow",
    null,
  )
  addNotif.run(
    3,
    "t-follow-override",
    "2026-11-20T11:00:00Z",
    "2026-11-20T11:05:00Z",
    "mention",
    JSON.stringify({
      repo: "acme/core",
      kind: "Issue",
      number: 20,
      title: "Track follow override",
      url: "https://github.com/acme/core/issues/20",
      state: "open",
      author: "carol",
      labels: [],
      body: "Details",
    }),
    JSON.stringify({ bodyHtml: "<p>Details</p>" }),
    0,
  )
  addJournal.run(
    5,
    5,
    "t-follow-override",
    "2026-11-20T11:06:00Z",
    "user",
    "read",
    3,
    null,
    "read",
    "sent",
    null,
    "2026-11-20T11:06:01Z",
  )
  addJournal.run(
    6,
    6,
    "t-follow-override",
    "2026-11-20T11:07:00Z",
    "user",
    "ignore",
    3,
    null,
    "unsubscribe",
    "sent",
    null,
    "2026-11-20T11:07:01Z",
  )
  addJournal.run(
    7,
    7,
    "t-follow-override",
    "2026-11-20T11:08:00Z",
    "user",
    "follow",
    3,
    null,
    "subscribe",
    "sent",
    null,
    "2026-11-20T11:08:01Z",
  )
  addJournal.run(
    8,
    8,
    "t-follow-override",
    "2026-11-20T11:09:00Z",
    "user",
    "done",
    3,
    null,
    "done",
    "dropped",
    null,
    null,
  )
  addJournal.run(
    9,
    9,
    "t-follow-override",
    "2026-11-20T11:10:00Z",
    "user",
    "undo",
    3,
    8,
    null,
    "none",
    null,
    null,
  )

  // 4. Thread with noop follow + undo of follow, plus classifier:done that keeps it cleared
  addThread.run(
    "t-classifier-done",
    "https://api.github.com/repos/acme/core/pulls/30",
    "acme/core",
    "PullRequest",
    30,
    "2026-11-20T12:00:00Z",
    null,
    "2026-11-20T12:00:00Z",
  )
  addNotif.run(
    4,
    "t-classifier-done",
    "2026-11-20T12:00:00Z",
    "2026-11-20T12:01:00Z",
    "subscribed",
    JSON.stringify({
      repo: "acme/core",
      kind: "PullRequest",
      number: 30,
      title: "Bump deps",
      url: "https://github.com/acme/core/pull/30",
      state: "open",
      author: "bot",
      labels: [],
      body: "Bump",
    }),
    null,
    0,
  )
  addJournal.run(
    10,
    10,
    "t-classifier-done",
    "2026-11-20T12:02:00Z",
    "user",
    "follow",
    4,
    null,
    null,
    "none",
    null,
    null,
  )
  addJournal.run(
    11,
    11,
    "t-classifier-done",
    "2026-11-20T12:03:00Z",
    "user",
    "undo",
    4,
    10,
    null,
    "none",
    null,
    null,
  )
  addJournal.run(
    12,
    12,
    "t-classifier-done",
    "2026-11-20T12:04:00Z",
    "classifier",
    "done",
    4,
    null,
    "done",
    "sent",
    null,
    "2026-11-20T12:04:05Z",
  )

  // Timelines, seen_items, opens, and meta (including legacy sweep keys that must be dropped)
  db.prepare("INSERT INTO timelines VALUES (?, ?, ?, ?)").run(
    "t-follow-override",
    "2026-11-20T11:00:00Z",
    "2026-11-20T11:05:00Z",
    JSON.stringify([
      { event: "commented", id: 101, who: "bob", at: "2026-11-20T11:00:00Z", body: "hi" },
    ]),
  )
  db.prepare("INSERT INTO seen_items VALUES (?, ?, ?)").run(
    "t-follow-override",
    "commented:101",
    "2026-11-20T11:15:00.000Z",
  )
  db.prepare("INSERT INTO opens VALUES (?, ?, ?, ?, ?)").run(
    1,
    "t-follow-override",
    "2026-11-20T11:16:00.000Z",
    "thread",
    null,
  )
  db.prepare("INSERT INTO meta VALUES (?, ?)").run(
    "last_modified",
    "Fri, 20 Nov 2026 12:00:00 GMT",
  )
  db.prepare("INSERT INTO meta VALUES (?, ?)").run("synced_at", "2026-11-20T12:05:00.000Z")
  db.prepare("INSERT INTO meta VALUES (?, ?)").run(
    "classifier_swept",
    "2026-11-13T00:00:00.000Z",
  )

  db.close()
}

describe("importFromLegacyDb", () => {
  let tmp: string | null = null

  afterEach(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true })
    tmp = null
  })

  test("translates legacy journal, preserves per-thread invariants, skips customer-support, and keeps held entries local-only", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-import-"))
    const sourcePath = join(tmp, "legacy.db")
    const destPath = join(tmp, "sema.db")
    buildLegacyDb(sourcePath)

    const report = importFromLegacyDb({ sourcePath, destPath })

    expect(report.threads).toEqual({
      source: 4,
      skippedRepo: 1,
      imported: 3,
      inbox: 1,
      unsubscribed: 1,
    })
    expect(report.invariant).toEqual({
      checkedThreads: 3,
      mismatches: [],
      pendingCalls: 0,
      legacyValues: 0,
      seenItemsMatch: true,
      opensMatch: true,
    })
    expect(report.metaKeys).toEqual(["last_modified", "synced_at"])
    expect(report.journal).toMatchObject({
      classifierDoneToRule: 2,
      awareToUnsubscribe: 1,
      ignoreToUnsubscribe: 1,
      restoreToUndo: 1,
      resolvedFollowToUndo: 1,
      droppedFollowNoop: 1,
      droppedRead: 1,
      droppedUndoOfDropped: 1,
      heldToLocalOnly: 2,
      droppedGithubToLocalOnly: 1,
      untranslatable: {},
    })

    const store = new Store(destPath)
    try {
      expect(store.hasThread("cs-1")).toBe(false)
      expect(store.inboxRows().map((r) => r.id)).toEqual(["t-follow-override"])

      const aware = store.threadData("t-aware")!
      expect(aware.inbox).toBe(false)
      expect(aware.unsubscribed).toBe(true)
      expect(aware.clearedSince).toBe("2026-11-20T10:00:00.000Z")
      expect(aware.body).toBe("Opening **md**")
      expect(aware.bodyHtml).toBe("<p>Opening <strong>md</strong></p>")
      expect(aware.comment).toEqual({
        author: "bob",
        url: "https://github.com/acme/core/pull/10#c1",
        body: "Latest md",
        bodyHtml: "<p>Latest md</p>",
      })

      // Held entries must have no pending call
      expect(store.due("live")).toEqual([])
      expect(store.seenKeys("t-follow-override")).toEqual(new Set(["commented:101"]))
      expect(store.timeline("t-follow-override", "2026-11-20T11:00:00.000Z")).toEqual([
        {
          event: "commented",
          id: 101,
          who: "bob",
          at: "2026-11-20T11:00:00.000Z",
          body: "hi",
        },
      ])
      expect(store.meta("last_modified")).toBe("Fri, 20 Nov 2026 12:00:00 GMT")
      expect(store.meta("classifier_swept")).toBeNull()
    } finally {
      store.close()
    }
  })

  describe("--force", () => {
    // A legacy source and an existing sema destination marked "old"
    const setup = () => {
      tmp = mkdtempSync(join(tmpdir(), "sema-import-"))
      const sourcePath = join(tmp, "legacy.db")
      const destPath = join(tmp, "sema.db")
      buildLegacyDb(sourcePath)
      const store = new Store(destPath)
      store.setMeta("marker", "old")
      store.close()
      const marker = (path: string) => {
        const db = new DatabaseSync(path)
        try {
          return (
            db.prepare("SELECT value FROM meta WHERE key = 'marker'").get()?.value ?? null
          )
        } finally {
          db.close()
        }
      }
      const files = () => readdirSync(tmp!).toSorted()
      return { tmp: tmp!, sourcePath, destPath, marker, files }
    }

    test("replaces the destination after verifying, keeping a backup", () => {
      const { sourcePath, destPath, marker, files } = setup()
      const report = importFromLegacyDb({ sourcePath, destPath, force: true })

      expect(report.ok).toBe(true)
      expect(marker(destPath)).toBeNull()
      const backups = files().filter((f) => f.startsWith("sema.db.pre-import-"))
      expect(backups).toHaveLength(1)
      expect(marker(join(tmp!, backups[0]!))).toBe("old")
      expect(files()).toEqual(["legacy.db", "sema.db", "sema.db.lock", backups[0]!])
    })

    test("leaves the destination alone when the source lacks a table", () => {
      const { sourcePath, destPath, marker, files } = setup()
      const db = new DatabaseSync(sourcePath)
      db.exec("DROP TABLE opens")
      db.close()

      expect(() => importFromLegacyDb({ sourcePath, destPath, force: true })).toThrow(
        /no such table: opens/,
      )
      expect(marker(destPath)).toBe("old")
      expect(files()).toEqual(["legacy.db", "sema.db", "sema.db.lock"])
    })

    test("fails verification on an unknown legacy action and leaves the destination alone", () => {
      const { sourcePath, destPath, marker, files } = setup()
      const db = new DatabaseSync(sourcePath)
      db.prepare(
        `INSERT INTO journal (id, batch, thread_id, at, actor, what, notification_id, github)
         VALUES (13, 13, 't-classifier-done', '2026-11-20T12:05:00Z', 'user', 'snooze', 4, 'none')`,
      ).run()
      db.close()

      const report = importFromLegacyDb({ sourcePath, destPath, force: true })
      expect(marker(destPath)).toBe("old")
      expect(report.ok).toBe(false)
      expect(report.journal.untranslatable).toEqual({ "user:snooze": 1 })
      expect(files()).toEqual(["legacy.db", "sema.db", "sema.db.lock"])
    })

    test("refuses a destination that sema has open", () => {
      const { sourcePath, destPath, marker } = setup()
      const store = new Store(destPath)
      try {
        expect(() => importFromLegacyDb({ sourcePath, destPath, force: true })).toThrow(
          /stop sema first/,
        )
      } finally {
        store.close()
      }
      expect(marker(destPath)).toBe("old")
    })

    test("refuses a destination that is open", () => {
      const { sourcePath, destPath, marker } = setup()
      const open = new DatabaseSync(destPath)
      try {
        open.exec("PRAGMA journal_mode = WAL")
        open.prepare("SELECT 1 FROM meta").get()
        expect(() => importFromLegacyDb({ sourcePath, destPath, force: true })).toThrow(
          /in use/,
        )
      } finally {
        open.close()
      }
      expect(marker(destPath)).toBe("old")
    })
  })
})
