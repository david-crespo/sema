// Fuzzes Inbox against failed requests, mid-sync closes, and random interleavings
// of sightings, actions, and restarts. Verifies Store.check() and protocol
// invariants after every step.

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

// Make filters.json reads synchronous so fake timers in interleaving tests stay
// deterministic.
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  stat: async (path: string) => statSync(path),
  readFile: async (path: string, encoding: "utf8") => readFileSync(path, encoding),
}))

/** Timestamp `minute` minutes and `second` seconds past 2026-11-20T10:00Z */
const at = (minute: number, second = 0) =>
  `2026-11-20T10:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`

/** Notification for PR `number` in `o/r`, judged from its timeline. */
const pull = (id: string, when: string, number = 7, reason = "subscribed") => {
  const n = makeNotification(id, when, reason, "o/r", number)
  return { ...n, subject: { ...n.subject, latestCommentUrl: null } }
}

/** Notification for a failed CI run on `branch` ending at `when`. */
const checkSuite = (id: string, when: string, branch: string): ThreadNotification => ({
  ...makeNotification(id, when, "ci_activity"),
  subject: {
    title: `CI workflow run failed for ${branch} branch`,
    kind: "CheckSuite",
    url: null,
    latestCommentUrl: null,
  },
})

/** Failed CI workflow run on `branch` at `headSha` ending at `when`. */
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

/** Wraps `client` to call `before(n, method)` (1-indexed) before each request; throwing fails the request. */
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

/** Thread reference passed to `inbox.act` from a visible row. */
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

/** Read-only SQLite handle for inspecting sightings and actions in a test DB. */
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

/** Accepted GitHub writes (`"kind notification"`) that do not have a matching stored action. */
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
  /** Seeds PR 7 in the inbox, then runs a second sync that exercises merging PR 7,
   *  a failed run matched to PR 7 by number, a new PR 8, and a failed run matched to
   *  PR 8 by head SHA. Invokes `during(n, inbox)` before each request in the second
   *  sync and returns the resulting state and request count. */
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

  /** Marks every remaining inbox thread done and verifies the inbox empties with no
   *  unrecorded GitHub writes. Restricts GitHub's listing to sightings already stored,
   *  simulating unstored ones having been marked done elsewhere. */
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
      expect(inbox.act(shownOf(row), "done")).toHaveProperty("undoId")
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

