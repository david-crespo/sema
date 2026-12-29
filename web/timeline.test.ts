import { describe, expect, test } from "vitest"
import {
  fileLabel,
  fileThreads,
  hunkLines,
  descSubject,
  labelTint,
  oneLineDesc,
  reactionChips,
  seenAsShown,
  seenOnOpen,
  timeline,
  type ReviewThread,
  type TimelineUnit,
} from "./timeline.ts"
import type { ThreadItem } from "../src/types.ts"

const item = (over: Partial<ThreadItem>): ThreadItem => ({
  key: "k",
  event: "commented",
  who: "alice",
  at: null,
  body: "hi",
  bodyHtml: null,
  url: null,
  mentionsYou: false,
  seen: false,
  ...over,
})

/** Review item with the given id. */
const review = (id: number, over: Partial<ThreadItem> = {}) =>
  item({ key: `reviewed:${id}`, event: "reviewed", body: "", state: "COMMENTED", ...over })

/** Review comment with id `id` in review `rev`, replying to comment `to`. */
const rc = (id: number, rev: number | null, to?: number, over: Partial<ThreadItem> = {}) =>
  item({
    key: `review_comment:${id}`,
    event: "review_comment",
    ...(rev !== null && { review: `reviewed:${rev}` }),
    ...(to !== undefined && { replyTo: `review_comment:${to}` }),
    ...over,
  })

/** Collapse timeline units into nested key arrays for structural assertions. */
const shape = (units: TimelineUnit[]) =>
  units.map((u) => {
    const keys = (t: ReviewThread) => t.comments.map((c) => c.item.key)
    return u.kind === "item" ? [u.entry.item.key, ...u.threads.map(keys)] : keys(u.thread)
  })

