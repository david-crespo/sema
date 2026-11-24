import { describe, expect, test, vi } from "vitest"

// The module reads the page's address when it loads
vi.hoisted(() => vi.stubGlobal("location", new URL("http://localhost/")))
const { successor } = await import("./state.ts")

describe("successor", () => {
  test("is the next row still listed, or else the previous one", () => {
    expect(successor([1, 2, 3], [1, 3], 2)).toBe(3)
    expect(successor([1, 2, 3], [1, 2], 3)).toBe(2)
    expect(successor([1, 2, 3, 4], [1, 4], 2)).toBe(4)
    expect(successor([1, 2, 3], [1], 3)).toBe(1)
  })

  test("is null when nothing is left or the row was never listed", () => {
    expect(successor([1], [], 1)).toBe(null)
    expect(successor([1, 2], [1, 2], 9)).toBe(null)
  })
})
