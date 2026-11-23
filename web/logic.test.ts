import { afterEach, describe, expect, test, vi } from "vitest"
import {
  dayOf,
  hunkLines,
  parseHash,
  partition,
  timeline,
  timeOf,
  when,
  undoMessage,
  undoWindowMs,
  type ReviewThread,
  type TimelineUnit,
} from "./logic.ts"
import { SEEN_BATCH_MS, SEEN_RETRY_MS, SeenQueue } from "./seen.ts"
import type { ThreadItem, ThreadRow } from "../src/types.ts"

const item = (over: Partial<ThreadItem>): ThreadItem => ({
  key: "k",
  event: "commented",
  who: "alice",
  at: null,
  body: "hi",
  bodyHtml: null,
  url: null,
  mentionsYou: false,
  seen: false,
  hiddenBy: null,
  ...over,
})

/** A review by `who` with id `id` */
const review = (id: number, over: Partial<ThreadItem> = {}) =>
  item({ key: `reviewed:${id}`, event: "reviewed", body: "", state: "COMMENTED", ...over })

/** A review comment with id `id` in review `rev`, replying to comment `to` */
const rc = (id: number, rev: number | null, to?: number, over: Partial<ThreadItem> = {}) =>
  item({
    key: `review_comment:${id}`,
    event: "review_comment",
    ...(rev !== null && { review: `reviewed:${rev}` }),
    ...(to !== undefined && { replyTo: `review_comment:${to}` }),
    ...over,
  })

/** Each unit as a nested list of keys: an item and its threads, or a thread */
const shape = (units: TimelineUnit[]) =>
  units.map((u) => {
    const keys = (t: ReviewThread) => t.comments.map((c) => c.item.key)
    return u.kind === "item" ? [u.entry.item.key, ...u.threads.map(keys)] : keys(u.thread)
  })

