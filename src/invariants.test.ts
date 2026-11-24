// Drives the inbox through failed requests, closes mid-sync, and random
// interleavings of sightings and actions, and checks the store's invariants
// (see Store.check) and what the user sees after each step.

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, test, vi } from "vitest"
import { makeFakeGitHub, makeNotification } from "./fake-github.ts"
import type { GitHubClient } from "./github.ts"
import { Inbox } from "./inbox.ts"
import { Store } from "./store.ts"
import { captureLog } from "./test-log.ts"
import type { ThreadNotification, ThreadRow, WorkflowRun } from "./types.ts"

/** Timestamp `minute` minutes and `second` seconds past 2026-11-20T10:00Z */
const at = (minute: number, second = 0) =>
  `2026-11-20T10:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`

/** A notification of pull request `number` of o/r, judged from its timeline */
const pull = (id: string, when: string, number = 7, reason = "subscribed") => {
  const n = makeNotification(id, when, reason, "o/r", number)
  return { ...n, subject: { ...n.subject, latestCommentUrl: null } }
}

/** The notification of a failed CI run on `branch` that ended at `when` */
const checkSuite = (id: string, when: string, branch: string): ThreadNotification => ({
  ...makeNotification(id, when, "ci_activity"),
  subject: {
    title: `CI workflow run failed for ${branch} branch`,
    kind: "CheckSuite",
    url: null,
    latestCommentUrl: null,
  },
})

/** A failed CI run on `branch` at `headSha` that ended at `when` */
const failedRun = (
  id: number,
  when: string,
  branch: string,
  headSha: string,
  pullNumber: number | null,
): WorkflowRun => ({
  id,
  name: "CI",
  title: "Fix the widget",
  event: "pull_request",
  branch,
  headSha,
  pullNumber,
  conclusion: "failure",
  attempt: 1,
  url: `https://github.com/o/r/actions/runs/${id}`,
  createdAt: when,
  updatedAt: when,
})

/** `client`, calling `before` with each request's number, from 1, and name
 *  before making it. A request fails when `before` throws. */
function counted(client: GitHubClient, before: (n: number, name: string) => void) {
  let n = 0
  return Object.fromEntries(
    Object.entries(client).map(([name, f]: [string, (...a: unknown[]) => unknown]) => [
      name,
      (...args: unknown[]) => {
        try {
          before(++n, name)
        } catch (e) {
          return Promise.reject(e)
        }
        return f(...args)
      },
    ]),
  ) as unknown as GitHubClient
}

/** A thread as the page shows it, to act on */
const shownOf = (row: ThreadRow) => ({ id: row.id, arrived: row.arrived })

/** Open a thread's page as the page shows its row */
const open = (inbox: Inbox, row: ThreadRow) => inbox.markSeen(row.id, row.arrived, [])

/** What a test database has, read from its own connection */
function reader(path: string) {
  const db = new DatabaseSync(path, { readOnly: true })
  return {
    sightings: () =>
      db
        .prepare(
          "SELECT id, thread_id, notification_id, updated_at, found FROM sightings ORDER BY id",
        )
        .all() as {
        id: number
        thread_id: number
        notification_id: string
        updated_at: string
        found: string | null
      }[],
    actions: () =>
      db
        .prepare(
          `SELECT a.id, a.thread_id, a.actor, a.kind, a.sighting_id, s.notification_id, s.updated_at
           FROM actions a JOIN sightings s ON s.id = a.sighting_id ORDER BY a.id`,
        )
        .all() as {
        id: number
        thread_id: number
        actor: string
        kind: string
        sighting_id: number
        notification_id: string
        updated_at: string
      }[],
    close: () => db.close(),
  }
}
type Reader = ReturnType<typeof reader>

/** Every request GitHub accepted, as "kind notification", less those with a
 *  stored action: each accepted request should have one */
