// The server log: each event is one line on standard output, or standard
// error for an error, starting with an ISO-8601 UTC timestamp. A line break in
// an event is written as \n, so the event stays one line.

const stamp = (line: string) =>
  `${new Date().toISOString()} ${line.replace(/\r?\n|\r/g, "\\n")}`

export const log = (line: string) => console.log(stamp(line))
export const logError = (line: string) => console.error(stamp(line))
