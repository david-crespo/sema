// Scenarios at desktop size: threads of different kinds get activity on the
// fake GitHub, the user reads and acts on them, and the page responds.

import {
  actions,
  addEvents,
  comment,
  event,
  expect,
  holdLiveUpdates,
  inboxCount,
  openThread,
  pauseLiveUpdates,
  putThread,
  reply,
  review,
  row,
  test,
  toast,
} from "./fixtures.ts"
import type { Page } from "@playwright/test"

const timeline = (page: Page) => page.locator(".timeline")

/** A timeline item (a one-line event or a comment card) containing `text` */
const item = (page: Page, text: string | RegExp) =>
  timeline(page).locator(".event-line, .event-card").filter({ hasText: text })

/** A review thread containing `text`, with its location, diff, and comments */
const thread = (page: Page, text: string | RegExp) =>
  timeline(page).locator(".review-thread").filter({ hasText: text })

/** Expect the timeline to show `texts` in this order */
async function expectOrder(page: Page, texts: string[]) {
  const all = await timeline(page).innerText()
  const at = texts.map((t) => all.indexOf(t))
  expect(
    at.every((i, n) => i >= 0 && (n === 0 || i > at[n - 1]!)),
    `${texts} in order`,
  ).toBe(true)
}

/** A promise for the page hearing that thread `id` left the inbox */
const heardGone = (page: Page, id: string) =>
  page.waitForResponse(
    async (r) =>
      new URL(r.url()).pathname === "/api/inbox" &&
      !(await r.json()).rows.some((t: { id: string }) => t.id === id),
  )

test.describe("the list", () => {
  test("shows each thread's repo, number, and state, with the inbox's count", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "a", title: "Crash on save", kind: "Issue", number: 12 })
    putThread(github, { id: "b", title: "Old bug", kind: "Issue", state: "closed" })
    putThread(github, { id: "c", title: "Add caching", state: "merged" })
    putThread(github, {
      id: "d",
      title: "Try a new parser",
      repo: "acme/parser",
      state: "draft",
    })
    const sema = await start()
    await page.goto(sema.url)

    await expect(inboxCount(page)).toHaveText("4")
    await expect(row(page, "Crash on save")).toContainText("widgets")
    await expect(row(page, "Crash on save")).toContainText("#12")
    await expect(row(page, "Old bug")).toContainText(/closed/i)
    await expect(row(page, "Add caching")).toContainText(/merged/i)
    await expect(row(page, "Try a new parser")).toContainText("parser")
    await expect(row(page, "Try a new parser")).toContainText(/draft/i)
    // sema runs in simulate mode, and says so
    await expect(page.getByText(/simulate/i)).toBeVisible()
  })

  test("the list and its count are there as soon as the page loads, with no wait for sema", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "a", title: "Crash on save" })
    putThread(github, { id: "b", title: "Add caching" })
    const sema = await start()
    // Note whether the page ever says it is loading
    await page.addInitScript(() => {
      new MutationObserver(() => {
        if (document.body?.textContent?.includes("Loading inbox")) {
          Object.assign(window, { saidLoading: true })
        }
      }).observe(document, { childList: true, subtree: true, characterData: true })
    })
    const updates = await pauseLiveUpdates(page)
    updates.pause()
    await page.goto(sema.url)

    await expect(inboxCount(page)).toHaveText("2")
    await expect(row(page, "Crash on save")).toBeVisible()
    await expect(row(page, "Add caching")).toBeVisible()
    expect(await page.evaluate(() => "saidLoading" in window)).toBe(false)
    updates.resume()
  })

  test("a thread opens from the list with its activity and no loading state", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, {
      id: "a",
      title: "Crash on save",
      events: [comment("bob", "It crashes for me too")],
    })
    putThread(github, {
      id: "b",
      title: "Add caching",
      events: [comment("carol", "Looks good")],
    })
    const sema = await start()
    // Note whether the page ever says it is loading
    await page.addInitScript(() => {
      new MutationObserver(() => {
        if (document.body?.textContent?.includes("Loading")) {
          Object.assign(window, { saidLoading: true })
        }
      }).observe(document, { childList: true, subtree: true, characterData: true })
    })
    let delay = 100
    let requests = 0
    await page.route("**/api/thread**", async (route) => {
      requests++
      await new Promise((r) => setTimeout(r, delay))
      await route.continue()
    })
    await page.goto(sema.url)

    // Hovering the row starts the fetch. A click keeps the list up until the
    // fetch finishes.
    await row(page, "Crash on save").hover()
    await expect.poll(() => requests).toBe(1)
    await row(page, "Crash on save").click()
    await expect(page.getByText("It crashes for me too")).toBeVisible()
    expect(requests).toBe(1)
    expect(await page.evaluate(() => "saidLoading" in window)).toBe(false)

    // Content that is slow to come doesn't keep the thread from opening
    await page.getByRole("button", { name: /inbox/i }).click()
    delay = 1000
    await row(page, "Add caching").click()
    await expect(page.getByText(/loading activity/i)).toBeVisible()
    await expect(page.getByText("Looks good")).toBeVisible()
  })

  test("the Done list opens with its rows and no loading state", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "a", title: "Crash on save" })
    putThread(github, { id: "b", title: "Bump serde" })
    const sema = await start({
      filters: { rules: [{ id: "bumps", name: "Dependency bumps", title: ["bump"] }] },
    })
    // Note whether the page ever says it is loading
    await page.addInitScript(() => {
      new MutationObserver(() => {
        if (document.body?.textContent?.includes("Loading")) {
          Object.assign(window, { saidLoading: true })
        }
      }).observe(document, { childList: true, subtree: true, characterData: true })
    })
    let requests = 0
    await page.route("**/api/done**", async (route) => {
      requests++
      await new Promise((r) => setTimeout(r, 100))
      await route.continue()
    })
    await page.goto(sema.url)
    await expect(inboxCount(page)).toHaveText("1")

    // Hovering the tab starts the fetch. A click keeps the inbox up until the
    // fetch finishes.
    const tab = page.getByRole("link", { name: "Done", exact: true })
    await tab.hover()
    await expect.poll(() => requests).toBe(1)
    await tab.click()
    await expect(page.locator(".thread-list .thread-row")).toHaveText(/Bump serde/)
    expect(requests).toBe(1)
    expect(await page.evaluate(() => "saidLoading" in window)).toBe(false)
  })

  test("a thread that arrives after a reload appears, and the count goes up", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "a", title: "Crash on save" })
    const sema = await start()
    await page.goto(sema.url)
    await page.reload()
    await expect(inboxCount(page)).toHaveText("1")

    putThread(github, { id: "b", title: "Add caching" })
    await sema.sync()
    await expect(row(page, "Add caching")).toBeVisible()
    await expect(inboxCount(page)).toHaveText("2")
  })

  test("an empty inbox says so", async ({ page, start }) => {
    const sema = await start()
    await page.goto(sema.url)
    await expect(page.getByText(/inbox is clear/i)).toBeVisible()
  })
})

