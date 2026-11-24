import { afterEach, describe, expect, test, vi } from "vitest"
import { SEEN_BATCH_MS, SEEN_RETRY_MS, SeenQueue } from "./seen.ts"

/** Thread 1's page, showing its content for when its sighting 10 had
 *  arrived last */
const t = { id: 1, arrived: 10 }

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
    queue.add(t, ["a"])
    queue.add(t, ["b"])
    expect(sent).toEqual([])
    await vi.advanceTimersByTimeAsync(SEEN_BATCH_MS)
    expect(sent).toEqual([["a", "b"]])
    // A server error keeps the keys for a retry
    expect([...(queue.pending.get(1)?.keys ?? [])]).toEqual(["a", "b"])
    queue.add(t, ["c"])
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
    queue.add(t, ["a"])
    queue.flush(false)
    queue.flush(true)
    await reply(0)
    expect(queue.pending.size).toBe(0)
    queue.add(t, ["b"])
    await reply(1)
    expect([...(queue.pending.get(1)?.keys ?? [])]).toEqual(["b"])
    queue.flush(false)
    expect(sent).toEqual([["a"], ["a"], ["b"]])
  })

  test("reports a thread's page open with no keys, at the last sighting it showed", async () => {
    const sent: [number, number, string[]][] = []
    const reply = Promise.withResolvers<number>()
    const queue = new SeenQueue(({ id, arrived }, items) => {
      sent.push([id, arrived, items])
      return reply.promise
    })
    queue.add({ id: 1, arrived: 11 })
    queue.add(t, ["a"])
    queue.flush(false)
    expect(sent).toEqual([[1, 11, ["a"]]])
    // A later sighting shown while the report is out is sent again
    queue.add({ id: 1, arrived: 12 })
    reply.resolve(200)
    await new Promise((r) => setTimeout(r))
    expect(queue.pending.get(1)).toEqual({ arrived: 12, keys: new Set() })
  })

  test("drops keys the server refuses, since a 4xx can't succeed, and logs the refusal", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const queue = new SeenQueue(async () => 404)
    queue.add(t, ["a"])
    queue.flush(true)
    await vi.waitFor(() => expect(queue.pending.size).toBe(0))
    expect(error).toHaveBeenCalledWith(
      "The server refused what was seen on thread 1: HTTP 404",
    )
    error.mockRestore()
  })

  test("retries keys when the request fails", async () => {
    vi.useFakeTimers()
    let calls = 0
    const queue = new SeenQueue(async () => {
      calls++
      if (calls === 1) throw new Error("offline")
      return 200
    })
    queue.add(t, ["a"])
    queue.flush(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(queue.pending.get(1)?.keys.has("a")).toBe(true)
    await vi.advanceTimersByTimeAsync(SEEN_RETRY_MS)
    expect(calls).toBe(2)
    expect(queue.pending.size).toBe(0)
  })
})
