import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, test } from "vitest"
import { SCHEMA_VERSION, Store, subjectKey, type FetchedSighting } from "./store.ts"
import {
  CLOSED,
  MERGED,
  whyOf,
  type ActionKind,
  type ChangedFile,
  type Mode,
  type NewsItem,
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
  news: [],
  found: "activity",
  ...overrides,
})

/** Timestamp at hour `h` of 2026-11-20 */
const at = (h: number) => `2026-11-20T${h}:00:00.000Z`
const T0 = at(10)

/** Schema 13's tables, in which a thread's id was GitHub's for its
 *  notification, without their CHECK constraints */
const SCHEMA_13 = `
  CREATE TABLE threads (
    id TEXT PRIMARY KEY,
    repo TEXT NOT NULL,
    private_repo INTEGER,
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
    comment_json TEXT
  ) STRICT;
  CREATE TABLE sightings (
    id INTEGER PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads (id),
    updated_at TEXT NOT NULL,
    polled_at TEXT NOT NULL,
    reason TEXT NOT NULL,
    latest_comment_url TEXT,
    found TEXT,
    head_sha TEXT,
    UNIQUE (thread_id, updated_at),
    UNIQUE (id, thread_id)
  ) STRICT;
  CREATE TABLE thread_state (
    thread_id TEXT PRIMARY KEY REFERENCES threads (id),
    shown_sighting_id INTEGER NOT NULL REFERENCES sightings (id),
    shown_at TEXT NOT NULL,
    newest_at TEXT NOT NULL,
    inbox INTEGER NOT NULL,
    unsubscribed INTEGER NOT NULL,
    cleared_through TEXT,
    cleared_by TEXT
  ) STRICT;
  CREATE TABLE actions (
    id INTEGER PRIMARY KEY,
    thread_id TEXT NOT NULL,
    sighting_id INTEGER NOT NULL,
    at TEXT NOT NULL,
    actor TEXT NOT NULL,
    kind TEXT NOT NULL,
    why TEXT,
    FOREIGN KEY (sighting_id, thread_id) REFERENCES sightings (id, thread_id)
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
  CREATE TABLE thread_opens (
    thread_id TEXT PRIMARY KEY REFERENCES threads (id),
    sighting_id INTEGER NOT NULL,
    opened_at TEXT NOT NULL,
    FOREIGN KEY (sighting_id, thread_id) REFERENCES sightings (id, thread_id)
  ) STRICT;
  CREATE TABLE timelines (
    thread_id TEXT PRIMARY KEY REFERENCES threads (id),
    updated_at TEXT NOT NULL,
    events_json TEXT NOT NULL
  ) STRICT;
  CREATE TABLE pull_files (
    thread_id TEXT PRIMARY KEY REFERENCES threads (id),
    head_sha TEXT,
    files_json TEXT
  ) STRICT;
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT) STRICT;
  INSERT INTO meta VALUES ('mode', 'live');
`

/** SQL for a schema-13 thread with GitHub's id `id`, of `kind` with
 *  `number` in acme/core, listed once, at T0, in sighting `sighting`, which
 *  found `found`. With `done`, that actor marked it done at that sighting,
 *  and with `unsubscribed`, the user unsubscribed. */
const thread13 = (
  id: string,
  sighting: number,
  {
    kind = "PullRequest",
    number = 42 as number | null,
    found = "activity" as string | null,
    done = null as "user" | "own" | null,
    unsubscribed = false,
  } = {},
) => {
  const why =
    '{"rule":"own","condition":"onlyYou","reason":"subscribed","title":"Fix widget","news":[]}'
  const action = (actor: string, kind: string) =>
    `INSERT INTO actions (thread_id, sighting_id, at, actor, kind, why)
     VALUES ('${id}', ${sighting}, '${T0}', '${actor}', '${kind}', ${actor === "user" ? "NULL" : `'${why}'`});`
  return `
    INSERT INTO threads (id, repo, private_repo, kind, number, url, title, labels_json)
    VALUES ('${id}', 'acme/core', 0, '${kind}', ${number ?? "NULL"},
      'https://github.com/acme/core/pull/${number}', 'Fix widget', '[]');
    INSERT INTO sightings (id, thread_id, updated_at, polled_at, reason, found)
    VALUES (${sighting}, '${id}', '${T0}', '${T0}', 'subscribed', ${found === null ? "NULL" : `'${found}'`});
    INSERT INTO thread_state VALUES ('${id}', ${sighting}, '${T0}', '${T0}', ${done ? 0 : 1},
      ${Number(unsubscribed)}, ${done ? `'${T0}', '${done}'` : "NULL, NULL"});
    ${unsubscribed ? action("user", "unsubscribe") : ""}
    ${done ? action(done, "done") : ""}`
}