test.describe("moving around", () => {
  test("a thread opens from a direct link, from the list, and goes back with either back button", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, {
      id: "a",
      title: "Crash on save",
      kind: "Issue",
      events: [comment("bob", "Stack trace attached", 20)],
    })
    putThread(github, { id: "b", title: "Add caching" })
    const sema = await start()

    await page.goto(`${sema.url}thread/a`)
    await expect(page.getByRole("heading", { name: "Crash on save" })).toBeVisible()
    await expect(page.getByText("Stack trace attached")).toBeVisible()
    await page.getByRole("button", { name: /inbox/i }).click()
    await expect(row(page, "Add caching")).toBeVisible()

    await openThread(page, "Crash on save")
    await expect(page).toHaveURL(/\/thread\/a$/)
    await page.getByRole("button", { name: /inbox/i }).click()
    await expect(row(page, "Crash on save")).toBeVisible()
    await expect(page).not.toHaveURL(/\/thread/)

    await openThread(page, "Crash on save")
    await page.goBack()
    await expect(row(page, "Crash on save")).toBeVisible()
    await page.goForward()
    await expect(page.getByRole("heading", { name: "Crash on save" })).toBeVisible()
  })

  test("a thread's page shows its timeline as soon as it loads, with no wait for sema", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, {
      id: "a",
      title: "Crash on save",
      kind: "Issue",
      events: [comment("bob", "Stack trace attached", 20)],
    })
    const sema = await start()
    // Hold every request the page makes for data until the end
    const end = Promise.withResolvers<void>()
    await page.route(
      (url) => url.pathname.startsWith("/api/"),
      async (route) => {
        if (route.request().method() === "GET") await end.promise
        await route.continue().catch(() => {})
      },
    )

    await page.goto(`${sema.url}thread/a`)
    await expect(page.getByRole("heading", { name: "Crash on save" })).toBeVisible()
    await expect(page.getByText("Stack trace attached")).toBeVisible()
    end.resolve()
  })

  test("a link to a thread sema doesn't have says it can't be loaded", async ({
    page,
    start,
    allowErrors,
  }) => {
    allowErrors(/status of 404/)
    const sema = await start()
    await page.goto(`${sema.url}thread/nope`)
    await expect(page.getByText(/couldn't load thread/i)).toBeVisible()
    await expect(page.getByRole("button", { name: /retry/i })).toBeVisible()
  })

  test("a link to a thread from before paths lands on the thread at its new address", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "a", title: "Crash on save" })
    const sema = await start()

    await page.goto(`${sema.url}#thread/a`)
    await expect(page.getByRole("heading", { name: "Crash on save" })).toBeVisible()
    await expect(page).toHaveURL(`${sema.url}thread/a`)
  })

  test("a row opened in a new tab shows its thread there and leaves the list as it was", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "a", title: "Crash on save" })
    putThread(github, { id: "b", title: "Add caching" })
    const sema = await start()
    await page.goto(sema.url)

    const opened = page.context().waitForEvent("page")
    await row(page, "Crash on save").click({ modifiers: ["ControlOrMeta"] })
    const tab = await opened
    await expect(tab.getByRole("heading", { name: "Crash on save" })).toBeVisible()
    await expect(tab).toHaveURL(`${sema.url}thread/a`)
    await tab.close()
    await expect(row(page, "Add caching")).toBeVisible()
    await expect(page).toHaveURL(sema.url)
  })
})

