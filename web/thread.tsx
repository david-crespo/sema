// The thread view: the header, the thread's kind, title, and actions, a pull
// request's failed workflow runs, who marked the thread done when it isn't in
// the inbox, the opening post, and the thread's activity, with seen tracking
// over the timeline. New activity that arrives while the page is open is
// added in place, and the rows on screen stay where they are. A pull
// request's page has its activity, its changed files, and in Omicron its API
// diff under tabs. The timeline, the files, the API diff, and the threads
// before and after this one are in activity.tsx, files.tsx, api-diff.tsx, and
// neighbors.tsx.

import { useSignal, type Signal } from "@preact/signals"
import { Fragment, type ComponentChildren, type Ref } from "preact"
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks"
import { ApiDiffPanel, changedLines, useApiDiff, type LoadedApiDiff } from "./api-diff.tsx"
import { Avatar, BodyPreview, LatestComment, Rows } from "./activity.tsx"
import { useThreadContent } from "./content.ts"
import { Files, Lines } from "./files.tsx"
import { plainClick } from "./gesture.ts"
import { MergeMenu } from "./merge.tsx"
import { Peek, Strip } from "./neighbors.tsx"
import {
  ago,
  dayOf,
  doneBy,
  fullTime,
  Icon,
  kindInfo,
  ModePill,
  Status,
  when,
} from "./parts.tsx"
import { goToList, list, showTab, tabs, threadPath, threadTab, type Tab } from "./route.ts"
import { watchSeen } from "./seen.ts"
import { commitAction, gone, load, loadError, seenQueue, view } from "./state.ts"
import { showToast } from "./toast.tsx"
import { hasText, seenAsShown, seenOnOpen, timeline as groupTimeline } from "./timeline.ts"
import type {
  Done,
  FailedRun,
  Preview,
  PullContent,
  ThreadContent,
  ThreadItem,
  ThreadRow,
  ThreadSize,
} from "../src/types.ts"

/** Marks every item on the open thread's page seen, once its content is on
 *  screen */
let readAll: (() => void) | null = null
export const markRead = () => readAll?.()

export function ThreadView({ id }: { id: number }) {
  const row = view.value?.rows.find((r) => r.id === id) ?? null
  return (
    <>
      <Thread key={id} id={id} row={row} />
      {/* Outside Thread, so that they stay put while j and k move between threads */}
      <Peek />
      <Strip />
    </>
  )
}

/** One visit to a thread's page. It stays mounted while new activity
 *  arrives, and the content fetched again replaces the old in place. */
