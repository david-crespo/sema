import { afterEach, describe, expect, test, vi } from "vitest"
import {
  hunkLines,
  parseHash,
  partition,
  pausedMs,
  resumeMs,
  timeline,
  undoMessage,
  undoWindowMs,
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

describe("timeline", () => {
  test("shows items with a message as cards and the rest as lines", () => {
    const entries = timeline([
      item({ key: "a" }),
      item({ key: "b", event: "reviewed", body: " ", bodyHtml: "" }),
      item({ key: "c", event: "merged", body: null }),
    ])
    expect(entries.map((e) => e.card)).toEqual([true, false, false])
  })

  test("collapses seen and filtered items and tracks only unseen ones with keys", () => {
    const rule = { id: "r", name: "bots" }
    const entries = timeline([
      item({ key: "a" }),
      item({ key: "b", seen: true }),
      item({ key: "c", hiddenBy: rule }),
      item({ key: "" }),
    ])
    expect(entries.map((e) => [e.collapsed, e.tracked])).toEqual([
      [false, true],
      [true, false],
      [true, false],
      [false, false],
    ])
  })

  test("shows a diff hunk once for consecutive review comments on it", () => {
    const rc = (key: string, diffHunk: string) =>
      item({ key, event: "review_comment", diffHunk })
    const entries = timeline([
      rc("a", "@@ x"),
      rc("b", "@@ x"),
      rc("c", "@@ y"),
      item({ key: "d", event: "merged" }),
      rc("e", "@@ y"),
    ])
    expect(entries.map((e) => e.hunk)).toEqual(["@@ x", null, "@@ y", null, "@@ y"])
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

  test("a paused undo resumes with the time to the server's deadline", () => {
    const t = { canUndo: true, deadline: 10_000 }
    const remaining = pausedMs(3000, 5000, 6000)
    expect(remaining).toBe(2000)
    // Held for 3 more seconds: the deadline wins over the paused remainder
    expect(resumeMs(t, remaining, 9000)).toBe(1000)
    expect(resumeMs(t, remaining, 11_000)).toBeLessThan(0)
  })

  test("other toasts resume with the time they had left", () => {
    expect(resumeMs({ canUndo: false, deadline: 0 }, 1500, 9000)).toBe(1500)
    expect(pausedMs(1000, 0, 5000)).toBe(0)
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
