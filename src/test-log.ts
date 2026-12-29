// Captures console.log/error output for a test, stripping timestamps and prefixing stderr lines.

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
