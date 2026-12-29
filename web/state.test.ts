import { describe, expect, test, vi } from "vitest"

// state.ts reads location on import
vi.hoisted(() => vi.stubGlobal("location", new URL("http://localhost/")))
const { successor } = await import("./state.ts")

describe("successor", () => {
  test("returns the next remaining row, falling back to the previous one", () => {
    expect(successor([1, 2, 3], [1, 3], 2)).toBe(3)
    expect(successor([1, 2, 3], [1, 2], 3)).toBe(2)
    expect(successor([1, 2, 3, 4], [1, 4], 2)).toBe(4)
    expect(successor([1, 2, 3], [1], 3)).toBe(1)
  })

  test("returns null when no rows remain or the row was not in the list", () => {
    expect(successor([1], [], 1)).toBe(null)
    expect(successor([1, 2], [1, 2], 9)).toBe(null)
  })
})
