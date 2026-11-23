// Tests for the findings of a second outside review of the send path and the
// automatic rules. Each drives the sequence a finding describes through the
// real Inbox and Store with the fake GitHub client. A `test.fails` is a
// reproduced finding, named for what should hold.

import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { COMMENT_URL, makeFakeGitHub, makeNotification, PR_URL } from "./fake-github.ts"
import { createGitHubClient, type GitHubClient } from "./github.ts"
import { Inbox } from "./inbox.ts"
import { Store } from "./store.ts"
import { captureLog } from "./test-log.ts"
import {
  errorMessage,
  type Mode,
  type ThreadNotification,
  type TimelineEvent,
  type UserAct,
} from "./types.ts"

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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const throttle = () =>
  Object.assign(new Error("GitHub 429"), { rateLimit: { retryAfterMs: 60_000 } })

const BOTS = { id: "bots", name: "bots", itemActors: ["ci[bot]"] }
const BUMPS = { id: "bumps", name: "bumps", title: ["bump"] }
const ALL = { id: "all", name: "all", repo: "o/r" }

const DISCUSSION = "https://api.github.com/repos/o/r/discussions/3"
const DISCUSSION_COMMENT = "https://api.github.com/repos/o/r/discussions/comments/30"
const discussion = {
  kind: "Discussion",
  url: DISCUSSION,
  latestCommentUrl: DISCUSSION_COMMENT,
}
const QUIET = { id: "quiet", name: "quiet", repo: "o/r", excludeBody: ["urgent"] }

let tmp = ""
let files = 0
let mtime = 1_000_000
const inboxes: Inbox[] = []

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "sema-review2-"))
})
afterEach(async () => {
  await Promise.all(inboxes.splice(0).map((i) => i.close()))
  rmSync(tmp, { recursive: true, force: true })
})

const writeRules = (path: string, rules: unknown[]) => {
  writeFileSync(path, JSON.stringify({ rules }))
  mtime += 10
  utimesSync(path, mtime, mtime)
}

/** A live inbox over the fake client with thread "t" on PR 7, whose reads,
 *  listings, and writes the test can hold or fail through `hooks` */
function setup(
  opts: {
    rules?: unknown[]
    mode?: Mode
    dbPath?: string
    skipRepos?: string[]
    author?: string
    undoMs?: number
    repo?: string
    wrap?: (client: GitHubClient) => GitHubClient
  } = {},
) {
  captureLog()
  const fake = makeFakeGitHub()
  const { state } = fake
  state.subjects[PR_URL] = {
    ...state.subjects[PR_URL],
    user: { login: opts.author ?? "alice" },
  }
  const repo = opts.repo ?? "o/r"
  const timeline: TimelineEvent[] = (state.timelines[`${repo}#7`] = [])
  const filtersPath = join(tmp, `filters-${++files}.json`)
  if (opts.rules) writeRules(filtersPath, opts.rules)
  const hooks = {
    listCalls: 0,
    listGate: null as Promise<void> | null,
    timelineGate: null as Promise<void> | null,
    subjectError: null as Error | null,
    /** Thrown by the next writes, in order */
    writeErrors: [] as Error[],
    writeGate: null as Promise<void> | null,
  }
  const hooked: GitHubClient = {
    ...fake.client,
    async listInbox(since) {
      hooks.listCalls++
      await hooks.listGate
      return fake.client.listInbox(since)
    },
    async getSubject(url) {
      if (hooks.subjectError) throw hooks.subjectError
      return fake.client.getSubject(url)
    },
    async getTimeline(r, n) {
      await hooks.timelineGate
      return fake.client.getTimeline(r, n)
    },
    async write(op, id) {
      state.writes.push(`${op} ${id}`)
      await hooks.writeGate
      const error = hooks.writeErrors.shift()
      if (error) throw error
    },
  }
  const undoMs = opts.undoMs ?? UNDO_MS
  const store = new Store(opts.dbPath ?? ":memory:", opts.mode ?? "live")
  const inbox = new Inbox({
    store,
    github: opts.wrap?.(hooked) ?? hooked,
    filtersPath,
    skipRepos: opts.skipRepos,
    undoMs,
  })
  inboxes.push(inbox)

  const list = (
    minute: number,
    reason = "subscribed",
    subject: Partial<ThreadNotification["subject"]> = {},
  ) => {
    const n = makeNotification("t", at(minute), reason, repo)
    state.inbox = [
      {
        ...n,
        subject: { ...n.subject, title: "Thread t", latestCommentUrl: null, ...subject },
      },
    ]
  }
  const visible = async () => (await inbox.view()).rows.map((r) => r.id)
  const settle = async () => {
    await inbox.sync()
    await inbox.idle()
    return visible()
  }
  const sight = async (
    minute: number,
    events: TimelineEvent[],
    reason?: string,
    subject?: Partial<ThreadNotification["subject"]>,
  ) => {
    list(minute, reason, subject)
    timeline.push(...events)
    return settle()
  }
  const act = (minute: number, kind: UserAct = "done", ids = ["t"]) => {
    const acted = inbox.act(
      ids.map((id) => ({ id, updatedAt: at(minute) })),
      kind,
    )
    if (acted.batch === undefined) throw new Error(`refused: ${JSON.stringify(acted)}`)
    return acted.batch
  }
  /** Act, and wait until past the deadline and the send */
  const done = async (minute: number, kind: UserAct = "done", ids = ["t"]) => {
    act(minute, kind, ids)
    await sleep(undoMs + 10)
    await inbox.idle()
  }
  const actors = () => store.actionsFor("t").map((a) => `${a.actor} ${a.kind}`)
  return {
    state,
    hooks,
    timeline,
    filtersPath,
    inbox,
    store,
    list,
    visible,
    settle,
    sight,
    act,
    done,
    actors,
  }
}

