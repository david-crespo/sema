import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import { decide, type Facts } from "./rules.ts"
import { SCHEMA_VERSION, Store, subjectKey, type FetchedSighting } from "./store.ts"
import {
  CLOSED,
  MERGED,
  UNSUBSCRIBED,
  whyOf,
  type ActionKind,
  type ChangedFile,
  type Mode,
  type ThreadNotification,
  type WorkflowRun,
} from "./types.ts"

/** Maps each notification ID to a distinct PR number. */
const pulls = new Map<string, number>()

const makeNotification = (
  overrides: Partial<ThreadNotification> = {},
): ThreadNotification => {
  const id = overrides.id ?? "100"
  if (!pulls.has(id)) pulls.set(id, 42 + pulls.size)
  return {
    id,
    reason: "subscribed",
    updatedAt: "2026-11-20T10:00:00.000Z",
    repo: "acme/core",
    privateRepo: false,
    subject: {
      title: "Fix widget",
      kind: "PullRequest",
      url: `https://api.github.com/repos/acme/core/pulls/${pulls.get(id)}`,
      latestCommentUrl: null,
    },
    ...overrides,
  }
}

const makeSighting = (
  n: ThreadNotification,
  overrides: Partial<FetchedSighting> = {},
): FetchedSighting => ({
  repo: n.repo,
  kind: n.subject.kind,
  number: Number(n.subject.url?.match(/\/(\d+)$/)?.[1] ?? 42),
  url: "https://github.com/acme/core/pull/42",
  title: n.subject.title,
  state: "open",
  author: "bob",
  createdAt: "2026-03-03T12:00:00.000Z",
  labels: ["bug"],
  size: { additions: 10, deletions: 2, files: 1 },
  body: "Opening body",
  bodyHtml: "<p>Opening body</p>",
  comment: null,
  headSha: null,
  found: "activity",
  ...overrides,
})

/** Timestamp at hour `h` of 2026-11-20 */
const at = (h: number) => `2026-11-20T${h}:00:00.000Z`
const T0 = at(10)

/** Schema versions that have a snapshot file (`src/schema-N.sql`). */
const readdirSchemas = () =>
  readdirSync(import.meta.dirname).flatMap((f) => {
    const version = f.match(/^schema-(\d+)\.sql$/)?.[1]
    return version ? [Number(version)] : []
  })

/** Most recently created test store, used by helper lookups. */
let lastStore: Store | null = null

/** Thread ID for GitHub notification `notification` in `lastStore`, or 0 if absent. */
const id = (notification: string) => lastStore?.threadOf(notification) ?? 0

/** Rule-judging input for `notification` in `lastStore` (see `Store.judged`), or undefined if not in the inbox. */
const judged = (notification: string) =>
  lastStore?.judged().find((t) => t.id === id(notification))

/** External rule inputs supplied from timelines or `filters.json` rather than the store. */
type Supplied = Partial<Pick<Facts, "closedOwn" | "news" | "filter">>

/** Records a sighting, evaluates rules against stored and `supplied` facts, and
 *  writes any resulting done action (mirroring simulate mode). Returns the winning
 *  rule actor, or null if no rule acted. */
const record = (
  store: Store,
  n: ThreadNotification,
  s: FetchedSighting,
  supplied: Supplied = {},
) => {
  const { id } = store.record(n, s)
  const t = store.judged().find((t) => t.id === id)
  if (!t) return null
  const facts = { closedOwn: null, news: [], filter: null, ...supplied }
  const done = decide({ ...t, ...facts })
  if (!done) return null
  const why = whyOf(done.match, t, facts.news)
  return store.write({ actor: done.actor, id, arrived: t.arrived, why }) ? done.actor : null
}

/** Records a done by the dropped own rule, as an older database can hold. */
const writeOwn = (store: Store, notification: string) => {
  const t = judged(notification)!
  const why = whyOf({ rule: "own", condition: "onlyYou" }, t, [])
  return store.write({ actor: "own", id: t.id, arrived: t.arrived, why })
}

/** Records user actions for thread `id` at the sighting from `updatedAt`. */
const write = (store: Store, id: number, kinds: ActionKind[], updatedAt = T0) =>
  kinds.map((kind) =>
    store.write({ actor: "user", id, arrived: store.sightingAt(id, updatedAt) ?? 0, kind }),
  )

/** Builds a `(notification, sighting)` pair for `Store.record` at hour `h`. */
const sightingOf = (
  id: string,
  h: number,
  reason = "subscribed",
  overrides: Partial<FetchedSighting> = {},
) => {
  const n = makeNotification({ id, updatedAt: at(h), reason })
  return [n, makeSighting(n, overrides)] as const
}

/** Records a sighting at hour `h` and runs rules via `record`. Returns the rule actor or null. */
const sight = (
  store: Store,
  id: string,
  h: number,
  reason = "subscribed",
  overrides: Partial<FetchedSighting> = {},
  supplied: Supplied = {},
) => record(store, ...sightingOf(id, h, reason, overrides), supplied)

