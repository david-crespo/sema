// Runs sema's real sync loop, rules, and SQLite store (Inbox and Store) through many short
// histories, and checks what they do. Only GitHub and the clock are fake.
//
// Each history is a list of steps: things that happen on GitHub, faults, and what the user
// does in sema. The expected answers are in World. They are a second, much simpler statement
// of the rules in docs/rules.md, written without sema's code, since a mistake in a rule can't
// be found by comparing the rule with itself. World only checks sema and never decides
// anything for it:
// - #refusal, as sema sends each request: may it send this one, given what it had read by
//   then? A wrong request counts even if GitHub refuses it.
// - outcome, after a few healthy syncs: should the inbox show the thread?
//
// HISTORY="ci close refuse2 restart" replays one history with sema's log.
// DEPTH=3 takes every start up to that many steps further, and SHARD=1/8 runs an eighth.
// WALKS=5000 sets the number of longer random histories.

import { mkdtempDisposableSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { expect, test, vi } from "vitest"
import { HEAD_SHA, PR_URL, makeFakeGitHub, makeNotification } from "./fake-github.ts"
import type { GitHubClient } from "./github.ts"
import { Inbox, POLL_MS } from "./inbox.ts"
import { Store } from "./store.ts"
import { captureLog } from "./test-log.ts"
import type { ThreadNotification, TimelineEvent } from "./types.ts"

const STEPS = [
  // On GitHub. The pull request's notification is "pr", and each failed run has its own.
  "close", // by the user
  "quietClose", // a close that the listing doesn't show yet
  "ownReopen",
  "reopen", // by bob, as are the comments and the label
  "comment",
  "mention",
  "edit", // bob adds a mention to an old comment, which isn't in the timeline
  "quiet", // a comment that the listing doesn't show yet
  "bump", // the notification's time changes, with no news but anything quiet
  "label", // never changes the notification's time
  "own", // a comment by the user
  "push", // by bob, of a commit from before the pull request
  "ownPush",
  "ci",
  "elsewhere", // the user marks the pull request's notification done on GitHub
  // In sema
  "press", // the user presses Done, which is sent 15 seconds later
  "restart",
  // Each of these is one poll interval
  "sync",
  "refuse1", // GitHub refuses the first request
  "refuse2",
  "lost1", // GitHub accepts the first request, but the response is lost
  "noTimeline",
  "race", // bob comments while the first request is on its way
] as const
type Step = (typeof STEPS)[number]

/** One change to a notification's time on GitHub. */
interface Bump {
  id: string
  at: string
  /** Whose activity it brought, or null if there was nothing new. */
  by: "me" | "bob" | null
  /** What happened, or null for a failed run, an edit, or nothing. */
  event: TimelineEvent | null
  /** The time of the listing that first had it. */
  listed?: string
  /** Whether sema may not have stored this at once. It waits to judge an update when it had
   *  already read what happened. */
  late?: boolean
  /** Whether a timeline was missing, so that sema can't tell what this brought. */
  blind?: boolean
}

/** When it happened on GitHub. A commit's own date is when it was written. */
const timeOf = (b: Bump) => (b.event?.event === "committed" ? b.at : (b.event?.at ?? b.at))

/** The user's last close, unless someone else did anything at or after it. */
function ownClose(events: readonly TimelineEvent[]): string | null {
  const last = events.findLast((e) => e.event === "closed" || e.event === "reopened")
  if (last?.event !== "closed") return null
  return events.some((e) => e.who !== "me" && e.at! >= last.at!) ? null : last.at
}

/** The fake GitHub that sema talks to, and the expected answers for what sema does. */
class World {
  problems: string[] = []
  requests = 0
  #fake = makeFakeGitHub()
  #events: TimelineEvent[] = []
  #bumps: Bump[] = []
  /** Activity that the listing doesn't show yet: bob's comment, or else the user's close. */
  #quiet: TimelineEvent | null = null
  /** What GitHub lists now. */
  #listing = new Map<string, ThreadNotification>()
  #version = 1
  /** Newest time sema was given for each notification, and what the latest listing had. */
  #known = new Map<string, string>()
  #listed: ReadonlyMap<string, ThreadNotification> = new Map()
  /** The time of the listing that first said the user was mentioned. */
  #mentioned: string | null = null
  /** The timeline sema read since its latest listing. */
  #timeline: readonly TimelineEvent[] | null = null
  /** The last timeline that sema read, which its page shows. */
  #read: ReadonlySet<TimelineEvent> = new Set()
  /** When sema last read the timeline. */
  #readAt = ""
  /** Whether sema's last try to read the timeline failed. */
  #blind = false
  /** The time that each notification's last accepted Done covers. */
  #done = new Map<string, string>()
  /** The timeline that Done was based on. */
  #doneRead: ReadonlySet<TimelineEvent> = new Set()
  /** The user's last Done and the times sema knew when they pressed it. */
  #press: {
    due: number
    shown: ReadonlyMap<string, string>
    read: ReadonlySet<TimelineEvent>
    failed: boolean
  } | null = null
  fault: Step | null = null
  /** Requests since the fault was set. */
  #sent = 0
  #nextId = 1
  /** Who pushed each commit, which has only a Git author name. */
  #pushers = new Map<TimelineEvent, "me" | "bob">()
  #whose = (e: TimelineEvent) => this.#pushers.get(e) ?? (e.who as "me" | "bob")

  readonly github: GitHubClient = {
    ...this.#fake.client,
    listInbox: async (since) => {
      this.#timeline = null
      const lastModified = String(this.#version)
      if (since === lastModified) return null
      const threads = [...this.#listing.values()].map((n) => ({ ...n }))
      this.#listed = new Map(threads.map((n) => [n.id, n]))
      for (const n of threads) {
        this.#known.set(n.id, n.updatedAt)
        if (n.reason === "mention") this.#mentioned ??= n.updatedAt
        for (const b of this.#bumps) {
          if (b.id !== n.id || b.listed) continue
          b.listed = n.updatedAt
          b.late = b.id === "pr" && timeOf(b) <= this.#readAt
          b.blind = this.#blind
          // sema counts what bob did as read on GitHub once the user has closed the pull
          // request or commented after it, or two minutes after it if it has text. That
          // doesn't go for a push.
          const own = this.#events.findLast((e) => e.who === "me" && e.event !== "reopened")
          const margin = b.event?.event === "commented" ? 120_000 : 0
          if (
            own &&
            b.event &&
            b.event.event !== "committed" &&
            Date.parse(own.at!) - margin > Date.parse(b.event.at!)
          )
            b.by = "me"
        }
      }
      // sema drops a Done that is due when there is something new, rather than keep it.
      const p = this.#press
      if (p && Date.now() >= p.due && !this.#pressed()) p.failed = true
      return { threads, lastModified, pollSeconds: POLL_MS / 1000 }
    },
    getTimeline: async () => {
      if (this.fault === "noTimeline") {
        this.#blind = true
        for (const b of this.#bumps)
          if (b.listed && b.listed === this.#listed.get(b.id)?.updatedAt) b.blind = true
        throw new Error("no timeline")
      }
      this.#blind = false
      this.#timeline = [...this.#events]
      this.#read = new Set(this.#events)
      this.#readAt = new Date().toISOString()
      return [...this.#events]
    },
    write: async (kind, id) => {
      this.requests++
      this.#sent++
      const problem = this.#refusal(id)
      if (problem) this.problems.push(`${kind} ${id}: ${problem}`)
      const first = this.#sent === 1
      if (
        (this.fault === "refuse1" && first) ||
        (this.fault === "refuse2" && this.#sent === 2)
      ) {
        if (this.#press) this.#press.failed = true
        throw new Error("refused")
      }
      if (this.fault === "race" && first) {
        vi.setSystemTime(Date.now() + 1000)
        this.happen("comment")
      }
      const at = this.#known.get(id) ?? ""
      // Assumes that a Done doesn't cover an update that GitHub got after sema's listing.
      if (this.#listing.get(id)?.updatedAt === at) this.#listing.delete(id)
      if (this.fault === "lost1" && first) {
        if (this.#press) this.#press.failed = true
        throw new Error("socket hang up")
      }
      this.#done.set(id, at)
      this.#doneRead = this.#pressed()
        ? new Set([
            ...this.#press!.read,
            ...[...this.#read].filter((e) => this.#whose(e) === "me"),
          ])
        : this.#read
      // The user's Done is finished, so later requests aren't covered by it.
      if (!this.#left(this.#known).length) this.#press = null
    },
  }

  constructor() {
    const { state } = this.#fake
    state.subjects[PR_URL]!.state = "open"
    state.runs["o/r"] = []
    state.pushes["o/r#7"] = []
  }

  /** Bumps with news, up to what `known` has, that no accepted Done covers. */
  #left(known?: ReadonlyMap<string, string>): Bump[] {
    return this.#bumps.filter(
      (b) =>
        b.by &&
        b.at > (this.#done.get(b.id) ?? "") &&
        (!known || b.at <= (known.get(b.id) ?? "")),
    )
  }

  /** Whether the user's Done is due and still covers all that sema knows of. */
  #pressed(): boolean {
    const p = this.#press
    return (
      !!p &&
      !p.failed &&
      Date.now() >= p.due &&
      this.#left(this.#known).every(
        (b) =>
          b.by === "me" ||
          b.at <= (p.shown.get(b.id) ?? "") ||
          (!!b.event && p.read.has(b.event)) ||
          // Known gap: without a stored timeline, sema can take an update for the user's own
          // when there was also a comment from before the previous update.
          !!b.blind,
      )
    )
  }

  /** Why the merged rule may not clear `left`, given these events. */
  #notMerged(
    events: readonly TimelineEvent[] | null,
    left: readonly Bump[],
  ): string | null {
    if (!events) return "no timeline read in this sync"
    const close = ownClose(events)
    if (!close) return "not closed by the user, or someone acted since"
    if (left.some((b) => b.by === "bob" && timeOf(b) > close)) return "news since the close"
    if (left.some((b) => b.listed === this.#mentioned && b.listed! >= close && !b.blind))
      return "a new mention since the close"
    // sema may never have stored an update that was gone before it was judged.
    if (left.some((b) => !b.late && !this.#listed.has(b.id))) return "done elsewhere"
    return null
  }

  /** Why sema may not mark `id` done now, or null if it may. */
  #refusal(id: string): string | null {
    const at = this.#known.get(id)
    if (!at) return "never listed"
    if ((this.#done.get(id) ?? "") >= at) return "already done"
    if (this.#pressed()) return null
    return this.#notMerged(this.#timeline, this.#left(this.#known))
  }

  /** What's wrong with whether the inbox shows the thread, once everything has settled. */
  outcome(shown: boolean): string | null {
    // sema can't know yet, unless it checks the pull request itself for want of a notification.
    const left = this.#left(this.#known)
    const checks = left.length > 0 && left.every((b) => b.id !== "pr")
    if (this.#quiet && this.#known.has("pr") && !(checks && this.#quiet.event === "closed"))
      return null
    // Known gap: when GitHub never lists a reopen, sema reads the timeline only when a poll
    // finds a new state or head, so it can miss a reopen and close in between.
    if (
      this.#events.some(
        (e) =>
          e.event === "reopened" && !this.#bumps.some((b) => b.event === e && b.listed),
      )
    )
      return null
    if (shown && !left.length)
      return this.#bumps.some((b) => b.blind) ? null : "shown with nothing left"
    // The rule leaves a new mention, even one from before the close, and a thread with any
    // notification marked done elsewhere, even one with no news.
    const leaves =
      left.some((b) => b.listed === this.#mentioned) ||
      [...this.#known].some(
        ([id, at]) => at > (this.#done.get(id) ?? "") && !this.#listed.has(id),
      )
    if (shown && !leaves && !this.#notMerged(this.#events, left))
      return "the merged rule left the thread"
    // sema had already read these events when it sent Done, so the listing catching up may
    // count as nothing new.
    const seen = (b: Bump) => !!b.event && this.#doneRead.has(b.event)
    // An update that was gone before sema stored it leaves nothing to show.
    const missed = (b: Bump) => !!b.late && !this.#listed.has(b.id)
    if (!shown && !left.every((b) => seen(b) || missed(b)))
      return `hidden with ${left.map((b) => b.id)} left`
    const p = this.#press
    if (
      shown &&
      p &&
      !p.failed &&
      !this.#bumps.some((b) => b.blind) &&
      this.#events.every((e) => this.#whose(e) === "me" || p.read.has(e)) &&
      left.every((b) => b.at <= (p.shown.get(b.id) ?? "")) &&
      left.every((b) => this.#listed.has(b.id)) &&
      // An update that turns out to be a new mention cancels Done.
      !left.some((b) => b.late && b.listed === this.#mentioned)
    )
      return "Done was pressed, and nothing came of it"
    return null
  }

  pressDone(undoMs: number) {
    this.#press = {
      due: Date.now() + undoMs,
      shown: new Map(this.#known),
      read: this.#read,
      failed: false,
    }
  }

  /** A restart drops what the user pressed and wasn't sent. It may also cut off a sync before
   *  sema stores what it was given. */
  restart() {
    this.#press = null
    for (const b of this.#bumps)
      if (b.listed && b.listed === this.#listed.get(b.id)?.updatedAt) b.late = true
  }

  begin(fault: Step | null) {
    this.fault = fault
    this.#sent = 0
  }

  #bump(id: string, by: Bump["by"], n: ThreadNotification, event: Bump["event"] = null) {
    this.#bumps.push({ id, at: n.updatedAt, by, event })
    this.#listing.set(id, n)
    this.#version++
  }

  #event(who: "me" | "bob", event: string, body?: string) {
    this.#events.push({
      event,
      id: this.#nextId++,
      who,
      at: new Date().toISOString(),
      body,
    })
  }

  #latestComment: string | null = null
  #reason = "subscribed"
  #bumpPull(by: Bump["by"]) {
    const n = makeNotification("pr", new Date().toISOString(), this.#reason)
    n.subject.latestCommentUrl = this.#latestComment
    const event =
      by === "bob" ? this.#events.at(-1)! : (this.#quiet ?? (by && this.#events.at(-1)!))
    this.#bump("pr", event ? this.#whose(event) : by, n, event)
    this.#quiet = null
  }

  #comment(who: "me" | "bob", body: string) {
    this.#latestComment = `https://api.github.com/repos/o/r/issues/comments/${this.#nextId}`
    this.#fake.state.subjects[this.#latestComment] = { body, user: { login: who } }
    this.#event(who, "commented", body)
  }

  get #open() {
    return this.#fake.state.subjects[PR_URL]!.state === "open"
  }

  /** Make `step` happen on GitHub. Returns false if it can't. */
  happen(step: Step): boolean {
    const { state } = this.#fake
    const now = new Date().toISOString()
    switch (step) {
      case "close":
      case "ownReopen":
      case "reopen": {
        if (this.#open !== (step === "close")) return false
        state.subjects[PR_URL]!.state = this.#open ? "closed" : "open"
        const who = step === "reopen" ? "bob" : "me"
        this.#event(who, step === "close" ? "closed" : "reopened")
        this.#bumpPull(who)
        return true
      }
      case "comment":
      case "own":
        this.#comment(step === "own" ? "me" : "bob", "text")
        this.#bumpPull(step === "own" ? "me" : "bob")
        return true
      case "push":
      case "ownPush": {
        if (!this.#open) return false
        const subject = state.subjects[PR_URL]!
        const before = subject.head?.sha ?? HEAD_SHA
        const after = String(this.#nextId++).padStart(40, "0")
        const who = step === "push" ? "bob" : "me"
        subject.head = { sha: after }
        const push = { who, at: now, forced: false, before, after }
        state.pushes["o/r#7"] = [...state.pushes["o/r#7"]!, push]
        const commit: TimelineEvent = {
          event: "committed",
          sha: after,
          who: "Me Myself",
          at: "2026-11-01T10:00:00.000Z",
          parents: [before],
        }
        this.#events.push(commit)
        this.#pushers.set(commit, who)
        this.#bumpPull(who)
        return true
      }
      case "mention":
        this.#reason = "mention"
        this.#comment("bob", "@me")
        this.#bumpPull("bob")
        return true
      case "edit": {
        const old = this.#events.find((e) => e.event === "commented" && e.who === "bob")
        // A second mention wouldn't be new to sema.
        if (!old || this.#quiet || this.#reason === "mention") return false
        this.#reason = "mention"
        old.body = "@me"
        const n = makeNotification("pr", now, this.#reason)
        n.subject.latestCommentUrl = this.#latestComment
        this.#bump("pr", "bob", n)
        return true
      }
      case "quietClose":
        if (!this.#open) return false
        state.subjects[PR_URL]!.state = "closed"
        this.#event("me", "closed")
        this.#quiet ??= this.#events.at(-1)!
        return true
      case "quiet":
        this.#event("bob", "commented", "text")
        this.#quiet = this.#events.at(-1)!
        return true
      case "bump":
        if (!this.#bumps.some((b) => b.id === "pr")) return false
        this.#bumpPull(null)
        return true
      case "label":
        this.#event("bob", "labeled")
        return true
      case "elsewhere":
        if (!this.#listing.delete("pr")) return false
        this.#version++
        return true
      case "ci": {
        const run = this.#nextId++
        state.runs["o/r"]!.unshift({
          id: run,
          name: "CI",
          title: "Fix",
          event: "pull_request",
          branch: "fix",
          headSha: HEAD_SHA,
          pullNumber: 7,
          conclusion: "failure",
          attempt: 1,
          url: `https://github.com/o/r/actions/runs/${run}`,
          createdAt: now,
          updatedAt: now,
        })
        const id = `ci${run}`
        this.#bump(id, "bob", {
          ...makeNotification(id, now, "ci_activity"),
          subject: {
            kind: "CheckSuite",
            title: "CI workflow run failed for fix branch",
            url: null,
            latestCommentUrl: null,
          },
        })
        return true
      }
      default:
        throw new Error(step)
    }
  }
}

const UNDO_MS = 15_000

/** Run one history. Returns what went wrong, or null. A step that can't happen is skipped,
 *  or with `strict`, makes the result false. */
async function run(steps: readonly Step[], strict = false): Promise<string | null | false> {
  using tmp = mkdtempDisposableSync(join(tmpdir(), "sema-histories-"))
  vi.useFakeTimers({
    now: Date.parse("2026-11-20T10:00:00.000Z"),
    toFake: ["Date", "setTimeout", "clearTimeout", "performance"],
  })
  const world = new World()
  const open = () =>
    new Inbox({
      store: new Store(join(tmp.path, "sema.db"), "live"),
      github: world.github,
      undoMs: UNDO_MS,
    })
  let inbox = open()
  const advance = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms)
    await inbox.idle()
  }
  const poll = async () => {
    await inbox.view()
    await advance(POLL_MS)
  }
  try {
    await poll()
    for (const step of steps) {
      switch (step) {
        case "press": {
          const [row] = (await inbox.view()).rows
          if (!row) {
            if (strict) return false
            break
          }
          inbox.act({ id: row.id, arrived: row.arrived }, "done")
          world.pressDone(UNDO_MS)
          break
        }
        case "restart":
          await inbox.close()
          world.restart()
          inbox = open()
          break
        case "sync":
        case "refuse1":
        case "refuse2":
        case "lost1":
        case "noTimeline":
        case "race":
          world.begin(step)
          await poll()
          world.begin(null)
          break
        default:
          await advance(1000)
          if (!world.happen(step) && strict) return false
      }
      if (world.problems.length) return world.problems[0]!
    }
    for (let i = 0; i < 4; i++) await poll()
    const before = world.requests
    await poll()
    if (world.problems.length) return world.problems[0]!
    if (world.requests > before) return "still sending after four quiet syncs"
    const { rows, error } = await inbox.view()
    if (error) return error
    return world.outcome(rows.length > 0)
  } finally {
    await inbox.close()
    vi.useRealTimers()
  }
}

const SYNCS: readonly Step[] = ["sync", "refuse1", "refuse2", "lost1", "noTimeline", "race"]

/** Whether `step` can add anything after `steps`. */
function useful(steps: readonly Step[], step: Step): boolean {
  const count = (s: Step) => steps.filter((x) => x === s).length
  if (step === "restart") return steps.at(-1) !== "restart"
  if (step === "press")
    return steps.some((s) => SYNCS.includes(s)) && steps.at(-1) !== "press"
  // sema stops retrying after three failures, and syncs twice in the step after a restart.
  if (step === "noTimeline") return count(step) < (steps.includes("restart") ? 1 : 2)
  if (step === "ci") return count(step) < 2
  return true
}

/** States worth exploring from: news of each kind, a thread in the inbox, a close that
 *  cleared it, and closes where GitHub took only one of two Dones, in both orders. */
const STARTS: Step[][] = [
  ["comment"],
  ["ci"],
  ["comment", "sync"],
  ["comment", "close", "sync"],
  ["ci", "sync", "close", "refuse2"],
  ["comment", "ci", "close", "refuse2"],
]

/** Every way to go on from `steps` for up to `more` steps. */
function* histories(steps: Step[], more: number): Generator<Step[]> {
  yield steps
  if (!more) return
  for (const step of STEPS)
    if (useful(steps, step)) yield* histories([...steps, step], more - 1)
}

function* walks(count: number, length: number): Generator<Step[]> {
  let seed = Number(process.env.SEED ?? 1)
  const rand = () => {
    seed = (seed * 48271) % 2147483647
    return seed / 2147483647
  }
  for (let i = 0; i < count; i++) {
    const steps: Step[] = [rand() < 0.5 ? "comment" : "ci"]
    while (steps.length < length) {
      const step = STEPS[Math.floor(rand() * STEPS.length)]!
      if (useful(steps, step)) steps.push(step)
    }
    yield steps
  }
}

/** Drop steps while the history still fails the same way. */
async function shrink(steps: Step[], problem: string): Promise<Step[]> {
  const kind = problem.replace(/\d+/g, "")
  for (let i = 0; i < steps.length; i++) {
    const fewer = steps.toSpliced(i, 1)
    if (!fewer.length) continue
    const got = await run(fewer)
    if (got && got.replace(/\d+/g, "") === kind) return shrink(fewer, problem)
  }
  return steps
}

test("syncs send only the Dones they should, and the inbox ends up right", async () => {
  const lines = captureLog()
  const { HISTORY, DEPTH, WALKS, SHARD } = process.env
  if (HISTORY) {
    const got = await run(HISTORY.split(" ") as Step[])
    throw new Error(`${got}\n${lines.join("\n")}`)
  }
  const [shard, shards] = (SHARD ?? "0/1").split("/").map(Number) as [number, number]
  const found = new Map<string, { steps: Step[]; count: number }>()
  const counts = { run: 0, impossible: 0 }
  const check = async (steps: Step[], long: boolean) => {
    const got = await run(steps, !long)
    lines.length = 0
    if (got === false) counts.impossible++
    else counts.run++
    if (!got) return
    const kind = got.replace(/\d+/g, "")
    const known = found.get(kind)
    if (known) known.count++
    if (known && (long || known.steps.length <= steps.length)) return
    const least = long ? await shrink(steps, got) : steps
    found.set(kind, { steps: least, count: (known?.count ?? 0) + Number(!known) })
  }
  let i = 0
  for (const start of STARTS)
    for (const steps of histories(start, Number(DEPTH ?? 2)))
      if (i++ % shards === shard) await check(steps, false)
  for (const steps of walks(Number(WALKS ?? 200), 12))
    if (i++ % shards === shard) await check(steps, true)
  process.stderr.write(`${JSON.stringify(counts)}\n`)
  expect([...found].map(([k, f]) => `${k} (${f.count}): ${f.steps.join(" ")}`)).toEqual([])
}, 3_600_000)
