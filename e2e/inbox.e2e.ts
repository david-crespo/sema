// Scenarios at desktop size: threads of different kinds get activity on the
// fake GitHub, the user reads and acts on them, and the page responds.

import {
  actions,
  addEvents,
  comment,
  event,
  expect,
  failRun,
  file,
  holdLiveUpdates,
  inboxCount,
  minutesAgo,
  openThread,
  pauseLiveUpdates,
  post,
  putThread,
  reply,
  review,
  row,
  test,
  toast,
  type FakeGitHub,
} from "./fixtures.ts"
import type { InboxView } from "../src/types.ts"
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
const heardGone = (page: Page, id: number) =>
  page.waitForResponse(
    async (r) =>
      new URL(r.url()).pathname === "/api/inbox" &&
      !((await r.json()) as InboxView).rows.some((t) => t.id === id),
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
})

test.describe("moving around", () => {
  test("a thread's page shows when the thread was opened beside its author, whatever the latest activity", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, {
      id: "a",
      title: "Crash on save",
      kind: "Issue",
      createdAt: "2025-03-03T12:00:00.000Z",
      events: [comment("bob", "Still happening", 20)],
    })
    const sema = await start()
    await page.goto(sema.url)
    await page.getByText("Crash on save").click()
    await expect(page.locator(".thread-meta time")).toContainText("Mar 3, 2025")
  })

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

    await page.goto(`${sema.url}thread/${sema.id("a")}`)
    await expect(page.getByRole("heading", { name: "Crash on save" })).toBeVisible()
    await expect(page.getByText("Stack trace attached")).toBeVisible()
    await page.getByRole("button", { name: /inbox/i }).click()
    await expect(row(page, "Add caching")).toBeVisible()

    await openThread(page, "Crash on save")
    await expect(page).toHaveURL(new RegExp(`/thread/${sema.id("a")}$`))
    await page.getByRole("button", { name: /inbox/i }).click()
    await expect(row(page, "Crash on save")).toBeVisible()
    await expect(page).not.toHaveURL(/\/thread/)

    await openThread(page, "Crash on save")
    await page.goBack()
    await expect(row(page, "Crash on save")).toBeVisible()
    await page.goForward()
    await expect(page.getByRole("heading", { name: "Crash on save" })).toBeVisible()

    // A link from before paths lands on the thread at its new address
    await page.goto(`${sema.url}#thread/${sema.id("b")}`)
    await expect(page.getByRole("heading", { name: "Add caching" })).toBeVisible()
    await expect(page).toHaveURL(`${sema.url}thread/${sema.id("b")}`)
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

    await page.goto(`${sema.url}thread/${sema.id("a")}`)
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
    await page.goto(`${sema.url}thread/999`)
    await expect(page.getByText(/couldn't load thread/i)).toBeVisible()
    await expect(page.getByRole("button", { name: /retry/i })).toBeVisible()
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
    await expect(tab).toHaveURL(`${sema.url}thread/${sema.id("a")}`)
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
          url: "https://github.com/acme/widgets/commit/abc1234",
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
    // Only the verb links to the commit, not the message after it
    await expect(
      item(page, /handle empty files/i).getByRole("link", {
        name: "committed",
        exact: true,
      }),
    ).toHaveAttribute("href", "https://github.com/acme/widgets/commit/abc1234")
    await expect(item(page, /force-pushed/i)).toContainText("alice")
    await expect(item(page, /requested changes/i)).toContainText("A few things to fix")
    // The location and diff belong to the comment's thread, not its own card
    await expect(thread(page, "Off by one here")).toContainText("src/parse.ts:42")
    await expect(thread(page, "Off by one here")).toContainText("let i = 0")
    await expect(item(page, /approved/i)).toContainText("carol")
    await expect(item(page, /merged/i)).toContainText("carol")
  })

  test("assignment, label, and milestone changes each show as a line", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, {
      id: "issue",
      title: "Disks go missing",
      kind: "Issue",
      events: [
        event("assigned", "bob", 60, { assignee: "carol" }),
        event("unassigned", "carol", 50, { assignee: "carol" }),
        event("labeled", "bob", 40, { label: "bug" }),
        event("unlabeled", "bob", 30, { label: "triage" }),
        event("milestoned", "alice", 20, { milestone: "19" }),
        event("demilestoned", "alice", 10, { milestone: "18" }),
      ],
    })
    const sema = await start()
    await page.goto(sema.url)
    await openThread(page, "Disks go missing")
    await expectOrder(page, [
      "removed this from the milestone 18",
      "added this to the milestone 19",
      "removed the label triage",
      "added the label bug",
      "unassigned themselves",
      "assigned carol",
    ])
  })

  test("a pull request whose CI fails has a red cross beside its number and a link to each failed run on its page, until a re-run passes", async ({
    page,
    github,
    start,
  }) => {
    const { number } = putThread(github, {
      id: "pr",
      title: "Fix the widget",
      files: [file("src/widget.ts")],
    })
    const sema = await start()
    await page.goto(sema.url)
    await expect(row(page, "Fix the widget")).toBeVisible()
    await expect(page.locator(".ci-cross")).toHaveCount(0)

    const ci = failRun(github, "CI", { pull: number })
    const lint = failRun(github, "Lint", { pull: number })
    await sema.sync()
    await expect(
      row(page, "Fix the widget").getByRole("img", { name: "CI failed: CI, Lint" }),
    ).toHaveText("✕")
    // The failed runs' notifications are in the pull request's thread
    await expect(page.locator(".thread-row")).toHaveCount(1)

    await openThread(page, "Fix the widget")
    const failed = page.locator(".ci-failed")
    await expect(failed).toHaveText("✕CI failed: CI, Lint")
    await expect(failed.getByRole("link", { name: "CI" })).toHaveAttribute("href", ci.url)
    await expect(failed.getByRole("link", { name: "Lint" })).toHaveAttribute(
      "href",
      lint.url,
    )

    github.state.runs["acme/widgets"] = github.state.runs["acme/widgets"]!.map((r) =>
      r.id === ci.id ? { ...r, conclusion: "success", attempt: 2 } : r,
    )
    await sema.sync()
    await expect(failed).toHaveText("✕CI failed: Lint")
  })

  test("a failed run for no pull request is a row of its own that links to the run, which the next failure of the workflow on its branch joins", async ({
    page,
    github,
    start,
  }) => {
    failRun(github, "CI", { branch: "main", head: "1234567890" })
    const sema = await start()
    await page.goto(sema.url)
    await expect(row(page, "CI failed on main at 1234567")).toBeVisible()

    const next = failRun(github, "CI", { branch: "main", head: "abcdef0123" })
    await sema.sync()
    await expect(page.locator(".thread-row")).toHaveCount(1)
    await openThread(page, "CI failed on main at abcdef0")
    await expect(page.locator(".thread-ref")).toHaveAttribute("href", next.url)
    // A workflow run has no subscription to leave, so only Done is offered
    await expect(page.getByRole("button", { name: "Done", exact: true })).toBeVisible()
    await expect(page.getByRole("button", { name: "Unsubscribe" })).toHaveCount(0)
  })

  test("a pull request whose only notifications are failed runs shows a merge that GitHub sends no notification for, and leaves the inbox when the user merged it", async ({
    page,
    github,
    start,
  }) => {
    /** A pull request of the user's whose only notification is a failed run's */
    const pull = (id: string, title: string) => {
      const { repo, number } = putThread(github, { id, title, author: "me" })
      github.state.inbox = github.state.inbox.filter((n) => n.id !== id)
      failRun(github, "CI", { pull: number, branch: id })
      return {
        url: `https://api.github.com/repos/${repo}/pulls/${number}`,
        key: `${repo}#${number}`,
      }
    }
    const merge = (p: { url: string; key: string }, who: string) => {
      github.state.subjects[p.url] = {
        ...github.state.subjects[p.url],
        state: "closed",
        merged: true,
      }
      github.state.timelines[p.key] = [event("merged", who, 0), event("closed", who, 0)]
    }
    const speed = pull("speed", "Speed up the widget")
    const fix = pull("fix", "Fix the widget")
    const sema = await start()
    await page.goto(sema.url)
    await expect(row(page, "Speed up the widget")).toContainText("open")
    await expect(row(page, "Fix the widget")).toBeVisible()

    merge(speed, "carol")
    merge(fix, "me")
    await sema.sync()
    await expect(row(page, "Speed up the widget")).toContainText("merged")
    await expect(row(page, "Fix the widget")).toHaveCount(0)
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
    await expect.poll(() => sema.store.seenKeys(sema.id("pr")).size).toBe(3)
    await page.getByRole("button", { name: /inbox/i }).click()

    addEvents(github, "pr", [
      comment("dave", "One more thing", 3),
      ...reply(root!, "alice", "Renamed it", 2),
    ])
    await sema.sync()
    await openThread(page, "Add caching")

    await expect(thread(page, "Renamed it")).toContainText("src/cache.ts:12")
    await expect(post(page, "Rename to cache")).toBeHidden()
    await expect(post(page, "Ship it?")).toBeHidden()
    await expectOrder(page, ["src/cache.ts:12", "Renamed it", "One more thing"])
    await page.getByRole("button", { name: /1 earlier comment/i }).click()
    await expect(thread(page, "Renamed it")).toContainText("Rename to cache")
    // The thread's location and diff show once, above both its comments
    await expect(page.getByText("src/cache.ts:12")).toHaveCount(1)
    await expect(page.getByText("let c = {}")).toHaveCount(1)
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
    await expect(line).toContainText("Resolved · 2 comments · 2 new · alice: Renamed it")
    await expect(post(page, "Renamed it")).toBeVisible()
    // Its two comments are seen, and the two reviews, which have no line of
    // their own
    await expect.poll(() => sema.store.seenKeys(sema.id("pr")).size).toBe(4)

    await page.getByRole("button", { name: "← Inbox" }).click()
    await openThread(page, "Add caching")
    await expect(line).toHaveAttribute("aria-expanded", "false")
    await expect(line).toContainText("Resolved · 2 comments · alice: Renamed it")
    await expect(line).not.toContainText("new")
    await expect(post(page, "Renamed it")).toBeHidden()
    await line.click()
    await expect(post(page, "Rename to cache")).toBeVisible()
    await expect(post(page, "Renamed it")).toBeVisible()
  })
})