describe("timeline", () => {
  test("shows items with a message as cards and the rest as lines", () => {
    const units = timeline([
      item({ key: "a" }),
      item({ key: "b", event: "reviewed", body: " ", bodyHtml: "" }),
      item({ key: "c", event: "merged", body: null }),
    ])
    expect(units.map((u) => u.kind === "item" && u.entry.card)).toEqual([
      true,
      false,
      false,
    ])
  })

  test("collapses seen and filtered items and tracks only unseen ones with keys", () => {
    const rule = { id: "r", name: "bots" }
    const units = timeline([
      item({ key: "a" }),
      item({ key: "b", seen: true }),
      item({ key: "c", hiddenBy: rule }),
      item({ key: "" }),
    ])
    expect(
      units.map((u) => u.kind === "item" && [u.entry.collapsed, u.entry.tracked]),
    ).toEqual([
      [false, true],
      [true, false],
      [true, false],
      [false, false],
    ])
  })

  test("a review groups the threads it opened, each with its replies in time order", () => {
    const units = timeline([
      item({ key: "c1" }),
      rc(1, 10),
      rc(2, 10),
      review(10, { state: "CHANGES_REQUESTED", body: "Some fixes" }),
      rc(3, 10, 1),
      item({ key: "c2" }),
    ])
    expect(shape(units)).toEqual([
      ["c1"],
      ["reviewed:10", ["review_comment:1", "review_comment:3"], ["review_comment:2"]],
      ["c2"],
    ])
  })

  test("a reply to a reply lands in the thread of the root", () => {
    const units = timeline([rc(1, 10), rc(2, 20, 1), rc(3, 30, 2)])
    expect(shape(units)).toEqual([
      ["review_comment:1", "review_comment:2", "review_comment:3"],
    ])
  })

  test("a thread with a reply from outside its review stands alone at the time of that reply", () => {
    const units = timeline([
      rc(1, 10),
      rc(2, 10),
      review(10, { body: "Two notes" }),
      item({ key: "c1" }),
      review(20),
      rc(3, 20, 1),
      item({ key: "c2" }),
    ])
    expect(shape(units)).toEqual([
      ["reviewed:10", ["review_comment:2"]],
      ["c1"],
      ["review_comment:1", "review_comment:3"],
      ["c2"],
    ])
  })

  test("a review with no body or verdict whose threads all moved out has no line of its own", () => {
    const units = timeline([rc(1, 10), review(10), review(20), rc(2, 20, 1)])
    expect(shape(units)).toEqual([["review_comment:1", "review_comment:2"]])
  })

  test("a review whose threads all moved out keeps its line for a body or a verdict, or when none of its comments are in the list", () => {
    const units = timeline([
      rc(1, 10),
      review(10, { body: "One note" }),
      rc(2, 20),
      review(20, { state: "CHANGES_REQUESTED" }),
      review(30),
      review(40),
      rc(3, 40, 1),
      rc(4, 40, 2),
    ])
    expect(shape(units)).toEqual([
      ["reviewed:10"],
      ["reviewed:20"],
      ["reviewed:30"],
      ["review_comment:1", "review_comment:3"],
      ["review_comment:2", "review_comment:4"],
    ])
  })

  test("a review with a body and no threads is one item", () => {
    const units = timeline([review(10, { body: "Looks good" }), item({ key: "c1" })])
    expect(shape(units)).toEqual([["reviewed:10"], ["c1"]])
  })

  test("a review of only replies, with no body, has no line of its own", () => {
    const units = timeline([
      rc(1, 10),
      review(10),
      review(20),
      rc(2, 20, 1),
      review(30, { state: "APPROVED" }),
      rc(3, 30, 1),
    ])
    // An approval sent with a reply still shows, since its state is news
    expect(shape(units)).toEqual([
      ["reviewed:30"],
      ["review_comment:1", "review_comment:2", "review_comment:3"],
    ])
  })

  test("lists units newest first, each at the time of its newest item, with each unit's own order oldest first", () => {
    const at = (minute: number) => ({ at: `2026-11-20T10:0${minute}:00.000Z` })
    const units = timeline([
      item({ key: "c1", ...at(1) }),
      rc(1, 10, undefined, at(2)),
      rc(2, 10, undefined, at(2)),
      rc(3, 10, undefined, at(2)),
      review(10, { body: "Notes", ...at(2) }),
      item({ key: "c2", ...at(3) }),
      rc(4, 20, 1, at(4)),
      review(20, at(4)),
      item({ key: "c3", ...at(5) }),
    ])
    expect(shape(units)).toEqual([
      ["c3"],
      ["review_comment:1", "review_comment:4"],
      ["c2"],
      ["reviewed:10", ["review_comment:2"], ["review_comment:3"]],
      ["c1"],
    ])
  })

  test("units at the same time keep the list's order", () => {
    const at = (minute: number) => ({ at: `2026-11-20T10:0${minute}:00.000Z` })
    const units = timeline([
      item({ key: "c1", ...at(1) }),
      item({ key: "c2", ...at(2) }),
      item({ key: "c3", ...at(2) }),
      item({ key: "c4", ...at(3) }),
    ])
    expect(shape(units)).toEqual([["c4"], ["c2"], ["c3"], ["c1"]])
  })

  test("a reply whose root isn't in the list starts a standalone thread", () => {
    const units = timeline([item({ key: "c1" }), rc(2, 20, 1), review(20), rc(3, 30, 2)])
    expect(shape(units)).toEqual([["c1"], ["review_comment:2", "review_comment:3"]])
  })

  test("review comments without review or reply keys each stand alone, in time order", () => {
    const units = timeline([
      rc(1, null),
      item({ key: "reviewed:10", event: "reviewed", body: "" }),
      rc(2, null),
      item({ key: "c1" }),
    ])
    expect(shape(units)).toEqual([
      ["review_comment:1"],
      ["reviewed:10"],
      ["review_comment:2"],
      ["c1"],
    ])
  })

  test("folds a thread's leading seen comments, or the whole thread when all are seen", () => {
    const rule = { id: "r", name: "bots" }
    const threads = timeline([
      rc(1, null, undefined, { seen: true }),
      rc(2, null, 1, { hiddenBy: rule }),
      rc(3, null, 1),
      rc(4, null, 1, { seen: true }),
      rc(5, null, undefined, { seen: true }),
      rc(6, null, 5, { seen: true }),
      rc(7, null),
      rc(8, null, 7),
    ]).map((u) => u.kind === "thread" && u.thread)
    expect(threads.map((t) => t && [t.comments.length, t.folded])).toEqual([
      [4, 2],
      [2, 2],
      [2, 0],
    ])
    // Folded comments are not tracked; an unseen one after them is
    expect(threads[0] && threads[0].comments.map((c) => c.tracked)).toEqual([
      false,
      false,
      true,
      false,
    ])
  })

  test("hunk lines drop the header and the common indent", () => {
    expect(hunkLines("@@ -1 +1 @@\n     a\n+    b\n-      c")).toEqual([
      { cls: "", text: "  a" },
      { cls: "add", text: "+ b" },
      { cls: "del", text: "-   c" },
    ])
  })
})

describe("undo timing", () => {
  test("offers undo for the server's window less the round trip and a margin", () => {
    expect(undoWindowMs(4000, 200)).toBe(3500)
    expect(undoWindowMs(400, 200)).toBeLessThanOrEqual(0)
  })

  test("the undo message reports what the undo did", () => {
    const r = (outcome: "undone" | "alreadySent" | "nothing") => ({ id: "t", outcome })
    expect(undoMessage([r("undone"), r("alreadySent")], "simulate")).toBe(
      "Already simulated, restored in sema only",
    )
    expect(undoMessage([r("alreadySent")], "live")).toBe(
      "Already sent to GitHub, restored in sema only",
    )
    expect(undoMessage([r("nothing")], "live")).toBe("Nothing to undo")
    expect(undoMessage([r("nothing"), r("undone")], "live")).toBe("Undone")
  })
})

