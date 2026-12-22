// The words sema shows for a thread's activity outside the activity itself:
// the start of a post's text, and what an inbox row says happened.

import { match } from "ts-pattern"
import {
  UNNOTIFIED_EVENTS,
  hasTextToRead,
  type RowNews,
  type ThreadComment,
  type ThreadItem,
} from "./types.ts"

/** More than fits on one line at any width */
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

/** Tags within a line of text. Any other tag separates words. */
const INLINE_TAG =
  /^<\/?(?:a|b|code|del|em|g-emoji|i|ins|kbd|mark|s|span|strong|sub|sup|tt)[\s>]/i

/** The start of a post's text on one line, from GitHub's rendered HTML or else
 *  the Markdown. Quotes are left out unless the post is nothing else, since a
 *  reply often starts with one. */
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

/** Whether an item is a decision rather than something to read */
const isDecision = (e: ThreadItem) =>
  match(e.event)
    .with("merged", "closed", "reopened", "ready_for_review", () => true)
    .with("reviewed", () => /^(approved|changes_requested)$/i.test(e.state ?? ""))
    .otherwise(() => false)

/** What an inbox row says happened, or null for nothing. `items` are other
 *  people's items since the user's last clear, oldest first, including those
 *  read on GitHub. The row is about unseen activity, or all activity when
 *  everything is seen. It shows the newest match in the first group that applies:
 *
 *  1. An item addressed to the user (`login`): a mention, a review request, or
 *     an assignment
 *  2. A person's comment, review, or decision, such as a merge
 *  3. The opening post. Until the first visit it takes priority over its
 *     author's further comments.
 *  4. Anything else, such as a push or a bot's comment
 *
 *  Label and milestone changes are left out, as from the row's dot. A review
 *  and its comments are one piece of news. When workflow runs `failed` last,
 *  the row says that instead. With none of these, it has the `comment`. */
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
  // A review speaks for its comments when it matters as much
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
