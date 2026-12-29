import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest"
import {
  COMMENT_URL,
  HEAD_SHA,
  makeFakeGitHub,
  makeNotification,
  PR_URL,
  T0,
  type Mergeable,
  T1,
  vercelBody,
} from "./fake-github.ts"
import {
  createGitHubClient,
  gitHubError,
  type GitHubClient,
  type Subject,
} from "./github.ts"
import { failedRunTitle, Inbox } from "./inbox.ts"
import {
  closedByOwn,
  foundSince,
  hasLatestComment,
  itemKey,
  newsOf,
  onlyOwn,
  readByOwn,
} from "./judge.ts"
import { Store } from "./store.ts"
import { captureLog } from "./test-log.ts"
import {
  CLOSED,
  MERGED,
  type ChangedFile,
  type ThreadContent,
  type ThreadNotification,
  type TimelineEvent,
  type Mode,
  type WorkflowRun,
} from "./types.ts"

/** The store the last test inbox was made with */
let lastStore: Store | null = null

/** Sema's id for the thread of the notification with GitHub's id
 *  `notification`, in the store the last test inbox was made with, or 0 when
 *  there is none */
const id = (notification: string) => lastStore?.threadOf(notification) ?? 0

/** The id of a thread's sighting at `updatedAt`, which the page has when it
 *  shows the thread at that sighting, in the store the last test inbox was
 *  made with, or 0 when there is none */
const arrivedAt = (id: number, updatedAt: string) =>
  lastStore?.sightingAt(id, updatedAt) ?? 0

/** Threads as the page shows them at their first sighting */
const shown = (...ids: number[]) => ids.map((id) => ({ id, arrived: arrivedAt(id, T0) }))

/** Why the rule that took a thread's `i`th action acted */
const storedWhy = (store: Store, id: number, i = 0) => {
  const a = store.actionsFor(id).at(i)
  return a && "why" in a ? a.why : null
}

/** Modified files at `paths`, each with one line added and one removed */
const modified = (...paths: string[]): ChangedFile[] =>
  paths.map((path) => ({ path, status: "modified", additions: 1, deletions: 1 }))

/** Each of a thread's actions, as its actor and kind */
const kinds = (store: Store, id: number) =>
  store.actionsFor(id).map((a) => [a.actor, a.kind])

const batchOf = (acted: ReturnType<Inbox["act"]>) => {
  if (acted.batch === undefined) throw new Error(`refused: ${JSON.stringify(acted)}`)
  return acted.batch
}

/** The test inboxes' undo window */
const UNDO_MS = 20

/** Wait until past the deadline of the actions taken so far, and their sends */
const pastDeadline = async (inbox: Inbox) => {
  await new Promise((r) => setTimeout(r, UNDO_MS + 10))
  await inbox.idle()
}

/** Timestamp `minute` minutes past 2026-11-20T10:00Z */
const at = (minute: number) => `2026-11-20T10:${String(minute).padStart(2, "0")}:00.000Z`

const prUrl = (n: number) => `https://api.github.com/repos/o/r/pulls/${n}`

const comment = (
  id: number,
  who: string,
  when: number | string,
  body = "text",
): TimelineEvent => ({
  event: "commented",
  id,
  who,
  at: typeof when === "number" ? at(when) : when,
  body,
})

/** An event with no text, such as a close, at `minute` past 10:00 */
const event = (event: string, who: string, minute: number): TimelineEvent => ({
  event,
  id: 900 + minute,
  who,
  at: at(minute),
})

/** A notification without `latestCommentUrl`, for threads judged from their timeline */
const prSighting = (
  id: string,
  when: number | string = T0,
  reason = "subscribed",
  opts: {
    repo?: string
    privateRepo?: boolean
    subject?: Partial<ThreadNotification["subject"]>
  } = {},
): ThreadNotification => {
  const n = makeNotification(
    id,
    typeof when === "number" ? at(when) : when,
    reason,
    opts.repo,
  )
  return {
    ...n,
    ...(opts.privateRepo !== undefined && { privateRepo: opts.privateRepo }),
    subject: { ...n.subject, latestCommentUrl: null, ...opts.subject },
  }
}

/** Visible inbox row IDs */
const rowIds = async (inbox: Inbox) => (await inbox.view()).rows.map((r) => r.id)

