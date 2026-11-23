// A scripted history in live mode against the fake GitHub client, recording
// every outbound write attempt in order and every action with its calls. Its
// expected output stays the same across refactors of the store and the inbox.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"
import { makeFakeGitHub, makeNotification, T0, T1 } from "./fake-github.ts"
import type { GitHubClient } from "./github.ts"
import { Inbox } from "./inbox.ts"
import { Store } from "./store.ts"
import type { CallKind, ThreadNotification, TimelineEvent } from "./types.ts"

const IDS = [
  "own",
  "merged",
  "done",
  "undone",
  "unsub",
  "rate",
  "fail",
  "unknown",
  "stale",
  "muted",
  "filtered",
  "unsubUndone",
  "replaced",
]

const opened: Inbox[] = []
const dirs: string[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((i) => i.close()))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test("a scripted history sends exactly these calls and records exactly these actions", async () => {
  const { state, client } = makeFakeGitHub()
  const prUrl = (n: number) => `https://api.github.com/repos/o/r/pulls/${n}`
  const sighting = (
    id: string,
    updatedAt = T0,
    reason = "subscribed",
  ): ThreadNotification => {
    const n = makeNotification(id, updatedAt, reason)
    const number = 100 + IDS.indexOf(id)
    const title = id === "filtered" ? "Bump foo" : n.subject.title
    return {
      ...n,
      subject: { ...n.subject, title, url: prUrl(number), latestCommentUrl: null },
    }
  }
  const listing = new Map(IDS.map((id) => [id, sighting(id)]))
  const list = () => (state.inbox = [...listing.values()])
  IDS.forEach((id, i) => {
    state.subjects[prUrl(100 + i)] = {
      html_url: `https://github.com/o/r/pull/${100 + i}`,
      user: { login: id === "own" ? "me" : "alice" },
      state: id === "merged" ? "closed" : "open",
      merged: id === "merged",
    }
    state.timelines[`o/r#${100 + i}`] = []
  })
  const timeline = (id: string): TimelineEvent[] =>
    state.timelines[`o/r#${100 + IDS.indexOf(id)}`]!
  timeline("own").push({ event: "commented", id: 1, who: "me", at: T0, body: "note" })
  timeline("merged").push({ event: "merged", id: 2, who: "me", at: T0 })
  list()

  // Write attempts in order, and errors to throw for the next attempts of a call
  const attempts: string[] = []
  const failures = new Map<string, Error>()
  const github: GitHubClient = {
    ...client,
    async write(op: CallKind, id: string) {
      const key = `${op} ${id}`
      attempts.push(key)
      const error = failures.get(key)
      failures.delete(key)
      if (error) throw error
    },
  }

  const dir = mkdtempSync(join(tmpdir(), "sema-replay-"))
  dirs.push(dir)
  const filtersPath = join(dir, "filters.json")
  writeFileSync(
    filtersPath,
    JSON.stringify({ rules: [{ id: "bumps", name: "bumps", title: ["bump"] }] }),
  )

  const store = new Store(":memory:", "live")
  const inbox = new Inbox({
    store,
    github,
    filtersPath,
    undoMs: 10,
    simulatedMs: 0,
  })
  opened.push(inbox)
  const settle = async () => {
    await inbox.idle()
    await expect
      .poll(
        () =>
          IDS.flatMap((id) => store.callsFor(id)).filter((c) =>
            ["waiting", "sending"].includes(c.state),
          ),
        { timeout: 3000 },
      )
      .toEqual([])
    await inbox.idle()
  }
  const lastBatch = (id: string) => store.actionsFor(id).at(-1)!.batch

  // The own, merged, and filter rules act on the first sync
  await inbox.sync()
  await settle()

  inbox.act([{ id: "done", updatedAt: T0 }], "done")
  await settle()

  inbox.act([{ id: "undone", updatedAt: T0 }], "done")
  inbox.undo(lastBatch("undone"))
  await settle()

  // Unsubscribe, undo after it was sent, and undo that undo
  inbox.act([{ id: "unsub", updatedAt: T0 }], "unsubscribe")
  await settle()
  inbox.undo(lastBatch("unsub"))
  await settle()
  inbox.undo(lastBatch("unsub"))
  await settle()

  failures.set(
    "done rate",
    Object.assign(new Error("GitHub 429"), { rateLimit: { retryAfterMs: 0 } }),
  )
  inbox.act([{ id: "rate", updatedAt: T0 }], "done")
  await settle()

  failures.set("unsubscribe fail", new Error("GitHub 422"))
  inbox.act([{ id: "fail", updatedAt: T0 }], "unsubscribe")
  await settle()

  failures.set(
    "done unknown",
    Object.assign(new Error("GitHub 502"), { unknownOutcome: true }),
  )
  inbox.act([{ id: "unknown", updatedAt: T0 }], "done")
  await settle()

  // Newer activity on GitHub before the done goes out
  inbox.act([{ id: "stale", updatedAt: T0 }], "done")
  listing.set("stale", sighting("stale", T1))
  list()
  await settle()

  // The unsubscribed rule clears quiet activity on a muted thread
  inbox.act([{ id: "muted", updatedAt: T0 }], "unsubscribe")
  await settle()
  timeline("muted").push({ event: "commented", id: 3, who: "bob", at: T1, body: "hi" })
  listing.set("muted", sighting("muted", T1))
  list()
  await inbox.sync()
  await settle()

  // Unsubscribe and undo before anything is sent
  inbox.act([{ id: "unsubUndone", updatedAt: T0 }], "unsubscribe")
  inbox.undo(lastBatch("unsubUndone"))
  await settle()

  // A done that a later action on the same sighting replaces before it is sent
  inbox.act([{ id: "replaced", updatedAt: T0 }], "done")
  inbox.act([{ id: "replaced", updatedAt: T0 }], "unsubscribe")
  await settle()

  // Each action, with its calls in the order they are sent
  const actions = IDS.flatMap((id) => {
    const calls = store.callsFor(id)
    return store.actionsFor(id).map((a) => {
      const own = calls
        .filter((c) => c.actionId === a.id)
        .map((c) => `${c.kind} ${c.state}`)
      return `${id}: ${a.actor} ${a.kind}${own.length ? `: ${own.join(", ")}` : ""}`
    })
  })
  expect({ attempts, actions }).toMatchInlineSnapshot(`
    {
      "actions": [
        "own: own done: done sent",
        "merged: merged done: done sent",
        "done: user done: done sent",
        "undone: user done: done cancelled",
        "undone: user undo",
        "unsub: user unsubscribe: unsubscribe sent, done sent",
        "unsub: user undo: subscribe sent",
        "unsub: user undo: unsubscribe sent",
        "rate: user done: done throttled, done sent",
        "fail: user unsubscribe: unsubscribe failed, done blocked",
        "unknown: user done: done unknown",
        "stale: user done: done stale",
        "muted: user unsubscribe: unsubscribe sent, done sent",
        "muted: unsubscribed done: done sent",
        "filtered: filter done: done sent",
        "unsubUndone: user unsubscribe: unsubscribe cancelled, done cancelled",
        "unsubUndone: user undo",
        "replaced: user done: done replaced",
        "replaced: user unsubscribe: unsubscribe sent, done sent",
      ],
      "attempts": [
        "done own",
        "done merged",
        "done filtered",
        "done done",
        "unsubscribe unsub",
        "done unsub",
        "subscribe unsub",
        "unsubscribe unsub",
        "done rate",
        "done rate",
        "unsubscribe fail",
        "done unknown",
        "unsubscribe muted",
        "done muted",
        "done muted",
        "unsubscribe replaced",
        "done replaced",
      ],
    }
  `)
})