/** SQL that gives a schema-13 database's sightings table schema 12's shape, with
 *  `own` 1 for a sighting that found only the user's activity, 0 for one that
 *  found someone else's, and null for one sema couldn't judge */
const SIGHTINGS_12 = `
  PRAGMA foreign_keys = OFF;
  CREATE TABLE sightings_12 (
    id INTEGER PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads (id),
    updated_at TEXT NOT NULL,
    polled_at TEXT NOT NULL,
    reason TEXT NOT NULL,
    latest_comment_url TEXT,
    own INTEGER CHECK (own IN (0, 1)),
    head_sha TEXT,
    UNIQUE (thread_id, updated_at),
    UNIQUE (id, thread_id)
  ) STRICT;
  INSERT INTO sightings_12 SELECT id, thread_id, updated_at, polled_at, reason,
    latest_comment_url, CASE found WHEN 'own' THEN 1 WHEN 'activity' THEN 0 END, head_sha
    FROM sightings;
  DROP TABLE sightings;
  ALTER TABLE sightings_12 RENAME TO sightings;
`

/** The store the last test store was made with */
let lastStore: Store | null = null

/** Sema's id for the thread of the notification with GitHub's id
 *  `notification`, in the last store made, or 0 when there is none */
const id = (notification: string) => lastStore?.threadOf(notification) ?? 0

/** Record a sighting, and write the done a rule decides on it, as a
 *  simulate inbox does */
const record = (store: Store, n: ThreadNotification, s: FetchedSighting) => {
  const { rule } = store.record(n, s)
  if (rule) store.write(rule)
}

/** Write the user's actions on a thread as the page showed it at its
 *  sighting at `updatedAt`, as an inbox does once GitHub accepts them */
const write = (store: Store, id: number, kinds: ActionKind[], updatedAt = T0) =>
  kinds.map((kind) =>
    store.write({ actor: "user", id, arrived: store.sightingAt(id, updatedAt) ?? 0, kind }),
  )

/** Record thread `id`'s sighting at hour `h` with `reason` and write the done
 *  a rule decides on it. Returns that rule's actor, or null when none wrote one. */
