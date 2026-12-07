// The thread view: header, a pull request's failed workflow runs, who marked
// the thread done when it isn't in the inbox, opening post, and the thread's activity, with seen tracking over the
// timeline. A pull request's page has its activity and its changed files
// under two tabs. j and k bring up a card with the thread before or after
// this one in the list.

import { useSignal, type Signal } from "@preact/signals"
import { Fragment, type ComponentChildren, type Ref } from "preact"
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks"
import { errorText } from "./api.ts"
import { fetchAhead, fetchFiles, useThreadContent } from "./content.ts"
import { plainClick } from "./gesture.ts"
import { MergeMenu } from "./merge.tsx"
import {
  ago,
  dayOf,
  doneBy,
  FailedMark,
  fullTime,
  Icon,
  kindInfo,
  ModePill,
  RowSummary,
  Status,
  timeOf,
  when,
} from "./parts.tsx"
import {
  goToList,
  list,
  showTab,
  tabbed,
  threadPath,
  threadTab,
  type Tab,
} from "./route.ts"
import { watchSeen } from "./seen.ts"
import {
  closePeek,
  holdPeek,
  commitAction,
  type Direction,
  gone,
  load,
  loadError,
  neighbors,
  peek,
  peekExpired,
  seenQueue,
  step,
  view,
} from "./state.ts"
import { showToast } from "./toast.tsx"
import {
  fileLabel,
  fileThreads,
  hasText,
  hunkLines,
  itemLook,
  labelTint,
  commitSubject,
  descSubject,
  oneLineDesc,
  reactionChips,
  seenOnOpen,
  timeline,
  type ReviewThread,
  type TimelineEntry,
} from "./timeline.ts"
import type {
  ChangedFile,
  Done,
  DoneRow,
  FailedRun,
  InboxRow,
  MergeMethod,
  PullFiles,
  ThreadComment,
  Preview,
  ThreadContent,
  ThreadItem,
  ThreadRow,
  ThreadSize,
} from "../src/types.ts"

export function ThreadView({ id }: { id: number }) {
  const row = view.value?.rows.find((r) => r.id === id) ?? null
  // Load the activity again whenever the thread changes
  const key = !view.value ? "waiting" : row ? `${row.id}@${row.arrived}` : `direct:${id}`
  return (
    <>
      <Thread key={key} id={id} row={row} />
      {/* Outside Thread, so that they stay put while j and k move between threads */}
      <Peek />
      <Strip />
    </>
  )
}

/** What the neighbor in direction `by` is: its row, or at an end of the
 *  list, words that say so */
function neighbor(by: Direction) {
  const n = neighbors.value
  const row = n && (by > 0 ? n.next : n.prev)
  const end = `${by > 0 ? "Last" : "First"} in ${list.value === "inbox" ? "the inbox" : "Done"}`
  return { row, end }
}

/** A link to the neighbor in direction `by` that moves to it */
function ToNeighbor(props: {
  row: InboxRow | DoneRow
  by: Direction
  class: string
  children: ComponentChildren
}) {
  return (
    <a
      class={props.class}
      href={threadPath(props.row.id)}
      onPointerEnter={() => void fetchAhead(props.row)}
      onClick={(e) => {
        if (!plainClick(e)) return
        e.preventDefault()
        step(props.by)
      }}
    >
      {props.children}
    </a>
  )
}

/** At phone width, the threads before and after the open one in its list,
 *  each a line that goes to it. They are at the end of the page, or at the
 *  bottom of the window when the page is shorter. */
