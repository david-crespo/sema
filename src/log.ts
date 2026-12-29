// The server log: each event is one line on standard output, or standard
// error for an error, starting with an ISO-8601 UTC timestamp. A line break in
// an event is written as \n, so the event stays one line.

import { errorMessage } from "./types.ts"

/** The page can show the detail, but only the summary belongs in the log. */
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
