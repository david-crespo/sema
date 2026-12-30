// Desktop e2e tests covering the inbox list, thread view, reading state, actions, and Done list.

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

/** Timeline item (event line or comment card) containing `text`. */
const item = (page: Page, text: string | RegExp) =>
  timeline(page).locator(".event-line, .event-card").filter({ hasText: text })

/** Review thread container matching `text`. */
const thread = (page: Page, text: string | RegExp) =>
  timeline(page).locator(".review-thread").filter({ hasText: text })

/** Assert that `texts` appear in order in the timeline. */
async function expectOrder(page: Page, texts: string[]) {
  const all = await timeline(page).innerText()
  const at = texts.map((t) => all.indexOf(t))
  expect(
    at.every((i, n) => i >= 0 && (n === 0 || i > at[n - 1]!)),
    `${texts} in order`,
  ).toBe(true)
}

/** Wait for an `/api/inbox` response that no longer includes thread `id`. */
const heardGone = (page: Page, id: number) =>
  page.waitForResponse(
    async (r) =>
      new URL(r.url()).pathname === "/api/inbox" &&
      !((await r.json()) as InboxView).rows.some((t) => t.id === id),
  )

test.describe("inbox list", () => {
  test("shows each thread's repo, number, and state along with the inbox count", async ({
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
    await expect(page.getByText(/simulate/i)).toBeVisible()
  })

  test("renders the inbox list and count immediately on load without waiting for live updates", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "a", title: "Crash on save" })
    putThread(github, { id: "b", title: "Add caching" })
    const sema = await start()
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

  test("prefetches thread activity on hover so clicking opens without a loading state", async ({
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

    // Hovering starts the fetch; clicking waits briefly before showing a loading state.
    await row(page, "Crash on save").hover()
    await expect.poll(() => requests).toBe(1)
    await row(page, "Crash on save").click()
    await expect(page.getByText("It crashes for me too")).toBeVisible()
    expect(requests).toBe(1)
    expect(await page.evaluate(() => "saidLoading" in window)).toBe(false)

    // Slow responses still navigate and show a loading indicator.
    await page.getByRole("button", { name: /inbox/i }).click()
    delay = 1000
    await row(page, "Add caching").click()
    await expect(page.getByText(/loading activity/i)).toBeVisible()
    await expect(page.getByText("Looks good")).toBeVisible()
  })

  test("prefetches the Done list on hover so clicking opens without a loading state", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "a", title: "Crash on save" })
    putThread(github, { id: "b", title: "Bump serde" })
    const sema = await start({
      filters: { rules: [{ id: "bumps", name: "Dependency bumps", title: ["bump"] }] },
    })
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

    // Hovering starts the fetch; clicking waits briefly before switching.
    const tab = page.getByRole("link", { name: "Done", exact: true })
    await tab.hover()
    await expect.poll(() => requests).toBe(1)
    await tab.click()
    await expect(page.locator(".thread-list .thread-row")).toHaveText(/Bump serde/)
    expect(requests).toBe(1)
    expect(await page.evaluate(() => "saidLoading" in window)).toBe(false)
  })
})

