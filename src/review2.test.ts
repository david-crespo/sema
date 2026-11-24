// Findings of a second outside review that are reproduced and left as they
// are. Each test drives the sequence a finding describes through the real
// Inbox and Store with the fake GitHub client, and is a `test.fails` named
// for what the finding says should hold.

import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { makeFakeGitHub, makeNotification, PR_URL } from "./fake-github.ts"
import type { GitHubClient } from "./github.ts"
import { Inbox } from "./inbox.ts"
import { Store } from "./store.ts"
import { captureLog } from "./test-log.ts"
import type { TimelineEvent } from "./types.ts"

const UNDO_MS = 20
const at = (minute: number) => `2026-11-20T10:${String(minute).padStart(2, "0")}:00.000Z`
const comment = (
  id: number,
  who: string,
  minute: number,
  body = "text",
): TimelineEvent => ({
  event: "commented",
  id,
  who,
  at: at(minute),
  body,
})

let tmp = ""
let mtime = 1_000_000
const inboxes: Inbox[] = []

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "sema-review2-"))
})
afterEach(async () => {
  await Promise.all(inboxes.splice(0).map((i) => i.close()))
  rmSync(tmp, { recursive: true, force: true })
})

/** A live inbox over the fake client with thread "t" on PR 7 and these
 *  filter rules, whose writes the test can hold or fail through `hooks` */
function setup(rules: unknown[] = []) {
  captureLog()
  const { state, client } = makeFakeGitHub()
  state.subjects[PR_URL] = { ...state.subjects[PR_URL], user: { login: "alice" } }
  const timeline: TimelineEvent[] = (state.timelines["o/r#7"] = [])
  const filtersPath = join(tmp, "filters.json")
  writeFileSync(filtersPath, JSON.stringify({ rules }))
  utimesSync(filtersPath, (mtime += 10), mtime)
  const hooks = {
    /** Thrown by the next writes, in order */
    writeErrors: [] as Error[],
    writeGate: null as Promise<void> | null,
  }
  const github: GitHubClient = {
    ...client,
    async write(op, id) {
      state.writes.push(`${op} ${id}`)
      await hooks.writeGate
      const error = hooks.writeErrors.shift()
      if (error) throw error
    },
  }
  const store = new Store(":memory:", "live")
  const inbox = new Inbox({ store, github, filtersPath, undoMs: UNDO_MS })
  inboxes.push(inbox)

  const list = (minute: number, reason = "subscribed", title = "Thread t") => {
    const n = makeNotification("t", at(minute), reason)
    state.inbox = [{ ...n, subject: { ...n.subject, title, latestCommentUrl: null } }]
  }
  /** The rows, with thread t's as "t" */
  const visible = async () =>
    (await inbox.view()).rows.map((r) => (r.id === store.threadOf("t") ? "t" : r.id))
  const settle = async () => {
    await inbox.sync()
    await inbox.idle()
    return visible()
  }
  const sight = async (minute: number, events: TimelineEvent[], reason?: string) => {
    list(minute, reason)
    timeline.push(...events)
    return settle()
  }
  /** Done on the sighting at `minute`, and wait until past its deadline and send */
  const done = async (minute: number) => {
    inbox.act(
      [
        {
          id: store.threadOf("t")!,
          arrived: store.sightingAt(store.threadOf("t")!, at(minute))!,
        },
      ],
      "done",
    )
    await new Promise((r) => setTimeout(r, UNDO_MS + 10))
    await inbox.idle()
  }
  return { state, hooks, inbox, list, visible, settle, sight, done }
}

describe("second review", () => {
  // Finding 3, a repeated direct reason. Known: GitHub repeats a direct
  // reason, so treating every repeat as a new address would disable the own rule.
  test.fails("3: the own rule keeps a repeated mention, which may be a new one outside the timeline", async () => {
    const h = setup()
    expect(await h.sight(0, [comment(1, "bob", 0, "@me look")], "mention")).toEqual(["t"])
    await h.done(0)
    // bob mentions the user again in a description edit, which has no
    // timeline item, and the user comments
    expect(await h.sight(5, [comment(2, "me", 5)], "mention")).toEqual(["t"])
  })

  // Finding 4, attribution by git author name. Known: the timeline has no
  // pusher or login for a commit, so a new head whose git author name is the
  // user's profile name counts as the user's push.
  test.fails("4: a commit known only by its author name, which may be someone else's, keeps the thread", async () => {
    const h = setup()
    expect(await h.sight(0, [comment(1, "bob", 0)])).toEqual(["t"])
    await h.done(0)
    const commit = { event: "committed", sha: "abc", who: "Me Myself", at: at(5) }
    h.state.subjects[PR_URL] = { ...h.state.subjects[PR_URL], head: { sha: "abc" } }
    expect(await h.sight(5, [commit])).toEqual(["t"])
  })

  // Finding 6. Known: GitHub dates every comment, so the undated one can't
  // happen; event kinds outside NewsEventKind are dropped the same way.
  test.fails("6: an itemActors rule keeps a thread whose undated new comment mentions the user", async () => {
    const h = setup([{ id: "bots", name: "bots", itemActors: ["ci[bot]"] }])
    const undated = { ...comment(2, "bob", 0, "@me can you look"), at: null }
    expect(await h.sight(0, [comment(1, "ci[bot]", 0), undated])).toEqual(["t"])
  })

  // Finding 15, the view during a rule's done. Known: the row shows for the
  // length of one request, and stays when the request fails.
  test.fails("15: a thread a filter is clearing isn't shown while its done is in flight", async () => {
    const h = setup([{ id: "bumps", name: "bumps", title: ["bump"] }])
    const gate = Promise.withResolvers<void>()
    h.hooks.writeGate = gate.promise
    h.list(0, "subscribed", "Bump foo")
    const syncing = h.inbox.sync()
    await expect.poll(() => h.state.writes).toEqual(["done t"])
    const shown = await h.visible()
    gate.resolve()
    await syncing
    expect(shown).toEqual([])
  })

  // Finding 15, two unresolved sightings after a failed done. Known: a filter
  // acts only on a thread's sole unresolved sighting, so the thread stays
  // until the user clears it.
  test.fails("15: a repo filter clears a thread whose done failed before another matching sighting", async () => {
    const h = setup([{ id: "all", name: "all", repo: "o/r" }])
    h.hooks.writeErrors.push(new Error("GitHub 502"))
    expect(await h.sight(0, [comment(1, "bob", 0)])).toEqual(["t"])
    expect(await h.sight(5, [comment(2, "bob", 5)])).toEqual(["t"])
    expect(await h.settle()).toEqual([])
  })
})