test.describe("reading a thread", () => {
  test("a PR review with inline comments, pushes, and a merge shows each as new activity", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, {
      id: "pr",
      title: "Speed up the parser",
      state: "merged",
      reason: "review_requested",
      body: "Parses in one pass.",
      events: [
        event("review_requested", "alice", 60, { requested: "me" }),
        event("committed", "alice", 50, {
          sha: "abc1234",
          body: "Handle empty files\n\nAlso tests",
        }),
        event("head_ref_force_pushed", "alice", 40),
        event("reviewed", "bob", 30, {
          state: "CHANGES_REQUESTED",
          body: "A few things to fix",
          bodyHtml: "<p>A few things to fix</p>",
        }),
        event("review_comment", "bob", 29, {
          path: "src/parse.ts",
          line: 42,
          diffHunk: "@@ -40,3 +40,3 @@\n context\n-let i = 1\n+let i = 0",
          body: "Off by one here",
          bodyHtml: "<p>Off by one here</p>",
        }),
        event("reviewed", "carol", 10, { state: "APPROVED" }),
        event("merged", "carol", 5),
      ],
    })
    const sema = await start()
    await page.goto(sema.url)
    await openThread(page, "Speed up the parser")

    await expect(page.getByTitle("New activity")).toBeVisible()
    await expect(item(page, /requested review from you/i)).toContainText("alice")
    await expect(item(page, /handle empty files/i)).toContainText("alice")
    await expect(item(page, /force-pushed/i)).toContainText("alice")
    await expect(item(page, /requested changes/i)).toContainText("A few things to fix")
    // The location and diff belong to the comment's thread, not its own card
    await expect(thread(page, "Off by one here")).toContainText("src/parse.ts:42")
    await expect(thread(page, "Off by one here")).toContainText("let i = 0")
    await expect(item(page, /approved/i)).toContainText("carol")
    await expect(item(page, /merged/i)).toContainText("carol")
  })

  test("an issue closed and reopened shows the comments and both changes", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, {
      id: "iss",
      title: "Crash on save",
      kind: "Issue",
      reason: "author",
      events: [
        comment("bob", "Fixed in main", 30),
        event("closed", "bob", 29),
        comment("carol", "Still happens on 2.1", 10),
        event("reopened", "carol", 9),
      ],
    })
    const sema = await start()
    await page.goto(sema.url)
    await openThread(page, "Crash on save")

    await expect(item(page, "Fixed in main")).toContainText("bob")
    await expect(item(page, /closed/i)).toContainText("bob")
    await expect(item(page, "Still happens on 2.1")).toContainText("carol")
    await expect(item(page, /reopened/i)).toContainText("carol")
    // Comments can be folded with the caret and opened again
    const toggle = page.getByRole("button", { name: /carol/ })
    await toggle.click()
    await expect(page.getByText("Still happens on 2.1")).toBeHidden()
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await toggle.click()
    await expect(page.getByText("Still happens on 2.1")).toBeVisible()
  })

  test("a long opening post is cut off until Show more; one that nearly fits, or one with no activity, is shown whole", async ({
    page,
    github,
    start,
  }) => {
    const long = Array.from({ length: 20 }, (_, i) => `Paragraph ${i + 1} of the plan.`)
    putThread(github, {
      id: "long",
      title: "Plan for 2.0",
      body: long.join("\n\n"),
      events: [comment("bob", "Sounds good", 5)],
    })
    putThread(github, {
      id: "short",
      title: "Typo in docs",
      body: long.slice(0, 8).join("\n\n"),
      events: [comment("bob", "Thanks", 5)],
    })
    putThread(github, {
      id: "solo",
      title: "Roadmap",
      body: long.slice(0, 12).join("\n\n"),
    })
    const sema = await start()
    await page.goto(sema.url)

    await openThread(page, "Plan for 2.0")
    const post = page.locator(".body-preview")
    const before = (await post.boundingBox())!.height
    await page.getByRole("button", { name: /show more/i }).click()
    await expect(page.getByRole("button", { name: /show less/i })).toHaveAttribute(
      "aria-expanded",
      "true",
    )
    expect((await post.boundingBox())!.height).toBeGreaterThan(before)
    await page.getByRole("button", { name: /show less/i }).click()
    await expect(page.getByRole("button", { name: /show more/i })).toBeVisible()

    await page.goBack()
    await openThread(page, "Typo in docs")
    // Over the 200px cutoff by less than half of it, so shown whole
    expect((await post.boundingBox())!.height).toBeGreaterThan(200)
    await expect(page.getByText("Paragraph 8 of the plan.")).toBeVisible()
    await expect(page.getByRole("button", { name: /show more/i })).toHaveCount(0)

    await page.goBack()
    await openThread(page, "Roadmap")
    await expect(page.getByText("Paragraph 12 of the plan.")).toBeInViewport()
    await expect(page.getByRole("button", { name: /show more/i })).toHaveCount(0)
  })

  test("a release with no timeline shows its latest comment", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, {
      id: "rel",
      title: "v2.0.0",
      kind: "Release",
      comment: { who: "dave", body: "Release notes look good" },
    })
    const sema = await start()
    await page.goto(sema.url)
    await openThread(page, "v2.0.0")
    await expect(page.getByText(/latest comment/i)).toBeVisible()
    await expect(page.getByText("Release notes look good")).toBeVisible()
  })
})

