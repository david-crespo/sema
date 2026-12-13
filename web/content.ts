// A thread's content for its view: from the page the server sent, from a fetch
// made ahead of the view, or fetched when the view opens, and fetched again
// while the view is open when something new arrives. A fetch is made
// ahead for a row that is hovered, pressed, focused, or highlighted, so that
// the view opens with its activity in place. A pull request's files are
// fetched again on their own after they fail to load.

import { useEffect, useRef, useState } from "preact/hooks"
import { api, checked, errorText, httpError, pageData } from "./api.ts"
import type { PullFiles, ThreadContent, ThreadRow } from "../src/types.ts"

async function fetchThread(id: number) {
  const res = await api.thread.$get(
    { query: { id: `${id}` } },
    { init: { cache: "no-store" } },
  )
  if (!res.ok) throw await httpError(res)
  return checked((s) => s.ThreadContent, await res.json())
}

/** A pull request's changed files, fetched on their own */
export async function fetchFiles(id: number) {
  const res = await api.files.$get(
    { query: { id: `${id}` } },
    { init: { cache: "no-store" } },
  )
  if (!res.ok) throw await httpError(res)
  const files: PullFiles = checked((s) => s.PullFiles, await res.json())
  return files
}

/** How long content fetched ahead is good for. Older content may be missing
 *  what the user has seen since, so it is fetched again. */
const AHEAD_MS = 30_000

export const threadVersion = (row: ThreadRow) =>
  `${row.arrived}/${row.state}/${row.headSha}`

interface Ahead {
  version: string
  at: number
  content: Promise<ThreadContent>
  /** The content once it has loaded */
  loaded: ThreadContent | null
}

const ahead = new Map<number, Ahead>()

const current = (a: Ahead | undefined, key: string | null): a is Ahead =>
  a !== undefined && (key === null || a.version === key) && Date.now() - a.at < AHEAD_MS

/** Fetch a row's thread ahead of opening it, unless a fetch for the row at its
 *  version, made in the last AHEAD_MS, is in flight or has loaded.
 *  Resolves when the fetch settles. */
export function fetchAhead(row: ThreadRow): Promise<void> {
  for (const [id, a] of ahead) if (!current(a, null)) ahead.delete(id)
  let a = ahead.get(row.id)
  if (!current(a, threadVersion(row))) {
    const entry: Ahead = {
      version: threadVersion(row),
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

/** The content of the thread `id` for its view, as `[content, reload]`.
 *  `content` is the thread's content, an error message, or null while it
 *  loads. `row` is its inbox row, or null outside the inbox.
 *  Nothing is fetched while `wait` is set. Once loaded, the content
 *  is fetched again when the thread changes version or enters or leaves
 *  the inbox. The old content stays until the new one loads. A
 *  failed first load gives an error message, and a failed later one only
 *  logs it. */
export function useThreadContent(id: number, row: ThreadRow | null, wait: boolean) {
  const key = row && threadVersion(row)
  // A fetch made ahead that is still loading
  const pending = useRef<Promise<ThreadContent> | null>(null)
  const [content, setContent] = useState<ThreadContent | string | null>(() => {
    const page = pageData<ThreadContent>("thread-content", (s) => s.ThreadContent)
    if (page?.id === id) return page
    // Content fetched ahead is taken out, so the thread's next opening fetches
    // it again. For a thread the inbox doesn't list, content fetched for any
    // `arrived` will do.
    const a = ahead.get(id)
    ahead.delete(id)
    if (!current(a, key)) return null
    pending.current = a.loaded ? null : a.content
    return a.loaded
  })
  const loaded = typeof content === "string" ? null : content
  const stale =
    !wait &&
    (content === null ||
      (loaded !== null &&
        (row === null
          ? loaded.inbox
          : !loaded.inbox ||
            (row.arrived >= loaded.arrived && key !== threadVersion(loaded)))))

  // Only the fetch started last can set the content, so a slow response
  // never replaces a newer one
  useEffect(() => {
    if (!stale) return
    let live = true
    // A fetch made ahead is used once. A retry fetches again.
    const loading = pending.current?.catch(() => fetchThread(id)) ?? fetchThread(id)
    pending.current = null
    loading.then(
      (d) => live && setContent(d),
      (e: unknown) => {
        if (!live) return
        if (loaded) console.error(`Couldn't refresh thread ${id}:`, e)
        else setContent(errorText(e))
      },
    )
    return () => {
      live = false
    }
  }, [stale, key])

  return [content, () => setContent(null)] as const
}