function Thread({ id, row }: { id: number; row: ThreadRow | null }) {
  // Nothing is fetched before the inbox view arrives, which says whether the
  // inbox lists the thread
  const { content, reload, failed: refreshFailed } = useThreadContent(id, row, view.value)
  /** The Activity section, once it is on the page */
  const [timeline, setTimeline] = useState<HTMLElement | null>(null)
  const tabsRef = useRef<HTMLElement>(null)
  /** The root key of a review thread to show once Activity is on screen */
  const jumpTo = useRef<string | null>(null)
  /** What `watchSeen` returned, once the content is on screen */
  const seenWatch = useRef<ReturnType<typeof watchSeen> | null>(null)
  const data = typeof content === "string" ? null : content
  /** Each item's `seen` when it first showed on this visit, which decides how
   *  it is laid out: folded, collapsed, or marked new (see `seenAsShown`) */
  const shownSeen = useRef(new Map<string, boolean>())
  const items = useMemo(
    () => (data ? seenAsShown(data.items, shownSeen.current) : []),
    [data],
  )
  const units = useMemo(() => groupTimeline(items), [items])
  /** The keys of the items seen on this visit, which clear the Activity tab's
   *  dot and the files' badges. Which items are folded stays as it was when
   *  the item first showed. */
  const seenNow = useSignal<ReadonlySet<string>>(new Set())
  const see = (keys: string[]) => (seenNow.value = new Set([...seenNow.value, ...keys]))
  useKeepPosition(timeline, data, refreshFailed)

  // Each time the content on screen changes, report the thread open with it,
  // along with the items that count as seen on open, and watch its cards to
  // report each as it is seen
  useLayoutEffect(() => {
    if (!data || !timeline) return
    const mark = (keys: string[]) => {
      seenQueue.add(data, keys)
      see(keys)
    }
    mark(seenOnOpen(items, units))
    seenWatch.current ??= watchSeen(seenQueue, (key) => see([key]))
    seenWatch.current.scan(timeline, data)
    readAll = () => {
      mark(items.flatMap((e) => (e.seen || !e.key ? [] : [e.key])))
      seenQueue.flush(false)
      showToast("Marked read")
    }
  }, [data, timeline])
  // On leaving, send any pending reports at once, so the inbox is current
  // when it shows
  useEffect(
    () => () => {
      readAll = null
      seenWatch.current?.stop()
      seenQueue.flush(true)
    },
    [],
  )

  // The content once it loads, and the row until then
  const thread = data ?? row
  const pull = thread?.kind === "PullRequest"
  const { apiDiff, expected, retry: retryApiDiff } = useApiDiff(data)
  const onApi = threadTab.value === "api"
  // The API tab shows once there is a diff, or before that when there should
  // be one or a link to the tab was opened
  const hasApi = pull && (expected || onApi || changedLines(apiDiff) !== null)
  const apiTab = hasApi ? apiDiff : null
  const noApi = onApi && !apiTab
  const tab = pull && !noApi ? threadTab.value : "activity"
  // Before the page paints, so that a key pressed as soon as it shows works
  useLayoutEffect(() => {
    tabs.value = pull ? ["activity", "files", ...(apiTab ? (["api"] as const) : [])] : []
    return () => void (tabs.value = [])
  }, [pull, !apiTab])
  // The address of an API tab that isn't there becomes Activity's
  const leaveApi = thread !== null && noApi
  useLayoutEffect(() => {
    if (leaveApi) showTab("activity")
  }, [leaveApi])

  // Another tab keeps the tabs on screen. Activity from a file's badge shows
  // the first unread review thread, or the first if all are read.
  const shownTab = useRef(tab)
  useLayoutEffect(() => {
    if (tab === shownTab.current) return
    shownTab.current = tab
    const root = jumpTo.current
    jumpTo.current = null
    const target =
      root && timeline?.querySelector(`.review-thread[data-root="${CSS.escape(root)}"]`)
    const tabs = tabsRef.current
    if (target) {
      target.scrollIntoView({ block: "center" })
      seenWatch.current?.jumped()
      timeline?.querySelector(".is-target")?.classList.remove("is-target")
      void target.getBoundingClientRect()
      target.classList.add("is-target")
    } else if (tabs && tabs.getBoundingClientRect().top < 0) tabs.scrollIntoView()
  })
  const canAct = row !== null && !gone.value.has(id)
  const header = (
    <header class="topbar row">
      <button type="button" class="btn btn-back" onClick={() => goToList(true)}>
        {list.value === "done" ? "← Done" : "← Inbox"}
      </button>
      <span class="topbar-spacer"></span>
      <ModePill mode={view.value?.mode} />
    </header>
  )
  document.title = `sema · ${thread?.title ?? "Loading…"}`
  const failed = typeof content === "string" && (
    <Status error text={`Couldn't load thread: ${content}`} retry={reload} />
  )
  if (!view.value || !thread) {
    return (
      <>
        {header}
        {!view.value && loadError.value ? (
          <Status error text={loadError.value} retry={() => void load().catch(() => {})} />
        ) : (
          failed || <Status text="Loading thread…" />
        )}
      </>
    )
  }

  const unseen = items.some((e) => !e.seen)
  const c = data?.comment
  const comment = !items.length && c && hasText(c.bodyHtml, c.body) ? c : null
  const hasBody = hasText(data?.bodyHtml, data?.body)
  const solo = Boolean(data) && !items.length && !comment && hasBody

  return (
    <>
      {header}
      {refreshFailed && (
        <div class="banner-error row" role="status">
          <span>Couldn’t update this thread.</span>
          <button type="button" class="btn" onClick={reload}>
            Retry
          </button>
        </div>
      )}
      <Head
        thread={thread}
        post={hasBody ? data : null}
        solo={solo}
        tabbed={pull}
        canAct={canAct}
        done={data?.done}
        failedRuns={(row ?? thread).failedRuns}
        pull={data?.pull ?? null}
      />
      {pull && (
        <Tabs
          navRef={tabsRef}
          id={id}
          tab={tab}
          items={items}
          seenNow={seenNow}
          count={thread.size?.files ?? null}
          apiDiff={apiTab}
          size={thread.size}
        />
      )}
      {failed || (
        <>
          <section
            class={pull ? "timeline is-tabbed" : "timeline"}
            ref={setTimeline}
            hidden={tab !== "activity"}
          >
            {!data ? (
              <Status text="Loading activity…" />
            ) : items.length ? (
              <>
                {!pull && (
                  <p class="timeline-label">{unseen ? "New activity" : "Activity"}</p>
                )}
                <Rows units={units} />
                {data.omitted > 0 && (
                  <a class="earlier muted" href={data.url} target="_blank" rel="noreferrer">
                    {data.omitted} earlier {data.omitted === 1 ? "item" : "items"} on GitHub
                    ↗
                  </a>
                )}
              </>
            ) : comment ? (
              <LatestComment comment={comment} />
            ) : (
              (pull || !solo) && <Status text="No activity." />
            )}
          </section>
          {pull && (
            <section class="tab-panel" hidden={tab !== "files"}>
              {!data ? (
                <Status text="Loading files…" />
              ) : (
                <Files
                  id={id}
                  url={thread.url}
                  files={data.pull?.files ?? null}
                  units={units}
                  seenNow={seenNow}
                  onJump={(root) => {
                    jumpTo.current = root
                    showTab("activity")
                  }}
                />
              )}
            </section>
          )}
          {apiTab && (
            <section class="tab-panel" hidden={tab !== "api"}>
              <ApiDiffPanel apiDiff={apiTab} retry={retryApiDiff} />
            </section>
          )}
        </>
      )}
    </>
  )
}

