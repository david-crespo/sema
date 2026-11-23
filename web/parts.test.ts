import { afterEach, describe, expect, test, vi } from "vitest"
import { dayOf, timeOf, when } from "./parts.tsx"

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
