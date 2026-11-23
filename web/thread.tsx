// The thread view: header, opening post, and the activity since the user's
// last visit, with seen tracking over the timeline.

import { Fragment, type AnchorHTMLAttributes } from "preact"
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks"
import { api, checked, errorText, httpError } from "./api.ts"
import {
  dayOf,
  fullTime,
  hasText,
  hunkLines,
  itemLook,
  kindInfo,
  oneLineDesc,
  timeline,
  type ReviewThread,
  type TimelineEntry,
  timeOf,
  when,
} from "./logic.ts"
import { Icon, ModePill, Status } from "./parts.tsx"
import { watchSeen } from "./seen.ts"
import {
  backList,
  commitAction,
  findRow,
  gone,
  goToList,
  load,
  loadError,
  noteOpen,
  recordOpen,
  seenQueue,
  view,
} from "./state.ts"
import type { ThreadComment, ThreadContent, ThreadItem, ThreadRow } from "../src/types.ts"

export function ThreadView({ id }: { id: string }) {
  const row = findRow(id)
  // Load the activity again whenever the thread changes
  const key = !view.value
    ? "waiting"
    : row
      ? `${row.id}@${row.updatedAt}@${row.filteredBy?.id ?? ""}`
      : `direct:${id}`
  return <Thread key={key} id={id} row={row} />
}

async function fetchThread(id: string) {
  const res = await api.thread.$get({ query: { id } }, { init: { cache: "no-store" } })
  if (!res.ok) throw await httpError(res)
  return checked((s) => s.ThreadContent, await res.json())
}

/** The thread's content that the server put in the page, if it is there and
 *  parses, taken out so that it is used once */
function pageThread(id: string): ThreadContent | null {
  const block = document.getElementById("thread-content")
  block?.remove()
  if (!block?.textContent) return null
  try {
    const content: ThreadContent = checked(
      (s) => s.ThreadContent,
      JSON.parse(block.textContent),
    )
    return content.id === id ? content : null
  } catch {
    return null
  }
}

function Thread({ id, row }: { id: string; row: ThreadRow | null }) {
  // The thread's content, an error message, or null while it loads
  const [content, setContent] = useState<ThreadContent | string | null>(() =>
    pageThread(id),
  )
  const [attempt, setAttempt] = useState(0)
  const timelineRef = useRef<HTMLElement>(null)
  const data = typeof content === "string" ? null : content

  useEffect(() => {
    if (!view.value) return
    if (row) noteOpen(row.id)
    let live = true
    // Content from the page is handled the same as fetched content
    const loaded = data ? Promise.resolve(data) : fetchThread(id)
    loaded.then(
      (d) => {
        if (!live) return
        noteOpen(d.id)
        setContent(d)
      },
      (e: unknown) => live && setContent(errorText(e)),
    )
    return () => {
      live = false
    }
  }, [attempt])

  useEffect(() => {
    const el = timelineRef.current
    if (data?.items.length && el) return watchSeen(el, data.id, seenQueue)
  }, [data])

  const header = (
    <header class="topbar">
      <button type="button" class="btn btn-back" onClick={() => goToList(true)}>
        {backList(row) === "filtered" ? "← Filtered" : "← Inbox"}
      </button>
      <span class="topbar-spacer"></span>
      <ModePill />
    </header>
  )
  const thread = row ?? data
  document.title = `${(data ?? row)?.title ?? "Loading…"} · Inbox`
  const failed = typeof content === "string" && (
    <Status
      error
      text={`Couldn't load thread: ${content}`}
      retry={() => {
        setContent(null)
        setAttempt(attempt + 1)
      }}
    />
  )
  if (!view.value || !thread) {
    const retry = () => void load().catch(() => {})
    return (
      <>
        {header}
        {!view.value && loadError.value ? (
          <Status error text={loadError.value} retry={retry} />
        ) : (
          failed || <Status text="Loading thread…" />
        )}
      </>
    )
  }

  const items = data?.items ?? []
  const c = data?.comment
  const comment = !items.length && c && hasText(c.bodyHtml, c.body) ? c : null
  const hasBody = hasText(data?.bodyHtml, data?.body)
  const solo = Boolean(data) && !items.length && !comment && hasBody
  const canAct = row ? !gone.value.has(row.id) : Boolean(data?.inbox) && !gone.value.has(id)
  const k = kindInfo(thread)
  // An act refers to the content on screen, or to the row while it loads
  const act = (act: "done" | "unsubscribe") => () =>
    void commitAction(data ?? thread, act, true)

  return (
    <>
      {header}
      <section class={`thread-head${solo ? " is-solo" : ""}`}>
        <div class="thread-meta">
          <span class={`thread-kind state-${k.color}`}>
            {k.icon && <Icon name={k.icon} color={k.color} title={k.label} />}
            {k.label}
          </span>
          <span>{thread.number ? `${thread.repo} #${thread.number}` : thread.repo}</span>
          {thread.author && <span>{`by ${thread.author}`}</span>}
          <time title={fullTime(thread.updatedAt)}>{when(thread.updatedAt)}</time>
          {thread.filteredBy && <span class="rule-badge">{thread.filteredBy.name}</span>}
        </div>
        <h1 class="thread-title">{thread.title}</h1>
        <div class="thread-body" id="thread-body">
          {data && hasBody && (
            <BodyPreview html={data.bodyHtml} text={data.body} clamp={!solo} />
          )}
        </div>
        <div class="thread-actions">
          {canAct && (
            <>
              <button type="button" class="btn btn-primary" onClick={act("done")}>
                Done
              </button>
              <button type="button" class="btn" onClick={act("unsubscribe")}>
                Unsubscribe
              </button>
            </>
          )}
          <GithubLink class="btn btn-external" href={thread.url} thread={id}>
            Open on GitHub ↗
          </GithubLink>
        </div>
      </section>
      <section class="timeline" id="thread-timeline" ref={timelineRef}>
        {failed ||
          (!data ? (
            <Status text="Loading activity…" />
          ) : items.length ? (
            <>
              <p class="timeline-label">New activity</p>
              <Rows items={items} thread={id} />
            </>
          ) : comment ? (
            <LatestComment comment={comment} thread={id} />
          ) : (
            !solo && <Status text="No unseen activity." />
          ))}
      </section>
    </>
  )
}

