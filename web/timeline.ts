// Pure timeline grouping, item formatting, diff hunk normalization, and file-thread aggregation.

import { match, P } from "ts-pattern"
import type { IconName } from "./icons.ts"
import type { Reactions, RowNews, ThreadItem } from "../src/types.ts"

const MESSAGE_EVENTS = new Set(["commented", "review_comment", "reviewed"])

export const hasText = (html: string | null | undefined, text: string | null | undefined) =>
  Boolean(html?.trim() || text?.trim())

export function reviewStateText(state: string | undefined): string {
  const s = (state ?? "").toLowerCase()
  if (s === "approved") return "approved"
  if (s === "changes_requested") return "requested changes"
  return "reviewed"
}

type Described = Pick<
  ThreadItem,
  | "who"
  | "state"
  | "requested"
  | "rename"
  | "assignee"
  | "label"
  | "milestone"
  | "mentionsYou"
> & { event: string; body?: string | null }

/** Verb phrase following the actor's name for single-line timeline events. */
export function oneLineDesc(e: Described): string {
  return match(e.event)
    .with("merged", "closed", "reopened", (event) => event)
    .with("head_ref_force_pushed", () => "force-pushed")
    .with("ready_for_review", () => "marked ready for review")
    .with("convert_to_draft", () => "converted to draft")
    .with("renamed", () =>
      e.rename ? `renamed from "${e.rename.from}" to "${e.rename.to}"` : "renamed",
    )
    .with(
      "review_requested",
      () => `requested review from ${e.mentionsYou ? "you" : e.requested || "someone"}`,
    )
    .with("assigned", () =>
      e.assignee === e.who ? "self-assigned" : e.assignee ? "assigned" : "assigned someone",
    )
    .with("unassigned", () =>
      e.assignee === e.who
        ? "unassigned themselves"
        : e.assignee
          ? "unassigned"
          : "unassigned someone",
    )
    .with("labeled", () => (e.label ? "added the label" : "added a label"))
    .with("unlabeled", () => (e.label ? "removed the label" : "removed a label"))
    .with("milestoned", () =>
      e.milestone ? "added this to the milestone" : "added this to a milestone",
    )
    .with("demilestoned", () =>
      e.milestone ? "removed this from the milestone" : "removed this from a milestone",
    )
    .with("reviewed", () => reviewStateText(e.state))
    .with("committed", () => (commitSubject(e) ? "committed" : "pushed a commit"))
    .otherwise((event) => event.replaceAll("_", " "))
}

/** Verb phrase following the actor's name for an inbox row's activity preview. */
export const newsDesc = (n: RowNews): string =>
  match(n)
    .with({ event: "opened" }, () =>
      n.mentionsYou ? "mentioned you in the opening post" : "opened this",
    )
    .with({ event: "mentioned" }, () => "mentioned you")
    .with({ event: P.union("commented", "review_comment") }, () =>
      n.mentionsYou ? "mentioned you" : "commented",
    )
    .with({ event: "assigned", mentionsYou: true }, () => "assigned you")
    .with({ event: P.union("assigned", "unassigned") }, () =>
      [oneLineDesc(n), descSubject(n)].filter(Boolean).join(" "),
    )
    .otherwise(oneLineDesc)

/** Target label, milestone, or non-self assignee shown after the event verb. */
export const descSubject = (e: Described) =>
  e.label ?? e.milestone ?? (e.assignee === e.who ? undefined : e.assignee)

/** CSS hex color for sufficiently saturated GitHub labels, or undefined to use neutral gray. */
export function labelTint(e: ThreadItem): string | undefined {
  const rgb = e.labelColor?.match(/../g)?.map((hex) => parseInt(hex, 16))
  return rgb && Math.max(...rgb) - Math.min(...rgb) >= 16 ? `#${e.labelColor}` : undefined
}

/** Reaction emoji and names in GitHub's display order. */
export const REACTION_LOOKS = [
  { key: "+1", emoji: "👍", name: "thumbs up" },
  { key: "-1", emoji: "👎", name: "thumbs down" },
  { key: "laugh", emoji: "😄", name: "laugh" },
  { key: "hooray", emoji: "🎉", name: "hooray" },
  { key: "confused", emoji: "😕", name: "confused" },
  { key: "heart", emoji: "❤️", name: "heart" },
  { key: "rocket", emoji: "🚀", name: "rocket" },
  { key: "eyes", emoji: "👀", name: "eyes" },
] satisfies { key: keyof Reactions; emoji: string; name: string }[]