test.describe("review threads", () => {
  const rename = {
    path: "src/cache.ts",
    line: 12,
    code: "let c = {}",
    body: "Rename to cache",
  }
  const tests = { path: "src/cache.test.ts", line: 3, code: "test()", body: "Needs a test" }

  test("a review with two threads shows each thread's location once, with its comments beneath", async ({
    page,
    github,
    start,
  }) => {
    const [first, second, verdict] = review("bob", 30, {
      state: "CHANGES_REQUESTED",
      body: "Two things",
      comments: [rename, tests],
    })
    putThread(github, {
      id: "pr",
      title: "Add caching",
      events: [first!, second!, verdict!, ...reply(first!, "alice", "Renamed it", 10)],
    })
    const sema = await start()
    await page.goto(sema.url)
    await openThread(page, "Add caching")

    await expect(item(page, /requested changes/i)).toContainText("Two things")
    await expect(thread(page, "Rename to cache")).toContainText("src/cache.ts:12")
    await expect(thread(page, "Rename to cache")).toContainText("let c = {}")
    await expect(thread(page, "Rename to cache")).toContainText("Renamed it")
    await expect(thread(page, "Needs a test")).toContainText("src/cache.test.ts:3")
    await expect(page.getByText("src/cache.ts:12")).toHaveCount(1)
    await expect(page.getByText("let c = {}")).toHaveCount(1)
  })

  test("a review with nothing but its thread's comments adds no line of its own, while an approval does", async ({
    page,
    github,
    start,
  }) => {
    const [root, verdict] = review("bob", 30, { comments: [rename] })
    const [approvalReply, approval] = reply(root!, "carol", "Looks right now", 5)
    putThread(github, {
      id: "pr",
      title: "Add caching",
      events: [
        root!,
        verdict!,
        ...reply(root!, "alice", "Renamed it", 10),
        approvalReply!,
        { ...approval!, state: "APPROVED" },
      ],
    })
    const sema = await start()
    await page.goto(sema.url)
    await openThread(page, "Add caching")

    await expect(thread(page, "Rename to cache")).toContainText("Renamed it")
    await expect(thread(page, "Rename to cache")).toContainText("Looks right now")
    // The thread shows bob's and alice's comments, so their reviews add nothing
    await expect(item(page, /reviewed/)).toHaveCount(0)
    await expect(item(page, /approved/)).toContainText("carol")
  })

  test("a new reply to a thread read before shows under it with the new activity, earlier comments folded", async ({
    page,
    github,
    start,
  }) => {
    const [root, verdict] = review("bob", 60, { body: "One note", comments: [rename] })
    putThread(github, {
      id: "pr",
      title: "Add caching",
      events: [root!, verdict!, comment("carol", "Ship it?", 50)],
    })
    const sema = await start()
    await page.goto(sema.url)
    await openThread(page, "Add caching")
    await expect.poll(() => sema.store.seenKeys("pr").size).toBe(3)
    await page.getByRole("button", { name: /inbox/i }).click()

    addEvents(github, "pr", [
      comment("dave", "One more thing", 3),
      ...reply(root!, "alice", "Renamed it", 2),
    ])
    await sema.sync()
    await openThread(page, "Add caching")

    await expect(thread(page, "Renamed it")).toContainText("src/cache.ts:12")
    await expect(page.getByText("Rename to cache")).toBeHidden()
    await expect(page.getByText("Ship it?")).toBeHidden()
    await expectOrder(page, ["src/cache.ts:12", "Renamed it", "One more thing"])
    await page.getByRole("button", { name: /1 earlier comment/i }).click()
    await expect(thread(page, "Renamed it")).toContainText("Rename to cache")
  })

  test("a new reply in a thread from before 20 other comments shows the thread's start, folded", async ({
    page,
    github,
    start,
  }) => {
    const [root, verdict] = review("bob", 120, { comments: [rename] })
    const chatter = Array.from({ length: 22 }, (_, i) =>
      comment("carol", `Status update ${i + 1}`, 100 - i),
    )
    putThread(github, {
      id: "pr",
      title: "Add caching",
      events: [root!, verdict!, ...chatter, ...reply(root!, "alice", "Renamed it", 2)],
    })
    const sema = await start()
    await page.goto(sema.url)
    await openThread(page, "Add caching")

    await expect(thread(page, "Renamed it")).toContainText("src/cache.ts:12")
    await expect(page.getByText("Rename to cache")).toBeHidden()
    await expectOrder(page, ["src/cache.ts:12", "Renamed it", "Status update 22"])
    await page.getByRole("button", { name: /1 earlier comment/i }).click()
    await expect(thread(page, "Renamed it")).toContainText("Rename to cache")
  })

  test("a thread with nothing new is one folded line that opens", async ({
    page,
    github,
    start,
  }) => {
    const [root, verdict] = review("bob", 60, { comments: [rename] })
    putThread(github, {
      id: "pr",
      title: "Add caching",
      events: [root!, verdict!, ...reply(root!, "alice", "Renamed it", 50)],
    })
    const sema = await start()
    await page.goto(sema.url)
    await openThread(page, "Add caching")
    // The two comments, and the two reviews, which have no line of their own
    // and count as seen once the thread opens
    await expect.poll(() => sema.store.seenKeys("pr").size).toBe(4)
    await page.getByRole("button", { name: /inbox/i }).click()

    addEvents(github, "pr", [comment("dave", "One more thing", 3)])
    await sema.sync()
    await openThread(page, "Add caching")

    const line = page.getByRole("button", { name: /src\/cache\.ts:12/ })
    await expect(line).toHaveAttribute("aria-expanded", "false")
    await expect(line).toContainText(/2 comments, last alice/)
    await expect(page.getByText("Rename to cache")).toBeHidden()
    await line.click()
    await expect(page.getByText("Rename to cache")).toBeVisible()
    await expect(page.getByText("Renamed it")).toBeVisible()
  })

  test("a resolved thread says so, and starts open while it has new comments and folded after", async ({
    page,
    github,
    start,
  }) => {
    const [root, verdict] = review("bob", 60, { comments: [rename] })
    const { repo, number } = putThread(github, {
      id: "pr",
      title: "Add caching",
      events: [root!, verdict!, ...reply(root!, "alice", "Renamed it", 2)],
    })
    github.state.resolved[`${repo}#${number}`] = [root!.id!]
    const sema = await start()
    await page.goto(sema.url)
    await openThread(page, "Add caching")

    const line = page.getByRole("button", { name: /src\/cache\.ts:12/ })
    await expect(line).toHaveAttribute("aria-expanded", "true")
    await expect(line).toContainText("Resolved · 2 comments, last alice · 2 new")
    await expect(page.getByText("Renamed it")).toBeVisible()
    // Its two comments are seen, and the two reviews, which have no line of
    // their own
    await expect.poll(() => sema.store.seenKeys("pr").size).toBe(4)

    await page.getByRole("button", { name: "← Inbox" }).click()
    await openThread(page, "Add caching")
    await expect(line).toHaveAttribute("aria-expanded", "false")
    await expect(line).toContainText("Resolved · 2 comments, last alice")
    await expect(line).not.toContainText("new")
    await expect(page.getByText("Renamed it")).toBeHidden()
  })

  test("ordinary comments stay in time order around the threads", async ({
    page,
    github,
    start,
  }) => {
    const [root, verdict] = review("bob", 40, { body: "Some notes", comments: [rename] })
    putThread(github, {
      id: "pr",
      title: "Add caching",
      events: [
        comment("carol", "First comment", 50),
        root!,
        verdict!,
        comment("carol", "Second comment", 30),
        ...reply(root!, "alice", "Renamed it", 20),
        comment("carol", "Third comment", 10),
      ],
    })
    const sema = await start()
    await page.goto(sema.url)
    await openThread(page, "Add caching")

    // The thread sits at the time of its newest reply, its comments oldest first
    await expectOrder(page, [
      "Third comment",
      "Rename to cache",
      "Renamed it",
      "Second comment",
      "Some notes",
      "First comment",
    ])
  })
})