/** Sync and wait for background work to settle */
const syncIdle = async (inbox: Inbox, force?: boolean) => {
  await inbox.sync(force)
  await inbox.idle()
}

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
      fineGrainedOwners?: string[]
    } = {},
  ) => {
    const store = new Store(opts.dbPath ?? ":memory:", opts.mode ?? "simulate")
    lastStore = store
    const inbox = new Inbox({
      store,
      github,
      skipRepos: opts.skipRepos,
      filtersPath: opts.filtersPath,
      undoMs: opts.undoMs ?? UNDO_MS,
      idleSyncMs: opts.idleSyncMs,
      fineGrainedOwners: opts.fineGrainedOwners,
    })
    openInboxes.push(inbox)
    return { inbox, store }
  }

  afterEach(async () => {
    await Promise.all(openInboxes.splice(0).map((i) => i.close()))
    if (tmp) rmSync(tmp, { recursive: true, force: true })
    tmp = null
  })

  test("a held action cannot change the version of a snapshot already being built", async () => {
    const fake = makeFakeGitHub()
    const { inbox } = makeInbox(fake.client)
    await syncIdle(inbox)
    const row = (await inbox.view()).rows[0]!
    const before = inbox.view()
    inbox.act([row], "done")
    const after = await inbox.view()
    expect((await before).rows).toContainEqual(row)
    expect(after.rows).not.toContainEqual(row)
    expect(after.version).toBeGreaterThan((await before).version)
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
    expect(v.rows.map((r) => r.id)).toEqual([id("1")])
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
    const content = await inbox.pages.thread(id("1"))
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

  test("a forced sync that joins a queued one lists in full", async () => {
    const { state, client } = makeFakeGitHub()
    const { inbox } = makeInbox(client)
    await inbox.sync()
    void inbox.sync()
    await inbox.sync(true)
    expect(state.listedSince).toEqual([null, null])
  })

  test("thread items link review comments to their review and the comment they reply to", async () => {
    const { state, client } = makeFakeGitHub()
    state.inbox = [makeNotification("1", T1)]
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
    const content = await inbox.pages.thread(id("1"))
    expect(content!.items.map((e) => [e.key, e.review, e.replyTo])).toEqual([
      ["review_comment:5", "reviewed:50", undefined],
      ["reviewed:50", undefined, undefined],
      ["review_comment:6", "reviewed:60", "review_comment:5"],
    ])
  })

  describe("merging a pull request", () => {
    const SHA = "0123456789abcdef0123456789abcdef01234567"
    const ISSUE_URL = "https://api.github.com/repos/o/r/issues/9"
    /** An inbox in `mode` with pull requests 7, at SHA, and 8 and issue 9 of
     *  o/r, and a fine-grained token for `owners` */
    const start = async (mode: Mode, owners = ["O"]) => {
      const fake = makeFakeGitHub()
      fake.state.subjects[PR_URL]!.head = { sha: SHA }
      const issue = makeNotification("3")
      fake.state.inbox.push({
        ...issue,
        subject: { ...issue.subject, kind: "Issue", url: ISSUE_URL },
      })
      fake.state.subjects[ISSUE_URL] = { state: "open", user: { login: "alice" } }
      const { inbox } = makeInbox(fake.client, { mode, fineGrainedOwners: owners })
      await syncIdle(inbox)
      return { ...fake, inbox }
    }

    test("is offered for an open pull request whose owner has a fine-grained token", async () => {
      const { state, inbox } = await start("simulate")
      expect((await inbox.pages.thread(id("1")))!.pull?.canMerge ?? false).toBe(true)
      expect((await inbox.pages.thread(id("3")))!.pull?.canMerge ?? false).toBe(false)
      const pr8 = prUrl(8)
      for (const fields of [{ draft: true }, { state: "closed" }, { merged: true }]) {
        state.subjects[pr8] = { ...state.subjects[pr8], ...fields }
        state.inbox = state.inbox.map((n) =>
          n.id === "2" ? { ...n, updatedAt: at(1) } : n,
        )
        await syncIdle(inbox, true)
        expect(
          (await inbox.pages.thread(id("2")))!.pull?.canMerge ?? false,
          JSON.stringify(fields),
        ).toBe(false)
        state.subjects[pr8] = {
          ...state.subjects[pr8],
          draft: false,
          state: "open",
          merged: false,
        }
      }
      const other = await start("simulate", ["someone-else"])
      expect((await other.inbox.pages.thread(id("1")))!.pull?.canMerge ?? false).toBe(false)
    })

    test("reads what the merge needs, and refuses a thread that isn't a pull request or whose owner has no fine-grained token", async () => {
      const { state, inbox } = await start("live")
      state.mergeable["o/r#7"] = "behind"
      state.repoMerge["o/r"] = { methods: ["merge"] }
      expect(await inbox.pulls.mergeInfo(id("1"))).toEqual({
        headSha: SHA,
        state: "behind",
        methods: ["merge"],
      })
      expect(await inbox.pulls.mergeInfo(id("3"))).toEqual({
        refused: "Can't merge o/r#9: it isn't a pull request",
      })
      expect(await inbox.pulls.mergeInfo(9999)).toBeNull()
      expect(await inbox.pulls.merge(id("3"), SHA, "squash")).toEqual({
        refused: "Can't merge o/r#9: it isn't a pull request",
      })
      expect(await inbox.pulls.merge(9999, SHA, "squash")).toBeNull()

      const other = await start("live", [])
      expect(await other.inbox.pulls.mergeInfo(id("1"))).toEqual({
        refused: "Can't merge o/r#7: sema has no fine-grained token for o",
      })
      expect(await other.inbox.pulls.merge(id("1"), SHA, "squash")).toEqual({
        refused: "Can't merge o/r#7: sema has no fine-grained token for o",
      })
      expect([...state.merges, ...other.state.merges]).toEqual([])
    })

    test("is neither offered nor sent for a repo in skipRepos, for which sema sends nothing", async () => {
      // The thread was stored before its repo was added to skipRepos
      tmp = mkdtempSync(join(tmpdir(), "sema-inbox-"))
      const dbPath = join(tmp, "sema.db")
      const { state, client } = makeFakeGitHub()
      const first = makeInbox(client, { dbPath, mode: "live", fineGrainedOwners: ["o"] })
      await syncIdle(first.inbox)
      await first.inbox.close()
      const { inbox } = makeInbox(client, {
        dbPath,
        mode: "live",
        fineGrainedOwners: ["o"],
        skipRepos: ["O/R"],
      })
      expect((await inbox.pages.thread(id("1")))!.pull?.canMerge ?? false).toBe(false)
      const refused = { refused: "Can't merge o/r#7: o/r is in skipRepos" }
      expect(await inbox.pulls.mergeInfo(id("1"))).toEqual(refused)
      expect(await inbox.pulls.merge(id("1"), SHA, "squash")).toEqual(refused)
      expect(await inbox.pulls.autoMerge(id("1"), true, SHA)).toEqual(refused)
      expect(await inbox.pulls.autoMerge(id("1"), false)).toEqual(refused)
      expect([...state.merges, ...state.autoMerges]).toEqual([])
    })

    test("gives the page the repo's merge settings, read at most once an hour, never for stored content, and from each read of what a merge or auto-merge needs", async () => {
      vi.useFakeTimers({ toFake: ["Date"] })
      onTestFinished(() => void vi.useRealTimers())
      const later = (ms: number) => vi.setSystemTime(Date.now() + ms)
      const { state, inbox } = await start("live")
      const settings = async (id: number, storedOnly = false) => {
        const c = (await inbox.pages.thread(id, { storedOnly }))!
        return [
          c.pull?.repoMerge?.methods ?? null,
          c.pull?.repoMerge?.autoMergeAllowed ?? null,
        ]
      }
      // With the latest comment, so that the timeline is stored
      state.timelines["o/r#7"] = [comment(99, "bob", 1)]
      state.repoMerge["o/r"] = { methods: ["squash"], autoMergeAllowed: false }
      expect(await settings(id("1"))).toEqual([["squash"], false])
      // Another pull request of the repo, and stored content, use what was read
      expect(await settings(id("2"))).toEqual([["squash"], false])
      expect(await settings(id("1"), true)).toEqual([["squash"], false])
      // Nothing for a page that doesn't offer Merge
      expect(await settings(id("3"))).toEqual([null, null])
      expect(state.repoMergeReads).toEqual(["o/r"])

      state.repoMerge["o/r"] = { methods: ["merge", "rebase"] }
      later(59 * 60_000)
      expect(await settings(id("1"))).toEqual([["squash"], false])
      later(60_000)
      expect(await settings(id("1"), true)).toEqual([["squash"], false])
      expect(state.repoMergeReads).toEqual(["o/r"])
      expect(await settings(id("1"))).toEqual([["merge", "rebase"], true])
      expect(state.repoMergeReads).toEqual(["o/r", "o/r"])

      // A read of what a merge needs keeps the repo's settings it has
      state.repoMerge["o/r"] = { methods: ["rebase"] }
      await inbox.pulls.mergeInfo(id("1"))
      expect(await settings(id("1"))).toEqual([["rebase"], true])
      // As does enabling auto-merge
      state.repoMerge["o/r"] = { methods: ["merge"] }
      state.mergeable["o/r#7"] = "blocked"
      await inbox.pulls.autoMerge(id("1"), true, SHA)
      expect(await settings(id("1"))).toEqual([["merge"], true])
      expect(state.repoMergeReads).toEqual(["o/r", "o/r"])
    })

    test("gives stored content the settings as last read without waiting for a read in flight, which other pages share", async () => {
      vi.useFakeTimers({ toFake: ["Date"] })
      onTestFinished(() => void vi.useRealTimers())
      const { state, inbox } = await start("live")
      // With the latest comment, so that the timeline is stored
      state.timelines["o/r#7"] = [comment(99, "bob", 1)]
      state.repoMerge["o/r"] = { methods: ["squash"] }
      expect((await inbox.pages.thread(id("1")))!.pull?.repoMerge?.methods ?? null).toEqual(
        ["squash"],
      )

      state.repoMerge["o/r"] = { methods: ["rebase"] }
      vi.setSystemTime(Date.now() + 60 * 60_000)
      let release = () => {}
      state.repoMergeHold = new Promise((r) => (release = r))
      const reading = inbox.pages.thread(id("1"))
      const sharing = inbox.pages.thread(id("2"))
      expect(
        (await inbox.pages.thread(id("1"), { storedOnly: true }))!.pull?.repoMerge
          ?.methods ?? null,
      ).toEqual(["squash"])
      release()
      expect((await reading)!.pull?.repoMerge?.methods ?? null).toEqual(["rebase"])
      expect((await sharing)!.pull?.repoMerge?.methods ?? null).toEqual(["rebase"])
      expect(state.repoMergeReads).toEqual(["o/r", "o/r"])
      expect(
        (await inbox.pages.thread(id("1"), { storedOnly: true }))!.pull?.repoMerge
          ?.methods ?? null,
      ).toEqual(["rebase"])
    })

    test("isn't offered for a pull request marked done, whose page reads no merge settings", async () => {
      const { state, inbox } = await start("live")
      inbox.act(shown(id("1")), "done")
      await pastDeadline(inbox)
      const c = (await inbox.pages.thread(id("1")))!
      expect([c.pull!.canMerge, c.pull!.repoMerge]).toEqual([false, null])
      expect(state.repoMergeReads).toEqual([])
    })

    test("doesn't read a repo's merge settings again for an hour after a failed read, and keeps those it had when a later read fails", async () => {
      vi.useFakeTimers({ toFake: ["Date"] })
      onTestFinished(() => void vi.useRealTimers())
      const { state, inbox } = await start("live")
      captureLog()
      state.timelines["o/r#7"] = [comment(99, "bob", 1)]
      state.repoMergeError = new Error("GitHub 502")
      expect((await inbox.pages.thread(id("1")))!.pull?.repoMerge?.methods ?? null).toBe(
        null,
      )
      expect((await inbox.pages.thread(id("1")))!.pull?.repoMerge?.methods ?? null).toBe(
        null,
      )
      expect(state.repoMergeReads).toEqual(["o/r"])
      state.repoMergeError = null
      vi.setSystemTime(Date.now() + 60 * 60_000)
      expect((await inbox.pages.thread(id("1")))!.pull?.repoMerge?.methods ?? null).toEqual(
        ["squash", "merge", "rebase"],
      )
      state.repoMergeError = new Error("GitHub 502")
      vi.setSystemTime(Date.now() + 60 * 60_000)
      expect((await inbox.pages.thread(id("1")))!.pull?.repoMerge?.methods ?? null).toEqual(
        ["squash", "merge", "rebase"],
      )
      expect(state.repoMergeReads).toEqual(["o/r", "o/r", "o/r"])
    })

    test("still gives the page its content when reading the repo's merge settings fails, and logs it", async () => {
      const { state, inbox } = await start("live")
      const log = captureLog()
      state.repoMergeError = new Error("GitHub 502 reading the repository's merge settings")
      const c = (await inbox.pages.thread(id("1")))!
      expect([c.pull!.canMerge, c.pull!.repoMerge]).toEqual([true, null])
      expect(c.title).toBe("Thread 1")
      expect(log).toEqual([
        "stderr: couldn't read the merge settings of o/r: GitHub 502 reading the repository's merge settings",
      ])
    })

    /** Merge pull request 7 as the page does, with a Done after it, and
     *  return the log from then on */
    const mergeAndDone = async (t: Awaited<ReturnType<typeof start>>) => {
      // With the latest comment, so that the timeline is stored
      t.state.timelines["o/r#7"] = [comment(99, "bob", 1)]
      await syncIdle(t.inbox, true)
      const log = captureLog()
      expect(await t.inbox.pulls.merge(id("1"), SHA, "squash")).toEqual({ ok: true })
      return { log, acted: t.inbox.act(shown(id("1")), "done") }
    }

    test("then Done covers the merge's own notification, which arrives while the Done is held, so the thread stays done and merged", async () => {
      const t = await start("live")
      const { log } = await mergeAndDone(t)
      await pastDeadline(t.inbox)
      // The listing before the Done is sent has the merge's notification
      expect(log).toEqual([
        `action user merge o/r#7 by squash at ${SHA}`,
        expect.stringMatching(/^sync \d+ms: 3 listed, 1 new$/),
        "request done o/r#7 accepted",
        "action user done o/r#7",
      ])
      await syncIdle(t.inbox)
      expect(await rowIds(t.inbox)).not.toContain(id("1"))
      expect(kinds(lastStore!, id("1"))).toEqual([["user", "done"]])
      expect(t.state.writes).toEqual(["done 1"])
      expect(t.state.merges).toEqual([`o/r#7 ${SHA} squash`])
      const c = (await t.inbox.pages.thread(id("1")))!
      expect([c.state, c.inbox, c.pull!.canMerge]).toEqual(["merged", false, false])
      expect(c.items.map((i) => [i.event, i.who])).toEqual([
        ["commented", "bob"],
        ["merged", "me"],
      ])
    })

    test("then Undo brings the thread back until the merge's notification, which the merged rule marks done", async () => {
      const t = await start("live")
      const { log, acted } = await mergeAndDone(t)
      t.inbox.undo(acted.batch!)
      await pastDeadline(t.inbox)
      expect(await rowIds(t.inbox)).toContain(id("1"))
      await syncIdle(t.inbox)
      expect(await rowIds(t.inbox)).not.toContain(id("1"))
      expect(kinds(lastStore!, id("1"))).toEqual([["merged", "done"]])
      expect(log.slice(1)).toEqual([
        "request done o/r#7 accepted",
        "action merged done o/r#7",
        expect.stringMatching(
          /^sync \d+ms: 3 listed, 1 new, rules marked 1 done \(merged 1\)$/,
        ),
      ])
    })

    test("in simulate sends nothing and only logs it", async () => {
      const { state, inbox } = await start("simulate")
      const log = captureLog()
      expect(await inbox.pulls.merge(id("1"), SHA, "rebase")).toEqual({ ok: true })
      expect(state.merges).toEqual([])
      expect(log).toEqual([
        `action user merge o/r#7 by rebase at ${SHA}, simulated: nothing sent`,
      ])
    })

    test("in live sends it, logs it, stores nothing, and wakes the sync", async () => {
      const { state, inbox } = await start("live")
      const log = captureLog()
      const wake = vi.spyOn(inbox, "wake")
      expect(await inbox.pulls.merge(id("1"), SHA, "squash")).toEqual({ ok: true })
      expect(state.merges).toEqual([`o/r#7 ${SHA} squash`])
      expect(log[0]).toBe(`action user merge o/r#7 by squash at ${SHA}`)
      expect(state.writes).toEqual([])
      expect(lastStore!.actionsFor(id("1"))).toEqual([])
      expect(wake).toHaveBeenCalledOnce()
    })

    test("in live shows the refusal, logs only the status, and holds back the next sync on a throttle", async () => {
      const { state, inbox } = await start("live")
      const log = captureLog()
      state.mergeable["o/r#7"] = "dirty"
      const wake = vi.spyOn(inbox, "wake")
      await expect(inbox.pulls.merge(id("1"), SHA, "squash")).rejects.toThrow(
        /not mergeable/,
      )
      expect(wake).not.toHaveBeenCalled()
      expect(log).toEqual(["stderr: request merge o/r#7 failed: GitHub 405 merging"])
      state.mergeError = Object.assign(new Error("GitHub 429 merging"), {
        rateLimit: { retryAfterMs: 60_000 },
      })
      await expect(inbox.pulls.merge(id("1"), SHA, "squash")).rejects.toThrow(/429/)
      expect(log[1]).toBe("stderr: request merge o/r#7 throttled: GitHub 429 merging")
      const listings = state.listings.length
      await inbox.sync()
      expect(state.listings.length).toBe(listings)
    })
  })

  describe("auto-merge", () => {
    const SHA = "0123456789abcdef0123456789abcdef01234567"
    /** An inbox in `mode` with pull requests 7, at SHA, and 8 of o/r, both of
     *  them open and blocked by a required review, so that GitHub allows
     *  auto-merge, and a fine-grained token for o */
    const start = async (mode: Mode) => {
      const fake = makeFakeGitHub()
      fake.state.subjects[PR_URL]!.head = { sha: SHA }
      fake.state.mergeable = { "o/r#7": "blocked", "o/r#8": "blocked" }
      const { inbox } = makeInbox(fake.client, { mode, fineGrainedOwners: ["o"] })
      await syncIdle(inbox)
      return { ...fake, inbox }
    }

    test("is enabled on the page when the latest event that enables or disables it is an enable", async () => {
      const { state, inbox } = await start("simulate")
      const autoMerge = async (...events: TimelineEvent[]) => {
        state.timelines["o/r#7"] = events
        const minute = 30 + events.length
        state.inbox = state.inbox.map((n) =>
          n.id === "1" ? { ...n, updatedAt: at(minute) } : n,
        )
        await syncIdle(inbox, true)
        return (await inbox.pages.thread(id("1")))!.pull!.autoMerge
      }
      expect(await autoMerge()).toBe(false)
      expect(await autoMerge(event("auto_squash_enabled", "me", 1))).toBe(true)
      expect(
        await autoMerge(
          event("auto_rebase_enabled", "bob", 1),
          event("auto_merge_disabled", "me", 2),
        ),
      ).toBe(false)
      expect(
        await autoMerge(
          event("auto_merge_disabled", "me", 1),
          event("auto_merge_enabled", "me", 2),
          comment(3, "bob", 3),
        ),
      ).toBe(true)
      expect((await inbox.pages.thread(id("2")))!.pull!.autoMerge).toBe(false)
    })

    test("enables with the first method the repo allows, sends nothing when it is already enabled, and disables", async () => {
      const { state, client, inbox } = await start("live")
      const log = captureLog()
      const wake = vi.spyOn(inbox, "wake")
      state.repoMerge["o/r"] = { methods: ["merge", "rebase"] }
      expect(await inbox.pulls.autoMerge(id("1"), true, SHA)).toEqual({ method: "merge" })
      expect(await inbox.pulls.autoMerge(id("1"), true, SHA)).toEqual({ method: "merge" })
      // Disabling needs only the pull request's node id and auto-merge
      const reads = vi.spyOn(client, "getMergeInfo")
      expect(await inbox.pulls.autoMerge(id("1"), false)).toEqual({ method: null })
      expect(reads).not.toHaveBeenCalled()
      // Already disabled, so nothing is sent
      expect(await inbox.pulls.autoMerge(id("1"), false)).toEqual({ method: null })
      expect(state.autoMerges).toEqual([`enable o/r#7 ${SHA} merge`, "disable o/r#7"])
      expect(log).toEqual([
        `action user enable auto-merge o/r#7 by merge at ${SHA}`,
        "action user disable auto-merge o/r#7",
      ])
      expect(wake).toHaveBeenCalledTimes(2)
      expect(state.writes).toEqual([])
      expect(lastStore!.actionsFor(id("1"))).toEqual([])
    })

    test("refuses a pull request it can't wait on, or in a repo that doesn't allow it, before sending anything", async () => {
      const { state, inbox } = await start("live")
      const pr7 = state.subjects[PR_URL]!
      const refusal = async (
        subject: Partial<Subject>,
        mergeable: Mergeable = "blocked",
      ) => {
        state.subjects[PR_URL] = { ...pr7, ...subject }
        state.mergeable["o/r#7"] = mergeable
        state.timelines["o/r#7"] = []
        return inbox.pulls.autoMerge(id("1"), true, SHA)
      }
      state.repoMerge["o/r"] = { autoMergeAllowed: false }
      expect(await refusal({})).toEqual({ refused: "o/r doesn't allow auto-merge" })
      state.repoMerge["o/r"] = { methods: [] }
      expect(await refusal({})).toEqual({ refused: "o/r allows no merge method" })
      state.repoMerge = {}
      expect([
        await refusal({ draft: true }),
        await refusal({ state: "closed", merged: true }),
        await refusal({ state: "closed" }),
        await refusal({}, "dirty"),
        // GitHub refuses one that can merge now, since there is nothing to wait for
        await refusal({}, "clean"),
        await refusal({}, "unstable"),
      ]).toEqual([
        { refused: "o/r#7 is a draft" },
        { refused: "o/r#7 is already merged" },
        { refused: "o/r#7 is closed" },
        { refused: "o/r#7 has conflicts with its base branch" },
        { refused: "o/r#7 can merge now, so auto-merge has nothing to wait for" },
        { refused: "o/r#7 can merge now, so auto-merge has nothing to wait for" },
      ])
      expect(state.autoMerges).toEqual([])
      // GitHub decides in any other state
      for (const s of ["blocked", "behind", "unknown"] as const) {
        expect(await refusal({}, s), s).toEqual({ method: "squash" })
      }
      expect(
        await inbox.pulls.autoMerge(
          id("2"),
          true,
          (await inbox.pages.thread(id("2")))!.headSha,
        ),
      ).toEqual({
        method: "squash",
      })
      expect(await inbox.pulls.autoMerge(9999, true)).toBeNull()
      const other = makeInbox(makeFakeGitHub().client, { fineGrainedOwners: [] })
      await syncIdle(other.inbox)
      for (const enable of [true, false]) {
        expect(await other.inbox.pulls.autoMerge(id("1"), enable)).toEqual({
          refused: "Can't merge o/r#7: sema has no fine-grained token for o",
        })
      }
    })

    test("enabled and then Done leaves the thread done with auto-merge on, and GitHub's merge later brings it back, since the merge is news", async () => {
      const t = await start("live")
      // With the latest comment, so that the timeline is stored
      t.state.timelines["o/r#7"] = [comment(99, "bob", 1)]
      await syncIdle(t.inbox, true)
      expect(await t.inbox.pulls.autoMerge(id("1"), true, SHA)).toEqual({
        method: "squash",
      })
      t.inbox.act(shown(id("1")), "done")
      // Its own notification arrives with the listing before the Done is sent
      await pastDeadline(t.inbox)
      await syncIdle(t.inbox)
      expect(await rowIds(t.inbox)).not.toContain(id("1"))
      expect(kinds(lastStore!, id("1"))).toEqual([["user", "done"]])
      const stored = (await t.inbox.pages.thread(id("1"), { storedOnly: true }))!
      expect([stored.state, stored.pull!.autoMerge, stored.inbox]).toEqual([
        "open",
        true,
        false,
      ])

      t.autoMerge("o/r", 7)
      await syncIdle(t.inbox)
      expect(await rowIds(t.inbox)).toContain(id("1"))
      expect(kinds(lastStore!, id("1"))).toEqual([["user", "done"]])
      const c = (await t.inbox.pages.thread(id("1")))!
      expect([c.state, c.inbox]).toEqual(["merged", true])
      // The merge is recorded as by the user, who enabled auto-merge
      expect(c.items.filter((i) => !i.seen).map((i) => [i.event, i.who])).toEqual([
        ["merged", "me"],
      ])
      expect(t.state.writes).toEqual(["done 1"])
    })

    test("disabled leaves the thread in the inbox, and its stored timeline has it disabled", async () => {
      const t = await start("live")
      t.state.timelines["o/r#7"] = [
        comment(99, "bob", 1),
        { ...event("auto_squash_enabled", "me", 2), id: 7 },
      ]
      await syncIdle(t.inbox, true)
      expect(
        (await t.inbox.pages.thread(id("1"), { storedOnly: true }))!.pull!.autoMerge,
      ).toBe(true)
      expect(await t.inbox.pulls.autoMerge(id("1"), false)).toEqual({ method: null })
      await syncIdle(t.inbox)
      expect(await rowIds(t.inbox)).toContain(id("1"))
      expect(
        (await t.inbox.pages.thread(id("1"), { storedOnly: true }))!.pull!.autoMerge,
      ).toBe(false)
      expect(t.state.autoMerges).toEqual(["disable o/r#7"])
      expect(t.state.writes).toEqual([])
    })

    test("in simulate reads GitHub but sends nothing and only logs it", async () => {
      const { state, inbox } = await start("simulate")
      const log = captureLog()
      expect(await inbox.pulls.autoMerge(id("1"), true, SHA)).toEqual({ method: "squash" })
      state.timelines["o/r#7"] = [event("auto_rebase_enabled", "me", 1)]
      expect(await inbox.pulls.autoMerge(id("1"), false)).toEqual({ method: null })
      expect(state.autoMerges).toEqual([])
      expect(log).toEqual([
        `action user enable auto-merge o/r#7 by squash at ${SHA}, simulated: nothing sent`,
        "action user disable auto-merge o/r#7, simulated: nothing sent",
      ])
    })

    test("in live shows GitHub's auto-merge refusal and logs only the operation", async () => {
      const { state, inbox } = await start("live")
      const log = captureLog()
      const wake = vi.spyOn(inbox, "wake")
      state.autoMergeError = gitHubError(
        null,
        "enabling auto-merge",
        "Resource not accessible by personal access token",
      )
      await expect(inbox.pulls.autoMerge(id("1"), true, SHA)).rejects.toThrow(
        /not accessible/,
      )
      expect(log).toEqual([
        "stderr: request enable auto-merge o/r#7 failed: GitHub enabling auto-merge",
      ])
      state.mergeInfoError = new Error("GitHub 403 reading the pull request to merge")
      await expect(inbox.pulls.autoMerge(id("1"), false)).rejects.toThrow(/403/)
      expect(wake).not.toHaveBeenCalled()
      expect(state.autoMerges).toEqual([`enable o/r#7 ${SHA} squash`])
    })
  })

  describe("a pull request's changed files", () => {
    const quiet = (id: string) => prSighting(id)

    test("are stored at sync and sent with the thread, each linked to its place in the diff on GitHub", async () => {
      const { state, client } = makeFakeGitHub()
      state.inbox = [quiet("1")]
      const files: ChangedFile[] = [
        {
          path: "pkg/cmd/run/shared/shared.go",
          status: "modified",
          additions: 3,
          deletions: 1,
        },
        ...modified("README.md"),
      ]
      state.files["o/r#7"] = files
      const { inbox, store } = makeInbox(client)
      await inbox.sync()
      expect(store.files(id("1"), HEAD_SHA)).toEqual(files)
      // GitHub's anchor for a file is the SHA-256 of its path
      const shared =
        "https://github.com/o/r/pull/7/files#diff-6c2f483a634def971f9c98b9b002dfdb5d43ee98f63ccc4f42f7849825130d94"
      for (const storedOnly of [false, true]) {
        const content = await inbox.pages.thread(id("1"), { storedOnly })
        const files = content!.pull!.files
        const list = "list" in files ? files.list : null
        expect(list?.map((f) => [f.path, f.url])).toEqual([
          ["pkg/cmd/run/shared/shared.go", shared],
          ["README.md", expect.stringMatching(/\/pull\/7\/files#diff-[0-9a-f]{64}$/)],
        ])
      }
      expect(state.fileFetches).toBe(1)
    })

    test("are fetched for the page when none are stored for the newest head, with the error when that fails and the activity all the same", async () => {
      const { state, client } = makeFakeGitHub()
      state.inbox = [quiet("1")]
      state.filesError = new Error("GitHub 502")
      state.timelines["o/r#7"] = [
        { event: "commented", id: 5, who: "bob", at: T0, body: "Hi" },
      ]
      const { inbox, store } = makeInbox(client)
      await inbox.sync()
      expect(await inbox.pages.thread(id("1"), { storedOnly: true })).toBeNull()
      const failed = await inbox.pages.thread(id("1"))
      expect(failed!.pull!.files).toEqual({ error: "GitHub 502" })
      expect(failed!.items.map((e) => e.key)).toEqual(["commented:5"])
      expect(await inbox.pages.files(id("1"))).toEqual({ error: "GitHub 502" })
      expect(store.files(id("1"), HEAD_SHA)).toBeUndefined()

      // When GitHub gives no list, that is stored
      state.filesError = null
      state.files["o/r#7"] = null
      expect(await inbox.pages.files(id("1"))).toEqual({ list: null })
      expect(
        (await inbox.pages.thread(id("1"), { storedOnly: true }))!.pull!.files,
      ).toEqual({
        list: null,
      })
      expect(state.fileFetches).toBe(4)
    })

    test("are null for anything but a pull request", async () => {
      const { state, client } = makeFakeGitHub()
      const n = makeNotification("r", T0)
      state.inbox = [{ ...n, subject: { ...n.subject, kind: "Release", url: null } }]
      const { inbox } = makeInbox(client)
      await inbox.sync()
      expect((await inbox.pages.thread(id("r")))!.pull).toBeNull()
      expect(await inbox.pages.files(id("r"))).toBeNull()
      expect(state.fileFetches).toBe(0)
    })
  })

  describe("failed workflow runs", () => {
    // The store drops old runs by the clock (see Store.saveRuns). It runs from
    // the fixtures' day, since an action's deadline and syncs are timed by it.
    beforeEach(() => {
      const now = Date.now
      const ahead = now() - Date.parse(at(59))
      vi.spyOn(Date, "now").mockImplementation(() => now() - ahead)
    })
    afterEach(() => void vi.restoreAllMocks())
    /** The notification GitHub lists 25 seconds after a failed run of
     *  `workflow` on `branch` that ended at `minute` */
    const checkSuite = (
      id: string,
      minute: number,
      { repo = "o/r", workflow = "CI", branch = "fix" } = {},
    ): ThreadNotification => ({
      ...makeNotification(
        id,
        at(minute).replace(":00.000Z", ":25.000Z"),
        "ci_activity",
        repo,
      ),
      subject: {
        title: `${workflow} workflow run failed for ${branch} branch`,
        kind: "CheckSuite",
        url: null,
        latestCommentUrl: null,
      },
    })
    const url = (id: number) => `https://github.com/o/r/actions/runs/${id}`
    /** A run that ended at `minute`, by default a failed CI run for pull
     *  request 7 at its head */
    const run = (
      id: number,
      {
        minute = id,
        name = "CI",
        branch = "fix",
        headSha = HEAD_SHA,
        pull = 7 as number | null,
        conclusion = "failure",
      } = {},
    ): WorkflowRun => ({
      id,
      name,
      title: "Fix the widget",
      event: pull === null ? "push" : "pull_request",
      branch,
      headSha,
      pullNumber: pull,
      conclusion,
      attempt: 1,
      url: url(id),
      createdAt: at(minute),
      updatedAt: at(minute),
    })
    const rowOf = async (inbox: Inbox, notification: string) =>
      (await inbox.view()).rows.find((r) => r.id === id(notification))

    test("have the workflow and branch in a notification's title", () => {
      expect(failedRunTitle("CI workflow run failed for main branch")).toEqual({
        workflow: "CI",
        branch: "main",
      })
      expect(
        failedRunTitle("Build and test workflow run failed for feature/x branch"),
      ).toEqual({ workflow: "Build and test", branch: "feature/x" })
      expect(failedRunTitle("Bump the widget")).toBeNull()
    })

    test("go in the thread of their pull request, by the number GitHub lists or else by its head commit, which shows each failed workflow", async () => {
      const { state, client } = makeFakeGitHub()
      state.inbox = [
        prSighting("1"),
        checkSuite("c1", 1),
        checkSuite("c2", 2, { workflow: "Lint" }),
        checkSuite("c3", 3, { repo: "o/other" }),
      ]
      state.runs["o/r"] = [run(2, { name: "Lint", pull: null }), run(1)]
      const { inbox } = makeInbox(client)
      await syncIdle(inbox)
      expect(state.runFetches.toSorted()).toEqual(["o/other", "o/r"])
      expect([id("c1"), id("c2")]).toEqual([id("1"), id("1")])
      const shown = [
        { name: "CI", url: url(1) },
        { name: "Lint", url: url(2) },
      ]
      expect(await rowOf(inbox, "1")).toMatchObject({
        reason: "ci_activity",
        updatedAt: checkSuite("c2", 2).updatedAt,
        unsubscribable: true,
        failedRuns: shown,
      })
      expect((await inbox.pages.thread(id("1")))!.failedRuns).toEqual(shown)
    })

    test("each match the run that ended nearest before them, and those for no pull request are one thread for each workflow and branch", async () => {
      const { state, client } = makeFakeGitHub()
      state.inbox = [checkSuite("c1", 1, { branch: "main" })]
      const onMain = { branch: "main", pull: null }
      state.runs["o/r"] = [run(2, { ...onMain, minute: 3, headSha: "b2" }), run(1, onMain)]
      const { inbox } = makeInbox(client)
      await syncIdle(inbox)
      expect(await rowOf(inbox, "c1")).toMatchObject({
        kind: "CheckSuite",
        number: null,
        title: "CI failed on main at c0ffee0",
        url: url(1),
        unsubscribable: false,
        failedRuns: [],
      })

      state.inbox = [...state.inbox, checkSuite("c3", 3, { branch: "main" })]
      await syncIdle(inbox)
      expect(id("c3")).toBe(id("c1"))
      expect((await inbox.view()).rows).toHaveLength(1)
      expect(await rowOf(inbox, "c1")).toMatchObject({
        title: "CI failed on main at b2",
        url: url(2),
      })
    })

    describe("on a pull request that the user commented on at 10:15", () => {
      /** A pull request with bob's comment at T0, synced and opened with it
       *  seen, and the user's comment at 10:15 */
      const setup = async () => {
        const { state, client } = makeFakeGitHub()
        state.timelines["o/r#7"] = [comment(1, "bob", T0)]
        state.inbox = [prSighting("1", T0)]
        const { inbox } = makeInbox(client)
        await syncIdle(inbox)
        inbox.markSeen(id("1"), arrivedAt(id("1"), T0), ["commented:1"])
        state.timelines["o/r#7"]!.push(comment(2, "me", 15))
        return { state, inbox }
      }

      test("one after it dots the row, though one before it arrives later", async () => {
        const { state, inbox } = await setup()
        state.runs["o/r"] = [run(30), run(8, { name: "Lint" })]
        state.inbox = [prSighting("1", T0), checkSuite("c", 30)]
        await syncIdle(inbox)
        state.inbox = [...state.inbox, checkSuite("l", 8, { workflow: "Lint" })]
        await syncIdle(inbox)
        expect(await rowOf(inbox, "1")).toMatchObject({
          updatedAt: checkSuite("c", 30).updatedAt,
          unseen: true,
        })
      })

      test("one less than 2 minutes before it dots the row", async () => {
        const { state, inbox } = await setup()
        state.timelines["o/r#7"]!.at(-1)!.at = at(14)
        state.runs["o/r"] = [run(13)]
        state.inbox = [prSighting("1", T0), checkSuite("c", 13)]
        await syncIdle(inbox)
        expect(await rowOf(inbox, "1")).toMatchObject({ unseen: true })
      })
    })

    test("a notification waits for a later sync to find its run, and after three syncs that don't, it is a thread of its own", async () => {
      const log = captureLog()
      const { state, client } = makeFakeGitHub()
      state.inbox = [checkSuite("a", 10), checkSuite("b", 10, { workflow: "Lint" })]
      state.runsError = new Error("GitHub 502")
      const { inbox } = makeInbox(client)
      await syncIdle(inbox)
      expect((await inbox.view()).rows).toEqual([])
      // A failed listing of runs is the view's error, and counts as a sync
      // that found no run
      expect((await inbox.view()).error).toBe(
        "Couldn't list the workflow runs of o/r: GitHub 502",
      )
      expect(log).toContainEqual(
        expect.stringContaining("2 waiting for their workflow run"),
      )

      state.runsError = null
      state.runs["o/r"] = [run(1, { minute: 10 })]
      await syncIdle(inbox)
      // A run found at a later sync still matches. While a notification has no
      // run, the next sync lists the whole inbox.
      expect(state.listedSince.at(-1)).toBeNull()
      expect(await rowOf(inbox, "a")).toMatchObject({ number: 7 })
      expect(id("b")).toBe(0)
      expect((await inbox.view()).error).toBeNull()
      await syncIdle(inbox)
      expect(await rowOf(inbox, "b")).toMatchObject({
        kind: "CheckSuite",
        title: "Lint workflow run failed for fix branch",
        unsubscribable: false,
      })
    })

    test("a notification whose runs can't be listed is a thread of its own after three syncs, and then the listing is conditional again", async () => {
      const { state, client } = makeFakeGitHub()
      state.inbox = [checkSuite("a", 10)]
      state.runsError = new Error("GitHub 403: Resource not accessible")
      const { inbox } = makeInbox(client)
      for (let i = 0; i < 3; i++) await syncIdle(inbox)
      expect(await rowOf(inbox, "a")).toMatchObject({ kind: "CheckSuite" })
      expect((await inbox.view()).error).toContain("GitHub 403")
      await syncIdle(inbox)
      await syncIdle(inbox)
      expect(state.listedSince.at(-1)).not.toBeNull()
      expect(state.runFetches).toHaveLength(3)
      expect((await inbox.view()).error).toBeNull()
    })

    test("of a pull request with no thread start one, with its subject, timeline, and files, which the pull request's own notification joins", async () => {
      const log = captureLog()
      const { state, client } = makeFakeGitHub()
      const pr9 = prUrl(9)
      state.subjects[pr9] = {
        html_url: "https://github.com/o/r/pull/9",
        title: "Speed up the widget",
        body: "Faster",
        user: { login: "alice" },
        state: "open",
        head: { sha: "f00d" },
      }
      state.timelines["o/r#9"] = [comment(5, "bob", 0, "Looks slow")]
      state.files["o/r#9"] = []
      state.inbox = [checkSuite("c", 1), checkSuite("c2", 2, { workflow: "Lint" })]
      state.runs["o/r"] = [
        run(1, { pull: 9, headSha: "f00d" }),
        run(2, { name: "Lint", pull: 9, headSha: "f00d" }),
      ]
      const { inbox } = makeInbox(client)
      await syncIdle(inbox)
      expect(id("c2")).toBe(id("c"))
      expect(await rowOf(inbox, "c")).toMatchObject({
        kind: "PullRequest",
        number: 9,
        title: "Speed up the widget",
        url: "https://github.com/o/r/pull/9",
        reason: "ci_activity",
        unsubscribable: false,
        failedRuns: [
          { name: "CI", url: url(1) },
          { name: "Lint", url: url(2) },
        ],
      })
      const thread = (await inbox.pages.thread(id("c")))!
      expect(thread.items.map((e) => e.key)).toEqual(["commented:5"])
      // The second notification is judged after the first is stored, at the
      // same head
      expect(state.fileFetches).toBe(1)
      expect(log.filter((line) => line.includes("nothing new"))).toEqual([])

      state.inbox = [...state.inbox, makeNotification("p", at(5), "subscribed", "o/r", 9)]
      await syncIdle(inbox)
      expect(id("p")).toBe(id("c"))
      expect(await rowOf(inbox, "p")).toMatchObject({ unsubscribable: true })
    })

    test("once in their pull request's thread stay in it, and keep its subject when GitHub can't return it", async () => {
      const { state, client } = makeFakeGitHub()
      state.inbox = [prSighting("1"), checkSuite("c1", 1)]
      state.runs["o/r"] = [run(1)]
      const { inbox } = makeInbox(client)
      await syncIdle(inbox)
      expect(id("c1")).toBe(id("1"))
      // A later failure has no stored run, and GitHub can't return the pull
      // request
      delete state.subjects[PR_URL]
      state.runs["o/r"] = []
      state.inbox = [prSighting("1"), checkSuite("c1", 20)]
      await syncIdle(inbox)
      expect(await rowOf(inbox, "1")).toMatchObject({
        kind: "PullRequest",
        number: 7,
        title: "Thread 1",
        updatedAt: checkSuite("c1", 20).updatedAt,
      })
    })

    test("of a pull request the user merged are marked done with it, and a done GitHub refused is sent again at the next sync", async () => {
      const { state, client } = makeFakeGitHub()
      let refused = ["done c1"]
      const github: GitHubClient = {
        ...client,
        async write(op, id) {
          state.writes.push(`${op} ${id}`)
          if (refused.includes(`${op} ${id}`)) throw new Error("GitHub 502")
        },
      }
      state.inbox = [prSighting("1", 0), checkSuite("c1", 1)]
      state.runs["o/r"] = [run(1)]
      const { inbox, store } = makeInbox(github, { mode: "live" })
      await syncIdle(inbox)
      // The user merges
      state.subjects[PR_URL] = { ...state.subjects[PR_URL], state: "closed", merged: true }
      state.timelines["o/r#7"] = [event("merged", "me", 5), event("closed", "me", 5)]
      state.inbox = [prSighting("1", 5), checkSuite("c1", 1)]
      await syncIdle(inbox)
      expect(state.writes).toEqual(["done 1", "done c1"])
      expect(await rowIds(inbox)).toEqual([id("1")])
      refused = []
      await syncIdle(inbox)
      expect(state.writes).toEqual(["done 1", "done c1", "done c1"])
      expect(await rowIds(inbox)).toEqual([])
      expect(kinds(store, id("1"))).toEqual([
        ["merged", "done"],
        ["merged", "done"],
      ])
    })

    test("of a thread of their own aren't marked done by a held Done while a newer failure waits for its run", async () => {
      const { state, client } = makeFakeGitHub()
      state.inbox = [checkSuite("c1", 1)]
      const { inbox, store } = makeInbox(client, { mode: "live" })
      for (let i = 0; i < 3; i++) await syncIdle(inbox)
      const [row] = (await inbox.view()).rows
      expect(row).toMatchObject({ kind: "CheckSuite" })
      inbox.act([{ id: row!.id, arrived: row!.arrived }], "done")
      // A later failure, whose run the sync before the Done goes out can't find
      state.inbox = [checkSuite("c1", 20)]
      await pastDeadline(inbox)
      expect(state.writes).toEqual([])
      expect(store.actionsFor(row!.id)).toEqual([])
    })

    test("of a pull request the user merged bring it back at each later failure", async () => {
      const { state, client } = makeFakeGitHub()
      state.inbox = [prSighting("1", 0), checkSuite("c1", 1)]
      state.runs["o/r"] = [run(1)]
      const { inbox, store } = makeInbox(client, { mode: "live" })
      await syncIdle(inbox)
      state.subjects[PR_URL] = { ...state.subjects[PR_URL], state: "closed", merged: true }
      state.timelines["o/r#7"] = [event("merged", "me", 5), event("closed", "me", 5)]
      state.inbox = [prSighting("1", 5), checkSuite("c1", 1)]
      await syncIdle(inbox)
      expect(state.writes).toEqual(["done 1", "done c1"])
      // The same notification, at a later failure
      state.runs["o/r"] = [run(20), run(1)]
      state.inbox = [prSighting("1", 5), checkSuite("c1", 20)]
      await syncIdle(inbox)
      expect(state.writes).toEqual(["done 1", "done c1"])
      expect(await rowIds(inbox)).toEqual([id("1")])
      expect(kinds(store, id("1"))).toEqual([
        ["merged", "done"],
        ["merged", "done"],
      ])
    })

    test("of a thread of their own stay in it when a later failure is for a pull request", async () => {
      const { state, client } = makeFakeGitHub()
      state.inbox = [prSighting("1"), checkSuite("c1", 1)]
      const { inbox } = makeInbox(client)
      for (let i = 0; i < 3; i++) await syncIdle(inbox)
      expect(await rowOf(inbox, "c1")).toMatchObject({ kind: "CheckSuite" })
      state.runs["o/r"] = [run(20)]
      state.inbox = [prSighting("1"), checkSuite("c1", 20)]
      await syncIdle(inbox)
      expect(id("c1")).not.toBe(id("1"))
      expect(await rowOf(inbox, "c1")).toMatchObject({ kind: "CheckSuite", number: null })
      expect(await rowOf(inbox, "1")).toMatchObject({ kind: "PullRequest", number: 7 })
    })

    test("show until a re-run passes, since a repo with a failure in the inbox has its runs listed at each sync, and a failed listing leaves them as they were", async () => {
      const { state, client } = makeFakeGitHub()
      state.inbox = [prSighting("1"), checkSuite("c", 1)]
      state.runs["o/r"] = [run(1)]
      const { inbox } = makeInbox(client)
      await syncIdle(inbox)
      await syncIdle(inbox)
      expect(state.runFetches).toEqual(["o/r", "o/r"])

      const log = captureLog()
      state.runsError = gitHubError(403, "", "Resource not accessible")
      // The sync is complete, and the view has the error
      expect(await inbox.sync()).toBe(true)
      expect((await inbox.view()).error).toBe(
        "Couldn't list the workflow runs of o/r: GitHub 403: Resource not accessible",
      )
      expect(log).toContain("stderr: couldn't list the workflow runs of o/r: GitHub 403")
      expect(log).toContainEqual(expect.stringMatching(/1 failed$/))
      expect(log.join()).not.toContain("Resource not accessible")
      expect((await rowOf(inbox, "1"))!.failedRuns).toEqual([{ name: "CI", url: url(1) }])

      state.runsError = null
      state.runs["o/r"] = [{ ...run(1, { conclusion: "success" }), attempt: 2 }]
      await syncIdle(inbox)
      expect((await rowOf(inbox, "1"))!.failedRuns).toEqual([])
      await syncIdle(inbox)
      expect(state.runFetches).toHaveLength(4)
    })

    test("address the user, so they bring a done thread back and the own rule leaves them, even after the user's own push", async () => {
      const { state, client } = makeFakeGitHub()
      state.inbox = [prSighting("1")]
      const { inbox, store } = makeInbox(client)
      await syncIdle(inbox)
      store.write({
        actor: "user",
        id: id("1"),
        arrived: arrivedAt(id("1"), T0),
        kind: "done",
      })
      expect((await inbox.view()).rows).toEqual([])

      state.timelines["o/r#7"] = [
        { event: "committed", sha: "abc", who: "Me Myself", at: at(0) },
      ]
      state.inbox = [prSighting("1"), checkSuite("c", 1)]
      state.runs["o/r"] = [run(1)]
      await syncIdle(inbox)
      expect((await inbox.view()).rows.map((r) => r.id)).toEqual([id("1")])
      expect(kinds(store, id("1"))).toEqual([["user", "done"]])
    })

    describe("on a pull request with no notification of its own", () => {
      const pr9 = prUrl(9)
      /** A live inbox with the user's pull request 9, whose only notification
       *  is a failed run's, after which GitHub lists nothing new */
      const setup = async () => {
        const { state, client } = makeFakeGitHub()
        state.subjects[pr9] = {
          html_url: "https://github.com/o/r/pull/9",
          title: "Speed up the widget",
          user: { login: "me" },
          state: "open",
          head: { sha: "f00d" },
        }
        state.inbox = [checkSuite("c", 1)]
        state.runs["o/r"] = [run(1, { pull: 9, headSha: "f00d" })]
        const { inbox, store } = makeInbox(client, { mode: "live" })
        await syncIdle(inbox)
        state.unchanged = true
        return { state, inbox, store }
      }
      const merge = (state: ReturnType<typeof makeFakeGitHub>["state"], who: string) => {
        state.subjects[pr9] = { ...state.subjects[pr9], state: "closed", merged: true }
        state.timelines["o/r#9"] = [event("merged", who, 5), event("closed", who, 5)]
      }

      test("leave the inbox by the merged rule once a sync finds that the user merged it, also after a failed fetch of its timeline", async () => {
        const { state, inbox, store } = await setup()
        merge(state, "me")
        state.timelineError = new Error("GitHub 502")
        await syncIdle(inbox)
        // Nothing is stored until the whole check succeeds
        expect(store.threadData(id("c"))!.detail.state).toBe("open")
        state.timelineError = null
        await syncIdle(inbox)
        // The done waits for a sync that lists the inbox
        await syncIdle(inbox)
        expect(store.threadData(id("c"))!.detail.state).toBe("merged")
        expect(state.writes).toEqual(["done c"])
        expect(kinds(store, id("c"))).toEqual([["merged", "done"]])
        expect(await rowIds(inbox)).toEqual([])
      })

      test("stay in the inbox when reopened before the merged rule's done is sent", async () => {
        const { state, inbox } = await setup()
        state.subjects[pr9] = { ...state.subjects[pr9], state: "closed" }
        state.timelines["o/r#9"] = [event("closed", "me", 5)]
        // The done waits for a sync that lists the inbox
        await syncIdle(inbox)
        state.subjects[pr9] = { ...state.subjects[pr9], state: "open" }
        state.timelines["o/r#9"].push(event("reopened", "bob", 6))
        state.timelineError = new Error("GitHub 502")
        await syncIdle(inbox)
        expect(state.writes).toEqual([])
        state.timelineError = null
        await syncIdle(inbox)
        expect(state.writes).toEqual([])
        expect(await rowIds(inbox)).toEqual([id("c")])
      })

      test("show someone else's merge and stay in the inbox", async () => {
        const { state, inbox } = await setup()
        merge(state, "bob")
        await syncIdle(inbox)
        await syncIdle(inbox)
        expect(await rowOf(inbox, "c")).toMatchObject({ state: "merged" })
        expect(state.writes).toEqual([])
      })

      test("have it checked at each sync with the ETag of the last check, and its timeline fetched only when its state or head commit changed", async () => {
        const { state, inbox, store } = await setup()
        const fetches = state.timelineFetches
        await syncIdle(inbox)
        await syncIdle(inbox)
        expect(state.pullChecks).toEqual(["o/r#9 200", "o/r#9 304"])
        state.subjects[pr9] = { ...state.subjects[pr9], labels: [{ name: "perf" }] }
        await syncIdle(inbox)
        expect(await rowOf(inbox, "c")).toMatchObject({ labels: ["perf"] })
        expect(state.timelineFetches).toBe(fetches)

        // The user pushes a commit
        const commit: TimelineEvent = {
          event: "committed",
          sha: "beef",
          who: "Me Myself",
          at: at(10),
        }
        state.subjects[pr9] = { ...state.subjects[pr9], head: { sha: "beef" } }
        state.timelines["o/r#9"] = [commit]
        await syncIdle(inbox)
        expect(store.timeline(id("c"), checkSuite("c", 1).updatedAt)).toEqual([commit])
        expect(store.threadData(id("c"))?.detail.headSha).toBe("beef")
        expect(store.pullAt("o/r", "beef")).toBe(9)
        expect(store.judged()[0]?.headSha).toBe("beef")
      })

      test("come back for someone else's push that a check found before its notification, when done in between", async () => {
        const { state, inbox } = await setup()
        const commit = (sha: string, minute: number): TimelineEvent => ({
          event: "committed",
          sha,
          who: "Bob",
          at: at(minute),
        })
        state.subjects[pr9] = { ...state.subjects[pr9], head: { sha: "beef" } }
        state.timelines["o/r#9"] = [commit("f00d", 0), commit("beef", 5)]
        await syncIdle(inbox)
        const { arrived } = (await rowOf(inbox, "c"))!
        inbox.act([{ id: id("c"), arrived }], "done")
        await pastDeadline(inbox)
        expect(await rowIds(inbox)).toEqual([])

        state.unchanged = false
        state.inbox = [prSighting("p", 6, "author", { subject: { url: pr9 } })]
        await syncIdle(inbox)
        expect(id("p")).toBe(id("c"))
        expect(await rowIds(inbox)).toEqual([id("c")])
      })

      test("aren't checked when the pull request has a notification of its own", async () => {
        const { state, client } = makeFakeGitHub()
        state.inbox = [prSighting("1"), checkSuite("c1", 1)]
        state.runs["o/r"] = [run(1)]
        const { inbox } = makeInbox(client)
        await syncIdle(inbox)
        await syncIdle(inbox)
        expect(id("c1")).toBe(id("1"))
        expect(state.pullChecks).toEqual([])
      })
    })
  })

  describe("resolved review threads", () => {
    const setup = () => {
      const fake = makeFakeGitHub()
      const n = makeNotification("1", T1)
      fake.state.inbox = [{ ...n, subject: { ...n.subject, latestCommentUrl: null } }]
      const comment = (id: number, inReplyTo?: number): TimelineEvent => ({
        event: "review_comment",
        id,
        who: "bob",
        at: `2026-11-20T10:0${id}:00.000Z`,
        ...(inReplyTo && { inReplyTo }),
      })
      fake.state.reviewComments["o/r#7"] = [comment(1), comment(2, 1), comment(3)]
      return fake
    }
    const resolvedOf = async (inbox: Inbox, storedOnly = false) =>
      (await inbox.pages.thread(id("1"), { storedOnly }))!.items.map((e) => [
        e.key,
        e.resolved,
      ])

    test("mark the first comment of each thread with whether it is resolved, stored with the timeline", async () => {
      const { state, client } = setup()
      // A resolved thread whose first comment sema doesn't have marks nothing
      state.resolved["o/r#7"] = [1, 99]
      const { inbox, store } = makeInbox(client)
      await inbox.sync()
      const expected = [
        ["review_comment:1", true],
        ["review_comment:2", undefined],
        ["review_comment:3", undefined],
      ]
      expect(await resolvedOf(inbox)).toEqual(expected)
      expect(await resolvedOf(inbox, true)).toEqual(expected)
      // Stored with false on an unresolved thread's first comment, which the
      // page doesn't show
      expect(store.timeline(id("1"), T1)?.map((e) => [e.id, e.resolved])).toEqual([
        [1, true],
        [2, undefined],
        [3, false],
      ])
      expect(state.resolvedFetches).toBe(1)
    })

    test("aren't asked for on a pull request without review comments", async () => {
      const { state, client } = makeFakeGitHub()
      const { inbox } = makeInbox(client)
      await inbox.sync()
      await inbox.pages.thread(id("1"))
      expect(state.timelineFetches).toBeGreaterThan(0)
      expect(state.resolvedFetches).toBe(0)
    })

    test("are unknown when they can't be read, and the thread shows as before", async () => {
      const log = captureLog()
      const { state, client } = setup()
      state.resolvedError = new Error("GitHub 502 reading review threads")
      const { inbox, store } = makeInbox(client)
      await inbox.sync()
      expect((await inbox.view()).error).toBeNull()
      expect(await resolvedOf(inbox)).toEqual([
        ["review_comment:1", undefined],
        ["review_comment:2", undefined],
        ["review_comment:3", undefined],
      ])
      expect(store.timeline(id("1"), T1)?.map((e) => e.resolved)).toEqual([
        undefined,
        undefined,
        undefined,
      ])
      expect(log).toContainEqual(
        expect.stringMatching(/^stderr: .*review threads of o\/r#7: GitHub 502/),
      )
    })
  })

  describe("uploads", () => {
    const uuid = (n: number) => `5502e7b8-98d8-4dcf-9218-83b0e3ed8f8${n}`
    /** HTML with an image upload `n` at `address`, linked to it, as GitHub renders it */
    const shot = (
      n: number,
      address = `https://private-user-images.githubusercontent.com/1/2-${uuid(n)}.png?jwt=aB1.c-D_2.e${n}`,
    ) => `<p><a href="${address}"><img alt="Shot" src="${address}"></a></p>`
    const permanentShot = (n: number) =>
      shot(n, `https://github.com/user-attachments/assets/${uuid(n)}`)
    const fresh = (n: number) => `<p>Fresh ${n}</p>`

    /** A pull request whose opening post, comment 5, review comment 7, and
     *  review 50 have an upload and comment 6 has none, with fresh HTML for
     *  each upload's body */
    const setup = (privateRepo: boolean) => {
      const fake = makeFakeGitHub()
      fake.state.inbox = [prSighting("1", T1, "subscribed", { privateRepo })]
      fake.state.subjects[PR_URL] = { ...fake.state.subjects[PR_URL], body_html: shot(0) }
      fake.state.timelines["o/r#7"] = [
        { event: "commented", id: 5, who: "bob", at: at(1), bodyHtml: shot(1) },
        { event: "commented", id: 6, who: "bob", at: at(2), bodyHtml: "<p>None</p>" },
        { event: "reviewed", id: 50, who: "carol", at: at(4), bodyHtml: shot(3) },
      ]
      fake.state.reviewComments["o/r#7"] = [
        {
          event: "review_comment",
          id: 7,
          who: "carol",
          at: at(3),
          reviewId: 50,
          bodyHtml: shot(2),
        },
      ]
      fake.state.bodyHtml = {
        "o/r#7": fresh(0),
        "o/r#7 commented:5": fresh(1),
        "o/r#7 review_comment:7": fresh(2),
        "o/r#7 reviewed:50": fresh(3),
      }
      return fake
    }
    const REFRESHED = [
      "o/r#7",
      "o/r#7 commented:5",
      "o/r#7 review_comment:7",
      "o/r#7 reviewed:50",
    ]
    const htmlOf = (c: ThreadContent | null) => [
      c?.bodyHtml,
      ...(c?.items.map((e) => e.bodyHtml) ?? []),
    ]

    test("in a private repo have fresh HTML for the opening post and each listed item with one, which isn't stored", async () => {
      const { state, client } = setup(true)
      const { inbox, store } = makeInbox(client)
      await inbox.sync()
      expect(htmlOf(await inbox.pages.thread(id("1")))).toEqual([
        fresh(0),
        fresh(1),
        "<p>None</p>",
        fresh(2),
        fresh(3),
      ])
      expect(state.bodyHtmlFetches.toSorted()).toEqual(REFRESHED)
      expect(store.threadData(id("1"))!.detail.bodyHtml).toBe(shot(0))
      expect(store.timeline(id("1"), T1)!.map((e) => e.bodyHtml)).toContain(shot(1))
      // What is stored isn't enough for the page, which asks GitHub nothing
      expect(await inbox.pages.thread(id("1"), { storedOnly: true })).toBeNull()
      expect(state.bodyHtmlFetches).toHaveLength(4)
    })

    test("in a public repo are at their permanent addresses, with no request", async () => {
      const { state, client } = setup(false)
      const { inbox } = makeInbox(client)
      await inbox.sync()
      for (const storedOnly of [false, true]) {
        expect(htmlOf(await inbox.pages.thread(id("1"), { storedOnly }))).toEqual([
          permanentShot(0),
          permanentShot(1),
          "<p>None</p>",
          permanentShot(2),
          permanentShot(3),
        ])
      }
      expect(state.bodyHtmlFetches).toEqual([])
    })

    test("in a private repo cause no request for HTML without one, or for an item the page doesn't list", async () => {
      const { state, client } = makeFakeGitHub()
      const n = makeNotification("1", T1)
      state.inbox = [{ ...n, privateRepo: true }]
      // The page lists the newest 20 of the 21 comments
      state.timelines["o/r#7"] = Array.from({ length: 21 }, (_, i) => ({
        event: "commented",
        id: i,
        who: "bob",
        at: `2026-11-20T10:${String(i).padStart(2, "0")}:00.000Z`,
        bodyHtml: i === 0 ? shot(0) : '<img src="https://example.com/a.png?jwt=x">',
      }))
      state.timelines["o/r#7"].push({ event: "commented", id: 99, who: "bob", at: T1 })
      const { inbox } = makeInbox(client)
      await inbox.sync()
      const content = await inbox.pages.thread(id("1"))
      expect(content!.items.map((e) => e.key)).not.toContain("commented:0")
      expect(await inbox.pages.thread(id("1"), { storedOnly: true })).not.toBeNull()
      expect(state.bodyHtmlFetches).toEqual([])
    })

    test("keep their stored HTML when the fetch of fresh HTML fails, which is logged, and the content loads", async () => {
      const log = captureLog()
      const { state, client } = setup(true)
      state.bodyHtmlError = new Error("GitHub 502")
      const { inbox } = makeInbox(client)
      await inbox.sync()
      const content = await inbox.pages.thread(id("1"))
      expect(htmlOf(content)).toEqual([shot(0), shot(1), "<p>None</p>", shot(2), shot(3)])
      expect(content!.pull!.files).toEqual({ list: [] })
      expect(
        log.filter((l) => l.includes("couldn't refresh the uploads")).toSorted(),
      ).toEqual([
        "stderr: couldn't refresh the uploads in commented 5 of o/r#7: GitHub 502",
        "stderr: couldn't refresh the uploads in o/r#7: GitHub 502",
        "stderr: couldn't refresh the uploads in review_comment 7 of o/r#7: GitHub 502",
        "stderr: couldn't refresh the uploads in reviewed 50 of o/r#7: GitHub 502",
      ])
    })

    test("keep their stored HTML during a throttle, which a throttled fetch of fresh HTML starts", async () => {
      const { state, client } = setup(true)
      state.bodyHtmlError = Object.assign(new Error("GitHub 429"), {
        rateLimit: { retryAfterMs: 60_000 },
      })
      const { inbox } = makeInbox(client)
      await inbox.sync()
      expect(htmlOf(await inbox.pages.thread(id("1")))[0]).toBe(shot(0))
      const fetched = state.bodyHtmlFetches.length
      expect(fetched).toBeGreaterThan(0)
      state.bodyHtmlError = null
      expect(htmlOf(await inbox.pages.thread(id("1")))).toEqual([
        shot(0),
        shot(1),
        "<p>None</p>",
        shot(2),
        shot(3),
      ])
      expect(state.bodyHtmlFetches).toHaveLength(fetched)
    })
  })

  describe("a thread's Vercel preview", () => {
    // The first line of a comment by Vercel's bot on oxidecomputer/console#3450
    const REAL =
      "[vc]: #LYwedyaZNG9KI3lGIMeNsoWatTeLfqFuCL0K7nPtq9E=:eyJpc01vbm9yZXBvIjp0cnVlLCJ0eXBlIjoiZ2l0aHViIiwicHJvamVjdHMiOlt7Im5hbWUiOiJjb25zb2xlIiwicHJvamVjdElkIjoicHJqX090cVExcWNjT3E5TWpsMVRFVjQ1WVpMeUxvdFgiLCJ2MCI6ZmFsc2UsImluc3BlY3RvclVybCI6Imh0dHBzOi8vdmVyY2VsLmNvbS9veGlkZWNvbXB1dGVyL2NvbnNvbGUvQVZ2RkpOcWgxOEpBSEVUcVM3RmpLWUNvN0FlWCIsInByZXZpZXdVcmwiOiJjb25zb2xlLWdpdC1iZXR0ZXItdHJ1bmNhdGVkLWxpbmtzLW94aWRlY29tcHV0ZXIudmVyY2VsLmFwcCIsIm5leHRDb21taXRTdGF0dXMiOiJERVBMT1lFRCIsInJvb3REaXJlY3RvcnkiOm51bGx9XSwicmVxdWVzdFJldmlld1VybCI6Imh0dHBzOi8vdmVyY2VsLmNvbS92ZXJjZWwtYWdlbnQvcmVxdWVzdC1yZXZpZXc/b3duZXI9b3hpZGVjb21wdXRlciZyZXBvPWNvbnNvbGUmcHI9MzQ1MCJ9\nThe latest updates on your projects."
    const by = (who: string, body: string, id = 1): TimelineEvent => ({
      event: "commented",
      id,
      who,
      at: `2026-11-20T09:0${id}:00.000Z`,
      body,
    })
    const ready = (url: string) => ({ url, state: "ready" })
    const cases: [string, TimelineEvent[], { url: string; state: string } | null][] = [
      [
        "is at the host in the bot's comment",
        [by("vercel[bot]", REAL)],
        ready("https://console-git-better-truncated-links-oxidecomputer.vercel.app/"),
      ],
      [
        "is the first project's that has a host",
        [
          by(
            "vercel[bot]",
            vercelBody(
              ["FAILED"],
              ["DEPLOYED", "docs-b.vercel.app"],
              ["DEPLOYED", "x.dev"],
            ),
          ),
        ],
        ready("https://docs-b.vercel.app/"),
      ],
      [
        "is from the bot's newest comment",
        [
          by("vercel[bot]", vercelBody(["DEPLOYED", "old.vercel.app"]), 1),
          by("vercel[bot]", vercelBody(["DEPLOYED", "new.vercel.app"]), 2),
        ],
        ready("https://new.vercel.app/"),
      ],
      [
        "is failed and at the deployment's page when the deploy failed",
        [by("vercel[bot]", vercelBody(["FAILED", "site-b.vercel.app"]))],
        { url: "https://vercel.com/acme/FAILED", state: "failed" },
      ],
      [
        "is pending and at its host with any other status",
        [by("vercel[bot]", vercelBody(["BUILDING", "site-b.vercel.app"]))],
        { url: "https://site-b.vercel.app/", state: "pending" },
      ],
      [
        "is pending and at the deployment's page until it has a host",
        [by("vercel[bot]", vercelBody(["BUILDING"]))],
        { url: "https://vercel.com/acme/BUILDING", state: "pending" },
      ],
      [
        "is null for anyone else's comment",
        [by("bob", vercelBody(["DEPLOYED", "evil.example"]))],
        null,
      ],
      [
        "is null when the comment can't be read",
        [by("vercel[bot]", "[vc]: #h:e30=")],
        null,
      ],
      ["is null without a comment", [], null],
    ]
    test.each(cases)("%s", async (_, events, preview) => {
      const { state, client } = makeFakeGitHub()
      state.inbox = [prSighting("1", T0)]
      state.timelines["o/r#7"] = events
      const { inbox } = makeInbox(client)
      await inbox.sync()
      expect((await inbox.pages.thread(id("1")))!.pull!.preview).toEqual(preview)
    })
  })

  describe("a Vercel preview that isn't ready when stored", () => {
    const ready = { url: "https://site-b.vercel.app/", state: "ready" }
    const failed = { url: "https://vercel.com/acme/FAILED", state: "failed" }
    const setup = async (status: string) => {
      const fake = makeFakeGitHub()
      fake.state.inbox = [prSighting("1", T0)]
      fake.state.timelines["o/r#7"] = [
        {
          event: "commented",
          id: 9,
          who: "vercel[bot]",
          at: "2026-11-20T09:00:00.000Z",
          body: vercelBody([status, status === "DEPLOYED" ? "site-b.vercel.app" : ""]),
        },
      ]
      const { inbox } = makeInbox(fake.client)
      await inbox.sync()
      return { ...fake, inbox }
    }

    test.each(["FAILED", "BUILDING"])(
      "after %s, is from the comment as GitHub has it at each open, and isn't had without GitHub",
      async (status) => {
        const { state, inbox } = await setup(status)
        state.comments["o/r 9"] = vercelBody(["DEPLOYED", "site-b.vercel.app"])
        expect(await inbox.pages.thread(id("1"), { storedOnly: true })).toBeNull()
        expect(state.commentFetches).toEqual([])
        expect((await inbox.pages.thread(id("1")))!.pull!.preview).toEqual(ready)
        expect((await inbox.pages.thread(id("1")))!.pull!.preview).toEqual(ready)
        expect(state.commentFetches).toEqual(["o/r 9", "o/r 9"])
      },
    )

    test("is the stored one when the comment is gone or can't be fetched, which is logged", async () => {
      const { state, inbox } = await setup("FAILED")
      expect((await inbox.pages.thread(id("1")))!.pull!.preview).toEqual(failed)
      state.commentError = new Error("boom")
      const logged = captureLog()
      expect((await inbox.pages.thread(id("1")))!.pull!.preview).toEqual(failed)
      expect(logged.join("\n")).toContain(
        "couldn't refresh the Vercel preview of o/r#7: boom",
      )
    })

    test("a ready preview is never fetched", async () => {
      const { state, inbox } = await setup("DEPLOYED")
      for (const storedOnly of [false, true])
        expect((await inbox.pages.thread(id("1"), { storedOnly }))!.pull!.preview).toEqual(
          ready,
        )
      expect(state.commentFetches).toEqual([])
    })
  })

  test("the thread shows Git author names without treating matching commits as seen", async () => {
    const { state, client } = makeFakeGitHub()
    state.subjects[PR_URL] = { ...state.subjects[PR_URL], user: { login: "me" } }
    const n = makeNotification("1", T0, "author")
    state.inbox = [{ ...n, subject: { ...n.subject, latestCommentUrl: null } }]
    state.timelines["o/r#7"] = [
      {
        event: "committed",
        sha: "abc",
        who: "Alice Smith",
        at: "2026-11-20T09:00:00.000Z",
      },
      { event: "committed", sha: "def", who: "Me Myself", at: "2026-11-20T09:30:00.000Z" },
    ]
    const { inbox } = makeInbox(client)
    await inbox.sync()
    const content = await inbox.pages.thread(id("1"))
    expect(content!.items.map((e) => [e.key, e.who, e.seen])).toEqual([
      ["committed:abc", "Alice Smith", false],
      ["committed:def", "Me Myself", false],
    ])
  })

  test("a thread view gets a review thread whole, with what came before the clear as seen", async () => {
    const { state, client } = makeFakeGitHub()
    state.inbox = [prSighting("1", T0)]
    const before = { who: "bob", at: "2026-11-20T09:00:00.000Z" }
    state.timelines["o/r#7"] = [{ event: "reviewed", id: 50, ...before }]
    state.reviewComments["o/r#7"] = [
      { event: "review_comment", id: 5, ...before, reviewId: 50 },
    ]
    const { inbox } = makeInbox(client)
    await inbox.view()
    await inbox.idle()
    inbox.act(shown(id("1")), "done")
    await pastDeadline(inbox)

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
    state.inbox = [prSighting("1", T1)]
    inbox.sync()
    await inbox.idle()

    // The news is carol's items; bob's, from before the clear, come as seen
    const content = await inbox.pages.thread(id("1"))
    expect(content!.items.map((e) => [e.key, e.seen])).toEqual([
      ["reviewed:50", true],
      ["review_comment:5", true],
      ["reviewed:60", false],
      ["review_comment:6", false],
    ])
  })

  describe("own-activity and merge rules clear only on complete evidence", () => {
    const commentUrl = (id: number) =>
      `https://api.github.com/repos/o/r/issues/comments/${id}`
    const merged: TimelineEvent = { event: "merged", id: 900, who: "me", at: at(10) }

    // Each case is a PR first seen at 10:10 with this author, timeline, and
    // latest comment (an issue comment ID that the comment API attributes to
    // `commenter`), which the rules need the timeline to have
    const cases: {
      name: string
      author: string
      state?: "merged"
      events: TimelineEvent[]
      latest: { id: number; commenter: string }
      cleared: boolean
    }[] = [
      {
        name: "own comment, latest comment found",
        author: "me",
        events: [comment(1, "me", 5)],
        latest: { id: 1, commenter: "me" },
        cleared: true,
      },
      {
        name: "latest comment missing from the timeline",
        author: "me",
        events: [comment(1, "me", 5)],
        latest: { id: 2, commenter: "bob" },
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
          latestCommentUrl: commentUrl(c.latest.id),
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
        state.subjects[commentUrl(c.latest.id)] = { user: { login: c.latest.commenter } }
      })

      const { inbox } = makeInbox(client, { mode: "live", undoMs: 5 })
      await inbox.view()
      await inbox.idle()

      const rows = new Set((await inbox.view()).rows.map((r) => r.id))
      const result = cases.map((c, i) => [c.name, !rows.has(id(`c${i}`))])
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

      expect((await inbox.view()).rows.map((r) => r.id)).toEqual([id("e")])
      expect(state.writes).toEqual([])
      expect(store.actionsFor(id("e"))).toEqual([])
      const raw = new DatabaseSync(dbPath, { readOnly: true })
      const row = raw.prepare("SELECT found FROM sightings").get()!
      raw.close()
      expect(row.found).toBeNull()
    })
  })

  describe("onlyOwn on a first sighting", () => {
    const me = { login: "me" }
    /** The own rule on `events` at a first sighting at 10:10 of a pull request
     *  opened by `author` */
    const first = (
      events: TimelineEvent[],
      author = "me",
      createdAt: string | null = at(0),
    ) =>
      onlyOwn(
        events,
        { kind: "PullRequest", author, createdAt, updatedAt: at(10), headSha: "c0ffee" },
        null,
        me,
      )

    test("needs a thread the user opened, with something the user did", () => {
      expect(first([comment(1, "me", 5)])).toBe(true)
      expect(first([])).toBe(false)
    })

    test("counts someone else's thread when the user read its opening post on GitHub", () => {
      const transfer: TimelineEvent = { ...event("transferred", "me", 5) }
      const renamed: TimelineEvent = { ...event("renamed", "me", 6) }
      expect([
        // A transfer, comment, or close more than two minutes after it opened
        first([transfer, renamed], "alice"),
        first([comment(1, "me", 5)], "alice"),
        first([event("closed", "me", 5)], "alice"),
        // Within two minutes of the opening, or its time unknown
        first([transfer], "alice", at(4)),
        first([transfer], "alice", null),
        // Only an event that can be made without the page
        first([renamed], "alice"),
        // Someone else's transfer
        first([event("transferred", "bob", 5), renamed], "alice"),
      ]).toEqual([true, true, true, false, false, false, false])
    })

    test("counts the commits the user opened it with", () => {
      const commit = (minute: number) => ({
        event: "committed",
        sha: `c${minute}`,
        who: "Alice Smith",
        at: at(minute),
      })
      const mine = comment(1, "me", 5)
      expect([
        first([commit(2), commit(3)], "me", at(3)),
        first([commit(4)], "me", at(3)),
        first([commit(2)], "me", null),
        // The user commented on someone else's pull request
        first([commit(0), mine], "alice", at(1)),
      ]).toEqual([true, false, false, false])
    })

    test("counts a force push by login but cannot attribute a commit by name", () => {
      const forced = event("head_ref_force_pushed", "me", 5)
      expect(first([forced])).toBe(true)
      for (const who of ["me", "Me Myself", null]) {
        const commit = { event: "committed", sha: "def", who, at: at(4) }
        expect(first([commit, forced])).toBe(false)
      }
    })

    test("stops at anything by someone else: undated, after the notification, or a commit", () => {
      const mine = comment(1, "me", 5)
      expect([
        first([mine, { ...comment(2, "bob", 0), at: null }]),
        first([mine, comment(2, "bob", 11)]),
        first([mine, { event: "committed", sha: "abc", who: "Alice Smith", at: at(6) }]),
      ]).toEqual([false, false, false])
    })

    test("doesn't stop at someone else's item the user read before their comment, unless it is a commit", () => {
      const mine = comment(1, "me", 5)
      expect([
        first([comment(2, "bob", 0), mine]),
        first([comment(2, "bob", 4), mine]),
        first([event("ready_for_review", "alice", 4), mine]),
        first([{ event: "committed", sha: "abc", who: "Alice Smith", at: at(1) }, mine]),
      ]).toEqual([true, false, true, false])
    })
  })

  test("hasLatestComment finds a comment, review comment, or review by the kind and id in its address", () => {
    const api = "https://api.github.com/repos/o/r"
    const events: TimelineEvent[] = [
      comment(1, "bob", 1),
      { event: "review_comment", id: 2, who: "bob", at: at(2), body: "text" },
      { event: "reviewed", id: 3, who: "bob", at: at(3), state: "COMMENTED" },
    ]
    expect(hasLatestComment(events, `${api}/issues/comments/1`)).toBe(true)
    expect(hasLatestComment(events, `${api}/pulls/comments/2`)).toBe(true)
    expect(hasLatestComment(events, `${api}/pulls/7/reviews/3`)).toBe(true)
    // An id of another kind of item, an id not in the list, and an address of
    // anything else
    expect(hasLatestComment(events, `${api}/pulls/comments/1`)).toBe(false)
    expect(hasLatestComment(events, `${api}/issues/comments/4`)).toBe(false)
    expect(hasLatestComment(events, `${api}/releases/1`)).toBe(false)
  })

  describe("closedByOwn", () => {
    const me = { login: "me" }
    const closed = event("closed", "me", 5)
    /** What the merged rule records for the user's close in `events`, or null */
    const closedOwn = (events: TimelineEvent[]) => closedByOwn(events, me)?.match ?? null

    test("is the user's close or merge, with someone else's activity before it", () => {
      expect(closedByOwn([closed], me)).toEqual({ match: CLOSED, at: at(5) })
      expect(closedOwn([event("merged", "me", 5), closed])).toEqual(MERGED)
      expect(closedOwn([comment(1, "alice", 1), event("merged", "me", 10)])).toEqual(MERGED)
    })

    test("is null after someone else acted at or after the close, after a reopen, and for someone else's close", () => {
      expect([
        closedOwn([closed, comment(2, "bob", 6)]),
        closedOwn([event("merged", "me", 10), comment(2, "bob", 10)]),
        closedOwn([closed, event("reopened", "bob", 6)]),
        closedOwn([closed, event("reopened", "me", 6)]),
        closedOwn([event("closed", "bob", 5)]),
      ]).toEqual([null, null, null, null, null])
    })

    test("is null for an auto-merge, unless auto-merge was disabled before the merge", () => {
      const merge = [event("merged", "me", 10), event("closed", "me", 10)]
      const enabled = event("auto_squash_enabled", "me", 1)
      const disabled = event("auto_merge_disabled", "me", 2)
      expect([
        closedOwn([enabled, ...merge]),
        closedOwn([event("auto_merge_enabled", "bob", 1), ...merge]),
        closedOwn([enabled, disabled, event("auto_rebase_enabled", "me", 3), ...merge]),
        closedOwn([enabled, disabled, ...merge]),
      ]).toEqual([null, null, null, MERGED])
    })

    test("takes a close dated up to 5 seconds after a merge as that merge's", () => {
      const merge = event("merged", "me", 10)
      const closedAfter = (seconds: number): TimelineEvent => ({
        ...event("closed", "me", 10),
        at: new Date(Date.parse(at(10)) + seconds * 1000).toISOString(),
      })
      const enabled = event("auto_squash_enabled", "me", 1)
      expect([
        closedOwn([merge, closedAfter(1)]),
        closedOwn([enabled, merge, closedAfter(1)]),
        closedOwn([merge, closedAfter(6)]),
        closedOwn([enabled, merge, closedAfter(6)]),
      ]).toEqual([MERGED, null, CLOSED, CLOSED])
      const news = (...events: TimelineEvent[]) =>
        newsOf(events, null, "me").map((e) => e.event)
      expect([
        news(merge, closedAfter(0)),
        news(merge, closedAfter(1)),
        news(merge, closedAfter(6)),
        news(merge, { ...closedAfter(1), who: "bob" }),
        news(event("closed", "me", 5), merge),
      ]).toEqual([
        ["merged"],
        ["merged"],
        ["merged", "closed"],
        ["merged", "closed"],
        ["closed", "merged"],
      ])
    })

    test("is the user's close after someone else reopened the thread", () => {
      const reopened = [comment(1, "bob", 0), closed, event("reopened", "bob", 20)]
      expect(closedOwn([...reopened, event("closed", "me", 30)])).toEqual(CLOSED)
    })
  })

  describe("a commit with no known pusher", () => {
    const me = { login: "me" }
    const commit = (who: string, at: string, sha = who): TimelineEvent => ({
      event: "committed",
      sha,
      who,
      at,
    })
    const comment: TimelineEvent = {
      event: "commented",
      id: 1,
      who: "me",
      at: "2026-11-20T10:30:00.000Z",
      body: "note",
    }
    const closed: TimelineEvent = { ...comment, event: "closed", body: null }
    const before = "2026-11-19T10:00:00.000Z"
    const late = "2026-11-20T10:45:00.000Z"
    /** The own rule on the user's comment and `events`, at a sighting of a
     *  pull request at T1 with `head`, after one at T0 with `previousHead`
     *  that was polled at 10:01 */
    const own = (
      events: TimelineEvent[],
      head: string | null,
      previousHead: string | null = "a",
    ) =>
      onlyOwn(
        [comment, ...events],
        {
          kind: "PullRequest",
          author: "me",
          createdAt: null,
          updatedAt: T1,
          headSha: head,
        },
        { updatedAt: T0, polledAt: "2026-11-20T10:01:00.000Z", headSha: previousHead },
        me,
      )

    test("a new head stops the own rule regardless of author name or date", () => {
      for (const who of ["Alice Smith", "Me Myself", "me"]) {
        expect(own([commit(who, before, "b")], "b")).toBe(false)
        expect(own([commit(who, late, "b")], "b")).toBe(false)
      }
    })

    test("doesn't stop the own rule when the head is the same, whatever its author date", () => {
      expect(own([commit("Alice Smith", late)], "a")).toBe(true)
    })

    test("with the same head, stops the own rule when dated between the previous sighting and its poll", () => {
      expect(own([commit("Alice Smith", "2026-11-20T10:00:30.000Z")], "a")).toBe(false)
    })

    test("a head unknown at either sighting stops the own rule", () => {
      expect([own([], null), own([], "a", null), own([], null, null)]).toEqual([
        false,
        false,
        false,
      ])
    })

    test("the user's force push passes the own rule with every commit it left, whoever wrote them", () => {
      const forced = { event: "head_ref_force_pushed", who: "me", at: late, sha: "b" }
      const pushed = [commit("Alice Smith", late, "x"), commit("Me Myself", before, "b")]
      expect(own([...pushed, forced], "b")).toBe(true)
      // Before the timeline lists the commits
      expect(own([forced], "b")).toBe(true)
      // Someone pushed on top of it, or force-pushed after it
      expect(own([...pushed, forced, commit("Me Myself", late, "c")], "c")).toBe(false)
      expect(own([...pushed, forced, { ...forced, who: "alice" }], "b")).toBe(false)
      expect(own([...pushed, { ...forced, who: "alice" }], "b")).toBe(false)
    })

    test("a force push by someone else stops the own rule", () => {
      const forced: TimelineEvent = {
        event: "head_ref_force_pushed",
        who: "alice",
        at: late,
      }
      expect(own([forced], "a")).toBe(false)
    })

    test("on an issue, the own rule has no heads to compare", () => {
      const issue = {
        kind: "Issue",
        author: "alice",
        createdAt: null,
        updatedAt: T1,
        headSha: null,
      }
      const previous = { updatedAt: T0, polledAt: T0, headSha: null }
      expect([
        onlyOwn([comment], issue, previous, me),
        onlyOwn([comment, { ...comment, id: 2, who: "bob" }], issue, previous, me),
      ]).toEqual([true, false])
    })

    test("someone else's event that isn't news, or is a label or milestone change, doesn't stop the own rule; other news does", () => {
      const issue = {
        kind: "Issue",
        author: "alice",
        createdAt: null,
        updatedAt: T1,
        headSha: null,
      }
      const previous = { updatedAt: T0, polledAt: T0, headSha: null }
      const assigned: TimelineEvent = {
        event: "assigned",
        id: 3,
        who: "me",
        at: comment.at,
        assignee: "fakemonster",
      }
      const by = (event: string, who: string): TimelineEvent => ({
        event,
        id: 4,
        who,
        at: "2026-11-20T10:10:00.000Z",
      })
      expect([
        onlyOwn([by("added_to_project_v2", "bot"), assigned], issue, previous, me),
        onlyOwn([{ ...by("subscribed", "bob"), at: null }, assigned], issue, previous, me),
        onlyOwn([by("milestoned", "bob"), assigned], issue, previous, me),
        onlyOwn([{ ...by("labeled", "bob"), at: null }, assigned], issue, previous, me),
        onlyOwn([by("renamed", "bob"), assigned], issue, previous, me),
        onlyOwn([{ ...by("unassigned", "bob"), at: null }, assigned], issue, previous, me),
      ]).toEqual([true, true, true, true, false, false])
    })

    test("a backdated push stays in the inbox even alongside the user's comment", async () => {
      const kept = async (who: string) => {
        const { state, client } = makeFakeGitHub()
        state.inbox = [prSighting("1", T0)]
        state.timelines["o/r#7"] = [{ event: "commented", id: 2, who: "bob", at: T0 }]
        const { inbox } = makeInbox(client)
        await inbox.sync()
        inbox.act(shown(id("1")), "done")
        await pastDeadline(inbox)
        // A commit written the day before is pushed, and the user comments
        state.subjects[PR_URL] = { ...state.subjects[PR_URL], head: { sha: "b" } }
        state.timelines["o/r#7"].push(commit(who, before, "b"), comment)
        state.inbox = [prSighting("1", T1)]
        await syncIdle(inbox)
        return (await inbox.view()).rows.length === 1
      }
      expect([await kept("Alice Smith"), await kept("Me Myself")]).toEqual([true, true])
    })

    test("doesn't stop the merged rule, whatever its date", () => {
      const after = "2026-11-20T11:00:00.000Z"
      const closedOwn = (c: TimelineEvent) => closedByOwn([closed, c], me)?.match
      expect([
        closedOwn(commit("Alice Smith", before)),
        closedOwn(commit("Alice Smith", after)),
        closedOwn(commit("Me Myself", after)),
      ]).toEqual([CLOSED, CLOSED, CLOSED])
    })
  })

  describe("readByOwn", () => {
    const me = { login: "me" }
    const by = (kind: string, who: string, minute: number): TimelineEvent => ({
      ...event(kind, who, minute),
      ...(kind === "reviewed" && { state: "APPROVED" }),
    })

    test("is the time of the user's newest comment, review, review comment, close, merge, or transfer", () => {
      for (const kind of [
        "commented",
        "reviewed",
        "review_comment",
        "closed",
        "merged",
        "transferred",
      ])
        expect(readByOwn([by(kind, "me", 10), by("commented", "bob", 20)], me).at).toBe(
          at(10),
        )
      expect(readByOwn([by("commented", "me", 10), by("closed", "me", 20)], me).at).toBe(
        at(20),
      )
    })

    test("isn't set by the user's push, label change, or anything else, or by someone else", () => {
      const pushed: TimelineEvent = {
        event: "committed",
        sha: "b",
        who: "Me Myself",
        at: at(10),
      }
      const labeled = { ...by("labeled", "me", 10), label: "bug" }
      const events = [
        pushed,
        labeled,
        by("ready_for_review", "me", 10),
        by("commented", "bob", 10),
      ]
      expect(readByOwn(events, me).at).toBeNull()
    })

    test("isn't set by an auto-merge, which GitHub records as by whoever enabled it", () => {
      const enabled = by("auto_squash_enabled", "me", 0)
      expect(
        readByOwn([enabled, by("merged", "me", 10), by("closed", "me", 10)], me).at,
      ).toBeNull()
    })

    test("counts someone else's item as read when it is before the user's, or more than 2 minutes before when it has text to read", () => {
      const mine = by("commented", "me", 20)
      const read = (e: TimelineEvent) => readByOwn([e, mine], me).read(e)
      const before = (minutes: number) =>
        new Date(Date.parse(at(20)) - minutes * 60_000).toISOString()
      const text: TimelineEvent = { ...by("commented", "bob", 0), body: "Hi" }
      const ready = by("ready_for_review", "bob", 0)
      expect([
        read({ ...text, at: before(2) }),
        read({ ...text, at: before(2.5) }),
        read({ ...ready, at: at(20) }),
        read({ ...ready, at: before(0.5) }),
      ]).toEqual([false, true, false, true])
      // A minute before, what has text to read
      const review = { ...by("reviewed", "bob", 0), at: before(1) }
      expect([
        read({ ...review, body: "Looks good" }),
        read(review),
        read({ event: "review_comment", id: 7, who: "bob", at: before(1), body: "here" }),
        read({ ...text, at: before(1), body: "", bodyHtml: "<p>Hi</p>" }),
        read({ ...text, at: before(1), body: " " }),
      ]).toEqual([false, true, false, false, true])
    })

    test("dates a comment in a review by when the review was submitted, since it is pending until then", () => {
      const mine = by("commented", "me", 20)
      const written: TimelineEvent = {
        event: "review_comment",
        id: 51,
        who: "bob",
        at: at(0),
        body: "here",
        reviewId: 50,
      }
      const review = (minute: number) => ({ ...by("reviewed", "bob", minute), id: 50 })
      expect(readByOwn([written, review(25), mine], me).read(written)).toBe(false)
      expect(readByOwn([written, review(10), mine], me).read(written)).toBe(true)
    })
  })

  describe("foundSince", () => {
    const me = { login: "me" }
    const comment: TimelineEvent = {
      event: "commented",
      id: 1,
      who: "bob",
      at: "2026-11-20T09:00:00.000Z",
      body: "Please rename this",
      bodyHtml: "<p>Please rename this</p>",
    }
    const review = (resolved?: boolean): TimelineEvent => ({
      event: "review_comment",
      id: 5,
      who: "bob",
      at: "2026-11-20T09:30:00.000Z",
      body: "here",
      ...(resolved !== undefined && { resolved }),
    })
    const reply: TimelineEvent = { ...review(), id: 6, who: "me", inReplyTo: 5 }
    const stored = [comment, review(false), reply]
    const previous = { updatedAt: T0, polledAt: T0, headSha: "a" }
    const pr = {
      kind: "PullRequest",
      author: "alice",
      createdAt: null as string | null,
      updatedAt: T1,
      headSha: "a" as string | null,
      body: "Opening" as string | null,
    }
    /** What a sighting at T1 found from `events`, against the stored
     *  timeline and opening post */
    const judged = (
      events: TimelineEvent[],
      t = pr,
      before: { events: TimelineEvent[] | null; body: string | null } = {
        events: stored,
        body: "Opening",
      },
      prev: typeof previous | null = previous,
    ) => foundSince(events, t, prev, before, me)
    const since = (...args: Parameters<typeof judged>) => judged(...args).found
    const bobLater: TimelineEvent = { ...comment, id: 2, at: "2026-11-20T10:30:00.000Z" }

    test("the user's merge is their own, and an auto-merge is activity", () => {
      const by = (event: string, minute: number): TimelineEvent => ({
        event,
        id: 900 + minute,
        who: "me",
        at: at(minute),
      })
      const merge = [by("merged", 40), by("closed", 40)]
      const enabled = { ...by("auto_squash_enabled", 0), at: "2026-11-20T08:00:00.000Z" }
      expect(judged([...stored, ...merge])).toEqual({
        found: "own",
        added: [],
        readText: false,
      })
      expect(
        judged([...stored, enabled, ...merge], pr, {
          events: [...stored, enabled],
          body: "Opening",
        }),
      ).toEqual({
        found: "activity",
        added: [itemKey(merge[0]!)],
        readText: false,
      })
      // With no stored timeline, onlyOwn decides
      const unstored = { events: null, body: null }
      expect(since([...stored, ...merge], pr, unstored)).toBe("own")
      expect(since([...stored, enabled, ...merge], pr, unstored)).toBe("activity")
    })

    test("a review thread resolved since, by anyone, is a change", () => {
      expect(since([comment, review(true), reply])).toBe("changed")
    })

    test("a review thread resolved before the previous sighting is no change", () => {
      const resolved = [comment, review(true), reply]
      expect(since(resolved, pr, { events: resolved, body: "Opening" })).toBe("same")
    })

    test("an edited comment or opening post is a change", () => {
      const edited = { ...comment, body: "Please rename it", bodyHtml: "<p>it</p>" }
      expect(since([edited, review(false), reply])).toBe("changed")
      expect(since(stored, { ...pr, body: "Opening, edited" })).toBe("changed")
    })

    test("a review thread unresolved since is a change", () => {
      const resolved = [comment, review(true), reply]
      expect(since(stored, pr, { events: resolved, body: "Opening" })).toBe("changed")
    })

    test("a review thread whose resolved state is unknown, then or now, is no change", () => {
      // A timeline stored before sema kept unresolved review threads, or one
      // fetched when the review threads couldn't be read, has no `resolved`
      const unknown = [comment, review(), reply]
      const before = { events: unknown, body: "Opening" }
      expect(since([comment, review(false), reply], pr, before)).toBe("same")
      expect(since([comment, review(true), reply], pr, before)).toBe("same")
      expect(since(unknown)).toBe("same")
      const edited = { ...comment, body: "Please rename it" }
      expect(since([edited, review(false), reply], pr, before)).toBe("changed")
    })

    test("a label event stored before sema kept its label and color is unchanged", () => {
      const labeled: TimelineEvent = { event: "labeled", id: 9, who: "bob", at: comment.at }
      const before = { events: [...stored, labeled], body: "Opening" }
      const fresh = { ...labeled, label: "bug", labelColor: "d73a4a" }
      expect(since([...stored, fresh], pr, before)).toBe("same")
    })

    test("a reaction added or removed is no change", () => {
      const liked = { ...comment, reactions: { "+1": 1 } }
      expect(since([liked, review(false), reply])).toBe("same")
      expect(
        since(stored, pr, { events: [liked, review(false), reply], body: "Opening" }),
      ).toBe("same")
    })

    test("nothing different is no change", () => {
      expect(since(stored)).toBe("same")
      // A body that wasn't fetched at either sighting can't tell an edit
      expect(since(stored, { ...pr, body: null })).toBe("same")
      expect(
        since(stored, { ...pr, body: "Opening, edited" }, { events: stored, body: null }),
      ).toBe("same")
    })

    test("the user's force push is their own, until someone may have pushed on top of it", () => {
      const at = bobLater.at!
      const commit = (sha: string) => ({ event: "committed", sha, who: "Bob", at })
      const forced = { event: "head_ref_force_pushed", id: 50, sha: "b", who: "me", at }
      const mine = [...stored, commit("x"), commit("b"), forced]
      expect(since(mine, { ...pr, headSha: "b" })).toBe("own")
      expect(since([...stored, forced], { ...pr, headSha: "b" })).toBe("own")
      expect(since([...mine, commit("c")], { ...pr, headSha: "c" })).toBe("activity")
    })

    test("a new head is activity before the timeline lists its commits", () => {
      const pushed = { ...pr, headSha: "b" }
      expect(since(stored, pushed)).toBe("activity")
      expect(since([...stored, { ...bobLater, who: "me" }], pushed)).toBe("activity")
    })

    test("a new item by someone else is activity, whatever its date, with or without a change", () => {
      const edited = { ...comment, body: "Please rename it" }
      // Before the previous sighting, though after the user's reply
      const missed = { ...bobLater, at: "2026-11-20T09:45:00.000Z" }
      expect(judged([comment, review(true), reply, bobLater])).toEqual({
        found: "activity",
        added: ["commented:2"],
        readText: false,
      })
      expect(since([edited, review(false), reply, bobLater])).toBe("activity")
      expect(since([...stored, missed])).toBe("activity")
      const commit: TimelineEvent = { event: "committed", sha: "b", who: "Alice", at: T0 }
      expect(since([...stored, commit], { ...pr, headSha: "b" })).toBe("activity")
    })

    test("anything new by the user alone is own, whether the page lists it or not", () => {
      expect(since([...stored, { ...bobLater, who: "me" }])).toBe("own")
      const deleted: TimelineEvent = { event: "head_ref_deleted", id: 7, who: "me", at: T1 }
      expect(since([...stored, deleted])).toBe("own")
      // With someone else's new item too, it is activity
      expect(since([...stored, deleted, bobLater])).toBe("activity")
    })

    test("someone else's new label or milestone change, which GitHub sends no notification for, isn't activity", () => {
      // The user's review, with a milestone set by someone else since the
      // previous sighting
      const milestoned: TimelineEvent = {
        event: "milestoned",
        id: 8,
        who: "alice",
        at: "2026-11-20T10:05:00.000Z",
        milestone: "15",
      }
      const reviewed: TimelineEvent = {
        event: "reviewed",
        id: 9,
        who: "me",
        at: T1,
        state: "COMMENTED",
      }
      const mine = { ...reply, id: 10, at: T1, reviewId: 9 }
      expect(judged([...stored, milestoned, reviewed, mine])).toEqual({
        found: "own",
        added: [],
        readText: false,
      })
      const labeled = { ...milestoned, event: "labeled", label: "bug" }
      expect(since([...stored, milestoned, labeled])).toBe("changed")
      expect(since([...stored, labeled, bobLater])).toBe("activity")
      // With no stored timeline, onlyOwn agrees
      const none = { events: null, body: "Opening" }
      expect(since([...stored, milestoned, reviewed, mine], pr, none)).toBe("own")
    })

    describe("someone else's new item before the user's own comment, review, close, or merge", () => {
      // Alice marks the pull request ready at 10:30, and the user comments at 10:50
      const ready: TimelineEvent = { ...event("ready_for_review", "alice", 30), id: 8 }
      const mine = { ...bobLater, id: 3, who: "me", at: at(50) }
      const bob = (minute: number) => ({ ...bobLater, id: 4, at: at(minute) })

      test("is reported when it has text to read, with or without a stored timeline", () => {
        const none = { events: null, body: "Opening" }
        for (const before of [undefined, none]) {
          expect(judged([...stored, bob(40), mine], pr, before)).toEqual({
            found: "own",
            added: [],
            readText: true,
          })
          expect(judged([...stored, ready, mine], pr, before)).toEqual({
            found: "own",
            added: [],
            readText: false,
          })
        }
      })

      test("isn't activity with no stored timeline to compare either", () => {
        const none = { events: null, body: "Opening" }
        expect(judged([...stored, bob(40), ready, mine], pr, none)).toEqual({
          found: "own",
          added: [],
          readText: true,
        })
        expect(judged([...stored, bob(49), mine], pr, none)).toEqual({
          found: "activity",
          added: ["commented:4"],
          readText: false,
        })
      })

      test("isn't activity when it has no text, or is a comment from more than 2 minutes before", () => {
        expect(judged([...stored, ready, mine])).toEqual({
          found: "own",
          added: [],
          readText: false,
        })
        expect(since([...stored, bob(40), mine])).toBe("own")
        // Before the user's reply in the stored timeline, with nothing new of
        // the user's, it is only a change
        expect(since([...stored, { ...ready, at: "2026-11-20T09:20:00.000Z" }])).toBe(
          "changed",
        )
      })

      test("is activity when it is a comment from 2 minutes before or less, or comes after", () => {
        expect(judged([...stored, bob(49), mine])).toEqual({
          found: "activity",
          added: ["commented:4"],
          readText: false,
        })
        expect(since([...stored, mine, { ...ready, at: at(55) }])).toBe("activity")
      })

      test("is activity when it is a commit, which can be pushed after it was written", () => {
        const commit: TimelineEvent = {
          event: "committed",
          sha: "b",
          who: "Alice",
          at: at(30),
        }
        expect(since([...stored, commit, mine], { ...pr, headSha: "b" })).toBe("activity")
      })

      test("is activity when the user's only new item is a push or a label change", () => {
        const pushed: TimelineEvent = {
          event: "committed",
          sha: "b",
          who: "Me Myself",
          at: at(50),
        }
        expect(since([...stored, ready, pushed], { ...pr, headSha: "b" })).toBe("activity")
        const labeled = { ...event("labeled", "me", 50), label: "bug" }
        expect(since([...stored, ready, labeled])).toBe("activity")
      })
    })

    test("someone else's new event that the page doesn't list is no change", () => {
      const connected: TimelineEvent = { event: "connected", id: 8, who: "alice", at: T1 }
      const undated = { ...bobLater, at: null }
      expect(since([...stored, connected])).toBe("same")
      expect(since([...stored, undated])).toBe("same")
      expect(since([comment, review(true), reply, connected])).toBe("changed")
    })

    test("an item gone is a change, and an item that differs other than in its text is not", () => {
      expect(since([comment, review(false)])).toBe("changed")
      expect(since([{ ...comment, url: "elsewhere" }, review(false), reply])).toBe("same")
    })

    test("a stored item dated after the previous sighting was polled is new, since the stored timeline was fetched later, unless it is a commit", () => {
      const late = [...stored, bobLater]
      expect(since(late, pr, { events: late, body: "Opening" })).toBe("activity")
      const commit: TimelineEvent = { event: "committed", sha: "a", who: "Alice", at: T1 }
      const pushed = [...stored, commit]
      expect(since(pushed, pr, { events: pushed, body: "Opening" })).toBe("same")
    })

    test("a stored commit listed after the previous sighting's head is new once the head has changed", () => {
      const commit = (sha: string, who = "Alice"): TimelineEvent => ({
        event: "committed",
        sha,
        who,
        at: "2026-11-20T08:00:00.000Z",
      })
      const pushed = [commit("0"), commit("a"), ...stored, commit("b")]
      const before = { events: pushed, body: "Opening" }
      expect(judged(pushed, { ...pr, headSha: "b" }, before)).toEqual({
        found: "activity",
        added: ["committed:b"],
        readText: false,
      })
      expect(since(pushed, pr, before)).toBe("same")
      const mine = [commit("a"), ...stored, commit("b", "Me Myself")]
      expect(since(mine, { ...pr, headSha: "b" }, { ...before, events: mine })).toBe(
        "activity",
      )
    })

    test("with no stored timeline or no previous sighting, onlyOwn decides, and the new items are those dated after the previous sighting", () => {
      const none = { events: null, body: "Opening" }
      expect(judged([...stored, bobLater], pr, none)).toEqual({
        found: "activity",
        added: ["commented:2"],
        readText: false,
      })
      expect(since([...stored, { ...bobLater, who: "me" }], pr, none)).toBe("own")
      expect(since(stored, pr, none)).toBe("activity")
      expect(since(stored, pr, undefined, null)).toBe("activity")
    })
  })

  describe("a sighting with only changes to what the thread had", () => {
    const at = (s: number) => `2026-11-20T10:00:${String(s).padStart(2, "0")}.000Z`
    /** A pull request by the user with bob's comment and review comment at
     *  its first sighting, and the user's reply at its second */
    const setup = async () => {
      const { state, client } = makeFakeGitHub()
      state.subjects[PR_URL] = { ...state.subjects[PR_URL], user: { login: "me" } }
      const sighting = (s: number) => {
        const n = makeNotification("1", at(s), "author")
        return { ...n, subject: { ...n.subject, latestCommentUrl: null } }
      }
      state.timelines["o/r#7"] = [
        { event: "commented", id: 1, who: "bob", at: at(0), body: "Please rename this" },
      ]
      state.reviewComments["o/r#7"] = [
        { event: "review_comment", id: 5, who: "bob", at: at(0), body: "here" },
      ]
      const { inbox, store } = makeInbox(client)
      const sync = async (s: number) => {
        state.inbox = [sighting(s)]
        await inbox.sync()
        await inbox.idle()
      }
      await sync(0)
      state.timelines["o/r#7"]!.push({
        event: "commented",
        id: 2,
        who: "me",
        at: at(30),
        body: "Renamed",
      })
      await sync(32)
      const rows = async () =>
        (await inbox.view()).rows.map((r) => [r.id, r.updatedAt, r.unseen])
      return { state, inbox, store, sync, rows }
    }
    const resolve = (state: ReturnType<typeof makeFakeGitHub>["state"]) => {
      state.resolved["o/r#7"] = [5]
    }
    const editComment = (state: ReturnType<typeof makeFakeGitHub>["state"]) => {
      const timeline = state.timelines["o/r#7"]!
      timeline[0] = { ...timeline[0]!, body: "Rename it" }
    }
    const editBody = (state: ReturnType<typeof makeFakeGitHub>["state"]) => {
      state.subjects[PR_URL] = { ...state.subjects[PR_URL], body: "Edited opening" }
    }

    for (const [name, change] of [
      ["a resolved review thread", resolve],
      ["an edited comment", editComment],
      ["an edited description", editBody],
    ] as const) {
      test(`${name} keeps the row as it was and is stored as only changes`, async () => {
        const log = captureLog()
        const { state, inbox, store, sync, rows } = await setup()
        inbox.markSeen(id("1"), arrivedAt(id("1"), at(0)), [
          "commented:1",
          "review_comment:5",
          "commented:2",
        ])
        expect(await rows()).toEqual([[id("1"), at(0), false]])
        change(state)
        await sync(45)
        expect(await rows()).toEqual([[id("1"), at(0), false]])
        expect(store.threadData(id("1"))?.newestUpdatedAt).toBe(at(45))
        expect(log).toContainEqual(
          expect.stringMatching(/^nothing new on o\/r#7 at .*:45\.000Z, only changes$/),
        )
      })
    }
  })

  describe("a sighting with nothing new on the page", () => {
    const sec = (s: number) => `2026-11-20T10:00:${String(s).padStart(2, "0")}.000Z`
    /** A pull request with bob's comment and review comment at its first
     *  sighting, at 10:00:00 */
    const setup = async () => {
      const { state, client } = makeFakeGitHub()
      state.timelines["o/r#7"] = [comment(1, "bob", sec(0))]
      state.reviewComments["o/r#7"] = [
        { event: "review_comment", id: 5, who: "bob", at: sec(0), body: "here" },
      ]
      state.inbox = [prSighting("1", sec(0))]
      const { inbox, store } = makeInbox(client)
      await syncIdle(inbox)
      /** List the notification again at `s` seconds past 10:00 */
      const relist = async (s: number) => {
        state.inbox = [prSighting("1", sec(s))]
        await syncIdle(inbox)
      }
      const rows = async () => (await inbox.view()).rows.map((r) => [r.updatedAt, r.unseen])
      const open = () =>
        inbox.markSeen(id("1"), arrivedAt(id("1"), sec(0)), [
          "commented:1",
          "review_comment:5",
        ])
      const newest = () => store.threadData(id("1"))?.newestUpdatedAt
      return { state, inbox, relist, rows, open, newest }
    }
    /** Fake only the clock, from now on, so that `later` moves it */
    const fakeClock = () => {
      vi.useFakeTimers({ toFake: ["Date"] })
      onTestFinished(() => void vi.useRealTimers())
    }
    const later = (ms: number) => vi.setSystemTime(Date.now() + ms)

    test("someone else's event that the page doesn't list leaves an opened row without a dot", async () => {
      const { state, relist, rows, open, newest } = await setup()
      open()
      fakeClock()
      state.timelines["o/r#7"]!.push({
        event: "connected",
        id: 50,
        who: "alice",
        at: sec(30),
      })
      await relist(31)
      later(31_000)
      await relist(31)
      expect(newest()).toBe(sec(31))
      expect(await rows()).toEqual([[sec(0), false]])
    })

    test("someone else's event that the page doesn't list leaves a done thread done", async () => {
      const { state, inbox, relist, rows, newest } = await setup()
      inbox.act(shown(id("1")), "done")
      await pastDeadline(inbox)
      expect(await rows()).toEqual([])
      fakeClock()
      state.timelines["o/r#7"]!.push({
        event: "cross-referenced",
        who: "alice",
        at: sec(30),
      })
      await relist(31)
      later(31_000)
      await relist(31)
      expect(newest()).toBe(sec(31))
      expect(await rows()).toEqual([])
    })

    test("a second listing after the user's comment, with only earlier or unlisted differences, leaves the thread done", async () => {
      const { state, inbox, relist, rows, newest } = await setup()
      inbox.act(shown(id("1")), "done")
      await pastDeadline(inbox)
      // The user comments, and the own rule marks the thread done
      state.timelines["o/r#7"]!.push(comment(2, "me", sec(20)))
      await relist(20)
      expect(await rows()).toEqual([])
      fakeClock()
      // Listed again 20 seconds later. The review threads can't be read, and
      // someone else has an event the page doesn't list, dated earlier.
      state.resolvedError = new Error("GitHub 502")
      state.timelines["o/r#7"]!.push({
        event: "subscribed",
        id: 60,
        who: "carol",
        at: sec(10),
      })
      await relist(40)
      later(31_000)
      await relist(40)
      expect(newest()).toBe(sec(40))
      expect(await rows()).toEqual([])
    })

    test("is judged again with a fresh timeline before it counts, and a comment the timeline lacked at first dots the row", async () => {
      const log = captureLog()
      const { state, relist, rows, open, newest } = await setup()
      open()
      fakeClock()
      // The notification is of a review comment that the timeline lacks for now
      await relist(30)
      expect(newest()).toBe(sec(0))
      expect(await rows()).toEqual([[sec(0), false]])
      expect(log).toContainEqual(expect.stringContaining("1 to judge again"))
      state.reviewComments["o/r#7"]!.push({
        event: "review_comment",
        id: 6,
        who: "carol",
        at: sec(29),
        body: "and here",
      })
      later(31_000)
      await relist(30)
      expect(newest()).toBe(sec(30))
      expect(await rows()).toEqual([[sec(30), true]])
      expect(log).toContainEqual(
        expect.stringMatching(/^activity on o\/r#7 at .*:30\.000Z: review_comment:6$/),
      )
    })

    test("a push is judged again until the timeline lists its commit, or for 30 seconds", async () => {
      const { state, relist, rows, open, newest, inbox } = await setup()
      const head = (sha: string) =>
        (state.subjects[PR_URL] = { ...state.subjects[PR_URL], head: { sha } })
      const commit = (sha: string) => ({ event: "committed", sha, who: "Bob", at: sec(1) })
      head("a")
      state.timelines["o/r#7"]!.push(commit("a"))
      await relist(10)
      open()
      fakeClock()
      // Someone else's comment is there, but the commit pushed with it isn't
      head("b")
      state.timelines["o/r#7"]!.push(comment(9, "bob", sec(29)))
      await relist(30)
      expect(newest()).toBe(sec(10))
      state.timelines["o/r#7"]!.push(commit("b"))
      later(31_000)
      await relist(30)
      expect(newest()).toBe(sec(30))
      const { items } = (await inbox.pages.thread(id("1")))!
      expect(items.map((e) => e.key)).toContain("committed:b")

      head("c")
      await relist(50)
      expect(newest()).toBe(sec(30))
      later(31_000)
      await relist(50)
      expect(newest()).toBe(sec(50))
      expect(await rows()).toEqual([[sec(50), true]])
    })

    test("with still nothing new at least 30 seconds later adds nothing, and the log says so", async () => {
      const log = captureLog()
      const { relist, rows, open, newest } = await setup()
      open()
      fakeClock()
      await relist(30)
      later(10_000)
      await relist(30)
      expect(newest()).toBe(sec(0))
      later(21_000)
      await relist(30)
      expect(newest()).toBe(sec(30))
      expect(await rows()).toEqual([[sec(0), false]])
      expect(log).toContainEqual(
        expect.stringMatching(
          /^nothing new on o\/r#7 at .*:30\.000Z, and no change found$/,
        ),
      )
    })
  })

  describe("inbox row news", () => {
    const setup = async (body: string, events: TimelineEvent[] = []) => {
      const { state, client } = makeFakeGitHub()
      state.subjects[PR_URL] = { user: { login: "alice" }, body }
      state.timelines["o/r#7"] = events
      state.inbox = [prSighting("1")]
      const { inbox } = makeInbox(client)
      await syncIdle(inbox)
      const row = async () => (await inbox.view()).rows[0]!
      const relist = async (minute: number, reason = "subscribed") => {
        state.inbox = [prSighting("1", minute, reason)]
        await syncIdle(inbox)
        return row()
      }
      return { state, inbox, row, relist }
    }

    test("an opening mention outranks a reply until the user opens the thread", async () => {
      const { inbox, row } = await setup("Please check, @Me", [comment(1, "bob", 0)])
      expect((await row()).news).toMatchObject({
        event: "opened",
        mentionsYou: true,
        text: "Please check, @Me",
        more: 1,
      })
      inbox.markSeen(id("1"), arrivedAt(id("1"), T0), [])
      expect((await row()).news).toMatchObject({ who: "bob", more: 0 })
      inbox.markSeen(id("1"), arrivedAt(id("1"), T0), ["commented:1"])
      expect((await row()).news).toMatchObject({
        event: "opened",
        mentionsYou: true,
        more: 0,
      })
    })

    test("a visit with no items keeps the opening preview until the author comments", async () => {
      const { state, inbox, row, relist } = await setup("Original")
      inbox.markSeen(id("1"), arrivedAt(id("1"), T0), [])
      expect(await row()).toMatchObject({
        unseen: false,
        news: { event: "opened", text: "Original" },
      })
      state.timelines["o/r#7"]!.push(comment(1, "alice", 5, "Fixed"))
      expect(await relist(5)).toMatchObject({
        unseen: true,
        news: { event: "commented", text: "Fixed" },
      })
    })

    test("a mention added by an edit survives a visit but a repeated reason loses priority", async () => {
      const { state, inbox, row, relist } = await setup("Original")
      inbox.act(shown(id("1")), "done")
      await pastDeadline(inbox)
      state.subjects[PR_URL]!.body = "Original. @me can you check?"
      const edited = await relist(5, "mention")
      expect(edited).toMatchObject({
        unseen: true,
        news: { event: "mentioned", who: null, mentionsYou: true },
      })
      inbox.markSeen(edited.id, edited.arrived, [])
      expect(await row()).toMatchObject({ unseen: false, news: edited.news })
      state.timelines["o/r#7"]!.push(comment(1, "bob", 10, "Fixed"))
      expect((await relist(10, "mention")).news).toMatchObject({
        who: "bob",
        text: "Fixed",
        more: 0,
      })
    })
  })

  describe("someone else's item before the user's own comment", () => {
    /** A pull request in the inbox with bob's comment at its first sighting
     *  at T0 (10:00), opened with the comment seen */
    const setup = async () => {
      const { state, client } = makeFakeGitHub()
      state.timelines["o/r#7"] = [comment(1, "bob", T0)]
      state.inbox = [prSighting("1", T0)]
      const { inbox, store } = makeInbox(client)
      await syncIdle(inbox)
      inbox.markSeen(id("1"), arrivedAt(id("1"), T0), ["commented:1"])
      /** Sync with the notification listed at `listed` */
      const relist = async (listed: string) => {
        state.inbox = [prSighting("1", listed)]
        await syncIdle(inbox)
      }
      const rows = async () => (await inbox.view()).rows.map((r) => [r.updatedAt, r.unseen])
      const seen = async () =>
        (await inbox.pages.thread(id("1")))?.items.map((e) => [e.key, e.seen])
      return { state, inbox, store, relist, rows, seen }
    }
    /** Alice marks the pull request ready for review at 10:10, which GitHub
     *  sends no notification for */
    const ready = event("ready_for_review", "alice", 10)

    test("makes the user's comment their own, and is seen, with no dot on the row", async () => {
      const log = captureLog()
      const { state, relist, rows, seen } = await setup()
      state.timelines["o/r#7"]!.push(ready, comment(2, "me", 20))
      await relist(at(20))
      expect(log).not.toContainEqual(expect.stringContaining("activity on"))
      expect(await rows()).toEqual([[T0, false]])
      expect(await seen()).toEqual([
        ["commented:1", true],
        [itemKey(ready), true],
        ["commented:2", true],
      ])
    })

    test("leaves a thread in the inbox, without the dot its own notification gave it", async () => {
      const { state, relist, rows, seen } = await setup()
      state.timelines["o/r#7"]!.push(comment(2, "bob", 10))
      await relist(at(10))
      expect(await rows()).toEqual([[at(10), true]])
      // The user replies on GitHub, and sema never opened the thread's page
      state.timelines["o/r#7"]!.push(comment(3, "me", 20))
      await relist(at(20))
      expect(await rows()).toEqual([[at(10), false]])
      expect(await seen()).toEqual([
        ["commented:1", true],
        ["commented:2", true],
        ["commented:3", true],
      ])
    })

    test("brings a done thread back without a dot when it is a comment, since the user may reply again", async () => {
      const { state, inbox, store, relist, rows, seen } = await setup()
      inbox.act(shown(id("1")), "done")
      await pastDeadline(inbox)
      // Bob comments and the user replies, both before the next sync
      state.timelines["o/r#7"]!.push(
        comment(2, "bob", 10, "Ship it?"),
        comment(3, "me", 20),
      )
      await relist(at(20))
      expect(await rows()).toEqual([[at(20), false]])
      expect((await inbox.view()).rows[0]?.news).toMatchObject({
        who: "bob",
        text: "Ship it?",
        more: 0,
      })
      expect((await seen())?.find(([key]) => key === "commented:2")).toEqual([
        "commented:2",
        true,
      ])
      expect(kinds(store, id("1"))).toEqual([["user", "done"]])
    })

    test("leaves a done thread done when it has no text, as the own rule marks the user's comment done", async () => {
      const { state, inbox, store, relist, rows } = await setup()
      inbox.act(shown(id("1")), "done")
      await pastDeadline(inbox)
      state.timelines["o/r#7"]!.push(ready, comment(2, "me", 20))
      await relist(at(20))
      expect(await rows()).toEqual([])
      expect(kinds(store, id("1"))).toEqual([
        ["user", "done"],
        ["own", "done"],
      ])
    })

    test("doesn't keep the user's own activity from dotting a done thread's row when the notification newly addresses the user", async () => {
      const { state, inbox, store, rows } = await setup()
      inbox.act(shown(id("1")), "done")
      await pastDeadline(inbox)
      state.timelines["o/r#7"]!.push(comment(2, "me", 20))
      state.inbox = [prSighting("1", at(20), "mention")]
      await syncIdle(inbox)
      expect(await rows()).toEqual([[at(20), true]])
      expect(kinds(store, id("1"))).toEqual([["user", "done"]])
    })

    test("after a restart, leaves no dot on a row the user's reply cleared, once the viewer is known", async () => {
      tmp = mkdtempSync(join(tmpdir(), "sema-inbox-"))
      const dbPath = join(tmp, "sema.db")
      const { state, client } = makeFakeGitHub()
      state.timelines["o/r#7"] = [comment(1, "bob", 10)]
      state.inbox = [prSighting("1", at(10))]
      const first = makeInbox(client, { dbPath }).inbox
      await syncIdle(first)
      state.timelines["o/r#7"].push(comment(2, "me", 20))
      state.inbox = [prSighting("1", at(20))]
      await syncIdle(first)
      const rows = async (inbox: Inbox) =>
        (await inbox.view()).rows.map((r) => [r.updatedAt, r.unseen])
      expect(await rows(first)).toEqual([[at(10), false]])
      await first.close()
      // GitHub has nothing new, and answers who the user is only later
      state.unchanged = true
      const viewer = Promise.withResolvers<{ login: string }>()
      vi.spyOn(client, "viewer").mockReturnValue(viewer.promise)
      const restarted = makeInbox(client, { dbPath }).inbox
      expect(await rows(restarted)).toEqual([[at(10), true]])
      viewer.resolve({ login: "me" })
      await vi.waitFor(async () => expect(await rows(restarted)).toEqual([[at(10), false]]))
    })

    test("doesn't keep a push after the user's comment from dotting the row, though its commit is dated before", async () => {
      const { state, relist, rows, seen } = await setup()
      state.timelines["o/r#7"]!.push(ready, comment(2, "me", 20))
      await relist(at(20))
      // Alice pushes at 10:30 a commit she wrote at 10:05
      state.subjects[PR_URL] = { ...state.subjects[PR_URL], head: { sha: "b" } }
      state.timelines["o/r#7"]!.push({
        event: "committed",
        sha: "b",
        who: "Alice",
        at: at(5),
      })
      await relist(at(30))
      expect(await rows()).toEqual([[at(30), true]])
      expect((await seen())?.find(([key]) => key === "committed:b")).toEqual([
        "committed:b",
        true,
      ])
    })
  })

  test("a thread view shows a timeline behind the notification as it is, and fetches it again until it has the latest comment", async () => {
    const { state, client } = makeFakeGitHub()
    // The notification points to comment 99, which GitHub's timeline lacks for now
    state.inbox = [makeNotification("1")]
    state.timelines["o/r#7"] = [
      { event: "commented", id: 1, who: "bob", at: T0, body: "a" },
    ]
    const { inbox } = makeInbox(client)
    await inbox.sync()
    await inbox.idle()
    expect((await inbox.pages.thread(id("1")))!.items.map((e) => e.key)).toEqual([
      "commented:1",
    ])
    state.timelines["o/r#7"].push({
      event: "commented",
      id: 99,
      who: "bob",
      at: T0,
      body: "b",
    })
    const keys = ["commented:1", "commented:99"]
    expect((await inbox.pages.thread(id("1")))!.items.map((e) => e.key)).toEqual(keys)
    // Kept as fresh now
    const fetches = state.timelineFetches
    expect((await inbox.pages.thread(id("1")))!.items.map((e) => e.key)).toEqual(keys)
    expect(state.timelineFetches).toBe(fetches)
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
    const bodies = async () => (await inbox.pages.thread(id("1")))!.items.map((e) => e.body)
    expect(await Promise.all([bodies(), bodies()])).toEqual([["first"], ["first"]])
    expect(state.timelineFetches).toBe(fetches + 1)

    store.saveTimeline(id("1"), T0, [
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
    const before = await inbox.pages.thread(id("g"))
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

    const after = await inbox.pages.thread(id("g"))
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

  test("a listing with a thread twice, or at an older sighting, keeps the newest's title", async () => {
    const { state, client } = makeFakeGitHub()
    const newer = makeNotification("1", T1)
    const titled = { ...newer, subject: { ...newer.subject, title: "New title" } }
    state.inbox = [titled, makeNotification("1", T0)]
    const { inbox, store } = makeInbox(client)
    await inbox.sync()
    const title = () => store.threadData(id("1"))?.detail.title
    expect(title()).toBe("New title")
    state.inbox = [makeNotification("1", T0)]
    await inbox.sync(true)
    expect(title()).toBe("New title")
  })

  describe("the merged rule clears a thread the user closed", () => {
    const ISSUE_URL = "https://api.github.com/repos/o/r/issues/7"
    const closed = event("closed", "me", 5)

    // Thread "c" is seen at 10:00 while open, then at 10:10 with `reason` and
    // these events, after which GitHub has it closed
    const cases: {
      name: string
      kind: "Issue" | "PullRequest"
      events: TimelineEvent[]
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
        name: "a sighting that newly addresses the user",
        kind: "Issue",
        events: [closed],
        reason: "mention",
        cleared: null,
      },
    ]

    const start = (
      kind: "Issue" | "PullRequest",
      fake = makeFakeGitHub(),
      dbPath?: string,
    ) => {
      const { state, client } = fake
      const { inbox, store } = makeInbox(client, { mode: "live", undoMs: 5, dbPath })
      const url = kind === "Issue" ? ISSUE_URL : PR_URL
      const list = (minute: number, reason = "subscribed") => {
        state.inbox = [prSighting("c", minute, reason, { subject: { kind, url } })]
      }
      const subject = (s: "open" | "closed", merged = false) =>
        (state.subjects[url] = { html_url: "https://github.com/o/r/7", state: s, merged })
      const sync = () => syncIdle(inbox)
      const rows = () => rowIds(inbox)
      const conditions = () =>
        store.actionsFor(id("c")).map((a) => ("why" in a ? a.why?.condition : a.kind))
      state.timelines["o/r#7"] = []
      return { state, inbox, store, list, subject, sync, rows, conditions }
    }

    test("a thread the rule cleared counts new activity from the user's merge, which is before the sighting it cleared", async () => {
      const t = start("PullRequest")
      t.subject("open")
      t.list(0)
      await t.sync()
      t.subject("closed", true)
      t.state.timelines["o/r#7"] = [event("merged", "me", 5)]
      t.list(10)
      await t.sync()
      expect(t.conditions()).toEqual(["mergedByYou"])

      // GitHub lists bob's comment late: it is from before the cleared sighting
      t.state.timelines["o/r#7"] = [
        event("merged", "me", 5),
        comment(1, "bob", 6),
        comment(2, "carol", 12),
      ]
      t.list(12)
      await t.sync()
      const view = await t.inbox.pages.thread(id("c"))
      expect(view?.items.filter((i) => !i.seen).map((i) => i.who)).toEqual(["bob", "carol"])
    })

    describe.each([
      { judged: "on arrival", sweep: false },
      { judged: "by the sweep", sweep: true },
    ])("$judged", ({ sweep }) => {
      test.each(cases)("$name", async (c) => {
        const t = start(c.kind)
        t.subject("open")
        t.list(0)
        await t.sync()
        t.subject("closed", c.merged)
        t.state.timelines["o/r#7"] = c.events
        t.list(10, c.reason)
        // Without a timeline on arrival, the sweep in the next sync judges it
        if (sweep) t.state.timelineError = new Error("GitHub 502")
        await t.sync()
        if (sweep) {
          expect(t.store.actionsFor(id("c"))).toEqual([])
          t.state.timelineError = null
          await t.sync()
        }
        expect(await t.rows()).toEqual(c.cleared ? [] : [id("c")])
        expect(t.state.writes).toEqual(c.cleared ? ["done c"] : [])
        expect(t.conditions()).toEqual(c.cleared ? [c.cleared] : [])
        expect(t.store.actionsFor(id("c")).map((a) => a.actor)).toEqual(
          c.cleared ? ["merged"] : [],
        )
      })
    })

    test("the sweep judges a timeline fetched fresh, whatever the stored one has", async () => {
      const t = start("PullRequest")
      t.subject("closed", true)
      t.list(10)
      t.state.timelineError = new Error("GitHub 502")
      await t.sync()
      // The stored timeline ends at the user's merge, and GitHub's has a reply since
      const merged = event("merged", "me", 5)
      t.store.saveTimeline(id("c"), at(10), [merged])
      t.state.timelineError = null
      t.state.timelines["o/r#7"] = [
        merged,
        { ...event("commented", "bob", 20), body: "one more" },
      ]
      await t.sync()
      expect(await t.rows()).toEqual([id("c")])
      expect(t.state.writes).toEqual([])
      expect(t.store.actionsFor(id("c"))).toEqual([])
    })
    test("a close judged without a timeline is judged again while the listing is unchanged", async () => {
      const t = start("Issue")
      t.subject("open")
      t.list(0)
      await t.sync()
      t.subject("closed")
      t.state.timelines["o/r#7"] = [closed]
      t.list(10)
      // On arrival, then in the sweep of the next sync
      t.state.timelineError = new Error("GitHub 502")
      await t.sync()
      await t.sync()
      expect(t.store.actionsFor(id("c"))).toEqual([])
      t.state.timelineError = null
      t.state.unchanged = true
      await t.sync()
      // Sent only after a listing shows that GitHub still has the notification
      expect(t.state.writes).toEqual([])
      await t.sync()
      expect(t.state.listedSince.at(-1)).toBeNull()
      expect(t.conditions()).toEqual(["closedByYou"])
      expect(t.state.writes).toEqual(["done c"])
    })

    test("a close judged without a listing isn't marked done once it was marked done elsewhere", async () => {
      const t = start("Issue")
      t.subject("open")
      t.list(0)
      await t.sync()
      t.subject("closed")
      t.state.timelines["o/r#7"] = [closed]
      t.list(10)
      t.state.timelineError = new Error("GitHub 502")
      await t.sync()
      t.state.timelineError = null
      // Marked done elsewhere, which GitHub's listing doesn't show as modified
      t.state.inbox = []
      t.state.unchanged = true
      await t.sync()
      expect(t.state.listedSince.at(-1)).not.toBeNull()
      expect(t.state.writes).toEqual([])
      // The next sync lists in full, and GitHub no longer has the notification
      await t.sync()
      expect(t.state.listedSince.at(-1)).toBeNull()
      expect(t.state.writes).toEqual([])
      expect(t.store.actionsFor(id("c"))).toEqual([])
    })

    test("after a restart, a close judged without a listing isn't marked done once it was marked done elsewhere", async () => {
      tmp = mkdtempSync(join(tmpdir(), "sema-inbox-"))
      const dbPath = join(tmp, "sema.db")
      const fake = makeFakeGitHub()
      const first = start("Issue", fake, dbPath)
      first.subject("open")
      first.list(0)
      await first.sync()
      first.subject("closed")
      first.state.timelines["o/r#7"] = [closed]
      first.list(10)
      first.state.timelineError = new Error("GitHub 502")
      await first.sync()
      await first.inbox.close()

      fake.state.timelineError = null
      fake.state.inbox = []
      fake.state.unchanged = true
      const t = start("Issue", fake, dbPath)
      t.state.timelines["o/r#7"] = [closed]
      await t.sync()
      expect(t.state.listedSince.at(-1)).not.toBeNull()
      expect(t.state.writes).toEqual([])
      await t.sync()
      expect(t.state.writes).toEqual([])
      expect(t.store.actionsFor(id("c"))).toEqual([])
    })

    test("a close whose timeline fails three times is left to the user until its next sighting", async () => {
      const log = captureLog()
      const t = start("Issue")
      t.subject("open")
      t.list(0)
      await t.sync()
      t.subject("closed")
      t.state.timelines["o/r#7"] = [closed]
      t.list(10)
      // On arrival, then in the sweeps of the next two syncs
      t.state.timelineError = new Error("GitHub 502")
      for (let i = 0; i < 3; i++) await t.sync()
      expect(log.filter((l) => l.includes("gave up"))).toEqual([
        "stderr: rules gave up on o/r#7 after 3 failed timeline fetches: GitHub 502",
      ])

      const fetches = t.state.timelineFetches
      await t.sync()
      expect(t.state.timelineFetches).toBe(fetches)
      expect(await t.rows()).toEqual([id("c")])

      t.state.timelineError = null
      t.list(20)
      await t.sync()
      expect(t.conditions()).toEqual(["closedByYou"])
    })
  })

  test("the unsubscribed rule marks quiet activity done on a thread the user unsubscribed from", async () => {
    const { state, client } = makeFakeGitHub()
    state.inbox = [prSighting("m", 0)]
    const { inbox, store } = makeInbox(client, { mode: "live", undoMs: 5 })
    await syncIdle(inbox)
    inbox.act([{ id: id("m"), arrived: arrivedAt(id("m"), at(0)) }], "unsubscribe")
    await expect.poll(() => store.actionsFor(id("m"))).toHaveLength(2)
    state.timelines["o/r#7"] = [comment(1, "bob", 10)]
    state.inbox = [prSighting("m", 10)]
    await syncIdle(inbox)
    expect(await rowIds(inbox)).toEqual([])
    expect(state.writes).toEqual(["unsubscribe m", "done m", "done m"])
    expect(kinds(store, id("m"))).toEqual([
      ["user", "unsubscribe"],
      ["user", "done"],
      ["unsubscribed", "done"],
    ])
  })

  test("rules start working once a user lookup that failed at startup succeeds", async () => {
    captureLog()
    tmp = mkdtempSync(join(tmpdir(), "sema-inbox-"))
    const filtersPath = join(tmp, "filters.json")
    const rule = { id: "all", name: "all", repo: "o/r" }
    writeFileSync(filtersPath, JSON.stringify({ rules: [rule] }))
    const { state, client } = makeFakeGitHub()
    state.inbox = [prSighting("1")]
    const lookup = vi.spyOn(client, "viewer").mockRejectedValueOnce(new Error("GitHub 502"))
    const { inbox, store } = makeInbox(client, { mode: "live", filtersPath })
    await syncIdle(inbox)
    await syncIdle(inbox, true)
    expect(lookup).toHaveBeenCalledTimes(2)
    expect(kinds(store, id("1"))).toEqual([["filter", "done"]])
    expect(state.writes).toHaveLength(1)
    expect(await rowIds(inbox)).toEqual([])
  })

  describe("filter rules mark a notification done", () => {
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
        fake.state.inbox = [
          prSighting("t", minute, reason, { repo: opts.repo, subject: { title } }),
        ]
      }
      const settle = async () => {
        await syncIdle(inbox)
        return rowIds(inbox)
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
      /** Each action's actor and kind */
      const actors = () => store.actionsFor(id("t")).map((a) => `${a.actor} ${a.kind}`)
      return { ...fake, timeline, inbox, store, filtersPath, list, settle, sight, actors }
    }

    const all = { id: "all", name: "all", repo: "o/r" }
    const urgent = { id: "urgent", name: "urgent", keep: true, body: ["urgent"] }

    describe.each(["304", "failed write"])("after a %s", (delay) => {
      test.each(["remove", "keep", "invalid", "unchanged", "new text"])(
        "rechecks filters on %s",
        async (edit) => {
          const { client, state, sight, settle, actors, filtersPath, timeline, store } =
            setup(null)
          await sight(0, [comment(1, "bob", 0)])
          writeRules(filtersPath, [all, urgent])
          state.unchanged = delay === "304"
          const write = client.write
          if (!state.unchanged)
            client.write = async () => {
              throw new Error("GitHub 502")
            }
          expect(await settle()).toEqual([id("t")])
          client.write = write
          expect(state.writes).toEqual([])
          if (edit === "remove") writeRules(filtersPath, [])
          if (edit === "keep")
            writeRules(filtersPath, [all, { ...all, id: "keep", keep: true }])
          if (edit === "invalid") writeRules(filtersPath, "{")
          if (edit === "new text") timeline.push(comment(2, "bob", 1, "urgent"))
          const sent = edit === "unchanged"
          expect(await settle()).toEqual(sent ? [] : [id("t")])
          expect(state.listedSince.at(-1)).toBeNull()
          expect(state.writes).toEqual(sent ? ["done t"] : [])
          expect(actors()).toEqual(sent ? ["filter done"] : [])
          if (sent)
            expect(storedWhy(store, id("t"))).toMatchObject({
              rule: "all",
              condition: "repo",
            })
        },
      )
    })

    test.each(["urgent", "ordinary"])(
      "waits for a failed timeline before checking a keep against %s text",
      async (body) => {
        const { state, sight, settle } = setup([all, urgent])
        state.timelineError = new Error("GitHub 502")
        expect(await sight(0, [comment(1, "bob", 0, body)])).toEqual([id("t")])
        expect(state.writes).toEqual([])
        state.timelineError = null
        expect(await settle()).toEqual(body === "urgent" ? [id("t")] : [])
        expect(state.writes).toEqual(body === "urgent" ? [] : ["done t"])
      },
    )

    test("a keep with missing items only defers a possible match on a thread with a timeline", async () => {
      const { state, sight } = setup([
        all,
        { ...urgent, repo: "o/other" },
        { ...urgent, id: "title", title: ["other"] },
      ])
      state.timelineError = new Error("GitHub 502")
      expect(await sight(0, [])).toEqual([])
      const other = setup([all, urgent])
      const n = makeNotification("discussion", at(0))
      other.state.inbox = [
        {
          ...n,
          subject: { ...n.subject, kind: "Discussion", url: null, latestCommentUrl: null },
        },
      ]
      expect(await other.settle()).toEqual([])
      expect(other.state.writes).toEqual(["done discussion"])
    })

    test("a title rule matches with or without a timeline, and an item rule only with one", async () => {
      const title = setup([{ id: "bumps", name: "bumps", title: ["bump"] }])
      title.state.timelineError = new Error("GitHub 502")
      expect(await title.sight(0, [], "subscribed", "Bump foo")).toEqual([])
      expect(title.actors()).toEqual(["filter done"])
      expect(storedWhy(title.store, id("t"))).toEqual({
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
      expect(await items.sight(0, [comment(1, "ci[bot]", 0)])).toEqual([id("t")])
      items.state.timelineError = null
      expect(await items.sight(5, [comment(2, "ci[bot]", 5)])).toEqual([id("t")])
      expect(items.actors()).toEqual([])
    })

    test("an item rule judges the news since the previous sighting, and its done records it", async () => {
      const { sight, actors, store, inbox, state } = setup([BOTS])
      expect(await sight(0, [comment(1, "bob", 0)])).toEqual([id("t")])
      expect(actors()).toEqual([])
      inbox.act([{ id: id("t"), arrived: arrivedAt(id("t"), at(0)) }], "done")
      await expect.poll(() => state.writes).toEqual(["done t"])
      expect(await sight(5, [comment(2, "ci[bot]", 5)])).toEqual([])
      expect(state.writes).toEqual(["done t", "done t"])
      expect(storedWhy(store, id("t"), -1)).toEqual({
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
      expect(storedWhy(all.store, id("t"))).toEqual({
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
      expect(await mixed.sight(29, [comment(1, "bob", 0), ...bots.slice(1)])).toEqual([
        id("t"),
      ])
      expect(mixed.actors()).toEqual([])
    })

    test("an item rule leaves out the user's own items, and needs one by someone else", async () => {
      const mine = comment(3, "me", 0)
      const opened = setup([BOTS], { author: "me" })
      expect(await opened.sight(1, [mine, comment(1, "ci[bot]", 1)], "author")).toEqual([])
      expect(opened.actors()).toEqual(["filter done"])
      expect(storedWhy(opened.store, id("t"))).toMatchObject({ rule: "bots", items: 1 })

      const withBob = setup([BOTS], { author: "me" })
      const both = [mine, comment(1, "ci[bot]", 1), comment(2, "bob", 1)]
      expect(await withBob.sight(1, both, "author")).toEqual([id("t")])
      expect(withBob.actors()).toEqual([])

      // With only the user's own items, the own rule decides, not the filter
      const alone = setup([BOTS], { author: "me" })
      expect(await alone.sight(1, [mine, comment(1, "me", 1)], "author")).toEqual([])
      expect(alone.actors()).toEqual(["own done"])
    })

    test("a rule that skips addressed threads keeps a mention and a team mention", async () => {
      const mention = setup([TITLE])
      const ping = comment(1, "bob", 0, "@me can you look")
      expect(await mention.sight(0, [ping], "subscribed", "Bump foo")).toEqual([id("t")])
      expect(mention.actors()).toEqual([])

      const team = setup([TITLE])
      expect(
        await team.sight(0, [comment(1, "bob", 0)], "team_mention", "Bump foo"),
      ).toEqual([id("t")])
      expect(team.actors()).toEqual([])
      expect(team.state.writes).toEqual([])
    })

    test("a sweep leaves a thread with a held action, which Undo brings back", async () => {
      const { sight, settle, actors, filtersPath, inbox, state } = setup(null, {
        undoMs: 500,
      })
      expect(await sight(0, [], "subscribed", "Bump foo")).toEqual([id("t")])
      const batch = batchOf(
        inbox.act([{ id: id("t"), arrived: arrivedAt(id("t"), at(0)) }], "done"),
      )
      writeRules(filtersPath, [{ id: "bumps", name: "bumps", title: ["bump"] }])
      expect(await settle()).toEqual([])
      expect(state.writes).toEqual([])
      expect(inbox.undo(batch)).toEqual([id("t")])
      expect((await inbox.view()).rows.map((r) => r.id)).toEqual([id("t")])
      expect(actors()).toEqual([])
    })

    test("a rule without skipIfAddressed marks a first mention done, even with no timeline", async () => {
      const { sight, actors, state } = setup([{ id: "all", name: "all", repo: "o/r" }])
      state.timelineError = new Error("GitHub 502")
      expect(await sight(0, [], "mention")).toEqual([])
      expect(actors()).toEqual(["filter done"])
    })

    test("a thread a filter cleared comes back with activity that doesn't match, with everything since the user's clear", async () => {
      const { sight, actors, inbox, state } = setup([BOTS])
      expect(await sight(0, [comment(1, "bob", 0)])).toEqual([id("t")])
      inbox.act([{ id: id("t"), arrived: arrivedAt(id("t"), at(0)) }], "done")
      await expect.poll(() => state.writes).toEqual(["done t"])
      expect(await sight(5, [comment(2, "ci[bot]", 5)])).toEqual([])
      expect(await sight(10, [comment(3, "carol", 10)])).toEqual([id("t")])
      expect(actors()).toEqual(["user done", "filter done"])
      const content = await inbox.pages.thread(id("t"))
      expect(content!.items.map((e) => [e.key, e.who, e.seen])).toEqual([
        ["commented:1", "bob", true],
        ["commented:2", "ci[bot]", false],
        ["commented:3", "carol", false],
      ])
    })

    test("a sweep runs when filters.json changes, judging stored timelines fresh for the newest sighting", async () => {
      const log = captureLog()
      const { sight, settle, actors, filtersPath, inbox, state } = setup(null)
      expect(await sight(0, [comment(1, "ci[bot]", 0)])).toEqual([id("t")])

      writeRules(filtersPath, "{ not json")
      expect(await settle()).toEqual([id("t")])
      expect((await inbox.view()).filterError).toMatch(/^filters.json: /)
      expect(actors()).toEqual([])

      writeRules(filtersPath, [BOTS])
      expect(await settle()).toEqual([])
      expect((await inbox.view()).filterError).toBeNull()
      expect(actors()).toEqual(["filter done"])
      expect(state.writes).toEqual(["done t"])
      // The done has its request's line and its action's, and the sync counts it
      expect(log.filter((l) => /^(request|action) /.test(l))).toEqual([
        "request done o/r#7 accepted",
        "action filter done o/r#7",
      ])
      expect(log).toContainEqual(
        expect.stringMatching(
          /^sync \d+ms: 1 listed, 0 new, rules marked 1 done \(filter 1\)$/,
        ),
      )
    })

    test("a sweep leaves a thread whose stored timeline is behind its newest sighting", async () => {
      const { sight, settle, actors, filtersPath, inbox, state } = setup(null)
      expect(await sight(0, [comment(1, "bob", 0)])).toEqual([id("t")])
      inbox.act([{ id: id("t"), arrived: arrivedAt(id("t"), at(0)) }], "done")
      await expect.poll(() => state.writes).toEqual(["done t"])
      state.timelineError = new Error("GitHub 502")
      expect(await sight(5, [comment(2, "bob", 5)])).toEqual([id("t")])
      // The title matches, which needs no news, but the sweep judges only
      // with a fresh timeline
      writeRules(filtersPath, [{ id: "all", name: "all", title: ["thread"] }])
      expect(await settle()).toEqual([id("t")])
      expect(actors()).toEqual(["user done"])
    })

    test("a sweep stores the timeline it fetches when a later sighting that added nothing stored one, and doesn't fetch it again", async () => {
      const { sight, settle, filtersPath, state, store, timeline } = setup(null)
      expect(await sight(0, [comment(1, "ci[bot]", 0)])).toEqual([id("t")])
      // Bob's label adds nothing, and its sighting stores the timeline
      expect(await sight(5, [event("labeled", "bob", 5)])).toEqual([id("t")])
      // Carol replies, and GitHub hasn't listed it yet
      timeline.push(comment(2, "carol", 7))
      writeRules(filtersPath, [{ ...BOTS, itemActors: ["ci[bot]", "bob"] }])
      expect(await settle()).toEqual([id("t")])
      expect(store.timeline(id("t"), at(5))?.map((e) => e.id)).toEqual([1, 905, 2])
      const fetches = state.timelineFetches
      expect(await settle()).toEqual([id("t")])
      expect(state.timelineFetches).toBe(fetches)
    })

    test("a sweep stores the timeline it fetches for a sighting older than the thread's newest", async () => {
      const { state, client } = makeFakeGitHub()
      state.timelines["o/r#7"] = [comment(1, "bob", 0)]
      state.timelineError = new Error("GitHub 502")
      state.inbox = [prSighting("a", 0), prSighting("b", 20)]
      const { inbox, store } = makeInbox(client)
      await syncIdle(inbox)
      inbox.act([{ id: id("a"), arrived: arrivedAt(id("a"), at(20)) }], "done")
      await pastDeadline(inbox)
      // GitHub lists a sighting of a that is older than b's
      state.inbox = [prSighting("a", 10), prSighting("b", 20)]
      await syncIdle(inbox)
      expect(store.inboxRows().map((r) => r.updatedAt)).toEqual([at(10)])
      state.timelineError = null
      state.timelines["o/r#7"].push(comment(2, "carol", 10))
      await syncIdle(inbox)
      expect(store.timeline(id("a"), at(20))?.map((e) => e.id)).toEqual([1, 2])
    })

    test("a sweep's timeline fetch that succeeds resets the count of failed ones", async () => {
      const log = captureLog()
      const { sight, settle, filtersPath, state } = setup([BOTS])
      // On arrival, then in the sweep of the next sync
      state.timelineError = new Error("GitHub 502")
      expect(await sight(0, [comment(1, "ci[bot]", 0), comment(2, "carol", 0)])).toEqual([
        id("t"),
      ])
      expect(await settle()).toEqual([id("t")])
      state.timelineError = null
      expect(await settle()).toEqual([id("t")])
      // A rule that matches the stored timeline, which then fails to fetch
      writeRules(filtersPath, [{ ...BOTS, itemActors: ["ci[bot]", "carol"] }])
      state.timelineError = new Error("GitHub 502")
      const fetches = state.timelineFetches
      expect(await settle()).toEqual([id("t")])
      expect(state.timelineFetches).toBe(fetches + 1)
      expect(log.filter((l) => l.includes("gave up"))).toEqual([])
    })

    test("a rule that looks at text or items keeps a thread whose items or opening body are unknown", async () => {
      const quiet = { id: "quiet", name: "quiet", repo: "o/r", excludeBody: ["urgent"] }
      const discussion = "https://api.github.com/repos/o/r/discussions/3"
      const reply = "https://api.github.com/repos/o/r/discussions/comments/30"
      const release = "https://api.github.com/repos/o/r/releases/1"
      const { state, settle } = setup([quiet])
      state.subjects[discussion] = { body: "Opening", user: { login: "alice" } }
      state.subjects[reply] = { body: "This is urgent", user: { login: "bob" } }
      state.subjects[COMMENT_URL] = { body: "This is urgent", user: { login: "bob" } }
      state.subjects[release] = { body: "Notes", author: { login: "alice" } }
      const notify = (
        id: string,
        kind: string,
        url: string | null,
        latest: string | null,
      ) => ({
        ...makeNotification(id, at(0)),
        subject: { title: `Thread ${id}`, kind, url, latestCommentUrl: latest },
      })
      state.inbox = [
        // No timeline, so the latest comment isn't an item
        notify("discussion", "Discussion", discussion, reply),
        // No number, so no timeline
        notify("issue", "Issue", null, COMMENT_URL),
        // No subject, so no opening body
        notify("gone", "Release", `${release}0`, null),
        // A release has no items, and its notes are known
        notify("release", "Release", release, null),
      ]
      expect((await settle()).toSorted()).toEqual(
        [id("discussion"), id("gone"), id("issue")].toSorted(),
      )
    })

    test("a sweep sends no done for a thread whose newer sighting couldn't be fetched", async () => {
      const { sight, filtersPath, client, state } = setup(null)
      expect(await sight(0, [comment(1, "ci[bot]", 0)])).toEqual([id("t")])
      writeRules(filtersPath, [BOTS])
      // GitHub lists the thread again for bob's comment, and its subject fetch fails
      client.getSubject = async () => {
        throw new Error("GitHub 502")
      }
      expect(await sight(5, [comment(2, "bob", 5)])).toEqual([id("t")])
      expect(state.writes).toEqual([])
    })

    test("a sweep leaves a thread whose notification GitHub no longer lists, since it was marked done elsewhere", async () => {
      const { sight, settle, actors, filtersPath, state } = setup(null)
      expect(await sight(0, [comment(1, "ci[bot]", 0)])).toEqual([id("t")])
      state.inbox = []
      writeRules(filtersPath, [BOTS])
      expect(await settle()).toEqual([id("t")])
      expect(state.writes).toEqual([])
      expect(actors()).toEqual([])
      // Listed again, it is judged at once
      state.inbox = [prSighting("t", 0)]
      expect(await settle()).toEqual([])
      expect(state.writes).toEqual(["done t"])
    })

    test("a sweep leaves threads in skipped repos, and nothing is sent for them", async () => {
      tmp = mkdtempSync(join(tmpdir(), "sema-inbox-"))
      const dbPath = join(tmp, "sema.db")
      const first = setup(null, { repo: "o/secret", dbPath })
      expect(await first.sight(0, [comment(1, "ci[bot]", 0)])).toEqual([id("t")])
      await first.inbox.close()

      const second = setup([BOTS], { repo: "o/secret", dbPath, skipRepos: ["o/secret"] })
      second.timeline.push(comment(1, "ci[bot]", 0))
      second.list(0)
      await second.settle()
      expect(second.actors()).toEqual([])
      expect(second.state.writes).toEqual([])
    })

    describe("with keep rules and changed files", () => {
      const BUNDLES = { id: "bundles", name: "bundles", title: ["support bundle"] }
      const NEXUS = {
        id: "nexus",
        name: "Nexus API",
        keep: true,
        repo: "o/r",
        files: ["openapi/nexus/*"],
      }
      const FIX = "Support bundle fix"
      const kept = (log: string[]) =>
        log.filter((l) => /^(stderr: )?(kept|gave up) /.test(l))

      test("a keep rule keeps a thread an ordinary rule matches, logged once per sighting, with its files fetched once per head commit", async () => {
        const log = captureLog()
        const { sight, settle, actors, inbox, state } = setup([BUNDLES, NEXUS])
        state.files["o/r#7"] = modified("src/lib.rs", "openapi/nexus/nexus-1.json")
        expect(await sight(0, [], "subscribed", FIX)).toEqual([id("t")])
        expect(await settle()).toEqual([id("t")])
        expect(state.fileFetches).toBe(1)
        expect(actors()).toEqual([])
        expect(kept(log)).toEqual(["kept o/r#7: rule nexus"])

        // At the same head, the stored files still decide
        inbox.act([{ id: id("t"), arrived: arrivedAt(id("t"), at(0)) }], "done")
        await expect.poll(() => actors()).toEqual(["user done"])
        state.files["o/r#7"] = modified("src/lib.rs")
        expect(await sight(5, [comment(2, "bob", 4)], "subscribed", FIX)).toEqual([id("t")])
        expect(state.fileFetches).toBe(1)
        expect(kept(log)).toEqual(["kept o/r#7: rule nexus", "kept o/r#7: rule nexus"])

        // A push brings a new head, whose files are fetched
        inbox.act([{ id: id("t"), arrived: arrivedAt(id("t"), at(5)) }], "done")
        await expect.poll(() => actors()).toEqual(["user done", "user done"])
        state.subjects[PR_URL] = { ...state.subjects[PR_URL], head: { sha: "beef" } }
        const push: TimelineEvent = {
          event: "committed",
          sha: "beef",
          who: "Bob",
          at: at(9),
        }
        expect(await sight(10, [push], "subscribed", FIX)).toEqual([])
        expect(state.fileFetches).toBe(2)
        expect(actors()).toEqual(["user done", "user done", "filter done"])
      })

      test("a pull request's files are fetched at each new head whatever the rules, and an issue's never", async () => {
        const none = setup(null)
        expect(await none.sight(0, [])).toEqual([id("t")])
        expect(await none.sight(5, [])).toEqual([id("t")])
        expect(none.state.fileFetches).toBe(1)

        const issue = setup([BUNDLES, NEXUS])
        const url = "https://api.github.com/repos/o/r/issues/8"
        issue.state.subjects[url] = { body: "", user: { login: "alice" }, state: "open" }
        issue.state.inbox = [
          {
            ...makeNotification("i", at(0)),
            subject: { title: FIX, kind: "Issue", url, latestCommentUrl: null },
          },
        ]
        expect(await issue.settle()).toEqual([])
        expect(issue.state.fileFetches).toBe(0)
      })

      test("a failed files fetch keeps the thread, and is tried at the next two syncs and no more, with nothing stored", async () => {
        const log = captureLog()
        const { sight, settle, actors, state, store, inbox } = setup([BUNDLES, NEXUS])
        state.filesError = new Error("GitHub 502")
        expect(await sight(0, [], "subscribed", FIX)).toEqual([id("t")])
        expect(state.fileFetches).toBe(1)
        expect(await settle()).toEqual([id("t")])
        expect(await settle()).toEqual([id("t")])
        expect(state.fileFetches).toBe(3)
        state.filesError = null
        expect(await settle()).toEqual([id("t")])
        expect(state.fileFetches).toBe(3)
        expect(actors()).toEqual([])
        expect(kept(log)).toEqual([
          "stderr: gave up on the changed files of o/r#7 after 3 failed fetches: GitHub 502",
          "kept o/r#7: rule nexus",
        ])
        // A failed fetch isn't GitHub giving no list, so the page fetches the
        // files and stores them
        expect(store.files(id("t"), HEAD_SHA)).toBeUndefined()
        state.files["o/r#7"] = modified("openapi/nexus/nexus.json")
        expect((await inbox.pages.thread(id("t")))!.pull!.files).toMatchObject({
          list: [{ path: "openapi/nexus/nexus.json" }],
        })
        expect(store.files(id("t"), HEAD_SHA)).toEqual(modified("openapi/nexus/nexus.json"))
        expect(state.fileFetches).toBe(4)
      })

      test("an ordinary rule with files marks done a pull request that changes them, and keeps one whose files are unknown", async () => {
        const DOCS = { id: "docs", name: "docs", repo: "o/r", files: ["docs/**"] }
        const docs = setup([DOCS])
        docs.state.files["o/r#7"] = modified("docs/a/b.md")
        expect(await docs.sight(0, [])).toEqual([])
        expect(storedWhy(docs.store, id("t"))).toMatchObject({
          rule: "docs",
          condition: "files",
          term: "docs/a/b.md",
        })

        // A renamed file matches at its old path too
        const moved = setup([DOCS])
        moved.state.files["o/r#7"] = [
          { ...modified("src/a.md")[0]!, status: "renamed", previousPath: "docs/a.md" },
        ]
        expect(await moved.sight(0, [])).toEqual([])
        expect(storedWhy(moved.store, id("t"))).toMatchObject({ term: "docs/a.md" })

        const unknown = setup([DOCS])
        unknown.state.files["o/r#7"] = null
        expect(await unknown.sight(0, [])).toEqual([id("t")])
        expect(unknown.actors()).toEqual([])
      })
    })
  })

  describe("an inbox row's unseen", () => {
    /** A synced inbox with PR "p", which has `comments` by bob at T0, and
     *  release "r", neither of which has a latest comment */
    const setup = async (comments = 1) => {
      const { state, client } = makeFakeGitHub()
      const n = (id: string, kind = "PullRequest", url: string | null = PR_URL) => {
        const n = makeNotification(id, T0)
        return { ...n, subject: { ...n.subject, kind, url, latestCommentUrl: null } }
      }
      state.inbox = [n("p"), n("r", "Release", null)]
      state.timelines["o/r#7"] = Array.from({ length: comments }, (_, i) => ({
        event: "commented",
        id: i + 1,
        who: "bob",
        at: T0,
        body: `comment ${i + 1}`,
      }))
      const { inbox } = makeInbox(client)
      await inbox.view()
      await inbox.idle()
      /** Each row's unseen, by thread */
      const unseen = async () => {
        const { rows } = await inbox.view()
        return Object.fromEntries(
          ["p", "r"].map((n) => [n, rows.find((r) => r.id === id(n))?.unseen]),
        )
      }
      return { state, inbox, unseen }
    }

    test("is set until the thread is opened with everything on its page seen", async () => {
      const { inbox, unseen } = await setup()
      expect(await unseen()).toEqual({ p: true, r: true })
      // Opened with its comment still unseen, and then with it seen
      expect(inbox.markSeen(id("p"), arrivedAt(id("p"), T0), [])).toBe(true)
      expect(await unseen()).toEqual({ p: true, r: true })
      expect(inbox.markSeen(id("p"), arrivedAt(id("p"), T0), ["commented:1"])).toBe(true)
      expect(await unseen()).toEqual({ p: false, r: true })
      // A release has no items, so opening it is enough
      expect(inbox.markSeen(id("r"), arrivedAt(id("r"), T0), [])).toBe(true)
      expect(await unseen()).toEqual({ p: false, r: false })
    })

    test("counts only the items the thread's page shows", async () => {
      const { inbox, unseen } = await setup(25)
      // Before the first clear, the page shows the newest 20
      const shown = Array.from({ length: 20 }, (_, i) => `commented:${i + 6}`)
      expect(inbox.markSeen(id("p"), arrivedAt(id("p"), T0), shown)).toBe(true)
      expect((await unseen()).p).toBe(false)
    })

    test("is set again by a newer sighting, which an open at an older one doesn't clear", async () => {
      const { state, inbox, unseen } = await setup()
      inbox.markSeen(id("p"), arrivedAt(id("p"), T0), ["commented:1"])
      inbox.markSeen(id("r"), arrivedAt(id("r"), T0), [])
      state.timelines["o/r#7"]!.push(comment(2, "bob", T1))
      state.inbox = state.inbox.map((n) => ({ ...n, updatedAt: T1 }))
      await inbox.sync()
      expect(await unseen()).toEqual({ p: true, r: true })
      expect(inbox.markSeen(id("r"), arrivedAt(id("r"), T0), [])).toBe(true)
      expect((await unseen()).r).toBe(true)
      expect(inbox.markSeen(id("r"), arrivedAt(id("r"), T1), [])).toBe(true)
      expect((await unseen()).r).toBe(false)
      expect(inbox.markSeen(id("r"), arrivedAt(id("r"), T0), [])).toBe(true)
      expect((await unseen()).r).toBe(false)
    })

    test("isn't set by someone else's unseen label or milestone change, which the page still lists as unseen", async () => {
      const { state, inbox, unseen } = await setup()
      inbox.markSeen(id("p"), arrivedAt(id("p"), T0), ["commented:1"])
      // The user comments, and then alice sets a milestone, which GitHub
      // sends no notification for, before the notification of the comment
      const milestoned: TimelineEvent = {
        event: "milestoned",
        id: 3,
        who: "alice",
        at: "2026-11-20T10:45:00.000Z",
        milestone: "15",
      }
      state.timelines["o/r#7"]!.push(comment(2, "me", 30), milestoned)
      state.inbox = state.inbox.map((n) => (n.id === "p" ? { ...n, updatedAt: T1 } : n))
      await inbox.sync()
      expect(await unseen()).toEqual({ p: false, r: true })
      const items = (await inbox.pages.thread(id("p")))?.items
      expect(items?.map((e) => [e.event, e.seen])).toEqual([
        ["commented", true],
        ["commented", true],
        ["milestoned", false],
      ])
    })

    test("a seen report changes the inbox's version only when it records something new", async () => {
      const { inbox } = await setup()
      const version = async () => (await inbox.view()).version
      const before = await version()
      inbox.markSeen(id("p"), arrivedAt(id("p"), T0), [])
      const opened = await version()
      expect(opened).toBeGreaterThan(before)
      inbox.markSeen(id("p"), arrivedAt(id("p"), T0), [])
      expect(await version()).toBe(opened)
      inbox.markSeen(id("p"), arrivedAt(id("p"), T0), ["commented:1"])
      const seen = await version()
      expect(seen).toBeGreaterThan(opened)
      inbox.markSeen(id("p"), arrivedAt(id("p"), T0), ["commented:1"])
      expect(await version()).toBe(seen)
      expect(inbox.markSeen(id("nope"), arrivedAt(id("nope"), T0), [])).toBe(false)
      expect(await version()).toBe(seen)
    })
  })

  test("keeps seen items and timelines across restarts", async () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-inbox-"))
    const dbPath = join(tmp, "sema.db")

    const { state, client } = makeFakeGitHub()
    state.inbox = ["1", "2"].map((id) => {
      const n = makeNotification(id, T0)
      return { ...n, subject: { ...n.subject, latestCommentUrl: null } }
    })
    state.timelines["o/r#7"] = [
      { event: "commented", id: 10, who: "ci[bot]", at: T0, body: "build ok" },
    ]

    const { inbox: first } = makeInbox(client, { dbPath })
    await first.view()
    await first.idle()

    const t1 = await first.pages.thread(id("1"))
    expect(t1?.items.map((e) => [e.key, e.seen])).toEqual([["commented:10", false]])
    expect(first.markSeen(id("1"), arrivedAt(id("1"), T0), ["commented:10"])).toBe(true)
    const fetchesBeforeRestart = state.timelineFetches
    await first.close()

    // Reopen on the same DB: seen state and timelines survive without refetching
    const { inbox: second } = makeInbox(client, { dbPath })
    const t2 = await second.pages.thread(id("1"))
    expect(t2?.items[0]?.seen).toBe(true)
    expect(state.timelineFetches).toBe(fetchesBeforeRestart)
    await second.close()
  })

  describe("a user action", () => {
    type FakeState = ReturnType<typeof makeFakeGitHub>["state"]
    /** A synced inbox, live unless `mode` says otherwise, whose writes throw
     *  the error set in `errors` for a request's next attempt, such as
     *  "done 1". `wrap` changes the fake client. */
    const start = async (
      opts: {
        mode?: Mode
        dbPath?: string
        skipRepos?: string[]
        undoMs?: number
        wrap?: (client: GitHubClient, state: FakeState) => GitHubClient
      } = {},
    ) => {
      const fake = makeFakeGitHub()
      const errors = new Map<string, Error>()
      const client: GitHubClient = {
        ...fake.client,
        async write(op, id) {
          const key = `${op} ${id}`
          fake.state.writes.push(key)
          const error = errors.get(key)
          errors.delete(key)
          if (error) throw error
        },
      }
      const { inbox, store } = makeInbox(opts.wrap?.(client, fake.state) ?? client, {
        mode: opts.mode ?? "live",
        dbPath: opts.dbPath,
        skipRepos: opts.skipRepos,
        undoMs: opts.undoMs,
      })
      await inbox.sync()
      const rows = async () => (await inbox.view()).rows.map((r) => r.id)
      const failures = async () => (await inbox.view()).failures
      return { state: fake.state, errors, inbox, store, rows, failures }
    }
    /** A client whose writes go through the real transport, to `respond` */
    const transported =
      (respond: (url: string) => Response | Promise<Response>) =>
      (client: GitHubClient) => ({
        ...client,
        write: createGitHubClient(
          { notifications: "tok", fineGrained: new Map() },
          async (input) => respond(String(input)),
        ).write,
      })

    test("Done sends nothing and writes nothing before its deadline, and then one done and its action", async () => {
      const { state, inbox, store, rows } = await start()
      inbox.act(shown(id("1")), "done")
      expect(state.writes).toEqual([])
      expect(store.actionsFor(id("1"))).toEqual([])
      expect(await rows()).toEqual([id("2")])
      await pastDeadline(inbox)
      expect(state.writes).toEqual(["done 1"])
      expect(kinds(store, id("1"))).toEqual([["user", "done"]])
      expect(await rows()).toEqual([id("2")])
    })

    test("Unsubscribe sends the subscription request and then the done, each an action", async () => {
      const { state, inbox, store } = await start()
      inbox.act(shown(id("1")), "unsubscribe")
      await pastDeadline(inbox)
      expect(state.writes).toEqual(["unsubscribe 1", "done 1"])
      expect(kinds(store, id("1"))).toEqual([
        ["user", "unsubscribe"],
        ["user", "done"],
      ])
      expect(await inbox.pages.thread(id("1"))).toMatchObject({
        unsubscribed: true,
        inbox: false,
      })
    })

    test("Undo in the window sends and writes nothing, and after the deadline is refused", async () => {
      const { state, inbox, store, rows } = await start()
      const batch = batchOf(inbox.act(shown(id("1")), "done"))
      expect(inbox.undo(batch)).toEqual([id("1")])
      expect(await rows()).toEqual([id("1"), id("2")])
      await pastDeadline(inbox)
      expect(state.writes).toEqual([])
      expect(store.actionsFor(id("1"))).toEqual([])

      const late = batchOf(inbox.act(shown(id("1")), "done"))
      await pastDeadline(inbox)
      expect(inbox.undo(late)).toBeNull()
      expect(state.writes).toEqual(["done 1"])
      expect(kinds(store, id("1"))).toEqual([["user", "done"]])
    })

    test("an undo drops only its own batch", async () => {
      const { state, inbox, rows } = await start()
      // Two devices act on different threads; the first one's undo comes last
      const first = batchOf(inbox.act(shown(id("1")), "done"))
      const second = batchOf(inbox.act(shown(id("2")), "unsubscribe"))
      expect(inbox.undo(first)).toEqual([id("1")])
      expect(await rows()).toEqual([id("1")])
      expect(inbox.undo(first)).toBeNull()
      expect(inbox.undo(second)).toEqual([id("2")])
      await pastDeadline(inbox)
      expect(state.writes).toEqual([])
    })

    test("an undo of a batch from before a restart drops nothing", async () => {
      tmp = mkdtempSync(join(tmpdir(), "sema-inbox-"))
      const dbPath = join(tmp, "sema.db")
      const first = await start({ dbPath })
      const stale = batchOf(first.inbox.act(shown(id("1")), "done"))
      await first.inbox.close()

      const { inbox } = await start({ dbPath, undoMs: 500 })
      inbox.act(shown(id("1")), "done")
      expect(inbox.undo(stale)).toBeNull()
    })

    test("the page is told to stop offering Undo a second before the deadline", async () => {
      const { inbox } = makeInbox(makeFakeGitHub().client, { undoMs: 5000 })
      await inbox.sync()
      expect(inbox.act(shown(id("1")), "done")).toEqual({
        batch: expect.any(String),
        undoMs: 4000,
      })
    })

    test("a failed done writes nothing and brings the thread back with the error, until it is acted on again", async () => {
      const { state, errors, inbox, store, rows, failures } = await start()
      errors.set("done 1", new Error("GitHub 422: nope"))
      inbox.act(shown(id("1")), "done")
      await pastDeadline(inbox)
      expect(store.actionsFor(id("1"))).toEqual([])
      expect(await rows()).toEqual([id("1"), id("2")])
      expect(await failures()).toEqual([
        { threadId: id("1"), title: "Thread 1", kind: "done", error: "GitHub 422: nope" },
      ])

      inbox.act(shown(id("1")), "done")
      expect(await failures()).toEqual([])
      await pastDeadline(inbox)
      expect(state.writes).toEqual(["done 1", "done 1"])
      expect(kinds(store, id("1"))).toEqual([["user", "done"]])
    })

    test("a failed done's error goes when it is dismissed, or when the thread leaves the inbox", async () => {
      const { state, errors, inbox, store, rows, failures } = await start()
      const fail = async (n: string) => {
        errors.set(`done ${n}`, new Error("GitHub 503: Server Error"))
        inbox.act(shown(id(n)), "done")
        await pastDeadline(inbox)
      }
      await fail("1")
      await fail("2")
      expect((await failures()).map((f) => f.threadId)).toEqual([id("1"), id("2")])

      inbox.dismiss(id("1"))
      expect((await failures()).map((f) => f.threadId)).toEqual([id("2")])
      expect(await rows()).toEqual([id("1"), id("2")])

      store.write({ actor: "user", ...shown(id("2"))[0]!, kind: "done" }, ["2"])
      expect(await rows()).toEqual([id("1")])
      expect(await failures()).toEqual([])
      expect(state.writes).toEqual(["done 1", "done 2"])
    })

    test("an Unsubscribe whose subscription request fails sends no done and writes nothing", async () => {
      const { state, errors, inbox, store, rows, failures } = await start()
      errors.set("unsubscribe 1", new Error("GitHub 422: nope"))
      inbox.act(shown(id("1")), "unsubscribe")
      await pastDeadline(inbox)
      expect(state.writes).toEqual(["unsubscribe 1"])
      expect(store.actionsFor(id("1"))).toEqual([])
      expect(await rows()).toEqual([id("1"), id("2")])
      expect(await failures()).toMatchObject([{ threadId: id("1"), kind: "unsubscribe" }])
    })

    test("an Unsubscribe whose done fails leaves the thread back and unsubscribed, with the error", async () => {
      const { state, errors, inbox, store, failures } = await start()
      errors.set("done 1", new Error("GitHub 422: nope"))
      inbox.act(shown(id("1")), "unsubscribe")
      await pastDeadline(inbox)
      expect(state.writes).toEqual(["unsubscribe 1", "done 1"])
      expect(kinds(store, id("1"))).toEqual([["user", "unsubscribe"]])
      expect((await inbox.view()).rows.find((r) => r.id === id("1"))?.unsubscribed).toBe(
        true,
      )
      expect(await failures()).toMatchObject([{ threadId: id("1"), kind: "done" }])
    })

    test.each([
      {
        name: "a timeout",
        respond: (): Response => {
          throw new TypeError("fetch failed")
        },
      },
      { name: "a 502", respond: () => new Response("{}", { status: 502 }) },
    ])(
      "$name on a done writes nothing, and Done again sends again",
      async ({ respond }) => {
        let attempts = 0
        const { inbox, store, rows, failures } = await start({
          wrap: transported(() =>
            attempts++ ? new Response(null, { status: 205 }) : respond(),
          ),
        })
        inbox.act(shown(id("1")), "done")
        await pastDeadline(inbox)
        expect(attempts).toBe(1)
        expect(store.actionsFor(id("1"))).toEqual([])
        expect(await rows()).toEqual([id("1"), id("2")])
        expect(await failures()).toMatchObject([{ threadId: id("1"), kind: "done" }])

        inbox.act(shown(id("1")), "done")
        await pastDeadline(inbox)
        expect(attempts).toBe(2)
        expect(kinds(store, id("1"))).toEqual([["user", "done"]])
      },
    )

    test("newer activity before the deadline drops it, with no error, and the thread is back with the activity", async () => {
      const log = captureLog()
      const { state, inbox, store, failures } = await start()
      inbox.act(shown(id("1")), "done")
      // GitHub has a newer sighting that sema has not synced yet
      state.inbox = [
        makeNotification("1", T1),
        makeNotification("2", T0, "subscribed", "o/r", 8),
      ]
      await pastDeadline(inbox)
      expect(state.writes).toEqual([])
      expect(store.actionsFor(id("1"))).toEqual([])
      expect(await failures()).toEqual([])
      expect((await inbox.view()).rows.map((r) => [r.id, r.updatedAt])).toContainEqual([
        id("1"),
        T1,
      ])
      expect(log).toContain("dropped user done o/r#7: newer activity")
    })

    test("a sync running at the deadline holds the send, which uses what it recorded", async () => {
      const gate = Promise.withResolvers<void>()
      let listings = 0
      const { state, inbox, store, rows } = await start({
        // The second listing waits for the gate, and the later ones have
        // nothing new
        wrap: (client) => ({
          ...client,
          async listInbox(since) {
            const n = listings++
            if (n === 1) await gate.promise
            return n > 1 ? null : client.listInbox(since)
          },
        }),
      })
      inbox.act(shown(id("1")), "done")
      const syncing = inbox.sync()
      state.inbox = [
        makeNotification("1", T1),
        makeNotification("2", T0, "subscribed", "o/r", 8),
      ]
      await new Promise((r) => setTimeout(r, UNDO_MS + 10))
      expect(listings).toBe(2)
      gate.resolve()
      await syncing
      await inbox.idle()
      expect(listings).toBe(3)
      expect(state.writes).toEqual([])
      expect(store.actionsFor(id("1"))).toEqual([])
      expect(await rows()).toEqual([id("1"), id("2")])
    })

    test("an action during a sync's fetches is sent after the sync, whose rules judge without it", async () => {
      const fetching = Promise.withResolvers<void>()
      const fetched = Promise.withResolvers<void>()
      let holding = false
      const { state, inbox, store, rows } = await start({
        wrap: (client, state) => {
          state.subjects[PR_URL] = { ...state.subjects[PR_URL], user: { login: "me" } }
          state.inbox = [
            prSighting("1", T0),
            prSighting("2", T0, "subscribed", { subject: { url: prUrl(8) } }),
          ]
          state.timelines["o/r#7"] = [comment(1, "bob", T0)]
          return {
            ...client,
            async getSubject(url) {
              if (holding) {
                fetched.resolve()
                await fetching.promise
              }
              return client.getSubject(url)
            },
          }
        },
      })
      expect(await rows()).toEqual([id("1"), id("2")])

      // Thread 1's next sighting is only the user's own activity
      holding = true
      state.inbox = [
        prSighting("1", T1),
        prSighting("2", T0, "subscribed", { subject: { url: prUrl(8) } }),
      ]
      state.timelines["o/r#7"]!.push(comment(2, "me", T1))
      const syncing = inbox.sync()
      await fetched.promise
      inbox.act(shown(id("1"), id("2")), "done")
      await new Promise((r) => setTimeout(r, UNDO_MS + 10))
      expect(state.writes).toEqual([])
      fetching.resolve()
      await syncing
      await inbox.idle()

      // With thread 1's first sighting not done, the own rule leaves the
      // second, which the user's done covers, since it is only the user's own
      // activity
      expect(kinds(store, id("1"))).toEqual([["user", "done"]])
      expect(state.writes).toEqual(["done 1", "done 2"])
      expect(kinds(store, id("2"))).toEqual([["user", "done"]])
      expect(await rows()).toEqual([])
    })

    test("two actions due together share a complete sync, and after an incomplete one the next syncs again", async () => {
      // Fake timers, so that both deadlines pass at once
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
      onTestFinished(() => void vi.useRealTimers())
      const deadline = async () => {
        await vi.advanceTimersByTimeAsync(UNDO_MS + 10)
        await inbox.idle()
      }
      let listings = 0
      let failOnce = true
      const { state, inbox, store } = await start({
        wrap: (client) => ({
          ...client,
          async listInbox(since) {
            listings++
            return client.listInbox(since)
          },
          async getSubject(url) {
            if (url.endsWith("/9") && failOnce) {
              failOnce = false
              throw new Error("GitHub 502")
            }
            return client.getSubject(url)
          },
        }),
      })
      // Due together, with a new thread whose subject fetch fails once
      inbox.act(shown(id("1")), "done")
      inbox.act(shown(id("2")), "done")
      state.inbox = [...state.inbox, makeNotification("3", T1, "subscribed", "o/r", 9)]
      const before = listings
      await deadline()
      // The first is dropped for its sync, and the second syncs again
      expect(listings - before).toBe(2)
      expect(state.writes).toEqual(["done 2"])
      expect(store.actionsFor(id("1"))).toEqual([])
      expect((await inbox.view()).failures).toMatchObject([
        { threadId: id("1"), error: expect.stringContaining("GitHub 502") },
      ])

      // With nothing failing, one sync does for both
      inbox.act(shown(id("1")), "done")
      inbox.act([{ id: id("3"), arrived: arrivedAt(id("3"), T1) }], "done")
      const again = listings
      await deadline()
      expect(listings - again).toBe(1)
      expect(state.writes).toEqual(["done 2", "done 1", "done 3"])
    })

    test("a thread with a held action is shown again once it has newer activity", async () => {
      const { state, inbox, rows } = await start({ undoMs: 500 })
      inbox.act(shown(id("1")), "done")
      expect(await rows()).toEqual([id("2")])
      state.inbox = [
        makeNotification("1", T1),
        makeNotification("2", T0, "subscribed", "o/r", 8),
      ]
      await inbox.sync()
      expect(await rows()).toEqual([id("1"), id("2")])
    })

    test("Done on a row whose newer sighting is only the user's own activity covers that sighting", async () => {
      const { state, inbox, store } = await start({
        wrap: (client, state) => {
          state.inbox = [prSighting("1", T0)]
          state.timelines["o/r#7"] = [comment(1, "bob", T0)]
          return client
        },
      })
      // The user replies, and the row still shows bob's sighting
      state.inbox = [prSighting("1", T1)]
      state.timelines["o/r#7"]!.push(comment(2, "me", T1))
      await inbox.sync()
      const [row] = (await inbox.view()).rows
      expect(row?.updatedAt).toBe(T0)
      inbox.act([{ id: id("1"), arrived: row!.arrived }], "done")
      await pastDeadline(inbox)
      expect(kinds(store, id("1"))).toEqual([["user", "done"]])
      expect(store.threadData(id("1"))?.clearedSince).toBe(T1)
    })

    test("Done on a thread with two notifications sends a done for each, and Done after GitHub refuses one sends only that one", async () => {
      const { state, errors, inbox, store, rows, failures } = await start()
      // A second notification about pull request 7
      state.inbox = [makeNotification("1"), makeNotification("3", T1)]
      await inbox.sync()
      expect(id("3")).toBe(id("1"))
      errors.set("done 3", new Error("GitHub 502"))
      inbox.act([{ id: id("1"), arrived: arrivedAt(id("1"), T1) }], "done")
      await pastDeadline(inbox)
      expect(state.writes).toEqual(["done 1", "done 3"])
      expect(kinds(store, id("1"))).toEqual([["user", "done"]])
      expect(await failures()).toMatchObject([
        { threadId: id("1"), kind: "done", error: "GitHub 502" },
      ])
      expect(await rows()).toEqual([id("1"), id("2")])

      inbox.act([{ id: id("1"), arrived: arrivedAt(id("1"), T1) }], "done")
      await pastDeadline(inbox)
      expect(state.writes).toEqual(["done 1", "done 3", "done 3"])
      expect(kinds(store, id("1"))).toEqual([
        ["user", "done"],
        ["user", "done"],
      ])
      expect(await failures()).toEqual([])
      expect(await rows()).toEqual([id("2")])
    })

    test("an action that GitHub partly refuses drops a rule's done that waited for it, so the thread keeps its error", async () => {
      const { state, errors, inbox, store, rows, failures } = await start({
        wrap: (client, state) => {
          // A merged pull request with an earlier mention, whose timeline
          // can't be fetched, so no rule judges it yet
          state.inbox = [prSighting("1", T1), prSighting("3", T0, "mention")]
          state.subjects[PR_URL] = {
            ...state.subjects[PR_URL],
            state: "closed",
            merged: true,
          }
          state.timelines["o/r#7"] = [event("merged", "me", 5)]
          state.timelineError = new Error("GitHub 502")
          return client
        },
      })
      expect(id("3")).toBe(id("1"))
      state.timelineError = null
      // The sync before the send has the merged rule decide while the
      // Unsubscribe is held. GitHub then refuses the mention's done.
      errors.set("done 3", new Error("GitHub 502"))
      inbox.act([{ id: id("1"), arrived: arrivedAt(id("1"), T0) }], "unsubscribe")
      await pastDeadline(inbox)
      const sent = ["unsubscribe 1", "done 1", "unsubscribe 3", "done 3"]
      expect(state.writes).toEqual(sent)
      // The rule judged the sighting that the user's done resolved, and the
      // one left addresses the user
      await inbox.sync()
      expect(state.writes).toEqual(sent)
      expect(kinds(store, id("1")).map(([actor]) => actor)).toEqual([
        "user",
        "user",
        "user",
      ])
      expect(await failures()).toMatchObject([{ threadId: id("1"), kind: "done" }])
      expect(await rows()).toContain(id("1"))
    })

    test("Done on a pull request with two failed runs sends three dones, Unsubscribe sends its subscription only for the pull request, and Undo cancels all", async () => {
      const { state, inbox, store } = await start()
      const failed = (id: string, minute: number) => ({
        ...makeNotification(id, at(minute).replace(":00.000Z", ":25.000Z"), "ci_activity"),
        subject: {
          title: `CI${id} workflow run failed for fix branch`,
          kind: "CheckSuite" as const,
          url: null,
          latestCommentUrl: null,
        },
      })
      state.runs["o/r"] = [1, 2].map((n) => ({
        id: n,
        name: `CIc${n}`,
        title: "Fix",
        event: "pull_request",
        branch: "fix",
        headSha: "c0ffee",
        pullNumber: 7,
        conclusion: "failure",
        attempt: 1,
        url: `run/${n}`,
        createdAt: at(n),
        updatedAt: at(n),
      }))
      state.inbox = [makeNotification("1"), failed("c1", 1), failed("c2", 2)]
      await inbox.sync()
      expect([id("c1"), id("c2")]).toEqual([id("1"), id("1")])
      const newest = [
        { id: id("1"), arrived: arrivedAt(id("1"), failed("c2", 2).updatedAt) },
      ]

      const batch = batchOf(inbox.act(newest, "done"))
      expect(inbox.undo(batch)).toEqual([id("1")])
      await pastDeadline(inbox)
      expect(state.writes).toEqual([])
      expect(store.actionsFor(id("1"))).toEqual([])

      inbox.act(newest, "unsubscribe")
      await pastDeadline(inbox)
      expect(state.writes).toEqual(["unsubscribe 1", "done 1", "done c1", "done c2"])
      // The latest done is a failed run's, and the Done list and the thread
      // page still have the Unsubscribe
      expect(store.doneRows(null, 10).rows[0]?.done.unsubscribed).toBe(true)
      expect((await inbox.pages.thread(id("1")))?.done?.unsubscribed).toBe(true)
    })

    test("an Unsubscribe from a page that missed another device's Done is sent", async () => {
      const { state, inbox } = await start()
      inbox.act(shown(id("1")), "done")
      await pastDeadline(inbox)
      inbox.act(shown(id("1")), "unsubscribe")
      await pastDeadline(inbox)
      expect(state.writes).toEqual(["done 1", "unsubscribe 1"])
    })

    test("a second action on a thread with a held action is refused as stale", async () => {
      const { state, inbox } = await start()
      inbox.act(shown(id("1")), "done")
      expect(inbox.act(shown(id("1"), id("2")), "unsubscribe")).toEqual({
        stale: [id("1")],
      })
      await pastDeadline(inbox)
      expect(state.writes).toEqual(["done 1"])
    })

    test("an action on a sighting older than the stored one does nothing", async () => {
      const { state, inbox } = await start()
      // The page shows thread 1 at T0, then a sync stores T1
      state.inbox = [
        makeNotification("1", T1),
        makeNotification("2", T0, "subscribed", "o/r", 8),
      ]
      await inbox.sync()
      expect(inbox.act(shown(id("1"), id("2")), "done")).toEqual({ stale: [id("1")] })
      await pastDeadline(inbox)
      expect(state.writes).toEqual([])
      inbox.act([{ id: id("1"), arrived: arrivedAt(id("1"), T1) }], "done")
      await pastDeadline(inbox)
      expect(state.writes).toEqual(["done 1"])
    })

    test("a request is not sent once the listing shows its thread in a skipped repo, and the thread says so", async () => {
      const log = captureLog()
      const { state, inbox, store, failures } = await start({ skipRepos: ["o/secret"] })
      inbox.act(shown(id("1")), "done")
      // The same thread, at the same sighting, now listed under a skipped repo
      state.inbox = [
        makeNotification("1", T0, "subscribed", "o/secret"),
        makeNotification("2", T0, "subscribed", "o/r", 8),
      ]
      await pastDeadline(inbox)
      expect(state.writes).toEqual([])
      expect(store.actionsFor(id("1"))).toEqual([])
      expect(log).toContain("dropped user done o/secret#7: o/secret is in skipRepos")
      expect(await failures()).toEqual([
        {
          threadId: id("1"),
          title: "Thread 1",
          kind: "done",
          error: "o/secret is in skipRepos, nothing was sent",
        },
      ])
    })

    test("Done on an inbox thread from a repo later added to skipRepos sends nothing, and says so", async () => {
      tmp = mkdtempSync(join(tmpdir(), "sema-inbox-"))
      const dbPath = join(tmp, "sema.db")
      const secret = (client: GitHubClient, state: FakeState) => {
        state.inbox = [makeNotification("1", T0, "subscribed", "o/secret")]
        return client
      }
      const first = await start({ dbPath, wrap: secret })
      await first.inbox.close()

      const { state, inbox, rows, failures } = await start({
        dbPath,
        skipRepos: ["o/secret"],
        wrap: secret,
      })
      expect(await rows()).toEqual([id("1")])
      inbox.act(shown(id("1")), "unsubscribe")
      await pastDeadline(inbox)
      expect(state.writes).toEqual([])
      expect(await failures()).toMatchObject([
        {
          threadId: id("1"),
          kind: "unsubscribe",
          error: "o/secret is in skipRepos, nothing was sent",
        },
      ])
    })

    test("a request accepted but not written has an error, and the batch's other threads are sent", async () => {
      captureLog()
      const { state, inbox, store, failures } = await start()
      const write = store.write.bind(store)
      let thrown = false
      store.write = (a) => {
        if (a.actor === "user" && !thrown) {
          thrown = true
          throw new Error("disk I/O error")
        }
        return write(a)
      }
      inbox.act(shown(id("1"), id("2")), "done")
      await pastDeadline(inbox)
      expect(state.writes).toEqual(["done 1", "done 2"])
      expect(kinds(store, id("2"))).toEqual([["user", "done"]])
      expect(await failures()).toEqual([
        {
          threadId: id("1"),
          title: "Thread 1",
          kind: "done",
          error: "GitHub accepted the request, but sema couldn't record it: disk I/O error",
        },
      ])
    })

    test("a request that fails with an empty message writes nothing", async () => {
      const { errors, inbox, store, failures } = await start()
      errors.set("done 1", new Error(""))
      inbox.act(shown(id("1")), "done")
      await pastDeadline(inbox)
      expect(store.actionsFor(id("1"))).toEqual([])
      expect(await failures()).toMatchObject([{ threadId: id("1"), error: "" }])
    })

    test("a bad thread ID fails without reaching GitHub", async () => {
      const bad = "1/../../../user"
      const sent: string[] = []
      const { inbox, store, failures } = await start({
        wrap: (client, state) => {
          state.inbox = [makeNotification(bad)]
          return transported((url) => {
            sent.push(url)
            return new Response(null, { status: 205 })
          })(client)
        },
      })
      inbox.act(shown(id(bad)), "done")
      await pastDeadline(inbox)
      expect(await failures()).toMatchObject([{ error: "Refusing write: bad thread ID" }])
      expect(store.actionsFor(id(bad))).toEqual([])
      expect(sent).toEqual([])
    })

    test("a sync that fails before the send drops it with the sync's error", async () => {
      const { state, inbox, store, rows, failures } = await start()
      inbox.act(shown(id("1")), "unsubscribe")
      const log = captureLog()
      state.listingError = gitHubError(502, "listing notifications", "private detail")
      await pastDeadline(inbox)
      expect(state.writes).toEqual([])
      expect(store.actionsFor(id("1"))).toEqual([])
      expect(await rows()).toEqual([id("1"), id("2")])
      expect(await failures()).toMatchObject([
        {
          threadId: id("1"),
          kind: "unsubscribe",
          error: "GitHub 502 listing notifications: private detail",
        },
      ])
      expect(log).toContain("dropped user unsubscribe o/r#7: the sync failed")
      expect(log.join()).not.toContain("private detail")
    })

    test("a send due behind a sync that GitHub throttles waits for GitHub's time, with no listing", async () => {
      const gate = Promise.withResolvers<void>()
      let gated = false
      const { state, inbox } = await start({
        wrap: (client) => ({
          ...client,
          async listInbox(since) {
            if (gated) await gate.promise
            return client.listInbox(since)
          },
        }),
      })
      gated = true
      const syncing = inbox.sync()
      inbox.act(shown(id("1")), "done")
      // The deadline passes, and the send waits for the sync
      await new Promise((r) => setTimeout(r, UNDO_MS + 10))
      gated = false
      state.listingError = Object.assign(new Error("GitHub 429"), {
        rateLimit: { retryAfterMs: 60_000 },
      })
      const listed = state.listings.length
      gate.resolve()
      await syncing
      await inbox.idle()
      expect(state.listings.length).toBe(listed + 1)
      expect(state.writes).toEqual([])
    })

    test("a sync during a throttle, such as a Refresh, lists nothing", async () => {
      const { state, inbox } = await start()
      state.listingError = Object.assign(new Error("GitHub 429"), {
        rateLimit: { retryAfterMs: 60_000 },
      })
      await inbox.sync()
      state.listingError = null
      const listed = state.listings.length
      await inbox.sync(true)
      expect(state.listings.length).toBe(listed)
    })

    test("a sync queued at shutdown lists nothing", async () => {
      const gate = Promise.withResolvers<void>()
      let gated = false
      let calls = 0
      const { inbox } = await start({
        wrap: (client) => ({
          ...client,
          async listInbox(since) {
            calls++
            if (gated) await gate.promise
            return client.listInbox(since)
          },
        }),
      })
      gated = true
      void inbox.sync()
      await expect.poll(() => calls).toBe(2)
      void inbox.sync()
      const closing = inbox.close()
      gated = false
      gate.resolve()
      await closing
      expect(calls).toBe(2)
    })

    test("a thread view in flight at shutdown fails as closed", async () => {
      const gate = Promise.withResolvers<void>()
      let gated = false
      const { state, inbox } = await start({
        wrap: (client, state) => {
          state.timelineError = new Error("GitHub 502")
          return {
            ...client,
            async getTimeline(repo, number) {
              if (gated) await gate.promise
              return client.getTimeline(repo, number)
            },
          }
        },
      })
      await inbox.idle()
      state.timelineError = null
      gated = true
      const viewing = inbox.pages.thread(id("1"))
      await inbox.close()
      gate.resolve()
      await expect(viewing).rejects.toThrow("Inbox is closed")
    })

    test("shutdown drops a held action, and lets a request in flight finish and be written", async () => {
      tmp = mkdtempSync(join(tmpdir(), "sema-inbox-"))
      const dbPath = join(tmp, "sema.db")
      const held = await start({ dbPath })
      held.inbox.act(shown(id("1")), "done")
      await held.inbox.close()
      await new Promise((r) => setTimeout(r, UNDO_MS + 10))
      expect(held.state.writes).toEqual([])

      const gate = Promise.withResolvers<void>()
      const { state, inbox } = await start({
        dbPath,
        wrap: (client) => ({
          ...client,
          async write(op, id) {
            await client.write(op, id)
            await gate.promise
          },
        }),
      })
      inbox.act(shown(id("1")), "unsubscribe")
      await expect.poll(() => state.writes).toEqual(["unsubscribe 1"])
      let closed = false
      const closing = inbox.close().then(() => (closed = true))
      await new Promise((r) => setTimeout(r, 20))
      expect(closed).toBe(false)
      gate.resolve()
      await closing
      expect(state.writes).toEqual(["unsubscribe 1"])

      const { store } = makeInbox(makeFakeGitHub().client, { dbPath, mode: "live" })
      expect(kinds(store, id("1"))).toEqual([["user", "unsubscribe"]])
    })

    test("a shutdown sends a held action at once, and an undo while it sends is too late", async () => {
      const { state, inbox, store } = await start()
      const batch = batchOf(inbox.act(shown(id("1")), "done"))
      const listed = state.listings.length
      const flushing = inbox.flush()
      expect(inbox.undo(batch)).toBeNull()
      expect(() => inbox.act(shown(id("2")), "done")).toThrow("sema is shutting down")
      await flushing
      expect(state.listings.length).toBe(listed + 1)
      expect(state.writes).toEqual(["done 1"])
      expect(kinds(store, id("1"))).toEqual([["user", "done"]])
    })

    test("in simulate, a shutdown records a held action at once", async () => {
      const { state, inbox, store } = await start({ mode: "simulate" })
      inbox.act(shown(id("1")), "unsubscribe")
      await inbox.flush()
      expect(kinds(store, id("1"))).toEqual([
        ["user", "unsubscribe"],
        ["user", "done"],
      ])
      expect(state.writes).toEqual([])
    })

    test("a shutdown during a throttle drops a held action and logs it", async () => {
      const log = captureLog()
      const { state, inbox, store } = await start()
      inbox.act(shown(id("1")), "done")
      state.listingError = Object.assign(new Error("GitHub 429"), {
        rateLimit: { retryAfterMs: 60_000 },
      })
      await inbox.sync(true)
      await inbox.flush()
      expect(state.writes).toEqual([])
      expect(store.actionsFor(id("1"))).toEqual([])
      expect(log).toContain("dropped user done o/r#7: GitHub is throttling requests")
    })

    test("in simulate, nothing is sent, and the action is written at its deadline", async () => {
      const { state, inbox, store } = await start({ mode: "simulate" })
      inbox.act(shown(id("1")), "unsubscribe")
      expect(store.actionsFor(id("1"))).toEqual([])
      await pastDeadline(inbox)
      expect(kinds(store, id("1"))).toEqual([
        ["user", "unsubscribe"],
        ["user", "done"],
      ])
      expect(state.writes).toEqual([])
    })

    test("a restart sends nothing", async () => {
      tmp = mkdtempSync(join(tmpdir(), "sema-inbox-"))
      const dbPath = join(tmp, "sema.db")
      const first = await start({ dbPath })
      first.inbox.act(shown(id("1"), id("2")), "done")
      await first.inbox.close()

      const { state, inbox, store, failures } = await start({ dbPath })
      await pastDeadline(inbox)
      expect([...first.state.writes, ...state.writes]).toEqual([])
      expect([...store.actionsFor(id("1")), ...store.actionsFor(id("2"))]).toEqual([])
      expect(await failures()).toEqual([])
    })
  })

  describe("a rule's done", () => {
    /** Threads that the own rule, the merged rule, and a title filter each
     *  clear on arrival. Returns the filters file. */
    const setup = (state: ReturnType<typeof makeFakeGitHub>["state"]) => {
      tmp ??= mkdtempSync(join(tmpdir(), "sema-inbox-"))
      const filtersPath = join(tmp, "filters.json")
      writeFileSync(
        filtersPath,
        JSON.stringify({ rules: [{ id: "bumps", name: "bumps", title: ["bump"] }] }),
      )
      const threads = [
        { id: "own", author: "me", title: "Mine", event: "commented" },
        { id: "merged", author: "alice", title: "Merged", event: "merged" },
        { id: "filter", author: "alice", title: "Bump foo", event: "commented" },
      ]
      state.inbox = threads.map((t, i) =>
        prSighting(t.id, T0, t.id === "own" ? "author" : "subscribed", {
          subject: { title: t.title, url: prUrl(i + 1) },
        }),
      )
      threads.forEach((t, i) => {
        state.subjects[prUrl(i + 1)] = {
          html_url: `https://github.com/o/r/pull/${i + 1}`,
          user: { login: t.author },
          state: t.id === "merged" ? "closed" : "open",
          merged: t.id === "merged",
        }
        const who = t.id === "filter" ? "bob" : "me"
        state.timelines[`o/r#${i + 1}`] = [{ event: t.event, id: i, who, at: T0 }]
      })
      return filtersPath
    }

    test("that the user's held Done kept back and then covered is not logged or counted", async () => {
      const log = captureLog()
      const { state, client } = makeFakeGitHub()
      const filtersPath = setup(state)
      writeFileSync(filtersPath, JSON.stringify({ rules: [] }))
      const { inbox, store } = makeInbox(client, { mode: "live", filtersPath })
      await inbox.sync()
      inbox.act(shown(id("filter")), "done")
      // A filter that matches it, while the Done is held
      writeFileSync(
        filtersPath,
        JSON.stringify({ rules: [{ id: "bumps", name: "bumps", title: ["bump"] }] }),
      )
      await inbox.sync()
      await pastDeadline(inbox)
      expect(kinds(store, id("filter"))).toEqual([["user", "done"]])
      await inbox.sync()
      expect(kinds(store, id("filter"))).toEqual([["user", "done"]])
      expect(log.filter((l) => l.includes("filter done") || l.includes("(filter"))).toEqual(
        [],
      )
    })

    test("is sent in the sync that decides it and written once GitHub accepts it", async () => {
      const { state, client } = makeFakeGitHub()
      const filtersPath = setup(state)
      const { inbox, store } = makeInbox(client, { mode: "live", filtersPath })
      await inbox.sync()
      expect(state.writes.toSorted()).toEqual(["done filter", "done merged", "done own"])
      expect(["own", "merged", "filter"].map((n) => kinds(store, id(n)))).toEqual([
        [["own", "done"]],
        [["merged", "done"]],
        [["filter", "done"]],
      ])
      expect((await inbox.view()).rows).toEqual([])
    })

    test("that fails writes nothing, and the next sync sends it again", async () => {
      const { state, client } = makeFakeGitHub()
      const filtersPath = setup(state)
      let failing = true
      const github: GitHubClient = {
        ...client,
        async write(op, id) {
          state.writes.push(`${op} ${id}`)
          if (failing) throw new Error("GitHub 422: nope")
        },
      }
      const { inbox, store } = makeInbox(github, { mode: "live", filtersPath })
      await inbox.sync()
      expect(state.writes).toHaveLength(3)
      const view = await inbox.view()
      expect(view.rows.map((r) => r.id).toSorted()).toEqual(
        ["filter", "merged", "own"].map(id).toSorted(),
      )
      expect(view.failures).toEqual([])

      failing = false
      state.writes = []
      // GitHub has nothing new
      state.unchanged = true
      await inbox.sync()
      expect(state.writes.toSorted()).toEqual(["done filter", "done merged", "done own"])
      expect((await inbox.view()).rows).toEqual([])
      expect(kinds(store, id("own"))).toEqual([["own", "done"]])
    })

    test("that failed doesn't keep a rule from judging a new sighting in the sync that stores it", async () => {
      const { state, client } = makeFakeGitHub()
      const filtersPath = setup(state)
      let failing = true
      const github: GitHubClient = {
        ...client,
        async write(op, id) {
          state.writes.push(`${op} ${id}`)
          if (failing) throw new Error("GitHub 422: nope")
        },
      }
      const { inbox, store } = makeInbox(github, { mode: "live", filtersPath })
      await inbox.sync()
      failing = false
      state.writes = []
      // Bob labels the filter's thread, which adds nothing to it, so the
      // filter still judges the first sighting
      state.timelines["o/r#3"]!.push(event("labeled", "bob", 10))
      state.inbox = state.inbox.map((n) =>
        n.id === "filter" ? { ...n, updatedAt: T1 } : n,
      )
      await inbox.sync()
      expect(state.writes.toSorted()).toEqual(["done filter", "done merged", "done own"])
      expect(kinds(store, id("filter"))).toEqual([["filter", "done"]])
      expect(store.actionsFor(id("filter"))[0]?.sightingId).toBe(
        arrivedAt(id("filter"), T1),
      )
    })

    test("that failed isn't sent again while GitHub lists a newer notification that sema couldn't fetch, or once its repo is skipped", async () => {
      const { state, client } = makeFakeGitHub()
      const filtersPath = setup(state)
      let failing = true
      const github: GitHubClient = {
        ...client,
        async write(op, id) {
          state.writes.push(`${op} ${id}`)
          if (failing) throw new Error("GitHub 422: nope")
        },
        async getSubject(url) {
          if (url === prUrl(3) && !failing) throw new Error("GitHub 502")
          return client.getSubject(url)
        },
      }
      const { inbox } = makeInbox(github, {
        mode: "live",
        filtersPath,
        skipRepos: ["o/secret"],
      })
      await inbox.sync()
      failing = false
      state.writes = []
      // The filter's thread has a newer notification that can't be fetched,
      // and the own rule's thread moved to a skipped repo
      state.inbox = state.inbox.map((n) =>
        n.id === "filter"
          ? { ...n, updatedAt: T1 }
          : n.id === "own"
            ? { ...n, repo: "o/secret" }
            : n,
      )
      await inbox.sync(true)
      expect(state.writes).toEqual(["done merged"])
      await inbox.sync(true)
      expect(state.writes).toEqual(["done merged"])
    })

    describe("throttled", () => {
      beforeEach(() => vi.useFakeTimers())
      afterEach(() => vi.useRealTimers())

      test("stops the sync's other dones, and holds every send until GitHub's time", async () => {
        const { state, client } = makeFakeGitHub()
        const filtersPath = setup(state)
        state.inbox.push(makeNotification("1"))
        const github: GitHubClient = {
          ...client,
          async write(op, id) {
            state.writes.push(`${op} ${id}`)
            if (state.writes.length === 1) {
              throw Object.assign(new Error("GitHub 429"), {
                rateLimit: { retryAfterMs: 60_000 },
              })
            }
          },
        }
        const { inbox, store } = makeInbox(github, {
          mode: "live",
          filtersPath,
          undoMs: 10_000,
        })
        await inbox.sync()
        expect(state.writes).toHaveLength(1)
        expect(store.inboxRows()).toHaveLength(4)

        // A user action whose deadline falls inside the hold
        inbox.act(shown(id("1")), "done")
        await vi.advanceTimersByTimeAsync(60_000 - 1)
        await inbox.idle()
        expect(state.writes).toHaveLength(1)
        await vi.advanceTimersByTimeAsync(1)
        await inbox.idle()
        expect(state.writes).toContain("done 1")
        expect(kinds(store, id("1"))).toEqual([["user", "done"]])
      })
    })

    test("is held, with every later request, by a throttled read in the same sync", async () => {
      captureLog()
      const { state, client } = makeFakeGitHub()
      const filtersPath = setup(state)
      const reads = createGitHubClient(
        { notifications: "tok", fineGrained: new Map() },
        async (url) =>
          String(url).includes("/issues/1/timeline")
            ? new Response("{}", { status: 429, headers: { "retry-after": "60" } })
            : Response.json([]),
      )
      const { inbox } = makeInbox(
        {
          ...client,
          getTimeline: reads.getTimeline,
          getReviewComments: reads.getReviewComments,
        },
        { mode: "live", filtersPath },
      )
      await inbox.sync()
      expect(state.writes).toEqual([])
      const listed = state.listings.length
      await inbox.sync()
      expect(state.listings.length).toBe(listed)
    })

    test("is held, with every later request, by a throttled files fetch in the same sync", async () => {
      captureLog()
      const { state, client } = makeFakeGitHub()
      const filtersPath = setup(state)
      const rules = [
        { id: "bumps", name: "bumps", title: ["bump"] },
        { id: "api", name: "API", keep: true, files: ["openapi/**"] },
      ]
      writeFileSync(filtersPath, JSON.stringify({ rules }))
      const reads = createGitHubClient(
        { notifications: "tok", fineGrained: new Map() },
        async () => new Response("{}", { status: 429, headers: { "retry-after": "60" } }),
      )
      const { inbox } = makeInbox(
        { ...client, getFiles: reads.getFiles },
        { mode: "live", filtersPath },
      )
      await inbox.sync()
      expect(state.writes).toEqual([])
      const listed = state.listings.length
      await inbox.sync()
      expect(state.listings.length).toBe(listed)
    })

    test("in simulate is written at once, with nothing sent", async () => {
      const { state, client } = makeFakeGitHub()
      const filtersPath = setup(state)
      const { inbox, store } = makeInbox(client, { filtersPath })
      await inbox.sync()
      expect(kinds(store, id("own"))).toEqual([["own", "done"]])
      expect((await inbox.view()).rows).toEqual([])
      expect(state.writes).toEqual([])
    })
  })

  describe("background sync", () => {
    const MIN = 60_000
    const IDLE = 15 * MIN
    /** The fake GitHub of each test, whose listings no test makes too soon */
    const fakes: ReturnType<typeof makeFakeGitHub>[] = []
    beforeEach(() => vi.useFakeTimers())
    afterEach(() => {
      vi.useRealTimers()
      for (const { state } of fakes.splice(0))
        expect(state.pollViolations, "listings too soon").toEqual([])
    })

    /** An inbox that syncs every IDLE with no page open, and when it listed
     *  notifications, in ms since it started */
    const start = (
      opts: { mode?: Mode; undoMs?: number; idleSyncMs?: number } = {},
      setup: (state: ReturnType<typeof makeFakeGitHub>["state"]) => void = () => {},
    ) => {
      const fake = makeFakeGitHub()
      fakes.push(fake)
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

    test("a page coming back into view syncs at once when the poll interval has passed, once for two wakes together, and otherwise when it has", async () => {
      const { inbox, after, listed } = start()
      await inbox.idle()
      await after(MIN / 2)
      inbox.wake()
      inbox.wake()
      await inbox.idle()
      expect(listed()).toEqual([0])
      // The page counts as in view, so the next sync is at the poll interval
      await after(MIN / 2)
      expect(listed()).toEqual([0, MIN])
      await after(10 * MIN)
      expect(listed()).toEqual([0, MIN])
      inbox.wake()
      inbox.wake()
      await inbox.idle()
      expect(listed()).toEqual([0, MIN, 11 * MIN])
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

    test("a hidden page asking leaves the next sync at the idle interval", async () => {
      const { inbox, after, listed } = start()
      await inbox.idle()
      await after(MIN / 2)
      await inbox.view(null, true)
      await after(IDLE - MIN / 2 - 1)
      expect(listed()).toEqual([0])
      await after(1)
      expect(listed()).toEqual([0, IDLE])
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
      inbox.act(shown(id("1")), "done")
      await after(10_000)
      expect(listed()).toEqual([0, MIN])
      expect(state.writes).toEqual([])
      expect(store.actionsFor(id("1"))).toEqual([])
      await after(40 * MIN - 10_001)
      expect(listed()).toEqual([0, MIN])
      expect(state.writes).toEqual([])
      await after(1)
      expect(listed().slice(0, 3)).toEqual([0, MIN, 41 * MIN])
      await after(1000)
      expect(state.writes).toEqual(["done 1"])
      expect(kinds(store, id("1"))).toEqual([["user", "done"]])
    })

    test("a rate-limited sync before a live send holds the send until GitHub's retry time", async () => {
      const { state, inbox, store, after, listed } = start({ mode: "live", undoMs: 10_000 })
      await inbox.idle()
      await after(MIN)
      state.listingError = Object.assign(new Error("GitHub 429 listing notifications"), {
        rateLimit: { retryAfterMs: 40 * MIN },
      })
      inbox.act(shown(id("1")), "done")
      await after(10_000)
      const sent = MIN + 10_000
      expect(listed()).toEqual([0, sent])
      state.listingError = null
      await after(40 * MIN - 1)
      expect(listed()).toEqual([0, sent])
      expect(state.writes).toEqual([])
      expect(store.actionsFor(id("1"))).toEqual([])
      await after(1)
      expect(listed().slice(0, 3)).toEqual([0, sent, sent + 40 * MIN])
      await after(1000)
      expect(state.writes).toEqual(["done 1"])
    })

    test("in live mode, a send syncs first and that sync replaces the scheduled one", async () => {
      const { state, inbox, after, listed } = start({ mode: "live", undoMs: 10_000 })
      await inbox.idle()
      await after(MIN)
      inbox.act(shown(id("1")), "done")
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
      state.listingError = gitHubError(401, "listing notifications", "Bad credentials")
      await inbox.sync()
      expect(only(log, /^(stderr: )?(sync|action) /)).toEqual([
        "action own done o/r#7",
        expect.stringMatching(
          /^sync \d+ms: 2 listed, 2 new, rules marked 1 done \(own 1\)$/,
        ),
        expect.stringMatching(/^sync \d+ms: not modified$/),
        expect.stringMatching(
          /^stderr: sync \d+ms failed: GitHub 401 listing notifications$/,
        ),
      ])
    })

    test("has why a thread couldn't be fetched, without GitHub's message", async () => {
      const log = captureLog()
      const { state, client } = makeFakeGitHub()
      state.inbox = [makeNotification("1", T0)]
      const { inbox } = makeInbox(client)
      const getSubject = vi.spyOn(client, "getSubject")
      for (const [error, reason] of [
        [
          new Error("GitHub request failed: fetch failed"),
          "GitHub request failed: fetch failed",
        ],
        [gitHubError(502, "", "private detail"), "GitHub 502"],
      ] as const) {
        log.length = 0
        getSubject.mockRejectedValueOnce(error)
        await inbox.sync()
        expect(log).toEqual([
          `stderr: couldn't fetch o/r#7: ${reason}`,
          expect.stringMatching(/^stderr: sync \d+ms: 1 listed, 0 new, 1 failed$/),
        ])
      }
    })

    test("has why a pull request with only failed runs couldn't be checked", async () => {
      const { state, client } = makeFakeGitHub()
      state.inbox = [makeNotification("1", T0, "ci_activity")]
      const { inbox, store } = makeInbox(client)
      await inbox.sync()
      vi.spyOn(store, "runOnlyPulls").mockReturnValue([1])
      vi.spyOn(client, "getPull").mockRejectedValueOnce(new Error("fetch failed"))
      const log = captureLog()
      await inbox.sync()
      expect(log).toContain("stderr: couldn't check o/r#7 for changes: fetch failed")
    })

    test("counts the threads a throttle holds apart from the one that failed", async () => {
      const log = captureLog()
      const { state, client } = makeFakeGitHub()
      state.inbox = [makeNotification("1", T0), makeNotification("2", T1)]
      const { inbox } = makeInbox(client)
      vi.spyOn(client, "getSubject").mockRejectedValueOnce(
        Object.assign(new Error("GitHub 429"), { rateLimit: { retryAfterMs: 60_000 } }),
      )
      await inbox.sync()
      expect(log).toEqual([
        "stderr: couldn't fetch o/r#7: GitHub 429",
        expect.stringMatching(
          /^stderr: sync \d+ms: 2 listed, 0 new, 1 held until GitHub's retry time, 1 failed$/,
        ),
      ])
    })
  })
})