test.describe("navigation", () => {
  test("shows the thread creation date beside its author regardless of newer activity", async ({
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

  test("opens threads from direct links or the list and returns via in-page or browser Back", async ({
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

    // Legacy hash URLs redirect to the path-based route.
    await page.goto(`${sema.url}#thread/${sema.id("b")}`)
    await expect(page.getByRole("heading", { name: "Add caching" })).toBeVisible()
    await expect(page).toHaveURL(`${sema.url}thread/${sema.id("b")}`)
  })

  test("renders a thread's timeline immediately on direct load without waiting for API fetches", async ({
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
    // Hold all client-side API GETs to verify the server-embedded initial payload renders on its own.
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

  test("shows an error with Retry for an unknown thread URL", async ({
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

  test("Cmd/Ctrl-clicking a row opens the thread in a new tab without navigating the list", async ({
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
  test("displays PR reviews, inline comments, commits, force-pushes, and merges as new activity", async ({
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
    // Only the verb links to the commit, not the commit message.
    await expect(
      item(page, /handle empty files/i).getByRole("link", {
        name: "committed",
        exact: true,
      }),
    ).toHaveAttribute("href", "https://github.com/acme/widgets/commit/abc1234")
    await expect(item(page, /force-pushed/i)).toContainText("alice")
    await expect(item(page, /requested changes/i)).toContainText("A few things to fix")
    // File path and diff hunk render on the review thread wrapper, not the comment card.
    await expect(thread(page, "Off by one here")).toContainText("src/parse.ts:42")
    await expect(thread(page, "Off by one here")).toContainText("let i = 0")
    await expect(item(page, /approved/i)).toContainText("carol")
    await expect(item(page, /merged/i)).toContainText("carol")
  })

  test("renders assignment, label, and milestone events as timeline lines", async ({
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

  test("shows a CI failure badge and run links on a PR until the re-run passes", async ({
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
    // Failed-run notifications fold into the PR's row rather than adding separate rows.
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

  test("groups standalone failed workflow runs by branch and links to the latest run", async ({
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
    // Workflow runs have no GitHub subscription, so only Done is shown.
    await expect(page.getByRole("button", { name: "Done", exact: true })).toBeVisible()
    await expect(page.getByRole("button", { name: "Unsubscribe" })).toHaveCount(0)
  })

  test("detects merges on run-only PRs and clears the thread when merged by the user", async ({
    page,
    github,
    start,
  }) => {
    /** Create a PR authored by the user whose only notification is a failed workflow run. */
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

  test("collapses long opening posts behind Show more unless they nearly fit or have no activity", async ({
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
    // Slightly over the 200px cutoff (within 1.5x), so it stays expanded.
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

  test("shows a new review reply with earlier comments collapsed", async ({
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
    // File path and diff hunk appear once above all comments in the thread.
    await expect(page.getByText("src/cache.ts:12")).toHaveCount(1)
    await expect(page.getByText("let c = {}")).toHaveCount(1)
  })

  test("marks resolved review threads, expands them when unread, and collapses them once seen", async ({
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
    // Both inline comments and their two wrapper review events are marked seen.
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

test("collapsed comments and review threads show a text preview without blockquotes", async ({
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

test("shows reactions below expanded comments, inline on collapsed comments, and on collapsed review thread summaries", async ({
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
  // Items before the user's own reply count as seen without posting to /api/seen.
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

  const ship = item(page, "Ship it")
  await expect(ship.locator(".event-card-content .reactions")).toHaveAccessibleName(
    "Reactions: thumbs up 3, hooray 1",
  )
  await expect(ship.locator(".reactions")).toHaveCount(1)
  const fix = item(page, "Pushed a fix")
  await expect(fix.getByRole("button")).toContainText("commentedPushed a fix👍140m")
  await fix.getByRole("button").click()
  await expect(fix.locator(".event-card-head .reactions")).toHaveCount(0)
  await expect(fix.locator(".event-card-content .reactions")).toBeVisible()
  await expect(
    thread(page, "Moved it").locator(".event-card-content .reactions"),
  ).toHaveAccessibleName("Reactions: heart 1")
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

/** Create a PR with a comment and a review comment that have reactions and reactor lists. */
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

test("hovering or focusing comment reactions fetches reactors once and keeps the popover open on pointer entry", async ({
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

  // Brief hover neither opens the popover nor fetches reactors.
  await chips.hover()
  await away.hover()
  await page.waitForTimeout(400)
  await expect(who).toBeHidden()
  expect(github.state.reactorFetches).toEqual([])

  await chips.hover()
  await expect(who.locator(".reactors-row")).toHaveText(["👍alice, carol", "🎉dave"])
  await expect(who.getByRole("img", { name: "thumbs up" })).toBeVisible()
  expect(github.state.reactorFetches).toEqual([ship])
  // Clicking or moving the pointer into the popover keeps it open.
  await chips.click()
  await who.hover()
  await page.waitForTimeout(400)
  await expect(who).toBeVisible()
  await away.hover()
  await expect(who).toBeHidden()
  await chips.hover()
  await expect(who).toBeVisible()
  expect(github.state.reactorFetches).toEqual([ship])
  // Escape closes the popover without leaving the thread.
  await page.keyboard.press("Escape")
  await expect(who).toBeHidden()
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Add caching")

  // Keyboard focus opens the popover and tabbing away closes it.
  await chips.focus()
  await page.keyboard.press("Tab")
  await page.keyboard.press("Shift+Tab")
  await expect(chips).toBeFocused()
  await expect(who).toBeVisible()
  await page.keyboard.press("Tab")
  await expect(who).toBeHidden()

  // Opening another popover or a shortcut dialog closes the current one.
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

test("tapping comment reactions toggles the reactor popover and tapping outside closes it @touch", async ({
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
  // Popover stays within viewport bounds.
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

test("shows an error when fetching reactors fails and retries on reopen", async ({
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
  test("marks non-text events seen on open and comments seen only after scrolling into view", async ({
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
    // Short enough that the oldest of 20 items is below the fold.
    await page.setViewportSize({ width: 1280, height: 500 })
    await page.goto(sema.url)
    const dot = (title: string) =>
      row(page, title).getByRole("img", { name: "Unseen activity" })

    // Commits below the fold are marked seen on open.
    await openThread(page, "Split the parser")
    await expect(item(page, "Step 1.")).not.toBeInViewport()
    await expect.poll(() => sema.store.seenKeys(sema.id("c")).size).toBe(20)
    await page.getByRole("button", { name: /inbox/i }).click()
    await expect(dot("Split the parser")).toHaveCount(0)

    // The unread comment below the fold keeps the dot until scrolled into view.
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

  test("scrolling to the bottom in one jump marks passed comments seen", async ({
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

  test("new activity after Done returns the thread to the inbox with earlier comments collapsed", async ({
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

    const earlier = page.getByRole("button", { name: /bob/ })
    await expect(earlier).toHaveAttribute("aria-expanded", "false")
    await expect(post(page, "Stack trace attached")).toBeHidden()
    await earlier.click()
    await expect(post(page, "Stack trace attached")).toBeVisible()
    await earlier.click()
    await expect(post(page, "Stack trace attached")).toBeHidden()
  })

  test("returns a thread to the inbox when new activity arrives right after marking it done", async ({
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

    // Pause live updates until after the new comment syncs.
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
  test("Done and Unsubscribe apply to each thread independently and Undo restores only the last", async ({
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

  test("shows an activity summary under the row title, prioritizing unread mentions", async ({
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

    // After reading, the summary stays visible without the "+1 more" suffix.
    await openThread(page, "Add caching")
    await expect.poll(() => sema.store.seenKeys(sema.id("pr")).size).toBe(3)
    await page.getByRole("button", { name: "← Inbox" }).click()
    await expect(pr.locator(".row-unseen")).toHaveCount(0)
    await expect(news).toHaveText("bob mentioned you: @me can you look?")
  })

  test("hovering a row reveals Done, Unsubscribe, and GitHub link actions without opening the thread", async ({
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

  test("hides the Undo button just before the server send deadline", async ({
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
    // Poll on requestAnimationFrame to measure accurately when the button disappears.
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

  test("shows an error and keeps the thread done when Undo arrives after the deadline", async ({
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

    // Pause page timers (simulating a background tab) so the server deadline passes first.
    await page.clock.pauseAt(Date.now() + 1000)
    await page.getByRole("button", { name: "Done", exact: true }).click()
    expect(await actions(sema, "a")).toEqual([["done", "user"]])
    await toast(page).getByRole("button", { name: /undo/i }).click()
    await expect(toast(page)).toContainText(/too late to undo: already recorded/i)
    await expect(row(page, "Crash on save")).toHaveCount(0)
    expect(await actions(sema, "a")).toEqual([["done", "user"]])
  })

  test("Undo after Done during incoming activity restores the thread once with the new comment", async ({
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

  test("keeps the thread in the inbox and shows a plain error when the server rejects an action", async ({
    page,
    github,
    start,
    allowErrors,
  }) => {
    allowErrors(/status of 404/)
    putThread(github, { id: "a", title: "Crash on save", kind: "Issue" })
    const sema = await start()
    await page.route("**/api/act", (route) =>
      route.fulfill({ status: 404, body: "Thread not found" }),
    )
    await page.goto(sema.url)
    await openThread(page, "Crash on save")

    await page.getByRole("button", { name: "Done", exact: true }).click()
    await expect(toast(page)).toContainText(/couldn't mark done/i)
    await expect(toast(page)).not.toContainText("{")
    await expect(row(page, "Crash on save")).toBeVisible()
    expect(await actions(sema, "a")).toEqual([])
  })

  test("keeps optimistically cleared threads hidden while /api/act is in flight and other threads arrive", async ({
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
    // Sync a new thread so the inbox update still includes the pending-done thread on the server.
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

  test("rejects Done when unseen activity arrived on the server and displays the new activity", async ({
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

    // Retrying Done succeeds after the new activity is displayed.
    await page.getByRole("button", { name: "Done", exact: true }).click()
    await expect(row(page, "Crash on save")).toHaveCount(0)
    expect(await actions(sema, "s")).toEqual([["done", "user"]])
  })
})

test.describe("sync, state, and errors", () => {
  test("updates the inbox on background sync, Refresh click, and window focus", async ({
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

    // Focusing the window triggers /api/sync (throttled by GitHub's poll interval in Inbox.wake).
    const asked = page.waitForRequest("**/api/sync")
    await page.evaluate(() => window.dispatchEvent(new Event("focus")))
    await asked
  })

  test("reloads when a newer client build is served, waiting until the undo toast clears", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "a", title: "Crash on save" })
    putThread(github, { id: "b", title: "Add caching" })
    const sema = await start()
    // The client build to advertise in place of the real one. Intercept from the start, so
    // that no poll can get past it.
    let build: string | null = null
    await page.route("**/api/inbox*", async (route) => {
      // Ignore aborts when the page reloads.
      const res = await route.fetch({ timeout: 0 }).catch(() => null)
      if (!res) return
      const json = await res.json()
      if (build) json.build = build
      await route.fulfill({ response: res, json }).catch(() => {})
    })
    await page.goto(sema.url)
    await page.evaluate(() => Object.assign(window, { before: true }))
    await openThread(page, "Crash on save")
    await page.getByRole("button", { name: "Done", exact: true }).click()
    await expect(toast(page)).toBeVisible()
    build = "/assets/new.js"
    putThread(github, { id: "c", title: "Release checklist", reason: "mention" })
    await sema.sync()
    await expect(row(page, "Release checklist")).toBeVisible()
    expect(await page.evaluate(() => "before" in window)).toBe(true)
    // The reloaded page has to get its own build, or it would reload again.
    build = null
    const reloaded = page.waitForEvent("load")
    await sema.settle()
    await reloaded
    expect(await page.evaluate(() => "before" in window)).toBe(false)
  })

  test("preserves scroll position across reloads and when returning from a thread to the inbox", async ({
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

    // Scroll the row fully into view before recording listY so clicking does not shift it.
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

  test("restores a thread with an error banner when Done fails and displays sync errors", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "f", title: "Crash on save" })
    putThread(github, { id: "a", title: "Add caching" })
    // Use live mode against the fake client so write() actually runs and can fail.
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

    await failed.getByRole("button", { name: "Dismiss" }).click()
    await expect(failed).toBeHidden()
    await expect(row(page, "Crash on save")).toBeVisible()
    await openThread(page, "Crash on save")
    await page.getByRole("button", { name: "Done", exact: true }).click()
    await expect(failed).toBeVisible()

    github.client.write = write
    await openThread(page, "Crash on save")
    await page.getByRole("button", { name: "Done", exact: true }).click()
    await expect(failed).toBeHidden()
    expect(await actions(sema, "f")).toEqual([["done", "user"]])
    await expect(row(page, "Crash on save")).toHaveCount(0)
  })

  test("wraps long unbroken error messages without horizontal overflow at phone width", async ({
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
    /** Horizontal overflow in pixels relative to the viewport width. */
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

  test("shows an unreachable banner on 503 and recovers when the server returns", async ({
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

test.describe("Done list", () => {
  test("lists cleared threads with actor, reason, and timestamp", async ({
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
    // User Done actions show no badge.
    await expect(rows.nth(1).locator(".done-badge")).toHaveCount(0)
    // Hovering a Done row only shows the GitHub link.
    await rows.nth(1).hover()
    const actions = page.locator(".row-wrap").nth(1).locator(".row-actions")
    await expect(actions.getByRole("link", { name: "Open on GitHub" })).toBeVisible()
    await expect(actions.getByRole("button")).toHaveCount(0)
    await expect(rows.nth(2).locator(".done-badge")).toHaveText(
      'Filter "Dependency bumps" · title has "bump"',
    )

    // Opening a Done thread shows its done callout and returns to Done on back.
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
    await page.keyboard.press("g")
    await page.keyboard.press("d")
    await expect(page).toHaveURL(/\/done$/)
  })
})

test("updates an open run-only PR after a body edit without fetching on unchanged syncs", async ({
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

test("Retry after an initial sync failure re-fetches notifications", async ({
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

test("hides actions in another tab while Done is pending and restores them on Undo", async ({
  page,
  github,
  start,
}) => {
  putThread(github, { id: "a", title: "Widget" })
  const sema = await start({ undoMs: 15000 })
  const reader = await page.context().newPage()
  const url = `${sema.url}thread/${sema.id("a")}`
  await reader.goto(url)
  const done = (p: Page) => p.getByRole("button", { name: "Done", exact: true })
  await expect(done(reader)).toBeVisible()
  // Chromium slows down a tab in the background, which can hold up clicks.
  await page.bringToFront()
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

test("shows a config error without Retry when filters.json is invalid", async ({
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
