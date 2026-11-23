import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { makeFakeGitHub, makeNotification, PR_URL, T0, T1 } from "./fake-github.ts"
import { createGitHubClient, type GitHubClient } from "./github.ts"
import { Inbox } from "./inbox.ts"
import { Store } from "./store.ts"
import { captureLog } from "./test-log.ts"
import type { ThreadContent, ThreadNotification, TimelineEvent, Mode } from "./types.ts"

/** Threads as the page shows them at their first sighting */
const shown = (...ids: string[]) => ids.map((id) => ({ id, updatedAt: T0 }))

/** Why the rule that took a thread's `i`th action acted */
const storedWhy = (store: Store, id: string, i = 0) => {
  const a = store.actionsFor(id).at(i)
  return a && "why" in a ? a.why : null
}

const PAST = "1970-01-01T00:00:00.000Z"

describe("Inbox", () => {
  let tmp: string | null = null
  const openInboxes: Inbox[] = []

  const makeInbox = (
    github: GitHubClient,
    opts: {
      dbPath?: string
      mode?: Mode
      skipRepos?: string[]
      filtersPath?: string | null
      undoMs?: number
      idleSyncMs?: number
    } = {},
  ) => {
    const store = new Store(opts.dbPath ?? ":memory:", opts.mode ?? "simulate")
    const inbox = new Inbox({
      store,
      github,
      skipRepos: opts.skipRepos,
      filtersPath: opts.filtersPath,
      undoMs: opts.undoMs ?? 20,
      simulatedMs: 0,
      idleSyncMs: opts.idleSyncMs,
    })
    openInboxes.push(inbox)
    return { inbox, store }
  }

  afterEach(async () => {
    await Promise.all(openInboxes.splice(0).map((i) => i.close()))
    if (tmp) rmSync(tmp, { recursive: true, force: true })
    tmp = null
  })

  test("syncs inbox with If-Modified-Since, skips configured repos, and serves full thread content", async () => {
    const { state, client } = makeFakeGitHub()
    state.inbox = [
      makeNotification("1", T0, "subscribed", "o/r"),
      makeNotification("skip", T0, "subscribed", "o/secret"),
    ]
    state.timelines["o/r#7"] = [
      {
        event: "commented",
        id: 101,
        who: "bob",
        at: T0,
        body: "Looks **good** @me",
        bodyHtml: "<p>Looks <strong>good</strong> @me</p>",
        url: "https://github.com/o/r/pull/7#issuecomment-101",
      },
    ]

    const { inbox } = makeInbox(client, { skipRepos: ["O/SECRET"] })
    await inbox.view()
    await inbox.idle()
    const v = await inbox.view()
    expect(v.rows.map((r) => r.id)).toEqual(["1"])
    expect(v.mode).toBe("simulate")
    expect(v.rows[0]).toMatchObject({
      repo: "o/r",
      number: 7,
      title: "Thread 1",
      author: "alice",
      labels: ["api"],
      size: { additions: 120, deletions: 30, files: 4 },
    })

    // 304 skips refetch; force sync fetches new sighting
    state.unchanged = true
    state.inbox = [makeNotification("1", T1, "subscribed", "o/r")]
    inbox.sync()
    await inbox.idle()
    expect((await inbox.view()).rows[0]?.updatedAt).toBe(T0)

    inbox.sync(true)
    await inbox.idle()
    expect((await inbox.view()).rows[0]?.updatedAt).toBe(T1)

    // Single thread route returns markdown + HTML and does not leak raw id/sha/name
    const content = await inbox.thread("1")
    expect(content).not.toBeNull()
    expect(content!.body).toBe("Opening **markdown**")
    expect(content!.bodyHtml).toBe("<p>Opening <strong>markdown</strong></p>")
    expect(content!.items).toHaveLength(1)
    expect(content!.items[0]).toMatchObject({
      key: "commented:101",
      body: "Looks **good** @me",
      bodyHtml: "<p>Looks <strong>good</strong> @me</p>",
      mentionsYou: true,
      seen: false,
    })
    expect(content!.items[0]).not.toHaveProperty("id")
    expect(content!.items[0]).not.toHaveProperty("sha")
  })

  test("thread items link review comments to their review and the comment they reply to", async () => {
    const { state, client } = makeFakeGitHub()
    state.inbox = [makeNotification("1", T1)]
    const at = (m: number) => `2026-11-20T10:0${m}:00.000Z`
    state.timelines["o/r#7"] = [
      { event: "reviewed", id: 50, who: "bob", at: at(1), state: "COMMENTED" },
    ]
    state.reviewComments["o/r#7"] = [
      { event: "review_comment", id: 5, who: "bob", at: at(0), reviewId: 50 },
      {
        event: "review_comment",
        id: 6,
        who: "carol",
        at: at(2),
        reviewId: 60,
        inReplyTo: 5,
      },
    ]
    const { inbox } = makeInbox(client)
    await inbox.view()
    await inbox.idle()
    const content = await inbox.thread("1")
    expect(content!.items.map((e) => [e.key, e.review, e.replyTo])).toEqual([
      ["review_comment:5", "reviewed:50", undefined],
      ["reviewed:50", undefined, undefined],
      ["review_comment:6", "reviewed:60", "review_comment:5"],
    ])
  })

  test("a thread view gets a review thread whole, with what came before the clear as seen", async () => {
    const { state, client } = makeFakeGitHub()
    const sighting = (updatedAt: string) => {
      const n = makeNotification("1", updatedAt)
      return { ...n, subject: { ...n.subject, latestCommentUrl: null } }
    }
    state.inbox = [sighting(T0)]
    const before = { who: "bob", at: "2026-11-20T09:00:00.000Z" }
    state.timelines["o/r#7"] = [{ event: "reviewed", id: 50, ...before }]
    state.reviewComments["o/r#7"] = [
      { event: "review_comment", id: 5, ...before, reviewId: 50 },
    ]
    const { inbox } = makeInbox(client)
    await inbox.view()
    await inbox.idle()
    inbox.act(shown("1"), "done")
    await expect.poll(async () => (await inbox.view()).rows).toEqual([])

    // carol replies in bob's thread after the user cleared it
    const after = { who: "carol", at: "2026-11-20T10:30:00.000Z" }
    state.timelines["o/r#7"].push({ event: "reviewed", id: 60, ...after })
    state.reviewComments["o/r#7"].push({
      event: "review_comment",
      id: 6,
      ...after,
      reviewId: 60,
      inReplyTo: 5,
    })
    state.inbox = [sighting(T1)]
    inbox.sync()
    await inbox.idle()

    // The news is carol's items; bob's root comes as seen
    const content = await inbox.thread("1")
    expect(content!.items.map((e) => [e.key, e.seen])).toEqual([
      ["review_comment:5", true],
      ["reviewed:60", false],
      ["review_comment:6", false],
    ])
  })

  test("simulate mode completes queue locally without sending GitHub writes; live mode sends writes", async () => {
    const { state, client } = makeFakeGitHub()
    const { inbox: sim, store: simStore } = makeInbox(client, {
      mode: "simulate",
      undoMs: 15,
    })
    await sim.view()
    await sim.idle()
    const { batch: simBatch } = sim.act(shown("1"), "unsubscribe")
    await expect
      .poll(() => simStore.callsFor("1").every((c) => c.state === "simulated"))
      .toBe(true)
    // An undo after the unsubscribe was simulated rehearses the subscribe that
    // live would send
    expect(sim.undo(simBatch!)).toEqual([{ id: "1", outcome: "alreadySent" }])
    await expect
      .poll(() => simStore.callsFor("1").map((c) => [c.kind, c.state]))
      .toEqual([
        ["unsubscribe", "simulated"],
        ["done", "simulated"],
        ["subscribe", "simulated"],
      ])
    expect(state.writes).toEqual([])

    const { inbox: live, store: liveStore } = makeInbox(client, {
      mode: "live",
      undoMs: 15,
    })
    await live.view()
    await live.idle()
    const { batch } = live.act(shown("1"), "unsubscribe")
    await expect
      .poll(() => liveStore.callsFor("1").every((c) => c.state === "sent"))
      .toBe(true)
    expect(state.writes).toEqual(["unsubscribe 1", "done 1"])

    expect(live.undo(batch!)).toEqual([{ id: "1", outcome: "alreadySent" }])
    await expect.poll(() => liveStore.callsFor("1").at(-1)?.state).toBe("sent")
    expect(state.writes).toEqual(["unsubscribe 1", "done 1", "subscribe 1"])
  })

  test("automatic rules archive own-activity-only and user-merged PRs", async () => {
    const { state, client } = makeFakeGitHub()
    const pr2 = "https://api.github.com/repos/o/r/pulls/8"
    state.subjects[PR_URL] = {
      ...state.subjects[PR_URL],
      user: { login: "me" },
      state: "open",
    }
    state.subjects[pr2] = {
      html_url: "https://github.com/o/r/pull/8",
      body: "PR 8",
      body_html: "<p>PR 8</p>",
      user: { login: "alice" },
      state: "closed",
      merged: true,
    }
    const own = makeNotification("own", T0, "author")
    state.inbox = [
      { ...own, subject: { ...own.subject, latestCommentUrl: null } },
      {
        ...makeNotification("merged", T0, "comment"),
        subject: {
          title: "Merged PR",
          kind: "PullRequest",
          url: pr2,
          latestCommentUrl: null,
        },
      },
    ]
    state.timelines["o/r#7"] = [
      { event: "commented", id: 1, who: "me", at: T0, body: "self note" },
    ]
    state.timelines["o/r#8"] = [
      {
        event: "commented",
        id: 2,
        who: "alice",
        at: "2026-11-20T09:00:00.000Z",
        body: "ready",
      },
      { event: "merged", id: 3, who: "me", at: T0 },
    ]

    const { inbox, store } = makeInbox(client, { mode: "simulate" })
    await inbox.view()
    await inbox.idle()

    expect((await inbox.view()).rows).toEqual([])
    expect(store.actionsFor("own")[0]?.actor).toBe("own")
    expect(store.actionsFor("merged")[0]?.actor).toBe("merged")
  })

  test("the own rule keeps a thread whose reason just became a direct address", async () => {
    const { state, client } = makeFakeGitHub()
    state.subjects[PR_URL] = { ...state.subjects[PR_URL], user: { login: "me" } }
    const sighting = (updatedAt: string, reason: string) => {
      const n = makeNotification("1", updatedAt, reason)
      return { ...n, subject: { ...n.subject, latestCommentUrl: null } }
    }
    const comment = (id: number, at: string): TimelineEvent => ({
      event: "commented",
      id,
      who: "me",
      at,
      body: "self note",
    })
    const T2 = "2026-11-20T12:00:00.000Z"
    const { inbox, store } = makeInbox(client)
    const sync = async (updatedAt: string, reason: string, id: number) => {
      state.inbox = [sighting(updatedAt, reason)]
      state.timelines["o/r#7"] = [
        ...(state.timelines["o/r#7"] ?? []),
        comment(id, updatedAt),
      ]
      await inbox.sync(true)
      await inbox.idle()
      return (await inbox.view()).rows.map((r) => r.id)
    }
    state.timelines["o/r#7"] = []

    // Only own activity, so the first sighting is cleared
    expect(await sync(T0, "author", 1)).toEqual([])
    // Still only own activity in the timeline, but the reason became a
    // mention: something outside the timeline addressed the user
    expect(await sync(T1, "mention", 2)).toEqual(["1"])
    // The next sighting repeats the reason. The earlier sighting is still
    // unresolved, so the thread stays.
    const r3 = await sync(T2, "mention", 3)
    expect(r3).toEqual(["1"])
    expect(store.actionsFor("1").map((a) => a.actor)).toEqual(["own"])
  })

  describe("own-activity and merge rules clear only on complete evidence", () => {
    const at = (minute: number) =>
      `2026-11-20T10:${String(minute).padStart(2, "0")}:00.000Z`
    const prUrl = (n: number) => `https://api.github.com/repos/o/r/pulls/${n}`
    const commentUrl = (id: number) =>
      `https://api.github.com/repos/o/r/issues/comments/${id}`
    const comment = (id: number, who: string, minute: number): TimelineEvent => ({
      event: "commented",
      id,
      who,
      at: at(minute),
      body: "text",
    })
    const merged: TimelineEvent = { event: "merged", id: 900, who: "me", at: at(10) }

    // Each case is a PR first seen at 10:10 with this author, timeline, and
    // latest comment (an issue comment ID that the comment API attributes to `commenter`).
    const cases: {
      name: string
      author: string
      state?: "merged"
      events: TimelineEvent[]
      latest?: { id: number; commenter: string }
      cleared: boolean
    }[] = [
      { name: "own comment", author: "me", events: [comment(1, "me", 5)], cleared: true },
      {
        name: "own comment, latest comment found",
        author: "me",
        events: [comment(1, "me", 5)],
        latest: { id: 1, commenter: "me" },
        cleared: true,
      },
      {
        name: "own push",
        author: "me",
        events: [
          { event: "committed", sha: "def", who: "Me Myself", at: at(4) },
          { event: "head_ref_force_pushed", who: "me", at: at(5) },
        ],
        cleared: true,
      },
      { name: "first sighting with no events", author: "me", events: [], cleared: false },
      {
        name: "latest comment missing from the timeline",
        author: "me",
        events: [comment(1, "me", 5)],
        latest: { id: 2, commenter: "bob" },
        cleared: false,
      },
      {
        name: "undated event by someone else",
        author: "me",
        events: [comment(1, "me", 5), { ...comment(2, "bob", 0), at: null }],
        cleared: false,
      },
      {
        name: "commit by someone else on own PR",
        author: "me",
        events: [
          comment(1, "me", 5),
          { event: "committed", sha: "abc", who: "Alice Smith", at: at(6) },
        ],
        cleared: false,
      },
      {
        name: "own merge",
        author: "alice",
        state: "merged",
        events: [comment(1, "alice", 1), merged],
        latest: { id: 1, commenter: "alice" },
        cleared: true,
      },
      {
        name: "someone else acts at the merge timestamp",
        author: "alice",
        state: "merged",
        events: [comment(1, "alice", 1), merged, comment(2, "bob", 10)],
        cleared: false,
      },
      {
        name: "merge with the latest reply missing from the timeline",
        author: "alice",
        state: "merged",
        events: [comment(1, "alice", 1), merged],
        latest: { id: 3, commenter: "bob" },
        cleared: false,
      },
    ]

    test("clears exactly the threads with complete evidence and sends only their done", async () => {
      const { state, client } = makeFakeGitHub()
      state.inbox = cases.map((c, i) => ({
        ...makeNotification(`c${i}`, at(10), c.author === "me" ? "author" : "comment"),
        subject: {
          title: c.name,
          kind: "PullRequest",
          url: prUrl(100 + i),
          latestCommentUrl: c.latest ? commentUrl(c.latest.id) : null,
        },
      }))
      cases.forEach((c, i) => {
        state.subjects[prUrl(100 + i)] = {
          html_url: `https://github.com/o/r/pull/${100 + i}`,
          user: { login: c.author },
          state: c.state === "merged" ? "closed" : "open",
          merged: c.state === "merged",
        }
        state.timelines[`o/r#${100 + i}`] = c.events
        if (c.latest) {
          state.subjects[commentUrl(c.latest.id)] = { user: { login: c.latest.commenter } }
        }
      })

      const { inbox, store } = makeInbox(client, { mode: "live", undoMs: 5 })
      await inbox.view()
      await inbox.idle()
      await expect.poll(() => store.nextSendAt()).toBeNull()

      const rows = new Set((await inbox.view()).rows.map((r) => r.id))
      const result = cases.map((c, i) => [c.name, !rows.has(`c${i}`)])
      expect(result).toEqual(cases.map((c) => [c.name, c.cleared]))
      expect(state.writes.toSorted()).toEqual(
        cases.flatMap((c, i) => (c.cleared ? [`done c${i}`] : [])).toSorted(),
      )
    })

    test("a sighting judged after a timeline error stays and is not judged as own", async () => {
      tmp = mkdtempSync(join(tmpdir(), "sema-inbox-"))
      const dbPath = join(tmp, "sema.db")
      const { state, client } = makeFakeGitHub()
      state.inbox = [
        {
          ...makeNotification("e", at(10), "author"),
          subject: { title: "e", kind: "PullRequest", url: PR_URL, latestCommentUrl: null },
        },
      ]
      state.subjects[PR_URL] = { ...state.subjects[PR_URL], user: { login: "me" } }
      state.timelineError = new Error("GitHub 403: rate limit exceeded")

      const { inbox, store } = makeInbox(client, { dbPath, mode: "live", undoMs: 5 })
      await inbox.view()
      await inbox.idle()
      await new Promise((r) => setTimeout(r, 30))

      expect((await inbox.view()).rows.map((r) => r.id)).toEqual(["e"])
      expect(state.writes).toEqual([])
      expect(store.actionsFor("e")).toEqual([])
      const raw = new DatabaseSync(dbPath, { readOnly: true })
      const row = raw.prepare("SELECT own FROM sightings").get()!
      raw.close()
      expect(row.own).toBeNull()
    })

    test("undoing an own-activity done brings the thread back", async () => {
      const { state, client } = makeFakeGitHub()
      state.inbox = [
        {
          ...makeNotification("o", at(10), "author"),
          subject: { title: "o", kind: "PullRequest", url: PR_URL, latestCommentUrl: null },
        },
      ]
      state.subjects[PR_URL] = { ...state.subjects[PR_URL], user: { login: "me" } }
      state.timelines["o/r#7"] = [comment(1, "me", 5)]

      const { inbox, store } = makeInbox(client, { mode: "live", undoMs: 5 })
      await inbox.view()
      await inbox.idle()
      await expect.poll(() => store.nextSendAt()).toBeNull()
      expect((await inbox.view()).rows).toEqual([])
      expect(state.writes).toEqual(["done o"])

      inbox.undo(store.actionsFor("o")[0]!.batch)
      expect((await inbox.view()).rows.map((r) => r.id)).toEqual(["o"])
      expect(state.writes).toEqual(["done o"])
    })
  })

  test("a thread's timeline is fetched once for concurrent reads, and a newer stored one wins", async () => {
    const { state, client } = makeFakeGitHub()
    state.inbox = [makeNotification("1")]
    state.timelines["o/r#7"] = [
      { event: "commented", id: 99, who: "bob", at: T0, body: "first" },
    ]
    // The sync and the backfill after it can't fetch the timeline
    state.timelineError = new Error("GitHub 502")
    const { inbox, store } = makeInbox(client)
    await inbox.sync()
    await inbox.idle()
    state.timelineError = null
    // A display read with no stored timeline, twice at once
    const fetches = state.timelineFetches
    const bodies = async () => (await inbox.thread("1"))!.items.map((e) => e.body)
    expect(await Promise.all([bodies(), bodies()])).toEqual([["first"], ["first"]])
    expect(state.timelineFetches).toBe(fetches + 1)

    store.saveTimeline("1", T0, [
      { event: "commented", id: 99, who: "bob", at: T0, body: "first" },
      { event: "commented", id: 100, who: "carol", at: T0, body: "second" },
    ])
    expect(await bodies()).toEqual(["first", "second"])
    expect(state.timelineFetches).toBe(fetches + 1)
  })

  test("keeps the stored detail when the subject and comment are gone", async () => {
    const { state, client } = makeFakeGitHub()
    state.inbox = [makeNotification("g", T0)]
    const { inbox } = makeInbox(client)
    await inbox.view()
    await inbox.idle()
    const before = await inbox.thread("g")
    expect(before).toMatchObject({
      state: "open",
      labels: ["api"],
      body: "Opening **markdown**",
    })
    expect(before!.comment?.body).toBe("Latest comment")

    // getSubject returns null for a 404 or 410
    state.subjects = {}
    state.inbox = [makeNotification("g", T1)]
    inbox.sync()
    await inbox.idle()

    const after = await inbox.thread("g")
    expect(after!.updatedAt).toBe(T1)
    const detail = ({
      url,
      state,
      author,
      labels,
      size,
      body,
      bodyHtml,
      comment,
    }: ThreadContent) => ({ url, state, author, labels, size, body, bodyHtml, comment })
    expect(detail(after!)).toEqual(detail(before!))
  })

  describe("merged-PR sweep acts only on a fresh observation", () => {
    const merge: TimelineEvent = { event: "merged", id: 900, who: "me", at: T0 }
    const reply: TimelineEvent = {
      event: "commented",
      id: 901,
      who: "bob",
      at: T1,
      body: "one more thing",
    }

    // Thread "p" is a merged PR first seen while its timeline fails, so the
    // per-sighting merge rule can't judge it. A stored timeline then ends at
    // the user's merge. The next sync is a 304 or relists the same notification,
    // and GitHub's timeline now has these events.
    const cases = [
      { name: "a 304 listing", unchanged: true, github: [merge], cleared: false },
      {
        name: "a newer reply on GitHub",
        unchanged: false,
        github: [merge, reply],
        cleared: false,
      },
      {
        name: "only the user's merge on GitHub",
        unchanged: false,
        github: [merge],
        cleared: true,
      },
    ]

    test.each(cases)("$name", async ({ unchanged, github, cleared }) => {
      const { state, client } = makeFakeGitHub()
      const n = makeNotification("p", T0, "comment")
      state.inbox = [{ ...n, subject: { ...n.subject, latestCommentUrl: null } }]
      state.subjects[PR_URL] = { ...state.subjects[PR_URL], state: "closed", merged: true }
      state.timelineError = new Error("GitHub 403: rate limit")
      const { inbox, store } = makeInbox(client, { mode: "live", undoMs: 5 })
      await inbox.view()
      await inbox.idle()
      expect((await inbox.view()).rows.map((r) => r.id)).toEqual(["p"])

      state.timelineError = null
      store.saveTimeline("p", T0, [merge])
      state.timelines["o/r#7"] = github
      state.unchanged = unchanged
      inbox.sync()
      await inbox.idle()
      await expect.poll(() => store.nextSendAt()).toBeNull()

      expect((await inbox.view()).rows.map((r) => r.id)).toEqual(cleared ? [] : ["p"])
      expect(state.writes).toEqual(cleared ? ["done p"] : [])
      expect(store.actionsFor("p").map((a) => a.actor)).toEqual(cleared ? ["merged"] : [])
    })
  })

  describe("the merged rule keeps a PR whose notification newly addresses the user", () => {
    const at = (minute: number) =>
      `2026-11-20T10:${String(minute).padStart(2, "0")}:00.000Z`
    const merge: TimelineEvent = { event: "merged", id: 900, who: "me", at: at(5) }

    // Thread "p" is an open PR seen at 10:00 with the reason `before` (not
    // seen then when null), merged by the user at 10:05, and seen again at
    // 10:10 with `reason`
    const cases = [
      { before: "author", reason: "review_requested", cleared: false },
      { before: "author", reason: "mention", cleared: false },
      { before: "review_requested", reason: "review_requested", cleared: true },
      { before: null, reason: "review_requested", cleared: false },
    ]

    describe.each([
      { judged: "on arrival", sweep: false },
      { judged: "by the sweep", sweep: true },
    ])("$judged", ({ sweep }) => {
      test.each(cases)("$before, then $reason", async ({ before, reason, cleared }) => {
        const { state, client } = makeFakeGitHub()
        const { inbox, store } = makeInbox(client, { mode: "live", undoMs: 5 })
        const sync = async () => {
          await inbox.sync()
          await inbox.idle()
        }
        const list = (minute: number, reason: string) => {
          const n = makeNotification("p", at(minute), reason)
          state.inbox = [{ ...n, subject: { ...n.subject, latestCommentUrl: null } }]
        }
        state.timelines["o/r#7"] = []
        if (before) {
          list(0, before)
          await sync()
        }
        state.subjects[PR_URL] = {
          ...state.subjects[PR_URL],
          state: "closed",
          merged: true,
        }
        state.timelines["o/r#7"] = [merge]
        list(10, reason)
        // Without a timeline on arrival, the sweep in the next sync judges it
        if (sweep) state.timelineError = new Error("GitHub 502")
        await sync()
        if (sweep) {
          expect(store.actionsFor("p")).toEqual([])
          state.timelineError = null
          await sync()
        }
        await expect.poll(() => store.nextSendAt()).toBeNull()

        expect((await inbox.view()).rows.map((r) => r.id)).toEqual(cleared ? [] : ["p"])
        expect(state.writes).toEqual(cleared ? ["done p"] : [])
      })
    })
  })

  describe("the merged rule clears a thread the user closed", () => {
    const at = (minute: number) =>
      `2026-11-20T10:${String(minute).padStart(2, "0")}:00.000Z`
    const ISSUE_URL = "https://api.github.com/repos/o/r/issues/7"
    const event = (event: string, who: string, minute: number): TimelineEvent => ({
      event,
      id: 900 + minute,
      who,
      at: at(minute),
    })
    const closed = event("closed", "me", 5)

    // Thread "c" is seen at 10:00 while open, then at 10:10 with `reason` and
    // these events, after which GitHub has it in `state`
    const cases: {
      name: string
      kind: "Issue" | "PullRequest"
      events: TimelineEvent[]
      state?: "closed" | "open"
      merged?: boolean
      reason?: string
      cleared: string | null
    }[] = [
      { name: "a closed issue", kind: "Issue", events: [closed], cleared: "closedByYou" },
      {
        name: "a closed PR",
        kind: "PullRequest",
        events: [closed],
        cleared: "closedByYou",
      },
      {
        name: "a merged PR",
        kind: "PullRequest",
        events: [event("merged", "me", 5), closed],
        merged: true,
        cleared: "mergedByYou",
      },
      {
        name: "someone else's comment after the close",
        kind: "Issue",
        events: [closed, { ...event("commented", "bob", 6), body: "wait" }],
        cleared: null,
      },
      {
        name: "someone else's reopen",
        kind: "Issue",
        events: [closed, event("reopened", "bob", 6)],
        state: "open",
        cleared: null,
      },
      {
        name: "the user's own reopen",
        kind: "Issue",
        events: [closed, event("reopened", "me", 6)],
        state: "open",
        cleared: null,
      },
      {
        name: "a sighting that newly addresses the user",
        kind: "Issue",
        events: [closed],
        reason: "mention",
        cleared: null,
      },
      {
        name: "a close by someone else",
        kind: "Issue",
        events: [event("closed", "bob", 5)],
        cleared: null,
      },
    ]

    const start = (kind: "Issue" | "PullRequest") => {
      const { state, client } = makeFakeGitHub()
      const { inbox, store } = makeInbox(client, { mode: "live", undoMs: 5 })
      const url = kind === "Issue" ? ISSUE_URL : PR_URL
      const list = (minute: number, reason = "subscribed") => {
        const n = makeNotification("c", at(minute), reason)
        state.inbox = [
          { ...n, subject: { ...n.subject, kind, url, latestCommentUrl: null } },
        ]
      }
      const subject = (s: "open" | "closed", merged = false) =>
        (state.subjects[url] = { html_url: "https://github.com/o/r/7", state: s, merged })
      const sync = async () => {
        await inbox.sync()
        await inbox.idle()
        await expect.poll(() => store.nextSendAt()).toBeNull()
      }
      const rows = async () => (await inbox.view()).rows.map((r) => r.id)
      const conditions = () =>
        store.actionsFor("c").map((a) => ("why" in a ? a.why?.condition : a.kind))
      state.timelines["o/r#7"] = []
      return { state, inbox, store, list, subject, sync, rows, conditions }
    }

    describe.each([
      { judged: "on arrival", sweep: false },
      { judged: "by the sweep", sweep: true },
    ])("$judged", ({ sweep }) => {
      test.each(cases)("$name", async (c) => {
        const t = start(c.kind)
        t.subject("open")
        t.list(0)
        await t.sync()
        t.subject(c.state ?? "closed", c.merged)
        t.state.timelines["o/r#7"] = c.events
        t.list(10, c.reason)
        // Without a timeline on arrival, the sweep in the next sync judges it
        if (sweep) t.state.timelineError = new Error("GitHub 502")
        await t.sync()
        if (sweep) {
          expect(t.store.actionsFor("c")).toEqual([])
          t.state.timelineError = null
          await t.sync()
        }
        expect(await t.rows()).toEqual(c.cleared ? [] : ["c"])
        expect(t.state.writes).toEqual(c.cleared ? ["done c"] : [])
        expect(t.conditions()).toEqual(c.cleared ? [c.cleared] : [])
        expect(t.store.actionsFor("c").map((a) => a.actor)).toEqual(
          c.cleared ? ["merged"] : [],
        )
      })
    })

    test("after an undo of its done, the rule leaves the thread for the same close", async () => {
      const t = start("Issue")
      t.subject("closed")
      t.state.timelines["o/r#7"] = [{ ...event("commented", "bob", 0), body: "x" }, closed]
      t.list(10)
      await t.sync()
      expect(await t.rows()).toEqual([])
      t.inbox.undo(t.store.actionsFor("c")[0]!.batch)
      // The user comments on the closed issue
      t.state.timelines["o/r#7"].push({ ...event("commented", "me", 20), body: "note" })
      t.list(20)
      await t.sync()
      expect(await t.rows()).toEqual(["c"])
      expect(t.conditions()).toEqual(["closedByYou", "undo"])
    })

    test("a close after someone else reopened the thread clears it again", async () => {
      const t = start("Issue")
      t.subject("closed")
      t.state.timelines["o/r#7"] = [{ ...event("commented", "bob", 0), body: "x" }, closed]
      t.list(10)
      await t.sync()
      expect(await t.rows()).toEqual([])
      t.subject("open")
      t.state.timelines["o/r#7"].push(event("reopened", "bob", 20))
      t.list(20)
      await t.sync()
      expect(await t.rows()).toEqual(["c"])
      t.subject("closed")
      t.state.timelines["o/r#7"].push(event("closed", "me", 30))
      t.list(30)
      await t.sync()
      expect(await t.rows()).toEqual([])
      expect(t.conditions()).toEqual(["closedByYou", "closedByYou"])
      expect(t.state.writes).toEqual(["done c", "done c"])
    })
  })

  describe("unsubscribed rule clears only quiet activity it judged", () => {
    const at = (minute: number) =>
      `2026-11-20T10:${String(minute).padStart(2, "0")}:00.000Z`
    const comment = (id: number, who: string, minute: number, body = "text") =>
      ({ event: "commented", id, who, at: at(minute), body }) as TimelineEvent

    // Each case mutes thread "m" (first seen at 10:00), then delivers these
    // sightings in order. Each sighting adds its events to the timeline.
    const cases: {
      name: string
      sightings: {
        minute: number
        reason: string
        events?: TimelineEvent[]
        timelineFails?: boolean
      }[]
      cleared: boolean
    }[] = [
      {
        name: "quiet activity",
        sightings: [{ minute: 10, reason: "subscribed", events: [comment(1, "bob", 10)] }],
        cleared: true,
      },
      {
        name: "a reason the rule doesn't know",
        sightings: [{ minute: 10, reason: "new_reason", events: [comment(1, "bob", 10)] }],
        cleared: false,
      },
      {
        name: "quiet activity after an unresolved mention",
        sightings: [
          { minute: 10, reason: "mention", events: [comment(1, "bob", 10)] },
          { minute: 20, reason: "subscribed", events: [comment(2, "carol", 20)] },
        ],
        cleared: false,
      },
      {
        name: "an older quiet sighting arriving after a newer mention",
        sightings: [
          { minute: 20, reason: "mention", events: [comment(1, "bob", 10)] },
          { minute: 10, reason: "subscribed", events: [comment(2, "carol", 20)] },
        ],
        cleared: false,
      },
      {
        name: "quiet activity whose timeline fails",
        sightings: [{ minute: 10, reason: "subscribed", timelineFails: true }],
        cleared: false,
      },
      {
        name: "a quiet reason on a comment that mentions the user",
        sightings: [
          { minute: 10, reason: "subscribed", events: [comment(1, "bob", 10, "@me look")] },
        ],
        cleared: false,
      },
    ]

    test.each(cases)("$name", async ({ sightings, cleared }) => {
      const { state, client } = makeFakeGitHub()
      const sight = (minute: number, reason: string) => {
        const n = makeNotification("m", at(minute), reason)
        state.inbox = [{ ...n, subject: { ...n.subject, latestCommentUrl: null } }]
      }
      sight(0, "subscribed")
      const { inbox, store } = makeInbox(client, { mode: "live", undoMs: 5 })
      const settle = async () => {
        await inbox.idle()
        await expect.poll(() => store.nextSendAt()).toBeNull()
      }
      await inbox.view()
      await settle()
      inbox.act([{ id: "m", updatedAt: at(0) }], "unsubscribe")
      await settle()

      for (const s of sightings) {
        state.timelines["o/r#7"] = [
          ...(state.timelines["o/r#7"] ?? []),
          ...(s.events ?? []),
        ]
        state.timelineError = s.timelineFails ? new Error("GitHub 403: rate limit") : null
        sight(s.minute, s.reason)
        inbox.sync()
        await settle()
      }

      expect((await inbox.view()).rows.map((r) => r.id)).toEqual(cleared ? [] : ["m"])
      expect(state.writes).toEqual([
        "unsubscribe m",
        "done m",
        ...(cleared ? ["done m"] : []),
      ])
      expect(store.actionsFor("m").filter((a) => a.actor === "unsubscribed")).toHaveLength(
        cleared ? 1 : 0,
      )
    })
  })

  describe("a team_mention notification is never cleared by the automatic rules", () => {
    const at = (minute: number) =>
      `2026-11-20T10:${String(minute).padStart(2, "0")}:00.000Z`
    const comment = (id: number, who: string, minute: number): TimelineEvent => ({
      event: "commented",
      id,
      who,
      at: at(minute),
      body: "text",
    })
    const setup = (author: string) => {
      const fake = makeFakeGitHub()
      fake.state.subjects[PR_URL] = {
        ...fake.state.subjects[PR_URL],
        user: { login: author },
      }
      fake.state.timelines["o/r#7"] = []
      const { inbox, store } = makeInbox(fake.client, { mode: "live", undoMs: 5 })
      const sight = async (minute: number, reason: string, events: TimelineEvent[]) => {
        const n = makeNotification("t", at(minute), reason)
        fake.state.inbox = [{ ...n, subject: { ...n.subject, latestCommentUrl: null } }]
        fake.state.timelines["o/r#7"]!.push(...events)
        await inbox.sync()
        await inbox.idle()
        await expect.poll(() => store.nextSendAt()).toBeNull()
        return (await inbox.view()).rows.map((r) => r.id)
      }
      return { ...fake, inbox, store, sight }
    }

    test("the unsubscribed rule, on quiet activity", async () => {
      const { state, inbox, store, sight } = setup("alice")
      expect(await sight(0, "subscribed", [])).toEqual(["t"])
      inbox.act([{ id: "t", updatedAt: at(0) }], "unsubscribe")
      await expect.poll(() => state.writes).toEqual(["unsubscribe t", "done t"])
      expect(await sight(10, "team_mention", [comment(1, "bob", 10)])).toEqual(["t"])
      expect(store.actionsFor("t").map((a) => [a.actor, a.kind])).toEqual([
        ["user", "unsubscribe"],
      ])
      expect(state.writes).toEqual(["unsubscribe t", "done t"])
    })

    test("the own rule, on a first sighting or a later one", async () => {
      const first = setup("me")
      expect(await first.sight(5, "team_mention", [comment(1, "me", 5)])).toEqual(["t"])
      expect(first.store.actionsFor("t")).toEqual([])

      const later = setup("me")
      expect(await later.sight(5, "author", [comment(1, "me", 5)])).toEqual([])
      expect(await later.sight(10, "team_mention", [comment(2, "me", 10)])).toEqual(["t"])
      expect(later.store.actionsFor("t").map((a) => a.actor)).toEqual(["own"])
      expect(later.state.writes).toEqual(["done t"])
    })
  })

  describe("filter rules mark a notification done", () => {
    const at = (minute: number) =>
      `2026-11-20T10:${String(minute).padStart(2, "0")}:00.000Z`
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
    const BOTS = { id: "bots", name: "bots", itemActors: ["ci[bot]"] }
    const TITLE = { id: "bumps", name: "bumps", title: ["bump"], skipIfAddressed: true }
    let mtime = 1_000_000
    const writeRules = (path: string, rules: unknown) => {
      writeFileSync(path, typeof rules === "string" ? rules : JSON.stringify({ rules }))
      mtime += 10
      utimesSync(path, mtime, mtime)
    }
    const setup = (
      rules: unknown,
      opts: {
        author?: string
        repo?: string
        skipRepos?: string[]
        undoMs?: number
        dbPath?: string
      } = {},
    ) => {
      tmp ??= mkdtempSync(join(tmpdir(), "sema-inbox-"))
      const filtersPath = join(tmp, "filters.json")
      if (rules !== null) writeRules(filtersPath, rules)
      const fake = makeFakeGitHub()
      fake.state.subjects[PR_URL] = {
        ...fake.state.subjects[PR_URL],
        user: { login: opts.author ?? "alice" },
      }
      const timeline: TimelineEvent[] = (fake.state.timelines[`${opts.repo ?? "o/r"}#7`] =
        [])
      const { inbox, store } = makeInbox(fake.client, {
        mode: "live",
        undoMs: opts.undoMs ?? 5,
        filtersPath,
        skipRepos: opts.skipRepos,
        dbPath: opts.dbPath,
      })
      const list = (minute: number, reason = "subscribed", title = "Thread t") => {
        const n = makeNotification("t", at(minute), reason, opts.repo)
        fake.state.inbox = [
          { ...n, subject: { ...n.subject, title, latestCommentUrl: null } },
        ]
      }
      const settle = async () => {
        await inbox.sync()
        await inbox.idle()
        await expect.poll(() => store.nextSendAt()).toBeNull()
        return (await inbox.view()).rows.map((r) => r.id)
      }
      const sight = async (
        minute: number,
        events: TimelineEvent[],
        reason?: string,
        title?: string,
      ) => {
        list(minute, reason, title)
        timeline.push(...events)
        return settle()
      }
      /** Each action and the states of its calls */
      const actors = () => {
        const calls = store.callsFor("t")
        return store.actionsFor("t").map((a) => {
          const states = calls.filter((c) => c.actionId === a.id).map((c) => c.state)
          return `${a.actor} ${a.kind} ${states.join(" ") || "none"}`
        })
      }
      return { ...fake, timeline, inbox, store, filtersPath, list, settle, sight, actors }
    }

    test("a title rule matches with or without a timeline, and an item rule only with one", async () => {
      const title = setup([{ id: "bumps", name: "bumps", title: ["bump"] }])
      title.state.timelineError = new Error("GitHub 502")
      expect(await title.sight(0, [], "subscribed", "Bump foo")).toEqual([])
      expect(title.actors()).toEqual(["filter done sent"])
      expect(storedWhy(title.store, "t")).toEqual({
        rule: "bumps",
        name: "bumps",
        condition: "title",
        term: "bump",
        reason: "subscribed",
        title: "Bump foo",
        news: null,
      })

      const items = setup([BOTS])
      items.state.timelineError = new Error("GitHub 502")
      expect(await items.sight(0, [comment(1, "ci[bot]", 0)])).toEqual(["t"])
      items.state.timelineError = null
      expect(await items.sight(5, [comment(2, "ci[bot]", 5)])).toEqual(["t"])
      expect(items.actors()).toEqual([])
    })

    test("an item rule judges the news since the previous sighting, and its done records it", async () => {
      const { sight, actors, store, inbox, state } = setup([BOTS])
      expect(await sight(0, [comment(1, "bob", 0)])).toEqual(["t"])
      expect(actors()).toEqual([])
      inbox.act([{ id: "t", updatedAt: at(0) }], "done")
      await expect.poll(() => state.writes).toEqual(["done t"])
      expect(await sight(5, [comment(2, "ci[bot]", 5)])).toEqual([])
      expect(state.writes).toEqual(["done t", "done t"])
      expect(storedWhy(store, "t", -1)).toEqual({
        rule: "bots",
        name: "bots",
        condition: "itemActors",
        items: 1,
        reason: "subscribed",
        title: "Thread t",
        news: [{ who: "ci[bot]", event: "commented", at: at(5) }],
      })
    })

    test("a why keeps the ten newest items and their total, and the rule judges them all", async () => {
      const bots = Array.from({ length: 30 }, (_, i) => comment(i + 1, "ci[bot]", i))
      const all = setup([BOTS])
      expect(await all.sight(29, bots)).toEqual([])
      expect(storedWhy(all.store, "t")).toEqual({
        rule: "bots",
        name: "bots",
        condition: "itemActors",
        items: 30,
        reason: "subscribed",
        title: "Thread t",
        news: bots.slice(-10).map((e) => ({ who: e.who, event: e.event, at: e.at })),
        newsTotal: 30,
      })

      // Someone else's oldest item, which the why leaves out, still keeps the thread
      const mixed = setup([BOTS])
      expect(await mixed.sight(29, [comment(1, "bob", 0), ...bots.slice(1)])).toEqual(["t"])
      expect(mixed.actors()).toEqual([])
    })

    test("acts only on a thread's sole unresolved sighting", async () => {
      const { sight, actors, inbox } = setup([BOTS])
      expect(await sight(0, [comment(1, "bob", 0)])).toEqual(["t"])
      expect(await sight(5, [comment(2, "ci[bot]", 5)])).toEqual(["t"])
      expect(actors()).toEqual([])

      inbox.act([{ id: "t", updatedAt: at(5) }], "done")
      await expect.poll(() => actors()).toEqual(["user done sent"])
      expect(await sight(10, [comment(3, "ci[bot]", 10)])).toEqual([])
      expect(actors()).toEqual(["user done sent", "filter done sent"])
    })

    test("a rule that skips addressed threads keeps a mention and a team mention", async () => {
      const mention = setup([TITLE])
      const ping = comment(1, "bob", 0, "@me can you look")
      expect(await mention.sight(0, [ping], "subscribed", "Bump foo")).toEqual(["t"])
      expect(mention.actors()).toEqual([])

      const team = setup([TITLE])
      expect(
        await team.sight(0, [comment(1, "bob", 0)], "team_mention", "Bump foo"),
      ).toEqual(["t"])
      expect(team.actors()).toEqual([])
      expect(team.state.writes).toEqual([])
    })

    test("a thread a filter cleared comes back with activity that doesn't match, with everything since the user's clear", async () => {
      const { sight, actors, inbox, state } = setup([BOTS])
      expect(await sight(0, [comment(1, "bob", 0)])).toEqual(["t"])
      inbox.act([{ id: "t", updatedAt: at(0) }], "done")
      await expect.poll(() => state.writes).toEqual(["done t"])
      expect(await sight(5, [comment(2, "ci[bot]", 5)])).toEqual([])
      expect(await sight(10, [comment(3, "carol", 10)])).toEqual(["t"])
      expect(actors()).toEqual(["user done sent", "filter done sent"])
      const content = await inbox.thread("t")
      expect(content!.items.map((e) => [e.key, e.who])).toEqual([
        ["commented:2", "ci[bot]"],
        ["commented:3", "carol"],
      ])
    })

    test("the earlier rules come first: merged, unsubscribed, own, and then filters", async () => {
      const own = setup([BOTS, { id: "all", name: "all", repo: "o/r" }], { author: "me" })
      expect(await own.sight(0, [comment(1, "me", 0)])).toEqual([])
      expect(own.actors()).toEqual(["own done sent"])
      expect(storedWhy(own.store, "t")).toMatchObject({
        rule: "own",
        condition: "onlyYou",
      })

      const unsub = setup([BOTS])
      expect(await unsub.sight(0, [comment(1, "bob", 0)])).toEqual(["t"])
      unsub.inbox.act([{ id: "t", updatedAt: at(0) }], "unsubscribe")
      await expect.poll(() => unsub.state.writes).toEqual(["unsubscribe t", "done t"])
      expect(await unsub.sight(5, [comment(2, "ci[bot]", 5)])).toEqual([])
      expect(unsub.actors()).toEqual([
        "user unsubscribe sent sent",
        "unsubscribed done sent",
      ])
    })

    test("undoing a filter's done brings the thread back", async () => {
      const { sight, inbox, store, actors } = setup([BOTS])
      expect(await sight(0, [comment(1, "ci[bot]", 0)])).toEqual([])
      inbox.undo(store.actionsFor("t")[0]!.batch)
      expect((await inbox.view()).rows.map((r) => r.id)).toEqual(["t"])
      expect(actors()).toEqual(["filter done sent", "user undo none"])
    })

    test("a done that newer activity overtakes before it is sent goes stale", async () => {
      const { list, actors, inbox, state, timeline } = setup([BOTS], { undoMs: 300 })
      list(0)
      timeline.push(comment(1, "ci[bot]", 0))
      await inbox.sync()
      await inbox.idle()
      expect(actors()).toEqual(["filter done waiting"])
      // The sender's sync before sending sees the newer sighting
      list(5)
      timeline.push(comment(2, "bob", 5))
      await expect.poll(() => actors()).toEqual(["filter done stale"])
      expect(state.writes).toEqual([])
    })

    test("a sweep runs when filters.json changes, judging stored timelines fresh for the newest sighting", async () => {
      const log = captureLog()
      const { sight, settle, actors, filtersPath, inbox, state } = setup(null)
      expect(await sight(0, [comment(1, "ci[bot]", 0)])).toEqual(["t"])

      writeRules(filtersPath, "{ not json")
      expect(await settle()).toEqual(["t"])
      expect((await inbox.view()).filterError).toMatch(/^filters.json: /)
      expect(actors()).toEqual([])

      writeRules(filtersPath, [BOTS])
      expect(await settle()).toEqual([])
      expect((await inbox.view()).filterError).toBeNull()
      expect(actors()).toEqual(["filter done sent"])
      expect(state.writes).toEqual(["done t"])
      // The sweep has one line for its dones, and the sync counts them
      expect(log.filter((l) => l.startsWith("action"))).toEqual([
        "action filter done on 1 inbox thread (rules bots)",
      ])
      expect(log).toContainEqual(
        expect.stringMatching(
          /^sync \d+ms: 1 listed, 0 new, rules marked 1 done \(filter 1\)$/,
        ),
      )
    })

    test("a sweep leaves a thread whose stored timeline is behind its newest sighting", async () => {
      const { sight, settle, actors, filtersPath, inbox, state } = setup(null)
      expect(await sight(0, [comment(1, "bob", 0)])).toEqual(["t"])
      inbox.act([{ id: "t", updatedAt: at(0) }], "done")
      await expect.poll(() => state.writes).toEqual(["done t"])
      state.timelineError = new Error("GitHub 502")
      expect(await sight(5, [comment(2, "bob", 5)])).toEqual(["t"])
      // The title matches, which needs no news, but the sweep judges only
      // with a fresh timeline
      writeRules(filtersPath, [{ id: "all", name: "all", title: ["thread"] }])
      expect(await settle()).toEqual(["t"])
      expect(actors()).toEqual(["user done sent"])
    })

    test("a sweep leaves threads in skipped repos, and nothing is sent for them", async () => {
      tmp = mkdtempSync(join(tmpdir(), "sema-inbox-"))
      const dbPath = join(tmp, "sema.db")
      const first = setup(null, { repo: "o/secret", dbPath })
      expect(await first.sight(0, [comment(1, "ci[bot]", 0)])).toEqual(["t"])
      await first.inbox.close()

      const second = setup([BOTS], { repo: "o/secret", dbPath, skipRepos: ["o/secret"] })
      second.timeline.push(comment(1, "ci[bot]", 0))
      second.list(0)
      await second.settle()
      expect(second.actors()).toEqual([])
      expect(second.state.writes).toEqual([])
    })
  })

  test("keeps seen items and timelines across restarts", async () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-inbox-"))
    const dbPath = join(tmp, "sema.db")

    const { state, client } = makeFakeGitHub()
    state.inbox = [makeNotification("1", T0), makeNotification("2", T0)]
    state.timelines["o/r#7"] = [
      { event: "commented", id: 10, who: "ci[bot]", at: T0, body: "build ok" },
    ]

    const { inbox: first } = makeInbox(client, { dbPath })
    await first.view()
    await first.idle()

    const t1 = await first.thread("1")
    expect(t1?.items.map((e) => [e.key, e.seen])).toEqual([["commented:10", false]])
    expect(first.markSeen("1", ["commented:10"])).toBe(true)
    const fetchesBeforeRestart = state.timelineFetches
    await first.close()

    // Reopen on the same DB: seen state and timelines survive without refetching
    const { inbox: second } = makeInbox(client, { dbPath })
    const t2 = await second.thread("1")
    expect(t2?.items[0]?.seen).toBe(true)
    expect(state.timelineFetches).toBe(fetchesBeforeRestart)
    await second.close()
  })

  test("a bad thread ID fails without reaching GitHub, and the schema refuses a bad call", async () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-inbox-"))
    const dbPath = join(tmp, "sema.db")
    const id = "1/../../../user"
    const { state, client } = makeFakeGitHub()
    state.inbox = [makeNotification(id)]
    const sent: string[] = []
    const transport = createGitHubClient(
      { notifications: "tok", read: new Map() },
      async (input, init) => {
        sent.push(`${init?.method} ${String(input)}`)
        return new Response(null, { status: 204 })
      },
    )

    const { inbox, store } = makeInbox(
      { ...client, write: transport.write },
      { dbPath, mode: "live", undoMs: 60_000 },
    )
    await inbox.view()
    await inbox.idle()
    inbox.act(shown(id), "done")
    const raw = new DatabaseSync(dbPath)
    expect(() => raw.exec("UPDATE calls SET kind = NULL")).toThrow(/NOT NULL constraint/)
    expect(() => raw.exec("UPDATE calls SET kind = 'bogus'")).toThrow(/CHECK constraint/)
    raw.exec(`UPDATE calls SET send_at = '${PAST}'`)
    raw.close()
    // The sync's end schedules the call that is now due
    await inbox.sync()
    await expect
      .poll(() => store.callsFor(id).map((c) => [c.state, c.error]))
      .toEqual([["failed", "Refusing write: bad thread ID"]])
    expect(sent).toEqual([])
    expect(state.writes).toEqual([])
  })

  test("calls left waiting by an earlier run expire, are never sent, and are listed", async () => {
    for (const mode of ["simulate", "live"] as const) {
      tmp ??= mkdtempSync(join(tmpdir(), "sema-inbox-"))
      const dbPath = join(tmp, `${mode}.db`)
      const { client } = makeFakeGitHub()
      // Write attempts in order
      const attempts: string[] = []
      const github: GitHubClient = {
        ...client,
        async write(op, id) {
          attempts.push(`${op} ${id}`)
        },
      }
      const { inbox: first } = makeInbox(github, { dbPath, mode, undoMs: 60_000 })
      await first.view()
      await first.idle()
      first.act(shown("1"), "done")
      first.act(shown("2"), "unsubscribe")
      await first.close()
      // Their undo delay has passed by the next run
      new DatabaseSync(dbPath).exec(`UPDATE calls SET send_at = '${PAST}'`)

      const { inbox, store } = makeInbox(github, { dbPath, mode, undoMs: 0 })
      await new Promise((r) => setTimeout(r, 30))
      const error = "Not sent: sema stopped before sending it"
      expect(attempts, mode).toEqual([])
      expect(
        ["1", "2"].flatMap((id) => store.callsFor(id).map((c) => [c.kind, c.state])),
      ).toEqual([
        ["done", "expired"],
        ["unsubscribe", "expired"],
        ["done", "expired"],
      ])
      expect((await inbox.view()).failures).toEqual([
        { id: 1, threadId: "1", title: "Thread 1", call: "done", github: "expired", error },
        {
          id: 2,
          threadId: "2",
          title: "Thread 2",
          call: "unsubscribe",
          github: "expired",
          error,
        },
        { id: 3, threadId: "2", title: "Thread 2", call: "done", github: "expired", error },
      ])
    }
  })

  test("a live send interrupted by a crash is never sent again", async () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-inbox-"))
    const dbPath = join(tmp, "sema.db")
    const { state, client } = makeFakeGitHub()
    const { inbox: first } = makeInbox(client, { dbPath, mode: "live", undoMs: 60_000 })
    await first.view()
    await first.idle()
    first.act(shown("1"), "done")
    first.act(shown("2"), "unsubscribe")
    await first.close()
    // The process died after claiming both threads' first calls
    const raw = new DatabaseSync(dbPath)
    raw.exec(`UPDATE calls SET send_at = '${PAST}';
      UPDATE calls SET state = 'sending', claimed_at = '${new Date().toISOString()}'
        WHERE id IN (SELECT min(id) FROM calls GROUP BY thread_id)`)
    raw.close()

    const { inbox, store } = makeInbox(client, { dbPath, mode: "live", undoMs: 0 })
    await new Promise((r) => setTimeout(r, 30))
    expect(state.writes).toEqual([])
    expect(store.callsFor("1").map((c) => c.state)).toEqual(["unknown"])
    // The done paired with an unsubscribe of unknown outcome is not sent either
    expect(store.callsFor("2").map((c) => [c.kind, c.state, c.error])).toEqual([
      ["unsubscribe", "unknown", null],
      ["done", "expired", "Not sent: sema stopped before sending it"],
    ])

    // Undoing the unsubscribe that may have reached GitHub restores the subscription
    inbox.undo(store.actionsFor("2")[0]!.batch)
    await expect.poll(() => state.writes).toEqual(["subscribe 2"])
  })

  test("an action on a sighting older than the stored one does nothing", async () => {
    const { state, client } = makeFakeGitHub()
    const { inbox, store } = makeInbox(client, { mode: "live", undoMs: 0 })
    await inbox.view()
    await inbox.idle()
    // The page shows thread 1 at T0, then a sync stores T1
    state.inbox = [makeNotification("1", T1), makeNotification("2")]
    inbox.sync()
    await inbox.idle()

    expect(inbox.act(shown("1", "2"), "done")).toEqual({
      batch: null,
      stale: ["1"],
      undoMs: 0,
    })
    expect(store.actionsFor("1")).toEqual([])
    expect(store.actionsFor("2")).toEqual([])
    inbox.act([{ id: "1", updatedAt: T1 }], "done")
    await expect.poll(() => state.writes).toEqual(["done 1"])
  })

  test("undo reverses the batch it is given and reports each thread's outcome", async () => {
    const { state, client } = makeFakeGitHub()
    const { inbox, store } = makeInbox(client, { mode: "live", undoMs: 60_000 })
    await inbox.view()
    await inbox.idle()
    // Two devices act on different threads; the first one's undo comes last
    const first = inbox.act(shown("1"), "done")
    const second = inbox.act(shown("2"), "unsubscribe")
    expect(first.undoMs).toBeGreaterThan(59_000)
    expect(first.undoMs).toBeLessThanOrEqual(60_000)

    expect(inbox.undo(first.batch!)).toEqual([{ id: "1", outcome: "undone" }])
    expect((await inbox.view()).rows.map((r) => r.id)).toEqual(["1"])
    expect(store.callsFor("2").map((c) => c.state)).toEqual(["waiting", "waiting"])
    expect(inbox.undo(first.batch!)).toEqual([{ id: "1", outcome: "nothing" }])
    expect(inbox.undo(second.batch!)).toEqual([{ id: "2", outcome: "undone" }])
    await new Promise((r) => setTimeout(r, 20))
    expect(state.writes).toEqual([])
  })

  test("before sending, the sender syncs and drops a done that newer activity made stale", async () => {
    const { state, client } = makeFakeGitHub()
    const { inbox, store } = makeInbox(client, { mode: "live", undoMs: 30 })
    await inbox.view()
    await inbox.idle()
    inbox.act(shown("1"), "done")
    // GitHub has a newer sighting that sema has not synced yet
    state.inbox = [makeNotification("1", T1), makeNotification("2")]
    await expect.poll(() => store.callsFor("1")[0]?.state).toBe("stale")
    expect(state.writes).toEqual([])
    expect((await inbox.view()).rows.map((r) => [r.id, r.updatedAt])).toContainEqual([
      "1",
      T1,
    ])
  })

  test("a sync error before sending defers the send", async () => {
    const { state, client } = makeFakeGitHub()
    let failListing = false
    const github: GitHubClient = {
      ...client,
      async listInbox(since) {
        if (failListing) throw new Error("GitHub 502 listing notifications")
        return client.listInbox(since)
      },
    }
    const { inbox, store } = makeInbox(github, { mode: "live", undoMs: 10 })
    await inbox.view()
    await inbox.idle()
    failListing = true
    const before = Date.now()
    inbox.act(shown("1"), "done")
    await new Promise((r) => setTimeout(r, 60))
    expect(state.writes).toEqual([])
    const [call] = store.callsFor("1")
    expect(call?.state).toBe("waiting")
    expect(Date.parse(call!.sendAt) - before).toBeGreaterThan(30_000)
  })

  test("a write is not sent once the listing shows its thread in a skipped repo", async () => {
    const { state, client } = makeFakeGitHub()
    const { inbox, store } = makeInbox(client, {
      mode: "live",
      skipRepos: ["o/secret"],
      undoMs: 30,
    })
    await inbox.view()
    await inbox.idle()
    inbox.act(shown("1"), "done")
    // The same thread, at the same sighting, now listed under a skipped repo
    state.inbox = [
      makeNotification("1", T0, "subscribed", "o/secret"),
      makeNotification("2"),
    ]
    await expect.poll(() => store.callsFor("1")[0]?.state).toBe("refused")
    expect(store.callsFor("1")[0]?.error).toBe("Not sent: o/secret is in skipRepos")
    expect(state.writes).toEqual([])
  })

  test("a rate-limited send is retried after Retry-After", async () => {
    const { state, client } = makeFakeGitHub()
    const github: GitHubClient = {
      ...client,
      async write(op, id) {
        state.writes.push(`${op} ${id}`)
        if (state.writes.length === 1) {
          throw Object.assign(new Error("GitHub 429 for done 1"), {
            rateLimit: { retryAfterMs: 50 },
          })
        }
      },
    }
    const { inbox, store } = makeInbox(github, { mode: "live", undoMs: 0 })
    await inbox.view()
    await inbox.idle()
    inbox.act(shown("1"), "done")
    await expect.poll(() => state.writes).toEqual(["done 1"])
    // Retries are at least a second apart
    expect(store.callsFor("1")).toMatchObject([
      { state: "throttled", error: "GitHub 429 for done 1" },
      { state: "waiting", error: null },
    ])
    await expect
      .poll(() => store.callsFor("1").map((c) => c.state), { timeout: 3000 })
      .toEqual(["throttled", "sent"])
    expect(state.writes).toEqual(["done 1", "done 1"])
  })

  describe("a write is sent again only when GitHub throttled it", () => {
    const MIN = 60_000
    /** Rate limit headers whose reset is `seconds` from when they are made */
    const exhausted = (seconds: number) => () => ({
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": `${Math.floor(Date.now() / 1000) + seconds}`,
    })
    const cases: {
      name: string
      status: number
      headers?: Record<string, string> | (() => Record<string, string>)
      body?: string
      state: "throttled" | "failed" | "unknown"
      /** For a retry, how long after the attempt it is due */
      retryMs?: number
    }[] = [
      {
        name: "a 429 with Retry-After",
        status: 429,
        headers: { "retry-after": "120" },
        state: "throttled",
        retryMs: 2 * MIN,
      },
      { name: "a 429 with no delay header", status: 429, state: "throttled", retryMs: MIN },
      {
        name: "a 429 with a malformed Retry-After",
        status: 429,
        headers: { "retry-after": "soon" },
        state: "throttled",
        retryMs: MIN,
      },
      {
        name: "a rate-limit 403 until the reset time",
        status: 403,
        headers: exhausted(600),
        body: "API rate limit exceeded",
        state: "throttled",
        retryMs: 10 * MIN,
      },
      {
        name: "a rate-limit 403 whose reset time is past",
        status: 403,
        headers: exhausted(-600),
        body: "API rate limit exceeded",
        state: "throttled",
        retryMs: MIN,
      },
      {
        name: "a secondary rate-limit 403",
        status: 403,
        body: "You have exceeded a secondary rate limit",
        state: "throttled",
        retryMs: MIN,
      },
      {
        name: "an unrelated 403",
        status: 403,
        body: "Resource not accessible by personal access token",
        state: "failed",
      },
      {
        name: "a 422 with Retry-After",
        status: 422,
        headers: { "retry-after": "5" },
        state: "failed",
      },
      {
        name: "a 503 with Retry-After",
        status: 503,
        headers: { "retry-after": "5" },
        state: "unknown",
      },
      { name: "a 500", status: 500, state: "unknown" },
    ]

    test.each(cases)("$name", async ({ status, headers, body, state, retryMs }) => {
      const { client } = makeFakeGitHub()
      let attempts = 0
      const transport = createGitHubClient(
        { notifications: "tok", read: new Map() },
        async () => {
          attempts++
          return new Response(body ?? "{}", {
            status,
            headers: typeof headers === "function" ? headers() : headers,
          })
        },
      )
      const { inbox, store } = makeInbox(
        { ...client, write: transport.write },
        { mode: "live", undoMs: 0 },
      )
      await inbox.view()
      await inbox.idle()
      const before = Date.now()
      inbox.act(shown("1"), "done")
      await expect.poll(() => store.callsFor("1")[0]?.error).toMatch(`GitHub ${status}`)
      await new Promise((r) => setTimeout(r, 50))

      const [call, retry] = store.callsFor("1")
      expect(call?.state).toBe(state)
      expect(attempts).toBe(1)
      // Only a throttled call has a new call that retries it
      expect(retry?.state).toBe(retryMs ? "waiting" : undefined)
      if (retryMs) {
        expect(Date.parse(retry!.sendAt) - before).toBeGreaterThan(retryMs - 2000)
        expect(Date.parse(retry!.sendAt) - before).toBeLessThan(retryMs + 2000)
      }
    })
  })

  test("a failed send is shown and not retried, and a failed unsubscribe stops its done", async () => {
    const { state, client } = makeFakeGitHub()
    const github: GitHubClient = {
      ...client,
      async write(op, id) {
        state.writes.push(`${op} ${id}`)
        throw new Error(`GitHub 422 for ${op} ${id}: nope`)
      },
    }
    const { inbox, store } = makeInbox(github, { mode: "live", undoMs: 0 })
    await inbox.view()
    await inbox.idle()
    inbox.act(shown("1"), "unsubscribe")
    await expect.poll(() => store.callsFor("1")[1]?.state).toBe("blocked")
    await new Promise((r) => setTimeout(r, 30))
    expect(state.writes).toEqual(["unsubscribe 1"])
    expect((await inbox.view()).failures).toEqual([
      {
        id: 1,
        threadId: "1",
        title: "Thread 1",
        call: "unsubscribe",
        github: "failed",
        error: "GitHub 422 for unsubscribe 1: nope",
      },
      {
        id: 2,
        threadId: "1",
        title: "Thread 1",
        call: "done",
        github: "blocked",
        error: "Not sent: the unsubscribe before it is failed",
      },
    ])

    // Undoing the batch takes its failures off the list
    inbox.undo(store.actionsFor("1")[0]!.batch)
    expect((await inbox.view()).failures).toEqual([])
  })

  describe("Retry", () => {
    /** A live inbox whose writes fail with the errors in `errors`, in order,
     *  and then succeed */
    const start = async (errors: Error[] = [], dbPath?: string) => {
      const { state, client } = makeFakeGitHub()
      const github: GitHubClient = {
        ...client,
        async write(op, id) {
          state.writes.push(`${op} ${id}`)
          const error = errors.shift()
          if (error) throw error
        },
      }
      const { inbox, store } = makeInbox(github, { dbPath, mode: "live", undoMs: 0 })
      await inbox.view()
      await inbox.idle()
      const failures = async () => (await inbox.view()).failures
      const calls = (id: string) =>
        store.callsFor(id).map((c) => [c.actionId, c.kind, c.state])
      return { state, inbox, store, failures, calls }
    }

    /** A database whose calls for `act` on thread `id` expired */
    const expired = async (id: string, act: "done" | "unsubscribe") => {
      tmp = mkdtempSync(join(tmpdir(), "sema-inbox-"))
      const dbPath = join(tmp, "sema.db")
      const first = makeInbox(makeFakeGitHub().client, {
        dbPath,
        mode: "live",
        undoMs: 60_000,
      })
      await first.inbox.view()
      await first.inbox.idle()
      first.inbox.act(shown(id), act)
      await first.inbox.close()
      return dbPath
    }

    test("of a failed done sends it once, as a new call of the same action, and the failure goes away", async () => {
      const t = await start([new Error("GitHub 422: nope")])
      t.inbox.act(shown("1"), "done")
      await expect.poll(t.failures).toMatchObject([{ call: "done", github: "failed" }])
      const [failure] = await t.failures()
      expect(t.inbox.retry(failure!.id)).toBe("queued")
      // A second request for the same failure does nothing
      expect(t.inbox.retry(failure!.id)).toBe("nothing")
      await expect.poll(() => t.state.writes).toEqual(["done 1", "done 1"])
      await expect.poll(t.failures).toEqual([])
      const [action] = t.store.actionsFor("1")
      expect(t.store.actionsFor("1")).toHaveLength(1)
      expect(t.calls("1")).toEqual([
        [action!.id, "done", "failed"],
        [action!.id, "done", "sent"],
      ])
      await new Promise((r) => setTimeout(r, 30))
      expect(t.state.writes).toEqual(["done 1", "done 1"])
    })

    test("of an expired unsubscribe sends the unsubscribe and then the done", async () => {
      const t = await start([], await expired("2", "unsubscribe"))
      const listed = await t.failures()
      expect(listed.map((f) => [f.call, f.github])).toEqual([
        ["unsubscribe", "expired"],
        ["done", "expired"],
      ])
      expect(t.inbox.retry(listed[1]!.id)).toBe("queued")
      expect(t.inbox.retry(listed[0]!.id)).toBe("nothing")
      await expect.poll(() => t.state.writes).toEqual(["unsubscribe 2", "done 2"])
      await expect.poll(t.failures).toEqual([])
    })

    test("of a done whose sighting is no longer the newest ends stale and sends nothing", async () => {
      const t = await start([], await expired("1", "done"))
      const [failure] = await t.failures()
      // GitHub has newer activity that sema has not synced yet
      t.state.inbox = [makeNotification("1", T1), makeNotification("2")]
      expect(t.inbox.retry(failure!.id)).toBe("queued")
      await expect.poll(() => t.store.callsFor("1").at(-1)?.state).toBe("stale")
      expect(t.state.writes).toEqual([])
      expect(await t.failures()).toEqual([])
    })

    test("of a call whose outcome is unknown is refused and sends nothing", async () => {
      const t = await start([
        Object.assign(new Error("GitHub 502"), { unknownOutcome: true }),
      ])
      t.inbox.act(shown("1"), "done")
      await expect.poll(t.failures).toMatchObject([{ github: "unknown" }])
      const [failure] = await t.failures()
      expect(t.inbox.retry(failure!.id)).toBe("unknown")
      await new Promise((r) => setTimeout(r, 30))
      expect(t.state.writes).toEqual(["done 1"])
      expect(await t.failures()).toEqual([failure])
    })
  })

  describe("an undo while its unsubscribe is in flight", () => {
    const cases: {
      name: string
      /** How the unsubscribe ends: sent, or the error it fails with */
      error: Error | null
      unsubscribe: string
      subscribe: string
      writes: string[]
      failures: { github: string; error: string }[]
    }[] = [
      {
        name: "sends the subscribe once the unsubscribe is sent",
        error: null,
        unsubscribe: "sent",
        subscribe: "sent",
        writes: ["unsubscribe 1", "subscribe 1"],
        failures: [],
      },
      {
        name: "sends no subscribe and lists nothing when the unsubscribe failed, since GitHub kept the subscription",
        error: new Error("GitHub 422 for unsubscribe 1: nope"),
        unsubscribe: "failed",
        subscribe: "blocked",
        writes: ["unsubscribe 1"],
        failures: [],
      },
      {
        name: "blocks the subscribe and lists it when the unsubscribe's outcome is unknown",
        error: Object.assign(new Error("GitHub 502 for unsubscribe 1"), {
          unknownOutcome: true,
        }),
        unsubscribe: "unknown",
        subscribe: "blocked",
        writes: ["unsubscribe 1"],
        failures: [
          { github: "blocked", error: "Not sent: the unsubscribe before it is unknown" },
        ],
      },
      {
        // The subscribe holds the channel's one waiting call, so the throttled
        // unsubscribe gets no retry, and GitHub refused it
        name: "sends nothing more and lists nothing when the unsubscribe was throttled, since GitHub kept the subscription",
        error: Object.assign(new Error("GitHub 429 for unsubscribe 1"), {
          rateLimit: { retryAfterMs: 0 },
        }),
        unsubscribe: "throttled",
        subscribe: "blocked",
        writes: ["unsubscribe 1"],
        failures: [],
      },
    ]

    test.each(cases)(
      "$name",
      async ({ error, unsubscribe, subscribe, writes, failures }) => {
        const { state, client } = makeFakeGitHub()
        const unsubscribed = Promise.withResolvers<void>()
        const github: GitHubClient = {
          ...client,
          async write(op, id) {
            state.writes.push(`${op} ${id}`)
            // GitHub holds the unsubscribe until the test lets it end
            if (op === "unsubscribe") await unsubscribed.promise
          },
        }
        const { inbox, store } = makeInbox(github, { mode: "live", undoMs: 20 })
        await inbox.view()
        await inbox.idle()
        const { batch } = inbox.act(shown("1"), "unsubscribe")
        await expect.poll(() => state.writes).toEqual(["unsubscribe 1"])

        expect(inbox.undo(batch!)).toEqual([{ id: "1", outcome: "alreadySent" }])
        if (error) unsubscribed.reject(error)
        else unsubscribed.resolve()
        await expect
          .poll(() => store.callsFor("1").map((c) => [c.kind, c.state]), {
            timeout: 3000,
          })
          .toEqual([
            ["unsubscribe", unsubscribe],
            ["done", "cancelled"],
            ["subscribe", subscribe],
          ])
        await new Promise((r) => setTimeout(r, 50))
        expect(state.writes).toEqual(writes)
        expect((await inbox.view()).failures).toEqual(
          failures.map((f) => ({
            id: 3,
            threadId: "1",
            title: "Thread 1",
            call: "subscribe",
            ...f,
          })),
        )
      },
    )
  })

  test("a delivered call whose outcome can't be recorded is unknown and never sent again", async () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-inbox-"))
    const dbPath = join(tmp, "sema.db")
    const { state, client } = makeFakeGitHub()
    const { inbox, store } = makeInbox(client, { dbPath, mode: "live", undoMs: 0 })
    await inbox.view()
    await inbox.idle()
    vi.spyOn(store, "finish").mockImplementationOnce(() => {
      throw new Error("database is locked")
    })
    inbox.act(shown("1"), "done")
    await expect.poll(() => state.writes).toEqual(["done 1"])
    await new Promise((r) => setTimeout(r, 30))
    expect(store.callsFor("1").map((c) => c.state)).toEqual(["sending"])
    await inbox.close()

    const { store: reopened } = makeInbox(client, { dbPath, mode: "live", undoMs: 0 })
    await new Promise((r) => setTimeout(r, 30))
    expect(reopened.callsFor("1").map((c) => c.state)).toEqual(["unknown"])
    expect(state.writes).toEqual(["done 1"])
  })

  test("a request that fails without a response has an unknown outcome", async () => {
    const { state, client } = makeFakeGitHub()
    const transport = createGitHubClient(
      { notifications: "tok", read: new Map() },
      async () => {
        state.writes.push("request")
        throw new TypeError("fetch failed")
      },
    )
    const { inbox, store } = makeInbox(
      { ...client, write: transport.write },
      { mode: "live", undoMs: 0 },
    )
    await inbox.view()
    await inbox.idle()
    inbox.act(shown("1"), "done")
    await expect.poll(() => store.callsFor("1")[0]?.state).toBe("unknown")
    await new Promise((r) => setTimeout(r, 30))
    expect(state.writes).toEqual(["request"])
  })

  test("close waits for an in-flight write and records its outcome", async () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-inbox-"))
    const dbPath = join(tmp, "sema.db")
    const { state, client } = makeFakeGitHub()
    let release = () => {}
    const gate = new Promise<void>((r) => (release = r))
    const github: GitHubClient = {
      ...client,
      async write(op, id) {
        state.writes.push(`${op} ${id}`)
        await gate
      },
    }
    const { inbox } = makeInbox(github, { dbPath, mode: "live", undoMs: 0 })
    await inbox.view()
    await inbox.idle()
    inbox.act(shown("1"), "done")
    await expect.poll(() => state.writes).toEqual(["done 1"])

    let closed = false
    const closing = inbox.close().then(() => (closed = true))
    await new Promise((r) => setTimeout(r, 20))
    expect(closed).toBe(false)
    release()
    await closing

    const { store } = makeInbox(client, { dbPath, mode: "live" })
    expect(store.callsFor("1").map((c) => c.state)).toEqual(["sent"])
    expect(state.writes).toEqual(["done 1"])
  })

  describe("background sync", () => {
    const MIN = 60_000
    const IDLE = 15 * MIN
    beforeEach(() => vi.useFakeTimers())
    afterEach(() => vi.useRealTimers())

    /** An inbox that syncs every IDLE with no page open, and when it listed
     *  notifications, in ms since it started */
    const start = (
      opts: { mode?: Mode; undoMs?: number; idleSyncMs?: number } = {},
      setup: (state: ReturnType<typeof makeFakeGitHub>["state"]) => void = () => {},
    ) => {
      const fake = makeFakeGitHub()
      setup(fake.state)
      const t0 = Date.now()
      const { inbox, store } = makeInbox(fake.client, { idleSyncMs: IDLE, ...opts })
      const after = async (ms: number) => {
        await vi.advanceTimersByTimeAsync(ms)
        await inbox.idle()
      }
      const listed = () => fake.state.listings.map((t) => t - t0)
      return { ...fake, inbox, store, after, listed }
    }

    test("syncs at startup, then every idle interval with no page open", async () => {
      const { inbox, after, listed } = start()
      await inbox.idle()
      expect(listed()).toEqual([0])
      await after(IDLE - 1)
      expect(listed()).toEqual([0])
      await after(1)
      expect(listed()).toEqual([0, IDLE])
      await after(IDLE)
      expect(listed()).toEqual([0, IDLE, 2 * IDLE])
    })

    test("a page asking soon after a sync moves the next one to the poll interval", async () => {
      const { inbox, after, listed } = start()
      await inbox.idle()
      await after(MIN / 2)
      await inbox.view()
      await inbox.idle()
      expect(listed()).toEqual([0])
      await after(MIN / 2 - 1)
      expect(listed()).toEqual([0])
      await after(1)
      expect(listed()).toEqual([0, MIN])
    })

    test("a page asking when the data is stale syncs at once, and the schedule falls back to idle once it stops asking", async () => {
      const { inbox, after, listed } = start()
      await inbox.idle()
      await after(5 * MIN)
      await inbox.view()
      await inbox.idle()
      expect(listed()).toEqual([0, 5 * MIN])
      // The page asks every 30 seconds until minute 8
      for (let i = 0; i < 6; i++) {
        await after(MIN / 2)
        await inbox.view()
      }
      expect(listed()).toEqual([0, 5, 6, 7, 8].map((m) => m * MIN))
      // A page that asked within 90 seconds still counts as open
      await after(MIN)
      await after(MIN)
      expect(listed()).toEqual([0, 5, 6, 7, 8, 9].map((m) => m * MIN))
      // Minute 10 is now, so the next sync is 14 minutes away
      await after(IDLE - MIN - 1)
      expect(listed()).toEqual([0, 5, 6, 7, 8, 9].map((m) => m * MIN))
      await after(1)
      expect(listed()).toEqual([0, 5, 6, 7, 8, 9, 9 + 15].map((m) => m * MIN))
    })

    test("GitHub's poll interval wins over shorter intervals", async () => {
      const { inbox, after, listed } = start({}, (state) => (state.pollSeconds = 20 * 60))
      await inbox.idle()
      await after(IDLE)
      expect(listed()).toEqual([0])
      // Neither a page asking nor stale data syncs sooner
      await inbox.view()
      await after(5 * MIN - 1)
      await inbox.view()
      expect(listed()).toEqual([0])
      await after(1)
      expect(listed()).toEqual([0, 20 * MIN])
      await after(20 * MIN)
      expect(listed()).toEqual([0, 20 * MIN, 40 * MIN])
    })

    test("a failed sync is shown and followed by another at the idle interval", async () => {
      const { state, inbox, after, listed } = start({}, (state) => {
        state.listingError = new Error("GitHub 502 listing notifications: bad gateway")
      })
      await inbox.idle()
      await after(IDLE - 1)
      expect(listed()).toEqual([0])
      await after(1)
      expect(listed()).toEqual([0, IDLE])
      expect((await inbox.view()).error).toBe(
        "GitHub 502 listing notifications: bad gateway",
      )

      state.listingError = null
      await after(MIN)
      expect(listed()).toEqual([0, IDLE, IDLE + MIN])
      expect((await inbox.view()).error).toBeNull()
    })

    test("a rate-limited sync waits until GitHub's retry time", async () => {
      const { state, inbox, after, listed } = start({}, (state) => {
        state.listingError = Object.assign(new Error("GitHub 429 listing notifications"), {
          rateLimit: { retryAfterMs: 40 * MIN },
        })
      })
      await inbox.idle()
      state.listingError = null
      await after(IDLE)
      await inbox.view()
      await after(40 * MIN - IDLE - 1)
      expect(listed()).toEqual([0])
      await after(1)
      expect(listed()).toEqual([0, 40 * MIN])
    })

    test("with background sync off, nothing syncs until a page asks", async () => {
      const { inbox, after, listed } = start({ idleSyncMs: 0 })
      await after(2 * IDLE)
      expect(listed()).toEqual([])
      await inbox.view()
      await inbox.idle()
      expect(listed()).toEqual([2 * IDLE])
    })

    test("close leaves no timer and starts no sync", async () => {
      const { inbox, after, listed } = start()
      await inbox.idle()
      await inbox.view()
      await inbox.close()
      expect(vi.getTimerCount()).toBe(0)
      await after(2 * IDLE)
      expect(listed()).toEqual([0])
    })

    test("a live send due while a rate-limited listing waits holds until GitHub's retry time", async () => {
      const { state, inbox, store, after, listed } = start({ mode: "live", undoMs: 10_000 })
      await inbox.idle()
      await after(MIN)
      state.listingError = Object.assign(new Error("GitHub 429 listing notifications"), {
        rateLimit: { retryAfterMs: 40 * MIN },
      })
      await inbox.sync()
      state.listingError = null
      inbox.act(shown("1"), "done")
      await after(10_000)
      expect(listed()).toEqual([0, MIN])
      expect(state.writes).toEqual([])
      expect(store.callsFor("1")[0]).toMatchObject({ state: "waiting" })
      await after(40 * MIN - 10_001)
      expect(listed()).toEqual([0, MIN])
      expect(state.writes).toEqual([])
      await after(1)
      expect(listed().slice(0, 3)).toEqual([0, MIN, 41 * MIN])
      await after(1000)
      expect(state.writes).toEqual(["done 1"])
      expect(store.callsFor("1")[0]?.state).toBe("sent")
    })

    test("a rate-limited sync before a live send holds the send until GitHub's retry time", async () => {
      const { state, inbox, store, after, listed } = start({ mode: "live", undoMs: 10_000 })
      await inbox.idle()
      await after(MIN)
      state.listingError = Object.assign(new Error("GitHub 429 listing notifications"), {
        rateLimit: { retryAfterMs: 40 * MIN },
      })
      inbox.act(shown("1"), "done")
      await after(10_000)
      const sent = MIN + 10_000
      expect(listed()).toEqual([0, sent])
      state.listingError = null
      await after(40 * MIN - 1)
      expect(listed()).toEqual([0, sent])
      expect(state.writes).toEqual([])
      expect(store.callsFor("1")[0]).toMatchObject({ state: "waiting" })
      await after(1)
      expect(listed().slice(0, 3)).toEqual([0, sent, sent + 40 * MIN])
      await after(1000)
      expect(state.writes).toEqual(["done 1"])
    })

    test("in live mode, a send syncs first and that sync replaces the scheduled one", async () => {
      const { state, inbox, after, listed } = start({ mode: "live", undoMs: 10_000 })
      await inbox.idle()
      await after(MIN)
      inbox.act(shown("1"), "done")
      await after(10_000)
      const sent = MIN + 10_000
      expect(state.writes).toEqual(["done 1"])
      expect(listed()).toEqual([0, sent])
      await after(IDLE - 1)
      expect(listed()).toEqual([0, sent])
      await after(1)
      expect(listed()).toEqual([0, sent, sent + IDLE])
    })
  })

  describe("log", () => {
    /** A notification for a thread with no number, which the log names by its id */
    const discussion = (id: string): ThreadNotification => ({
      ...makeNotification(id),
      subject: {
        title: `Thread ${id}`,
        kind: "Discussion",
        url: null,
        latestCommentUrl: null,
      },
    })
    const only = (log: string[], prefix: RegExp) => log.filter((l) => prefix.test(l))

    test("has one line per sync: what GitHub listed, the new sightings, the rules' dones, and its time", async () => {
      const log = captureLog()
      const { state, client } = makeFakeGitHub()
      const own = makeNotification("own", T0, "author")
      state.inbox = [
        { ...own, subject: { ...own.subject, latestCommentUrl: null } },
        discussion("d"),
      ]
      state.subjects[PR_URL] = { ...state.subjects[PR_URL], user: { login: "me" } }
      state.timelines["o/r#7"] = [
        { event: "commented", id: 1, who: "me", at: T0, body: "x" },
      ]
      const { inbox } = makeInbox(client)
      await inbox.sync()
      state.unchanged = true
      await inbox.sync()
      state.listingError = new Error("GitHub 401 listing notifications: Bad credentials")
      await inbox.sync()
      expect(only(log, /^(stderr: )?(sync|action) /)).toEqual([
        "action own done o/r#7",
        expect.stringMatching(
          /^sync \d+ms: 2 listed, 2 new, rules marked 1 done \(own 1\)$/,
        ),
        expect.stringMatching(/^sync \d+ms: not modified$/),
        expect.stringMatching(
          /^stderr: sync \d+ms failed: GitHub 401 listing notifications: Bad credentials$/,
        ),
      ])
    })

    test("has one line per action and per call an action ends", async () => {
      const log = captureLog()
      const { state, client } = makeFakeGitHub()
      state.inbox = [makeNotification("1"), discussion("d")]
      const { inbox } = makeInbox(client, { undoMs: 1000 })
      await inbox.sync()
      const { batch } = inbox.act(shown("1", "d"), "unsubscribe")
      inbox.undo(batch!)
      expect(only(log, /^(action|call) /)).toEqual([
        "action user unsubscribe o/r#7",
        "action user unsubscribe d",
        "action user undo o/r#7",
        "call unsubscribe o/r#7 cancelled",
        "call done o/r#7 cancelled",
        "action user undo d",
        "call unsubscribe d cancelled",
        "call done d cancelled",
      ])
    })

    test("has one line per call that ends: sent, failed with its error, expired, and simulated", async () => {
      const log = captureLog()
      const { state, client } = makeFakeGitHub()
      state.inbox = [makeNotification("1"), discussion("2")]
      const github: GitHubClient = {
        ...client,
        async write(op, id) {
          if (id === "2") throw new Error("GitHub 422: nope")
          state.writes.push(`${op} ${id}`)
        },
      }
      const live = makeInbox(github, { mode: "live", undoMs: 0 })
      await live.inbox.sync()
      live.inbox.act(shown("1", "2"), "done")
      await expect.poll(() => live.store.callsFor("2")[0]?.state).toBe("failed")

      // A call still waiting when sema stops expires when the database opens again
      tmp = mkdtempSync(join(tmpdir(), "sema-inbox-"))
      const dbPath = join(tmp, "sema.db")
      const stopped = makeInbox(client, { dbPath, undoMs: 60_000 })
      await stopped.inbox.sync()
      stopped.inbox.act(shown("1"), "done")
      await stopped.inbox.close()
      const reopened = makeInbox(client, { dbPath, undoMs: 0 })
      reopened.inbox.act(shown("2"), "done")
      await expect.poll(() => reopened.store.callsFor("2")[0]?.state).toBe("simulated")

      expect(only(log, /^(stderr: )?call /)).toEqual([
        "call done o/r#7 sent",
        "stderr: call done 2 failed: GitHub 422: nope",
        "call done o/r#7 expired: Not sent: sema stopped before sending it",
        "call done 2 simulated",
      ])
    })
  })
})
