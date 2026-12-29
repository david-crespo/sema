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

/** Baseline facts that match no rule: external activity on an open, unaddressed thread. */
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

/** Returns the winning rule's actor for `overrides`, or null if no rule applies. */
const actor = (overrides: Partial<Facts> = {}) => decide(facts(overrides))?.actor ?? null

/** Builds a comment by another user. */
const comment = (body: string, mentionsYou = false): NewsItem => ({
  event: "commented",
  who: "bob",
  at: "2026-11-20T11:00:00.000Z",
  body,
  mentionsYou,
})

/** Sample filter match. */
const filter = { rule: "filter", name: "everything", condition: "repo" }

/** Close timestamp later than the default sighting's updatedAt. */
const CLOSED_AT = "2026-11-20T10:05:00.000Z"

// Fact overrides that satisfy the merged, unsubscribed, and own rules respectively.
const merged = { state: "merged", closedOwn: { match: MERGED, at: CLOSED_AT } } as const
const unsubscribed = { unsubscribed: true, news: [comment("looks good")] }
const own = { found: "own" } as const

describe("decide", () => {
  test("returns null for unaddressed activity on an open subscribed thread with no filter match", () => {
    expect(decide(facts())).toBeNull()
  })

  test("evaluates rules in priority order: merged, unsubscribed, own, then filter", () => {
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

  test("merged rule acts only when the thread is closed by the user", () => {
    const rows: [ThreadState | null, RuleActor | null][] = [
      // GitHub can report the thread open again before the reopen event reaches the timeline.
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
    // Closed by someone else, or with activity after the user's close.
    expect(actor({ state: "merged" })).toBeNull()
  })

  test("merged rule skips newly addressed sightings except failed runs from before the close", () => {
    const failed = { ...merged, reason: "ci_activity", addressed: true }
    expect(actor({ ...merged, reason: "mention", addressed: true })).toBeNull()
    expect(actor({ ...merged, reason: "review_requested", addressed: true })).toBeNull()
    expect(actor({ ...failed, updatedAt: CLOSED_AT })).toBeNull()
    // Failed run before the close: the user already saw it when closing.
    expect(actor(failed)).toBe("merged")
    // A repeated direct reason without addressed=true does not block the merged rule.
    expect(actor({ ...merged, reason: "review_requested" })).toBe("merged")
  })

  test("merged rule fires once per close, then falls through to later rules", () => {
    const handled = { ...merged, closeHandled: true }
    expect([
      actor(handled),
      actor({ ...handled, ...unsubscribed }),
      actor({ ...handled, ...own }),
      actor({ ...handled, filter }),
    ]).toEqual([null, "unsubscribed", "own", "filter"])
  })

  test("restricts non-merged rules to the thread's sole unresolved sighting", () => {
    const several = { sole: false }
    expect([
      actor({ ...several, ...merged }),
      actor({ ...several, ...unsubscribed }),
      actor({ ...several, ...own }),
      actor({ ...several, filter }),
      actor({ ...several, ...unsubscribed, ...own, filter }),
    ]).toEqual(["merged", null, null, null, null])
  })

  test("unsubscribed rule clears only quiet, non-mentioning activity", () => {
    expect(actor(unsubscribed)).toBe("unsubscribed")
    expect(actor({ ...unsubscribed, reason: "state_change" })).toBe("unsubscribed")
    expect(actor({ ...unsubscribed, news: [] })).toBe("unsubscribed")
    expect(actor({ ...unsubscribed, unsubscribed: false })).toBeNull()
    // Participating, unknown, and addressing reasons keep the thread in the inbox.
    for (const reason of ["author", "comment", "new_reason", "mention", "team_mention"])
      expect(actor({ ...unsubscribed, reason }), reason).toBeNull()
    // A mention in new items or unavailable news blocks the unsubscribed rule.
    const ping = [comment("looks good"), comment("@me look", true)]
    expect(actor({ ...unsubscribed, news: ping })).toBeNull()
    expect(actor({ ...unsubscribed, news: null })).toBeNull()
  })

  test("own rule clears own-only sightings unless newly addressed or the user read others' text", () => {
    expect(actor(own)).toBe("own")
    // A repeated mention reason without addressed=true still clears.
    expect(actor({ ...own, reason: "mention" })).toBe("own")
    expect(actor({ ...own, addressed: true })).toBeNull()
    // Reading others' text keeps the thread in case the user wants to reply again.
    expect(actor({ ...own, readText: true })).toBeNull()
    // Any other found value (including null from an earlier sync) blocks the own rule.
    for (const found of ["activity", "changed", "same", null] as const)
      expect(actor({ found }), `${found}`).toBeNull()
  })

  test("allows every rule except own to act on sightings from earlier syncs", () => {
    const earlier = { found: null }
    expect([
      actor({ ...earlier, ...merged }),
      actor({ ...earlier, ...unsubscribed }),
      actor({ ...earlier, filter }),
    ]).toEqual(["merged", "unsubscribed", "filter"])
  })
})