describe("second review", () => {
  // Finding 1
  test.fails("1: a sync that couldn't fetch a newer sighting sends no filter's done for the older one", async () => {
    const h = setup()
    expect(await h.sight(0, [comment(1, "ci[bot]", 0)])).toEqual(["t"])
    writeRules(h.filtersPath, [BOTS])
    // GitHub lists the thread again for bob's comment, and its subject fetch fails
    h.hooks.subjectError = new Error("GitHub 502")
    await h.sight(5, [comment(2, "bob", 5)])
    expect(h.state.writes).toEqual([])
  })

  // Finding 3, a repeated direct reason
  test.fails("3: the own rule keeps a repeated mention, which may be a new one outside the timeline", async () => {
    const h = setup()
    expect(await h.sight(0, [comment(1, "bob", 0, "@me look")], "mention")).toEqual(["t"])
    await h.done(0)
    // bob mentions the user again in a description edit, which has no
    // timeline item, and the user comments
    expect(await h.sight(5, [comment(2, "me", 5)], "mention")).toEqual(["t"])
  })

  // Finding 3, someone else's activity after the notification
  test.fails("3: the own rule keeps a sighting when the fetched timeline has someone else's later activity", async () => {
    const h = setup({ author: "me" })
    expect(await h.sight(0, [comment(1, "bob", 0)], "author")).toEqual(["t"])
    await h.done(0)
    // The listing has the user's comment, and the timeline fetched after it
    // has bob's reply too
    expect(await h.sight(5, [comment(2, "me", 5), comment(3, "bob", 6)], "author")).toEqual(
      ["t"],
    )
  })

  // Finding 4, attribution by git author name
  test.fails("4: a commit known only by its author name, which may be someone else's, keeps the thread", async () => {
    const h = setup()
    expect(await h.sight(0, [comment(1, "bob", 0)])).toEqual(["t"])
    await h.done(0)
    const commit = { event: "committed", sha: "abc", who: "Me Myself", at: at(5) }
    expect(await h.sight(5, [commit])).toEqual(["t"])
  })

  // Finding 4, the converse in the thread view
  test.fails("4: the thread view shows a commit someone else pushed to the user's PR", async () => {
    const h = setup({ author: "me" })
    const commit = { event: "committed", sha: "abc", who: "Alice Smith", at: at(1) }
    expect(await h.sight(1, [comment(1, "bob", 0), commit], "author")).toEqual(["t"])
    const content = await h.inbox.thread("t")
    expect(content?.items.map((e) => e.key)).toContain("committed:abc")
  })

  // Finding 5, a Discussion's latest comment
  test.fails("5: an excludeBody rule keeps a Discussion whose latest comment has the excluded word", async () => {
    const h = setup({ rules: [QUIET] })
    h.state.subjects[DISCUSSION] = { body: "Opening", user: { login: "alice" } }
    h.state.subjects[DISCUSSION_COMMENT] = {
      body: "This is urgent",
      user: { login: "bob" },
    }
    expect(await h.sight(0, [], "subscribed", discussion)).toEqual(["t"])
  })

  // Finding 5, an Issue without a number
  test.fails("5: an excludeBody rule keeps an Issue without a number whose latest comment has the excluded word", async () => {
    const h = setup({ rules: [QUIET] })
    h.state.subjects[COMMENT_URL] = { body: "This is urgent", user: { login: "bob" } }
    const issue = { kind: "Issue", url: null, latestCommentUrl: COMMENT_URL }
    expect(await h.sight(0, [], "subscribed", issue)).toEqual(["t"])
  })

  // Finding 5, a subject that can't be fetched
  test.fails("5: an excludeBody rule keeps a thread whose opening body is unknown", async () => {
    const h = setup({ rules: [QUIET] })
    // No subject: GitHub answered 404, or the notification has no subject URL
    expect(
      await h.sight(0, [], "subscribed", { ...discussion, latestCommentUrl: null }),
    ).toEqual(["t"])
  })

  // Finding 5, the unsubscribed rule on a thread with no timeline
  test.fails("5: the unsubscribed rule keeps a Discussion whose new comment mentions the user", async () => {
    const h = setup()
    h.state.subjects[DISCUSSION] = { body: "Opening", user: { login: "alice" } }
    const first = { ...discussion, latestCommentUrl: null }
    expect(await h.sight(0, [], "subscribed", first)).toEqual(["t"])
    await h.done(0, "unsubscribe")
    expect(h.actors()).toEqual(["user unsubscribe", "user done"])
    h.state.subjects[DISCUSSION_COMMENT] = {
      body: "@me can you look",
      user: { login: "bob" },
    }
    expect(await h.sight(5, [], "subscribed", discussion)).toEqual(["t"])
  })

  // Finding 6
  test.fails("6: an itemActors rule keeps a thread whose undated new comment mentions the user", async () => {
    const h = setup({ rules: [BOTS] })
    const undated = { ...comment(2, "bob", 0, "@me can you look"), at: null }
    expect(await h.sight(0, [comment(1, "ci[bot]", 0), undated])).toEqual(["t"])
  })

  // Finding 7: what the code does, which the owner intends
  test("7: a filter without skipIfAddressed clears a first mention with no timeline, and one with it keeps it", async () => {
    const plain = setup({ rules: [ALL] })
    plain.state.timelineError = new Error("GitHub 502")
    expect(await plain.sight(0, [], "mention")).toEqual([])
    expect(plain.actors()).toEqual(["filter done"])

    const skip = setup({ rules: [{ ...ALL, skipIfAddressed: true }] })
    expect(await skip.sight(0, [comment(1, "bob", 0)], "mention")).toEqual(["t"])
    expect(skip.actors()).toEqual([])
  })

  // Finding 10, the own sighting behind the shown one
  test("10: Done on a row whose newer sighting is only the user's own activity covers that sighting", async () => {
    const h = setup()
    expect(await h.sight(0, [comment(1, "bob", 0)])).toEqual(["t"])
    // The user replies, and the row still shows bob's sighting
    expect(await h.sight(5, [comment(2, "me", 5)])).toEqual(["t"])
    expect((await h.inbox.view()).rows[0]?.updatedAt).toBe(at(0))
    await h.done(0)
    expect(h.actors()).toEqual(["user done"])
    expect(h.store.threadData("t")?.clearedSince).toBe(at(5))
  })

  // Finding 10, a page that missed another device's Done
  test("10: an Unsubscribe from a page that missed another device's Done is sent", async () => {
    const h = setup()
    expect(await h.sight(0, [comment(1, "bob", 0)])).toEqual(["t"])
    await h.done(0)
    await h.done(0, "unsubscribe")
    expect(h.state.writes).toEqual(["done t", "unsubscribe t", "done t"])
  })

  // Finding 11, a newer sighting during a hold
  test.fails("11: a newer sighting recorded during a hold shows the thread at once", async () => {
    const h = setup({ undoMs: 500 })
    expect(await h.sight(0, [comment(1, "bob", 0)])).toEqual(["t"])
    h.act(0)
    h.list(5)
    h.timeline.push(comment(2, "carol", 5))
    await h.inbox.sync()
    // The thread view says it is in the inbox, and the list leaves it out
    expect((await h.inbox.thread("t"))?.inbox).toBe(true)
    expect(await h.visible()).toEqual(["t"])
  })

  // Finding 11, a rule's done during a hold
  test.fails("11: Undo after a sweep marked the thread done during the hold doesn't report it as back", async () => {
    const h = setup({ undoMs: 500 })
    expect(await h.sight(0, [], "subscribed", { title: "Bump foo" })).toEqual(["t"])
    const batch = h.act(0)
    writeRules(h.filtersPath, [BUMPS])
    await h.settle()
    expect(h.actors()).toEqual(["filter done"])
    const undone = h.inbox.undo(batch)
    expect(await h.visible()).toEqual(undone)
  })

  // Finding 12, a send queued behind a throttled sync
  test.fails("12: a send queued behind a throttled sync lists nothing until GitHub's time", async () => {
    const h = setup()
    expect(await h.sight(0, [comment(1, "bob", 0)])).toEqual(["t"])
    const gate = Promise.withResolvers<void>()
    h.hooks.listGate = gate.promise
    const syncing = h.inbox.sync()
    h.act(0)
    // The deadline passes, and the send waits for the sync
    await sleep(UNDO_MS + 10)
    const listed = h.state.listings.length
    h.hooks.listGate = null
    h.state.listingError = throttle()
    gate.resolve()
    await syncing
    await h.inbox.idle()
    // The throttled listing, and none after it
    expect(h.state.listings.length).toBe(listed + 1)
  })

  // Finding 12, Refresh during a throttle
  test.fails("12: Refresh during a throttle lists nothing until GitHub's time", async () => {
    const h = setup()
    await h.sight(0, [])
    h.state.listingError = throttle()
    await h.inbox.sync()
    h.state.listingError = null
    const listed = h.state.listings.length
    await h.inbox.sync(true)
    expect(h.state.listings.length).toBe(listed)
  })

  // Finding 12, a throttled read
  test.fails("12: a throttled timeline read holds back the sync's rule dones", async () => {
    const reads = createGitHubClient(
      { notifications: "tok", read: new Map() },
      async (url) =>
        String(url).includes("/issues/7/timeline")
          ? new Response('{"message":"API rate limit exceeded"}', {
              status: 429,
              headers: { "retry-after": "60" },
            })
          : Response.json([]),
    )
    const h = setup({
      rules: [BUMPS],
      wrap: (client) => ({
        ...client,
        getTimeline: reads.getTimeline,
        getReviewComments: reads.getReviewComments,
      }),
    })
    const pr8 = "https://api.github.com/repos/o/r/pulls/8"
    h.state.subjects[pr8] = { user: { login: "alice" }, state: "open" }
    h.list(0)
    const bump = makeNotification("bump", at(0))
    h.state.inbox.push({
      ...bump,
      subject: { title: "Bump foo", kind: "PullRequest", url: pr8, latestCommentUrl: null },
    })
    await h.settle()
    expect(h.state.writes).toEqual([])
  })

  // Finding 13, a write that throws
  test.fails("13: a write that throws after an accepted request is reported, and the batch's other threads are sent", async () => {
    const h = setup()
    h.state.inbox = ["1", "2"].map((id) => {
      const n = makeNotification(id, at(0))
      return { ...n, subject: { ...n.subject, latestCommentUrl: null } }
    })
    await h.settle()
    const write = h.store.write.bind(h.store)
    let thrown = false
    h.store.write = (a) => {
      if (a.actor === "user" && !thrown) {
        thrown = true
        throw new Error("disk I/O error")
      }
      return write(a)
    }
    await h.done(0, "done", ["1", "2"])
    expect(h.state.writes).toEqual(["done 1", "done 2"])
    expect((await h.inbox.view()).failures).toMatchObject([{ threadId: "1" }])
  })

  // Finding 13, a skipped repo
  test.fails("13: Done on an inbox thread in a skipped repo, which sends nothing, says so", async () => {
    const dbPath = join(tmp, "sema.db")
    const first = setup({ repo: "o/secret", dbPath })
    expect(await first.sight(0, [comment(1, "bob", 0)])).toEqual(["t"])
    await first.inbox.close()

    // skipRepos now has the repo, and the thread is still in the inbox
    const second = setup({ repo: "o/secret", dbPath, skipRepos: ["o/secret"] })
    second.list(0)
    expect(await second.settle()).toEqual(["t"])
    await second.done(0)
    expect(second.state.writes).toEqual([])
    expect((await second.inbox.view()).failures).toMatchObject([{ threadId: "t" }])
  })

  // Finding 13, an empty error message
  test.fails("13: a request that fails with an empty message writes no action", async () => {
    const h = setup()
    expect(await h.sight(0, [comment(1, "bob", 0)])).toEqual(["t"])
    h.hooks.writeErrors.push(new Error(""))
    await h.done(0)
    expect(h.actors()).toEqual([])
  })

  // Finding 14
  test.fails("14: an Undo with a batch from before a restart drops nothing made after it", async () => {
    const dbPath = join(tmp, "sema.db")
    const first = setup({ dbPath })
    expect(await first.sight(0, [comment(1, "bob", 0)])).toEqual(["t"])
    const stale = first.act(0)
    await first.inbox.close()

    const second = setup({ dbPath, undoMs: 500 })
    second.list(0)
    await second.settle()
    second.act(0)
    expect(second.inbox.undo(stale)).toBeNull()
  })

  // Finding 15, the view during a rule's done
  test.fails("15: a thread a filter is clearing isn't shown while its done is in flight", async () => {
    const h = setup({ rules: [BUMPS] })
    const gate = Promise.withResolvers<void>()
    h.hooks.writeGate = gate.promise
    h.list(0, "subscribed", { title: "Bump foo" })
    const syncing = h.inbox.sync()
    await expect.poll(() => h.state.writes).toEqual(["done t"])
    const shown = await h.visible()
    gate.resolve()
    await syncing
    expect(shown).toEqual([])
  })

  // Finding 15, two unresolved sightings after a failed done
  test.fails("15: a repo filter clears a thread whose done failed before another matching sighting", async () => {
    const h = setup({ rules: [ALL] })
    h.hooks.writeErrors.push(new Error("GitHub 502"))
    expect(await h.sight(0, [comment(1, "bob", 0)])).toEqual(["t"])
    expect(await h.sight(5, [comment(2, "bob", 5)])).toEqual(["t"])
    expect(await h.settle()).toEqual([])
  })

  // Finding 17
  test.fails("17: the thread view has the latest comment once GitHub's timeline does, after a lagging fetch", async () => {
    const h = setup()
    // The notification points to comment 99, which GitHub's timeline lacks for now
    expect(
      await h.sight(0, [comment(1, "bob", 0)], "subscribed", {
        latestCommentUrl: COMMENT_URL,
      }),
    ).toEqual(["t"])
    h.timeline.push(comment(99, "bob", 0))
    const content = await h.inbox.thread("t")
    expect(content?.items.map((e) => e.key)).toContain("commented:99")
  })

  // Finding 18, force on a coalesced sync
  test.fails("18: a forced sync coalesced with a queued one lists in full", async () => {
    const h = setup()
    await h.sight(0, [])
    void h.inbox.sync()
    await h.inbox.sync(true)
    expect(h.state.listedSince.at(-1)).toBeNull()
  })

  // Finding 18, a queued sync at shutdown
  test.fails("18: a sync queued before shutdown lists nothing", async () => {
    const h = setup()
    await h.sight(0, [])
    const gate = Promise.withResolvers<void>()
    h.hooks.listGate = gate.promise
    const before = h.hooks.listCalls
    void h.inbox.sync()
    await expect.poll(() => h.hooks.listCalls).toBe(before + 1)
    void h.inbox.sync()
    const closing = h.inbox.close()
    h.hooks.listGate = null
    gate.resolve()
    await closing
    expect(h.hooks.listCalls).toBe(before + 1)
  })

  // Finding 18, a thread view in flight at shutdown
  test.fails("18: a thread view in flight at shutdown doesn't read the closed database", async () => {
    const h = setup()
    h.state.timelineError = new Error("GitHub 502")
    expect(await h.sight(0, [])).toEqual(["t"])
    h.state.timelineError = null
    const gate = Promise.withResolvers<void>()
    h.hooks.timelineGate = gate.promise
    const viewing = h.inbox.thread("t").then(
      () => "ok",
      (e: unknown) => errorMessage(e),
    )
    await h.inbox.close()
    gate.resolve()
    expect(["ok", "Inbox is closed"]).toContain(await viewing)
  })
})