function Strip() {
  if (!neighbors.value) return null
  return (
    <nav class="strip" aria-label="Threads before and after">
      {([-1, 1] as const).map((by) => {
        const { row, end } = neighbor(by)
        const chevron = <Icon name={by > 0 ? "chevron-down" : "chevron-up"} />
        if (!row) {
          return (
            <div key={by} class="strip-line row muted">
              {chevron}
              {end}
            </div>
          )
        }
        const k = kindInfo(row)
        return (
          <ToNeighbor key={by} row={row} by={by} class="strip-line row">
            {chevron}
            {k.icon && <Icon name={k.icon} color={k.color} title={k.label} />}
            {row.failedRuns.length > 0 && <FailedMark row={row} />}
            {"unseen" in row && row.unseen && (
              <span class="row-unseen shrink-0" role="img" aria-label="Unseen activity" />
            )}
            <span class="strip-title truncate">{row.title}</span>
          </ToNeighbor>
        )
      })}
    </nav>
  )
}

/** A card at the bottom of the window with the thread that j or k goes to
 *  next, as its row in the list has it. Cards swap as in a stack: after j
 *  the old one steps back and the new one comes up over it, and after k the
 *  reverse. At an end of the list it is a short notice. A
 *  scroll or a click anywhere else closes it, and it stays up while the
 *  pointer is over it. */
function Peek() {
  // The direction last shown, which the card keeps while it fades out
  const last = useRef<Direction | null>(null)
  const [, redraw] = useState(0)
  const dock = useRef<HTMLDivElement>(null)
  const shown = useRef<PeekCard | null>(null)
  const replaced = useRef<PeekCard | null>(null)
  useEffect(() => {
    const outside = (e: Event) =>
      !(e.target instanceof Node && dock.current?.contains(e.target)) && closePeek()
    addEventListener("wheel", closePeek, { passive: true })
    addEventListener("touchmove", closePeek, { passive: true })
    document.addEventListener("pointerdown", outside)
    return () => {
      removeEventListener("wheel", closePeek)
      removeEventListener("touchmove", closePeek)
      document.removeEventListener("pointerdown", outside)
    }
  }, [])
  if (peek.value) last.current = peek.value
  if (!neighbors.value) last.current = null
  const by = last.current
  if (!by) {
    shown.current = replaced.current = null
    return null
  }
  const now: PeekCard = { by, row: neighbor(by).row ?? null, swap: false }
  // A card keeps how it came in, so that its animation doesn't start again
  if (shown.current)
    now.swap = keyOf(shown.current) === keyOf(now) ? shown.current.swap : true
  // The card that this one takes the place of leaves as this one comes in
  if (shown.current && keyOf(shown.current) !== keyOf(now)) replaced.current = shown.current
  if (replaced.current && keyOf(replaced.current) === keyOf(now)) replaced.current = null
  shown.current = now
  const leaving = peek.value
    ? ""
    : peekExpired.value
      ? " is-leaving is-expired"
      : " is-leaving"
  const draw = (c: PeekCard, live: boolean) => (
    <aside
      key={keyOf(c)}
      class={`peek${by < 0 ? " is-backward" : ""}${c.swap ? " is-swap" : ""}${c.row ? "" : " is-end"}${live ? leaving : " is-leaving is-replaced"}`}
      aria-label={c.by > 0 ? "Next thread" : "Previous thread"}
      aria-hidden={!live}
      onAnimationEnd={(e) => {
        if (live && e.animationName !== "peek-out") return
        if (live) last.current = null
        else replaced.current = null
        redraw((n) => n + 1)
      }}
    >
      {c.row ? (
        <ToNeighbor row={c.row} by={c.by} class="peek-row">
          <RowSummary row={c.row} />
        </ToNeighbor>
      ) : (
        <p class="peek-end">Already at {c.by > 0 ? "last" : "first"} item</p>
      )}
    </aside>
  )
  return (
    <div
      ref={dock}
      class="peek-dock"
      onPointerEnter={() => holdPeek(true)}
      onPointerLeave={() => holdPeek(false)}
    >
      {replaced.current && draw(replaced.current, false)}
      {draw(now, true)}
    </div>
  )
}

interface PeekCard {
  by: Direction
  row: InboxRow | DoneRow | null
  /** Whether it came in place of another card */
  swap: boolean
}