/** Keep the rows on screen where they are when `content` changes, by
 *  scrolling as much as the row nearest the top of the window moved. A row
 *  that was replaced, such as a review thread that got a reply and is a new
 *  row at the top, has no position to keep, so the nearest row that stayed
 *  is kept instead.
 *  A reader with the start of `timeline` in the window stays put, and new
 *  rows show at the top as they would on opening the thread. */
function useKeepPosition(timeline: HTMLElement | null, content: unknown, failed: boolean) {
  const banner = useRef(failed)
  const shown = useRef(content)
  /** The rows before the content changed, with the top of each: from the top
   *  of the window down, then those above it, nearest first */
  const before = useRef<{ row: Element; top: number }[]>([])
  // While rendering, the page still has the old rows
  if (content !== shown.current || banner.current !== failed) {
    banner.current = failed
    shown.current = content
    const rows =
      timeline && timeline.getBoundingClientRect().top < 0
        ? [...timeline.querySelectorAll(":scope > article, :scope > div")].map((row) => {
            const { top, bottom } = row.getBoundingClientRect()
            return { row, top, bottom }
          })
        : []
    const first = rows.findIndex((r) => r.bottom > 0)
    before.current = [...rows.slice(first), ...rows.slice(0, first).reverse()]
  }
  useLayoutEffect(() => {
    const anchor = before.current.find((a) => a.row.isConnected)
    before.current = []
    if (anchor) scrollBy(0, anchor.row.getBoundingClientRect().top - anchor.top)
  }, [content, failed])
}

/** The tabs of a pull request's page, each a link to its own address, and the
 *  size of the pull request at their right */
