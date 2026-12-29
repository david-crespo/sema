import { describe, expect, test } from "vitest"
import { NEWS_FIRST, NEWS_MAX, threadViewItems, toThreadItem } from "./page.ts"
import { NewsEventKind, hasTextToRead, type NewsItem, type ThreadItem } from "./types.ts"
import { timeline } from "../web/timeline.ts"

/** Returns an ISO timestamp `minutes` after a fixed baseline. */
const at = (minutes: number) =>
  new Date(Date.UTC(2026, 10, 20) + minutes * 60_000).toISOString()

const commented = (id: number, minutes: number): NewsItem => ({
  event: "commented",
  id,
  who: "bob",
  at: at(minutes),
  mentionsYou: false,
})

/** Builds a review comment with `id`, optionally replying to `to`. */
const rc = (id: number, minutes: number, to?: number): NewsItem => ({
  event: "review_comment",
  id,
  who: "carol",
  at: at(minutes),
  path: "a.ts",
  line: 1,
  mentionsYou: false,
  ...(to !== undefined && { inReplyTo: to }),
})

/** Generates `n` comments one minute apart starting at `from`, with IDs from `1000 + from`. */
const comments = (n: number, from: number) =>
  Array.from({ length: n }, (_, i) => commented(1000 + from + i, from + i))

const unseen = (events: NewsItem[]) => events.map((e) => toThreadItem(e, false))
const keys = (items: ThreadItem[]) => items.map((e) => e.key)
const seenOf = (items: ThreadItem[], key: string) => items.find((e) => e.key === key)?.seen

describe("threadViewItems", () => {
  test("keeps the newest items up to NEWS_FIRST when there are no review comments", () => {
    const timeline = comments(30, 0)
    const items = threadViewItems(unseen(timeline), false, timeline)
    expect(keys(items)).toEqual(keys(unseen(timeline.slice(-NEWS_FIRST))))
  })

  test("includes an older root review comment as seen and in chronological order when a reply is kept", () => {
    const root = rc(1, -90 * 24 * 60)
    const reply = rc(2, 100, 1)
    const timeline = [root, ...comments(25, 0), reply]
    const items = threadViewItems(unseen(timeline), false, timeline)
    expect(items).toHaveLength(NEWS_FIRST + 1)
    expect(keys(items).slice(0, 2)).toEqual(["review_comment:1", "commented:1006"])
    expect(keys(items).at(-1)).toBe("review_comment:2")
    expect(seenOf(items, "review_comment:1")).toBe(true)
    expect(seenOf(items, "review_comment:2")).toBe(false)
  })

  test("includes the full ancestor chain for a nested review reply", () => {
    const timeline = [rc(1, 0), rc(2, 1, 1), ...comments(25, 2), rc(3, 100, 2)]
    const items = threadViewItems(unseen(timeline), false, timeline)
    expect(keys(items).filter((k) => k.startsWith("review_comment"))).toEqual([
      "review_comment:1",
      "review_comment:2",
      "review_comment:3",
    ])
  })

  test("pulls in nothing when a reply's root is missing from the timeline", () => {
    const timeline = [rc(2, 0, 1), ...comments(25, 1), rc(3, 100, 1)]
    const items = threadViewItems(unseen(timeline), false, timeline)
    expect(keys(items)).toEqual(keys(unseen(timeline.slice(-NEWS_FIRST))))
  })

  test("includes an entire review thread when one new reply arrives, marking older comments seen", () => {
    const thread = [rc(1, 0), ...Array.from({ length: 28 }, (_, i) => rc(2 + i, 1 + i, 1))]
    const reply = rc(30, 100, 1)
    const timeline = [...thread, ...comments(25, 30), reply]
    const items = threadViewItems(unseen(timeline), false, timeline)
    expect(items).toHaveLength(NEWS_FIRST + 29)
    const inThread = items.filter((e) => e.event === "review_comment")
    expect(inThread).toHaveLength(30)
    expect(inThread.filter((e) => !e.seen).map((e) => e.key)).toEqual(["review_comment:30"])
  })

  test("pulls in pre-clear review thread context from the full timeline", () => {
    // Cleared at minute 5, so the root comment is in the timeline but not in news.
    const timeline = [rc(1, 0), ...comments(60, 10), rc(2, 100, 1)]
    const news = timeline.slice(1).map((e) => toThreadItem(e, true))
    const items = threadViewItems(news, true, timeline)
    expect(items).toHaveLength(NEWS_MAX + 1)
    expect(items[0]).toMatchObject({ key: "review_comment:1", seen: true })
  })
})

test("renders a card for an item if and only if hasTextToRead is true", () => {
  const bodies = [
    { body: null, bodyHtml: null },
    { body: "  ", bodyHtml: " " },
    { body: "text", bodyHtml: null },
    { body: null, bodyHtml: "<p>text</p>" },
  ]
  for (const event of NewsEventKind.options)
    for (const body of bodies) {
      const item: ThreadItem = {
        event,
        key: `${event}:1`,
        who: "bob",
        at: at(0),
        url: null,
        mentionsYou: false,
        seen: false,
        ...body,
      }
      // Give reviews a state so timeline() includes them even without a body.
      const shown = { ...item, state: "approved" }
      const cards = timeline([shown]).flatMap((u) =>
        u.kind === "item" ? [u.entry.card] : u.thread.comments.map((c) => c.card),
      )
      expect(cards, `${event} ${JSON.stringify(body)}`).toEqual([hasTextToRead(item)])
    }
})