test("a collapsed comment and a collapsed review thread each show the start of the text, without quotes", async ({
  page,
  github,
  start,
}) => {
  const [root, verdict] = review("bob", 60, {
    comments: [{ path: "src/cache.ts", line: 12, code: "x", body: "Rename to cache" }],
  })
  const quoted = {
    ...comment("me", "", 40),
    body: "> Ship it?\n\nNot yet.\n\nOne test left.",
    bodyHtml:
      "<blockquote><p>Ship it?</p></blockquote><p>Not yet.</p><p>One <b>test</b> left.</p>",
  }
  putThread(github, { id: "pr", title: "Add caching", events: [root!, verdict!, quoted] })
  const sema = await start()
  await page.goto(sema.url)
  await openThread(page, "Add caching")

  const mine = page.getByRole("button", { name: /^me/ })
  await expect(mine).toHaveAttribute("aria-expanded", "false")
  await expect(mine.locator(".event-preview")).toHaveText("Not yet. One test left.")
  await mine.click()
  await expect(mine.locator(".event-preview")).toHaveCount(0)
  const line = page.getByRole("button", { name: /src\/cache\.ts:12/ })
  await expect(line).toHaveAttribute("aria-expanded", "false")
  await expect(line.getByText("bob: Rename to cache")).toBeVisible()
})

