import { afterEach, describe, expect, test, vi } from "vitest"
import { dayOf, doneBy, timeOf, when } from "./parts.tsx"
import type { Done, RuleMatch } from "../src/types.ts"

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

describe("doneBy", () => {
  const AT = "2026-11-22T10:00:00.000Z"
  const done = (d: Partial<Done>): Done => ({
    actionId: 1,
    at: AT,
    actor: "user",
    unsubscribed: false,
    why: null,
    ...d,
  })
  /** A rule's done, with `news` items it judged */
  const rule = (actor: Done["actor"], match: RuleMatch, news = 0) =>
    done({
      actor,
      why: {
        ...match,
        reason: "subscribed",
        title: "Fix widget",
        news: Array.from({ length: news }, () => ({
          who: "me",
          event: "commented",
          at: AT,
        })),
      },
    })

  test("says who marked a thread done, and for a rule, what matched", () => {
    expect(doneBy(done({}))).toBe("You")
    expect(doneBy(done({ unsubscribed: true }))).toBe("You · unsubscribed")
    expect(doneBy(rule("merged", { rule: "merged", condition: "mergedByYou" }))).toBe(
      "Merged rule · you merged it",
    )
    expect(doneBy(rule("merged", { rule: "merged", condition: "closedByYou" }))).toBe(
      "Merged rule · you closed it",
    )
    expect(
      doneBy(rule("unsubscribed", { rule: "unsubscribed", condition: "unaddressed" })),
    ).toBe("Unsubscribed rule · not addressed to you")
    expect(doneBy(rule("own", { rule: "own", condition: "onlyYou" }, 2))).toBe(
      "Own rule · only your activity (2 items)",
    )
    expect(doneBy(rule("own", { rule: "own", condition: "onlyYou" }))).toBe(
      "Own rule · only your activity",
    )
    const internals = { rule: "internals", name: "omicron: internals" }
    expect(
      doneBy(rule("filter", { ...internals, condition: "title", term: "wicket" })),
    ).toBe('Filter "omicron: internals" · title has "wicket"')
    expect(
      doneBy(rule("filter", { ...internals, condition: "itemActors", items: 1 })),
    ).toBe('Filter "omicron: internals" · activity only by listed people (1 item)')
  })

  test("names only the rule when its why can't be read", () => {
    expect(doneBy(done({ actor: "own" }))).toBe("Own rule")
    expect(doneBy(done({ actor: "filter" }))).toBe("Filter")
  })
})
