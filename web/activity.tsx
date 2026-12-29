// Thread activity timeline, review threads, and post body rendering.

import { Fragment } from "preact"
import { useLayoutEffect, useRef, useState } from "preact/hooks"
import { Reactions } from "./reactions.tsx"
import { dayOf, fullTime, Icon, timeOf, when } from "./parts.tsx"
import {
  commitSubject,
  descSubject,
  hunkLines,
  itemLook,
  labelTint,
  oneLineDesc,
  type TimelineUnit,
  type ReviewThread,
  type TimelineEntry,
} from "./timeline.ts"
import type { ThreadComment } from "../src/types.ts"

/** Render timeline rows with review threads under their review and day dividers for older days. */
export function Rows({ units }: { units: TimelineUnit[] }) {
  const rows = units.flatMap((u) =>
    u.kind === "item" ? [u.entry, ...u.threads] : [u.thread],
  )
  const days = rows.map((r) => dayOf(("comments" in r ? r.comments.at(-1)! : r).item.at))
  return (
    <>
      {rows.map((r, i) => (
        // Key review threads by comment count so new replies remount and reveal them.
        <Fragment
          key={
            "comments" in r
              ? `${r.comments[0]!.item.key}:${r.comments.length}`
              : r.item.key || i
          }
        >
          {days[i] && days[i] !== days[i - 1] && (
            <p class="timeline-day row muted">{days[i]}</p>
          )}
          {"comments" in r ? <CommentThread t={r} /> : <Item entry={r} />}
        </Fragment>
      ))}
    </>
  )
}

/** Props rendering GitHub HTML when present, or plain text as a fallback. */
const markdown = (html: string | null | undefined, text: string | null | undefined) =>
  html?.trim()
    ? {
        class: "event-body markdown-body",
        dangerouslySetInnerHTML: { __html: html },
      }
    : { class: "event-body markdown-body", children: <p>{text ?? ""}</p> }

/** Opening post preview, clamped when activity follows unless its full height is at most 1.5x the cutoff. */
export function BodyPreview(props: {
  html: string | null
  text: string | null
  clamp: boolean
}) {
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

export function LatestComment({ comment }: { comment: ThreadComment }) {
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

/** Formatted timestamp: time of day by default, or date and time with `dated`. */
const When = ({ at, dated }: { at: string | null; dated?: boolean }) =>
  at ? (
    <time class="event-when nowrap" title={fullTime(at)}>
      {dated ? when(at) : timeOf(at)}
    </time>
  ) : null

/** Review comment thread with its diff hunk, folding leading seen comments or collapsing to one line when all are seen. */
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
      data-root={root.key}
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
                    n > 1 && `${n} comments`,
                    fresh && `${fresh} new`,
                    last.preview
                      ? `${who}: ${last.preview}`
                      : `${n > 1 ? "last" : "comment"} by ${who}`,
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

/** Single timeline item, or a review-thread reply (with `reply`) showing date instead of verb. */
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
  // Review replies link from their date; other items link from their verb.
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
            {collapsed && e.preview && (
              <span class="event-preview truncate">{e.preview}</span>
            )}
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
          <Reactions of={e} who />
        </div>
      </div>
      {end}
    </article>
  )
}

/** GitHub user avatar, falling back to the login's initial on invalid login or load error. */
export function Avatar({ login }: { login: string | null }) {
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