/** A key for each thread a card shows, so that each is a new element */
const keyOf = (c: PeekCard) => `${c.by}:${c.row?.id ?? "end"}`

function Thread({ id, row }: { id: number; row: ThreadRow | null }) {
  // Nothing is fetched before the inbox view arrives, since ThreadView then
  // mounts Thread again under a new key
  const [content, reload] = useThreadContent(id, row?.arrived ?? null, !view.value)
  const timelineRef = useRef<HTMLElement>(null)
  const tabsRef = useRef<HTMLElement>(null)
  /** A file whose first review thread to show once Activity is on screen */
  const jumpTo = useRef<string | null>(null)
  const data = typeof content === "string" ? null : content
  /** The keys of the items seen on this visit, which clear the Activity tab's
   *  dot and the files' badges. Which items are folded stays as it was when
   *  the content loaded. */
  const seenNow = useSignal<ReadonlySet<string>>(new Set())

  // Once the content is on screen, report the thread open along with the
  // items that count as seen on open, then report each card as it is seen.
  // On leaving, send any pending reports at once, so the inbox is current
  // when it shows.
  useEffect(() => {
    const el = timelineRef.current
    if (!data) return
    const opened = seenOnOpen(data.items)
    seenQueue.add(data, opened)
    seenNow.value = new Set([...seenNow.value, ...opened])
    const onSeen = (key: string) => (seenNow.value = new Set([...seenNow.value, key]))
    const stop = data.items.length && el ? watchSeen(el, data, seenQueue, onSeen) : null
    return () => {
      stop?.()
      seenQueue.flush(true)
    }
  }, [data])

  // The content once it loads, and the row until then
  const thread = data ?? row
  const pull = thread?.kind === "PullRequest"
  const tab = pull ? threadTab.value : "activity"
  // Before the page paints, so that a key pressed as soon as it shows works
  useLayoutEffect(() => {
    tabbed.value = pull
    return () => void (tabbed.value = false)
  }, [pull])

  // Another tab keeps the tabs on screen. Activity from a file's badge shows
  // the file's first review thread.
  const shownTab = useRef(tab)
  useLayoutEffect(() => {
    if (tab === shownTab.current) return
    shownTab.current = tab
    const path = jumpTo.current
    jumpTo.current = null
    const target =
      path &&
      timelineRef.current?.querySelector(`.review-thread[data-path="${CSS.escape(path)}"]`)
    const tabs = tabsRef.current
    if (target) {
      target.scrollIntoView({ block: "center" })
      target.classList.remove("is-target")
      void target.getBoundingClientRect()
      target.classList.add("is-target")
    } else if (tabs && tabs.getBoundingClientRect().top < 0) tabs.scrollIntoView()
  })
  const canAct = (row !== null || Boolean(data?.inbox)) && !gone.value.has(id)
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

  const items = data?.items ?? []
  const unseen = items.some((e) => !e.seen)
  const c = data?.comment
  const comment = !items.length && c && hasText(c.bodyHtml, c.body) ? c : null
  const hasBody = hasText(data?.bodyHtml, data?.body)
  const solo = Boolean(data) && !items.length && !comment && hasBody

  return (
    <>
      {header}
      <Head
        thread={thread}
        post={hasBody ? data : null}
        solo={solo}
        tabbed={pull}
        canAct={canAct}
        done={data?.done}
        failedRuns={(row ?? thread).failedRuns}
        preview={data?.preview ?? null}
        canMerge={data?.canMerge ?? false}
        autoMerge={data?.autoMerge ?? false}
        mergeMethods={data?.mergeMethods ?? null}
        autoMergeAllowed={data?.autoMergeAllowed ?? null}
      />
      {pull && (
        <Tabs
          navRef={tabsRef}
          id={id}
          tab={tab}
          items={items}
          seenNow={seenNow}
          count={thread.size?.files ?? null}
          size={thread.size}
        />
      )}
      {failed || (
        <>
          <section
            class={pull ? "timeline is-tabbed" : "timeline"}
            ref={timelineRef}
            hidden={tab !== "activity"}
          >
            {!data ? (
              <Status text="Loading activity…" />
            ) : items.length ? (
              <>
                {!pull && (
                  <p class="timeline-label">{unseen ? "New activity" : "Activity"}</p>
                )}
                <Rows items={items} />
              </>
            ) : comment ? (
              <LatestComment comment={comment} />
            ) : (
              (pull || !solo) && <Status text="No activity." />
            )}
          </section>
          {pull && (
            <section class="file-panel" hidden={tab !== "files"}>
              {!data ? (
                <Status text="Loading files…" />
              ) : (
                <Files
                  id={id}
                  url={thread.url}
                  files={data.files}
                  items={items}
                  seenNow={seenNow}
                  onJump={(path) => {
                    jumpTo.current = path
                    showTab("activity")
                  }}
                />
              )}
            </section>
          )}
        </>
      )}
    </>
  )
}