/** Non-zero reactions in GitHub's order plus an accessible summary label. */
export function reactionChips(r: Reactions | undefined) {
  const chips = REACTION_LOOKS.flatMap(({ key, ...look }) => {
    const count = r?.[key]
    return count ? [{ ...look, count }] : []
  })
  const label = `Reactions: ${chips.map((c) => `${c.name} ${c.count}`).join(", ")}`
  return { chips, label }
}

/** First line of a commit message, truncated to 100 characters. */
export function commitSubject(e: Described): string {
  if (e.event !== "committed") return ""
  const line = (e.body ?? "").trim().split(/\r?\n/, 1)[0] ?? ""
  return line.length > 100 ? `${line.slice(0, 99)}…` : line
}

type Look = {
  kind: "speech" | "decision" | "book"
  icon: IconName
  tone?: "open" | "closed" | "done"
}

const DECISIONS: Partial<Record<string, Look>> = {
  approved: { kind: "decision", icon: "check", tone: "open" },
  "requested changes": { kind: "decision", icon: "file-diff", tone: "closed" },
  merged: { kind: "decision", icon: "git-merge", tone: "done" },
  closed: { kind: "decision", icon: "pr-closed", tone: "closed" },
  reopened: { kind: "decision", icon: "issue-reopened", tone: "open" },
}

const BOOK_ICONS: Partial<Record<string, IconName>> = {
  committed: "git-commit",
  head_ref_force_pushed: "repo-push",
  ready_for_review: "pr-open",
  convert_to_draft: "pr-draft",
  review_requested: "eye",
  renamed: "pencil",
  assigned: "person",
  unassigned: "person",
  labeled: "tag",
  unlabeled: "tag",
  milestoned: "milestone",
  demilestoned: "milestone",
}

/** Classify a timeline item as speech, decision, or bookkeeping with its icon and optional tone. */
export function itemLook(e: ThreadItem): Look {
  const decision = DECISIONS[e.event === "reviewed" ? reviewStateText(e.state) : e.event]
  if (decision) return decision
  if (MESSAGE_EVENTS.has(e.event)) return { kind: "speech", icon: "comment" }
  return { kind: "book", icon: BOOK_ICONS[e.event] ?? "dot-fill" }
}

export interface TimelineEntry {
  item: ThreadItem
  /** True when rendered as a body card rather than a single line. */
  card: boolean
  collapsed: boolean
  /** True for unseen cards tracked via viewport dwell rather than marked seen on open. */
  tracked: boolean
}

/** Review comment thread in chronological order. */
export interface ReviewThread {
  comments: TimelineEntry[]
  /** Leading seen comments folded under a button; equals `comments.length` when the whole thread collapses. */
  folded: number
  resolved: boolean
}

/** Top-level timeline unit ordered by newest item: an item with hosted review threads, or a standalone thread. */
export type TimelineUnit =
  | { kind: "item"; entry: TimelineEntry; threads: ReviewThread[] }
  | { kind: "thread"; thread: ReviewThread }

function entry(item: ThreadItem): TimelineEntry {
  // Mirror hasTextToRead in src/types.ts.
  const card = MESSAGE_EVENTS.has(item.event) && hasText(item.bodyHtml, item.body)
  return {
    item,
    card,
    collapsed: item.seen,
    tracked: card && !item.seen && Boolean(item.key),
  }
}

/** True for a comment-only review with no body or verdict. */
const bareReview = (e: ThreadItem) =>
  e.event === "reviewed" &&
  !hasText(e.bodyHtml, e.body) &&
  reviewStateText(e.state) === "reviewed"

/** Group chronological items into newest-first timeline units.
 *  Review comments group under their earliest ancestor; threads stay under their
 *  review while all comments share it. Adjacent bare reviews by the same author merge.
 *  Bare reviews whose threads moved elsewhere are omitted. */
