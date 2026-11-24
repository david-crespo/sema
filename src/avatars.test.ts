import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { AVATAR_RETRY_MS, AVATAR_TTL_MS, Avatars } from "./avatars.ts"
import { Store } from "./store.ts"
import { captureLog } from "./test-log.ts"
import type { Avatar } from "./types.ts"

const OLD: Avatar = { contentType: "image/png", bytes: new Uint8Array([1]) }
const NEW: Avatar = { contentType: "image/jpeg", bytes: new Uint8Array([2]) }

describe("Avatars", () => {
  let store: Store
  beforeEach(() => {
    // Only the clock, so that flush() can wait for a background fetch
    vi.useFakeTimers({ toFake: ["Date"] })
    store = new Store(":memory:", "simulate")
  })
  afterEach(() => {
    store.close()
    vi.useRealTimers()
  })

  const later = (ms: number) => vi.setSystemTime(Date.now() + ms)
  /** Wait until a background fetch has ended */
  const flush = () => new Promise((r) => setImmediate(r))

  /** Avatars whose fetches answer from `answers` in turn, an Error being a
   *  failed fetch, and the logins it fetched */
  const make = (...answers: (Avatar | null | Error)[]) => {
    const fetched: string[] = []
    const avatars = new Avatars(store, async (login) => {
      fetched.push(login)
      const answer = answers.shift()
      if (answer === undefined) throw new Error("unexpected fetch")
      if (answer instanceof Error) throw answer
      return answer
    })
    return { avatars, fetched }
  }

  test("fetches and stores a login with none stored, by its lowercase login, and serves it", async () => {
    const { avatars, fetched } = make(OLD)
    expect(await avatars.get("Alice")).toEqual(OLD)
    expect(fetched).toEqual(["alice"])
    expect(store.avatar("alice")?.image).toEqual(OLD)
    // Fresh, so served from the store
    later(AVATAR_TTL_MS - 1)
    expect(await avatars.get("alice")).toEqual(OLD)
    expect(fetched).toEqual(["alice"])
  })

  test("serves null for a login GitHub has no avatar for, without fetching it again while fresh", async () => {
    const { avatars, fetched } = make(null)
    expect(await avatars.get("ghost")).toBeNull()
    expect(await avatars.get("ghost")).toBeNull()
    expect(fetched).toEqual(["ghost"])
    expect(store.avatar("ghost")?.image).toBeNull()
  })

  test("serves a stale avatar at once and fetches it again in the background", async () => {
    const { avatars, fetched } = make(OLD, NEW)
    await avatars.get("alice")
    later(AVATAR_TTL_MS)
    expect(await avatars.get("alice")).toEqual(OLD)
    expect(fetched).toEqual(["alice", "alice"])
    await flush()
    expect(store.avatar("alice")?.image).toEqual(NEW)
    expect(await avatars.get("alice")).toEqual(NEW)
    expect(fetched).toHaveLength(2)
  })

  test("keeps a stale avatar when its fetch fails, and tries again only an hour later", async () => {
    const log = captureLog()
    const { avatars, fetched } = make(OLD, new Error("GitHub 502"), NEW)
    await avatars.get("alice")
    later(AVATAR_TTL_MS)
    expect(await avatars.get("alice")).toEqual(OLD)
    await flush()
    expect(log).toEqual(["stderr: couldn't fetch the avatar of alice: GitHub 502"])
    later(AVATAR_RETRY_MS - 1)
    expect(await avatars.get("alice")).toEqual(OLD)
    expect(fetched).toHaveLength(2)
    later(1)
    expect(await avatars.get("alice")).toEqual(OLD)
    expect(fetched).toHaveLength(3)
    await flush()
    expect(store.avatar("alice")?.image).toEqual(NEW)
  })

  test("serves undefined when the first fetch fails, stores nothing, and tries again only an hour later", async () => {
    captureLog()
    const { avatars, fetched } = make(new Error("offline"), OLD)
    expect(await avatars.get("alice")).toBeUndefined()
    expect(store.avatar("alice")).toBeUndefined()
    later(AVATAR_RETRY_MS - 1)
    expect(await avatars.get("alice")).toBeUndefined()
    expect(fetched).toEqual(["alice"])
    later(1)
    expect(await avatars.get("alice")).toEqual(OLD)
    expect(fetched).toEqual(["alice", "alice"])
  })

  test("shares one fetch between requests for the same login at the same time", async () => {
    const { avatars, fetched } = make(OLD)
    expect(await Promise.all([avatars.get("alice"), avatars.get("ALICE")])).toEqual([
      OLD,
      OLD,
    ])
    expect(fetched).toEqual(["alice"])
  })
})
