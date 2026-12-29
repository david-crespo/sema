// Thread content loading and hover/focus prefetching.
// Keeps the last loaded page visible during background refreshes.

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

/** Fetch a PR's changed files directly (used to retry after an initial load failure). */
export async function fetchFiles(id: number) {
  const res = await api.files.$get(
    { query: { id: `${id}` } },
    { init: { cache: "no-store" } },
  )
  if (!res.ok) throw await httpError(res)
  const files: PullFiles = checked((s) => s.PullFiles, await res.json())
  return files
}

/** Prefetch TTL; older entries may have stale seen state. */
const AHEAD_MS = 30_000

export const threadVersion = (row: ThreadRow) => `${row.arrived}/${row.revision}`

interface Ahead {
  version: string
  at: number
  content: Promise<ThreadContent>
  loaded: ThreadContent | null
}

const ahead = new Map<number, Ahead>()

const current = (a: Ahead | undefined, key: string | null): a is Ahead =>
  a !== undefined && (key === null || a.version === key) && Date.now() - a.at < AHEAD_MS

/** Prefetch a thread unless a fresh fetch for its current version is already cached or in flight. */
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
      // Drop failed prefetches; the thread view will retry and surface any error.
      () => ahead.get(row.id) === entry && ahead.delete(row.id),
    )
  }
  return a.content.then(
    () => {},
    () => {},
  )
}

/** Load and refresh thread content, keeping the last good page visible across refreshes and refresh errors. */
export function useThreadContent(
  id: number,
  row: ThreadRow | null,
  view: InboxView | null,
) {
  const [failed, setFailed] = useState(false)
  const [attempt, retry] = useState(0)
  const key = row && threadVersion(row)
  // In-flight prefetch adopted on mount.
  const pending = useRef<Promise<ThreadContent> | null>(null)
  const [content, setContent] = useState<ThreadContent | string | null>(() => {
    const page = pageData<ThreadContent>("thread-content", (s) => s.ThreadContent)
    if (page?.id === id) return page
    // Consume any prefetched entry once; non-inbox threads accept any version.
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

  // Another tab may have hidden this row during undo; recheck on inbox updates.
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
  // Ignore stale responses so an older request never overwrites a newer one.
  useEffect(() => {
    if (!stale) {
      setFailed(false)
      return
    }
    let live = true
    // Use an adopted prefetch at most once; retries always fetch fresh.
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
