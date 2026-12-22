// How a thread's activity is laid out, with no DOM or network access: items
// grouped into units with review threads, the words and look of each item,
// diff hunks, and a pull request's changed files with their review threads.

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

/** What an item's words are made from */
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

/** The words after the actor's name for an item shown as a single line */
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

/** The words after the actor's name for an inbox row's news */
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

/** The label, milestone, or other person's login an item is about, which the
 *  page has after the item's words */
export const descSubject = (e: Described) =>
  e.label ?? e.milestone ?? (e.assignee === e.who ? undefined : e.assignee)

/** The color of a label's pill as CSS, or undefined for a label that is gray
 *  on GitHub or has no color stored, which has the page's gray */
export function labelTint(e: ThreadItem): string | undefined {
  const rgb = e.labelColor?.match(/../g)?.map((hex) => parseInt(hex, 16))
  return rgb && Math.max(...rgb) - Math.min(...rgb) >= 16 ? `#${e.labelColor}` : undefined
}

/** Each reaction's emoji and name, in the order GitHub shows them */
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

/** A comment's reactions in GitHub's order, each with its emoji, name, and
 *  count, and an accessible label that lists them */
export function reactionChips(r: Reactions | undefined) {
  const chips = REACTION_LOOKS.flatMap(({ key, ...look }) => {
    const count = r?.[key]
    return count ? [{ ...look, count }] : []
  })
  const label = `Reactions: ${chips.map((c) => `${c.name} ${c.count}`).join(", ")}`
  return { chips, label }
}

/** The first line of a commit's message, cut at 100 characters */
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

/** Whether an item is something a person wrote, a decision, or bookkeeping,
 *  with its icon and, for a decision, its state color */
export function itemLook(e: ThreadItem): Look {
  const decision = DECISIONS[e.event === "reviewed" ? reviewStateText(e.state) : e.event]
  if (decision) return decision
  if (MESSAGE_EVENTS.has(e.event)) return { kind: "speech", icon: "comment" }
  return { kind: "book", icon: BOOK_ICONS[e.event] ?? "dot-fill" }
}

export interface TimelineEntry {
  item: ThreadItem
  /** Shown as a card with its message, rather than a single line */
  card: boolean
  collapsed: boolean
  /** Whether the item is an unseen card, which the page reports as seen once
   *  its end has been in or above the window for half a second. The page
   *  reports the other unseen items when the thread opens. */
  tracked: boolean
}

/** A review comment and its replies, oldest first */
export interface ReviewThread {
  comments: TimelineEntry[]
  /** How many leading comments are seen and fold under one line.
   *  When that is all of them, the whole thread shows as one line. */
  folded: number
  /** Whether GitHub has the thread resolved */
  resolved: boolean
}

/** What the timeline lists, each at the time of its newest item: an item with
 *  the review threads it opened (none for anything but a review), or a review
 *  thread on its own */
export type TimelineUnit =
  | { kind: "item"; entry: TimelineEntry; threads: ReviewThread[] }
  | { kind: "thread"; thread: ReviewThread }

function entry(item: ThreadItem): TimelineEntry {
  // Whether `item` has text to read, a copy of hasTextToRead in src/types.ts
  const card = MESSAGE_EVENTS.has(item.event) && hasText(item.bodyHtml, item.body)
  return {
    item,
    card,
    collapsed: item.seen,
    tracked: card && !item.seen && Boolean(item.key),
  }
}

/** Whether an item is a review with no body or verdict, which has nothing
 *  to show beyond the threads under it */
const bareReview = (e: ThreadItem) =>
  e.event === "reviewed" &&
  !hasText(e.bodyHtml, e.body) &&
  reviewStateText(e.state) === "reviewed"

/** Group time-ordered items into units, newest first, with units at the same
 *  time in list order. A review comment joins the thread of its earliest
 *  ancestor in the list. A thread stays under the review of its first comment
 *  while every comment in it belongs to that review. A review with no body or
 *  verdict and no thread under it is left out when some of its comments are in
 *  the list, since their threads show them elsewhere. Adjacent
 *  reviews with no body or verdict by one person are one unit at the newest
 *  review, with their threads oldest first. */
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
      // A seen comment after an unseen one stays open. It is usually the
      // user's own reply, which is hard to follow as a collapsed line.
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

/** The items, each with `seen` as `shown` has it: as it was when the item
 *  first showed on this visit to the page. Items new to `shown` are added
 *  with the server's value. The page lays items out from this, so an item read
 *  during the visit doesn't fold or lose its marker when the content is
 *  fetched again. */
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

/** The keys of the unseen items that the page reports as seen when the
 *  thread opens: those the timeline leaves out, such as a review shown only
 *  by its threads, and those with nothing to read, such as a commit or an
 *  approval with no body. A card is reported only after its end has been in
 *  or above the window for half a second. */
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

/** The review threads on each file, by path, as the timeline groups them:
 *  how many there are, and whether one has a comment the user hasn't seen,
 *  as the item has it or in `seenNow` */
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

/** A path's directory, with its trailing slash, and its name */
const splitPath = (path: string) => {
  const i = path.lastIndexOf("/") + 1
  return { dir: path.slice(0, i), name: path.slice(i) }
}

/** A changed file's path as its row has it: the directory, and the name. A
 *  renamed file's name has the old name before it, or the directory has the
 *  old path before it when the directory changed too. */
export function fileLabel(f: { path: string; previousPath?: string }) {
  const { dir, name } = splitPath(f.path)
  if (!f.previousPath) return { dir, name }
  const old = splitPath(f.previousPath)
  return old.dir === dir
    ? { dir, name: `${old.name} → ${name}` }
    : { dir: `${f.previousPath} → ${dir}`, name }
}

/** Diff hunk lines without the @@ header, common indentation removed */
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
