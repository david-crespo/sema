// Page logic with no DOM or network access: routes, labels, timeline layout,
// undo timing, and swipe thresholds.

import { match } from "ts-pattern"
import type { IconName } from "./icons.ts"
import type {
  ThreadItem,
  ThreadRow,
  ThreadState,
  UndoResult,
  WriteMode,
} from "../src/types.ts"

export type ListMode = "inbox" | "filtered"
export type Route = { kind: ListMode } | { kind: "thread"; id: string }

export function parseHash(hash: string): Route {
  const m = /^#thread\/(.+)$/.exec(hash)
  if (m?.[1]) return { kind: "thread", id: decodeURIComponent(m[1]) }
  return { kind: hash === "#filtered" ? "filtered" : "inbox" }
}

export const sameRoute = (a: Route, b: Route) =>
  a.kind === b.kind && (a.kind !== "thread" || (b.kind === "thread" && a.id === b.id))

/** Rows split into the Inbox and Filtered lists, leaving out acted-on threads */
export function partition(rows: ThreadRow[], gone: ReadonlyMap<string, string>) {
  const visible = rows.filter((r) => !gone.has(r.id))
  return {
    inbox: visible.filter((r) => !r.filteredBy),
    filtered: visible.filter((r) => r.filteredBy),
  }
}

export const shortRepo = (repo: string) => repo.split("/").pop() || repo

export function ago(iso: string | null): string {
  if (!iso) return ""
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60_000)
  if (mins < 1) return "now"
  if (mins < 60) return `${mins}m`
  if (mins < 24 * 60) return `${Math.round(mins / 60)}h`
  if (mins < 7 * 24 * 60) return `${Math.round(mins / 1440)}d`
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" })
}

export function fullTime(iso: string | null): string {
  if (!iso) return ""
  return new Date(iso).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  })
}

type Color = "open" | "done" | "closed" | "gray"
const STATES: Record<
  ThreadState,
  { color: Color; word: string; pr: IconName; issue: IconName }
> = {
  open: { color: "open", word: "open", pr: "pr-open", issue: "issue-open" },
  draft: { color: "gray", word: "draft", pr: "pr-draft", issue: "issue-open" },
  merged: { color: "done", word: "merged", pr: "pr-merged", issue: "issue-open" },
  closed: { color: "closed", word: "closed", pr: "pr-closed", issue: "issue-open" },
  completed: { color: "done", word: "closed", pr: "pr-open", issue: "issue-closed" },
  "not planned": { color: "gray", word: "closed", pr: "pr-open", issue: "issue-skip" },
}
const NO_STATE = { color: "gray", word: "", pr: "pr-open", issue: "issue-open" } as const

/** Icon, color, and words for a thread's kind and state */
export function kindInfo(row: Pick<ThreadRow, "kind" | "state">) {
  const s = row.state ? STATES[row.state] : NO_STATE
  const icon = match<string, IconName | null>(row.kind)
    .with("PullRequest", () => s.pr)
    .with("Issue", () => s.issue)
    .with("Discussion", () => "discussion")
    .with("Release", () => "release")
    .otherwise(() => null)
  const kindWord = row.kind === "PullRequest" ? "PR" : row.kind
  const label = [s.word, kindWord].filter(Boolean).join(" ")
  return { icon, color: s.color, stateWord: s.word, kindWord, label }
}

const MESSAGE_EVENTS = new Set(["commented", "review_comment", "reviewed"])

export const hasText = (html: string | null | undefined, text: string | null | undefined) =>
  Boolean(html?.trim() || text?.trim())

function firstLine(text: string | null): string {
  const line = (text ?? "").trim().split(/\r?\n/, 1)[0] ?? ""
  return line.length > 100 ? `${line.slice(0, 99)}…` : line
}

export function reviewStateText(state: string | undefined): string {
  const s = (state ?? "").toLowerCase()
  if (s === "approved") return "approved"
  if (s === "changes_requested") return "requested changes"
  return "reviewed"
}

/** The words after the actor's name for an item shown as a single line */
export function oneLineDesc(e: ThreadItem): string {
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
    .with("reviewed", () => reviewStateText(e.state))
    .with("committed", () => {
      const msg = firstLine(e.body)
      return msg ? `committed: ${msg}` : "pushed a commit"
    })
    .otherwise((event) => event.replaceAll("_", " "))
}

export interface TimelineEntry {
  item: ThreadItem
  /** Shown as a card with its message, rather than a single line */
  card: boolean
  collapsed: boolean
  /** Diff hunk to show above a review comment, left out when the previous
   *  comment showed the same one */
  hunk: string | null
  /** Whether the page reports the item as seen once it has been on screen */
  tracked: boolean
}

export function timeline(items: ThreadItem[]): TimelineEntry[] {
  let prevHunk: string | null = null
  return items.map((item) => {
    const card = MESSAGE_EVENTS.has(item.event) && hasText(item.bodyHtml, item.body)
    const review = card && item.event === "review_comment"
    const hunk =
      review && item.diffHunk && item.diffHunk !== prevHunk ? item.diffHunk : null
    prevHunk = review ? item.diffHunk || null : null
    const collapsed = item.seen || Boolean(item.hiddenBy)
    return { item, card, collapsed, hunk, tracked: !collapsed && Boolean(item.key) }
  })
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

/** How long to offer Undo after an act: until the server may start sending,
 *  less the round trip and 300 ms for an undo request to arrive */
export const undoWindowMs = (undoMs: number, roundTripMs: number) =>
  undoMs - roundTripMs - 300

/** Time left on a toast when its timer resumes. Pausing never extends an undo
 *  past the server's deadline. */
export const resumeMs = (
  toast: { canUndo: boolean; deadline: number },
  remaining: number,
  now: number,
) => (toast.canUndo ? toast.deadline - now : remaining)

export const pausedMs = (remaining: number, startedAt: number, now: number) =>
  Math.max(0, remaining - (now - startedAt))

export function undoMessage(threads: UndoResult[], mode: WriteMode | undefined): string {
  if (threads.some((t) => t.outcome === "alreadySent")) {
    return `Already ${mode === "simulate" ? "simulated" : "sent to GitHub"}, restored in sema only`
  }
  if (threads.every((t) => t.outcome === "nothing")) return "Nothing to undo"
  return "Undone"
}
