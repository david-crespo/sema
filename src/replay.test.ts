// Golden-output replay test in live mode against the fake GitHub client.
// Records every outbound write attempt and stored action to catch regressions across refactors.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"
import { makeFakeGitHub, makeNotification, T0, T1 } from "./fake-github.ts"
import type { GitHubClient } from "./github.ts"
import { Inbox } from "./inbox.ts"
import { Store } from "./store.ts"
import type { ActionKind, ThreadNotification, TimelineEvent } from "./types.ts"

const IDS = [
  "own",
  "merged",
  "done",
  "undone",
  "unsub",
  "fail",
  "stale",
  "muted",
  "filtered",
  "unsubUndone",
]

const opened: Inbox[] = []
const dirs: string[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((i) => i.close()))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test("replays a scripted history with the expected GitHub writes and stored actions", async () => {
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

  // Recorded write attempts and one-shot errors injected per request key.
  const attempts: string[] = []
  const failures = new Map<string, Error>()
  const github: GitHubClient = {
    ...client,
    async write(op: ActionKind, id: string) {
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
  })
  opened.push(inbox)
  const settle = async () => {
    await new Promise((r) => setTimeout(r, 20))
    await inbox.idle()
  }
  const batch = (acted: ReturnType<Inbox["act"]>) => acted.batch!

  // Automatic rules (own, merged, and filter) act during the initial sync.
  await inbox.sync()
  await settle()

  inbox.act(
    [
      {
        id: store.threadOf("done")!,
        arrived: store.sightingAt(store.threadOf("done")!, T0)!,
      },
    ],
    "done",
  )
  await settle()

  inbox.undo(
    batch(
      inbox.act(
        [
          {
            id: store.threadOf("undone")!,
            arrived: store.sightingAt(store.threadOf("undone")!, T0)!,
          },
        ],
        "done",
      ),
    ),
  )
  await settle()

  inbox.act(
    [
      {
        id: store.threadOf("unsub")!,
        arrived: store.sightingAt(store.threadOf("unsub")!, T0)!,
      },
    ],
    "unsubscribe",
  )
  await settle()

  failures.set("unsubscribe fail", new Error("GitHub 422"))
  inbox.act(
    [
      {
        id: store.threadOf("fail")!,
        arrived: store.sightingAt(store.threadOf("fail")!, T0)!,
      },
    ],
    "unsubscribe",
  )
  await settle()

  // Simulate newer GitHub activity arriving before the queued done is sent.
  inbox.act(
    [
      {
        id: store.threadOf("stale")!,
        arrived: store.sightingAt(store.threadOf("stale")!, T0)!,
      },
    ],
    "done",
  )
  listing.set("stale", sighting("stale", T1))
  list()
  await settle()

  // Unsubscribe first, then verify the unsubscribed rule clears later quiet activity.
  inbox.act(
    [
      {
        id: store.threadOf("muted")!,
        arrived: store.sightingAt(store.threadOf("muted")!, T0)!,
      },
    ],
    "unsubscribe",
  )
  await settle()
  timeline("muted").push({ event: "commented", id: 3, who: "bob", at: T1, body: "hi" })
  listing.set("muted", sighting("muted", T1))
  list()
  await inbox.sync()
  await settle()

  // Undo an unsubscribe within the undo window so nothing is sent.
  inbox.undo(
    batch(
      inbox.act(
        [
          {
            id: store.threadOf("unsubUndone")!,
            arrived: store.sightingAt(store.threadOf("unsubUndone")!, T0)!,
          },
        ],
        "unsubscribe",
      ),
    ),
  )
  await settle()

  const actions = IDS.flatMap((id) =>
    store.actionsFor(store.threadOf(id)!).map((a) => `${id}: ${a.actor} ${a.kind}`),
  )
  expect({ attempts, actions }).toMatchInlineSnapshot(`
    {
      "actions": [
        "own: own done",
        "merged: merged done",
        "done: user done",
        "unsub: user unsubscribe",
        "unsub: user done",
        "muted: user unsubscribe",
        "muted: user done",
        "muted: unsubscribed done",
        "filtered: filter done",
      ],
      "attempts": [
        "done own",
        "done merged",
        "done filtered",
        "done done",
        "unsubscribe unsub",
        "done unsub",
        "unsubscribe fail",
        "unsubscribe muted",
        "done muted",
        "done muted",
      ],
    }
  `)
})
