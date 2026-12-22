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
  OWN,
  whyOf,
  type ActionKind,
  type ChangedFile,
  type Mode,
  type ThreadNotification,
  type WorkflowRun,
} from "./types.ts"

/** The pull request of each notification id, so that each is about its own */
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
  // The number in the subject's URL, as GitHub has it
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

/** The schema versions that have a file of their tables (src/schema-N.sql):
 *  the oldest that MIGRATIONS has a step from */
const readdirSchemas = () =>
  readdirSync(import.meta.dirname).flatMap((f) => {
    const version = f.match(/^schema-(\d+)\.sql$/)?.[1]
    return version ? [Number(version)] : []
  })

/** The store the last test store was made with */
let lastStore: Store | null = null

/** Sema's id for the thread of the notification with GitHub's id
 *  `notification`, in the last store made, or 0 when there is none */
const id = (notification: string) => lastStore?.threadOf(notification) ?? 0

/** What the rules judge on the thread of the notification with GitHub's id
 *  `notification` (see Store.judged), in the last store made, or undefined
 *  when the thread isn't in the inbox */
const judged = (notification: string) =>
  lastStore?.judged().find((t) => t.id === id(notification))

/** The facts the rules decide by that an inbox gets from a thread's timeline
 *  and from filters.json, which the store doesn't have */
type Supplied = Partial<Pick<Facts, "closedOwn" | "news" | "filter" | "readText">>

/** Record a sighting, then judge its thread by the rules and write the done
 *  they decide, as a simulate inbox does at each sync. The rules decide by
 *  the store's facts (see Store.judged), the `supplied` ones, and what the
 *  sighting found when it is the one they judge. Returns the actor of the
 *  rule that wrote a done, or null when none did. */
const record = (
  store: Store,
  n: ThreadNotification,
  s: FetchedSighting,
  supplied: Supplied = {},
) => {
  const { id, sighting } = store.record(n, s)
  const t = store.judged().find((t) => t.id === id)
  if (!t) return null
  const found = t.sighting === sighting ? s.found : null
  const facts = { readText: false, closedOwn: null, news: [], filter: null, ...supplied }
  const done = decide({ ...t, found, ...facts })
  if (!done) return null
  const why = whyOf(done.match, t, facts.news)
  return store.write({ actor: done.actor, id, arrived: t.arrived, why }) ? done.actor : null
}

/** Write the user's actions on a thread as the page showed it at its
 *  sighting at `updatedAt`, as an inbox does once GitHub accepts them */
const write = (store: Store, id: number, kinds: ActionKind[], updatedAt = T0) =>
  kinds.map((kind) =>
    store.write({ actor: "user", id, arrived: store.sightingAt(id, updatedAt) ?? 0, kind }),
  )

/** The notification with GitHub's id `id` at hour `h` with `reason`, and what
 *  sema fetched for it, as Store.record takes them */
const sightingOf = (
  id: string,
  h: number,
  reason = "subscribed",
  overrides: Partial<FetchedSighting> = {},
) => {
  const n = makeNotification({ id, updatedAt: at(h), reason })
  return [n, makeSighting(n, overrides)] as const
}