export function timeline(items: ThreadItem[]): TimelineUnit[] {
  const index = new Map(items.map((e, i) => [e.key, i]))
  const threads = new Map<number, number[]>()
  for (const [i, e] of items.entries()) {
    if (e.event !== "review_comment") continue
    let root = i
    for (let p = index.get(e.replyTo ?? ""); p !== undefined && p < root;) {
      root = p
      p = index.get(items[p]!.replyTo ?? "")
    }
    threads.set(root, [...(threads.get(root) ?? []), i])
  }

  const thread = (comments: number[]): ReviewThread => {
    const entries = comments.map((i) => entry(items[i]!))
    const open = entries.findIndex((c) => !c.collapsed)
    return {
      // Keep seen comments after an unseen one expanded (usually the user's own reply).
      comments: entries.map((c, i) =>
        open >= 0 && i > open ? { ...c, collapsed: false } : c,
      ),
      folded: open < 0 ? entries.length : open,
      resolved: !!entries[0]!.item.resolved,
    }
  }
  const hosted = new Map<string, number[][]>()
  const units: [number, TimelineUnit][] = []
  for (const comments of threads.values()) {
    const review = items[comments[0]!]!.review
    if (review && index.has(review) && comments.every((i) => items[i]!.review === review)) {
      hosted.set(review, [...(hosted.get(review) ?? []), comments])
    } else {
      units.push([comments.at(-1)!, { kind: "thread", thread: thread(comments) }])
    }
  }
  for (const [i, e] of items.entries()) {
    if (e.event === "review_comment") continue
    const own = hosted.get(e.key) ?? []
    const shownElsewhere =
      bareReview(e) && !own.length && items.some((c) => c.review === e.key)
    if (shownElsewhere) continue
    const last = Math.max(i, ...own.map((t) => t.at(-1)!))
    units.push([last, { kind: "item", entry: entry(e), threads: own.map(thread) }])
  }
  const at = (i: number) => items[i]!.at ?? ""
  const merged: TimelineUnit[] = []
  for (const [, u] of units.sort(
    (a, b) => at(b[0]).localeCompare(at(a[0])) || a[0] - b[0],
  )) {
    const newer = merged.at(-1)
    if (
      newer?.kind === "item" &&
      u.kind === "item" &&
      bareReview(newer.entry.item) &&
      bareReview(u.entry.item) &&
      newer.entry.item.who === u.entry.item.who
    ) {
      newer.threads.unshift(...u.threads)
    } else {
      merged.push(u)
    }
  }
  return merged
}

/** Pin each item's `seen` flag to its value when first displayed on this visit,
 *  preventing cards from folding mid-visit on background refreshes. */
export function seenAsShown(
  items: ThreadItem[],
  shown: Map<string, boolean>,
): ThreadItem[] {
  return items.map((e) => {
    const seen = shown.get(e.key)
    if (seen === undefined && e.key) shown.set(e.key, e.seen)
    return seen === undefined || seen === e.seen ? e : { ...e, seen }
  })
}

/** Return keys of unseen items that count as seen immediately on open (everything not dwell-tracked). */
export function seenOnOpen(items: ThreadItem[], units: TimelineUnit[]): string[] {
  const tracked = new Set(
    units
      .flatMap((u) =>
        u.kind === "item"
          ? [u.entry, ...u.threads.flatMap((t) => t.comments)]
          : u.thread.comments,
      )
      .flatMap((e) => (e.tracked ? [e.item.key] : [])),
  )
  return items.flatMap((e) => (e.seen || !e.key || tracked.has(e.key) ? [] : [e.key]))
}

/** Summarize review threads per file path: total count, unseen status, and jump target root key. */
export function fileThreads(units: TimelineUnit[], seenNow: ReadonlySet<string>) {
  const files = new Map<string, { count: number; unseen: boolean; target: string }>()
  const threads = units.flatMap((u) => (u.kind === "item" ? u.threads : [u.thread]))
  for (const t of threads) {
    const { path, key } = t.comments[0]!.item
    if (!path) continue
    const file = files.get(path) ?? { count: 0, unseen: false, target: key }
    file.count++
    if (!file.unseen && t.comments.some((c) => !c.item.seen && !seenNow.has(c.item.key))) {
      file.unseen = true
      file.target = key
    }
    files.set(path, file)
  }
  return files
}

/** Split a path into its directory (with trailing slash) and filename. */
const splitPath = (path: string) => {
  const i = path.lastIndexOf("/") + 1
  return { dir: path.slice(0, i), name: path.slice(i) }
}

/** Format a file's directory and name, incorporating `previousPath` for renames. */
export function fileLabel(f: { path: string; previousPath?: string }) {
  const { dir, name } = splitPath(f.path)
  if (!f.previousPath) return { dir, name }
  const old = splitPath(f.previousPath)
  return old.dir === dir
    ? { dir, name: `${old.name} → ${name}` }
    : { dir: `${f.previousPath} → ${dir}`, name }
}

/** Parse diff hunk lines, dropping `@@` headers and stripping common leading indentation. */
export function hunkLines(hunk: string) {
  const lines = hunk.split("\n").filter((l) => !l.startsWith("@@"))
  const indents = lines
    .filter((l) => l.slice(1).trim())
    .map((l) => /^\s*/.exec(l.slice(1))?.[0].length ?? 0)
  const indent = indents.length ? Math.min(...indents) : 0
  return lines.map((l) => ({
    cls: l[0] === "+" ? "add" : l[0] === "-" ? "del" : "",
    text: `${l[0]} ${l.slice(1 + indent)}`,
  }))
}