test.describe("seen and new activity", () => {
  test("items read on a first visit are folded when new activity arrives, and the new comment is open", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, {
      id: "s",
      title: "Flaky test in CI",
      kind: "Issue",
      events: [comment("bob", "I can reproduce this on main", 20)],
    })
    const sema = await start()
    await page.goto(sema.url)
    await openThread(page, "Flaky test in CI")
    await expect.poll(() => sema.store.seenKeys("s").size).toBe(1)
    await page.getByRole("button", { name: /inbox/i }).click()

    addEvents(github, "s", [comment("carol", "Fixed by pinning the runner", 1)])
    await sema.sync()
    await openThread(page, "Flaky test in CI")

    await expect(page.getByText(/new activity/i)).toBeVisible()
    await expect(page.getByText("Fixed by pinning the runner")).toBeVisible()
    await expect(page.getByText("I can reproduce this on main")).toBeHidden()
    const seen = page.getByRole("button", { name: /bob/ })
    await expect(seen).toHaveAttribute("aria-expanded", "false")
    await seen.click()
    await expect(page.getByText("I can reproduce this on main")).toBeVisible()
  })

  test("a row has a dot until its thread is opened with everything in it seen", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, {
      id: "s",
      title: "Flaky test in CI",
      kind: "Issue",
      events: [comment("bob", "I can reproduce this on main", 20)],
    })
    putThread(github, { id: "rel", title: "v2.0.0", kind: "Release" })
    const sema = await start()
    await page.goto(sema.url)
    const dot = (title: string) =>
      row(page, title).getByRole("img", { name: "Unseen activity" })
    await expect(dot("Flaky test in CI")).toBeVisible()
    await expect(dot("v2.0.0")).toBeVisible()

    // A release has nothing to read, so the dot goes as soon as the list
    // shows again
    await openThread(page, "v2.0.0")
    await page.getByRole("button", { name: /inbox/i }).click()
    await expect(dot("v2.0.0")).toHaveCount(0)
    await expect(dot("Flaky test in CI")).toBeVisible()

    await openThread(page, "Flaky test in CI")
    await expect.poll(() => sema.store.seenKeys("s").size).toBe(1)
    await page.getByRole("button", { name: /inbox/i }).click()
    await expect(dot("Flaky test in CI")).toHaveCount(0)
  })

  test("rows with nothing to read count as seen on open, and a comment only once it is on screen", async ({
    page,
    github,
    start,
  }) => {
    const commits = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        event("committed", "alice", 100 - i, { sha: `c${i}`, body: `Step ${i + 1}.` }),
      )
    putThread(github, { id: "c", title: "Split the parser", events: commits(20) })
    putThread(github, {
      id: "m",
      title: "Merge the caches",
      events: [comment("bob", "Should this wait for the release?", 120), ...commits(19)],
    })
    const sema = await start()
    // Short enough that the oldest of 20 items is below the fold
    await page.setViewportSize({ width: 1280, height: 500 })
    await page.goto(sema.url)
    const dot = (title: string) =>
      row(page, title).getByRole("img", { name: "Unseen activity" })

    // The oldest commits are below the fold, and seen all the same
    await openThread(page, "Split the parser")
    await expect(item(page, "Step 1.")).not.toBeInViewport()
    await expect.poll(() => sema.store.seenKeys("c").size).toBe(20)
    await page.getByRole("button", { name: /inbox/i }).click()
    await expect(dot("Split the parser")).toHaveCount(0)

    // The comment below the fold keeps the dot until it has been on screen
    await openThread(page, "Merge the caches")
    const below = item(page, "Should this wait")
    await expect(below).not.toBeInViewport()
    await expect.poll(() => sema.store.seenKeys("m").size).toBe(19)
    await page.getByRole("button", { name: /inbox/i }).click()
    await expect(dot("Merge the caches")).toBeVisible()

    await openThread(page, "Merge the caches")
    await below.scrollIntoViewIfNeeded()
    await expect.poll(() => sema.store.seenKeys("m").size).toBe(20)
    await page.getByRole("button", { name: /inbox/i }).click()
    await expect(dot("Merge the caches")).toHaveCount(0)
  })

  test("seen items are sent again after the server fails to record them", async ({
    page,
    github,
    start,
    allowErrors,
  }) => {
    allowErrors(/status of 500/)
    putThread(github, {
      id: "s",
      title: "Flaky test in CI",
      events: [comment("bob", "I can reproduce this on main", 20)],
    })
    const sema = await start()
    let failures = 0
    await page.route("**/api/seen", (route) =>
      failures++ ? route.continue() : route.fulfill({ status: 500, body: "disk full" }),
    )
    await page.clock.install()
    await page.goto(sema.url)
    await openThread(page, "Flaky test in CI")

    await expect.poll(() => failures).toBe(1)
    expect(sema.store.seenKeys("s").size).toBe(0)
    await page.clock.fastForward("00:30")
    await expect.poll(() => sema.store.seenKeys("s").size).toBe(1)
  })

  test("after Done, new activity brings the thread back with what's new above the earlier activity, collapsed", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, {
      id: "x",
      title: "Crash on save",
      kind: "Issue",
      events: [comment("bob", "Stack trace attached", 30)],
    })
    const sema = await start()
    await page.goto(sema.url)
    await openThread(page, "Crash on save")
    const gone = heardGone(page, "x")
    await page.getByRole("button", { name: "Done", exact: true }).click()
    await expect(row(page, "Crash on save")).toHaveCount(0)
    await gone
    await sema.settle()

    addEvents(github, "x", [comment("carol", "Still happens on 2.1", 1)])
    await sema.sync()
    await openThread(page, "Crash on save")
    await expect(page.getByText("Still happens on 2.1")).toBeVisible()
    const cards = page.locator(".timeline .event-card")
    await expect(cards).toHaveCount(2)
    await expect(cards.nth(0)).toContainText("carol")
    await expect(cards.nth(0)).not.toHaveClass(/is-collapsed/)
    await expect(cards.nth(1)).toContainText("bob")
    await expect(cards.nth(1)).toHaveClass(/is-collapsed/)
  })

  test("a thread marked done just before new activity arrives comes back when the page hears of it", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, {
      id: "x",
      title: "Crash on save",
      kind: "Issue",
      events: [comment("bob", "Stack trace attached", 30)],
    })
    const sema = await start()
    const updates = await pauseLiveUpdates(page)
    await page.goto(sema.url)
    await openThread(page, "Crash on save")

    // The page hears of nothing until after the new activity is synced
    updates.pause()
    await page.getByRole("button", { name: "Done", exact: true }).click()
    await expect(toast(page).getByRole("button", { name: /undo/i })).toBeVisible()
    addEvents(github, "x", [comment("carol", "Still happens on 2.1", 1)])
    await sema.sync()
    expect(sema.store.inboxRows().map((r) => r.id)).toContain("x")
    updates.resume()

    await expect(row(page, "Crash on save")).toBeVisible()
  })
})

