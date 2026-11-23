import { expect, test, vi } from "vitest"
import { log, logError } from "./log.ts"

test("each line starts with a UTC timestamp, and an event stays one line", () => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {})
  const err = vi.spyOn(console, "error").mockImplementation(() => {})
  try {
    log("one")
    logError("two\nlines\r\nand\rmore")
    expect(out.mock.calls).toEqual([
      [expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z one$/)],
    ])
    expect(err.mock.calls).toEqual([[expect.stringMatching(/Z two\\nlines\\nand\\nmore$/)]])
  } finally {
    out.mockRestore()
    err.mockRestore()
  }
})
