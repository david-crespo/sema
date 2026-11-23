// The server log as a test sees it: each line logged until the test ends,
// without its timestamp, and with "stderr: " in front of a line written to
// standard error.

import { onTestFinished, vi } from "vitest"

export function captureLog(): string[] {
  const lines: string[] = []
  const take = (prefix: string) => (line: string) => {
    lines.push(prefix + line.replace(/^\S+ /, ""))
  }
  const out = vi.spyOn(console, "log").mockImplementation(take(""))
  const err = vi.spyOn(console, "error").mockImplementation(take("stderr: "))
  onTestFinished(() => {
    out.mockRestore()
    err.mockRestore()
  })
  return lines
}