test.describe("acting on threads", () => {
  test("Done and Unsubscribe on several threads in a row each clear and record their own thread, and Undo restores only the last", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "a", title: "Crash on save", kind: "Issue" })
    putThread(github, { id: "b", title: "Add caching" })
    putThread(github, { id: "c", title: "Release checklist", kind: "Issue" })
    putThread(github, { id: "d", title: "Unrelated thread" })
    const sema = await start()
    await page.goto(sema.url)

    await openThread(page, "Crash on save")
    await page.getByRole("button", { name: "Done", exact: true }).click()
    await expect(row(page, "Crash on save")).toHaveCount(0)
    await expect(row(page, "Add caching")).toBeVisible()
    await expect(toast(page)).toContainText(/done/i)
    await expect(toast(page).getByRole("button", { name: /undo/i })).toBeVisible()

    await openThread(page, "Add caching")
    await page.getByRole("button", { name: "Unsubscribe", exact: true }).click()
    await expect(row(page, "Add caching")).toHaveCount(0)
    await expect(toast(page)).toContainText(/unsubscribed/i)

    await openThread(page, "Release checklist")
    await page.getByRole("button", { name: "Done", exact: true }).click()
    await expect(row(page, "Release checklist")).toHaveCount(0)
    await expect(inboxCount(page)).toHaveText("1")

    await toast(page).getByRole("button", { name: /undo/i }).click()
    await expect(toast(page)).toContainText(/undone/i)
    await expect(row(page, "Release checklist")).toBeVisible()
    await expect(row(page, "Crash on save")).toHaveCount(0)
    await expect(row(page, "Add caching")).toHaveCount(0)
    expect(await actions(sema, "a")).toEqual([["done", "user"]])
    expect(await actions(sema, "b")).toEqual([
      ["unsubscribe", "user"],
      ["done", "user"],
    ])
    expect(await actions(sema, "c")).toEqual([])
    expect(await actions(sema, "d")).toEqual([])
  })

  test("a row under the mouse has Done and Unsubscribe buttons that act on its thread without opening it", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "a", title: "Crash on save", kind: "Issue" })
    putThread(github, { id: "b", title: "Add caching" })
    putThread(github, { id: "r", title: "v2.0.0", kind: "Release" })
    const sema = await start()
    await page.goto(sema.url)
    const button = (title: string, name: string) =>
      page
        .locator(".row-wrap")
        .filter({ has: page.getByRole("link", { name: title }) })
        .getByRole("button", { name })

    await expect(button("Crash on save", "Done")).not.toBeVisible()
    await row(page, "Crash on save").hover()
    await expect(button("Add caching", "Done")).not.toBeVisible()
    await button("Crash on save", "Done").click()
    await expect(row(page, "Crash on save")).toHaveCount(0)
    await expect(toast(page)).toContainText(/marked done: crash on save/i)

    await row(page, "Add caching").hover()
    await button("Add caching", "Unsubscribe").click()
    await expect(row(page, "Add caching")).toHaveCount(0)
    await expect(toast(page)).toContainText(/unsubscribed: add caching/i)

    await row(page, "v2.0.0").hover()
    await expect(button("v2.0.0", "Done")).toBeVisible()
    await expect(button("v2.0.0", "Unsubscribe")).toHaveCount(0)
    await expect(page).toHaveURL(sema.url)
    expect(await actions(sema, "a")).toEqual([["done", "user"]])
    expect(await actions(sema, "b")).toEqual([
      ["unsubscribe", "user"],
      ["done", "user"],
    ])
    expect(await actions(sema, "r")).toEqual([])
  })

  test("Undo is offered until just before the server's send deadline, and no later", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "a", title: "Crash on save" })
    const sema = await start({ undoMs: 2000 })
    await page.goto(sema.url)
    await openThread(page, "Crash on save")

    const acted = page.waitForResponse("**/api/act")
    await page.getByRole("button", { name: "Done", exact: true }).click()
    const response = await acted
    const sentAt = Date.now()
    const { undoMs } = (await response.json()) as { undoMs: number }
    await expect(toast(page).getByRole("button", { name: /undo/i })).toBeVisible()
    // Check every frame, so the time measured is when the button went away
    await page.waitForFunction(
      () =>
        ![...document.querySelectorAll("button")].some(
          (b) => /undo/i.test(b.textContent ?? "") && b.checkVisibility(),
        ),
      null,
      { polling: "raf" },
    )
    const offeredMs = Date.now() - sentAt
    expect(offeredMs).toBeLessThan(undoMs)
    expect(offeredMs).toBeGreaterThan(undoMs - 1000)
  })

  test("Undo after the deadline says it is too late, and the thread stays done", async ({
    page,
    github,
    start,
    allowErrors,
  }) => {
    allowErrors(/status of 409/)
    putThread(github, { id: "a", title: "Crash on save" })
    const sema = await start()
    await page.clock.install()
    await page.goto(sema.url)
    await openThread(page, "Crash on save")

    // The page's timers stall, as in a background tab, while sema sends
    await page.clock.pauseAt(Date.now() + 1000)
    await page.getByRole("button", { name: "Done", exact: true }).click()
    expect(await actions(sema, "a")).toEqual([["done", "user"]])
    await toast(page).getByRole("button", { name: /undo/i }).click()
    await expect(toast(page)).toContainText(/too late to undo: already recorded/i)
    await expect(row(page, "Crash on save")).toHaveCount(0)
    expect(await actions(sema, "a")).toEqual([["done", "user"]])
  })

  test("Undo after Done while new activity arrives lists the thread once, with the new activity", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, {
      id: "x",
      title: "Crash on save",
      kind: "Issue",
      events: [comment("bob", "Stack trace attached", 30)],
    })
    const sema = await start()
    const updates = await pauseLiveUpdates(page)
    await page.goto(sema.url)
    await openThread(page, "Crash on save")

    updates.pause()
    await page.getByRole("button", { name: "Done", exact: true }).click()
    const undo = toast(page).getByRole("button", { name: /undo/i })
    await expect(undo).toBeVisible()
    addEvents(github, "x", [comment("carol", "Still happens on 2.1", 1)])
    await sema.sync()
    await undo.click()
    await expect(toast(page)).toContainText(/undone/i)
    updates.resume()

    await expect(row(page, "Crash on save")).toHaveCount(1)
    expect(await actions(sema, "x")).toEqual([])
    await openThread(page, "Crash on save")
    await expect(page.getByText("Still happens on 2.1")).toBeVisible()
  })

  test("an action sema fails to record leaves the thread in the list and says so", async ({
    page,
    github,
    start,
    allowErrors,
  }) => {
    allowErrors(/status of 500/)
    putThread(github, { id: "a", title: "Crash on save", kind: "Issue" })
    const sema = await start()
    await page.route("**/api/act", (route) =>
      route.fulfill({ status: 500, body: "disk full" }),
    )
    await page.goto(sema.url)
    await openThread(page, "Crash on save")

    await page.getByRole("button", { name: "Done", exact: true }).click()
    await expect(toast(page)).toContainText(/couldn't mark done/i)
    await expect(row(page, "Crash on save")).toBeVisible()
    expect(await actions(sema, "a")).toEqual([])
  })

  test("an action sema refuses leaves the thread in the list and says so plainly", async ({
    page,
    github,
    start,
    allowErrors,
  }) => {
    allowErrors(/status of 400/)
    putThread(github, { id: "a", title: "Crash on save", kind: "Issue" })
    const sema = await start()
    await page.route("**/api/act", (route) =>
      route.fulfill({ status: 400, json: { ok: false, unknown: ["a"] } }),
    )
    await page.goto(sema.url)
    await openThread(page, "Crash on save")

    await page.getByRole("button", { name: "Done", exact: true }).click()
    await expect(toast(page)).toContainText(/couldn't mark done/i)
    await expect(toast(page)).not.toContainText("{")
    await expect(row(page, "Crash on save")).toBeVisible()
    expect(await actions(sema, "a")).toEqual([])
  })

  test("threads acted on stay out of the list while sema is slow to record them, as other threads arrive", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "a", title: "Crash on save", kind: "Issue" })
    putThread(github, { id: "b", title: "Add caching" })
    const sema = await start()
    const recorded = Promise.withResolvers<void>()
    await page.route("**/api/act", async (route) => {
      await recorded.promise
      await route.continue()
    })
    await page.goto(sema.url)

    await openThread(page, "Crash on save")
    await page.getByRole("button", { name: "Done", exact: true }).click()
    // A new thread brings a view that still lists the one marked done
    putThread(github, { id: "c", title: "Release checklist", kind: "Issue" })
    await sema.sync()
    await expect(row(page, "Release checklist")).toBeVisible()
    await expect(row(page, "Crash on save")).toHaveCount(0)

    await openThread(page, "Add caching")
    await page.getByRole("button", { name: "Unsubscribe", exact: true }).click()
    await expect(row(page, "Add caching")).toHaveCount(0)
    recorded.resolve()
    await expect(toast(page).getByRole("button", { name: /undo/i })).toBeVisible()
    await expect(row(page, "Crash on save")).toHaveCount(0)
    await expect(row(page, "Add caching")).toHaveCount(0)
    await expect(row(page, "Release checklist")).toBeVisible()
    expect(await actions(sema, "a")).toEqual([["done", "user"]])
    expect(await actions(sema, "b")).toEqual([
      ["unsubscribe", "user"],
      ["done", "user"],
    ])
  })

  test("acting on a thread that changed since it was shown doesn't go through, and shows the new activity", async ({
    page,
    github,
    start,
    allowErrors,
  }) => {
    allowErrors(/status of 409/)
    putThread(github, {
      id: "s",
      title: "Crash on save",
      kind: "Issue",
      events: [comment("bob", "Stack trace attached", 30)],
    })
    const sema = await start()
    const hold = await holdLiveUpdates(page)
    await page.goto(sema.url)
    await openThread(page, "Crash on save")

    hold()
    addEvents(github, "s", [comment("carol", "It also loses the file name", 1)])
    await sema.sync()
    await page.getByRole("button", { name: "Done", exact: true }).click()

    await expect(toast(page)).toContainText(/new activity/i)
    await expect(page.getByRole("heading", { name: "Crash on save" })).toBeVisible()
    await expect(page.getByText("It also loses the file name")).toBeVisible()
    expect(await actions(sema, "s")).toEqual([])

    // Now that the user has seen it, Done goes through
    await page.getByRole("button", { name: "Done", exact: true }).click()
    await expect(row(page, "Crash on save")).toHaveCount(0)
    expect(await actions(sema, "s")).toEqual([["done", "user"]])
  })

  test("an unsubscribed thread stays out on quiet activity and comes back when I'm mentioned", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, {
      id: "u",
      title: "Plugin API proposal",
      events: [comment("bob", "Here is a proposal", 30)],
    })
    const sema = await start()
    await page.goto(sema.url)
    await openThread(page, "Plugin API proposal")
    const gone = heardGone(page, "u")
    await page.getByRole("button", { name: "Unsubscribe", exact: true }).click()
    await gone
    await sema.settle()

    addEvents(github, "u", [comment("dave", "Small typo fix", 3)], "subscribed")
    await sema.sync()
    expect(await actions(sema, "u")).toContainEqual(["done", "unsubscribed"])
    await expect(row(page, "Plugin API proposal")).toHaveCount(0)

    addEvents(
      github,
      "u",
      [comment("erin", "@me does this break your plugin?", 1)],
      "mention",
    )
    await sema.sync()
    await expect(row(page, "Plugin API proposal")).toBeVisible()
  })
})