function Tabs(props: {
  navRef: Ref<HTMLElement>
  id: number
  tab: Tab
  items: ThreadItem[]
  seenNow: Signal<ReadonlySet<string>>
  count: number | null
  /** Null without an API tab */
  apiDiff: LoadedApiDiff | null
  size: ThreadSize | null
}) {
  const seen = props.seenNow.value
  const apiLines = changedLines(props.apiDiff)
  const unseen = props.items.some((e) => !e.seen && !seen.has(e.key))
  const link = (tab: Tab, key: string, label: string, extra: ComponentChildren) => (
    <a
      class="thread-tab row"
      href={threadPath(props.id, tab)}
      aria-current={props.tab === tab ? "page" : undefined}
      data-key={key}
      onClick={(e) => {
        if (!plainClick(e)) return
        e.preventDefault()
        showTab(tab)
      }}
    >
      {label}
      {extra}
    </a>
  )
  return (
    <nav class="thread-tabs row" ref={props.navRef} aria-label="Pull request">
      {link(
        "activity",
        "a",
        "Activity",
        unseen && <span class="tab-dot" title="New activity" />,
      )}
      {link(
        "files",
        "f",
        "Files",
        props.count !== null && <span class="tab-count">{props.count}</span>,
      )}
      {props.apiDiff &&
        link(
          "api",
          "i",
          "API",
          apiLines !== null && (
            <span
              class="tab-count"
              title={`${apiLines} changed line${apiLines === 1 ? "" : "s"}`}
            >
              {apiLines}
            </span>
          ),
        )}
      {props.size && (
        <Lines
          class="tabs-size"
          additions={props.size.additions}
          deletions={props.size.deletions}
        />
      )}
    </nav>
  )
}

/** The thread's kind and title with its actions beside them, a pull
 *  request's `failedRuns` (from the inbox row when there is one, since it
 *  can be newer than the content), who marked it done when it isn't in the
 *  inbox, and its opening post */
function Head(props: {
  thread: ThreadRow
  post: ThreadContent | null
  solo: boolean
  /** Whether tabs follow, which take the place of the head's rule */
  tabbed: boolean
  canAct: boolean
  done?: Done | null
  failedRuns: FailedRun[]
  /** What only a pull request has, once its content has loaded */
  pull: PullContent | null
}) {
  const { thread, post, solo } = props
  const { pull } = props
  const k = kindInfo(thread)
  const look = props.tabbed ? " has-tabs" : solo ? " is-solo" : ""
  return (
    <section class={`thread-head${look}`}>
      <div class="thread-top">
        <div class="thread-heading">
          <a class="thread-ref muted" href={thread.url} target="_blank" rel="noreferrer">
            {thread.number ? `${thread.repo} #${thread.number}` : thread.repo}
          </a>
          <h1 class="thread-title">{thread.title}</h1>
          <div class="thread-meta row muted">
            {pull?.canMerge && props.canAct ? (
              <MergeMenu thread={thread} autoMerge={pull.autoMerge} repo={pull.repoMerge}>
                {k.icon && <Icon name={k.icon} title={k.label} />}
                {k.stateWord}
              </MergeMenu>
            ) : k.stateWord ? (
              <span class={`state-pill row pill-${k.color}`}>
                {k.icon && <Icon name={k.icon} title={k.label} />}
                {k.stateWord}
              </span>
            ) : (
              <span class={`thread-kind row state-${k.color}`}>
                {k.icon && <Icon name={k.icon} color={k.color} title={k.label} />}
                {k.label}
              </span>
            )}
            {thread.author && (
              <span class="thread-author row">
                <Avatar login={thread.author} />
                {thread.author}
              </span>
            )}
            {thread.createdAt && (
              <time title={fullTime(thread.createdAt)}>
                {dayOf(thread.createdAt) || ago(thread.createdAt)}
              </time>
            )}
          </div>
        </div>
        <Actions thread={thread} canAct={props.canAct} preview={pull?.preview ?? null} />
      </div>
      {props.failedRuns.length > 0 && (
        <p class="ci-failed">
          <span class="ci-cross" aria-hidden="true">
            ✕
          </span>
          <span>
            {"CI failed: "}
            {props.failedRuns.map((r, i) => (
              <Fragment key={r.url}>
                {i > 0 && ", "}
                <a href={r.url} target="_blank" rel="noreferrer">
                  {r.name}
                </a>
              </Fragment>
            ))}
          </span>
        </p>
      )}
      {props.done && (
        <p class="done-callout">
          <Icon name="check" />
          <strong>Done</strong>
          <span class="done-callout-by">{doneBy(props.done)}</span>
          <time class="nowrap" title={fullTime(props.done.at)}>
            {when(props.done.at)}
          </time>
        </p>
      )}
      <div class="thread-body">
        {post && <BodyPreview html={post.bodyHtml} text={post.body} clamp={!solo} />}
      </div>
    </section>
  )
}