/** The timeline's rows, each review thread after the review it belongs to,
 *  with the date above the first row of each day more than a day ago */
function Rows({ items, thread }: { items: ThreadItem[]; thread: string }) {
  const rows = timeline(items).flatMap((u) =>
    u.kind === "item" ? [u.entry, ...u.threads] : [u.thread],
  )
  const days = rows.map((r) => dayOf(("comments" in r ? r.comments.at(-1)! : r).item.at))
  return (
    <>
      {rows.map((r, i) => (
        <Fragment key={("comments" in r ? r.comments[0]! : r).item.key || i}>
          {days[i] && days[i] !== days[i - 1] && <p class="timeline-day">{days[i]}</p>}
          {"comments" in r ? (
            <CommentThread t={r} thread={thread} />
          ) : (
            <Item entry={r} thread={thread} />
          )}
        </Fragment>
      ))}
    </>
  )
}

/** A link to GitHub that records the open, including by middle click */
function GithubLink({
  thread,
  item = null,
  ...link
}: AnchorHTMLAttributes<HTMLAnchorElement> & { thread: string; item?: string | null }) {
  const record = (e: MouseEvent) => {
    if (e.type === "click" || e.button === 1) recordOpen(thread, "github", item)
  }
  return (
    <a {...link} target="_blank" rel="noreferrer" onClick={record} onAuxClick={record} />
  )
}

/** Props for an element showing GitHub's rendered Markdown, or else the plain text */
const markdown = (html: string | null | undefined, text: string | null | undefined) =>
  html?.trim()
    ? { class: "event-body markdown-body", dangerouslySetInnerHTML: { __html: html } }
    : { class: "event-body markdown-body", children: <p>{text ?? ""}</p> }

