// A thread's content for its view: from the page the server sent, from a fetch
// made ahead of the view, or fetched when the view opens, and fetched again
// while the view is open when something new arrives. A fetch is made
// ahead for a row that is hovered, pressed, focused, or highlighted, so that
// the view opens with its activity in place. A pull request's files are
// fetched again on their own after they fail to load.

import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks"
import { api, checked, errorText, httpError, pageData } from "./api.ts"
import type { InboxView, PullFiles, ThreadContent, ThreadRow } from "../src/types.ts"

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

export const threadVersion = (row: ThreadRow) => `${row.arrived}/${row.revision}`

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

/** Keep the last good page in place during a refresh, including a failed
 *  one. A first load has no content to show while retrying. */
export function useThreadContent(
  id: number,
  row: ThreadRow | null,
  view: InboxView | null,
) {
  const [failed, setFailed] = useState(false)
  const [attempt, retry] = useState(0)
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
    !!view &&
    (content === null ||
      (loaded !== null &&
        (row === null
          ? loaded.inbox
          : !loaded.inbox ||
            (row.arrived >= loaded.arrived && key !== threadVersion(loaded)))))

  // Another tab may have hidden this row during Undo. Check again when
  // the view changes until the action is delivered or the row returns.
  const missing = !row && loaded?.inbox ? view?.version : null
  const reload = () => {
    if (!loaded) setContent(null)
    retry((n) => n + 1)
  }
  useLayoutEffect(() => {
    if (!failed || !stale) return
    const focus = () => {
      if (document.visibilityState === "visible") reload()
    }
    addEventListener("focus", focus)
    document.addEventListener("visibilitychange", focus)
    return () => {
      removeEventListener("focus", focus)
      document.removeEventListener("visibilitychange", focus)
    }
  }, [failed, stale])
  // Only the fetch started last can set the content, so a slow response
  // never replaces a newer one
  useEffect(() => {
    if (!stale) {
      setFailed(false)
      return
    }
    let live = true
    // A fetch made ahead is used once. A retry fetches again.
    const loading = pending.current?.catch(() => fetchThread(id)) ?? fetchThread(id)
    pending.current = null
    loading.then(
      (d) => {
        if (!live) return
        setFailed(false)
        setContent(d)
      },
      (e: unknown) => {
        if (!live) return
        if (loaded) setFailed(true)
        else setContent(errorText(e))
      },
    )
    return () => {
      live = false
    }
  }, [stale, key, missing, attempt, stale && loaded && view?.syncedAt])

  return { content, reload, failed: failed && stale }
}