/** Deterministic PRNG (mulberry32) for `seed`. */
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
  /** Syncs a failed-run notification waits for its workflow run before becoming standalone. */
  const RUN_TRIES = 3
  afterEach(() => vi.useRealTimers())

  // Filter fixtures for filters.json: timeline-based (skipping addressed threads),
  // match-all without timeline, and a keep rule that overrides both.
  const BOBS = { id: "bobs", name: "bobs", itemActors: ["bob"], skipIfAddressed: true }
  const ALL = { id: "all", name: "all", repo: "o/r" }
  const KEEP = { id: "keep", name: "keep", repo: "o/r", keep: true }
  const FILTERS: FilterRule[][] = [[], [BOBS], [ALL], [BOBS, ALL, KEEP]]

  /** Timestamp `k` ten-second ticks past 2026-11-20T10:00Z */
  const tick = (k: number) =>
    new Date(Date.parse("2026-11-20T10:00:00.000Z") + k * 10_000).toISOString()

  /** Runs `steps` seeded random operations across PR 7 (two notifications plus a
   *  failed-run notification), a standalone failed run on `main`, and PR 9 (tracked
   *  only via failed runs). Checks all invariants after each step, then verifies quiet
   *  syncs converge and a match-all filter clears eligible threads. */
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
    /** Timestamp of the user's last close or merge on the PR for notification `id`, or `""`. */
    const lastClose = (id: string) =>
      (id === "f" ? timeline9 : timeline)
        .flatMap((e) =>
          ["closed", "merged"].includes(e.event) && e.who === "me" ? [e.at!] : [],
        )
        .sort()
        .at(-1) ?? ""
    state.runs["o/r"] = []

    // Current GitHub notification list (each notification at its latest timestamp until marked done).
    const truth = new Map<string, ThreadNotification>()
    const ticks = new Map<string, number>()
    const publish = () => void (state.inbox = [...truth.values()])
    const fail = { subject: false, writes: false }
    const violations: string[] = []
    let store = new Store(path, "live")
    // Track due actions and manual refreshes, which are exempt from GitHub's poll interval.
    let sends: { undoId: string; at: number }[] = []
    let refreshing = false
    // Restarts don't persist the poll interval, so the first listing after a restart is exempt.
    let restarted = false
    // Extra poll-exempt listings allowed when a failed subject fetch forces a retry for co-due actions.
    let owed = 0
    let incomplete = false
    // Monotonic Last-Modified token and toggle for simulating 304 responses even after external dones.
    let version = 0
    let notModified = rand() < 0.5
    // Notifications marked done outside sema; automatic rules must not send writes for these.
    const elsewhere = new Set<string>()
    // Newest stored sighting ID at the moment each GitHub write was accepted.
    const accepted: number[] = []
    // Newest sighting ID covered by the last timeline fetch (Infinity while in flight), recorded per accepted write.
    let fetchedThrough = -1
    let fetching = false
    const fresh: number[] = []
    // User's last close/merge timestamp on the PR at each accepted write.
    const closes: string[] = []
    // Active filters.json rules at each accepted write.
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
        // Never send a write for a notification newer than what is stored.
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
      // Bump mtime so Inbox reloads filters.json.
      utimesSync(filtersPath, ++saves, saves)
    }
    // Enable fine-grained token for owner "o" to ensure background syncs never send merges.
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
    /** Branch name for each failed-run notification ID. */
    const branches: Record<string, string> = { c: "fix", e: "main", f: "feat" }
    const notificationOf = (id: string, k: number) =>
      branches[id]
        ? checkSuite(id, tick(k), branches[id])
        : pull(id, tick(k), 7, reasons[id])
    /** Advances notification `id` to a new timestamp, optionally adding a comment by `who`. */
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
      // Usually record a completed run ending 5s before the CheckSuite notification.
      // For PR 7's branch, randomly match by PR number or only by head SHA.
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
    /** Last rendered inbox view and the newest sighting ID stored when it was fetched. */
    let page = { rows: [] as { id: number; arrived: number }[], through: 0 }
    const newest = () => db.sightings().at(-1)?.id ?? 0
    /** User actions that sema may still send, with the time they are due, the sighting bound
     *  shown on the page, and the number of stored actions before them. */
    let acts: {
      undoId: string
      thread: number
      due: number
      through: number
      after: number
    }[] = []
    /** Newest sighting ID at which each thread was opened. */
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
          // Mutate PR 9 without emitting a GitHub notification (run-only PR check).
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
          // Let any sync triggered by view() finish before further GitHub changes.
          await inbox.idle()
          return `view through ${page.through}`
        },
        async () => {
          if (!page.rows.length) return "act: nothing to act on"
          const row = pick(page.rows)
          const kind = pick(["done", "unsubscribe"] as const)
          const acted = inbox.act({ id: row.id, arrived: row.arrived }, kind)
          if (!acted || acted === "stale")
            return `${kind}: refused ${JSON.stringify(acted)}`
          const due = Date.now() + UNDO_MS
          acts.push({
            undoId: acted.undoId,
            thread: row.id,
            due,
            through: page.through,
            after: db.actions().length,
          })
          sends.push({ undoId: acted.undoId, at: due })
          return `${kind} ${row.id} through ${page.through}`
        },
        async () => {
          const last = acts.at(-1)
          const undone = last && inbox.undo(last.undoId)
          if (undone) {
            acts.pop()
            sends = sends.filter((s) => s.undoId !== last.undoId)
          }
          return undone ? "undo" : "undo: nothing to undo"
        },
        async () => {
          await advance(UNDO_MS + 1)
          return "deadline"
        },
        async () => {
          await inbox.close()
          store = new Store(path, "live")
          inbox = start()
          // A restart drops the held acts
          acts = []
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
    /** Sightings after their notification's last done in `actions` that add something. */
    const unresolvedOf = (all: readonly Sighting[], actions = db.actions()) => {
      const done = new Map<string, string>()
      for (const a of actions)
        if (a.kind === "done" && a.updated_at > (done.get(a.notification_id) ?? ""))
          done.set(a.notification_id, a.updated_at)
      return all.filter(
        (s) => s.updated_at > (done.get(s.notification_id) ?? "") && !addsNothing(s, all),
      )
    }
    /** Number of stored actions that check() has seen. */
    let checked = 0
    const check = async () => {
      expect(store.check()).toEqual([])
      if (violations.length)
        throw new Error(`a request for what sema didn't have: ${violations}`)
      if (state.pollViolations.length)
        throw new Error(`a listing too soon: ${state.pollViolations}`)
      expect(unrecorded(state.writes, db), "requests without an action").toEqual([])
      // Syncs and rules must never issue merge or auto-merge requests.
      expect([...state.merges, ...state.autoMerges], "merge requests").toEqual([])
      const all = db.sightings()
      const unresolved = unresolvedOf(all)
      // Audit every accepted write against rule invariants: active filters, single
      // unresolved sighting (except merged), fresh timeline, and no clearing of
      // sightings that address the user (except failed runs from before the user's close).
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
        if (a.actor === "user") {
          if (i < checked || a.kind !== "done") continue
          // It must only cover sightings already shown on the page, or ones that are own-only
          // or add nothing.
          const through = Math.max(
            0,
            ...acts.flatMap((b) => (b.thread === a.thread_id ? [b.through] : [])),
          )
          const covered = all.filter(
            (s) => s.notification_id === a.notification_id && s.updated_at <= a.updated_at,
          )
          expect(
            covered.filter(
              (s) => s.id > through && s.found !== "own" && !addsNothing(s, all),
            ),
            `done ${a.id} covers sightings after ${through}`,
          ).toEqual([])
          continue
        }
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
        // ALL needs no timeline and intentionally matches addressed threads.
        if (a.rule === ALL.id) continue
        // Rule writes require a timeline fetched since the last sighting arrived, or for
        // the merged rule, the last non-own one.
        const since = thread.filter(
          (s) =>
            s.id > fresh[i]! &&
            s.id <= bound &&
            !(a.actor === "merged" && s.found === "own"),
        )
        if (since.length)
          throw new Error(
            `${a.actor} marked thread ${a.thread_id} done with no timeline fetched since sighting ${since[0]!.id} arrived`,
          )
        // One decision can send several requests, and only the first still has the sighting
        // it judged unresolved.
        const resent = earlier.some(
          (b) =>
            b.actor === a.actor &&
            b.rule === a.rule &&
            !thread.some(
              (s) =>
                s.id > accepted[actions.indexOf(b)]! &&
                s.id <= bound &&
                !(a.actor === "merged" && addsNothing(s, all)),
            ),
        )
        if (resent) continue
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
      checked = actions.length
      // Once due, an action is sent or dropped, unless a sighting is yet to be judged. Until
      // then, the page hides the thread.
      const shown = new Set((await inbox.view(null, true)).rows.map((r) => r.id))
      acts = acts.filter(
        (b) =>
          b.due > Date.now() ||
          (!shown.has(b.thread) &&
            !actions
              .slice(b.after)
              .some((a) => a.actor === "user" && a.thread_id === b.thread)),
      )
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
    /** Runs `syncs` quiet poll cycles with a page in view and checks invariants after each. */
    const quiet = async (syncs: number) => {
      for (let i = 0; i < syncs; i++) {
        await inbox.view()
        await advance(POLL_MS + 1)
        await check()
      }
    }
    /** Listed GitHub notifications not yet stored at their current `updatedAt`. */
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
      await check()
      for (let i = 0; i < steps; i++) {
        log.push(await step())
        await check()
      }
      // Even when workflow runs return 403, failed-run notifications become standalone threads after RUN_TRIES syncs.
      Object.assign(fail, { subject: false, writes: false })
      state.timelineError = null
      state.runsError = new Error("GitHub 403")
      await quiet(RUN_TRIES + 1)
      expect(
        unstored((n) => n.subject.kind === "CheckSuite"),
        "failed runs not stored",
      ).toEqual([])
      // With no active errors, quiet syncs store every listed notification (or surface a view error).
      state.runsError = null
      await quiet(RUN_TRIES + 1)
      const { error } = await inbox.view()
      if (!error) expect(unstored(), "notifications not stored").toEqual([])

      // Enabling the match-all filter clears every eligible single-sighting thread
      // that was not marked done elsewhere. Force a refresh to recover any abandoned
      // timeline fetches.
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
      // Include captured logs when replaying a specific seed.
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

  test("holds all invariants across seeded interleavings", async () => {
    const lines = captureLog()
    const seeds = process.env.SEED
      ? [Number(process.env.SEED)]
      : Array.from({ length: 250 }, (_, i) => i + 1)
    for (const seed of seeds) await interleave(seed, 40, lines)
  }, 120_000)
})
