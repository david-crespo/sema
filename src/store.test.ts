import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, test } from "vitest"
import { SCHEMA_VERSION, Store, liveIds, type FetchedSighting } from "./store.ts"
import type { ThreadNotification } from "./types.ts"

const makeNotification = (
  overrides: Partial<ThreadNotification> = {},
): ThreadNotification => ({
  id: "100",
  reason: "subscribed",
  unread: true,
  updatedAt: "2026-11-20T10:00:00.000Z",
  repo: "acme/core",
  subject: {
    title: "Fix widget",
    kind: "PullRequest",
    url: "https://api.github.com/repos/acme/core/pulls/42",
    latestCommentUrl: null,
  },
  ...overrides,
})

const makeSighting = (
  n: ThreadNotification,
  overrides: Partial<FetchedSighting> = {},
): FetchedSighting => ({
  repo: n.repo,
  kind: n.subject.kind,
  number: 42,
  url: "https://github.com/acme/core/pull/42",
  title: n.subject.title,
  state: "open",
  author: "bob",
  labels: ["bug"],
  size: { additions: 10, deletions: 2, files: 1 },
  body: "Opening body",
  bodyHtml: "<p>Opening body</p>",
  comment: null,
  snapshot: {
    v: 1,
    repo: n.repo,
    kind: n.subject.kind,
    number: 42,
    title: n.subject.title,
    body: "Opening body",
    comment: null,
    state: "open",
    author: "bob",
    labels: ["bug"],
    size: { additions: 10, deletions: 2, files: 1 },
    reason: n.reason,
    unsubscribed: false,
    items: [],
  },
  own: false,
  ...overrides,
})

const LIVE = { delayMs: 0, origin: "live" } as const

/** Threads as the page shows them at their first sighting */
const shown = (...ids: string[]) =>
  ids.map((id) => ({ id, updatedAt: "2026-11-20T10:00:00.000Z" }))

