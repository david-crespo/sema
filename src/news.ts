// The words sema shows for a thread's activity outside the activity itself:
// the start of a post's text, and what an inbox row says happened.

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
