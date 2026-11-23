// Thread content, and fetching it ahead of the thread view: for a row that is
// hovered, pressed, focused, or highlighted, so that the view opens with its
// activity in place.

import { api, checked, httpError } from "./api.ts"
import type { ThreadContent } from "../src/types.ts"

export async function fetchThread(id: string) {
  const res = await api.thread.$get({ query: { id } }, { init: { cache: "no-store" } })
  if (!res.ok) throw await httpError(res)
  return checked((s) => s.ThreadContent, await res.json())
}

/** How long content fetched ahead is good for. Older content may be missing
 *  what the user has seen since, so it is fetched again. */
const AHEAD_MS = 30_000

interface Ahead {
  /** The `updatedAt` of the row the content was fetched for */
  updatedAt: string
  at: number
  content: Promise<ThreadContent>
  /** The content once it has loaded */
  loaded: ThreadContent | null
}

const ahead = new Map<string, Ahead>()

const current = (a: Ahead | undefined, updatedAt: string): a is Ahead =>
  a !== undefined && a.updatedAt === updatedAt && Date.now() - a.at < AHEAD_MS

/** Fetch a row's thread ahead of opening it, unless a fetch for the row as it
 *  is now was made in the last AHEAD_MS. Resolves when the content has loaded
 *  or failed to. */
export function fetchAhead(row: { id: string; updatedAt: string }): Promise<void> {
  for (const [id, a] of ahead) if (!current(a, a.updatedAt)) ahead.delete(id)
  let a = ahead.get(row.id)
  if (!current(a, row.updatedAt)) {
    const entry: Ahead = {
      updatedAt: row.updatedAt,
      at: Date.now(),
      content: fetchThread(row.id),
      loaded: null,
    }
    ahead.set(row.id, (a = entry))
    entry.content.then(
      (c) => (entry.loaded = c),
      // The thread view fetches again, and shows the error if that fails too
      () => ahead.get(row.id) === entry && ahead.delete(row.id),
    )
  }
  return a.content.then(
    () => {},
    () => {},
  )
}

/** The content fetched ahead for a thread, which may still be loading, or
 *  null when there is none for the thread as it is at `updatedAt`. A null
 *  `updatedAt` is a thread the inbox doesn't list, which any content is for.
 *  The content is taken out, so the thread's next opening fetches it again. */
export function takeAhead(id: string, updatedAt: string | null): Ahead | null {
  const a = ahead.get(id)
  ahead.delete(id)
  return current(a, updatedAt ?? a?.updatedAt ?? "") ? a : null
}
