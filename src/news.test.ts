import { describe, expect, test } from "vitest"
import { previewText } from "./news.ts"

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
