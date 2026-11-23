import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, test } from "vitest"
import { SCHEMA_VERSION, Store, standingIds, type FetchedSighting } from "./store.ts"
import { MERGED, type Mode, type ThreadNotification } from "./types.ts"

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
    const undone = store.undo(batch!, 0).threads
    expect(undone.map((t) => t.outcome)).toEqual(ids.map(() => "undone"))
    expect(store.inboxRows()).toHaveLength(251)
    expect(store.due()).toEqual([])
  })

  test("standingIds resolves nested reversals", () => {
    expect(
      standingIds([{ id: 1 }, { id: 2, reverses: 1 }, { id: 3, reverses: 2 }]),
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

    // Undo before send cancels the waiting calls without queueing subscribe
    const undone = store.undo(batch!, 5000).threads
    expect(undone).toEqual([{ id: "1", outcome: "undone" }])
    expect(store.undo(batch!, 0).threads).toEqual([{ id: "1", outcome: "nothing" }])
    expect(store.inboxRows().map((r) => r.id)).toEqual(["2", "1"])
    expect(store.threadData("1")?.detail.unsubscribed).toBe(false)
    const [unsubscribe, undo] = store.actionsFor("1")
    expect([unsubscribe?.kind, undo?.kind]).toEqual(["unsubscribe", "undo"])
    expect(store.callsFor("1").map((c) => [c.actionId, c.kind, c.state])).toEqual([
      [unsubscribe!.id, "unsubscribe", "cancelled"],
      [unsubscribe!.id, "done", "cancelled"],
    ])

    // Unsubscribe again, send its calls, then undo -> queues subscribe
    const again = store.act(shown("1"), "unsubscribe", 0).batch!
    for (const c of store.due()) {
      expect(store.claim(c, null)?.state).toBe("sending")
      store.finish(c, "sent")
    }
    expect(store.undo(again, 0).threads).toEqual([{ id: "1", outcome: "alreadySent" }])
    expect(store.actionsFor("1").map((a) => a.kind)).toEqual([
      "unsubscribe",
      "undo",
      "unsubscribe",
      "undo",
    ])
    expect(
      store
        .callsFor("1")
        .map((c) => [c.kind, c.state])
        .slice(2),
    ).toEqual([
      ["unsubscribe", "sent"],
      ["done", "sent"],
      ["subscribe", "waiting"],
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
    expect(store.actionsFor("rel-1").map((a) => a.kind)).toEqual(["unsubscribe"])
    expect(store.callsFor("rel-1").map((c) => [c.kind, c.state])).toEqual([
      ["done", "waiting"],
    ])
  })

  test("automatic rules: own-only, merged-by-user, and unsubscribed non-addressed", () => {
    const store = makeStore()

    // 1. Own-only activity stays out of inbox and records own:done
    const ownN = makeNotification({ id: "own-1" })
    store.record(ownN, makeSighting(ownN, { own: true }), 0)
    expect(store.inboxRows()).toEqual([])
    expect(store.actionsFor("own-1").map((a) => [a.actor, a.kind])).toEqual([
      ["own", "done"],
    ])
    expect(store.callsFor("own-1").map((c) => c.kind)).toEqual(["done"])

    // 2. Merged PR by user records merged:done once (even if later undone),
    // until someone else acts
    const m1 = makeNotification({ id: "m-1", updatedAt: "2026-11-20T10:00:00.000Z" })
    store.record(m1, makeSighting(m1, { state: "merged", closedOwn: MERGED }), 0)
    expect(store.inboxRows()).toEqual([])
    expect(store.actionsFor("m-1").map((a) => [a.actor, a.kind])).toEqual([
      ["merged", "done"],
    ])
    store.undo(store.actionsFor("m-1")[0]!.batch, 0)
    const m2 = makeNotification({ id: "m-1", updatedAt: "2026-11-20T11:00:00.000Z" })
    store.record(m2, makeSighting(m2, { state: "merged", own: true, closedOwn: MERGED }), 0)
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
    expect(store.actionsFor("u-1").at(-1)?.actor).toBe("unsubscribed")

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
    store.undo(store.actionsFor("c").at(-1)!.batch, 0)
    expect(cleared()).toEqual([at(10), "user"])
    store.undo(store.actionsFor("c").at(-1)!.batch, 0)
    expect(cleared()).toEqual([at(11), "own"])
    sight(12, { closedOwn: MERGED })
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

  test("a call is never due before a waiting call it follows", () => {
    // So the sender never finds a due call held back by one that isn't due,
    // which it would try again at once. A call follows a waiting call only as
    // an unsubscribe's done, added after it with the same delay, or as a call
    // repointed to a throttled call's retry, which postpone() holds back to
    // the retry's time. postpone() keeps the order of waiting calls, and a
    // subscription call follows only a call that is sending.
    const store = makeStore()
    /** For each waiting call that follows a waiting call, whether it is due
     *  no earlier */
    const order = (id: string) => {
      const calls = store.callsFor(id)
      return calls.flatMap((c) => {
        const p = calls.find((q) => q.id === c.afterCall)
        return c.state === "waiting" && p?.state === "waiting"
          ? [[p.kind, c.kind, p.sendAt <= c.sendAt]]
          : []
      })
    }
    for (const id of ["a", "b"]) {
      const n = makeNotification({ id })
      store.record(n, makeSighting(n), 0)
    }

    store.act(shown("a"), "unsubscribe", 50)
    expect(order("a")).toEqual([["unsubscribe", "done", true]])
    store.postpone(Date.now() + 60_000)
    expect(order("a")).toEqual([["unsubscribe", "done", true]])

    store.act(shown("b"), "unsubscribe", 0)
    const [unsubscribe] = store.due().filter((c) => c.threadId === "b")
    expect(store.claim(unsubscribe!, null)?.state).toBe("sending")
    store.throttle(unsubscribe!, Date.now() + 30_000, "GitHub 429")
    expect(order("b")).toEqual([["unsubscribe", "done", true]])
    expect(store.due()).toEqual([])
  })

  test("claim marks stale done instead of sending when newer sighting arrived", () => {
    const store = makeStore()
    const n1 = makeNotification({ id: "s-1", updatedAt: "2026-11-20T10:00:00.000Z" })
    store.record(n1, makeSighting(n1), 0)
    store.act(shown("s-1"), "done", 0)
    const [call] = store.due()
    expect(call).toBeDefined()

    const n2 = makeNotification({ id: "s-1", updatedAt: "2026-11-20T11:00:00.000Z" })
    store.record(n2, makeSighting(n2), 0)

    expect(store.claim(call!, null)?.state).toBe("stale")
    expect(store.callsFor("s-1")[0]?.state).toBe("stale")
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
    for (const c of s1.due()) expect(s1.claim(c, null)?.state).toBe("sending")
    // r-2 is undone while its request is in flight
    s1.undo(r2!, 0)

    // A second store on the same file is refused before it can recover anything
    expect(() => new Store(dbPath, "live")).toThrow(/locked/)
    expect(s1.callsFor("r-1")[0]?.state).toBe("sending")
    s1.close()

    const s2 = makeStore(dbPath)
    expect(["r-1", "r-2"].map((id) => s2.callsFor(id)[0]?.state)).toEqual([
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

  test("a simulation completes when claimed, and startup expires one left waiting", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
    const dbPath = join(tmp, "sema.db")
    const s1 = new Store(dbPath, "simulate")
    for (const id of ["r-1", "r-2"]) {
      const n = makeNotification({ id })
      s1.record(n, makeSighting(n), 0)
    }
    s1.act(shown("r-1", "r-2"), "done", 0)
    expect(s1.claim(s1.due()[0]!, null)?.state).toBe("simulated")
    s1.close()
    const s2 = makeStore(dbPath, "simulate")
    expect(["r-1", "r-2"].map((id) => s2.callsFor(id)[0]?.state)).toEqual([
      "simulated",
      "expired",
    ])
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
    raw.exec(`UPDATE calls SET state = 'expired', ended_at = '${new Date().toISOString()}'
      WHERE kind = 'unsubscribe'`)
    raw.close()
    const [done] = store.due()
    expect(store.claim(done!, null)?.state).toBe("blocked")
    expect(store.callsFor("x").map((c) => [c.state, c.error])).toEqual([
      ["expired", null],
      ["blocked", "Not sent: the unsubscribe before it is expired"],
    ])
  })

  test("a second undo of a batch finds nothing, and an action restored by an undo of its undo can be undone again", () => {
    const store = makeStore()
    const n = makeNotification({ id: "u" })
    store.record(n, makeSighting(n), 0)
    const { batch } = store.act(shown("u"), "unsubscribe", 0)
    for (const c of store.due()) {
      store.claim(c, null)
      store.finish(c, "sent")
    }
    expect(store.undo(batch!, 0).threads).toEqual([{ id: "u", outcome: "alreadySent" }])
    expect(store.undo(batch!, 0).threads).toEqual([{ id: "u", outcome: "nothing" }])
    const subscribes = () => store.callsFor("u").filter((c) => c.kind === "subscribe")
    expect(subscribes()).toHaveLength(1)

    // Undo the undo, which restores the unsubscribe, then undo the first batch again
    store.undo(store.actionsFor("u").at(-1)!.batch, 0)
    expect(store.threadData("u")?.detail.unsubscribed).toBe(true)
    expect(store.undo(batch!, 0).threads).toEqual([{ id: "u", outcome: "alreadySent" }])
    expect(store.threadData("u")?.detail.unsubscribed).toBe(false)
    const [first, , restore, again] = store.actionsFor("u")
    expect(again).toMatchObject({ kind: "undo", reverses: restore!.id })
    expect(first?.kind).toBe("unsubscribe")
  })

  describe("the schema refuses", () => {
    /** A store in `mode` with two threads, thread 1 acted on with `act`,
     *  and a raw connection to its file */
    const setup = (mode: Mode, act: "done" | "unsubscribe" = "done") => {
      tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
      const dbPath = join(tmp, "sema.db")
      const store = makeStore(dbPath, mode)
      for (const id of ["1", "2"]) {
        const n = makeNotification({ id })
        store.record(n, makeSighting(n), 0)
      }
      store.act(shown("1"), act, 0)
      const raw = new DatabaseSync(dbPath)
      raw.exec("PRAGMA foreign_keys = ON")
      openRaw.push(raw)
      const now = new Date().toISOString()
      return { store, raw, now }
    }
    const openRaw: DatabaseSync[] = []
    afterEach(() => {
      for (const raw of openRaw.splice(0)) raw.close()
    })

    test("a call moving backward, or changing once it ended", () => {
      const { store, raw, now } = setup("live")
      const [call] = store.due()
      expect(store.claim(call!, null)?.state).toBe("sending")
      expect(() =>
        raw.exec("UPDATE calls SET state = 'waiting', claimed_at = NULL"),
      ).toThrow("A call can't move from sending to waiting")
      store.finish(call!, "sent")
      expect(() => raw.exec("UPDATE calls SET state = 'sending'")).toThrow(
        "A call can't move from sent to sending",
      )
      expect(() => raw.exec("UPDATE calls SET error = 'edited'")).toThrow(
        "A call can't move from sent to sent",
      )
      expect(() =>
        raw.exec(`UPDATE calls SET state = 'failed', ended_at = '${now}'`),
      ).toThrow("A call can't move from sent to failed")
      expect(() => raw.exec("DELETE FROM calls")).toThrow("A call is never deleted")
      expect(store.callsFor("1").map((c) => c.state)).toEqual(["sent"])
    })

    test("a call starting anywhere but waiting, or skipping sending", () => {
      const { store, raw, now } = setup("live")
      const [call] = store.callsFor("1")
      expect(() =>
        raw.exec(
          `INSERT INTO calls (action_id, thread_id, kind, sighting_id, send_at, state, ended_at)
           VALUES (${call!.actionId}, '1', 'done', ${call!.sightingId}, '${now}', 'sent', '${now}')`,
        ),
      ).toThrow("A call starts waiting")
      expect(() =>
        raw.exec(
          `UPDATE calls SET state = 'sent', claimed_at = '${now}', ended_at = '${now}'`,
        ),
      ).toThrow("A call can't move from waiting to sent")
    })

    test("a simulated call in a live database, and a sent or sending one in a simulate database", () => {
      const live = setup("live")
      expect(() =>
        live.raw.exec(`UPDATE calls SET state = 'simulated', ended_at = '${live.now}'`),
      ).toThrow("A call can't move from waiting to simulated")
      const sim = setup("simulate")
      expect(() =>
        sim.raw.exec(`UPDATE calls SET state = 'sending', claimed_at = '${sim.now}'`),
      ).toThrow("A call can't move from waiting to sending")
      expect(() =>
        sim.raw.exec(
          `UPDATE calls SET state = 'sent', claimed_at = '${sim.now}', ended_at = '${sim.now}'`,
        ),
      ).toThrow("A call can't move from waiting to sent")
      expect(sim.store.callsFor("1").map((c) => c.state)).toEqual(["waiting"])
    })

    test("a second waiting call on a channel", () => {
      const { store, raw, now } = setup("live", "unsubscribe")
      const [unsubscribe, done] = store.callsFor("1")
      const insert = (kind: string, sighting: number | null) =>
        raw.exec(
          `INSERT INTO calls (action_id, thread_id, kind, sighting_id, send_at)
           VALUES (${done!.actionId}, '1', '${kind}', ${sighting}, '${now}')`,
        )
      expect(() => insert("done", done!.sightingId)).toThrow(/UNIQUE constraint failed/)
      expect(() => insert("subscribe", null)).toThrow(/UNIQUE constraint failed/)
      expect(unsubscribe?.state).toBe("waiting")
    })

    test("changing or deleting an action", () => {
      const { raw } = setup("live")
      expect(() => raw.exec("UPDATE actions SET kind = 'unsubscribe'")).toThrow(
        "An action is never changed",
      )
      expect(() => raw.exec("DELETE FROM actions")).toThrow("An action is never deleted")
    })

    test("an undo without what it reverses, a second reversal, and other invalid actions", () => {
      const { store, raw, now } = setup("live")
      const [done] = store.actionsFor("1")
      const insert = (columns: string) =>
        raw.exec(
          `INSERT INTO actions (batch, thread_id, sighting_id, at, actor, kind, reverses, why)
           VALUES (99, ${columns})`,
        )
      const sighting = done!.sightingId
      expect(() =>
        insert(`'1', ${sighting}, '${now}', 'user', 'undo', NULL, NULL`),
      ).toThrow(/CHECK constraint failed/)
      expect(() =>
        insert(`'1', ${sighting}, '${now}', 'user', 'done', ${done!.id}, NULL`),
      ).toThrow(/CHECK constraint failed/)
      // Another thread's sighting, and an undo of another thread's action
      expect(() =>
        insert(`'2', ${sighting}, '${now}', 'user', 'done', NULL, NULL`),
      ).toThrow(/FOREIGN KEY constraint failed/)
      const other = raw.prepare("SELECT id FROM sightings WHERE thread_id = '2'").get()!.id
      expect(() =>
        insert(`'2', ${Number(other)}, '${now}', 'user', 'undo', ${done!.id}, NULL`),
      ).toThrow(/FOREIGN KEY constraint failed/)
      insert(`'1', ${sighting}, '${now}', 'user', 'undo', ${done!.id}, NULL`)
      expect(() =>
        insert(`'1', ${sighting}, '${now}', 'user', 'undo', ${done!.id}, NULL`),
      ).toThrow(/UNIQUE constraint failed: actions.reverses/)
      // A rule that unsubscribes, a rule with no why, and a user with one
      expect(() =>
        insert(`'1', ${sighting}, '${now}', 'filter', 'unsubscribe', NULL, '{}'`),
      ).toThrow(/CHECK constraint failed/)
      expect(() => insert(`'1', ${sighting}, '${now}', 'own', 'done', NULL, NULL`)).toThrow(
        /CHECK constraint failed/,
      )
      expect(() =>
        insert(`'1', ${sighting}, '${now}', 'user', 'done', NULL, '{}'`),
      ).toThrow(/CHECK constraint failed/)
      // An actor or kind sema doesn't know
      expect(() => insert(`'1', ${sighting}, '${now}', 'bot', 'done', NULL, '{}'`)).toThrow(
        /CHECK constraint failed/,
      )
    })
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
      expect(s1.claim(s1.due()[0]!, null)).toBeTruthy()
      s1.close()
      const contents = () => {
        const raw = new DatabaseSync(dbPath, { readOnly: true })
        const rows = ["actions", "calls", "meta"].map((t) =>
          raw.prepare(`SELECT * FROM ${t}`).all(),
        )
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