describe("Store", () => {
  let tmp: string | null = null
  const openStores: Store[] = []
  const makeStore = (path = ":memory:", mode: Mode = "live") => {
    const s = new Store(path, mode)
    lastStore = s
    openStores.push(s)
    return s
  }

  afterEach(() => {
    for (const s of openStores.splice(0)) s.close()
    if (tmp) rmSync(tmp, { recursive: true, force: true })
    tmp = null
  })

  test("records sightings, returns only inbox rows, and writes done and unsubscribe", () => {
    const store = makeStore()
    const n1 = makeNotification({ id: "1", updatedAt: T0 })
    const n2 = makeNotification({ id: "2", updatedAt: "2026-11-20T11:00:00.000Z" })
    record(store, n1, makeSighting(n1))
    record(store, n2, makeSighting(n2))
    expect(store.inboxRows().map((r) => r.id)).toEqual([id("2"), id("1")])

    expect(write(store, id("1"), ["unsubscribe"])).toEqual([true])
    expect(store.inboxRows().map((r) => r.id)).toEqual([id("2"), id("1")])
    expect(store.threadData(id("1"))?.detail.unsubscribed).toBe(true)
    expect(write(store, id("1"), ["done"])).toEqual([true])
    expect(store.inboxRows().map((r) => r.id)).toEqual([id("2")])
    expect(store.threadData(id("1"))?.detail.inbox).toBe(false)
    expect(store.actionsFor(id("1")).map((a) => [a.actor, a.kind])).toEqual([
      ["user", "unsubscribe"],
      ["user", "done"],
    ])
  })

  test("paginates done threads newest-first by latest done action", () => {
    const store = makeStore()
    for (const id of ["own", "done", "unsub", "back"]) {
      const n = makeNotification({ id })
      record(store, n, makeSighting(n))
    }
    writeOwn(store, "own")
    write(store, id("done"), ["done"])
    write(store, id("unsub"), ["unsubscribe", "done"])
    write(store, id("back"), ["done"])
    // A resurfaced thread drops out of doneRows until marked done again.
    const T1 = "2026-11-20T11:00:00.000Z"
    const back = makeNotification({ id: "back", updatedAt: T1 })
    record(store, back, makeSighting(back))

    const { rows, more } = store.doneRows(null, 50)
    expect(more).toBe(false)
    expect(rows.map((r) => [r.id, r.done.actor, r.done.unsubscribed, r.done.why])).toEqual([
      [id("unsub"), "user", true, null],
      [id("done"), "user", false, null],
      [
        id("own"),
        "own",
        false,
        expect.objectContaining({ rule: "own", condition: "onlyYou" }),
      ],
    ])
    expect(rows[0]).toMatchObject({
      title: "Fix widget",
      updatedAt: T0,
      unsubscribed: true,
    })
    expect(store.threadData(id("unsub"))?.detail.done).toEqual(rows[0]!.done)
    expect(store.threadData(id("back"))?.detail.done).toBeNull()

    write(store, id("back"), ["done"], T1)
    const first = store.doneRows(null, 2)
    expect(first.rows.map((r) => r.id)).toEqual([id("back"), id("unsub")])
    expect(first.more).toBe(true)
    const second = store.doneRows(first.rows.at(-1)!.done.actionId, 2)
    expect(second.rows.map((r) => r.id)).toEqual([id("done"), id("own")])
    expect(second.more).toBe(false)
  })

  test("subjectKey keys threads by issue/PR, release, or notification ID", () => {
    const keyOf = (url: string | null, kind = "PullRequest") => {
      const n = makeNotification({ id: "7" })
      return subjectKey({ ...n, subject: { ...n.subject, kind, url } })
    }
    const api = "https://api.github.com/repos/acme/core"
    expect(keyOf(`${api}/pulls/12`)).toBe("acme/core#12")
    expect(keyOf(`${api}/issues/12`, "Issue")).toBe("acme/core#12")
    expect(keyOf(`${api}/releases/345`, "Release")).toBe("acme/core/releases/345")
    expect(keyOf(`${api}/commits/abc123`, "Commit")).toBe("notification/7")
    expect(keyOf(null, "CheckSuite")).toBe("notification/7")
  })

  test("keeps a thread in the inbox until every notification on it is marked done", () => {
    const store = makeStore()
    const a = makeNotification({ id: "a" })
    const b = { ...makeNotification({ id: "b", updatedAt: at(11) }), subject: a.subject }
    record(store, a, makeSighting(a))
    record(store, b, makeSighting(b))
    expect(id("b")).toBe(id("a"))
    expect(store.inboxRows().map((r) => [r.id, r.updatedAt])).toEqual([[id("a"), at(11)]])
    const both = [
      { notification: "a", kind: "done" },
      { notification: "b", kind: "done" },
    ]
    expect(store.pending(id("a"), ["done"])).toEqual(both)

    // Simulate partial acceptance: only notification b succeeded.
    const arrived = store.sightingAt(id("a"), at(11))!
    const done = { actor: "user", id: id("a"), arrived, kind: "done" } as const
    expect(store.write(done, ["b"])).toBe(true)
    expect(store.inboxRows().map((r) => [r.id, r.updatedAt])).toEqual([[id("a"), T0]])
    expect(store.pending(id("a"), ["done", "unsubscribe"])).toEqual([
      { notification: "a", kind: "done" },
      { notification: "a", kind: "unsubscribe" },
      { notification: "b", kind: "unsubscribe" },
    ])
    expect(store.write(done)).toBe(true)
    expect(store.inboxRows()).toEqual([])
    expect(store.actionsFor(id("a")).map((a) => a.sightingId)).toEqual([2, 1])
    expect(store.threadData(id("a"))?.clearedSince).toBe(at(11))

    // A new sighting of either brings the thread back
    const a2 = makeNotification({ id: "a", updatedAt: at(12) })
    record(store, a2, makeSighting(a2))
    expect(store.inboxRows().map((r) => [r.id, r.updatedAt])).toEqual([[id("a"), at(12)]])
    expect(store.pending(id("a"), ["done"])).toEqual([{ notification: "a", kind: "done" }])
  })

  test("rejects actions against stale sightings", () => {
    const store = makeStore()
    const n1 = makeNotification({ id: "1" })
    record(store, n1, makeSighting(n1))
    const n2 = makeNotification({ id: "1", updatedAt: "2026-11-20T11:00:00.000Z" })
    record(store, n2, makeSighting(n2))
    expect(write(store, id("1"), ["done"])).toEqual([false])
    expect(write(store, id("1"), ["done"], "2026-11-20T09:00:00.000Z")).toEqual([false])
    expect(store.actionsFor(id("1"))).toEqual([])
    expect(store.inboxRows().map((r) => r.id)).toEqual([id("1")])
  })

  test("rejects rule dones once a newer sighting arrives on the thread", () => {
    const store = makeStore()
    const n1 = makeNotification({ id: "own" })
    const { sighting } = store.record(n1, makeSighting(n1, { found: "own" }))
    const t = judged("own")!
    expect(t).toMatchObject({
      id: id("own"),
      sighting,
      arrived: sighting,
      sole: true,
      addressed: false,
      closeHandled: false,
      unsubscribed: false,
    })
    const done = {
      actor: "unsubscribed",
      id: t.id,
      arrived: t.arrived,
      why: whyOf(UNSUBSCRIBED, t, []),
    } as const
    // Judging is read-only.
    expect(store.inboxRows().map((r) => r.id)).toEqual([id("own")])
    expect(store.unchanged(done.id, done.arrived)).toBe(true)

    // A newer sighting arrives before the done is written.
    const n2 = makeNotification({ id: "own", updatedAt: "2026-11-20T11:00:00.000Z" })
    store.record(n2, makeSighting(n2))
    expect(store.unchanged(done.id, done.arrived)).toBe(false)
    expect(store.write(done)).toBe(false)
    expect(store.actionsFor(id("own"))).toEqual([])

    // With an earlier unresolved sighting still open, the newest sighting is not sole.
    const n3 = makeNotification({ id: "own", updatedAt: "2026-11-20T12:00:00.000Z" })
    const later = store.record(n3, makeSighting(n3, { found: "own" })).sighting
    expect(judged("own")).toMatchObject({ sighting: later, arrived: later, sole: false })
  })

  test("treats changed-only sightings as adding nothing unless they newly address the user", () => {
    const store = makeStore()
    const T1 = "2026-11-20T11:00:00.000Z"
    const T2 = "2026-11-20T12:00:00.000Z"
    const shown = () => [store.inboxRows().map((r) => [r.id, r.updatedAt]), kinds()]
    const kinds = () => store.actionsFor(id("1")).map((a) => [a.actor, a.kind])
    const sightingId = (updatedAt: string) => store.sightingAt(id("1"), updatedAt)
    const n0 = makeNotification({ id: "1" })
    record(store, n0, makeSighting(n0))
    const n1 = makeNotification({ id: "1", updatedAt: T1 })
    record(store, n1, makeSighting(n1, { found: "changed" }))
    expect(shown()).toEqual([[[id("1"), T0]], []])
    expect(store.threadData(id("1"))?.newestUpdatedAt).toBe(T1)
    // Rules still judge the earlier sighting as the sole unresolved one.
    expect(judged("1")).toMatchObject({
      sighting: sightingId(T0),
      arrived: sightingId(T1),
      sole: true,
    })

    // Nor does it get in the way of a done from a page that showed the earlier one.
    expect(store.unchanged(id("1"), sightingId(T0)!)).toBe(true)
    write(store, id("1"), ["done"], T0)
    expect(store.threadData(id("1"))?.clearedSince).toBe(T1)

    // Once done, another changed-only sighting keeps the thread out of the inbox.
    const n2 = makeNotification({ id: "1", updatedAt: T2 })
    record(store, n2, makeSighting(n2, { found: "changed" }))
    expect(shown()).toEqual([[], [["user", "done"]]])
    expect(store.judged()).toEqual([])
    expect(store.doneRows(null, 50).rows.map((r) => [r.id, r.updatedAt])).toEqual([
      [id("1"), T0],
    ])

    // An edit that mentions the user
    const n3 = makeNotification({
      id: "1",
      updatedAt: "2026-11-20T13:00:00.000Z",
      reason: "mention",
    })
    record(store, n3, makeSighting(n3, { found: "changed" }))
    expect(store.unchanged(id("1"), sightingId(T2)!)).toBe(false)
    expect(shown()).toEqual([[[id("1"), n3.updatedAt]], [["user", "done"]]])
    expect(judged("1")).toMatchObject({
      sighting: sightingId(n3.updatedAt),
      addressed: true,
    })

    // Repeating the same mention reason does not newly address the user, so the
    // row and judged sighting stay on n3.
    const n4 = makeNotification({
      id: "1",
      updatedAt: "2026-11-20T14:00:00.000Z",
      reason: "mention",
    })
    record(store, n4, makeSighting(n4, { found: "changed" }))
    expect(shown()).toEqual([[[id("1"), n3.updatedAt]], [["user", "done"]]])
    expect(judged("1")).toMatchObject({
      sighting: sightingId(n3.updatedAt),
      arrived: sightingId(n4.updatedAt),
      addressed: true,
      sole: true,
    })
  })

  test("keeps closeHandled true across non-adding changes and resets it on newly addressing changes", () => {
    const store = makeStore()
    const merged = (h: number, reason: string, overrides: Partial<FetchedSighting> = {}) =>
      sight(
        store,
        "m",
        h,
        reason,
        { state: "merged", ...overrides },
        { closedOwn: { match: MERGED, at: at(10) } },
      )
    expect(merged(10, "author")).toBe("merged")
    expect(judged("m")).toBeUndefined()
    // Own activity with a new mention resurfaces the thread while keeping closeHandled true.
    expect(merged(11, "mention", { found: "own" })).toBeNull()
    expect(store.inboxRows().map((r) => r.id)).toEqual([id("m")])
    expect(judged("m")?.closeHandled).toBe(true)
    // Same-reason edit preserves closeHandled; a new review_requested clears it.
    merged(12, "mention", { found: "changed" })
    expect(judged("m")?.closeHandled).toBe(true)
    merged(13, "review_requested", { found: "changed" })
    expect(judged("m")?.closeHandled).toBe(false)
    expect(store.actionsFor(id("m")).map((a) => a.actor)).toEqual(["merged"])
  })

  test("marks a sighting as newly addressing only when a direct reason differs from the previous sighting", () => {
    const store = makeStore()
    const rows: [before: string | null, reason: string, addressed: boolean][] = [
      [null, "review_requested", true],
      [null, "team_mention", true],
      ["author", "review_requested", true],
      ["author", "mention", true],
      ["author", "team_mention", true],
      // Repeated direct reasons do not count as newly addressing.
      ["review_requested", "review_requested", false],
      ["mention", "mention", false],
      [null, "author", false],
      ["mention", "author", false],
    ]
    // Applies regardless of found status, including null.
    for (const found of ["activity", "own", null] as const)
      for (const [before, reason, addressed] of rows) {
        const name = `${before} ${reason} ${found}`
        if (before) store.record(...sightingOf(name, 10, before))
        const { sighting: recorded } = store.record(
          ...sightingOf(name, 11, reason, { found }),
        )
        expect(judged(name), name).toMatchObject({ sighting: recorded, addressed })
      }
  })

  test("includes unjudged closed sightings in judged()", () => {
    const store = makeStore()
    const { sighting: recorded } = store.record(
      ...sightingOf("unjudged", 10, "subscribed", { state: "completed", found: null }),
    )
    expect(judged("unjudged")).toMatchObject({
      sighting: recorded,
      state: "completed",
      sole: true,
      closeHandled: false,
      events: null,
    })
  })

  test("resets closeHandled when a thread reopens so the merged rule can clear a later close", () => {
    const store = makeStore()
    const closed = { state: "completed" } as const
    const byUser = { closedOwn: { match: CLOSED, at: at(10) } }
    expect(sight(store, "c", 10, "subscribed", closed, byUser)).toBe("merged")
    // Someone else reopens the thread; the user closes it again.
    expect(sight(store, "c", 11, "subscribed", { state: "open" })).toBeNull()
    expect(store.inboxRows().map((r) => r.id)).toEqual([id("c")])
    expect(judged("c")).toMatchObject({ state: "open", closeHandled: false })
    const again = { ...closed, found: "own" } as const
    expect(sight(store, "c", 12, "subscribed", again, byUser)).toBe("merged")
    // The merged done also covers the reopen sighting.
    expect(store.inboxRows()).toEqual([])
    // Once that close is handled, later own activity doesn't trigger the rule again.
    expect(sight(store, "c", 13, "subscribed", again, byUser)).toBeNull()
  })

  test("judged() picks the newest unresolved sighting in time order and sets sole accordingly", () => {
    const store = makeStore()
    const sightingId = (name: string, h: number) => store.sightingAt(id(name), at(h))
    // Two threads the user unsubscribed from and marked done
    for (const name of ["after", "older"]) {
      sight(store, name, 10)
      write(store, id(name), ["unsubscribe", "done"])
      expect(judged(name)).toBeUndefined()
    }
    // A mention followed by a subscribed sighting leaves two unresolved sightings.
    expect(sight(store, "after", 11, "mention")).toBeNull()
    expect(judged("after")).toMatchObject({
      sighting: sightingId("after", 11),
      reason: "mention",
      sole: true,
      unsubscribed: true,
    })
    expect(sight(store, "after", 12)).toBeNull()
    expect(judged("after")).toMatchObject({
      sighting: sightingId("after", 12),
      arrived: sightingId("after", 12),
      reason: "subscribed",
      sole: false,
      unsubscribed: true,
    })
    // An older subscribed sighting arriving after a newer mention still leaves the mention as the judged sighting.
    sight(store, "older", 12, "mention")
    expect(sight(store, "older", 11)).toBeNull()
    expect(judged("older")).toMatchObject({
      sighting: sightingId("older", 12),
      arrived: sightingId("older", 11),
      reason: "mention",
      sole: false,
    })
  })

  test("filter rules only clear a thread when it has a single unresolved sighting", () => {
    const store = makeStore()
    const filter = { rule: "filter", name: "everything", condition: "repo" }
    sight(store, "1", 10)
    expect(sight(store, "1", 11, "subscribed", {}, { filter })).toBeNull()
    write(store, id("1"), ["done"], at(11))
    expect(sight(store, "1", 12, "subscribed", {}, { filter })).toBe("filter")
  })

  test("current() classifies shown sightings as current, stale, or unknown", () => {
    const store = makeStore()
    for (const id of ["1", "2"]) {
      const n = makeNotification({ id })
      record(store, n, makeSighting(n))
    }
    const n = makeNotification({ id: "2", updatedAt: "2026-11-20T11:00:00.000Z" })
    record(store, n, makeSighting(n))
    const shown = [id("1"), id("2"), 99].map((id) => ({
      id,
      arrived: store.sightingAt(id, T0) ?? 0,
    }))
    expect(store.current(shown)).toEqual({
      threads: [{ id: id("1"), arrived: store.sightingAt(id("1"), T0) }],
      stale: [id("2")],
      unknown: [99],
    })
  })

  test("automatic rules: merged-by-user and unsubscribed non-addressed", () => {
    const store = makeStore()

    // 1. Merged PR by user records merged:done
    const m1 = makeNotification({ id: "m-1", updatedAt: T0 })
    record(store, m1, makeSighting(m1, { state: "merged" }), {
      closedOwn: { match: MERGED, at: at(10) },
    })
    expect(store.inboxRows()).toEqual([])
    expect(store.actionsFor(id("m-1")).map((a) => [a.actor, a.kind])).toEqual([
      ["merged", "done"],
    ])

    // 2. Unsubscribed thread ignores later non-addressed activity, resurfaces on mention
    const u1 = makeNotification({ id: "u-1", updatedAt: T0 })
    record(store, u1, makeSighting(u1))
    write(store, id("u-1"), ["unsubscribe", "done"])
    const u2 = makeNotification({
      id: "u-1",
      reason: "subscribed",
      updatedAt: "2026-11-20T11:00:00.000Z",
    })
    record(store, u2, makeSighting(u2))
    expect(store.threadData(id("u-1"))?.detail.inbox).toBe(false)
    expect(store.actionsFor(id("u-1")).at(-1)?.actor).toBe("unsubscribed")

    const u3 = makeNotification({
      id: "u-1",
      reason: "mention",
      updatedAt: "2026-11-20T12:00:00.000Z",
    })
    record(store, u3, makeSighting(u3))
    expect(store.threadData(id("u-1"))?.detail.inbox).toBe(true)
    expect(store.threadData(id("u-1"))?.clearedSince).toBe(T0)
  })

  test("tracks clearedSince and clearedActor across user, own, and merged dones", () => {
    const store = makeStore()
    const cleared = () => {
      const t = store.threadData(id("c"))!
      return [t.clearedSince, t.clearedActor]
    }
    sight(store, "c", 10)
    expect(cleared()).toEqual([null, null])
    write(store, id("c"), ["done"], at(10))
    expect(cleared()).toEqual([at(10), "user"])
    sight(store, "c", 11, "subscribed", { found: "own" })
    writeOwn(store, "c")
    expect(cleared()).toEqual([at(11), "own"])
    sight(
      store,
      "c",
      12,
      "subscribed",
      { state: "merged" },
      { closedOwn: { match: MERGED, at: at(10) } },
    )
    expect(cleared()).toEqual([at(12), "merged"])
  })

  test("updates repo name and privacy flag on newer sightings", () => {
    const store = makeStore()
    const n1 = makeNotification({ id: "1" })
    record(store, n1, makeSighting(n1))
    expect(store.threadData(id("1"))?.privateRepo).toBe(false)
    const n2 = makeNotification({
      id: "1",
      repo: "acme/renamed",
      privateRepo: true,
      updatedAt: "2026-11-20T11:00:00.000Z",
    })
    record(store, n2, makeSighting(n2))
    expect(store.threadData(id("1"))?.detail.repo).toBe("acme/renamed")
    expect(store.threadData(id("1"))?.privateRepo).toBe(true)
  })

  test("uses the newest sighting for thread metadata and retains a known issue/PR number", () => {
    const store = makeStore()
    const sighting = (hour: number, title: string, number: number | null) => {
      const n = makeNotification({ id: "1", updatedAt: at(hour) })
      store.record(n, makeSighting(n, { title, number }))
    }
    const detail = () => {
      const d = store.threadData(id("1"))?.detail
      return [d?.title, d?.number]
    }
    sighting(11, "Newer", null)
    sighting(10, "Older", 42)
    expect(detail()).toEqual(["Newer", null])
    sighting(12, "Newest", 42)
    sighting(13, "Latest", null)
    expect(detail()).toEqual(["Latest", 42])
  })

  describe("schema constraints", () => {
    /** Creates a file-backed store with two threads (thread 1 done) and a raw SQLite handle. */
    const setup = () => {
      tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
      const dbPath = join(tmp, "sema.db")
      const store = makeStore(dbPath)
      for (const id of ["1", "2"]) {
        const n = makeNotification({ id })
        record(store, n, makeSighting(n))
      }
      write(store, id("1"), ["done"])
      const raw = new DatabaseSync(dbPath)
      raw.exec("PRAGMA foreign_keys = ON")
      openRaw.push(raw)
      return { store, raw, now: new Date().toISOString() }
    }
    const openRaw: DatabaseSync[] = []
    afterEach(() => {
      for (const raw of openRaw.splice(0)) raw.close()
    })

    test("blocks updating or deleting actions", () => {
      const { raw } = setup()
      expect(() => raw.exec("UPDATE actions SET kind = 'unsubscribe'")).toThrow(
        "An action is never changed",
      )
      expect(() => raw.exec("DELETE FROM actions")).toThrow("An action is never deleted")
    })

    test("enforces foreign keys, uniqueness, and actor/kind/why checks on actions", () => {
      const { store, raw, now } = setup()
      const [done] = store.actionsFor(id("1"))
      const insert = (columns: string) =>
        raw.exec(
          `INSERT INTO actions (thread_id, sighting_id, at, actor, kind, why)
           VALUES (${columns})`,
        )
      const marked = done!.sightingId
      expect(() =>
        insert(`${id("2")}, ${marked}, '${now}', 'user', 'unsubscribe', NULL`),
      ).toThrow(/FOREIGN KEY constraint failed/)
      expect(() => insert(`${id("1")}, ${marked}, '${now}', 'own', 'done', '{}'`)).toThrow(
        /UNIQUE constraint failed: actions.sighting_id, actions.kind/,
      )
      const thread = id("2")
      const sighting = store.sightingAt(thread, T0)
      // Rule unsubscribe, rule without why, and user action with why.
      expect(() =>
        insert(`${thread}, ${sighting}, '${now}', 'filter', 'unsubscribe', '{}'`),
      ).toThrow(/CHECK constraint failed/)
      expect(() => insert(`${thread}, ${sighting}, '${now}', 'own', 'done', NULL`)).toThrow(
        /CHECK constraint failed/,
      )
      expect(() =>
        insert(`${thread}, ${sighting}, '${now}', 'user', 'done', '{}'`),
      ).toThrow(/CHECK constraint failed/)
      // Unknown actor, unknown kind, and NULL kind.
      expect(() => insert(`${thread}, ${sighting}, '${now}', 'bot', 'done', '{}'`)).toThrow(
        /CHECK constraint failed/,
      )
      expect(() =>
        insert(`${thread}, ${sighting}, '${now}', 'user', 'subscribe', NULL`),
      ).toThrow(/CHECK constraint failed/)
      expect(() => insert(`${thread}, ${sighting}, '${now}', 'user', NULL, NULL`)).toThrow(
        /NOT NULL constraint failed/,
      )
    })
  })

  test("persists seen_items and timelines with staleness invalidation", () => {
    const store = makeStore()
    const n = makeNotification({ id: "t-1", updatedAt: "2026-11-20T10:00:00.000Z" })
    record(store, n, makeSighting(n))

    expect(
      store.markSeen(id("missing"), store.sightingAt(id("missing"), T0) ?? 0, ["k1"]),
    ).toBeNull()
    expect(
      store.markSeen(id("t-1"), store.sightingAt(id("t-1"), T0) ?? 0, [
        "commented:1",
        "commented:2",
      ]),
    ).toBe(true)
    expect(
      store.markSeen(id("t-1"), store.sightingAt(id("t-1"), T0) ?? 0, ["commented:1"]),
    ).toBe(false)
    expect(store.seenKeys(id("t-1"))).toEqual(new Set(["commented:1", "commented:2"]))

    // judged() includes timeline events only while they match the judged sighting.
    expect(judged("t-1")?.events).toBeNull()
    store.saveTimeline(id("t-1"), "2026-11-20T10:00:00.000Z", [
      { event: "commented", id: 1, who: "bob", at: "2026-11-20T10:00:00.000Z", body: "hi" },
    ])
    expect(judged("t-1")?.events).toHaveLength(1)
    expect(store.timeline(id("t-1"), "2026-11-20T10:00:00.000Z")).toHaveLength(1)
    expect(store.timeline(id("t-1"), "2026-11-20T11:00:00.000Z")).toBeNull()
    const later = makeNotification({ id: "t-1", updatedAt: "2026-11-20T11:00:00.000Z" })
    record(store, later, makeSighting(later))
    expect(judged("t-1")?.events).toBeNull()
  })

  test("stores changed files for only the latest head commit", () => {
    const store = makeStore()
    const n = makeNotification({ id: "1" })
    const files: ChangedFile[] = [
      { path: "b.ts", previousPath: "a.ts", status: "renamed", additions: 1, deletions: 0 },
    ]
    record(store, n, makeSighting(n, { headSha: "c0ffee", files }))
    expect(store.threadData(id("1"))?.detail.headSha).toBe("c0ffee")
    expect(store.files(id("1"), "c0ffee")).toEqual(files)
    expect(store.files(id("1"), "beef")).toBeUndefined()
    expect(store.files(id("1"), null)).toBeUndefined()

    store.saveFiles(id("1"), "beef", null)
    expect(store.files(id("1"), "beef")).toBeNull()
    expect(store.files(id("1"), "c0ffee")).toBeUndefined()
    // Subjects without a head SHA (e.g., 422 PRs) can still cache files under null.
    store.saveFiles(id("1"), null, [])
    expect(store.files(id("1"), null)).toEqual([])
  })

  test("attaches latest failed workflow runs to PR rows by PR number or head SHA", () => {
    const store = makeStore()
    const n = makeNotification({ id: "1" })
    record(store, n, makeSighting(n, { headSha: "c0ffee" }))
    const url = (id: number) => `https://github.com/acme/core/actions/runs/${id}`
    const run = (
      id: number,
      {
        name = "CI",
        pull = 42 as number | null,
        headSha = "beef",
        conclusion = "failure",
      } = {},
    ): WorkflowRun => ({
      id,
      name,
      title: "Fix widget",
      event: "pull_request",
      branch: "fix",
      headSha,
      pullNumber: pull,
      conclusion,
      attempt: 1,
      url: url(id),
      createdAt: at(10 + id),
      updatedAt: at(10 + id),
    })
    const shown = () => store.inboxRows()[0]!.failedRuns.map((r) => [r.name, r.url])

    // Match by PR number, falling back to head SHA for fork runs.
    store.saveRuns("acme/core", [
      run(1),
      run(2, { name: "Lint", pull: null, headSha: "c0ffee" }),
      run(3, { name: "Docs", pull: null }),
      run(4, { name: "Other", pull: 7 }),
      // Runs tagged with a different PR number do not match even at the same head SHA.
      run(8, { name: "Theirs", pull: 9, headSha: "c0ffee" }),
    ])
    expect(shown()).toEqual([
      ["CI", url(1)],
      ["Lint", url(2)],
    ])
    expect(store.threadData(id("1"))?.detail.failedRuns).toEqual(
      store.inboxRows()[0]!.failedRuns,
    )
    // Only each workflow's newest completed run counts, so a passing re-run clears a failure.
    store.saveRuns("acme/core", [run(5), run(2, { name: "Lint", conclusion: "success" })])
    expect(shown()).toEqual([["CI", url(5)]])
    store.saveRuns("acme/core", [run(6, { conclusion: "success" })])
    store.saveRuns("acme/other", [{ ...run(7), url: "elsewhere" }])
    expect(shown()).toEqual([])
  })

  test("failedRunAt finds the nearest prior failed run and pullAt resolves open PRs by head SHA", () => {
    // Store.saveRuns prunes old runs against Date.now().
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(at(20)) })
    onTestFinished(() => void vi.useRealTimers())
    const store = makeStore()
    const n = makeNotification({ id: "1" })
    record(store, n, makeSighting(n, { headSha: "c0ffee" }))
    const run = (id: number, hour: number, conclusion = "failure"): WorkflowRun => ({
      id,
      name: "CI",
      title: "Fix widget",
      event: "push",
      branch: "main",
      headSha: `sha${id}`,
      pullNumber: null,
      conclusion,
      attempt: 1,
      url: `run/${id}`,
      createdAt: at(hour),
      updatedAt: at(hour),
    })
    store.saveRuns("acme/core", [run(1, 11), run(2, 13), run(3, 14, "success")])
    const near = (hour: number, branch = "main") =>
      store.failedRunAt("acme/core", "CI", branch, at(hour), 2 * 3600_000)?.id ?? null
    expect([near(12), near(13), near(15), near(19), near(10), near(13, "fix")]).toEqual([
      1,
      2,
      2,
      null,
      null,
      null,
    ])
    expect(store.pullAt("acme/core", "c0ffee")).toBe(42)
    expect(store.pullAt("acme/core", "beef")).toBeNull()
    expect(store.pullAt("acme/other", "c0ffee")).toBeNull()
    // Previous head SHAs still match unless another PR now uses that head.
    const pushed = makeNotification({ id: "1", updatedAt: at(11) })
    record(store, pushed, makeSighting(pushed, { headSha: "beef" }))
    expect(store.pullAt("acme/core", "c0ffee")).toBe(42)
    expect(store.pullAt("acme/core", "beef")).toBe(42)
    const stacked = makeNotification({ id: "3", updatedAt: T0 })
    record(store, stacked, makeSighting(stacked, { headSha: "c0ffee" }))
    expect(store.pullAt("acme/core", "c0ffee")).toBe(pulls.get("3"))
    // Closed or merged PRs are ignored by pullAt.
    const merged = makeNotification({ id: "2" })
    record(store, merged, makeSighting(merged, { headSha: "dead", state: "merged" }))
    expect(store.pullAt("acme/core", "dead")).toBeNull()
  })

  test("prunes runs older than four weeks unless they belong to an inbox PR", () => {
    const store = makeStore()
    const n = makeNotification({ id: "1" })
    record(store, n, makeSighting(n, { headSha: "c0ffee" }))
    const old = "2026-10-01T10:00:00.000Z"
    const run = (id: number, pullNumber: number): WorkflowRun => ({
      id,
      name: `CI${id}`,
      title: "Fix widget",
      event: "pull_request",
      branch: "fix",
      headSha: "beef",
      pullNumber,
      conclusion: "failure",
      attempt: 1,
      url: `run/${id}`,
      createdAt: old,
      updatedAt: old,
    })
    store.saveRuns("acme/core", [run(1, 42), run(2, 43)])
    const kept = (id: number) => store.failedRunAt("acme/core", `CI${id}`, "fix", old, 0)
    expect([kept(1)?.id, kept(2)]).toEqual([1, null])
  })

  test("changes thread revision on subject updates and across restarts", () => {
    const n = makeNotification({ id: "1" })
    const revision = (opened: string) => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(opened) })
      onTestFinished(() => void vi.useRealTimers())
      const store = makeStore()
      record(store, n, makeSighting(n))
      return { store, now: () => store.inboxRows()[0]!.revision }
    }
    const { store, now } = revision(at(11))
    const first = now()
    store.saveSubject(id("1"), { ...makeSighting(n), title: "Fix widgets" })
    const second = now()
    expect(second).not.toBe(first)
    expect([first, second]).not.toContain(revision(at(12)).now())
  })

  test("tracks the latest opened sighting and ignores older opens", () => {
    const store = makeStore()
    const T1 = "2026-11-20T11:00:00.000Z"
    const opened = () => store.inboxRows().map((r) => r.opened)
    const n0 = makeNotification({ id: "1" })
    record(store, n0, makeSighting(n0))
    expect(opened()).toEqual([false])
    expect(store.markSeen(id("1"), store.sightingAt(id("1"), T0) ?? 0, [])).toBe(true)
    expect(opened()).toEqual([true])
    expect(store.markSeen(id("1"), store.sightingAt(id("1"), T0) ?? 0, [])).toBe(false)

    // A newer sighting resets opened; an older sighting cannot overwrite a newer open.
    const n1 = makeNotification({ id: "1", updatedAt: T1 })
    record(store, n1, makeSighting(n1))
    expect(opened()).toEqual([false])
    expect(store.markSeen(id("1"), store.sightingAt(id("1"), T1) ?? 0, [])).toBe(true)
    expect(store.markSeen(id("1"), store.sightingAt(id("1"), T0) ?? 0, [])).toBe(false)
    expect(opened()).toEqual([true])

    // An unknown sighting or thread
    expect(
      store.markSeen(
        id("1"),
        store.sightingAt(id("1"), "2026-11-20T09:00:00.000Z") ?? 0,
        [],
      ),
    ).toBeNull()
    expect(
      store.markSeen(id("missing"), store.sightingAt(id("missing"), T0) ?? 0, []),
    ).toBeNull()
  })

  test("records creation mode in meta and allows reopening in the same mode", () => {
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

  test("refuses to open a database in the wrong mode without modifying it", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
    for (const [created, opened] of [
      ["simulate", "live"],
      ["live", "simulate"],
    ] as const) {
      const dbPath = join(tmp, `${created}.db`)
      const s1 = new Store(dbPath, created)
      for (const id of ["1", "2"]) {
        const n = makeNotification({ id })
        record(s1, n, makeSighting(n))
      }
      write(s1, s1.threadOf("1")!, ["done"])
      s1.close()
      const contents = () => {
        const raw = new DatabaseSync(dbPath, { readOnly: true })
        const rows = ["actions", "meta"].map((t) => raw.prepare(`SELECT * FROM ${t}`).all())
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

  test("migrates from the oldest schema to match a fresh database while preserving rows and a backup", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
    const oldest = Math.min(...readdirSchemas())
    const oldPath = join(tmp, "old.db")
    const old = new DatabaseSync(oldPath)
    old.exec(readFileSync(join(import.meta.dirname, `schema-${oldest}.sql`), "utf8"))
    old.exec(`
      INSERT INTO meta VALUES ('mode', 'live');
      INSERT INTO threads (id, subject_key, repo, kind, number, url, title, labels_json)
      VALUES (1, 'acme/core#42', 'acme/core', 'PullRequest', 42,
        'https://github.com/acme/core/pull/42', 'Fix widget', '[]');
      INSERT INTO sightings (id, thread_id, notification_id, updated_at, polled_at, reason, found)
      VALUES (1, 1, '900', '${T0}', '${T0}', 'subscribed', 'activity');
      UPDATE sightings SET head_sha = 'c0ffee' WHERE id = 1;
      INSERT INTO actions (thread_id, sighting_id, at, actor, kind)
      VALUES (1, 1, '${T0}', 'user', 'done');
      PRAGMA user_version = ${oldest}`)
    old.close()
    const newPath = join(tmp, "new.db")
    const store = makeStore(oldPath)
    expect(store.threadData(1)?.detail.headSha).toBe("c0ffee")
    makeStore(newPath)
    // Normalize schema SQL (tables, indexes, and triggers) for structural comparison.
    const schema = (path: string) => {
      const raw = new DatabaseSync(path, { readOnly: true })
      const rows = raw
        .prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name")
        .all()
      raw.close()
      return rows.map((r) =>
        String(r.sql)
          .replace(/--.*$/gm, "")
          .replace(/\s+/g, " ")
          .replace(/ ?([(),]) ?/g, "$1"),
      )
    }
    expect(schema(oldPath)).toEqual(schema(newPath))
    expect(store.doneRows(null, 10).rows.map((r) => r.title)).toEqual(["Fix widget"])
    expect(store.actionsFor(1)).toMatchObject([{ actor: "user", kind: "done" }])

    // Verify the pre-migration rollback backup.
    const copy = new DatabaseSync(`${oldPath}.v${oldest}`, { readOnly: true })
    expect(copy.prepare("PRAGMA user_version").get()?.user_version).toBe(oldest)
    expect(copy.prepare("SELECT title FROM threads").all()).toEqual([
      { title: "Fix widget" },
    ])
    expect(copy.prepare("SELECT actor, kind FROM actions").all()).toEqual([
      { actor: "user", kind: "done" },
    ])
    copy.close()
  })

  test("locks the database against concurrent Store instances until closed", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
    const dbPath = join(tmp, "sema.db")
    const first = makeStore(dbPath)
    expect(() => makeStore(dbPath)).toThrow(`${dbPath} is in use by another sema process`)
    openStores.splice(openStores.indexOf(first), 1)
    first.close()
    expect(makeStore(dbPath).inboxRows()).toEqual([])
  })

  test("rolls back failed writes atomically so later writes succeed", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
    const dbPath = join(tmp, "sema.db")
    const store = makeStore(dbPath)
    const raw = new DatabaseSync(dbPath)
    onTestFinished(() => raw.close())
    const count = (table: string) =>
      raw.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n
    // Threads are inserted before sightings, so aborting on sightings tests rollback.
    raw.exec(`CREATE TRIGGER refuse BEFORE INSERT ON sightings
      BEGIN SELECT RAISE(ABORT, 'refused'); END`)
    const n = makeNotification({ id: "1" })
    expect(() => store.record(n, makeSighting(n))).toThrow("refused")
    expect([count("threads"), count("sightings")]).toEqual([0, 0])

    raw.exec("DROP TRIGGER refuse")
    store.record(n, makeSighting(n))
    expect(store.inboxRows().map((r) => r.title)).toEqual(["Fix widget"])
  })

  test("refuses unmigratable schema versions without altering the database", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
    for (const version of [6, SCHEMA_VERSION + 1]) {
      const dbPath = join(tmp, `${version}.db`)
      const old = new DatabaseSync(dbPath)
      old.exec(`CREATE TABLE threads (id TEXT); PRAGMA user_version = ${version}`)
      old.close()
      expect(() => makeStore(dbPath)).toThrow(
        `${dbPath} has schema ${version}, and this sema uses schema ${SCHEMA_VERSION}. Move the file aside to start with a new database.`,
      )
      const raw = new DatabaseSync(dbPath, { readOnly: true })
      expect(raw.prepare("PRAGMA user_version").get()?.user_version).toBe(version)
      expect(raw.prepare("SELECT name FROM sqlite_master").all()).toEqual([
        { name: "threads" },
      ])
      raw.close()
    }
  })
})