/** What the link to a Vercel preview says in each state */
const PREVIEW_LABELS = {
  ready: "Open Vercel preview",
  pending: "Vercel preview is deploying",
  failed: "Vercel deploy failed",
}

/** The thread's actions, with a link to its Vercel preview when it has one.
 *  The link is dim while the preview is deploying and red when the deploy
 *  failed. The actions are icon buttons on a wide screen and word buttons on
 *  a phone, except Copy and the preview link, which are icons at both widths
 *  so that the phone's bar doesn't overflow. Each has its shortcut key in
 *  `data-key`. */
function Actions(props: { thread: ThreadRow; canAct: boolean; preview: Preview | null }) {
  const { thread, canAct, preview } = props
  const act = (act: "done" | "unsubscribe") => () => void commitAction(thread, act, true)
  // True for 1.5 s after a copy, while the button shows a check
  const [copied, setCopied] = useState(false)
  const copiedTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(thread.url)
    } catch {
      return showToast("Couldn't copy the link", { ms: 4000 })
    }
    setCopied(true)
    clearTimeout(copiedTimer.current)
    copiedTimer.current = setTimeout(() => setCopied(false), 1500)
  }
  return (
    <div class="thread-actions row">
      <span class="btn-group row">
        <a
          class="btn btn-external"
          data-key="o"
          href={thread.url}
          target="_blank"
          rel="noreferrer"
          title="Open on GitHub (o)"
          aria-label="Open on GitHub"
        >
          <Icon name="mark-github" />
          <span class="btn-label">GitHub ↗</span>
        </a>
        <button
          type="button"
          class={copied ? "btn btn-copy is-copied" : "btn btn-copy"}
          data-key="y"
          title="Copy GitHub link (y)"
          aria-label={copied ? "Link copied" : "Copy GitHub link"}
          onClick={() => void copy()}
        >
          <Icon key={String(copied)} name={copied ? "check" : "copy"} />
        </button>
      </span>
      {preview && (
        <a
          class={`btn btn-preview is-${preview.state}`}
          data-key="p"
          href={preview.url}
          target="_blank"
          rel="noreferrer"
          title={`${PREVIEW_LABELS[preview.state]} (p)`}
          aria-label={PREVIEW_LABELS[preview.state]}
        >
          <Icon name="triangle" />
        </a>
      )}
      {canAct && (
        <>
          {thread.unsubscribable && (
            <button
              type="button"
              class="btn"
              data-key="u"
              title="Unsubscribe (u)"
              aria-label="Unsubscribe"
              onClick={act("unsubscribe")}
            >
              <Icon name="bell-slash" />
              <span class="btn-label">Unsub</span>
            </button>
          )}
          <button
            type="button"
            class="btn btn-primary"
            data-key="d"
            title="Done (d)"
            aria-label="Done"
            onClick={act("done")}
          >
            <Icon name="check" />
            <span class="btn-label">Done</span>
          </button>
        </>
      )}
    </div>
  )
}
