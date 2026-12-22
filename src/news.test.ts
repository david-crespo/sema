import { describe, expect, test } from "vitest"
import { previewText, rowNews } from "./news.ts"
import type { ThreadItem } from "./types.ts"

describe("previewText", () => {
  test.each([
    ["<p>Not yet.</p><p>One <b>test</b> left.</p>", "Not yet. One test left."],
    ["<blockquote><p>Ship it?</p></blockquote>\n<p>Not yet</p>", "Not yet"],
    ["<blockquote><blockquote>a</blockquote><p>b</p></blockquote><p>c</p>", "c"],
    ["<blockquote><p>Ship it?</p></blockquote>", "Ship it?"],
    ["<p>a &lt; b &amp;&amp; c&#39;s &#x2713; &unknown;</p>", "a < b && c's ✓ &unknown;"],
    ['<p>See <img alt="a > b" src="x"> <a href="y">this</a>.</p>', "See this."],
    ["<ul><li>one</li><li>two</li></ul>", "one two"],
    ['<p><img src="x"></p>', ""],
  ])("%s", (bodyHtml, text) => {
    expect(previewText({ bodyHtml, body: "source" })).toBe(text)
  })

  test("uses the Markdown when there is no HTML, on one line and cut short", () => {
    expect(previewText({ bodyHtml: null, body: "one\n\n  two" })).toBe("one two")
    expect(previewText({ body: "x".repeat(500) })).toHaveLength(200)
    expect(previewText({})).toBe("")
  })
})

describe("rowNews", () => {
  let n = 0
  const item = (
    event: ThreadItem["event"],
    who: string,
    more: Partial<ThreadItem> = {},
  ): ThreadItem => ({
    key: `${event}:${++n}`,
    event,
    who,
    at: "2026-12-01T00:00:00.000Z",
    body: more.preview ?? null,
    bodyHtml: null,
    url: null,
    mentionsYou: false,
    seen: false,
    ...more,
  })
  const said = (who: string, preview: string, more: Partial<ThreadItem> = {}) =>
    item("commented", who, { preview, ...more })
  const news = (items: ThreadItem[], more: Partial<Parameters<typeof rowNews>[0]> = {}) =>
    rowNews({
      items,
      login: "me",
      opened: null,
      mentioned: null,
      failed: [],
      comment: null,
      ...more,
    })
  const post = {
    author: "bob",
    body: "Fixes it",
    bodyHtml: null,
    seen: false,
    mentionsYou: false,
  }

  test("is the newest comment or decision, with how many others are unseen", () => {
    const items = [
      said("bob", "one"),
      said("carol", "two"),
      item("committed", "Bob", { body: "Fix\n\nMore" }),
      said("ci[bot]", "Deployed"),
    ]
    expect(news(items)).toMatchObject({ who: "carol", text: "two", more: 1 })
    const merged = [...items, item("merged", "bob")]
    expect(news(merged)).toMatchObject({ event: "merged", who: "bob", text: "", more: 2 })
  })

  test("is what is addressed to the user before anything newer", () => {
    const later = said("carol", "later")
    const asked = item("review_requested", "bob", { mentionsYou: true })
    expect(news([asked, later])).toMatchObject({ event: "review_requested", more: 1 })
    const assigned = item("assigned", "bob", { assignee: "me" })
    expect(news([assigned, later])).toMatchObject({ event: "assigned", mentionsYou: true })
    const other = item("assigned", "bob", { assignee: "dave" })
    expect(news([other, later])).toMatchObject({ who: "carol", more: 0 })
  })

  test("is about what is unseen until all of it is seen", () => {
    const mention = said("bob", "@me?", { mentionsYou: true, seen: true })
    expect(news([said("carol", "old"), mention])).toMatchObject({ who: "carol", more: 0 })
    const seen = said("carol", "old", { seen: true })
    expect(news([seen, mention])).toMatchObject({ who: "bob", more: 0 })
  })

  test("a new mention without an item takes priority over an older seen mention", () => {
    const old = said("bob", "@me?", { mentionsYou: true, seen: true })
    const mentioned = { seen: false }
    expect(news([old], { mentioned })).toMatchObject({ event: "mentioned", who: null })
    const current = said("carol", "@me!", { mentionsYou: true })
    expect(news([old, current], { mentioned })).toMatchObject({ who: "carol", more: 0 })
  })

  test("counts a review and its comments as one, and says the review unless only a comment has something to say", () => {
    const review = (state: string, more: Partial<ThreadItem> = {}) => {
      const r = item("reviewed", "bob", { state, ...more })
      const c = (preview: string) =>
        item("review_comment", "bob", { review: r.key, preview })
      return [c("first"), c("second"), r]
    }
    expect(news(review("APPROVED"))).toMatchObject({ event: "reviewed", more: 0 })
    expect(news(review("COMMENTED", { preview: "Two notes" }))).toMatchObject({
      event: "reviewed",
      text: "Two notes",
      more: 0,
    })
    expect(news(review("COMMENTED"))).toMatchObject({
      event: "review_comment",
      text: "second",
      more: 0,
    })
  })

  test("is the opening post on a new thread until someone else has something to say", () => {
    const own = [item("committed", "Bob"), said("bob", "A note"), said("ci[bot]", "Built")]
    expect(news(own, { opened: post })).toMatchObject({
      event: "opened",
      who: "bob",
      text: "Fixes it",
      more: 0,
    })
    expect(news([...own, said("carol", "Hm")], { opened: post })).toMatchObject({
      who: "carol",
      more: 0,
    })
    expect(news([item("closed", "bob")], { opened: post })).toMatchObject({
      event: "closed",
    })
  })

  test("is otherwise the newest item, failed runs, the latest comment, or nothing", () => {
    const push = item("committed", "Bob", { body: "Fix it\n\nMore" })
    expect(news([said("ci[bot]", "Built"), push])).toMatchObject({
      text: "Fix it",
      more: 0,
    })
    expect(news([said("bob", "Hm"), push], { failed: ["CI", "Deploy"] })).toMatchObject({
      event: "failed",
      who: "CI, Deploy",
      more: 1,
    })
    const comment = { ...post, url: null }
    expect(news([], { comment })).toMatchObject({ event: "commented", text: "Fixes it" })
    expect(news([item("labeled", "bob")])).toBeNull()
  })
})