const sight = (
  store: Store,
  id: string,
  h: number,
  reason = "subscribed",
  overrides: Partial<FetchedSighting> = {},
) => {
  const n = makeNotification({ id, updatedAt: at(h), reason })
  const { rule } = store.record(n, makeSighting(n, overrides))
  return rule && store.write(rule) ? rule.actor : null
}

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

  test("a rule's done is written only while what the rule needed still holds", () => {
    const store = makeStore()
    const n1 = makeNotification({ id: "own" })
    const { rule } = store.record(n1, makeSighting(n1, { found: "own" }))
    expect(rule).toMatchObject({
      actor: "own",
      id: id("own"),
      sighting: store.sightingAt(id("own"), T0),
    })
    // The rule decides without writing
    expect(store.inboxRows().map((r) => r.id)).toEqual([id("own")])
    expect(store.unchanged(rule!.id, rule!.arrived)).toBe(true)

    // A newer sighting arrives before the done is written
    const n2 = makeNotification({ id: "own", updatedAt: "2026-11-20T11:00:00.000Z" })
    store.record(n2, makeSighting(n2))
    expect(store.unchanged(rule!.id, rule!.arrived)).toBe(false)
    expect(store.write(rule!)).toBe(false)
    expect(store.actionsFor(id("own"))).toEqual([])

    // The own rule acts only on a sole unresolved sighting
    const n3 = makeNotification({ id: "own", updatedAt: "2026-11-20T12:00:00.000Z" })
    const later = store.record(n3, makeSighting(n3, { found: "own" })).rule
    expect(later).toBeNull()
  })

  test("a sighting with only changes adds nothing, unless it newly addresses the user", () => {
    const store = makeStore()
    const T1 = "2026-11-20T11:00:00.000Z"
    const T2 = "2026-11-20T12:00:00.000Z"
    const filter = { rule: "filter", name: "everything", condition: "repo" }
    const shown = () => [store.inboxRows().map((r) => [r.id, r.updatedAt]), kinds()]
    const kinds = () => store.actionsFor(id("1")).map((a) => [a.actor, a.kind])
    const n0 = makeNotification({ id: "1" })
    record(store, n0, makeSighting(n0))
    const n1 = makeNotification({ id: "1", updatedAt: T1 })
    record(store, n1, makeSighting(n1, { found: "changed", filter }))
    expect(shown()).toEqual([[[id("1"), T0]], []])
    expect(store.threadData(id("1"))?.newestUpdatedAt).toBe(T1)

    // Done, it stays done, and no rule judges it
    write(store, id("1"), ["done"], T1)
    const n2 = makeNotification({ id: "1", updatedAt: T2 })
    record(store, n2, makeSighting(n2, { found: "changed", filter }))
    expect(shown()).toEqual([[], [["user", "done"]]])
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

    // A later edit with the same reason doesn't address the user again, so the
    // row keeps the mention's sighting
    const n4 = makeNotification({
      id: "1",
      updatedAt: "2026-11-20T14:00:00.000Z",
      reason: "mention",
    })
    record(store, n4, makeSighting(n4, { found: "changed" }))
    expect(shown()).toEqual([[[id("1"), n3.updatedAt]], [["user", "done"]]])
  })

  test("the merged rule's close stays handled through changes that add nothing, and not through changes that newly address the user", () => {
    const store = makeStore()
    const merged = (h: number, reason: string, overrides: Partial<FetchedSighting>) =>
      sight(store, "m", h, reason, { state: "merged", ...overrides })
    const unhandled = () => store.inboxClosed().map((t) => t.id)
    merged(10, "author", { closedOwn: MERGED })
    expect(store.actionsFor(id("m")).map((a) => a.actor)).toEqual(["merged"])
    // Only the user's activity, at a new mention, brings the thread back, and
    // the close is still handled
    merged(11, "mention", { found: "own" })
    expect(store.inboxRows().map((r) => r.id)).toEqual([id("m")])
    expect(unhandled()).toEqual([])
    // An edit at the same reason, and then one that requests the user's review
    merged(12, "mention", { found: "changed" })
    expect(unhandled()).toEqual([])
    merged(13, "review_requested", { found: "changed" })
    expect(unhandled()).toEqual([id("m")])
  })

  test("the merged rule passes over a sighting that newly addresses the user, on arrival and in the sweep", () => {
    const store = makeStore()
    /** Whether the merged rule marks done a pull request the user merged,
     *  seen at 11 with `reason` after a sighting at 10 with `before` unless
     *  that is null: on arrival, and in the sweep after its timeline couldn't
     *  be fetched on arrival */
    const marks = (before: string | null, reason: string) => {
      const [arrival, swept] = [`a ${before} ${reason}`, `s ${before} ${reason}`]
      if (before) for (const id of [arrival, swept]) sight(store, id, 10, before)
      const merged = { state: "merged", closedOwn: MERGED } as const
      const unjudged = { state: "merged", found: null, news: null } as const
      sight(store, swept, 11, reason, unjudged)
      const why = whyOf(MERGED, { reason, title: "Fix widget" }, null)
      return [
        sight(store, arrival, 11, reason, merged) === "merged",
        store.ruleDone({
          actor: "merged",
          id: id(swept),
          sighting: store.sightingAt(id(swept), at(11))!,
          why,
        }) !== null,
      ]
    }
    expect(marks("author", "review_requested")).toEqual([false, false])
    expect(marks("author", "mention")).toEqual([false, false])
    expect(marks(null, "review_requested")).toEqual([false, false])
    // GitHub repeats a direct reason, which doesn't address the user again
    expect(marks("review_requested", "review_requested")).toEqual([true, true])
  })

  test("the merged rule acts only on a closed thread, on arrival and in the sweep", () => {
    const store = makeStore()
    // GitHub has the thread open again before its timeline has the reopen
    expect(
      sight(store, "open", 10, "subscribed", { state: "open", closedOwn: CLOSED }),
    ).toBeNull()
    for (const state of ["closed", "completed"] as const) {
      const closed = { state, closedOwn: CLOSED }
      expect(sight(store, state, 10, "subscribed", closed), state).toBe("merged")
    }
    // The sweep judges a closed thread whose timeline couldn't be fetched on arrival
    sight(store, "unjudged", 10, "subscribed", {
      state: "completed",
      found: null,
      news: null,
    })
    expect(store.inboxClosed().map((t) => t.id)).toEqual([id("unjudged")])
  })

  test("the merged rule marks done the user's close again after someone else acted", () => {
    const store = makeStore()
    const closed = { state: "completed", closedOwn: CLOSED } as const
    expect(sight(store, "c", 10, "subscribed", closed)).toBe("merged")
    // Someone else reopens the thread, and the user closes it again
    expect(sight(store, "c", 11, "subscribed", { state: "open" })).toBeNull()
    expect(store.inboxRows().map((r) => r.id)).toEqual([id("c")])
    expect(sight(store, "c", 12, "subscribed", { ...closed, found: "own" })).toBe("merged")
  })

  test("the unsubscribed rule marks done only quiet news on a thread's sole unresolved sighting", () => {
    const store = makeStore()
    const bob = (body: string, mentionsYou = false): NewsItem => ({
      event: "commented",
      who: "bob",
      at: at(11),
      body,
      mentionsYou,
    })
    const quiet = { news: [bob("looks good")] }
    /** The rule's actor at a sighting of thread `id` at `h` with `reason`,
     *  after the user unsubscribed from it at 10 */
    const unsubscribed = (
      name: string,
      h: number,
      reason: string,
      overrides: Partial<FetchedSighting> = quiet,
    ) => {
      if (!id(name)) {
        sight(store, name, 10)
        write(store, id(name), ["unsubscribe", "done"])
      }
      return sight(store, name, h, reason, overrides)
    }
    expect(unsubscribed("quiet", 11, "subscribed")).toBe("unsubscribed")
    // A reason the rule doesn't know, a team mention, a comment that mentions
    // the user, and news sema couldn't get
    expect([
      unsubscribed("new", 11, "new_reason"),
      unsubscribed("team", 11, "team_mention"),
      unsubscribed("ping", 11, "subscribed", { news: [bob("@me look", true)] }),
      unsubscribed("unknown", 11, "subscribed", { news: null }),
    ]).toEqual([null, null, null, null])
    // Quiet news after a mention still in the inbox, and at a sighting older
    // than such a mention
    unsubscribed("after", 11, "mention")
    expect(unsubscribed("after", 12, "subscribed")).toBeNull()
    unsubscribed("older", 12, "mention")
    expect(unsubscribed("older", 11, "subscribed")).toBeNull()
  })

  test("the own rule passes over a sighting that newly addresses the user", () => {
    const store = makeStore()
    const own = { found: "own" } as const
    expect(sight(store, "first", 10, "team_mention", own)).toBeNull()
    for (const reason of ["team_mention", "mention"]) {
      expect(sight(store, reason, 10, "author", own)).toBe("own")
      expect(sight(store, reason, 11, reason, own), reason).toBeNull()
    }
    // A repeated mention isn't a new one, but the earlier sighting is still
    // in the inbox
    expect(sight(store, "mention", 12, "mention", own)).toBeNull()
  })

  test("the rules come in order: merged, unsubscribed, own, and then filters", () => {
    const store = makeStore()
    const filter = { rule: "filter", name: "everything", condition: "repo" }
    for (const name of ["merged", "unsubscribed"]) {
      sight(store, name, 10)
      write(store, id(name), ["unsubscribe", "done"])
    }
    const merged = { state: "merged", closedOwn: MERGED } as const
    expect([
      sight(store, "merged", 11, "subscribed", { ...merged, found: "own", filter }),
      sight(store, "unsubscribed", 11, "subscribed", { found: "own", filter }),
      sight(store, "own", 10, "subscribed", { found: "own", filter }),
      sight(store, "filter", 10, "subscribed", { filter }),
    ]).toEqual(["merged", "unsubscribed", "own", "filter"])
  })

  test("a filter marks done only a thread's sole unresolved sighting", () => {
    const store = makeStore()
    const filter = { rule: "filter", name: "everything", condition: "repo" }
    sight(store, "1", 10)
    expect(sight(store, "1", 11, "subscribed", { filter })).toBeNull()
    write(store, id("1"), ["done"], at(11))
    expect(sight(store, "1", 12, "subscribed", { filter })).toBe("filter")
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
    record(store, m1, makeSighting(m1, { state: "merged", closedOwn: MERGED }))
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
    sight(store, "c", 12, "subscribed", { state: "merged", closedOwn: MERGED })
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

    test("an action on another thread's sighting, and other invalid actions", () => {
      const { store, raw, now } = setup()
      const [done] = store.actionsFor(id("1"))
      const insert = (columns: string) =>
        raw.exec(
          `INSERT INTO actions (thread_id, sighting_id, at, actor, kind, why)
           VALUES (${columns})`,
        )
      const sighting = done!.sightingId
      expect(() => insert(`'2', ${sighting}, '${now}', 'user', 'done', NULL`)).toThrow(
        /FOREIGN KEY constraint failed/,
      )
      // A rule that unsubscribes, a rule with no why, and a user with one
      expect(() =>
        insert(`'1', ${sighting}, '${now}', 'filter', 'unsubscribe', '{}'`),
      ).toThrow(/CHECK constraint failed/)
      expect(() => insert(`'1', ${sighting}, '${now}', 'own', 'done', NULL`)).toThrow(
        /CHECK constraint failed/,
      )
      expect(() => insert(`'1', ${sighting}, '${now}', 'user', 'done', '{}'`)).toThrow(
        /CHECK constraint failed/,
      )
      // An actor or kind sema doesn't know, and a missing kind
      expect(() => insert(`'1', ${sighting}, '${now}', 'bot', 'done', '{}'`)).toThrow(
        /CHECK constraint failed/,
      )
      expect(() => insert(`'1', ${sighting}, '${now}', 'user', 'subscribe', NULL`)).toThrow(
        /CHECK constraint failed/,
      )
      expect(() => insert(`'1', ${sighting}, '${now}', 'user', NULL, NULL`)).toThrow(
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

    expect(store.missingTimelines().map((t) => t.id)).toEqual([id("t-1")])
    store.saveTimeline(id("t-1"), "2026-11-20T10:00:00.000Z", [
      { event: "commented", id: 1, who: "bob", at: "2026-11-20T10:00:00.000Z", body: "hi" },
    ])
    expect(store.missingTimelines()).toEqual([])
    expect(store.timeline(id("t-1"), "2026-11-20T10:00:00.000Z")).toHaveLength(1)
    expect(store.timeline(id("t-1"), "2026-11-20T11:00:00.000Z")).toBeNull()
  })

  test("keeps a pull request's changed files for one head commit at a time", () => {
    const store = makeStore()
    const n = makeNotification({ id: "1" })
    const files: ChangedFile[] = [
      { path: "b.ts", previousPath: "a.ts", status: "renamed", additions: 1, deletions: 0 },
    ]
    record(store, n, makeSighting(n, { headSha: "c0ffee", files }))
    expect(store.threadData(id("1"))?.headSha).toBe("c0ffee")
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

  test("migrates a version-14 database by adding the workflow runs table", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
    const dbPath = join(tmp, "sema.db")
    const fresh = new Store(dbPath, "live")
    const n = makeNotification({ id: "1" })
    record(fresh, n, makeSighting(n, { headSha: "c0ffee" }))
    fresh.close()
    const old = new DatabaseSync(dbPath)
    old.exec(
      "DROP TABLE workflow_runs; ALTER TABLE threads DROP COLUMN created_at; PRAGMA user_version = 14",
    )
    old.close()

    const store = makeStore(dbPath)
    expect(store.inboxRows().map((r) => r.failedRuns)).toEqual([[]])
    store.saveRuns("acme/core", [
      {
        id: 9,
        name: "CI",
        title: "Fix widget",
        event: "pull_request",
        branch: "fix",
        headSha: "c0ffee",
        pullNumber: null,
        conclusion: "failure",
        attempt: 1,
        url: "run/9",
        createdAt: T0,
        updatedAt: T0,
      },
    ])
    expect(store.inboxRows()[0]!.failedRuns).toEqual([{ name: "CI", url: "run/9" }])
  })

  test("migrates a version-15 database with no creation times, which each thread gets at its next sighting", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
    const dbPath = join(tmp, "sema.db")
    const fresh = new Store(dbPath, "live")
    const n = makeNotification({ id: "1" })
    record(fresh, n, makeSighting(n))
    fresh.close()
    const old = new DatabaseSync(dbPath)
    old.exec("ALTER TABLE threads DROP COLUMN created_at; PRAGMA user_version = 15")
    old.close()

    const store = makeStore(dbPath)
    const created = () => store.inboxRows().map((r) => r.createdAt)
    expect(created()).toEqual([null])
    const n1 = makeNotification({ id: "1", updatedAt: "2026-11-20T11:00:00.000Z" })
    record(store, n1, makeSighting(n1))
    expect(created()).toEqual(["2026-03-03T12:00:00.000Z"])
    // The time stays when a later sighting's subject couldn't be fetched
    const n2 = makeNotification({ id: "1", updatedAt: "2026-11-20T12:00:00.000Z" })
    record(store, n2, makeSighting(n2, { createdAt: null }))
    expect(created()).toEqual(["2026-03-03T12:00:00.000Z"])
  })

  test("migrates a version-16 database by deriving each thread's state again, so that a sighting that found nothing adds nothing", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
    const dbPath = join(tmp, "sema.db")
    const fresh = new Store(dbPath, "live")
    const n0 = makeNotification({ id: "1" })
    record(fresh, n0, makeSighting(n0))
    const n1 = makeNotification({ id: "1", updatedAt: at(11) })
    record(fresh, n1, makeSighting(n1, { found: "same" }))
    fresh.close()
    // Schema 16 counted the second sighting as adding something
    const old = new DatabaseSync(dbPath)
    old.exec(`UPDATE thread_state SET shown_sighting_id = newest_sighting_id,
      shown_at = newest_at, activity_sighting_id = newest_sighting_id,
      judged_sighting_id = newest_sighting_id; PRAGMA user_version = 16`)
    old.close()

    const store = makeStore(dbPath)
    expect(store.inboxRows().map((r) => r.updatedAt)).toEqual([T0])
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

  test("migrates a version-7 database through each later version and keeps its rows", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
    const dbPath = join(tmp, "sema.db")
    const old = new DatabaseSync(dbPath)
    old.exec(
      `${SCHEMA_13} ${thread13("1", 1, { unsubscribed: true })} ${SIGHTINGS_12} DROP TABLE thread_opens; DROP TABLE pull_files; ALTER TABLE threads DROP COLUMN private_repo; PRAGMA user_version = 7`,
    )
    old.close()

    const store = makeStore(dbPath)
    expect(store.inboxRows().map((r) => [r.id, r.unsubscribed, r.opened])).toEqual([
      [id("1"), true, false],
    ])
    expect(store.markSeen(id("1"), store.sightingAt(id("1"), T0) ?? 0, [])).toBe(true)
    expect(store.inboxRows()[0]?.opened).toBe(true)
    expect(store.files(id("1"), null)).toBeUndefined()
    store.saveFiles(id("1"), null, [])
    expect(store.files(id("1"), null)).toEqual([])
    // Whether the repo is private is unknown until the thread's next sighting
    expect(store.threadData(id("1"))?.privateRepo).toBeNull()
    const raw = new DatabaseSync(dbPath, { readOnly: true })
    // Schema 10's avatars table is gone again
    expect(
      raw.prepare("SELECT name FROM sqlite_master WHERE name = 'avatars'").get(),
    ).toBeUndefined()
    expect(raw.prepare("PRAGMA user_version").get()?.user_version).toBe(SCHEMA_VERSION)
    raw.close()
    // The database as it was is kept next to it
    const copy = new DatabaseSync(`${dbPath}.v7`, { readOnly: true })
    expect(copy.prepare("PRAGMA user_version").get()?.user_version).toBe(7)
    expect(copy.prepare("SELECT id FROM threads").all()).toEqual([{ id: "1" }])
    expect(
      copy.prepare("SELECT name FROM sqlite_master WHERE name = 'thread_opens'").all(),
    ).toEqual([])
    copy.close()
  })

  test("migrates a version-13 database to threads with ids of their own, each with the notification its id was", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
    const dbPath = join(tmp, "sema.db")
    const old = new DatabaseSync(dbPath)
    old.exec(`${SCHEMA_13}
      ${thread13("900", 1, { done: "user" })}
      ${thread13("800", 2, { unsubscribed: true })}
      ${thread13("700", 3, { number: 42 })}
      ${thread13("600", 4, { kind: "Release", number: null })}
      INSERT INTO seen_items VALUES ('800', 'commented:1', '${T0}');
      INSERT INTO thread_opens VALUES ('800', 2, '${T0}');
      INSERT INTO timelines VALUES ('800', '${T0}', '[]');
      INSERT INTO pull_files VALUES ('800', 'c0ffee', '[]');
      PRAGMA user_version = 13`)
    old.close()

    const store = makeStore(dbPath)
    const ids = ["900", "800", "700", "600"].map(id)
    expect(ids).toEqual([1, 2, 3, 4])
    const raw = new DatabaseSync(dbPath, { readOnly: true })
    // Another thread had the number, so the third is keyed by its notification
    expect(raw.prepare("SELECT id, subject_key FROM threads ORDER BY id").all()).toEqual([
      { id: 1, subject_key: "acme/core#42" },
      { id: 2, subject_key: "notification/800" },
      { id: 3, subject_key: "notification/700" },
      { id: 4, subject_key: "notification/600" },
    ])
    expect(raw.prepare("PRAGMA foreign_key_check").all()).toEqual([])
    raw.close()
    expect(store.inboxRows().map((r) => [r.id, r.unsubscribed, r.opened])).toEqual([
      [2, true, true],
      [3, false, false],
      [4, false, false],
    ])
    expect(store.doneRows(null, 50).rows.map((r) => [r.id, r.done.actor])).toEqual([
      [1, "user"],
    ])
    expect(store.actionsFor(2).map((a) => [a.threadId, a.sightingId, a.kind])).toEqual([
      [2, 2, "unsubscribe"],
    ])
    expect(store.seenKeys(2)).toEqual(new Set(["commented:1"]))
    expect(store.timeline(2, T0)).toEqual([])
    expect(store.files(2, "c0ffee")).toEqual([])
    expect(store.pending(2, ["done"])).toEqual([{ notification: "800", kind: "done" }])
    // A new sighting of a notification goes to its thread
    const n = makeNotification({ id: "700", updatedAt: at(11) })
    record(store, n, makeSighting(n))
    expect(store.threadData(3)?.newestUpdatedAt).toBe(at(11))
    expect(store.inboxRows()).toHaveLength(3)
    const copy = new DatabaseSync(`${dbPath}.v13`, { readOnly: true })
    expect(copy.prepare("SELECT id FROM threads ORDER BY rowid").all()).toEqual(
      ["900", "800", "700", "600"].map((id) => ({ id })),
    )
    copy.close()
  })

  test("migrates a version-12 database's own column to what each sighting found", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-store-"))
    const dbPath = join(tmp, "sema.db")
    const old = new DatabaseSync(dbPath)
    old.exec(`${SCHEMA_13}
      ${thread13("own", 1, { number: 1, found: "own", done: "own" })}
      ${thread13("activity", 2, { number: 2 })}
      ${thread13("unjudged", 3, { number: 3, found: null })}
      ${SIGHTINGS_12} PRAGMA user_version = 12`)
    expect(
      old.prepare("SELECT thread_id, own FROM sightings ORDER BY thread_id").all(),
    ).toEqual([
      { thread_id: "activity", own: 0 },
      { thread_id: "own", own: 1 },
      { thread_id: "unjudged", own: null },
    ])
    old.close()

    const store = makeStore(dbPath)
    expect(
      store
        .inboxRows()
        .map((r) => r.id)
        .toSorted(),
    ).toEqual([id("activity"), id("unjudged")].toSorted())
    expect(store.doneRows(null, 50).rows.map((r) => [r.id, r.done.actor])).toEqual([
      [id("own"), "own"],
    ])
    const raw = new DatabaseSync(dbPath)
    expect(
      raw
        .prepare("SELECT notification_id, found FROM sightings ORDER BY notification_id")
        .all(),
    ).toEqual([
      { notification_id: "activity", found: "activity" },
      { notification_id: "own", found: "own" },
      { notification_id: "unjudged", found: null },
    ])
    expect(raw.prepare("PRAGMA foreign_key_check").all()).toEqual([])
    // The unique constraints that actions and opens refer to are kept
    expect(
      raw
        .prepare("PRAGMA index_list(sightings)")
        .all()
        .filter((i) => i.unique),
    ).toHaveLength(2)
    expect(() => raw.exec("UPDATE sightings SET found = 'moved'")).toThrow(
      /CHECK constraint failed/,
    )
    raw.close()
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