describe("timeline", () => {
  test("marks items with a body as cards and the rest as lines", () => {
    const units = timeline([
      item({ key: "a" }),
      item({ key: "b", event: "reviewed", body: " ", bodyHtml: "" }),
      item({ key: "c", event: "merged", body: null }),
    ])
    expect(units.map((u) => u.kind === "item" && u.entry.card)).toEqual([
      true,
      false,
      false,
    ])
  })

  test("collapses seen items and tracks only unseen cards with keys", () => {
    const units = timeline([
      item({ key: "a" }),
      item({ key: "b", seen: true }),
      item({ key: "" }),
      item({ key: "c", event: "committed", body: "Fix the build" }),
      review(10, { state: "APPROVED" }),
    ])
    expect(
      units.map((u) => u.kind === "item" && [u.entry.collapsed, u.entry.tracked]),
    ).toEqual([
      [false, true],
      [true, false],
      [false, false],
      [false, false],
      [false, false],
    ])
  })

  test("groups review threads under their review with replies in chronological order", () => {
    const units = timeline([
      item({ key: "c1" }),
      rc(1, 10),
      rc(2, 10),
      review(10, { state: "CHANGES_REQUESTED", body: "Some fixes" }),
      rc(3, 10, 1),
      item({ key: "c2" }),
    ])
    expect(shape(units)).toEqual([
      ["c1"],
      ["reviewed:10", ["review_comment:1", "review_comment:3"], ["review_comment:2"]],
      ["c2"],
    ])
  })

  test("merges adjacent empty reviews by the same author into one unit", () => {
    const units = timeline([
      rc(1, 10, undefined, { at: "2026-01-01T01:00:00Z" }),
      review(10, { at: "2026-01-01T01:00:00Z" }),
      rc(2, 20, undefined, { at: "2026-01-01T02:00:00Z" }),
      review(20, { at: "2026-01-01T02:00:00Z" }),
      rc(3, 30, undefined, { at: "2026-01-01T03:00:00Z" }),
      review(30, { at: "2026-01-01T03:00:00Z", body: "Last one" }),
      rc(4, 40, undefined, { at: "2026-01-01T04:00:00Z" }),
      review(40, { at: "2026-01-01T04:00:00Z" }),
      rc(5, 50, undefined, { at: "2026-01-01T05:00:00Z", who: "bob" }),
      review(50, { at: "2026-01-01T05:00:00Z", who: "bob" }),
      item({ key: "c1", at: "2026-01-01T06:00:00Z" }),
      rc(6, 60, undefined, { at: "2026-01-01T07:00:00Z", who: "bob" }),
      review(60, { at: "2026-01-01T07:00:00Z", who: "bob" }),
    ])
    expect(shape(units)).toEqual([
      ["reviewed:60", ["review_comment:6"]],
      ["c1"],
      ["reviewed:50", ["review_comment:5"]],
      ["reviewed:40", ["review_comment:4"]],
      ["reviewed:30", ["review_comment:3"]],
      ["reviewed:20", ["review_comment:1"], ["review_comment:2"]],
    ])
  })

  test("attaches nested replies to the root comment's thread", () => {
    const units = timeline([rc(1, 10), rc(2, 20, 1), rc(3, 30, 2)])
    expect(shape(units)).toEqual([
      ["review_comment:1", "review_comment:2", "review_comment:3"],
    ])
  })

  test("detaches a thread with a reply from outside its review and places it at the reply's time", () => {
    const units = timeline([
      rc(1, 10),
      rc(2, 10),
      review(10, { body: "Two notes" }),
      item({ key: "c1" }),
      review(20),
      rc(3, 20, 1),
      item({ key: "c2" }),
    ])
    expect(shape(units)).toEqual([
      ["reviewed:10", ["review_comment:2"]],
      ["c1"],
      ["review_comment:1", "review_comment:3"],
      ["c2"],
    ])
  })

  test("omits an empty review when all of its threads detached", () => {
    const units = timeline([rc(1, 10), review(10), review(20), rc(2, 20, 1)])
    expect(shape(units)).toEqual([["review_comment:1", "review_comment:2"]])
  })

  test("keeps a review with no remaining threads if it has a body, verdict, or no comments", () => {
    const units = timeline([
      rc(1, 10),
      review(10, { body: "One note" }),
      rc(2, 20),
      review(20, { state: "CHANGES_REQUESTED" }),
      review(30),
      review(40),
      rc(3, 40, 1),
      rc(4, 40, 2),
    ])
    expect(shape(units)).toEqual([
      ["reviewed:10"],
      ["reviewed:20"],
      ["reviewed:30"],
      ["review_comment:1", "review_comment:3"],
      ["review_comment:2", "review_comment:4"],
    ])
  })

  test("keeps a review with a body and no threads as a standalone item", () => {
    const units = timeline([review(10, { body: "Looks good" }), item({ key: "c1" })])
    expect(shape(units)).toEqual([["reviewed:10"], ["c1"]])
  })

  test("omits a bodyless reply-only review unless it has a verdict", () => {
    const units = timeline([
      rc(1, 10),
      review(10),
      review(20),
      rc(2, 20, 1),
      review(30, { state: "APPROVED" }),
      rc(3, 30, 1),
    ])
    // Keep an approval submitted alongside a reply
    expect(shape(units)).toEqual([
      ["reviewed:30"],
      ["review_comment:1", "review_comment:2", "review_comment:3"],
    ])
  })

  test("orders units newest first by latest item, keeping items within each unit oldest first", () => {
    const at = (minute: number) => ({ at: `2026-11-20T10:0${minute}:00.000Z` })
    const units = timeline([
      item({ key: "c1", ...at(1) }),
      rc(1, 10, undefined, at(2)),
      rc(2, 10, undefined, at(2)),
      rc(3, 10, undefined, at(2)),
      review(10, { body: "Notes", ...at(2) }),
      item({ key: "c2", ...at(3) }),
      rc(4, 20, 1, at(4)),
      review(20, at(4)),
      item({ key: "c3", ...at(5) }),
    ])
    expect(shape(units)).toEqual([
      ["c3"],
      ["review_comment:1", "review_comment:4"],
      ["c2"],
      ["reviewed:10", ["review_comment:2"], ["review_comment:3"]],
      ["c1"],
    ])
  })

  test("preserves input order for units with the same timestamp", () => {
    const at = (minute: number) => ({ at: `2026-11-20T10:0${minute}:00.000Z` })
    const units = timeline([
      item({ key: "c1", ...at(1) }),
      item({ key: "c2", ...at(2) }),
      item({ key: "c3", ...at(2) }),
      item({ key: "c4", ...at(3) }),
    ])
    expect(shape(units)).toEqual([["c4"], ["c2"], ["c3"], ["c1"]])
  })

  test("starts a standalone thread when a reply's root comment is missing", () => {
    const units = timeline([item({ key: "c1" }), rc(2, 20, 1), review(20), rc(3, 30, 2)])
    expect(shape(units)).toEqual([["c1"], ["review_comment:2", "review_comment:3"]])
  })

  test("places unlinked review comments as standalone threads in order", () => {
    const units = timeline([
      rc(1, null),
      item({ key: "reviewed:10", event: "reviewed", body: "" }),
      rc(2, null),
      item({ key: "c1" }),
    ])
    expect(shape(units)).toEqual([
      ["review_comment:1"],
      ["reviewed:10"],
      ["review_comment:2"],
      ["c1"],
    ])
  })

  test("folds leading seen comments in a thread, or the whole thread if all are seen", () => {
    const threads = timeline([
      rc(1, null, undefined, { seen: true }),
      rc(2, null, 1, { seen: true }),
      rc(3, null, 1),
      rc(4, null, 1, { seen: true }),
      rc(5, null, undefined, { seen: true }),
      rc(6, null, 5, { seen: true }),
      rc(7, null),
      rc(8, null, 7),
    ]).map((u) => u.kind === "thread" && u.thread)
    expect(threads.map((t) => t && [t.comments.length, t.folded])).toEqual([
      [4, 2],
      [2, 2],
      [2, 0],
    ])
    // Folded comments are not tracked; unseen comments after them are
    expect(threads[0] && threads[0].comments.map((c) => c.tracked)).toEqual([
      false,
      false,
      true,
      false,
    ])
    // A seen comment after an unseen one stays expanded (e.g., the user's own reply)
    expect(threads[0] && threads[0].comments.map((c) => c.collapsed)).toEqual([
      true,
      true,
      false,
      false,
    ])
  })

  test("marks a thread resolved from its root comment while still tracking unseen replies", () => {
    const threads = timeline([
      rc(1, null, undefined, { resolved: true, seen: true }),
      rc(2, null, 1),
      rc(3, null),
      rc(4, null, 3),
    ]).map((u) => u.kind === "thread" && u.thread)
    expect(threads.map((t) => t && [t.comments[0]!.item.key, t.resolved])).toEqual([
      ["review_comment:1", true],
      ["review_comment:3", false],
    ])
    expect(threads[0] && threads[0].comments.map((c) => c.tracked)).toEqual([false, true])
  })

  test("marks omitted and bodyless unseen items as seen on open", () => {
    const at = "2026-11-22T01:49:37.000Z"
    const merge = (n: number, seen = false) => [
      item({ key: `m${n}`, event: "merged", who: "bob", at, seen }),
      item({ key: `c${n}`, event: "closed", who: "bob", at, seen }),
    ]
    const items = [
      rc(1, 10),
      review(10),
      review(20),
      rc(2, 20, 1),
      ...merge(1),
      ...merge(2, true),
      item({ key: "commit", event: "committed", body: "Fix the build" }),
      item({ key: "old", event: "committed", body: "Start", seen: true }),
      // Bodyless approval hosting an unread review thread
      rc(3, 30),
      review(30, { state: "APPROVED" }),
      item({ key: "comment" }),
    ]
    expect(seenOnOpen(items, timeline(items))).toEqual([
      "reviewed:10",
      "reviewed:20",
      "m1",
      "c1",
      "commit",
      "reviewed:30",
    ])
  })

  test("preserves each item's initial seen state across refetches", () => {
    const shown = new Map<string, boolean>()
    const first = [rc(1, 10, undefined, { seen: true }), rc(2, null, 1)]
    expect(seenAsShown(first, shown)).toEqual(first)
    const folded = (items: ThreadItem[]) => {
      const [u] = timeline(items)
      return u?.kind === "thread" ? u.thread.folded : null
    }
    expect(folded(seenAsShown(first, shown))).toBe(1)

    // Comment 2 was read; comment 3 arrived already seen (like the user's own reply)
    const again = [
      rc(1, 10, undefined, { seen: true }),
      rc(2, null, 1, { seen: true }),
      rc(3, null, 2, { seen: true }),
      item({ key: "", event: "committed", seen: true }),
    ]
    const laid = seenAsShown(again, shown)
    expect(laid.map((e) => e.seen)).toEqual([true, false, true, true])
    expect(folded(laid)).toBe(1)
    expect(shown.has("")).toBe(false)
  })

  test("strips the hunk header and common indentation from diff lines", () => {
    expect(hunkLines("@@ -1 +1 @@\n     a\n+    b\n-      c")).toEqual([
      { cls: "", text: "  a" },
      { cls: "add", text: "+ b" },
      { cls: "del", text: "-   c" },
    ])
  })

  test("formats closed and reopened event descriptions", () => {
    expect(oneLineDesc(item({ event: "closed", body: null }))).toBe("closed")
    expect(oneLineDesc(item({ event: "reopened", body: null }))).toBe("reopened")
  })

  test("formats assignment, label, and milestone descriptions with and without targets", () => {
    const desc = (over: Partial<ThreadItem>) => oneLineDesc(item({ body: null, ...over }))
    expect([
      desc({ event: "assigned", assignee: "bob" }),
      desc({ event: "assigned", assignee: "alice" }),
      desc({ event: "assigned" }),
      desc({ event: "unassigned", assignee: "bob" }),
      desc({ event: "unassigned", assignee: "alice" }),
      desc({ event: "unassigned" }),
      desc({ event: "labeled", label: "bug" }),
      desc({ event: "labeled" }),
      desc({ event: "unlabeled", label: "bug" }),
      desc({ event: "unlabeled" }),
      desc({ event: "milestoned", milestone: "19" }),
      desc({ event: "milestoned" }),
      desc({ event: "demilestoned", milestone: "19" }),
      desc({ event: "demilestoned" }),
    ]).toEqual([
      "assigned",
      "self-assigned",
      "assigned someone",
      "unassigned",
      "unassigned themselves",
      "unassigned someone",
      "added the label",
      "added a label",
      "removed the label",
      "removed a label",
      "added this to the milestone",
      "added this to a milestone",
      "removed this from the milestone",
      "removed this from a milestone",
    ])
    expect([
      descSubject(item({ event: "labeled", label: "bug" })),
      descSubject(item({ event: "milestoned", milestone: "19" })),
      descSubject(item({ event: "assigned", assignee: "bob" })),
      descSubject(item({ event: "assigned", assignee: "alice" })),
    ]).toEqual(["bug", "19", "bob", undefined])
  })
})

