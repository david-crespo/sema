import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, test } from "vitest"
import { SCHEMA_VERSION, Store, standingIds, type FetchedSighting } from "./store.ts"
import type { Mode, ThreadNotification } from "./types.ts"

const makeNotification = (
  overrides: Partial<ThreadNotification> = {},
): ThreadNotification => ({
  id: "100",
  reason: "subscribed",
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
  news: [],
  own: false,
  ...overrides,
})

/** Threads as the page shows them at their first sighting */
const shown = (...ids: string[]) =>
  ids.map((id) => ({ id, updatedAt: "2026-11-20T10:00:00.000Z" }))

describe("Store", () => {
  let tmp: string | null = null
  const openStores: Store[] = []
  const makeStore = (path = ":memory:", mode: Mode = "live") => {
    const s = new Store(path, mode)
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
      store.record(n, makeSighting(n), 0)
    }
    const { batch } = store.act(shown(...ids), "unsubscribe", 5000)
    expect(store.inboxRows()).toEqual([])
    const undone = store.undo(batch!, 0)
    expect(undone.map((t) => t.outcome)).toEqual(ids.map(() => "undone"))
    expect(store.inboxRows()).toHaveLength(251)
    expect(store.due()).toEqual([])
  })

  test("standingIds resolves nested reversals", () => {
    expect(
      standingIds([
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
    store.record(n1, makeSighting(n1), 0)
    store.record(n2, makeSighting(n2), 0)

    expect(store.inboxRows().map((r) => r.id)).toEqual(["2", "1"])

    // Unsubscribe marks both unsubscribed and done as one batch
    const { batch } = store.act(shown("1"), "unsubscribe", 5000)
    expect(batch).not.toBeNull()
    expect(store.inboxRows().map((r) => r.id)).toEqual(["2"])
    expect(store.threadData("1")?.detail.unsubscribed).toBe(true)
    expect(store.threadData("1")?.detail.inbox).toBe(false)

    // Undo before send supersedes waiting calls without queueing subscribe
    const undone = store.undo(batch!, 5000)
    expect(undone).toEqual([{ id: "1", outcome: "undone" }])
    expect(store.undo(batch!, 0)).toEqual([{ id: "1", outcome: "nothing" }])
    expect(store.inboxRows().map((r) => r.id)).toEqual(["2", "1"])
    expect(store.threadData("1")?.detail.unsubscribed).toBe(false)
    expect(store.journalFor("1").map((e) => [e.what, e.call, e.github])).toEqual([
      ["unsubscribe", "unsubscribe", "superseded"],
      ["done", "done", "superseded"],
      ["undo", null, "none"],
      ["undo", null, "none"],
    ])

    // Unsubscribe again, simulate send completing, then undo -> queues subscribe
    const again = store.act(shown("1"), "unsubscribe", 0).batch!
    for (const e of store.due()) {
      expect(store.claim(e)).toBe(true)
      store.finish(e, "sent")
    }
    expect(store.undo(again, 0)).toEqual([{ id: "1", outcome: "alreadySent" }])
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
    store.record(rel, makeSighting(rel, { kind: "Release", number: null }), 0)
    store.act(shown("rel-1"), "unsubscribe", 0)
    expect(store.journalFor("rel-1").map((e) => [e.what, e.call, e.github])).toEqual([
      ["unsubscribe", null, "none"],
      ["done", "done", "waiting"],
    ])
  })

  test("automatic rules: own-only, merged-by-user, and unsubscribed non-addressed", () => {
    const store = makeStore()

    // 1. Own-only activity stays out of inbox and records own:done
    const ownN = makeNotification({ id: "own-1" })
    store.record(ownN, makeSighting(ownN, { own: true }), 0)
    expect(store.inboxRows()).toEqual([])
    expect(store.journalFor("own-1").map((e) => [e.actor, e.what, e.call])).toEqual([
      ["own", "done", "done"],
    ])

    // 2. Merged PR by user records merged:done once (even if later undone)
    const m1 = makeNotification({ id: "m-1", updatedAt: "2026-11-20T10:00:00.000Z" })
    store.record(m1, makeSighting(m1, { state: "merged", mergedOwn: true }), 0)
    expect(store.inboxRows()).toEqual([])
    expect(store.journalFor("m-1").map((e) => [e.actor, e.what])).toEqual([
      ["merged", "done"],
    ])
    store.undo(store.journalFor("m-1")[0]!.batch, 0)
    const m2 = makeNotification({ id: "m-1", updatedAt: "2026-11-20T11:00:00.000Z" })
    store.record(m2, makeSighting(m2, { state: "merged", mergedOwn: true }), 0)
    expect(store.inboxRows().map((r) => r.id)).toEqual(["m-1"])

    // 3. Unsubscribed thread ignores later non-addressed activity, resurfaces on mention
    const u1 = makeNotification({ id: "u-1", updatedAt: "2026-11-20T10:00:00.000Z" })
    store.record(u1, makeSighting(u1), 0)
    store.act(shown("u-1"), "unsubscribe", 0)
    const u2 = makeNotification({
      id: "u-1",
      reason: "subscribed",
      updatedAt: "2026-11-20T11:00:00.000Z",
    })
    store.record(u2, makeSighting(u2), 0)
    expect(store.threadData("u-1")?.detail.inbox).toBe(false)
    expect(store.journalFor("u-1").at(-1)?.actor).toBe("unsubscribed")

    const u3 = makeNotification({
      id: "u-1",
      reason: "mention",
      updatedAt: "2026-11-20T12:00:00.000Z",
    })
    store.record(u3, makeSighting(u3), 0)
    expect(store.threadData("u-1")?.detail.inbox).toBe(true)
    expect(store.threadData("u-1")?.clearedSince).toBe("2026-11-20T10:00:00.000Z")
  })

  test("the user's last clear follows user, own, and merged dones through undo and undo of undo", () => {
    const store = makeStore()
    const at = (h: number) => `2026-11-20T${h}:00:00.000Z`
    const sight = (h: number, overrides: Partial<FetchedSighting> = {}) => {
      const n = makeNotification({ id: "c", updatedAt: at(h) })
      store.record(n, makeSighting(n, overrides), 0)
    }
    const cleared = () => {
      const t = store.threadData("c")!
      return [t.clearedSince, t.clearedActor]
    }
    sight(10)
    expect(cleared()).toEqual([null, null])
    store.act([{ id: "c", updatedAt: at(10) }], "done", 0)
    expect(cleared()).toEqual([at(10), "user"])
    sight(11, { own: true })
    expect(cleared()).toEqual([at(11), "own"])
    store.undo(store.journalFor("c").at(-1)!.batch, 0)
    expect(cleared()).toEqual([at(10), "user"])
    store.undo(store.journalFor("c").at(-1)!.batch, 0)
    expect(cleared()).toEqual([at(11), "own"])
    sight(12, { mergedOwn: true })
    expect(cleared()).toEqual([at(12), "merged"])
  })

  test("a new sighting under another repo name updates the thread's repo", () => {
    const store = makeStore()
    const n1 = makeNotification({ id: "1" })
    store.record(n1, makeSighting(n1), 0)
    const n2 = makeNotification({
      id: "1",
      repo: "acme/renamed",
      updatedAt: "2026-11-20T11:00:00.000Z",
    })
    store.record(n2, makeSighting(n2), 0)
    expect(store.threadData("1")?.detail.repo).toBe("acme/renamed")
  })

  test("claim marks stale done instead of sending when newer sighting arrived", () => {
    const store = makeStore()
    const n1 = makeNotification({ id: "s-1", updatedAt: "2026-11-20T10:00:00.000Z" })
    store.record(n1, makeSighting(n1), 0)
    store.act(shown("s-1"), "done", 0)
    const [entry] = store.due()
    expect(entry).toBeDefined()

    const n2 = makeNotification({ id: "s-1", updatedAt: "2026-11-20T11:00:00.000Z" })
    store.record(n2, makeSighting(n2), 0)

    expect(store.claim(entry!)).toBe(false)
    expect(store.journalFor("s-1")[0]?.github).toBe("stale")
  })

  test("startup marks interrupted live sends unknown, even undone ones, and never resends them", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
    const dbPath = join(tmp, "sema.db")

    const s1 = new Store(dbPath, "live")
    for (const id of ["r-1", "r-2"]) {
      const n = makeNotification({ id })
      s1.record(n, makeSighting(n), 0)
    }
    s1.act(shown("r-1"), "done", 0)
    const { batch: r2 } = s1.act(shown("r-2"), "done", 0)
    for (const e of s1.due()) expect(s1.claim(e)).toBe(true)
    // r-2 is undone while its request is in flight
    s1.undo(r2!, 0)

    // A second store on the same file is refused before it can recover anything
    expect(() => new Store(dbPath, "live")).toThrow(/locked/)
    expect(s1.journalFor("r-1")[0]?.github).toBe("sending")
    s1.close()

    const s2 = makeStore(dbPath)
    expect(["r-1", "r-2"].map((id) => s2.journalFor(id)[0]?.github)).toEqual([
      "unknown",
      "unknown",
    ])
    expect(s2.due()).toEqual([])

    const raw = new DatabaseSync(dbPath, { readOnly: true })
    const { user_version } = raw.prepare("PRAGMA user_version").get() as {
      user_version: number
    }
    raw.close()
    expect(user_version).toBe(SCHEMA_VERSION)
  })

  test("startup expires an interrupted simulation", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
    const dbPath = join(tmp, "sema.db")
    const s1 = new Store(dbPath, "simulate")
    const n = makeNotification({ id: "r" })
    s1.record(n, makeSighting(n), 0)
    s1.act(shown("r"), "done", 0)
    expect(s1.claim(s1.due()[0]!)).toBe(true)
    s1.close()
    const s2 = makeStore(dbPath, "simulate")
    expect(s2.journalFor("r").map((e) => e.github)).toEqual(["expired"])
    expect(s2.due()).toEqual([])
  })

  test("claim does not send the done of an unsubscribe whose call expired", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
    const dbPath = join(tmp, "sema.db")
    const store = makeStore(dbPath)
    const n = makeNotification({ id: "x" })
    store.record(n, makeSighting(n), 0)
    store.act(shown("x"), "unsubscribe", 0)
    const raw = new DatabaseSync(dbPath)
    raw.exec("UPDATE journal SET github = 'expired' WHERE call = 'unsubscribe'")
    raw.close()
    const [done] = store.due()
    expect(store.claim(done!)).toBe(false)
    expect(store.journalFor("x").map((e) => [e.github, e.error])).toEqual([
      ["expired", null],
      ["failed", "Not sent: the unsubscribe before it is expired"],
    ])
  })

  test("persists seen_items and timelines with staleness invalidation", () => {
    const store = makeStore()
    const n = makeNotification({ id: "t-1", updatedAt: "2026-11-20T10:00:00.000Z" })
    store.record(n, makeSighting(n), 0)

    expect(store.markSeen("missing", ["k1"])).toBe(false)
    expect(store.markSeen("t-1", ["commented:1", "commented:2"])).toBe(true)
    expect(store.seenKeys("t-1")).toEqual(new Set(["commented:1", "commented:2"]))

    expect(store.missingTimelines().map((t) => t.id)).toEqual(["t-1"])
    store.saveTimeline("t-1", "2026-11-20T10:00:00.000Z", [
      { event: "commented", id: 1, who: "bob", at: "2026-11-20T10:00:00.000Z", body: "hi" },
    ])
    expect(store.missingTimelines()).toEqual([])
    expect(store.timeline("t-1", "2026-11-20T10:00:00.000Z")).toHaveLength(1)
    expect(store.timeline("t-1", "2026-11-20T11:00:00.000Z")).toBeNull()
  })

  test("a database records the mode it was created in and reopens in that mode", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
    for (const mode of ["simulate", "live"] as const) {
      const dbPath = join(tmp, `${mode}.db`)
      new Store(dbPath, mode).close()
      const raw = new DatabaseSync(dbPath, { readOnly: true })
      expect(raw.prepare("SELECT value FROM meta WHERE key = 'mode'").get()?.value).toBe(
        mode,
      )
      raw.close()
      expect(makeStore(dbPath, mode).mode).toBe(mode)
    }
  })

  test("refuses a database created in the other mode and changes nothing in it", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
    for (const [created, opened] of [
      ["simulate", "live"],
      ["live", "simulate"],
    ] as const) {
      const dbPath = join(tmp, `${created}.db`)
      const s1 = new Store(dbPath, created)
      for (const id of ["1", "2"]) {
        const n = makeNotification({ id })
        s1.record(n, makeSighting(n), 0)
      }
      s1.act(shown("1", "2"), "done", 0)
      // One call is in flight and one is waiting when the process stops
      expect(s1.claim(s1.due()[0]!)).toBe(true)
      s1.close()
      const contents = () => {
        const raw = new DatabaseSync(dbPath, { readOnly: true })
        const rows = ["journal", "meta"].map((t) => raw.prepare(`SELECT * FROM ${t}`).all())
        raw.close()
        return rows
      }
      const before = contents()

      expect(() => makeStore(dbPath, opened)).toThrow(
        `${dbPath} was created in ${created} mode, and this sema runs in ${opened} mode. Use another database file for ${opened} mode.`,
      )
      expect(contents()).toEqual(before)
    }
  })

  test("refuses a database with no recorded mode", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
    const dbPath = join(tmp, "sema.db")
    new Store(dbPath, "live").close()
    const raw = new DatabaseSync(dbPath)
    raw.exec("DELETE FROM meta WHERE key = 'mode'")
    raw.close()
    expect(() => makeStore(dbPath)).toThrow(
      `${dbPath} has no recorded mode. Move the file aside to start with a new database.`,
    )
  })

  test("refuses a database with another schema version and leaves it as it is", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
    const dbPath = join(tmp, "sema.db")
    const old = new DatabaseSync(dbPath)
    old.exec(`CREATE TABLE threads (id TEXT); PRAGMA user_version = ${SCHEMA_VERSION - 1}`)
    old.close()
    expect(() => makeStore(dbPath)).toThrow(
      `${dbPath} has schema ${SCHEMA_VERSION - 1}, and this sema uses schema ${SCHEMA_VERSION}. Move the file aside to start with a new database.`,
    )
    const raw = new DatabaseSync(dbPath, { readOnly: true })
    expect(raw.prepare("PRAGMA user_version").get()?.user_version).toBe(SCHEMA_VERSION - 1)
    expect(raw.prepare("SELECT name FROM sqlite_master").all()).toEqual([
      { name: "threads" },
    ])
    raw.close()
  })
})