test("a comment's reactions show under it when open and after its verb when collapsed, and a collapsed review thread's summary has its last comment's", async ({
  page,
  github,
  start,
}) => {
  const at = (path: string, line: number) => ({
    path,
    line,
    code: "x",
    body: `Look at ${path}`,
  })
  const [cache, store, verdict] = review("bob", 60, {
    comments: [at("src/cache.ts", 12), at("src/store.ts", 40)],
  })
  const [renamed, renamedReview] = reply(cache!, "me", "Renamed it", 50)
  putThread(github, {
    id: "pr",
    title: "Add caching",
    events: [
      cache!,
      store!,
      verdict!,
      { ...renamed!, reactions: { "+1": 2 } },
      renamedReview!,
      { ...comment("me", "Pushed a fix", 40), reactions: { "+1": 1 } },
    ],
  })
  const sema = await start()
  await page.goto(sema.url)
  await openThread(page, "Add caching")
  // Bob's review came before the user's reply, so it is seen without a report
  await expect(item(page, "Pushed a fix").getByRole("button")).toBeVisible()
  expect(sema.store.seenKeys(sema.id("pr")).size).toBe(0)
  await page.getByRole("button", { name: /inbox/i }).click()

  const [moved, movedReview] = reply(store!, "carol", "Moved it", 3)
  addEvents(github, "pr", [
    { ...moved!, reactions: { heart: 1 } },
    movedReview!,
    { ...comment("bob", "Ship it", 2), reactions: { hooray: 1, "+1": 3 } },
  ])
  await sema.sync()
  await openThread(page, "Add caching")

  // An open comment has them under its text, and not in its bar too
  const ship = item(page, "Ship it")
  await expect(ship.locator(".event-card-content .reactions")).toHaveAccessibleName(
    "Reactions: thumbs up 3, hooray 1",
  )
  await expect(ship.locator(".reactions")).toHaveCount(1)
  // A collapsed one has them after its verb and the start of its text
  const fix = item(page, "Pushed a fix")
  await expect(fix.getByRole("button")).toContainText("commentedPushed a fix👍140m")
  await fix.getByRole("button").click()
  await expect(fix.locator(".event-card-head .reactions")).toHaveCount(0)
  await expect(fix.locator(".event-card-content .reactions")).toBeVisible()
  // A review thread's reply, open, has them under its text
  await expect(
    thread(page, "Moved it").locator(".event-card-content .reactions"),
  ).toHaveAccessibleName("Reactions: heart 1")
  // A collapsed review thread's line has its last comment's, and its other
  // comments have theirs once it opens
  const line = page.getByRole("button", { name: /src\/cache\.ts:12/ })
  await expect(line).toHaveAttribute("aria-expanded", "false")
  await expect(line.locator(".reactions")).toHaveAccessibleName("Reactions: thumbs up 2")
  await expect(line.locator(".reactions")).toBeVisible()
  await line.click()
  await expect(line.locator(".reactions")).toBeHidden()
  await expect(
    thread(page, "Renamed it").locator(".event-card-content .reactions"),
  ).toBeVisible()
})

/** A pull request with a comment and a review comment that have reactions,
 *  and who reacted with each as GitHub has it now, fresher than the counts */
function putReacted(github: FakeGitHub) {
  const [note, noteReview] = review("bob", 60, {
    comments: [{ path: "src/cache.ts", line: 12, code: "x", body: "Rename this" }],
  })
  const ship = { ...comment("bob", "Ship it", 2), reactions: { hooray: 1, "+1": 3 } }
  putThread(github, {
    id: "pr",
    title: "Add caching",
    events: [{ ...note!, reactions: { eyes: 1 } }, noteReview!, ship],
  })
  github.state.reactors[`acme/widgets commented:${ship.id}`] = {
    "+1": ["alice", "carol"],
    hooray: ["dave"],
  }
  github.state.reactors[`acme/widgets review_comment:${note!.id}`] = { eyes: ["erin"] }
  return {
    ship: `acme/widgets commented:${ship.id}`,
    note: `acme/widgets review_comment:${note!.id}`,
  }
}