test("orders present reactions in GitHub's order and builds an accessible label", () => {
  const { chips, label } = reactionChips({ eyes: 1, "+1": 3, heart: 2 })
  expect(chips.map((c) => [c.emoji, c.count])).toEqual([
    ["👍", 3],
    ["❤️", 2],
    ["👀", 1],
  ])
  expect(label).toBe("Reactions: thumbs up 3, heart 2, eyes 1")
  expect(reactionChips(undefined).chips).toEqual([])
})

test("returns a label tint unless the color is grayscale or missing", () => {
  const tint = (labelColor?: string) =>
    labelTint(item({ event: "labeled", label: "bug", labelColor }))
  expect(["d73a4a", "bfd4f2", "ffffff", "ededed", "000000", undefined].map(tint)).toEqual([
    "#d73a4a",
    "#bfd4f2",
    undefined,
    undefined,
    undefined,
    undefined,
  ])
})

describe("files", () => {
  test("counts grouped review threads per file and marks files with unseen comments", () => {
    const at = (path: string) => ({ path, seen: true })
    const items = [
      review(1),
      rc(10, 1, undefined, at("a.ts")),
      rc(11, 1, 10, { path: "a.ts" }),
      rc(12, 1, undefined, at("b.ts")),
      // Later reply joins its parent thread, detaching it into a standalone unit
      rc(13, null, 12, at("b.ts")),
      rc(14, null, undefined, at("a.ts")),
      item({ key: "c" }),
    ]
    expect(Object.fromEntries(fileThreads(timeline(items), new Set()))).toEqual({
      "a.ts": { count: 2, unseen: true, target: "review_comment:10" },
      "b.ts": { count: 1, unseen: false, target: "review_comment:12" },
    })
    // A comment seen on this visit counts as seen
    expect(
      fileThreads(timeline(items), new Set(["review_comment:11"])).get("a.ts"),
    ).toEqual({
      count: 2,
      unseen: false,
      target: "review_comment:10",
    })
  })

  test("splits file paths into directory and name, showing old names or paths on renames", () => {
    expect(fileLabel({ path: "src/a.ts" })).toEqual({ dir: "src/", name: "a.ts" })
    expect(fileLabel({ path: "a.ts" })).toEqual({ dir: "", name: "a.ts" })
    expect(fileLabel({ path: "src/b.ts", previousPath: "src/a.ts" })).toEqual({
      dir: "src/",
      name: "a.ts → b.ts",
    })
    expect(fileLabel({ path: "lib/a.ts", previousPath: "src/a.ts" })).toEqual({
      dir: "src/a.ts → lib/",
      name: "a.ts",
    })
  })
})
