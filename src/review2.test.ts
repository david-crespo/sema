// Regression tests for findings from the second outside review.
// Each test runs the real Inbox and Store against the fake GitHub client; unresolved gaps use `test.fails`.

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

/** Sets up a live inbox with thread "t" (PR #7), filter rules, and write hooks for blocking or failing requests. */
function setup(rules: unknown[] = []) {
  captureLog()
  const { state, client } = makeFakeGitHub()
  state.subjects[PR_URL] = { ...state.subjects[PR_URL], user: { login: "alice" } }
  const timeline: TimelineEvent[] = (state.timelines["o/r#7"] = [])
  const filtersPath = join(tmp, "filters.json")
  writeFileSync(filtersPath, JSON.stringify({ rules }))
  utimesSync(filtersPath, (mtime += 10), mtime)
  const hooks = {
    /** Errors shifted and thrown on subsequent writes. */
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
  /** Returns visible inbox row IDs, mapping thread t's numeric ID to "t". */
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
  /** Marks the sighting at `minute` done and waits for the undo window and write to finish. */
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
  // Known gap (finding 3): GitHub repeats direct reasons on later notifications, so
  // treating every repeat as a new address would disable the own rule.
  test.fails("3: keeps a repeated mention when the own rule runs, in case of a new non-timeline mention", async () => {
    const h = setup()
    expect(await h.sight(0, [comment(1, "bob", 0, "@me look")], "mention")).toEqual(["t"])
    await h.done(0)
    // Bob mentions the user again in a description edit (no timeline item), then the user comments.
    expect(await h.sight(5, [comment(2, "me", 5)], "mention")).toEqual(["t"])
  })

  test.each(["Me Myself", "me", "ci[bot]"])(
    "4: does not let a Git author named %s trigger the own or itemActors rule",
    async (who) => {
      const h = setup([{ id: "bots", name: "bots", itemActors: ["ci[bot]"] }])
      expect(await h.sight(0, [comment(1, "bob", 0)])).toEqual(["t"])
      await h.done(0)
      expect(h.state.writes).toEqual(["done t"])
      const commit = { event: "committed", sha: "abc", who, at: at(5) }
      h.state.subjects[PR_URL] = { ...h.state.subjects[PR_URL], head: { sha: "abc" } }
      expect(await h.sight(5, [commit])).toEqual(["t"])
      expect(h.state.writes).toEqual(["done t"])
    },
  )

  test("4: ignores initial PR commits in itemActors filters, but not later pushes", async () => {
    const h = setup([{ id: "bots", name: "bots", itemActors: ["ci[bot]"] }])
    const subject = (sha: string) =>
      (h.state.subjects[PR_URL] = {
        ...h.state.subjects[PR_URL],
        user: { login: "me" },
        created_at: at(1),
        head: { sha },
      })
    const commit = (sha: string, minute: number) => ({
      event: "committed",
      sha,
      who: "Me Myself",
      at: at(minute),
    })
    subject("abc")
    expect(await h.sight(2, [commit("abc", 0), comment(1, "ci[bot]", 2)])).toEqual([])
    expect(h.state.writes).toEqual(["done t"])
    // Authored before the PR opened, but pushed after the first notification.
    subject("def")
    expect(await h.sight(5, [commit("def", 0), comment(2, "ci[bot]", 5)])).toEqual(["t"])
    expect(h.state.writes).toEqual(["done t"])
  })

  test("4: clears the user's force push via the own rule, then reopens the thread on a later push", async () => {
    const h = setup()
    await h.sight(0, [comment(1, "bob", 0)])
    await h.done(0)
    const head = (sha: string) =>
      (h.state.subjects[PR_URL] = { ...h.state.subjects[PR_URL], head: { sha } })
    const commit = (sha: string, minute: number) => ({
      event: "committed",
      sha,
      who: "Me Myself",
      at: at(minute),
    })
    head("abc")
    const forced = {
      event: "head_ref_force_pushed",
      id: 9,
      sha: "abc",
      who: "me",
      at: at(5),
    }
    expect(await h.sight(5, [commit("abc", 4), forced])).toEqual([])
    expect(h.state.writes).toEqual(["done t", "done t"])
    head("def")
    expect(await h.sight(8, [commit("def", 7)])).toEqual(["t"])
    expect(h.state.writes).toEqual(["done t", "done t"])
  })

  test("4: does not let a bot comment hide a push backdated before the previous notification", async () => {
    const h = setup([{ id: "bots", name: "bots", itemActors: ["ci[bot]"] }])
    await h.sight(1, [comment(1, "bob", 1)])
    await h.done(1)
    const commit = { event: "committed", sha: "abc", who: "me", at: at(0) }
    h.state.subjects[PR_URL] = { ...h.state.subjects[PR_URL], head: { sha: "abc" } }
    expect(await h.sight(5, [commit, comment(2, "ci[bot]", 5)])).toEqual(["t"])
    expect(h.state.writes).toEqual(["done t"])
  })

  // Known gap (finding 6): GitHub always dates comments, so undated ones shouldn't occur.
  // Event kinds outside NewsEventKind are dropped the same way.
  test.fails("6: keeps a thread under itemActors when an undated new comment mentions the user", async () => {
    const h = setup([{ id: "bots", name: "bots", itemActors: ["ci[bot]"] }])
    const undated = { ...comment(2, "bob", 0, "@me can you look"), at: null }
    expect(await h.sight(0, [comment(1, "ci[bot]", 0), undated])).toEqual(["t"])
  })

  // Known gap (finding 15): a filtered row stays visible while its done request is in flight.
  // It also remains visible if that request fails.
  test.fails("15: hides a filtered thread while its done request is in flight", async () => {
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

  // Known gap (finding 15): filters only act on a thread's sole unresolved sighting, so
  // a failed done followed by another sighting leaves the thread in the inbox.
  test.fails("15: clears a thread under a repo filter after a failed done and a second matching sighting", async () => {
    const h = setup([{ id: "all", name: "all", repo: "o/r" }])
    h.hooks.writeErrors.push(new Error("GitHub 502"))
    expect(await h.sight(0, [comment(1, "bob", 0)])).toEqual(["t"])
    expect(await h.sight(5, [comment(2, "bob", 5)])).toEqual(["t"])
    expect(await h.settle()).toEqual([])
  })
})