describe("Store", () => {
  let tmp: string | null = null
  const openStores: Store[] = []
  const makeStore = (path = ":memory:") => {
    const s = new Store(path)
    openStores.push(s)
    return s
  }

  afterEach(() => {
    for (const s of openStores.splice(0)) s.close()
    if (tmp) rmSync(tmp, { recursive: true, force: true })
    tmp = null
  })

  test("undo restores every thread of a batch, however large", () => {
    const store = makeStore()
    const ids = Array.from({ length: 251 }, (_, i) => `b-${i}`)
    for (const id of ids) {
      const n = makeNotification({ id })
      store.record(n, makeSighting(n), LIVE)
    }
    const { batch } = store.act(shown(...ids), "unsubscribe", {
      delayMs: 5000,
      origin: "live",
    })
    expect(store.inboxRows()).toEqual([])
    const undone = store.undo(batch!, LIVE)
    expect(undone.map((t) => t.outcome)).toEqual(ids.map(() => "undone"))
    expect(store.inboxRows()).toHaveLength(251)
    expect(store.due("live")).toEqual([])
  })

  test("liveIds resolves nested reversals", () => {
    expect(
      liveIds([
        { id: 1, reverses: null },
        { id: 2, reverses: 1 },
        { id: 3, reverses: 2 },
      ]),
    ).toEqual(new Set([1, 3]))
  })

  test("records sightings, returns only inbox rows, and handles done/unsubscribe/undo", () => {
    const store = makeStore()
    const n1 = makeNotification({ id: "1", updatedAt: "2026-11-20T10:00:00.000Z" })
    const n2 = makeNotification({ id: "2", updatedAt: "2026-11-20T11:00:00.000Z" })
    store.record(n1, makeSighting(n1), LIVE)
    store.record(n2, makeSighting(n2), LIVE)

    expect(store.inboxRows().map((r) => r.id)).toEqual(["2", "1"])

    // Unsubscribe marks both unsubscribed and done as one batch
    const { batch } = store.act(shown("1"), "unsubscribe", {
      delayMs: 5000,
      origin: "live",
    } as const)
    expect(batch).not.toBeNull()
    expect(store.inboxRows().map((r) => r.id)).toEqual(["2"])
    expect(store.threadData("1")?.unsubscribed).toBe(true)
    expect(store.threadData("1")?.inbox).toBe(false)

    // Undo before send supersedes waiting calls without queueing subscribe
    const undone = store.undo(batch!, { delayMs: 5000, origin: "live" } as const)
    expect(undone).toEqual([{ id: "1", outcome: "undone" }])
    expect(store.undo(batch!, LIVE)).toEqual([{ id: "1", outcome: "nothing" }])
    expect(store.inboxRows().map((r) => r.id)).toEqual(["2", "1"])
    expect(store.threadData("1")?.unsubscribed).toBe(false)
    expect(store.journalFor("1").map((e) => [e.what, e.call, e.github])).toEqual([
      ["unsubscribe", "unsubscribe", "superseded"],
      ["done", "done", "superseded"],
      ["undo", null, "none"],
      ["undo", null, "none"],
    ])

    // Unsubscribe again, simulate send completing, then undo -> queues subscribe
    const again = store.act(shown("1"), "unsubscribe", LIVE).batch!
    for (const e of store.due("live")) {
      expect(store.claim(e)).toBe(true)
      store.finish(e, "sent")
    }
    expect(store.undo(again, LIVE)).toEqual([{ id: "1", outcome: "alreadySent" }])
    const tail = store.journalFor("1").slice(-2)
    expect(tail.map((e) => [e.what, e.call, e.github])).toEqual([
      ["undo", "subscribe", "waiting"],
      ["undo", null, "none"],
    ])
  })

  test("Release threads never queue subscription calls", () => {
    const store = makeStore()
    const rel = makeNotification({
      id: "rel-1",
      subject: {
        title: "v1.0.0",
        kind: "Release",
        url: "https://api.github.com/repos/acme/core/releases/1",
        latestCommentUrl: null,
      },
    })
    store.record(rel, makeSighting(rel, { kind: "Release", number: null }), LIVE)
    store.act(shown("rel-1"), "unsubscribe", LIVE)
    expect(store.journalFor("rel-1").map((e) => [e.what, e.call, e.github])).toEqual([
      ["unsubscribe", null, "none"],
      ["done", "done", "waiting"],
    ])
  })

  test("automatic rules: own-only, merged-by-user, and unsubscribed non-addressed", () => {
    const store = makeStore()

    // 1. Own-only activity stays out of inbox and records own:done
    const ownN = makeNotification({ id: "own-1" })
    store.record(ownN, makeSighting(ownN, { own: true }), LIVE)
    expect(store.inboxRows()).toEqual([])
    expect(store.journalFor("own-1").map((e) => [e.actor, e.what, e.call])).toEqual([
      ["own", "done", "done"],
    ])

    // 2. Merged PR by user records merged:done once (even if later undone)
    const m1 = makeNotification({ id: "m-1", updatedAt: "2026-11-20T10:00:00.000Z" })
    store.record(m1, makeSighting(m1, { state: "merged", mergedOwn: true }), LIVE)
    expect(store.inboxRows()).toEqual([])
    expect(store.journalFor("m-1").map((e) => [e.actor, e.what])).toEqual([
      ["merged", "done"],
    ])
    store.undo(store.journalFor("m-1")[0]!.batch, LIVE)
    const m2 = makeNotification({ id: "m-1", updatedAt: "2026-11-20T11:00:00.000Z" })
    store.record(m2, makeSighting(m2, { state: "merged", mergedOwn: true }), LIVE)
    expect(store.inboxRows().map((r) => r.id)).toEqual(["m-1"])

    // 3. Unsubscribed thread ignores later non-addressed activity, resurfaces on mention
    const u1 = makeNotification({ id: "u-1", updatedAt: "2026-11-20T10:00:00.000Z" })
    store.record(u1, makeSighting(u1), LIVE)
    store.act(shown("u-1"), "unsubscribe", LIVE)
    const u2 = makeNotification({
      id: "u-1",
      reason: "subscribed",
      updatedAt: "2026-11-20T11:00:00.000Z",
    })
    store.record(u2, makeSighting(u2), LIVE)
    expect(store.threadData("u-1")?.inbox).toBe(false)
    expect(store.journalFor("u-1").at(-1)?.actor).toBe("rule")

    const u3 = makeNotification({
      id: "u-1",
      reason: "mention",
      updatedAt: "2026-11-20T12:00:00.000Z",
    })
    store.record(u3, makeSighting(u3), LIVE)
    expect(store.threadData("u-1")?.inbox).toBe(true)
    expect(store.threadData("u-1")?.clearedSince).toBe("2026-11-20T10:00:00.000Z")
  })

  test("a new sighting under another repo name updates the thread's repo", () => {
    const store = makeStore()
    const n1 = makeNotification({ id: "1" })
    store.record(n1, makeSighting(n1), LIVE)
    const n2 = makeNotification({
      id: "1",
      repo: "acme/renamed",
      updatedAt: "2026-11-20T11:00:00.000Z",
    })
    store.record(n2, makeSighting(n2), LIVE)
    expect(store.threadData("1")?.repo).toBe("acme/renamed")
  })

  test("claim marks stale done instead of sending when newer sighting arrived", () => {
    const store = makeStore()
    const n1 = makeNotification({ id: "s-1", updatedAt: "2026-11-20T10:00:00.000Z" })
    store.record(n1, makeSighting(n1), LIVE)
    store.act(shown("s-1"), "done", LIVE)
    const [entry] = store.due("live")
    expect(entry).toBeDefined()

    const n2 = makeNotification({ id: "s-1", updatedAt: "2026-11-20T11:00:00.000Z" })
    store.record(n2, makeSighting(n2), LIVE)

    expect(store.claim(entry!)).toBe(false)
    expect(store.journalFor("s-1")[0]?.github).toBe("stale")
  })

  test("startup marks interrupted live sends unknown, even undone ones, and never resends them", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
    const dbPath = join(tmp, "sema.db")

    const s1 = new Store(dbPath)
    for (const id of ["r-1", "r-2", "r-3"]) {
      const n = makeNotification({ id })
      s1.record(n, makeSighting(n), LIVE)
    }
    s1.act(shown("r-1"), "done", LIVE)
    const { batch: r2 } = s1.act(shown("r-2"), "done", LIVE)
    s1.act(shown("r-3"), "done", { delayMs: 0, origin: "simulate" })
    for (const e of [...s1.due("live"), ...s1.due("simulate")])
      expect(s1.claim(e)).toBe(true)
    // r-2 is undone while its request is in flight
    s1.undo(r2!, LIVE)
    s1.backup("test")

    // A second store on the same file is refused before it can recover anything
    expect(() => new Store(dbPath)).toThrow(/locked/)
    expect(s1.journalFor("r-1")[0]?.github).toBe("sending")
    s1.close()

    const backups = readdirSync(tmp).filter((f) => f.startsWith("sema.db.pre-test-"))
    expect(backups).toHaveLength(1)
    expect(existsSync(join(tmp, backups[0]!))).toBe(true)

    const s2 = makeStore(dbPath)
    expect(["r-1", "r-2", "r-3"].map((id) => s2.journalFor(id)[0]?.github)).toEqual([
      "unknown",
      "unknown",
      "waiting",
    ])
    expect(s2.due("live")).toEqual([])
    expect(s2.due("simulate").map((e) => e.threadId)).toEqual(["r-3"])

    const raw = new DatabaseSync(dbPath, { readOnly: true })
    const { user_version } = raw.prepare("PRAGMA user_version").get() as {
      user_version: number
    }
    raw.close()
    expect(user_version).toBe(SCHEMA_VERSION)
  })

  test("persists seen_items, opens, and timelines with staleness invalidation", () => {
    const store = makeStore()
    const n = makeNotification({ id: "t-1", updatedAt: "2026-11-20T10:00:00.000Z" })
    store.record(n, makeSighting(n), LIVE)

    expect(store.markSeen("missing", ["k1"])).toBe(false)
    expect(store.markSeen("t-1", ["commented:1", "commented:2"])).toBe(true)
    expect(store.seenKeys("t-1")).toEqual(new Set(["commented:1", "commented:2"]))

    expect(store.recordOpen("missing", "thread")).toBe(false)
    expect(store.recordOpen("t-1", "thread")).toBe(true)
    expect(store.recordOpen("t-1", "github", "commented:1")).toBe(true)

    expect(store.missingTimelines().map((t) => t.id)).toEqual(["t-1"])
    store.saveTimeline("t-1", "2026-11-20T10:00:00Z", [
      { event: "commented", id: 1, who: "bob", at: "2026-11-20T10:00:00Z", body: "hi" },
    ])
    expect(store.missingTimelines()).toEqual([])
    expect(store.timeline("t-1", "2026-11-20T10:00:00Z")).toHaveLength(1)
    expect(store.timeline("t-1", "2026-11-20T11:00:00Z")).toBeNull()
  })

  test("migrating from schema 1 backs up and marks every entry as not live", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
    const dbPath = join(tmp, "sema.db")
    const s1 = new Store(dbPath)
    for (const id of ["1", "2", "3"]) {
      const n = makeNotification({ id })
      s1.record(n, makeSighting(n), LIVE)
    }
    s1.act(shown("1"), "unsubscribe", LIVE)
    s1.act(shown("2", "3"), "done", LIVE)
    s1.close()
    // Rewrite the file into its schema 1 shape: no origin column, simulated
    // completions recorded as sent, and a held entry.
    const raw = new DatabaseSync(dbPath)
    raw.exec(`UPDATE journal SET github = 'sent' WHERE thread_id = '1';
      UPDATE journal SET github = 'held', send_at = NULL WHERE thread_id = '3';
      UPDATE threads SET subscribed = 0, done_through = updated_at WHERE id = '1';
      ALTER TABLE journal DROP COLUMN origin;
      PRAGMA user_version = 1`)
    raw.close()

    const s2 = makeStore(dbPath)
    expect(
      readdirSync(tmp).filter((f) => f.startsWith("sema.db.pre-schema-1-")),
    ).toHaveLength(1)
    const rows = ["1", "2", "3"].flatMap((id) =>
      s2.journalFor(id).map((e) => [id, e.origin, e.call, e.github]),
    )
    expect(rows).toEqual([
      ["1", "simulate", "unsubscribe", "simulated"],
      ["1", "simulate", "done", "simulated"],
      ["2", "simulate", "done", "waiting"],
      ["3", "simulate", null, "none"],
    ])
    expect(s2.due("live")).toEqual([])
    // Undoing the migrated unsubscribe queues no subscribe
    const undoOpts = { delayMs: 0, origin: "live" } as const
    s2.undo(s2.journalFor("1")[0]!.batch, undoOpts)
    expect(
      s2
        .journalFor("1")
        .slice(2)
        .map((e) => e.call),
    ).toEqual([null, null])
    expect(s2.due("live")).toEqual([])
  })
})