describe("routes and lists", () => {
  test("parses the hash", () => {
    expect(parseHash("#thread/a%2Fb")).toEqual({ kind: "thread", id: "a/b" })
    expect(parseHash("#filtered")).toEqual({ kind: "filtered" })
    expect(parseHash("")).toEqual({ kind: "inbox" })
  })

  test("partitions rows by filter and leaves out acted-on threads", () => {
    const row = (id: string, filtered: boolean) =>
      ({ id, filteredBy: filtered ? { id: "r", name: "r" } : null }) as ThreadRow
    const lists = partition(
      [row("a", false), row("b", true), row("c", false)],
      new Map([["c", "2026-01-01T00:00:00.000Z"]]),
    )
    expect(lists.inbox.map((r) => r.id)).toEqual(["a"])
    expect(lists.filtered.map((r) => r.id)).toEqual(["b"])
  })
})

describe("seen queue", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  test("batches keys and keeps them until the server acknowledges them", async () => {
    vi.useFakeTimers()
    const statuses = [503, 200]
    const sent: string[][] = []
    const queue = new SeenQueue(async (_thread, items) => {
      sent.push(items)
      return statuses.shift() ?? 200
    })
    queue.add("t", "a")
    queue.add("t", "b")
    expect(sent).toEqual([])
    await vi.advanceTimersByTimeAsync(SEEN_BATCH_MS)
    expect(sent).toEqual([["a", "b"]])
    // A server error keeps the keys for a retry
    expect([...(queue.pending.get("t") ?? [])]).toEqual(["a", "b"])
    queue.add("t", "c")
    await vi.advanceTimersByTimeAsync(SEEN_RETRY_MS)
    expect(sent[1]).toEqual(["a", "b", "c"])
    expect(queue.pending.size).toBe(0)
  })

  test("a late acknowledgement leaves keys added since it was sent", async () => {
    const replies: PromiseWithResolvers<number>[] = []
    const sent: string[][] = []
    const queue = new SeenQueue((_thread, items) => {
      sent.push(items)
      replies.push(Promise.withResolvers())
      return replies.at(-1)!.promise
    })
    // Resolve a send and let its acknowledgement land
    const reply = (i: number) => {
      replies[i]!.resolve(200)
      return new Promise((r) => setTimeout(r))
    }
    queue.add("t", "a")
    queue.flush(false)
    queue.flush(true)
    await reply(0)
    expect(queue.pending.size).toBe(0)
    queue.add("t", "b")
    await reply(1)
    expect([...(queue.pending.get("t") ?? [])]).toEqual(["b"])
    queue.flush(false)
    expect(sent).toEqual([["a"], ["a"], ["b"]])
  })

  test("drops keys the server refuses, since a 4xx can't succeed", async () => {
    const queue = new SeenQueue(async () => 404)
    queue.add("t", "a")
    queue.flush(true)
    await vi.waitFor(() => expect(queue.pending.size).toBe(0))
  })

  test("retries keys when the request fails", async () => {
    vi.useFakeTimers()
    let calls = 0
    const queue = new SeenQueue(async () => {
      calls++
      if (calls === 1) throw new Error("offline")
      return 200
    })
    queue.add("t", "a")
    queue.flush(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(queue.pending.get("t")?.has("a")).toBe(true)
    await vi.advanceTimersByTimeAsync(SEEN_RETRY_MS)
    expect(calls).toBe(2)
    expect(queue.pending.size).toBe(0)
  })
})

describe("when", () => {
  afterEach(() => vi.useRealTimers())

  test("is relative within a day, then a local date and time", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 10, 22, 16, 0))
    expect(when(new Date(2026, 10, 22, 15, 30).toISOString())).toBe("30m")
    expect(when(new Date(2026, 10, 21, 17, 0).toISOString())).toBe("23h")
    expect(when(new Date(2026, 10, 19, 14, 30).toISOString())).toMatch(
      /^Nov 19, (2:30pm|14:30)$/,
    )
    expect(when(new Date(2025, 2, 3, 9, 5).toISOString())).toMatch(
      /^Mar 3, 2025, (9:05am|0?9:05)$/,
    )
    expect(when(null)).toBe("")
  })

  test("splits into a date, empty within a day, and a time of day", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 10, 22, 16, 0))
    const recent = new Date(2026, 10, 21, 17, 0).toISOString()
    expect([dayOf(recent), timeOf(recent)]).toEqual(["", "23h"])
    const older = new Date(2026, 10, 19, 14, 30).toISOString()
    expect(dayOf(older)).toBe("Nov 19")
    expect(timeOf(older)).toMatch(/^(2:30pm|14:30)$/)
    expect(dayOf(new Date(2025, 2, 3, 9, 5).toISOString())).toBe("Mar 3, 2025")
    expect([dayOf(null), timeOf(null)]).toEqual(["", ""])
  })
})