/** The opening post, clamped when activity follows unless it already fits */
function BodyPreview(props: { html: string | null; text: string | null; clamp: boolean }) {
  const [state, setState] = useState(props.clamp ? "clamped" : "full")
  const body = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = body.current
    if (state === "clamped" && el && el.scrollHeight <= el.clientHeight + 4)
      setState("full")
  }, [])
  const open = state === "open"
  return (
    <div class={`body-preview${state === "clamped" ? " is-clamped" : ""}`}>
      <div ref={body} {...markdown(props.html, props.text)} />
      {state !== "full" && (
        <button
          type="button"
          class="body-more"
          aria-expanded={open}
          onClick={() => setState(open ? "clamped" : "open")}
        >
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  )
}

function LatestComment({ comment, thread }: { comment: ThreadComment; thread: string }) {
  return (
    <>
      <p class="timeline-label">Latest comment</p>
      <article class="event-card">
        <div class="event-card-head">
          <span class="event-mark" aria-hidden="true">
            <Avatar login={comment.author} />
          </span>
          <span class="event-desc">
            <span class="event-who">{comment.author || "someone"}</span>
            <span class="event-action">
              {comment.url ? (
                <GithubLink href={comment.url} thread={thread}>
                  commented
                </GithubLink>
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
    <time class="event-when" title={fullTime(at)}>
      {dated ? when(at) : timeOf(at)}
    </time>
  ) : null

/** A review thread: its location and diff once, then its comments, with the
 *  leading seen ones folded, or all of it on one line when nothing is new */
function CommentThread({ t, thread }: { t: ReviewThread; thread: string }) {
  const all = t.folded === t.comments.length
  const [collapsed, setCollapsed] = useState(all)
  const [unfolded, setUnfolded] = useState(all || !t.folded)
  const root = t.comments[0]!.item
  const last = t.comments.at(-1)!.item
  const n = t.comments.length
  return (
    <article class={`event-card review-thread${collapsed ? " is-collapsed" : ""}`}>
      <div class="event-card-head">
        <button
          type="button"
          class="event-card-toggle"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed(!collapsed)}
        >
          <span class="event-mark" aria-hidden="true">
            <Icon name="code-review" color="gray" title="" />
          </span>
          <span class="event-desc">
            <code class="file-ref">
              <bdi>
                {(root.path ?? "code")
                  .split("/")
                  .map((part, i) => [i > 0 && ["/", !collapsed && <wbr />], part])}
                {root.line ? `:${root.line}` : ""}
              </bdi>
            </code>
            {collapsed && (
              <span class="event-action">
                {`${n} comment${n === 1 ? "" : "s"}, last ${last.who || "someone"}`}
              </span>
            )}
          </span>
          {collapsed && <When at={last.at} />}
          <span class="event-chevron" aria-hidden="true"></span>
        </button>
      </div>
      <div class="event-card-content" hidden={collapsed}>
        {root.diffHunk && (
          <pre class="diff-hunk">
            {hunkLines(root.diffHunk).map((l, i) => [
              i > 0 && "\n",
              <span class={l.cls}>{l.text}</span>,
            ])}
          </pre>
        )}
        {!unfolded && (
          <button type="button" class="body-more" onClick={() => setUnfolded(true)}>
            {`${t.folded} earlier comment${t.folded === 1 ? "" : "s"}`}
          </button>
        )}
        {t.comments.map(
          (c, i) =>
            (unfolded || i >= t.folded) && (
              <Item
                key={c.item.key || i}
                entry={i < t.folded ? { ...c, collapsed: false } : c}
                thread={thread}
                reply
              />
            ),
        )}
      </div>
    </article>
  )
}

/** A timeline item, or with `reply` a comment inside a review thread, which
 *  has its date and no verb */
function Item(props: { entry: TimelineEntry; thread: string; reply?: boolean }) {
  const { entry, thread } = props
  const { item: e } = entry
  const [collapsed, setCollapsed] = useState(entry.collapsed)
  const who = <span class="event-who">{e.who || "someone"}</span>
  const bot = e.hiddenBy && (
    <span class="bot-label" title={e.hiddenBy.name || undefined}>
      bot
    </span>
  )
  const when = <When at={e.at} dated={props.reply} />
  const end = entry.tracked && (
    <span class="item-end" data-seen-key={e.key} aria-hidden="true" />
  )
  const look = itemLook(e)
  const flags = ` is-${look.kind}${e.hiddenBy ? " is-bot" : ""}`
  const action = !props.reply && (
    <span class={`event-action${look.tone ? ` state-${look.tone}` : ""}`}>
      {oneLineDesc(e)}
    </span>
  )
  const key = e.key || undefined
  const mark = (
    <span class="event-mark" aria-hidden="true">
      {look.kind === "speech" ? (
        <Avatar login={e.who} />
      ) : (
        <Icon name={look.icon} color={look.tone ?? "gray"} title="" />
      )}
    </span>
  )

  if (!entry.card) {
    return (
      <div class={`event-line${flags}`} data-item-key={key}>
        {mark}
        <span class="event-desc">
          {who}
          {bot}
          {action}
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
            {bot}
            {action}
          </span>
          {!e.url && when}
          <span class="event-chevron" aria-hidden="true"></span>
        </button>
        {e.url && (
          <GithubLink
            class="event-link"
            href={e.url}
            thread={thread}
            item={key}
            title="Open on GitHub"
            aria-label="Open on GitHub"
          >
            {e.at ? when : "↗"}
          </GithubLink>
        )}
      </div>
      <div class="event-card-content" hidden={collapsed}>
        <div {...markdown(e.bodyHtml, e.body)} />
      </div>
      {end}
    </article>
  )
}

/** A GitHub avatar, or the login's first letter when there is no image */
function Avatar({ login }: { login: string | null }) {
  const [failed, setFailed] = useState(false)
  if (!login || failed || !/^[A-Za-z0-9-]+$/.test(login))
    return <span class="avatar">{(login || "?")[0]!.toUpperCase()}</span>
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
