// Single-line text previews and inbox row activity summaries.

import { match } from "ts-pattern"
import {
  UNNOTIFIED_EVENTS,
  hasTextToRead,
  type RowNews,
  type ThreadComment,
  type ThreadItem,
} from "./types.ts"

/** Upper bound for single-line previews (exceeds any display width). */
const PREVIEW_CHARS = 200

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
}

const decoded = (text: string) =>
  text.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (all, dec, hex, name) =>
    name
      ? (ENTITIES[name] ?? all)
      : String.fromCodePoint(Math.min(dec ? Number(dec) : parseInt(hex, 16), 0x10ffff)),
  )

/** Inline HTML tags stripped without adding spaces; all other tags act as word separators. */
const INLINE_TAG =
  /^<\/?(?:a|b|code|del|em|g-emoji|i|ins|kbd|mark|s|span|strong|sub|sup|tt)[\s>]/i

/** Extract a single-line preview from rendered HTML (falling back to Markdown).
 *  Skips blockquotes unless the post contains nothing else. */
export function previewText(e: { body?: string | null; bodyHtml?: string | null }): string {
  const line = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, PREVIEW_CHARS)
  if (!e.bodyHtml?.trim()) return line(e.body ?? "")
  let all = ""
  let unquoted = ""
  let quotes = 0
  for (const part of e.bodyHtml.split(/(<(?:"[^"]*"|[^">])*>)/)) {
    const tag = part.startsWith("<")
    if (tag && /^<blockquote\b/i.test(part)) quotes++
    if (tag && /^<\/blockquote\b/i.test(part)) quotes--
    const text = !tag ? decoded(part) : INLINE_TAG.test(part) ? "" : " "
    all += text
    if (!quotes) unquoted += text
  }
  return line(unquoted) || line(all)
}

/** True for terminal or decision events (merges, closes, approvals, etc.). */
const isDecision = (e: ThreadItem) =>
  match(e.event)
    .with("merged", "closed", "reopened", "ready_for_review", () => true)
    .with("reviewed", () => /^(approved|changes_requested)$/i.test(e.state ?? ""))
    .otherwise(() => false)

/** Pick the headline news item for an inbox row from external items since the last clear.
 *  Returns failed runs immediately when present; otherwise prefers unseen activity (falling
 *  back to all items if everything is seen) in priority order: direct address or mention,
 *  human comment/review/decision, opening post (outranking its author's follow-up comments
 *  until first visit), other activity (pushes, bots), then fallback `comment`. Ignores
 *  label and milestone changes and groups a review with its inline comments. */
export function rowNews(t: {
  items: readonly ThreadItem[]
  login: string
  opened:
    | (Pick<ThreadComment, "author" | "body" | "bodyHtml"> &
        Pick<ThreadItem, "seen" | "mentionsYou">)
    | null
  mentioned: { seen: boolean } | null
  failed: readonly string[]
  comment: ThreadComment | null
}): RowNews | null {
  const notified = t.items.filter((e) => !UNNOTIFIED_EVENTS.has(e.event))
  const unseen = notified.filter((e) => !e.seen)
  const unread =
    unseen.length > 0 || t.opened?.seen === false || t.mentioned?.seen === false
  const from = unread ? unseen : notified
  const opened = unread && t.opened?.seen ? null : t.opened
  const mention = unread && t.mentioned?.seen ? null : t.mentioned
  const toUser = (e: ThreadItem) =>
    e.mentionsYou || (e.event === "assigned" && e.assignee === t.login)
  const rank = (e: ThreadItem) => {
    if (toUser(e)) return 2
    if (e.who?.endsWith("[bot]")) return 0
    const byOpener = opened && !opened.seen && e.who === opened.author
    return isDecision(e) || (hasTextToRead(e) && !byOpener) ? 1 : 0
  }
  const newest = (r: number) => from.findLast((e) => rank(e) === r)
  const pieceOf = (e: ThreadItem) => e.review ?? e.key

  const pieces = new Set(unseen.filter((e) => rank(e) > 0).map(pieceOf))

  const plain = { mentionsYou: false, text: "", more: 0 }
  if (t.failed.length)
    return { ...plain, event: "failed", who: t.failed.join(", "), more: pieces.size }
  const direct = newest(2)
  const matters = direct ?? newest(1)
  // GitHub can report a new mention in an edit without saying who made it.
  if (!direct && mention && !opened?.mentionsYou)
    return { ...plain, event: "mentioned", who: null, mentionsYou: true, more: pieces.size }
  if (opened && (!matters || (!direct && opened.mentionsYou)))
    return {
      event: "opened",
      who: opened.author,
      text: previewText(opened),
      mentionsYou: opened.mentionsYou,
      more: pieces.size,
    }
  const found = matters ?? from.at(-1)
  if (!found)
    return (
      t.comment && {
        ...plain,
        event: "commented",
        who: t.comment.author,
        text: previewText(t.comment),
      }
    )
  // Show the parent review instead of an inline comment when they rank equally.
  const e = from.find((r) => r.key === found.review && rank(r) === rank(found)) ?? found
  pieces.delete(pieceOf(e))
  return {
    event: e.event,
    who: e.who,
    ...(e.state && { state: e.state }),
    ...(e.requested && { requested: e.requested }),
    ...(e.assignee && { assignee: e.assignee }),
    ...(e.rename && { rename: e.rename }),
    mentionsYou: toUser(e),
    text:
      e.preview ??
      (e.event === "committed" ? previewText({ body: e.body?.split("\n")[0] }) : ""),
    more: pieces.size,
  }
}