const chipsOf = (page: Page, text: string) =>
  item(page, text).getByRole("button", { name: /^Reactions:/ })
const whoReacted = (page: Page) => page.getByRole("tooltip", { name: "Who reacted" })

test("with a mouse, resting on an open comment's reactions shows who reacted, fetched once, and the popover stays open while the pointer moves into it", async ({
  page,
  github,
  start,
}) => {
  const { ship, note } = putReacted(github)
  const sema = await start()
  await page.goto(sema.url)
  await openThread(page, "Add caching")
  const chips = chipsOf(page, "Ship it")
  await expect(chips).toHaveAccessibleName("Reactions: thumbs up 3, hooray 1")
  const who = whoReacted(page)
  const away = page.locator(".thread-title")

  // Passing over the reactions opens nothing and asks GitHub nothing
  await chips.hover()
  await away.hover()
  await page.waitForTimeout(400)
  await expect(who).toBeHidden()
  expect(github.state.reactorFetches).toEqual([])

  // A row for each reaction, in GitHub's order, with the logins GitHub has now
  await chips.hover()
  await expect(who.locator(".reactors-row")).toHaveText(["👍alice, carol", "🎉dave"])
  await expect(who.getByRole("img", { name: "thumbs up" })).toBeVisible()
  expect(github.state.reactorFetches).toEqual([ship])
  // A click leaves it open, and so does moving into it
  await chips.click()
  await who.hover()
  await page.waitForTimeout(400)
  await expect(who).toBeVisible()
  await away.hover()
  await expect(who).toBeHidden()
  await chips.hover()
  await expect(who).toBeVisible()
  expect(github.state.reactorFetches).toEqual([ship])
  // Escape closes it and does nothing else
  await page.keyboard.press("Escape")
  await expect(who).toBeHidden()
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Add caching")

  // Focus from the keyboard opens it, and leaving closes it
  await chips.focus()
  await page.keyboard.press("Tab")
  await page.keyboard.press("Shift+Tab")
  await expect(chips).toBeFocused()
  await expect(who).toBeVisible()
  await page.keyboard.press("Tab")
  await expect(who).toBeHidden()

  // Another comment's opening closes this one, and so does a shortcut
  await away.hover()
  await chips.hover()
  await expect(who).toBeVisible()
  await thread(page, "Rename this")
    .getByRole("button", { name: "Reactions: eyes 1" })
    .hover()
  await expect(who.filter({ hasText: "erin" })).toBeVisible()
  await expect(who).toHaveCount(1)
  await expect(who).toHaveText("👀erin")
  expect(github.state.reactorFetches).toEqual([ship, note])
  await page.keyboard.press("?")
  await expect(who).toBeHidden()
  await expect(page.getByRole("dialog", { name: "Keyboard" })).toBeVisible()
})

test("on a touch screen, a tap on an open comment's reactions shows who reacted, and a tap on them again or outside closes it @touch", async ({
  page,
  github,
  start,
}) => {
  const { ship, note } = putReacted(github)
  const sema = await start()
  await page.goto(sema.url)
  await openThread(page, "Add caching")
  const chips = chipsOf(page, "Ship it")
  const who = whoReacted(page)
  await chips.tap()
  await expect(who.locator(".reactors-row")).toHaveText(["👍alice, carol", "🎉dave"])
  // Within the window
  const box = (await who.boundingBox())!
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width)
  await chips.tap()
  await expect(who).toBeHidden()
  await chips.tap()
  await expect(who).toBeVisible()
  await page.locator(".thread-title").tap()
  await expect(who).toBeHidden()
  await chips.tap()
  await thread(page, "Rename this").getByRole("button", { name: "Reactions: eyes 1" }).tap()
  await expect(who.filter({ hasText: "erin" })).toBeVisible()
  await expect(who).toHaveCount(1)
  await expect(who).toHaveText("👀erin")
  expect(github.state.reactorFetches).toEqual([ship, note])
})

test("who reacted shows GitHub's error when it fails to load, and loads when the popover opens again", async ({
  page,
  github,
  start,
  allowErrors,
}) => {
  allowErrors(/502/)
  const { ship } = putReacted(github)
  github.state.reactorsError = new Error("GitHub 404: Not Found")
  const sema = await start()
  await page.goto(sema.url)
  await openThread(page, "Add caching")
  const chips = chipsOf(page, "Ship it")
  const who = whoReacted(page)
  await chips.click()
  await expect(who.getByRole("alert")).toHaveText(
    "Couldn't load who reactedGitHub 404: Not Found",
  )
  await page.keyboard.press("Escape")
  github.state.reactorsError = null
  await chips.click()
  await expect(who.locator(".reactors-row")).toHaveText(["👍alice, carol", "🎉dave"])
  expect(github.state.reactorFetches).toEqual([ship, ship])
})

