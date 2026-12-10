import { describe, expect, test } from "vitest"
import { decide, type Facts } from "./rules.ts"
import {
  CLOSED,
  MERGED,
  OWN,
  UNSUBSCRIBED,
  type NewsItem,
  type RuleActor,
  type ThreadState,
} from "./types.ts"

/** Facts that no rule acts on: someone else's activity at the sole unresolved
 *  sighting of an open thread, with a reason that doesn't address the user.
 *  A test overrides the ones its rule decides by. */
const facts = (overrides: Partial<Facts> = {}): Facts => ({
  state: "open",
  reason: "subscribed",
  updatedAt: "2026-11-20T10:00:00.000Z",
  found: "activity",
  readText: false,
  sole: true,
  addressed: false,
  closeHandled: false,
  unsubscribed: false,
  closedOwn: null,
  news: [],
  filter: null,
  ...overrides,
})

/** The actor of the rule that marks the thread done, or null */
const actor = (overrides: Partial<Facts> = {}) => decide(facts(overrides))?.actor ?? null

/** A comment by someone else */
const comment = (body: string, mentionsYou = false): NewsItem => ({
  event: "commented",
  who: "bob",
  at: "2026-11-20T11:00:00.000Z",
  body,
  mentionsYou,
})

/** A filter rule's match */
const filter = { rule: "filter", name: "everything", condition: "repo" }

/** When the user closed the thread, after the sighting's time */
const CLOSED_AT = "2026-11-20T10:05:00.000Z"

/** The facts that the merged, unsubscribed, and own rules each act on, over
 *  the defaults */
const merged = { state: "merged", closedOwn: { match: MERGED, at: CLOSED_AT } } as const
const unsubscribed = { unsubscribed: true, news: [comment("looks good")] }
const own = { found: "own" } as const

describe("decide", () => {
  test("no rule marks done someone else's activity on an open thread that the user is subscribed to and no filter matches", () => {
    expect(decide(facts())).toBeNull()
  })

  test("the rules come in order: merged, unsubscribed, own, and then filters", () => {
    const all = { ...merged, ...unsubscribed, ...own, filter }
    expect([
      decide(facts(all)),
      decide(facts({ ...all, closedOwn: null })),
      decide(facts({ ...all, closedOwn: null, unsubscribed: false })),
      decide(facts({ ...all, closedOwn: null, unsubscribed: false, found: "activity" })),
    ]).toEqual([
      { actor: "merged", match: MERGED },
      { actor: "unsubscribed", match: UNSUBSCRIBED },
      { actor: "own", match: OWN },
      { actor: "filter", match: filter },
    ])
  })

  test("the merged rule acts only on a closed thread, with the user's close as its match", () => {
    const rows: [ThreadState | null, RuleActor | null][] = [
      // GitHub can have the thread open again before its timeline has the reopen
      ["open", null],
      ["draft", null],
      [null, null],
      ["merged", "merged"],
      ["closed", "merged"],
      ["completed", "merged"],
      ["not planned", "merged"],
    ]
    for (const [state, expected] of rows)
      expect(
        actor({ state, closedOwn: { match: CLOSED, at: CLOSED_AT } }),
        `${state}`,
      ).toBe(expected)
    const closed = {
      state: "completed",
      closedOwn: { match: CLOSED, at: CLOSED_AT },
    } as const
    expect(decide(facts(closed))?.match).toBe(CLOSED)
    // A closed thread that the user didn't close, or that someone acted on since
    expect(actor({ state: "merged" })).toBeNull()
  })

  test("the merged rule passes over a sighting that newly addresses the user at or after the close", () => {
    const later = "2026-11-20T10:06:00.000Z"
    expect(actor({ ...merged, addressed: true, updatedAt: CLOSED_AT })).toBeNull()
    expect(
      actor({ ...merged, reason: "review_requested", addressed: true, updatedAt: later }),
    ).toBeNull()
    // The user was on the page at the close, after an earlier address, such as
    // a failed run
    expect(actor({ ...merged, reason: "ci_activity", addressed: true })).toBe("merged")
    // A direct reason alone doesn't keep the thread, as when GitHub repeats it
    expect(actor({ ...merged, reason: "review_requested", updatedAt: later })).toBe(
      "merged",
    )
  })

  test("the merged rule acts once per close, and the other rules judge the thread after that", () => {
    const handled = { ...merged, closeHandled: true }
    expect([
      actor(handled),
      actor({ ...handled, ...unsubscribed }),
      actor({ ...handled, ...own }),
      actor({ ...handled, filter }),
    ]).toEqual([null, "unsubscribed", "own", "filter"])
  })

  test("only the merged rule acts on a sighting that isn't the thread's sole unresolved one", () => {
    const several = { sole: false }
    expect([
      actor({ ...several, ...merged }),
      actor({ ...several, ...unsubscribed }),
      actor({ ...several, ...own }),
      actor({ ...several, filter }),
      actor({ ...several, ...unsubscribed, ...own, filter }),
    ]).toEqual(["merged", null, null, null, null])
  })

  test("the unsubscribed rule marks done only quiet news: a reason that doesn't address the user and no news that mentions them", () => {
    expect(actor(unsubscribed)).toBe("unsubscribed")
    expect(actor({ ...unsubscribed, reason: "state_change" })).toBe("unsubscribed")
    expect(actor({ ...unsubscribed, news: [] })).toBe("unsubscribed")
    // The user hasn't unsubscribed
    expect(actor({ ...unsubscribed, unsubscribed: false })).toBeNull()
    // Reasons where someone else's activity is still relevant, a reason the
    // rule doesn't know, and reasons that address the user
    for (const reason of ["author", "comment", "new_reason", "mention", "team_mention"])
      expect(actor({ ...unsubscribed, reason }), reason).toBeNull()
    // A comment that mentions the user, among others, and news sema couldn't get
    const ping = [comment("looks good"), comment("@me look", true)]
    expect(actor({ ...unsubscribed, news: ping })).toBeNull()
    expect(actor({ ...unsubscribed, news: null })).toBeNull()
  })

  test("the own rule marks done a sighting that found only the user's own activity, unless it newly addresses the user or the user read someone else's text", () => {
    expect(actor(own)).toBe("own")
    // The reason alone doesn't keep the thread, as with a repeated mention
    expect(actor({ ...own, reason: "mention" })).toBe("own")
    expect(actor({ ...own, addressed: true })).toBeNull()
    // The user may reply again
    expect(actor({ ...own, readText: true })).toBeNull()
    // Anything else sema found, and a sighting that an earlier sync stored
    for (const found of ["activity", "changed", "same", null] as const)
      expect(actor({ found }), `${found}`).toBeNull()
  })

  test("every rule but own acts on a sighting that an earlier sync stored", () => {
    const earlier = { found: null }
    expect([
      actor({ ...earlier, ...merged }),
      actor({ ...earlier, ...unsubscribed }),
      actor({ ...earlier, filter }),
    ]).toEqual(["merged", "unsubscribed", "filter"])
  })
})
