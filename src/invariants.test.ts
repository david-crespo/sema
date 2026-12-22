// Drives the inbox through failed requests, closes mid-sync, and random
// interleavings of sightings, actions, and restarts, and checks the store's
// invariants (see Store.check) and what the user sees after each step.

import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, test, vi } from "vitest"
import { makeFakeGitHub, makeNotification } from "./fake-github.ts"
import type { FilterRule } from "./filters.ts"
import type { GitHubClient, Subject } from "./github.ts"
import { Inbox } from "./inbox.ts"
import { Store } from "./store.ts"
import { captureLog } from "./test-log.ts"
import {
  DIRECT_REASONS,
  type ThreadNotification,
  type ThreadRow,
  type TimelineEvent,
  type WorkflowRun,
} from "./types.ts"

// Sema reads filters.json in every sync. The interleavings' fake clock would
// run on during a real read, so that a sync took a random time.
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  stat: async (path: string) => statSync(path),
  readFile: async (path: string, encoding: "utf8") => readFileSync(path, encoding),
}))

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

interface Sighting {
  id: number
  thread_id: number
  notification_id: string
  updated_at: string
  polled_at: string
  reason: string
  found: string | null
}

/** What a test database has, read from its own connection */
function reader(path: string) {
  const db = new DatabaseSync(path, { readOnly: true })
  return {
    sightings: () =>
      db
        .prepare(
          `SELECT id, thread_id, notification_id, updated_at, polled_at, reason, found
           FROM sightings ORDER BY id`,
        )
        .all() as unknown as Sighting[],
    actions: () =>
      db
        .prepare(
          `SELECT a.id, a.thread_id, a.at, a.actor, a.kind, a.sighting_id, s.notification_id,
             s.updated_at, a.why ->> 'rule' AS rule
           FROM actions a JOIN sightings s ON s.id = a.sighting_id ORDER BY a.id`,
        )
        .all() as {
        id: number
        at: string
        thread_id: number
        actor: string
        kind: string
        sighting_id: number
        notification_id: string
        updated_at: string
        rule: string | null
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
  const POLL_MS = 60_000
  /** How many syncs a failed run's notification waits for its run */
  const RUN_TRIES = 3
  afterEach(() => vi.useRealTimers())

  /** What filters.json can have: a rule that needs the timeline and leaves
   *  what addresses the user, one that matches every thread without it, and
   *  one that keeps every thread from both */
  const BOBS = { id: "bobs", name: "bobs", itemActors: ["bob"], skipIfAddressed: true }
  const ALL = { id: "all", name: "all", repo: "o/r" }
  const KEEP = { id: "keep", name: "keep", repo: "o/r", keep: true }
  const FILTERS: FilterRule[][] = [[], [BOBS], [ALL], [BOBS, ALL, KEEP]]

  /** Timestamp `k` ten-second ticks past 2026-11-20T10:00Z */
  const tick = (k: number) =>
    new Date(Date.parse("2026-11-20T10:00:00.000Z") + k * 10_000).toISOString()

  /** Run `steps` random steps for `seed` on pull request 7, with two of its
   *  notifications, a failed run's notification on its branch, and one on
   *  main, and on pull request 9, whose only notification is a failed run's,
   *  so that GitHub lists nothing when it is merged or reopened, checking the
   *  invariants after each. Then check that quiet syncs store what GitHub
   *  lists, and that a filter that matches all of it marks it done. */
  async function interleave(seed: number, steps: number, lines: string[]) {
    const rand = random(seed)
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date"],
      now: Date.parse("2026-11-20T12:00:00.000Z"),
    })
    const path = dbPath()
    const { state, client } = makeFakeGitHub()
    state.pollSeconds = POLL_MS / 1000
    const pr = state.subjects["https://api.github.com/repos/o/r/pulls/7"]!
    pr.user = { login: "me" }
    const timeline: TimelineEvent[] = []
    state.timelines["o/r#7"] = timeline
    const pr9: Subject = { user: { login: "me" }, state: "open", head: { sha: "feed" } }
    state.subjects["https://api.github.com/repos/o/r/pulls/9"] = pr9
    const timeline9: TimelineEvent[] = []
    state.timelines["o/r#9"] = timeline9
    /** The time of the user's last close or merge of the pull request that
     *  the notification `id` is about, or "" */
    const lastClose = (id: string) =>
      (id === "f" ? timeline9 : timeline)
        .flatMap((e) =>
          ["closed", "merged"].includes(e.event) && e.who === "me" ? [e.at!] : [],
        )
        .sort()
        .at(-1) ?? ""
    state.runs["o/r"] = []

    // What GitHub lists now: each notification at its latest time, until it
    // is marked done
    const truth = new Map<string, ThreadNotification>()
    const ticks = new Map<string, number>()
    const publish = () => void (state.inbox = [...truth.values()])
    const fail = { subject: false, writes: false }
    const violations: string[] = []
    let store = new Store(path, "live")
    // When each held act is due to be sent, and whether a refresh is running:
    // the listings that may come sooner than GitHub's poll interval, since
    // sema lists the inbox before it sends an act, and when the user asks
    let sends: { batch: string; at: number }[] = []
    let refreshing = false
    // Whether the inbox restarted since the last listing, which it then
    // lists at once, as it doesn't keep GitHub's poll interval
    let restarted = false
    // Sends due with the last listing's that may list again, after an
    // incomplete sync, which a failed subject fetch makes
    let owed = 0
    let incomplete = false
    // How many times a notification has arrived, which is GitHub's
    // Last-Modified for the listing, and whether GitHub answers a listing
    // with If-Modified-Since at that as not modified, even when a
    // notification was marked done since
    let version = 0
    let notModified = rand() < 0.5
    // Notifications marked done on GitHub from elsewhere, which only the
    // user's own Done may send a request for
    const elsewhere = new Set<string>()
    // For each request GitHub accepted, in order, the newest sighting sema
    // had stored
    const accepted: number[] = []
    // The newest sighting sema had stored when the last sync that fetched a
    // timeline ended, or Infinity while it runs, and what that was at each
    // accepted request
    let fetchedThrough = -1
    let fetching = false
    const fresh: number[] = []
    // The user's last close of the pull request at each accepted request
    const closes: string[] = []
    // The rules filters.json had at each accepted request
    const inForce: FilterRule[][] = []
    const github: GitHubClient = {
      ...client,
      async getTimeline(repo, number) {
        fetching = true
        fetchedThrough = Infinity
        return client.getTimeline(repo, number)
      },
      async listInbox(since) {
        if (fetching) fetchedThrough = db.sightings().at(-1)?.id ?? 0
        fetching = false
        const due = sends.filter((s) => s.at <= Date.now())
        sends = sends.filter((s) => s.at > Date.now())
        const retry = owed > 0 && incomplete
        state.pollExempt = refreshing || restarted || due.length > 0 || retry
        restarted = false
        owed = due.length ? due.length - 1 : retry ? owed - 1 : 0
        incomplete = false
        state.unchanged = notModified && since === `${version}`
        const listing = await client.listInbox(since)
        return listing && { ...listing, lastModified: `${version}` }
      },
      async getSubject(url) {
        if (fail.subject) {
          incomplete = true
          throw new Error("GitHub 502 on a subject")
        }
        return client.getSubject(url)
      },
      async getPull(repo, number, etag) {
        if (fail.subject) throw new Error("GitHub 502 on a pull request")
        return client.getPull(repo, number, etag)
      },
      async write(op, id) {
        if (fail.writes && rand() < 0.5) throw new Error("GitHub 502 on a write")
        // A request covers what GitHub has, so sema must have it all
        const listed = truth.get(id)?.updatedAt
        const stored = store.notificationsAt().get(id)
        if (listed && (!stored || listed > stored))
          violations.push(`${op} ${id}, stored at ${stored}, while GitHub lists ${listed}`)
        const thread = db.sightings().find((s) => s.notification_id === id)?.thread_id
        if (elsewhere.has(id) && !acts.some((a) => a.thread === thread))
          violations.push(`${op} ${id}, which was marked done elsewhere, by a rule`)
        await client.write(op, id)
        accepted.push(db.sightings().at(-1)?.id ?? 0)
        fresh.push(fetchedThrough)
        inForce.push(filters)
        closes.push(lastClose(id))
        if (op === "done") {
          truth.delete(id)
          publish()
        }
      },
    }
    const filtersPath = join(dirname(path), "filters.json")
    let filters: FilterRule[] = []
    let saves = 0
    const saveFilters = (rules: FilterRule[]) => {
      filters = rules
      writeFileSync(filtersPath, JSON.stringify({ rules }))
      // Sema reads the file again when its time changes
      utimesSync(filtersPath, ++saves, saves)
    }
    // With a fine-grained token for o, so that sema could merge o/r#7
    const start = () =>
      new Inbox({
        store,
        github,
        filtersPath,
        undoMs: UNDO_MS,
        fineGrainedOwners: ["o"],
      })
    let inbox = start()
    const db = reader(path)
    const reasons: Record<string, string> = { p: "subscribed", q: "mention" }
    let eventId = 1
    let runId = 100
    /** The branch of each failed run's notification */
    const branches: Record<string, string> = { c: "fix", e: "main", f: "feat" }
    const notificationOf = (id: string, k: number) =>
      branches[id]
        ? checkSuite(id, tick(k), branches[id])
        : pull(id, tick(k), 7, reasons[id])
    /** A later listing of notification `id`, with a comment by `who` */
    const arrive = (id: string, who: string | null) => {
      const k = (ticks.get(id) ?? 0) + 1 + Math.floor(rand() * 3)
      ticks.set(id, k)
      truth.set(id, notificationOf(id, k))
      elsewhere.delete(id)
      version++
      publish()
      if (who)
        timeline.push({
          event: "commented",
          id: eventId++,
          who,
          at: tick(k),
          body: `Comment ${eventId}`,
        })
      // A failed run ends just before its notification, unless GitHub hasn't
      // listed it yet. On pull request 7's branch, it is for the pull request
      // by its number or only by its head commit.
      const branch = branches[id]
      if (branch && rand() < 0.8) {
        const ended = new Date(Date.parse(tick(k)) - 5000).toISOString()
        const pull = id === "f" ? 9 : id === "c" && rand() < 0.5 ? 7 : null
        const head = id === "f" ? "feed" : id === "c" ? "c0ffee" : "deadbeef"
        state.runs["o/r"] = [
          failedRun(runId++, ended, branch, head, pull),
          ...state.runs["o/r"]!,
        ]
      }
      return k
    }
    const advance = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms)
      await inbox.idle()
    }
    /** The page's view: its rows, and the newest sighting it has */
    let page = { rows: [] as { id: number; arrived: number }[], through: 0 }
    const newest = () => db.sightings().at(-1)?.id ?? 0
    /** Held acts, each with the newest sighting the page had */
    const acts: { batch: string; thread: number; through: number }[] = []
    /** The sighting each thread's page was last opened at */
    const opened = new Map<number, number>()
    const log: string[] = []

    const step = async () =>
      pick([
        async () => {
          const id = pick(["p", "q", "c", "e", "f"])
          const who = branches[id] ? null : pick(["me", "bob"])
          const k = arrive(id, who)
          return `${id} at ${k} by ${who}`
        },
        async () => {
          const bobs = timeline.filter((e) => e.event === "commented" && e.who === "bob")
          if (!bobs.length) return "edit: nothing to edit"
          const e = pick(bobs)
          e.body = `${e.body} (edited)`
          const id = pick(["p", "q"])
          return `edit ${e.id}, ${id} at ${arrive(id, null)}`
        },
        async () => {
          const merging = pr.state === "open"
          const k = arrive("p", null)
          timeline.push(
            ...(merging
              ? [
                  { event: "merged", id: eventId++, who: "me", at: tick(k) },
                  { event: "closed", id: eventId++, who: "me", at: tick(k) },
                ]
              : [{ event: "reopened", id: eventId++, who: "bob", at: tick(k) }]),
          )
          pr.state = merging ? "closed" : "open"
          pr.merged = merging
          return `${merging ? "merged" : "reopened"} at ${k}`
        },
        async () => {
          // Pull request 9 changes after every notification so far, and
          // GitHub lists nothing for it
          const merging = pr9.state === "open"
          const who = merging ? pick(["me", "bob"]) : "bob"
          const when = tick(Math.max(0, ...ticks.values()) + 1)
          const events = merging ? ["merged", "closed"] : ["reopened"]
          timeline9.push(
            ...events.map((event) => ({ event, id: eventId++, who, at: when })),
          )
          pr9.state = merging ? "closed" : "open"
          pr9.merged = merging
          return `9 ${events[0]} by ${who} at ${when}`
        },
        async () => {
          const id = pick([...truth.keys(), "none"])
          if (!truth.delete(id)) return "done elsewhere: nothing listed"
          elsewhere.add(id)
          publish()
          return `${id} done elsewhere`
        },
        async () => {
          const which = pick(["subject", "writes", "timeline", "runs", "listing"] as const)
          if (which === "listing") notModified = !notModified
          else if (which === "timeline")
            state.timelineError = state.timelineError ? null : new Error("GitHub 502")
          else if (which === "runs")
            state.runsError = state.runsError ? null : new Error("GitHub 403")
          else fail[which] = !fail[which]
          return which === "listing"
            ? "toggle listings not modified"
            : `toggle ${which} failures`
        },
        async () => {
          saveFilters(pick(FILTERS))
          return `filters [${filters.map((r) => r.id)}]`
        },
        async () => {
          const ms = Math.floor(rand() * 2 * POLL_MS)
          await inbox.view()
          await advance(ms)
          return `wait ${ms / 1000}s in view`
        },
        async () => {
          inbox.wake()
          await inbox.idle()
          return "wake"
        },
        async () => {
          refreshing = true
          await inbox.sync(true)
          refreshing = false
          await inbox.idle()
          return "refresh"
        },
        async () => {
          page = { rows: (await inbox.view()).rows, through: newest() }
          // A sync the view started ends before GitHub changes again, since
          // a done can't help covering what arrives during it
          await inbox.idle()
          return `view through ${page.through}`
        },
        async () => {
          if (!page.rows.length) return "act: nothing to act on"
          const row = pick(page.rows)
          const kind = pick(["done", "unsubscribe"] as const)
          const acted = inbox.act([{ id: row.id, arrived: row.arrived }], kind)
          if (!acted.batch) return `${kind}: refused ${JSON.stringify(acted)}`
          acts.push({ batch: acted.batch, thread: row.id, through: page.through })
          sends.push({ batch: acted.batch, at: Date.now() + UNDO_MS })
          return `${kind} ${row.id} through ${page.through}`
        },
        async () => {
          const last = acts.at(-1)
          const undone = last && inbox.undo(last.batch)
          if (undone) {
            acts.pop()
            sends = sends.filter((s) => s.batch !== last.batch)
          }
          return undone ? "undo" : "undo: nothing to undo"
        },
        async () => {
          const before = new Set(db.actions().map((a) => a.id))
          const through = Math.max(0, ...acts.map((a) => a.through))
          await advance(UNDO_MS + 1)
          acts.length = 0
          // A user's done covers only what the page had: each sighting of
          // its notification arrived by then, or found only the user's own
          // activity
          for (const a of db.actions()) {
            if (before.has(a.id) || a.actor !== "user" || a.kind !== "done") continue
            const covered = db
              .sightings()
              .filter(
                (s) =>
                  s.notification_id === a.notification_id && s.updated_at <= a.updated_at,
              )
            expect(
              covered.filter((s) => s.id > through && s.found !== "own"),
              `done ${a.id} covers sightings after ${through}`,
            ).toEqual([])
          }
          return "deadline"
        },
        async () => {
          await inbox.close()
          store = new Store(path, "live")
          inbox = start()
          // A restart drops the held acts
          acts.length = 0
          sends = []
          restarted = true
          return "restart"
        },
        async () => {
          if (!page.rows.length) return "open: nothing to open"
          const row = pick(page.rows)
          inbox.markSeen(row.id, row.arrived, [])
          opened.set(row.id, Math.max(opened.get(row.id) ?? 0, row.arrived))
          return `open ${row.id} at ${row.arrived}`
        },
      ])()

    /** Whether the sighting `s` newly addresses the user (see Store) */
    const addressed = (s: Sighting, all: readonly Sighting[]) => {
      if (s.reason === "ci_activity") return true
      const before = all
        .filter(
          (p) => p.notification_id === s.notification_id && p.updated_at < s.updated_at,
        )
        .sort((a, b) => (a.updated_at < b.updated_at ? -1 : 1))
        .at(-1)
      return DIRECT_REASONS.has(s.reason) && before?.reason !== s.reason
    }
    /** Whether the sighting `s` adds nothing (see Store) */
    const addsNothing = (s: Sighting, all: readonly Sighting[]) =>
      (s.found === "changed" || s.found === "same") && !addressed(s, all)
    /** The unresolved sightings: those after their notification's last done, by
     *  default of all the `actions`, that add something */
    const unresolvedOf = (all: readonly Sighting[], actions = db.actions()) => {
      const done = new Map<string, string>()
      for (const a of actions)
        if (a.kind === "done" && a.updated_at > (done.get(a.notification_id) ?? ""))
          done.set(a.notification_id, a.updated_at)
      return all.filter(
        (s) => s.updated_at > (done.get(s.notification_id) ?? "") && !addsNothing(s, all),
      )
    }
    const check = () => {
      expect(store.check()).toEqual([])
      if (violations.length)
        throw new Error(`a request for what sema didn't have: ${violations}`)
      if (state.pollViolations.length)
        throw new Error(`a listing too soon: ${state.pollViolations}`)
      expect(unrecorded(state.writes, db), "requests without an action").toEqual([])
      // Only the user merges or sets auto-merge, through the page, which this
      // test never does
      expect([...state.merges, ...state.autoMerges], "merge requests").toEqual([])
      const all = db.sightings()
      const unresolved = unresolvedOf(all)
      // The merged, own, and unsubscribed rules never act on a sighting that
      // newly addresses the user, nor a filter with skipIfAddressed on one
      // that addresses the user at all, except that the merged rule acts on a
      // failed run's from before the user's close: the newest unresolved one
      // of the thread when they decide, which is what sema had stored when it
      // sent the request, since nothing on the thread arrived after. A done is
      // sent when they decide, or resent with nothing arrived since.
      const actions = db.actions()
      expect(actions.length, "an action for each accepted request").toBe(accepted.length)
      for (const [i, a] of actions.entries()) {
        if (a.actor === "filter") {
          const rules = inForce[i]!
          if (rules.includes(KEEP) || !rules.some((r) => r.id === a.rule))
            throw new Error(
              `filter ${a.rule} marked thread ${a.thread_id} done while filters.json had [${rules.map((r) => r.id)}]`,
            )
        }
        if (a.actor === "user") continue
        const bound = accepted[i]!
        const thread = all.filter((s) => s.thread_id === a.thread_id)
        const earlier = actions.slice(0, i).filter((b) => b.thread_id === a.thread_id)
        const left = unresolvedOf(all, earlier)
          .filter((s) => s.thread_id === a.thread_id && s.id <= bound)
          .sort((x, y) => x.updated_at.localeCompare(y.updated_at) || x.id - y.id)
        // Only the merged rule clears more than the sighting it judged
        if (a.actor !== "merged" && left.length > 1)
          throw new Error(
            `${a.actor} marked thread ${a.thread_id} done with sightings ${left.map((s) => s.id)} unresolved`,
          )
        // This filter needs no timeline and marks done what addresses the user
        if (a.rule === ALL.id) continue
        const resent = earlier.some(
          (b) =>
            b.actor === a.actor &&
            b.rule === a.rule &&
            !thread.some((s) => s.id > accepted[actions.indexOf(b)]! && s.id <= bound),
        )
        if (resent) continue
        // A rule decides from a timeline fetched in the same sync, and its
        // done is sent then, or later with nothing arrived since but the
        // user's own activity
        const since = thread.filter(
          (s) => s.id > fresh[i]! && s.id <= bound && s.found !== "own",
        )
        if (since.length)
          throw new Error(
            `${a.actor} marked thread ${a.thread_id} done with no timeline fetched since sighting ${since[0]!.id} arrived`,
          )
        const judged = left.at(-1)
        const seenRun =
          a.actor === "merged" &&
          judged?.reason === "ci_activity" &&
          judged.updated_at < closes[i]!
        const addresses =
          judged &&
          (a.actor === "filter"
            ? DIRECT_REASONS.has(judged.reason)
            : addressed(judged, all) && !seenRun)
        if (addresses)
          throw new Error(
            `${a.actor} marked thread ${a.thread_id} done at ${judged.notification_id}'s ${judged.updated_at}, which addresses the user`,
          )
      }
      const rows = new Map(store.inboxRows().map((r) => [r.id, r]))
      for (const thread of new Set(all.map((s) => s.thread_id))) {
        const left = unresolved.filter((s) => s.thread_id === thread)
        const row = rows.get(thread)
        expect(!!row, `thread ${thread} in the inbox while a sighting is unresolved`).toBe(
          left.length > 0,
        )
        const at = opened.get(thread) ?? 0
        const after = left.filter((s) => s.found !== "own" && s.id > at)
        if (row && at && after.length)
          expect(
            row.opened,
            `thread ${thread} opened at ${at}, before ${after[0]!.id}`,
          ).toBe(false)
      }
    }
    /** Sync a few times with a page in view, as quiet time passes */
    const quiet = async (syncs: number) => {
      for (let i = 0; i < syncs; i++) {
        await inbox.view()
        await advance(POLL_MS + 1)
        check()
      }
    }
    /** The notifications GitHub lists that sema hasn't stored as listed */
    const unstored = (only: (n: ThreadNotification) => boolean = () => true) => {
      const stored = store.notificationsAt()
      return [...truth.values()]
        .filter((n) => only(n) && stored.get(n.id) !== n.updatedAt)
        .map((n) => `${n.id} at ${n.updatedAt}`)
    }

    try {
      arrive("p", "bob")
      await inbox.view()
      await inbox.idle()
      check()
      for (let i = 0; i < steps; i++) {
        log.push(await step())
        check()
      }
      // While runs can't be listed, a failed run's notification has a thread
      // of its own after RUN_TRIES syncs
      Object.assign(fail, { subject: false, writes: false })
      state.timelineError = null
      state.runsError = new Error("GitHub 403")
      await quiet(RUN_TRIES + 1)
      expect(
        unstored((n) => n.subject.kind === "CheckSuite"),
        "failed runs not stored",
      ).toEqual([])
      // With nothing failing, every notification is stored, or the view says
      // why not
      state.runsError = null
      await quiet(RUN_TRIES + 1)
      const { error } = await inbox.view()
      if (!error) expect(unstored(), "notifications not stored").toEqual([])

      // A filter that matches every thread then leaves only those with more
      // than one unresolved sighting, or with a notification marked done
      // elsewhere. The refresh makes up for timeline fetches that sema gave
      // up on.
      saveFilters([ALL])
      notModified = false
      refreshing = true
      await inbox.sync(true)
      refreshing = false
      await quiet(2)
      const all = db.sightings()
      const left = unresolvedOf(all)
      const kept = store.inboxRows().filter(({ id }) => {
        const elsewhere = all.some(
          (s) => s.thread_id === id && !truth.has(s.notification_id),
        )
        return !elsewhere && left.filter((s) => s.thread_id === id).length === 1
      })
      expect(
        kept.map((r) => r.id),
        "threads that the filter should have marked done",
      ).toEqual([])
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      // A replay shows sema's log too
      const replay = process.env.SEED ? `\n${lines.join("\n")}` : ""
      throw new Error(
        `seed ${seed} failed after: ${log.join("; ")}\n${message}\nReplay it with SEED=${seed}${replay}`,
        { cause: e },
      )
    } finally {
      vi.useRealTimers()
      await inbox.close()
      db.close()
    }
  }

  test("keep the invariants for every seed", async () => {
    const lines = captureLog()
    const seeds = process.env.SEED
      ? [Number(process.env.SEED)]
      : Array.from({ length: 250 }, (_, i) => i + 1)
    for (const seed of seeds) await interleave(seed, 40, lines)
  }, 120_000)
})
