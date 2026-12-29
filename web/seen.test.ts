import { afterEach, describe, expect, test, vi } from "vitest"
import { SEEN_BATCH_MS, SEEN_RETRY_MS, SeenQueue } from "./seen.ts"

/** Thread 1 at sighting 10. */
const t = { id: 1, arrived: 10 }

describe("seen queue", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  test("batches keys and retries until acknowledged", async () => {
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
    // Keys stay queued for retry after a server error
    expect([...(queue.pending.get(1)?.keys ?? [])]).toEqual(["a", "b"])
    queue.add(t, ["c"])
    await vi.advanceTimersByTimeAsync(SEEN_RETRY_MS)
    expect(sent[1]).toEqual(["a", "b", "c"])
    expect(queue.pending.size).toBe(0)
  })

  test("preserves keys added after an in-flight flush was sent", async () => {
    const replies: PromiseWithResolvers<number>[] = []
    const sent: string[][] = []
    const queue = new SeenQueue((_thread, items) => {
      sent.push(items)
      replies.push(Promise.withResolvers())
      return replies.at(-1)!.promise
    })
    /** Resolve a pending flush and yield so its handler runs. */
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

  test("tracks the latest sighting with or without keys", async () => {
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
    // A newer sighting arriving mid-flight stays queued for another send
    queue.add({ id: 1, arrived: 12 })
    reply.resolve(200)
    await new Promise((r) => setTimeout(r))
    expect(queue.pending.get(1)).toEqual({ arrived: 12, keys: new Set() })
  })

  test("drops keys and logs an error on a 4xx response", async () => {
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
