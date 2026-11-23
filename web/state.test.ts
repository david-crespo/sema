import { describe, expect, test, vi } from "vitest"

// The module reads the page's address when it loads
vi.hoisted(() => vi.stubGlobal("location", new URL("http://localhost/")))
const { successor } = await import("./state.ts")

describe("successor", () => {
  test("is the next row still listed, or else the previous one", () => {
    expect(successor(["a", "b", "c"], ["a", "c"], "b")).toBe("c")
    expect(successor(["a", "b", "c"], ["a", "b"], "c")).toBe("b")
    expect(successor(["a", "b", "c", "d"], ["a", "d"], "b")).toBe("d")
    expect(successor(["a", "b", "c"], ["a"], "c")).toBe("a")
  })

  test("is null when nothing is left or the row was never listed", () => {
    expect(successor(["a"], [], "a")).toBe(null)
    expect(successor(["a", "b"], ["a", "b"], "x")).toBe(null)
  })
})