test.describe("sema's own rules and state", () => {
  test("threads with only my own activity, or merged by me, never appear, until someone else replies", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, {
      id: "own",
      title: "My refactor",
      author: "me",
      reason: "author",
      events: [comment("me", "Note to self", 5)],
    })
    putThread(github, {
      id: "merged",
      title: "Fix the build",
      state: "merged",
      reason: "comment",
      events: [comment("alice", "Ready", 20), event("merged", "me", 5)],
    })
    putThread(github, { id: "work", title: "Add caching" })
    const sema = await start()
    await page.goto(sema.url)

    await expect(row(page, "Add caching")).toBeVisible()
    await expect(inboxCount(page)).toHaveText("1")
    await expect(row(page, "My refactor")).toHaveCount(0)
    await expect(row(page, "Fix the build")).toHaveCount(0)
    expect(await actions(sema, "own")).toEqual([["done", "own"]])
    expect(await actions(sema, "merged")).toEqual([["done", "merged"]])

    addEvents(github, "own", [comment("bob", "Why this change?", 1)], "comment")
    await sema.sync()
    await expect(row(page, "My refactor")).toBeVisible()
  })

  test("new threads appear while the page is open, from a sync or the Refresh button", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "a", title: "Crash on save" })
    const sema = await start()
    await page.goto(sema.url)
    await expect(inboxCount(page)).toHaveText("1")

    putThread(github, { id: "b", title: "Add caching", reason: "mention" })
    await sema.sync()
    await expect(row(page, "Add caching")).toBeVisible()
    await expect(inboxCount(page)).toHaveText("2")

    putThread(github, { id: "c", title: "Release checklist", reason: "assign" })
    await page.getByRole("button", { name: /refresh/i }).click()
    await expect(row(page, "Release checklist")).toBeVisible()
    await expect(inboxCount(page)).toHaveText("3")
  })

  test("a failed Done brings the thread back with its error, and a failed sync is listed too", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "f", title: "Crash on save" })
    putThread(github, { id: "a", title: "Add caching" })
    // Live, with the fake GitHub client, so a request can fail
    const sema = await start({ mode: "live" })
    const write = github.client.write
    github.client.write = async () => {
      throw new Error("GitHub 422: nope")
    }
    await page.goto(sema.url)
    await openThread(page, "Crash on save")
    await page.getByRole("button", { name: "Done", exact: true }).click()
    await expect(row(page, "Crash on save")).toHaveCount(0)
    const failed = page.locator(".banner-error").filter({ hasText: /crash on save/i })
    await expect(failed).toHaveText("Couldn't mark done: Crash on save (GitHub 422: nope)")
    await expect(row(page, "Crash on save")).toBeVisible()
    expect(await actions(sema, "f")).toEqual([])

    const listInbox = github.client.listInbox
    github.client.listInbox = () =>
      Promise.reject(new Error("GitHub 502 listing notifications"))
    await page.getByRole("button", { name: /refresh/i }).click()
    await expect(page.getByText(/GitHub 502/)).toBeVisible()
    github.client.listInbox = listInbox
    await page.getByRole("button", { name: /refresh/i }).click()
    await expect(page.getByText(/GitHub 502/)).toBeHidden()

    // Done again clears the error, and goes through
    github.client.write = write
    await openThread(page, "Crash on save")
    await page.getByRole("button", { name: "Done", exact: true }).click()
    await expect(failed).toBeHidden()
    expect(await actions(sema, "f")).toEqual([["done", "user"]])
    await expect(row(page, "Crash on save")).toHaveCount(0)
  })

  test("a long error with no spaces doesn't widen the page at phone width", async ({
    page,
    github,
    start,
    allowErrors,
  }) => {
    allowErrors(/status of 500/)
    await page.setViewportSize({ width: 390, height: 844 })
    putThread(github, { id: "f", title: "Crash on save" })
    putThread(github, { id: "a", title: "Add caching" })
    const long = `GitHub 403: ${"x".repeat(400)}`
    const sema = await start({ mode: "live" })
    github.client.write = async () => {
      throw new Error(long)
    }
    /** How far the page's content is wider than the page, which is the screen
     *  less the space kept for a scrollbar */
    const overflow = () =>
      page.evaluate(() => {
        const root = document.documentElement
        return root.scrollWidth - root.getBoundingClientRect().width
      })

    await page.goto(sema.url)
    await openThread(page, "Crash on save")
    await page.getByRole("button", { name: "Done", exact: true }).click()
    await expect(page.locator(".banner-error")).toHaveCount(1, { timeout: 10_000 })
    github.client.listInbox = () => Promise.reject(new Error(long))
    await page.getByRole("button", { name: /refresh/i }).click()
    // The sync error and the failed send
    await expect(page.locator(".banner-error")).toHaveCount(2)
    expect(await overflow()).toBe(0)

    await page.route("**/api/refresh", (r) => r.fulfill({ status: 500, body: long }))
    await page.getByRole("button", { name: /refresh/i }).click()
    await expect(toast(page)).toContainText(/couldn't refresh/i)
    expect(await overflow()).toBe(0)

    await page.route("**/api/thread**", (r) => r.fulfill({ status: 500, body: long }))
    await openThread(page, "Add caching")
    await expect(page.getByText(/couldn't load thread/i)).toBeVisible()
    expect(await overflow()).toBe(0)
  })

  test("when sema can't be reached the page says so, and recovers when it's back", async ({
    page,
    github,
    start,
    allowErrors,
  }) => {
    allowErrors(/status of 503/)
    putThread(github, { id: "a", title: "Crash on save" })
    const sema = await start()
    let down = true
    await page.route("**/api/inbox**", (route) =>
      down ? route.fulfill({ status: 503, body: "restarting" }) : route.continue(),
    )
    await page.goto(sema.url)
    await expect(page.getByText(/can't reach inbox/i)).toBeVisible()
    down = false
    await expect(row(page, "Crash on save")).toBeVisible()
    await expect(page.getByText(/can't reach inbox/i)).toBeHidden()
  })
})

test.describe("the Done list", () => {
  test("has each thread out of the inbox, with who marked it done, why, and when", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "a", title: "Crash on save", kind: "Issue" })
    putThread(github, { id: "b", title: "Add caching" })
    putThread(github, { id: "c", title: "Bump serde" })
    const sema = await start({
      filters: { rules: [{ id: "bumps", name: "Dependency bumps", title: ["bump"] }] },
    })
    await page.goto(sema.url)
    await expect(inboxCount(page)).toHaveText("2")
    await openThread(page, "Crash on save")
    await page.getByRole("button", { name: "Done", exact: true }).click()
    await openThread(page, "Add caching")
    await page.getByRole("button", { name: "Unsubscribe", exact: true }).click()
    await sema.settle()

    await page.getByRole("link", { name: "Done", exact: true }).click()
    await expect(page).toHaveURL(/\/done$/)
    const rows = page.locator(".thread-list .thread-row")
    await expect(rows).toHaveCount(3)
    await expect(rows.nth(0)).toContainText("Add caching")
    await expect(rows.nth(0).locator(".done-badge")).toHaveText("You · unsubscribed")
    await expect(rows.nth(0).locator(".row-time")).toHaveText(/^(now|\d+m)$/)
    await expect(rows.nth(1)).toContainText("Crash on save")
    await expect(rows.nth(1).locator(".done-badge")).toHaveText("You")
    await expect(rows.nth(2).locator(".done-badge")).toHaveText(
      'Filter "Dependency bumps" · title has "bump"',
    )

    // A done thread's page shows who marked it done and when, and its back button returns to the Done list
    await rows.nth(1).click()
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Crash on save")
    await expect(page.locator(".done-callout")).toHaveText(/^DoneYou(now|\d+m)$/)
    await page.getByRole("button", { name: "← Done" }).click()
    await expect(page).toHaveURL(/\/done$/)
    await expect(rows).toHaveCount(3)

    await page.keyboard.press("g")
    await page.keyboard.press("i")
    await expect(page).not.toHaveURL(/\/done$/)
    await expect(inboxCount(page)).toHaveText("0")
    // After g, d goes to the Done list
    await page.keyboard.press("g")
    await page.keyboard.press("d")
    await expect(page).toHaveURL(/\/done$/)
  })
})