/** The Activity and Files tabs of a pull request's page, each a link to its
 *  own address, and the size of the pull request at their right */
function Tabs(props: {
  navRef: Ref<HTMLElement>
  id: number
  tab: Tab
  items: ThreadItem[]
  seenNow: Signal<ReadonlySet<string>>
  count: number | null
  size: ThreadSize | null
}) {
  const seen = props.seenNow.value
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

/** Lines added and removed, as `+12 −3` */
const Lines = (props: { class: string; additions: number; deletions: number }) => (
  <span class={`lines ${props.class}`}>
    <span class="lines-added">{`+${props.additions}`}</span>
    <span class="lines-removed">{`−${props.deletions}`}</span>
  </span>
)

/** How many files the Files tab lists before "Show all" */
const FILES_FIRST = 30

/** A pull request's changed files, each a link to it in the diff on GitHub,
 *  with a badge for its review threads that goes to the first one. Files
 *  that failed to load have a retry, which fetches them again. */
function Files(props: {
  id: number
  url: string
  files: PullFiles | null
  items: ThreadItem[]
  seenNow: Signal<ReadonlySet<string>>
  onJump: (path: string) => void
}) {
  const [all, setAll] = useState(false)
  // Null while a retry loads
  const [loaded, setLoaded] = useState(props.files)
  if (!loaded) return <Status text="Loading files…" />
  if ("error" in loaded) {
    const retry = () => {
      setLoaded(null)
      fetchFiles(props.id).then(setLoaded, (e: unknown) =>
        setLoaded({ error: errorText(e) }),
      )
    }
    return <Status error text={`Couldn't load the files: ${loaded.error}`} retry={retry} />
  }
  const files = loaded.list
  if (!files) {
    return (
      <p class="files-none muted">
        {"GitHub gives no list of this pull request's files. "}
        <a href={`${props.url}/files`} target="_blank" rel="noreferrer">
          See them on GitHub ↗
        </a>
      </p>
    )
  }
  if (!files.length) return <Status text="No files changed." />
  const threads = fileThreads(props.items, props.seenNow.value)
  const shown = all ? files : files.slice(0, FILES_FIRST)
  return (
    <div class="file-list">
      {shown.map((f) => {
        const { dir, name } = fileLabel(f)
        const t = threads.get(f.path)
        return (
          <div key={f.path} class="file-row">
            <a class="file-link" href={f.url} target="_blank" rel="noreferrer">
              <FileStatus status={f.status} />
              <code class="file-path truncate">
                <bdi>
                  {dir}
                  <b>{name}</b>
                </bdi>
              </code>
              <Lines class="file-lines" additions={f.additions} deletions={f.deletions} />
            </a>
            {t && (
              <button
                type="button"
                class={t.unseen ? "file-threads row is-unseen" : "file-threads row"}
                title={`Go to the review thread${t.count === 1 ? "" : "s"}`}
                aria-label={`${t.count} review thread${t.count === 1 ? "" : "s"}${t.unseen ? ", new" : ""}`}
                onClick={() => props.onJump(f.path)}
              >
                <Icon name="comment" />
                {t.count}
              </button>
            )}
          </div>
        )
      })}
      {shown.length < files.length && (
        <button type="button" class="files-more muted" onClick={() => setAll(true)}>
          {`Show all ${files.length} files`}
        </button>
      )}
    </div>
  )
}

const STATUS_ICONS = {
  added: { name: "diff-added", color: "open" },
  removed: { name: "diff-removed", color: "closed" },
  modified: { name: "diff-modified", color: "gray" },
  renamed: { name: "diff-renamed", color: "gray" },
} as const

/** A square that says whether a file was added, removed, modified, or renamed */
const FileStatus = ({ status }: { status: ChangedFile["status"] }) => (
  <span class="file-status row">
    <Icon {...STATUS_ICONS[status]} title={status} />
  </span>
)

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
  preview: Preview | null
  canMerge: boolean
  autoMerge: boolean
  mergeMethods: MergeMethod[] | null
  autoMergeAllowed: boolean | null
}) {
  const { thread, post, solo } = props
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
            {props.canMerge && props.canAct ? (
              <MergeMenu
                thread={thread}
                autoMerge={props.autoMerge}
                mergeMethods={props.mergeMethods}
                autoMergeAllowed={props.autoMergeAllowed}
              >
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
        <Actions thread={thread} canAct={props.canAct} preview={props.preview} />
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
          title="Open on GitHub"
        >
          <Icon name="mark-github" />
          <span class="btn-label">GitHub ↗</span>
        </a>
        <button
          type="button"
          class={copied ? "btn btn-copy is-copied" : "btn btn-copy"}
          data-key="y"
          title="Copy GitHub link"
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
          title={PREVIEW_LABELS[preview.state]}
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
              title="Unsubscribe"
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
            title="Done"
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

/** The timeline's rows, each review thread after the review it belongs to,
 *  with the date above the first row of each day more than a day ago */
function Rows({ items }: { items: ThreadItem[] }) {
  const rows = timeline(items).flatMap((u) =>
    u.kind === "item" ? [u.entry, ...u.threads] : [u.thread],
  )
  const days = rows.map((r) => dayOf(("comments" in r ? r.comments.at(-1)! : r).item.at))
  return (
    <>
      {rows.map((r, i) => (
        <Fragment key={("comments" in r ? r.comments[0]! : r).item.key || i}>
          {days[i] && days[i] !== days[i - 1] && (
            <p class="timeline-day row muted">{days[i]}</p>
          )}
          {"comments" in r ? <CommentThread t={r} /> : <Item entry={r} />}
        </Fragment>
      ))}
    </>
  )
}

/** Props for an element showing GitHub's rendered Markdown, or else the plain text */
const markdown = (html: string | null | undefined, text: string | null | undefined) =>
  html?.trim()
    ? {
        class: "event-body markdown-body",
        dangerouslySetInnerHTML: { __html: html },
      }
    : { class: "event-body markdown-body", children: <p>{text ?? ""}</p> }

/** The opening post, clamped when activity follows unless its full height is
 *  at most 1.5 times the cutoff */
function BodyPreview(props: { html: string | null; text: string | null; clamp: boolean }) {
  const [state, setState] = useState(props.clamp ? "clamped" : "full")
  const body = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = body.current
    if (state === "clamped" && el && el.scrollHeight <= el.clientHeight * 1.5)
      setState("full")
  }, [])
  const open = state === "open"
  return (
    <div class={`body-preview${state === "clamped" ? " is-clamped" : ""}`}>
      <div ref={body} {...markdown(props.html, props.text)} />
      {state !== "full" && (
        <button
          type="button"
          class="body-more muted"
          aria-expanded={open}
          onClick={() => setState(open ? "clamped" : "open")}
        >
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  )
}

function LatestComment({ comment }: { comment: ThreadComment }) {
  return (
    <>
      <p class="timeline-label">Latest comment</p>
      <article class="event-card">
        <div class="event-card-head">
          <span class="event-mark row" aria-hidden="true">
            <Avatar login={comment.author} />
          </span>
          <span class="event-desc">
            <span class="event-who">{comment.author || "someone"}</span>
            <span class="event-action">
              {comment.url ? (
                <a href={comment.url} target="_blank" rel="noreferrer">
                  commented
                </a>
              ) : (
                "commented"
              )}
            </span>
          </span>
        </div>
        <div {...markdown(comment.bodyHtml, comment.body)} />
      </article>
    </>
  )
}

/** A row's time: the time of day under the timeline's date, or with `dated`
 *  the date as well */
const When = ({ at, dated }: { at: string | null; dated?: boolean }) =>
  at ? (
    <time class="event-when nowrap" title={fullTime(at)}>
      {dated ? when(at) : timeOf(at)}
    </time>
  ) : null

/** A review thread: its location and diff once, then its comments, with the
 *  leading seen ones folded, or all of it on one line when nothing is new.
 *  The line says when the thread is resolved and counts the new comments. */
function CommentThread({ t }: { t: ReviewThread }) {
  const all = t.folded === t.comments.length
  const [collapsed, setCollapsed] = useState(all)
  const [unfolded, setUnfolded] = useState(all || !t.folded)
  const root = t.comments[0]!.item
  const last = t.comments.at(-1)!.item
  const n = t.comments.length
  const fresh = t.comments.filter((c) => !c.item.seen).length
  const who = last.who || "someone"
  return (
    <article
      class={`event-card review-thread${collapsed ? " is-collapsed" : ""}`}
      data-path={root.path}
    >
      <div class="event-card-head">
        <button
          type="button"
          class="event-card-toggle"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed(!collapsed)}
        >
          <span class="event-mark row" aria-hidden="true">
            <Icon name="code-review" color="gray" />
          </span>
          <span class="event-desc">
            <code class="file-ref truncate">
              <bdi>
                {root.path ?? "code"}
                {root.line ? `:${root.line}` : ""}
              </bdi>
            </code>
            <span class="event-summary">
              <span class="row">
                <span class="event-action truncate">
                  {[
                    t.resolved && "Resolved",
                    n === 1 ? `1 comment by ${who}` : `${n} comments, last ${who}`,
                    fresh && `${fresh} new`,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                <Reactions of={last} />
              </span>
            </span>
          </span>
          <When at={last.at} />
          <span class="event-chevron row" aria-hidden="true"></span>
        </button>
      </div>
      <div class="event-card-content">
        <div>
          {root.diffHunk && (
            <pre class="diff-hunk">
              {hunkLines(root.diffHunk).map((l, i) => [
                i > 0 && "\n",
                <span class={l.cls}>{l.text}</span>,
              ])}
            </pre>
          )}
          {!unfolded && (
            <button type="button" class="body-more muted" onClick={() => setUnfolded(true)}>
              {`${t.folded} earlier comment${t.folded === 1 ? "" : "s"}`}
            </button>
          )}
          {t.comments.map(
            (c, i) =>
              (unfolded || i >= t.folded) && (
                <Item
                  key={c.item.key || i}
                  entry={i < t.folded ? { ...c, collapsed: false } : c}
                  reply
                />
              ),
          )}
        </div>
      </div>
    </article>
  )
}

/** A timeline item, or with `reply` a comment inside a review thread, which
 *  has its date and no verb */
function Item(props: { entry: TimelineEntry; reply?: boolean }) {
  const { entry } = props
  const { item: e } = entry
  const [collapsed, setCollapsed] = useState(entry.collapsed)
  const who = <span class="event-who">{e.who || "someone"}</span>
  const when = <When at={e.at} dated={props.reply} />
  const end = entry.tracked && (
    <span class="item-end" data-seen-key={e.key} aria-hidden="true" />
  )
  const look = itemLook(e)
  const flags = ` is-${look.kind}`
  // A comment in a review thread links from its date, and anything else from
  // its verb
  const verbLink = !props.reply && !!e.url
  const actionClass = `event-action${look.tone ? ` state-${look.tone}` : ""}${verbLink ? " is-link" : ""}`
  const action = !props.reply && <span class={actionClass}>{oneLineDesc(e)}</span>
  const subject = commitSubject(e)
  const key = e.key || undefined
  const mark = (
    <span class="event-mark row" aria-hidden="true">
      {look.kind === "speech" ? (
        <Avatar login={e.who} />
      ) : (
        <Icon name={look.icon} color={look.tone ?? "gray"} />
      )}
    </span>
  )

  if (!entry.card) {
    return (
      <div class={`event-line${flags}`} data-item-key={key}>
        {mark}
        <span class="event-desc">
          {who}
          {verbLink ? (
            <a
              class={actionClass}
              href={e.url!}
              target="_blank"
              rel="noreferrer"
              title="Open on GitHub"
            >
              {oneLineDesc(e)}
            </a>
          ) : (
            action
          )}
          {descSubject(e) && (
            <>
              {" "}
              <span
                class={`event-subject is-${look.icon}`}
                style={labelTint(e) && `--label: ${labelTint(e)}`}
              >
                {descSubject(e)}
              </span>
            </>
          )}
          {subject && `: ${subject}`}
        </span>
        {when}
        {end}
      </div>
    )
  }
  return (
    <article
      class={`event-card${flags}${collapsed ? " is-collapsed" : ""}`}
      data-item-key={key}
    >
      <div class="event-card-head">
        <button
          type="button"
          class="event-card-toggle"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed(!collapsed)}
        >
          {mark}
          <span class="event-desc">
            {who}
            {action}
            {collapsed && <Reactions of={e} />}
          </span>
          {(!e.url || verbLink) && when}
          <span class="event-chevron row" aria-hidden="true"></span>
        </button>
        {verbLink && (
          <span class="event-desc event-over">
            {who}
            <a
              class="event-action"
              href={e.url!}
              target="_blank"
              rel="noreferrer"
              title="Open on GitHub"
              aria-label="Open on GitHub"
            >
              {oneLineDesc(e)}
            </a>
          </span>
        )}
        {e.url && !verbLink && (
          <a
            class="event-link muted"
            href={e.url}
            target="_blank"
            rel="noreferrer"
            title="Open on GitHub"
            aria-label="Open on GitHub"
          >
            {e.at ? when : "↗"}
          </a>
        )}
      </div>
      <div class="event-card-content">
        <div>
          <div {...markdown(e.bodyHtml, e.body)} />
          <Reactions of={e} />
        </div>
      </div>
      {end}
    </article>
  )
}

/** A comment's reactions, each as its emoji and count, or nothing when it
 *  has none */
function Reactions({ of }: { of: ThreadItem }) {
  const { chips, label } = reactionChips(of.reactions)
  if (!chips.length) return null
  return (
    <span class="reactions" role="img" aria-label={label}>
      {chips.map((c) => (
        <span key={c.name} class="reaction">
          <span class="reaction-emoji">{c.emoji}</span>
          {c.count}
        </span>
      ))}
    </span>
  )
}

/** A GitHub avatar, or the login's first letter when there is no image */
function Avatar({ login }: { login: string | null }) {
  const [failed, setFailed] = useState(false)
  if (!login || failed || !/^[A-Za-z0-9-]+$/.test(login))
    return <span class="avatar row muted">{(login || "?")[0]!.toUpperCase()}</span>
  return (
    <img
      class="avatar"
      src={`https://github.com/${login}.png?size=48`}
      alt=""
      width={24}
      height={24}
      loading="lazy"
      onError={() => setFailed(true)}
    />
  )
}