function unrecorded(writes: readonly string[], db: Reader): string[] {
  const left = [...writes]
  for (const a of db.actions()) {
    const i = left.indexOf(`${a.kind} ${a.notification_id}`)
    if (i >= 0) left.splice(i, 1)
  }
  return left
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const dbPath = () => {
  const dir = mkdtempSync(join(tmpdir(), "sema-invariants-"))
  dirs.push(dir)
  return join(dir, "sema.db")
}

describe("fault sweep", () => {
  /** Sync once with pull request 7 in the inbox, then make the sync under
   *  test: a new sighting of 7 that merges it, a failed run that joins 7 by
   *  its pull request number, a new pull request 8, and a failed run that
   *  joins 8 by its head commit. `during` is called before each request of
   *  the sync under test. Returns the inbox after that sync, and the number
   *  of requests it made. */
  async function representative(path: string, during: (n: number, inbox: Inbox) => void) {
    const { state, client } = makeFakeGitHub()
    // The number of requests before the sync under test
    let base = 0
    let before = (n: number) => void (base = n)
    const github = counted(client, (n) => before(n))
    const store = new Store(path, "live")
    const inbox = new Inbox({ store, github, undoMs: 5 })
    state.inbox = [pull("1", at(0))]
    state.timelines["o/r#7"] = [{ event: "commented", id: 1, who: "bob", at: at(0) }]
    await inbox.sync(true)
    await inbox.idle()

    const pr7 = state.subjects["https://api.github.com/repos/o/r/pulls/7"]!
    pr7.state = "closed"
    pr7.merged = true
    state.timelines["o/r#7"].push(
      { event: "merged", id: 2, who: "me", at: at(5) },
      { event: "closed", id: 3, who: "me", at: at(5) },
    )
    state.timelines["o/r#8"] = [{ event: "commented", id: 4, who: "bob", at: at(5) }]
    state.runs["o/r"] = [
      failedRun(11, at(4), "fix", "c0ffee", 7),
      failedRun(12, at(6), "other", "decaf", null),
    ]
    const first = state.inbox
    state.inbox = [
      pull("1", at(5)),
      checkSuite("c7", at(4, 25), "fix"),
      pull("2", at(5), 8),
      checkSuite("c8", at(6, 25), "other"),
    ]
    let requests = 0
    before = (n) => {
      requests = n - base
      during(n - base, inbox)
    }
    await inbox.sync(true)
    await inbox.idle()
    before = () => {}
    return { inbox, store, state, client, listings: [...first, ...state.inbox], requests }
  }

  /** Mark each inbox thread done, and check that each leaves the inbox and
   *  that each request GitHub accepted has a stored action. GitHub lists
   *  each of the `listings` that sema stored, and no other, as if those it
   *  didn't store were marked done elsewhere. */
  async function doneWorks(
    inbox: Inbox,
    store: Store,
    state: ReturnType<typeof makeFakeGitHub>["state"],
    listings: readonly ThreadNotification[],
    path: string,
  ) {
    const db = reader(path)
    const stored = new Set(
      db.sightings().map((s) => `${s.notification_id}@${s.updated_at}`),
    )
    const newest = new Map(
      listings.flatMap((n) => (stored.has(`${n.id}@${n.updatedAt}`) ? [[n.id, n]] : [])),
    )
    state.inbox = [...newest.values()]
    for (const row of store.inboxRows()) {
      expect(inbox.act([shownOf(row)], "done")).toHaveProperty("batch")
    }
    await new Promise((r) => setTimeout(r, 30))
    await inbox.idle()
    expect(store.check()).toEqual([])
    expect(store.inboxRows().map((r) => r.title)).toEqual([])
    expect(unrecorded(state.writes, db)).toEqual([])
    db.close()
  }

  test("each failed request leaves the store sound", async () => {
    captureLog()
    const { inbox, requests } = await representative(dbPath(), () => {})
    await inbox.close()
    expect(requests).toBeGreaterThan(10)
    for (let fail = 1; fail <= requests; fail++) {
      const path = dbPath()
      const { inbox, store, state, listings } = await representative(path, (n) => {
        if (n === fail) throw new Error(`request ${n} failed`)
      })
      const what = `with request ${fail} failing`
      expect(store.check(), what).toEqual([])
      await doneWorks(inbox, store, state, listings, path).catch((e: Error) => {
        throw new Error(`${what}: ${e.message}`, { cause: e })
      })
      await inbox.close()
    }
  })

  test("closing mid-sync leaves the store sound", async () => {
    captureLog()
    const { inbox, requests } = await representative(dbPath(), () => {})
    await inbox.close()
    for (let stop = 1; stop <= requests; stop++) {
      const path = dbPath()
      let closing: Promise<void> | null = null
      const { state, client, listings } = await representative(path, (n, inbox) => {
        if (n === stop) closing = inbox.close()
      })
      await closing
      const store = new Store(path, "live")
      const what = `closed at request ${stop}`
      expect(store.check(), what).toEqual([])
      const inbox = new Inbox({ store, github: client, undoMs: 5 })
      await doneWorks(inbox, store, state, listings, path).catch((e: Error) => {
        throw new Error(`${what}: ${e.message}`, { cause: e })
      })
      await inbox.close()
    }
  })
})

/** A random number generator for `seed`: mulberry32 */
function random(seed: number) {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe("interleavings", () => {
  const UNDO_MS = 1000
  afterEach(() => vi.useRealTimers())

  /** Run `steps` random steps for `seed` on one pull request with three
   *  notifications, checking the invariants after each. Returns the steps
   *  taken, for a failure's message. */
  async function interleave(seed: number, steps: number) {
    const rand = random(seed)
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!
    const path = dbPath()
    const { state, client } = makeFakeGitHub()
    const store = new Store(path, "live")
    const inbox = new Inbox({ store, github: client, undoMs: UNDO_MS })
    const db = reader(path)
    const pr = state.subjects["https://api.github.com/repos/o/r/pulls/7"]!
    pr.user = { login: "me" }
    state.timelines["o/r#7"] = []
    // A notification's updated_at never goes back. The thread's sightings
    // come in any order of updated_at, with equal ones.
    const listed = new Map<string, number>()
    const reasons: Record<string, string> = {
      p: "subscribed",
      q: "mention",
      c: "ci_activity",
    }
    let eventId = 1
    /** The page's view: its rows, and the newest sighting it has */
    let page = { rows: [] as ThreadRow[], through: 0 }
    const newest = () => db.sightings().at(-1)?.id ?? 0
    /** Held acts, each with the newest sighting the page had */
    const acts: { batch: string; through: number }[] = []
    let openedThrough = 0
    const log: string[] = []

    const sync = async () => {
      state.inbox = [...listed].map(([id, minute]) => pull(id, at(minute), 7, reasons[id]))
      await inbox.sync(true)
      await inbox.idle()
    }
    const arrive = (id: string, who: string | null) => {
      const minute = Math.max(listed.get(id) ?? 0, Math.floor(rand() * 12))
      listed.set(id, minute)
      if (who)
        state.timelines["o/r#7"]!.push({
          event: "commented",
          id: eventId++,
          who,
          at: at(minute),
        })
      return minute
    }

    const step = async () =>
      pick([
        async () => {
          const id = pick(["p", "q", "c"])
          const who = id === "c" ? null : pick(["me", "bob"])
          const minute = arrive(id, who)
          const synced = rand() < 0.7
          if (synced) await sync()
          return `${id} at ${minute} by ${who}${synced ? "" : " (not synced)"}`
        },
        async () => {
          const merging = pr.state === "open"
          const minute = arrive("p", null)
          state.timelines["o/r#7"]!.push(
            ...(merging
              ? [
                  { event: "merged", id: eventId++, who: "me", at: at(minute) },
                  { event: "closed", id: eventId++, who: "me", at: at(minute) },
                ]
              : [{ event: "reopened", id: eventId++, who: "bob", at: at(minute) }]),
          )
          pr.state = merging ? "closed" : "open"
          pr.merged = merging
          await sync()
          return `${merging ? "merged" : "reopened"} at ${minute}`
        },
        async () => {
          page = { rows: store.inboxRows(), through: newest() }
          return `view through ${page.through}`
        },
        async () => {
          const row = page.rows[0]
          if (!row) return "act: nothing to act on"
          const kind = pick(["done", "unsubscribe"] as const)
          const acted = inbox.act([shownOf(row)], kind)
          if (!acted.batch) return `${kind}: refused ${JSON.stringify(acted)}`
          acts.push({ batch: acted.batch, through: page.through })
          return `${kind} through ${page.through}`
        },
        async () => {
          const last = acts.at(-1)
          const undone = last && inbox.undo(last.batch)
          if (undone) acts.pop()
          return undone ? "undo" : "undo: nothing to undo"
        },
        async () => {
          const before = new Set(db.actions().map((a) => a.id))
          const through = Math.max(0, ...acts.map((a) => a.through))
          await vi.advanceTimersByTimeAsync(UNDO_MS + 1)
          await inbox.idle()
          acts.length = 0
          // A user's done covers only what the page had: each sighting of
          // its notification arrived by then
          for (const a of db.actions()) {
            if (before.has(a.id) || a.actor !== "user" || a.kind !== "done") continue
            const covered = db
              .sightings()
              .filter(
                (s) =>
                  s.notification_id === a.notification_id && s.updated_at <= a.updated_at,
              )
            expect(
              covered.filter((s) => s.id > through),
              `done ${a.id} covers sightings after ${through}`,
            ).toEqual([])
          }
          return "deadline"
        },
        async () => {
          const row = page.rows[0]
          if (!row) return "open: nothing to open"
          open(inbox, row)
          openedThrough = Math.max(openedThrough, page.through)
          return `open through ${page.through}`
        },
      ])()

    const check = () => {
      expect(store.check()).toEqual([])
      expect(unrecorded(state.writes, db), "requests without an action").toEqual([])
      // The unresolved sightings: those after their notification's last done
      const done = new Map<string, string>()
      for (const a of db.actions())
        if (a.kind === "done" && a.updated_at > (done.get(a.notification_id) ?? ""))
          done.set(a.notification_id, a.updated_at)
      const unresolved = db
        .sightings()
        .filter((s) => s.updated_at > (done.get(s.notification_id) ?? ""))
      const row = store.inboxRows()[0]
      expect(!!row, "in the inbox while a sighting is unresolved").toBe(
        unresolved.length > 0,
      )
      const after = unresolved.filter((s) => s.found !== "own" && s.id > openedThrough)
      if (row && openedThrough && after.length)
        expect(row.opened, `opened through ${openedThrough}, before ${after[0]!.id}`).toBe(
          false,
        )
    }

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      arrive("p", "bob")
      await sync()
      check()
      for (let i = 0; i < steps; i++) {
        log.push(await step())
        check()
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      throw new Error(
        `seed ${seed} failed after: ${log.join("; ")}\n${message}\nReplay it with SEED=${seed}`,
        { cause: e },
      )
    } finally {
      vi.useRealTimers()
      await inbox.close()
      db.close()
    }
  }

  test("keep the invariants for every seed", async () => {
    captureLog()
    const seeds = process.env.SEED
      ? [Number(process.env.SEED)]
      : Array.from({ length: 150 }, (_, i) => i + 1)
    for (const seed of seeds) await interleave(seed, 30)
  }, 120_000)
})
