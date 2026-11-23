// The thread view: header, who marked the thread done when it isn't in the
// inbox, opening post, and the thread's activity, with seen tracking over the
// timeline.

import { Fragment } from "preact"
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks"
import { errorText, pageData } from "./api.ts"
import { fetchThread, takeAhead } from "./content.ts"
import {
  dayOf,
  doneBy,
  fullTime,
  Icon,
  kindInfo,
  ModePill,
  Status,
  timeOf,
  when,
} from "./parts.tsx"
import { goToList, list } from "./route.ts"
import { watchSeen } from "./seen.ts"
import { commitAction, gone, load, loadError, seenQueue, view } from "./state.ts"
import { showToast } from "./toast.tsx"
import {
  hasText,
  hunkLines,
  itemLook,
  oneLineDesc,
  permanentImages,
  timeline,
  type ReviewThread,
  type TimelineEntry,
} from "./timeline.ts"
import type {
  Done,
  ThreadComment,
  ThreadContent,
  ThreadItem,
  ThreadRow,
} from "../src/types.ts"

export function ThreadView({ id }: { id: string }) {
  const row = view.value?.rows.find((r) => r.id === id) ?? null
  // Load the activity again whenever the thread changes
  const key = !view.value ? "waiting" : row ? `${row.id}@${row.updatedAt}` : `direct:${id}`
  return <Thread key={key} id={id} row={row} />
}

function Thread({ id, row }: { id: string; row: ThreadRow | null }) {
  // A fetch made before the thread was opened that is still loading
  const pending = useRef<Promise<ThreadContent> | null>(null)
  // The thread's content, an error message, or null while it loads
  const [content, setContent] = useState<ThreadContent | string | null>(() => {
    const page = pageData<ThreadContent>("thread-content", (s) => s.ThreadContent)
    if (page?.id === id) return page
    const ahead = takeAhead(id, row?.updatedAt ?? null)
    pending.current = ahead?.content ?? null
    return ahead?.loaded ?? null
  })
  const timelineRef = useRef<HTMLElement>(null)
  const data = typeof content === "string" ? null : content

  useEffect(() => {
    if (!view.value || content !== null) return
    let current = true
    // A fetch made ahead is waited for once, and a retry fetches again
    const loading = pending.current?.catch(() => fetchThread(id)) ?? fetchThread(id)
    pending.current = null
    loading.then(
      (d) => current && setContent(d),
      (e: unknown) => current && setContent(errorText(e)),
    )
    return () => {
      current = false
    }
  }, [content])

  useEffect(() => {
    const el = timelineRef.current
    if (data?.items.length && el) return watchSeen(el, data.id, seenQueue)
  }, [data])

  // The content once it loads, and the row until then
  const thread = data ?? row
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
    <Status
      error
      text={`Couldn't load thread: ${content}`}
      retry={() => setContent(null)}
    />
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
        canAct={canAct}
        done={data?.done}
      />
      <section class="timeline" ref={timelineRef}>
        {failed ||
          (!data ? (
            <Status text="Loading activity…" />
          ) : items.length ? (
            <>
              <p class="timeline-label">
                {items.some((e) => !e.seen) ? "New activity" : "Activity"}
              </p>
              <Rows items={items} />
            </>
          ) : comment ? (
            <LatestComment comment={comment} />
          ) : (
            !solo && <Status text="No activity." />
          ))}
      </section>
    </>
  )
}

/** The thread's kind and title with its actions beside them, who marked it
 *  done when it isn't in the inbox, and its opening post */
function Head(props: {
  thread: ThreadRow
  post: ThreadContent | null
  solo: boolean
  canAct: boolean
  done?: Done | null
}) {
  const { thread, post, solo } = props
  const k = kindInfo(thread)
  return (
    <section class={`thread-head${solo ? " is-solo" : ""}`}>
      <div class="thread-top">
        <div class="thread-heading">
          <div class="thread-meta row muted">
            <span class={`thread-kind row state-${k.color}`}>
              {k.icon && <Icon name={k.icon} color={k.color} title={k.label} />}
              {k.label}
            </span>
            <a class="thread-ref" href={thread.url} target="_blank" rel="noreferrer">
              {thread.number ? `${thread.repo} #${thread.number}` : thread.repo}
            </a>
            {thread.author && <span>{`by ${thread.author}`}</span>}
            <time title={fullTime(thread.updatedAt)}>{when(thread.updatedAt)}</time>
          </div>
          <h1 class="thread-title">{thread.title}</h1>
        </div>
        <Actions thread={thread} canAct={props.canAct} />
      </div>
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

/** The thread's actions, as icons on a wide screen and words on a phone, apart
 *  from Copy, which is always an icon. Each has its shortcut key in `data-key`. */
function Actions({ thread, canAct }: { thread: ThreadRow; canAct: boolean }) {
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
          <Icon name="link-external" />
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
      {canAct && (
        <>
          {thread.kind !== "Release" && (
            <button
              type="button"
              class="btn"
              data-key="u"
              title="Unsubscribe"
              aria-label="Unsubscribe"
              onClick={act("unsubscribe")}
            >
              <Icon name="bell-slash" />
              <span class="btn-label">Unsubscribe</span>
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
        dangerouslySetInnerHTML: { __html: permanentImages(html) },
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
 *  leading seen ones folded, or all of it on one line when nothing is new or
 *  it is resolved. The line counts the new comments. */
function CommentThread({ t }: { t: ReviewThread }) {
  const all = t.folded === t.comments.length
  const [collapsed, setCollapsed] = useState(all || t.resolved)
  const [unfolded, setUnfolded] = useState(all || !t.folded)
  const root = t.comments[0]!.item
  const last = t.comments.at(-1)!.item
  const n = t.comments.length
  const fresh = t.comments.filter((c) => !c.item.seen).length
  const who = last.who || "someone"
  return (
    <article class={`event-card review-thread${collapsed ? " is-collapsed" : ""}`}>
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
              <span class="event-action truncate">
                {[
                  t.resolved && "Resolved",
                  n === 1 ? `1 comment by ${who}` : `${n} comments, last ${who}`,
                  fresh && `${fresh} new`,
                ]
                  .filter(Boolean)
                  .join(" · ")}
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
  const action = !props.reply && (
    <span
      class={`event-action${look.tone ? ` state-${look.tone}` : ""}${verbLink ? " is-link" : ""}`}
    >
      {oneLineDesc(e)}
    </span>
  )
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
            {action}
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
        </div>
      </div>
      {end}
    </article>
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
