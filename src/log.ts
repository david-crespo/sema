// Line-oriented server logger writing ISO-8601 UTC timestamps to stdout/stderr
// (escaping newlines as \n).

import { errorMessage } from "./types.ts"

/** Error with a log-safe `summary`; the full `message` is only shown in the UI. */
export class DetailedError extends Error {
  readonly summary: string

  constructor(summary: string, detail: string) {
    super(`${summary}: ${detail}`)
    this.summary = summary
  }
}

const stamp = (line: string) =>
  `${new Date().toISOString()} ${line.replace(/\r?\n|\r/g, "\\n")}`

export const log = (line: string) => console.log(stamp(line))
export function logError(line: string, error?: unknown) {
  if (error !== undefined) {
    const reason = error instanceof DetailedError ? error.summary : errorMessage(error)
    line += `: ${reason}`
  }
  console.error(stamp(line))
}