/** Record thread `id`'s sighting at hour `h` with `reason`, and judge the
 *  thread as `record` does. Returns the actor of the rule that wrote a done,
 *  or null when none did. */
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

  test("lists the threads out of the inbox by their latest done, newest first, a page at a time", () => {
    const store = makeStore()
    for (const id of ["own", "done", "unsub", "back"]) {
      const n = makeNotification({ id })
      record(store, n, makeSighting(n, { found: id === "own" ? "own" : "activity" }))
    }
    write(store, id("done"), ["done"])
    write(store, id("unsub"), ["unsubscribe", "done"])
    write(store, id("back"), ["done"])
    // A thread that comes back leaves the list until it is done again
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

  test("keys a thread by its issue or pull request, by its release, or else by its notification", () => {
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

  test("a thread's notifications each need their own done, and the thread is in the inbox until each has one", () => {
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

    // GitHub accepted only b's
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

  test("writes an action only while its sighting is the thread's newest", () => {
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

  test("a rule's done is written only while nothing has arrived on its thread since the rules judged it", () => {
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
      actor: "own",
      id: t.id,
      arrived: t.arrived,
      why: whyOf(OWN, t, []),
    } as const
    // Judging writes nothing
    expect(store.inboxRows().map((r) => r.id)).toEqual([id("own")])
    expect(store.unchanged(done.id, done.arrived)).toBe(true)

    // A newer sighting arrives before the done is written
    const n2 = makeNotification({ id: "own", updatedAt: "2026-11-20T11:00:00.000Z" })
    store.record(n2, makeSighting(n2))
    expect(store.unchanged(done.id, done.arrived)).toBe(false)
    expect(store.write(done)).toBe(false)
    expect(store.actionsFor(id("own"))).toEqual([])

    // The rules judge the newest sighting, which isn't the thread's sole
    // unresolved one
    const n3 = makeNotification({ id: "own", updatedAt: "2026-11-20T12:00:00.000Z" })
    const later = store.record(n3, makeSighting(n3, { found: "own" })).sighting
    expect(judged("own")).toMatchObject({ sighting: later, arrived: later, sole: false })
  })

  test("a sighting with only changes adds nothing, unless it newly addresses the user", () => {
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
    // The rules still judge the earlier sighting, as the only unresolved one
    expect(judged("1")).toMatchObject({
      sighting: sightingId(T0),
      arrived: sightingId(T1),
      sole: true,
    })

    // Done, it stays done, and no rule judges it
    write(store, id("1"), ["done"], T1)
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
    expect(shown()).toEqual([[[id("1"), n3.updatedAt]], [["user", "done"]]])
    expect(judged("1")).toMatchObject({
      sighting: sightingId(n3.updatedAt),
      addressed: true,
    })

    // A later edit with the same reason doesn't address the user again, so the
    // row keeps the mention's sighting, and the rules still judge it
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

  test("the merged rule's close stays handled through changes that add nothing, and not through changes that newly address the user", () => {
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
    // Only the user's activity, at a new mention, brings the thread back, and
    // the close is still handled
    expect(merged(11, "mention", { found: "own" })).toBeNull()
    expect(store.inboxRows().map((r) => r.id)).toEqual([id("m")])
    expect(judged("m")?.closeHandled).toBe(true)
    // An edit at the same reason, and then one that requests the user's review
    merged(12, "mention", { found: "changed" })
    expect(judged("m")?.closeHandled).toBe(true)
    merged(13, "review_requested", { found: "changed" })
    expect(judged("m")?.closeHandled).toBe(false)
    expect(store.actionsFor(id("m")).map((a) => a.actor)).toEqual(["merged"])
  })

  test("a sighting newly addresses the user when its reason is a direct one that its notification's previous sighting didn't have", () => {
    const store = makeStore()
    const rows: [before: string | null, reason: string, addressed: boolean][] = [
      [null, "review_requested", true],
      [null, "team_mention", true],
      ["author", "review_requested", true],
      ["author", "mention", true],
      ["author", "team_mention", true],
      // GitHub repeats a direct reason, which doesn't address the user again
      ["review_requested", "review_requested", false],
      ["mention", "mention", false],
      [null, "author", false],
      ["mention", "author", false],
    ]
    // Whatever sema found at the sighting, including when it couldn't judge it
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

  test("the rules judge a closed thread at a sighting that sema couldn't judge on arrival", () => {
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

  test("the merged rule marks done the user's close again after someone else acted", () => {
    const store = makeStore()
    const closed = { state: "completed" } as const
    const byUser = { closedOwn: { match: CLOSED, at: at(10) } }
    expect(sight(store, "c", 10, "subscribed", closed, byUser)).toBe("merged")
    // Someone else reopens the thread, and the user closes it again
    expect(sight(store, "c", 11, "subscribed", { state: "open" })).toBeNull()
    expect(store.inboxRows().map((r) => r.id)).toEqual([id("c")])
    expect(judged("c")).toMatchObject({ state: "open", closeHandled: false })
    const again = { ...closed, found: "own" } as const
    expect(sight(store, "c", 12, "subscribed", again, byUser)).toBe("merged")
    // The done covers the reopen's sighting too
    expect(store.inboxRows()).toEqual([])
    // The merged rule has acted on that close, so the own rule marks done the
    // user's later activity
    expect(sight(store, "c", 13, "subscribed", again, byUser)).toBe("own")
  })

  test("the rules judge a thread's newest unresolved sighting in time order, which is its sole one only when it has no other", () => {
    const store = makeStore()
    const sightingId = (name: string, h: number) => store.sightingAt(id(name), at(h))
    // Two threads the user unsubscribed from and marked done
    for (const name of ["after", "older"]) {
      sight(store, name, 10)
      write(store, id(name), ["unsubscribe", "done"])
      expect(judged(name)).toBeUndefined()
    }
    // A mention, and then quiet news while the mention is still in the inbox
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
    // Quiet news that arrives after a mention newer than it
    sight(store, "older", 12, "mention")
    expect(sight(store, "older", 11)).toBeNull()
    expect(judged("older")).toMatchObject({
      sighting: sightingId("older", 12),
      arrived: sightingId("older", 11),
      reason: "mention",
      sole: false,
    })
  })

  test("a filter marks done only a thread's sole unresolved sighting", () => {
    const store = makeStore()
    const filter = { rule: "filter", name: "everything", condition: "repo" }
    sight(store, "1", 10)
    expect(sight(store, "1", 11, "subscribed", {}, { filter })).toBeNull()
    write(store, id("1"), ["done"], at(11))
    expect(sight(store, "1", 12, "subscribed", {}, { filter })).toBe("filter")
  })

  test("current tells a thread's shown sighting from a stale or unknown one", () => {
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

  test("automatic rules: own-only, merged-by-user, and unsubscribed non-addressed", () => {
    const store = makeStore()

    // 1. Own-only activity stays out of inbox and records own:done
    const ownN = makeNotification({ id: "own-1" })
    record(store, ownN, makeSighting(ownN, { found: "own" }))
    expect(store.inboxRows()).toEqual([])
    expect(store.actionsFor(id("own-1")).map((a) => [a.actor, a.kind])).toEqual([
      ["own", "done"],
    ])

    // 2. Merged PR by user records merged:done
    const m1 = makeNotification({ id: "m-1", updatedAt: T0 })
    record(store, m1, makeSighting(m1, { state: "merged" }), {
      closedOwn: { match: MERGED, at: at(10) },
    })
    expect(store.inboxRows()).toEqual([])
    expect(store.actionsFor(id("m-1")).map((a) => [a.actor, a.kind])).toEqual([
      ["merged", "done"],
    ])

    // 3. Unsubscribed thread ignores later non-addressed activity, resurfaces on mention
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

  test("the user's last clear follows user, own, and merged dones", () => {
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

  test("a new sighting under another repo name, or after the repo turned private, updates the thread", () => {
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

  test("thread data comes from the newest sighting, and a number once it is known", () => {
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

  describe("the schema refuses", () => {
    /** A store with two threads, thread 1 marked done, and a raw connection
     *  to its file */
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

    test("changing or deleting an action", () => {
      const { raw } = setup()
      expect(() => raw.exec("UPDATE actions SET kind = 'unsubscribe'")).toThrow(
        "An action is never changed",
      )
      expect(() => raw.exec("DELETE FROM actions")).toThrow("An action is never deleted")
    })

    test("an action on another thread's sighting, a second action of a kind on a sighting, and other invalid actions", () => {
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
      // A rule that unsubscribes, a rule with no why, and a user with one
      expect(() =>
        insert(`${thread}, ${sighting}, '${now}', 'filter', 'unsubscribe', '{}'`),
      ).toThrow(/CHECK constraint failed/)
      expect(() => insert(`${thread}, ${sighting}, '${now}', 'own', 'done', NULL`)).toThrow(
        /CHECK constraint failed/,
      )
      expect(() =>
        insert(`${thread}, ${sighting}, '${now}', 'user', 'done', '{}'`),
      ).toThrow(/CHECK constraint failed/)
      // An actor or kind sema doesn't know, and a missing kind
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

    // The rules have the timeline once it is stored for the sighting they judge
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

  test("keeps a pull request's changed files for one head commit at a time", () => {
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
    // A subject without a head, such as one GitHub can't return, has files too
    store.saveFiles(id("1"), null, [])
    expect(store.files(id("1"), null)).toEqual([])
  })

  test("a pull request's row shows each workflow whose newest completed run for it failed, by its number or its head commit", () => {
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

    // By the pull request's number, or else by its head commit, as for a fork
    store.saveRuns("acme/core", [
      run(1),
      run(2, { name: "Lint", pull: null, headSha: "c0ffee" }),
      run(3, { name: "Docs", pull: null }),
      run(4, { name: "Other", pull: 7 }),
      // Another pull request's run at the same head is that pull request's
      run(8, { name: "Theirs", pull: 9, headSha: "c0ffee" }),
    ])
    expect(shown()).toEqual([
      ["CI", url(1)],
      ["Lint", url(2)],
    ])
    expect(store.threadData(id("1"))?.detail.failedRuns).toEqual(
      store.inboxRows()[0]!.failedRuns,
    )
    // Only each workflow's newest completed run counts, so a re-run that
    // passed clears an earlier failure
    store.saveRuns("acme/core", [run(5), run(2, { name: "Lint", conclusion: "success" })])
    expect(shown()).toEqual([["CI", url(5)]])
    store.saveRuns("acme/core", [run(6, { conclusion: "success" })])
    store.saveRuns("acme/other", [{ ...run(7), url: "elsewhere" }])
    expect(shown()).toEqual([])
  })

  test("finds the failed run that ended nearest before a time, and a stored pull request by a head commit", () => {
    // The store drops old runs by the clock (see Store.saveRuns)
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
    // A head from before a push still finds it, unless it is another's head now
    const pushed = makeNotification({ id: "1", updatedAt: at(11) })
    record(store, pushed, makeSighting(pushed, { headSha: "beef" }))
    expect(store.pullAt("acme/core", "c0ffee")).toBe(42)
    expect(store.pullAt("acme/core", "beef")).toBe(42)
    const stacked = makeNotification({ id: "3", updatedAt: T0 })
    record(store, stacked, makeSighting(stacked, { headSha: "c0ffee" }))
    expect(store.pullAt("acme/core", "c0ffee")).toBe(pulls.get("3"))
    // A pull request that isn't open has no new runs
    const merged = makeNotification({ id: "2" })
    record(store, merged, makeSighting(merged, { headSha: "dead", state: "merged" }))
    expect(store.pullAt("acme/core", "dead")).toBeNull()
  })

  test("drops runs that ended over four weeks ago, except those of inbox pull requests", () => {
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

  test("gives each thread another revision when its subject changes, and after a restart", () => {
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

  test("records the sighting a thread was last opened at, and never an older one", () => {
    const store = makeStore()
    const T1 = "2026-11-20T11:00:00.000Z"
    const opened = () => store.inboxRows().map((r) => r.opened)
    const n0 = makeNotification({ id: "1" })
    record(store, n0, makeSighting(n0))
    expect(opened()).toEqual([false])
    expect(store.markSeen(id("1"), store.sightingAt(id("1"), T0) ?? 0, [])).toBe(true)
    expect(opened()).toEqual([true])
    expect(store.markSeen(id("1"), store.sightingAt(id("1"), T0) ?? 0, [])).toBe(false)

    // A newer sighting hasn't been opened, and an open at the older one
    // doesn't replace the newer one's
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

  test("migrates a database at the oldest schema to the schema a new database has, and keeps its rows", () => {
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
    // Each table, index, and trigger, without comments or layout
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

    // The copy to put back when rolling back to the older release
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

  test("refuses a database that another store has open, until that one closes", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
    const dbPath = join(tmp, "sema.db")
    const first = makeStore(dbPath)
    expect(() => makeStore(dbPath)).toThrow(`${dbPath} is in use by another sema process`)
    openStores.splice(openStores.indexOf(first), 1)
    first.close()
    expect(makeStore(dbPath).inboxRows()).toEqual([])
  })

  test("a write that fails partway leaves nothing behind, and the next one works", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
    const dbPath = join(tmp, "sema.db")
    const store = makeStore(dbPath)
    const raw = new DatabaseSync(dbPath)
    onTestFinished(() => raw.close())
    const count = (table: string) =>
      raw.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n
    // The thread's row is written before its sighting
    raw.exec(`CREATE TRIGGER refuse BEFORE INSERT ON sightings
      BEGIN SELECT RAISE(ABORT, 'refused'); END`)
    const n = makeNotification({ id: "1" })
    expect(() => store.record(n, makeSighting(n))).toThrow("refused")
    expect([count("threads"), count("sightings")]).toEqual([0, 0])

    raw.exec("DROP TRIGGER refuse")
    store.record(n, makeSighting(n))
    expect(store.inboxRows().map((r) => r.title)).toEqual(["Fix widget"])
  })

  test("refuses a database with a schema version it can't migrate and leaves it as it is", () => {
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