test.describe("seen and new activity", () => {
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
    await expect.poll(() => sema.store.seenKeys(sema.id("c")).size).toBe(20)
    await page.getByRole("button", { name: /inbox/i }).click()
    await expect(dot("Split the parser")).toHaveCount(0)

    // The comment below the fold keeps the dot until it has been on screen
    await openThread(page, "Merge the caches")
    const below = item(page, "Should this wait")
    await expect(below).not.toBeInViewport()
    await expect.poll(() => sema.store.seenKeys(sema.id("m")).size).toBe(19)
    await page.getByRole("button", { name: /inbox/i }).click()
    await expect(dot("Merge the caches")).toBeVisible()

    await openThread(page, "Merge the caches")
    await below.scrollIntoViewIfNeeded()
    await expect.poll(() => sema.store.seenKeys(sema.id("m")).size).toBe(20)
    await page.getByRole("button", { name: /inbox/i }).click()
    await expect(dot("Merge the caches")).toHaveCount(0)
  })

  test("r marks a comment below the fold seen", async ({ page, github, start }) => {
    putThread(github, {
      id: "m",
      title: "Merge the caches",
      events: [
        comment("bob", "Should this wait for the release?", 120),
        ...Array.from({ length: 19 }, (_, i) =>
          event("committed", "alice", 100 - i, { sha: `c${i}`, body: `Step ${i + 1}.` }),
        ),
      ],
    })
    const sema = await start()
    await page.setViewportSize({ width: 1280, height: 500 })
    await page.goto(sema.url)
    await openThread(page, "Merge the caches")
    await expect(item(page, "Should this wait")).not.toBeInViewport()
    await expect.poll(() => sema.store.seenKeys(sema.id("m")).size).toBe(19)
    await page.keyboard.press("r")
    await expect(page.getByText("Marked read")).toBeVisible()
    await expect.poll(() => sema.store.seenKeys(sema.id("m")).size).toBe(20)
    await page.getByRole("button", { name: /inbox/i }).click()
    await expect(
      row(page, "Merge the caches").getByRole("img", { name: "Unseen activity" }),
    ).toHaveCount(0)
  })

  test("scrolling to the bottom in one step marks every comment passed on the way seen", async ({
    page,
    github,
    start,
  }) => {
    const plan = Array.from({ length: 40 }, (_, i) => `Step ${i + 1} of the plan.`)
    putThread(github, {
      id: "m",
      title: "Merge the caches",
      events: [
        comment("carol", plan.join("\n\n"), 130),
        comment("bob", "Should this wait for the release?", 120),
        ...Array.from({ length: 17 }, (_, i) =>
          event("committed", "alice", 100 - i, { sha: `c${i}`, body: `Step ${i + 1}.` }),
        ),
      ],
    })
    const sema = await start()
    await page.setViewportSize({ width: 1280, height: 500 })
    await page.goto(sema.url)
    await openThread(page, "Merge the caches")
    await expect(item(page, "Should this wait")).not.toBeInViewport()
    await expect.poll(() => sema.store.seenKeys(sema.id("m")).size).toBe(17)
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
    await expect(item(page, "Should this wait")).not.toBeInViewport()
    await expect.poll(() => sema.store.seenKeys(sema.id("m")).size).toBe(19)
    await page.getByRole("button", { name: /inbox/i }).click()
    await expect(
      row(page, "Merge the caches").getByRole("img", { name: "Unseen activity" }),
    ).toHaveCount(0)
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
    const gone = heardGone(page, sema.id("x"))
    await page.getByRole("button", { name: "Done", exact: true }).click()
    await expect(row(page, "Crash on save")).toHaveCount(0)
    await gone
    await sema.settle()

    addEvents(github, "x", [comment("carol", "Still happens on 2.1", 1)])
    await sema.sync()
    await openThread(page, "Crash on save")
    await expect(post(page, "Still happens on 2.1")).toBeVisible()
    const cards = page.locator(".timeline .event-card")
    await expect(cards).toHaveCount(2)
    await expect(cards.nth(0)).toContainText("carol")
    await expect(cards.nth(0)).not.toHaveClass(/is-collapsed/)
    await expect(cards.nth(1)).toContainText("bob")
    await expect(cards.nth(1)).toHaveClass(/is-collapsed/)
    await expect(page.getByText(/new activity/i)).toBeVisible()

    // A collapsed comment opens from its header, and folds again
    const earlier = page.getByRole("button", { name: /bob/ })
    await expect(earlier).toHaveAttribute("aria-expanded", "false")
    await expect(post(page, "Stack trace attached")).toBeHidden()
    await earlier.click()
    await expect(post(page, "Stack trace attached")).toBeVisible()
    await earlier.click()
    await expect(post(page, "Stack trace attached")).toBeHidden()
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
    expect(sema.store.inboxRows().map((r) => r.id)).toContain(sema.id("x"))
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

  test("a row says what is new under its title, keeping its opened date and time, and what is unread first", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, {
      id: "pr",
      title: "Add caching",
      author: "carol",
      body: "Keeps the last answer",
      createdAt: minutesAgo(180),
      events: [comment("ci[bot]", "Deployed", 100)],
    })
    putThread(github, { id: "r", title: "v2.0.0", kind: "Release" })
    const sema = await start()
    await page.goto(sema.url)
    const pr = row(page, "Add caching")
    const news = pr.locator(".row-news")
    await expect(news).toHaveText("carol opened this: Keeps the last answer")
    await expect(row(page, "v2.0.0").locator(".row-news")).toHaveCount(0)

    addEvents(github, "pr", [
      comment("bob", "@me can you look?", 5),
      comment("dave", "I like it", 3),
    ])
    await sema.sync()
    await expect(news).toHaveText("bob mentioned you: @me can you look?+1 more")
    await expect(pr.locator(".row-top")).toHaveText(/#\d+3h3m$/)
    await expect(pr.locator(".row-unseen")).toBeVisible()

    // Once all of it is read, the row still says what it is about
    await openThread(page, "Add caching")
    await expect.poll(() => sema.store.seenKeys(sema.id("pr")).size).toBe(3)
    await page.getByRole("button", { name: "← Inbox" }).click()
    await expect(pr.locator(".row-unseen")).toHaveCount(0)
    await expect(news).toHaveText("bob mentioned you: @me can you look?")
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
    const onGitHub = page
      .locator(".row-wrap")
      .filter({ has: page.getByRole("link", { name: "Crash on save" }) })
      .getByRole("link", { name: "Open on GitHub" })
    await expect(onGitHub).toHaveAttribute(
      "href",
      /^https:\/\/github\.com\/.+\/issues\/\d+$/,
    )
    await expect(onGitHub).toHaveAttribute("target", "_blank")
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
})

test.describe("sema's own rules and state", () => {
  test("new threads appear while the page is open, from a sync, the Refresh button, or coming back to the page", async ({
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

    // Coming back to the page asks for a sync, which runs once GitHub's poll
    // interval has passed (see Inbox.wake)
    const asked = page.waitForRequest("**/api/sync")
    await page.evaluate(() => window.dispatchEvent(new Event("focus")))
    await asked
  })

  test("a page from an older build reloads once its undo toast is gone", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "a", title: "Crash on save" })
    putThread(github, { id: "b", title: "Add caching" })
    const sema = await start()
    await page.goto(sema.url)
    await page.evaluate(() => Object.assign(window, { before: true }))
    await openThread(page, "Crash on save")
    await page.getByRole("button", { name: "Done", exact: true }).click()
    await expect(toast(page)).toBeVisible()
    // A new build is served from now on. A reload cuts a long-poll off.
    await page.route("**/api/inbox*", async (route) => {
      const res = await route.fetch().catch(() => null)
      if (!res) return
      const json = { ...(await res.json()), build: "/assets/new.js" }
      await route.fulfill({ response: res, json }).catch(() => {})
    })
    putThread(github, { id: "c", title: "Release checklist", reason: "mention" })
    await sema.sync()
    await expect(row(page, "Release checklist")).toBeVisible()
    expect(await page.evaluate(() => "before" in window)).toBe(true)
    // The reloaded page gets the build it is
    await page.unroute("**/api/inbox*")
    const reloaded = page.waitForEvent("load")
    await sema.settle()
    await reloaded
    expect(await page.evaluate(() => "before" in window)).toBe(false)
  })

  test("a reload keeps the scroll position of the inbox, a thread, and Done, and the inbox keeps its own behind a thread", async ({
    page,
    github,
    start,
  }) => {
    const plan = Array.from({ length: 60 }, (_, i) => `Step ${i + 1}.`).join("\n\n")
    for (let i = 0; i < 40; i++)
      putThread(github, {
        id: `t${i}`,
        title: `${i % 2 ? "Bump" : "Fix"} widget ${i}`,
        updatedAt: minutesAgo(i + 1),
        events: i === 20 ? [comment("bob", plan, 21)] : [],
      })
    const sema = await start({
      filters: { rules: [{ id: "bumps", name: "Dependency bumps", title: ["bump"] }] },
    })
    await page.setViewportSize({ width: 1280, height: 400 })
    const y = () => page.evaluate(() => scrollY)
    const scroll = (to: number) => page.evaluate((to) => scrollTo(0, to), to)

    await page.goto(sema.url)
    await expect(row(page, "Fix widget 20")).toBeVisible()
    await scroll(300)
    await page.reload()
    await expect(row(page, "Fix widget 20")).toBeVisible()
    expect(await y()).toBe(300)

    // Before the click, which would scroll a row partly in view the rest of the way
    await row(page, "Fix widget 20").scrollIntoViewIfNeeded()
    const listY = await y()
    await openThread(page, "Fix widget 20")
    expect(await y()).toBe(0)
    await scroll(500)
    await page.reload()
    await expect(page.getByText("Step 60.")).toBeVisible()
    expect(await y()).toBe(500)
    await page.goBack()
    await expect(row(page, "Fix widget 20")).toBeVisible()
    expect(await y()).toBe(listY)

    await page.goto(sema.url + "done")
    await expect(row(page, "Bump widget 21")).toBeVisible()
    expect(await y()).toBe(0)
    await scroll(200)
    await page.reload()
    await expect(row(page, "Bump widget 21")).toBeVisible()
    expect(await y()).toBe(200)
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

    // Dismissing the error leaves the thread where it is
    await failed.getByRole("button", { name: "Dismiss" }).click()
    await expect(failed).toBeHidden()
    await expect(row(page, "Crash on save")).toBeVisible()
    await openThread(page, "Crash on save")
    await page.getByRole("button", { name: "Done", exact: true }).click()
    await expect(failed).toBeVisible()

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
    // A plain Done by the user has no badge
    await expect(rows.nth(1).locator(".done-badge")).toHaveCount(0)
    // Under the mouse, its only action is the link to GitHub
    await rows.nth(1).hover()
    const actions = page.locator(".row-wrap").nth(1).locator(".row-actions")
    await expect(actions.getByRole("link", { name: "Open on GitHub" })).toBeVisible()
    await expect(actions.getByRole("button")).toHaveCount(0)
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

test("a body edit without a sighting updates an open PR, but an unchanged sync does not fetch it", async ({
  page,
  github,
  start,
}) => {
  const { repo, number } = putThread(github, {
    id: "a",
    title: "First",
    body: "First body",
    author: "me",
  })
  github.state.inbox = []
  failRun(github, "CI", { pull: number })
  const sema = await start()
  await page.goto(sema.url)
  await openThread(page, "First")
  await expect(page.getByText("First body")).toBeVisible()
  const url = `https://api.github.com/repos/${repo}/pulls/${number}`
  let count = 0
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/api/thread") count++
  })
  await sema.sync()
  github.state.subjects[url] = {
    ...github.state.subjects[url],
    body: "Second body",
    body_html: "<p>Second body</p>",
  }
  await sema.sync()
  await expect(page.getByText("Second body")).toBeVisible()
  expect(count).toBe(1)
})

for (const trigger of ["Retry", "sync", "focus"])
  test(`a missed thread update leaves the text visible and recovers on ${trigger}`, async ({
    page,
    github,
    start,
    allowErrors,
  }) => {
    allowErrors(/502/)
    putThread(github, {
      id: "a",
      title: "Release notes",
      events: [comment("bob", "Original text", 20)],
    })
    const sema = await start()
    await page.goto(`${sema.url}thread/${sema.id("a")}`)
    await expect(page.getByText("Original text")).toBeVisible()
    let count = 0
    await page.route("**/api/thread**", (route) =>
      ++count === 1 ? route.fulfill({ status: 502 }) : route.continue(),
    )
    addEvents(github, "a", [comment("bob", "New reply", 1)])
    await sema.sync()
    const retry = page.getByRole("button", { name: "Retry" })
    await expect(retry).toBeVisible()
    await expect(page.getByText("Original text")).toBeVisible()
    if (trigger === "Retry") await retry.click()
    if (trigger === "sync") await sema.sync()
    if (trigger === "focus")
      await page.evaluate(() => window.dispatchEvent(new Event("focus")))
    await expect(page.getByText("New reply")).toBeVisible()
    await expect(retry).toHaveCount(0)
    expect(count).toBe(2)
  })

test("Retry after an initial sync failure lists GitHub again", async ({
  page,
  github,
  start,
}) => {
  github.state.listingError = new Error("Service unavailable")
  const sema = await start()
  await page.goto(sema.url)
  await expect(page.locator(".banner-error")).toContainText("Service unavailable")
  await expect(page.getByText("Inbox is clear.")).toHaveCount(0)
  github.state.listingError = null
  const attempts = github.state.listings.length
  await page.getByRole("button", { name: "Retry" }).focus()
  await page.keyboard.press("Enter")
  await expect(page.getByText("Inbox is clear.")).toBeVisible()
  await expect(page.locator(".banner-error")).toHaveCount(0)
  expect(github.state.listings.length).toBe(attempts + 1)
})

test("Tab and j both open the row with keyboard focus", async ({ page, github, start }) => {
  putThread(github, { id: "a", title: "First" })
  putThread(github, { id: "b", title: "Second" })
  const sema = await start()
  await page.goto(sema.url)
  const links = page.locator(".thread-row")
  await page.getByRole("button", { name: "Refresh" }).focus()
  await page.keyboard.press("Tab")
  await expect(links.first()).toBeFocused()
  const first = await links.first().getAttribute("href")
  await page.keyboard.press("Enter")
  await expect(page).toHaveURL(new URL(first!, sema.url).href)
  await page.goBack()
  await page.getByRole("link", { name: "Done", exact: true }).focus()
  await page.keyboard.press("j")
  await expect(page.locator(".thread-row.is-current")).toBeFocused()
  const next = await page.locator(".thread-row.is-current").getAttribute("href")
  await page.keyboard.press("Enter")
  await expect(page).toHaveURL(new URL(next!, sema.url).href)
  await page.goBack()
  await page.getByRole("link", { name: "Done", exact: true }).focus()
  await page.keyboard.press("Enter")
  await expect(page).toHaveURL(sema.url + "done")
})

test("a failed Show more keeps earlier Done rows and retries the same page", async ({
  page,
  github,
  start,
  allowErrors,
}) => {
  allowErrors(/502/)
  for (let i = 1; i <= 51; i++) putThread(github, { id: String(i), title: "Build " + i })
  const sema = await start({
    filters: { rules: [{ id: "all", name: "all", repo: "acme/widgets" }] },
  })
  await page.goto(sema.url + "done")
  await expect(page.locator(".thread-row")).toHaveCount(50)
  await page.route("**/api/done**", (route) => route.fulfill({ status: 502 }), { times: 1 })
  await page.getByRole("button", { name: "Show more" }).click()
  await expect(page.locator(".banner-error")).toBeVisible()
  await expect(page.locator(".thread-row")).toHaveCount(50)
  await page.getByRole("button", { name: "Retry" }).click()
  await expect(page.locator(".thread-row")).toHaveCount(51)
  await expect(page.locator(".banner-error")).toHaveCount(0)
})

test("only the latest background response can update a thread", async ({
  page,
  github,
  start,
}) => {
  putThread(github, { id: "a", title: "Widget" })
  const sema = await start()
  await page.goto(`${sema.url}thread/${sema.id("a")}`)
  const held = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await page.route(
    "**/api/thread**",
    async (route) => {
      const response = await route.fetch()
      held.resolve()
      await release.promise
      await route.fulfill({ response })
    },
    { times: 1 },
  )
  addEvents(github, "a", [comment("bob", "First reply", 5)])
  await sema.sync()
  await held.promise
  addEvents(github, "a", [comment("bob", "Latest reply", 1)])
  await sema.sync()
  await expect(page.getByText("Latest reply")).toBeVisible()
  const received = page.waitForResponse("**/api/thread**")
  release.resolve()
  await (await received).finished()
  await expect(page.getByText("Latest reply")).toBeVisible()
})

test("a second tab drops actions while Done is held and restores them after Undo", async ({
  page,
  github,
  start,
}) => {
  putThread(github, { id: "a", title: "Widget" })
  const sema = await start({ undoMs: 2000 })
  const reader = await page.context().newPage()
  const url = `${sema.url}thread/${sema.id("a")}`
  await reader.goto(url)
  const done = (p: Page) => p.getByRole("button", { name: "Done", exact: true })
  await expect(done(reader)).toBeVisible()
  await page.goto(url)
  await done(page).click()
  await expect(done(reader)).toHaveCount(0)
  await page.getByRole("button", { name: "Undo" }).click()
  await expect(done(reader)).toBeVisible()
  await expect(reader).toHaveURL(url)
  await reader.close()
})

test("the earlier activity link counts only items still missing after restoring review context", async ({
  page,
  github,
  start,
}) => {
  const root = review("bob", 100, {
    comments: [{ path: "a.ts", line: 1, code: "x()", body: "Can we remove this?" }],
  })
  const comments = Array.from({ length: 20 }, (_, i) =>
    comment("bob", "Comment " + i, 50 - i),
  )
  putThread(github, { id: "pr", title: "Review", events: [...root, ...comments] })
  const sema = await start({ undoMs: 20 })
  await page.goto(`${sema.url}thread/${sema.id("pr")}`)
  const earlier = page.locator(".earlier")
  await expect(earlier).toContainText("2 earlier items")
  await expect(earlier).toHaveAttribute("href", "https://github.com/acme/widgets/pull/100")
  addEvents(github, "pr", reply(root[0]!, "carol", "Yes", 10))
  await sema.sync()
  await expect(page.locator(".review-thread")).toHaveAttribute(
    "data-root",
    `review_comment:${root[0]!.id}`,
  )
  await expect(earlier).toContainText("3 earlier items")
  await page.keyboard.press("d")
  await expect(page).toHaveURL(sema.url)
  await sema.settle()
  addEvents(
    github,
    "pr",
    Array.from({ length: 28 }, (_, i) => comment("bob", "Another " + i, 9 - i / 4)),
  )
  await sema.sync()
  await openThread(page, "Review")
  await expect(earlier).toContainText("1 earlier item on GitHub")
})

test("the opened date stays on an inbox row after reading a direct review request", async ({
  page,
  github,
  start,
}) => {
  putThread(github, {
    id: "a",
    title: "Update the sync loop",
    reason: "review_requested",
    createdAt: minutesAgo(200),
    updatedAt: minutesAgo(3),
  })
  const sema = await start()
  await page.goto(sema.url)
  const link = row(page, "Update the sync loop")
  const opened = link.locator("time[title^='Opened ']")
  await expect(link.locator(".row-unseen")).toBeVisible()
  await expect(opened).toBeVisible()
  const date = await opened.getAttribute("title")
  await openThread(page, "Update the sync loop")
  await page.getByRole("button", { name: /inbox/i }).click()
  await expect(link.locator(".row-unseen")).toHaveCount(0)
  await expect(opened).toHaveAttribute("title", date!)
})

test("a broken filters file explains the edit instead of offering a retry", async ({
  page,
  github,
  start,
}) => {
  putThread(github, { id: "a", title: "Widget" })
  const sema = await start({ filters: { rules: "invalid" } })
  await page.goto(sema.url)
  await expect(page.locator(".banner-error")).toContainText(
    "Filters are off. Fix filters.json",
  )
  await expect(page.getByRole("button", { name: "Retry" })).toHaveCount(0)
  await expect(row(page, "Widget")).toBeVisible()
})

test("the Done list follows native focus and j", async ({ page, github, start }) => {
  putThread(github, { id: "a", title: "A" })
  putThread(github, { id: "b", title: "B" })
  const sema = await start({
    filters: { rules: [{ id: "all", name: "all", repo: "acme/widgets" }] },
  })
  await page.goto(sema.url + "done")
  const rows = page.locator(".thread-row")
  await expect(rows).toHaveCount(2)
  await page.getByRole("button", { name: "Refresh" }).focus()
  await page.keyboard.press("j")
  await expect(rows.first()).toBeFocused()
  await page.keyboard.press("Tab")
  await expect(rows.last()).toBeFocused()
  const target = await rows.last().getAttribute("href")
  await page.keyboard.press("Enter")
  await expect(page).toHaveURL(new URL(target!, sema.url).href)
})
