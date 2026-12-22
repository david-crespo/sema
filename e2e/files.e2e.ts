// A pull request's thread page: its Activity and Files tabs, their addresses
// and history, their keys, and the file list's links, badges, and length.

import { createHash } from "node:crypto"
import type { Page } from "@playwright/test"
import {
  addEvents,
  comment,
  event,
  expect,
  failRun,
  file,
  openThread,
  post,
  putThread,
  review,
  row,
  test,
} from "./fixtures.ts"

const tab = (page: Page, name: "Activity" | "Files") =>
  page.getByRole("navigation", { name: "Pull request" }).getByRole("link", {
    name: new RegExp(`^${name}`),
  })

/** A file's row, a link named by its path */
const fileLink = (page: Page, path: string) =>
  page.locator(".file-list").getByRole("link", { name: new RegExp(path) })

const FILES = [
  file("docs/sync.md", { additions: 14, deletions: 2 }),
  file("src/github/rate-limit.ts", {
    status: "renamed",
    previousPath: "src/github/limits.ts",
    additions: 4,
    deletions: 4,
  }),
  file("src/sync/backoff.ts", { status: "added", additions: 84, deletions: 0 }),
]

test.describe("a pull request's tabs", () => {
  test("a push updates the open Files tab with only a failed run notification", async ({
    page,
    github,
    start,
  }) => {
    const spec = { id: "pr", title: "Fix widget", number: 9 }
    putThread(github, { ...spec, files: [file("old.ts")] })
    github.state.inbox = []
    const run = failRun(github, "Build", { pull: 9 })
    const sema = await start()
    await page.goto(`${sema.url}thread/${sema.id(`run-${run.id}`)}/files`)
    await expect(fileLink(page, "old.ts")).toBeVisible()
    putThread(github, { ...spec, files: [file("new.ts")], head: "b".repeat(40) })
    github.state.inbox = github.state.inbox.filter((n) => n.id !== "pr")
    await sema.sync()
    await expect(fileLink(page, "new.ts")).toBeVisible()
    await expect(fileLink(page, "old.ts")).toHaveCount(0)
  })

  test("Activity and Files each have an address, and back goes from Files to Activity to the list", async ({
    page,
    github,
    start,
  }) => {
    const { repo, number } = putThread(github, {
      id: "pr",
      title: "Back off when rate limited",
      files: FILES,
      events: [comment("bob", "Looks right to me", 20)],
    })
    putThread(github, { id: "i", title: "Crash on save", kind: "Issue" })
    const sema = await start()
    await page.goto(sema.url)

    await openThread(page, "Back off when rate limited")
    await expect(tab(page, "Activity")).toHaveAttribute("aria-current", "page")
    await expect(tab(page, "Files")).toHaveText("Files3")
    await expect(page.locator(".tabs-size")).toHaveText("+102−6")
    await expect(page.getByText("Looks right to me")).toBeVisible()
    // The tabs take the place of the label over the activity
    await expect(page.locator(".timeline-label")).toHaveCount(0)

    await tab(page, "Files").click()
    await expect(page).toHaveURL(new RegExp(`/thread/${sema.id("pr")}/files$`))
    await expect(tab(page, "Files")).toHaveAttribute("aria-current", "page")
    await expect(fileLink(page, "docs/sync.md")).toBeVisible()
    await expect(page.locator(".file-lines")).toHaveText(["+14−2", "+4−4", "+84"])
    await expect(fileLink(page, "limits.ts → rate-limit.ts")).toBeVisible()
    await expect(page.getByText("Looks right to me")).toBeHidden()
    // A file links to its place in GitHub's diff, in a new tab
    const sha = createHash("sha256").update("src/github/rate-limit.ts").digest("hex")
    const link = fileLink(page, "rate-limit.ts")
    await expect(link).toHaveAttribute(
      "href",
      `https://github.com/${repo}/pull/${number}/files#diff-${sha}`,
    )
    await expect(link).toHaveAttribute("target", "_blank")

    await page.reload()
    await expect(fileLink(page, "docs/sync.md")).toBeVisible()
    await page.goBack()
    await expect(page).toHaveURL(new RegExp(`/thread/${sema.id("pr")}$`))
    await expect(page.getByText("Looks right to me")).toBeVisible()
    await page.goBack()
    await expect(row(page, "Crash on save")).toBeVisible()

    // The page's back button goes to the list from either tab
    await openThread(page, "Back off when rate limited")
    await tab(page, "Files").click()
    await expect(fileLink(page, "docs/sync.md")).toBeVisible()
    await page.getByRole("button", { name: /inbox/i }).click()
    await expect(row(page, "Crash on save")).toBeVisible()
    await expect(page).not.toHaveURL(/\/thread/)

    // Back to Activity from a link to Files takes the place of Files
    await page.goto(`${sema.url}thread/${sema.id("pr")}/files`)
    await tab(page, "Activity").click()
    await expect(page).toHaveURL(new RegExp(`/thread/${sema.id("pr")}$`))
    await page.getByRole("button", { name: /inbox/i }).click()
    await expect(row(page, "Crash on save")).toBeVisible()

    // An issue has no tabs
    await openThread(page, "Crash on save")
    await expect(page.getByRole("navigation", { name: "Pull request" })).toHaveCount(0)
  })

  test("a and f show each tab on a pull request, and the shortcuts list them only there", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "pr", title: "Back off when rate limited", files: FILES })
    putThread(github, { id: "i", title: "Crash on save", kind: "Issue" })
    const sema = await start()
    await page.goto(`${sema.url}thread/${sema.id("pr")}`)
    await expect(tab(page, "Activity")).toHaveAttribute("aria-current", "page")

    await page.keyboard.press("f")
    await expect(page).toHaveURL(new RegExp(`/thread/${sema.id("pr")}/files$`))
    await page.keyboard.press("f")
    await expect(tab(page, "Files")).toHaveAttribute("aria-current", "page")
    await page.keyboard.press("a")
    await expect(page).toHaveURL(new RegExp(`/thread/${sema.id("pr")}$`))
    await page.keyboard.press("?")
    const keys = page.getByRole("dialog", { name: "Keyboard" })
    await expect(keys).toContainText("Show files")
    await expect(keys).toContainText("Show activity")
    await page.keyboard.press("?")

    await page.goto(`${sema.url}thread/${sema.id("i")}`)
    await expect(page.getByRole("heading", { name: "Crash on save" })).toBeVisible()
    await page.keyboard.press("f")
    await page.keyboard.press("?")
    await expect(keys).toBeVisible()
    await expect(keys).not.toContainText("Show files")
    await expect(page).toHaveURL(new RegExp(`/thread/${sema.id("i")}$`))
  })

  test("a file's badge counts its review threads, is blue while one has a comment not seen, and goes to the first unread one", async ({
    page,
    github,
    start,
  }) => {
    const code = { code: "retry()" }
    putThread(github, {
      id: "pr",
      title: "Back off when rate limited",
      files: FILES,
      events: [
        ...review("carol", 300, {
          comments: [{ path: "src/sync/backoff.ts", line: 3, body: "Why three?", ...code }],
        }),
        ...Array.from({ length: 12 }, (_, i) => comment("bob", `Comment ${i}`, 200 - i)),
        ...review("carol", 30, {
          comments: [
            { path: "src/sync/backoff.ts", line: 9, body: "And here?", ...code },
            { path: "docs/sync.md", line: 1, body: "Typo", ...code },
          ],
        }),
      ],
    })
    const sema = await start()
    await page.goto(`${sema.url}thread/${sema.id("pr")}/files`)

    const badge = (path: string) =>
      page.locator(".file-row", { hasText: path }).getByRole("button")
    await expect(badge("src/sync/backoff.ts")).toHaveAccessibleName("2 review threads, new")
    await expect(badge("docs/sync.md")).toHaveAccessibleName("1 review thread, new")
    await expect(badge("rate-limit.ts")).toHaveCount(0)
    await expect(badge("docs/sync.md")).toHaveClass(/is-unseen/)

    const seen = page.waitForResponse((r) => r.url().endsWith("/api/seen"))
    await badge("src/sync/backoff.ts").click()
    await expect(page).toHaveURL(new RegExp(`/thread/${sema.id("pr")}$`))
    // The first thread on the page is the newest
    await expect(post(page, "And here?")).toBeInViewport()
    await expect(page.locator(".review-thread.is-target")).toContainText("backoff.ts:9")

    // Once the thread's comments are seen, its badge is gray, with no reload.
    // The older thread on backoff.ts is far below, still unseen.
    await expect(post(page, "Typo")).toBeInViewport()
    await seen
    await page.keyboard.press("f")
    await expect(badge("docs/sync.md")).not.toHaveClass(/is-unseen/)
    await expect(badge("src/sync/backoff.ts")).toHaveClass(/is-unseen/)
    await badge("src/sync/backoff.ts").click()
    await expect(page.locator(".review-thread.is-target")).toContainText("backoff.ts:3")
    await expect(post(page, "Why three?")).toBeInViewport()
  })

  test("a badge's jump leaves the newer comments it passes over unseen until their end is on screen", async ({
    page,
    github,
    start,
  }) => {
    const plan = Array.from({ length: 40 }, (_, i) => `Step ${i + 1} of the plan.`)
    const inline = review("carol", 300, {
      comments: [{ path: "src/sync/backoff.ts", line: 3, body: "Why three?", code: "x" }],
    })
    const tall = comment("bob", plan.join("\n\n"), 100)
    putThread(github, {
      id: "pr",
      title: "Back off when rate limited",
      files: FILES,
      events: [
        ...inline,
        ...Array.from({ length: 16 }, (_, i) =>
          event("committed", "alice", 200 - i, { sha: `c${i}`, body: `Step ${i + 1}.` }),
        ),
        tall,
      ],
    })
    const sema = await start()
    await page.setViewportSize({ width: 1280, height: 500 })
    // Files is reached from Activity, so the badge goes back in history
    await page.goto(sema.url)
    await openThread(page, "Back off when rate limited")
    await tab(page, "Files").click()
    const seen = () => sema.store.seenKeys(sema.id("pr"))
    const tallKey = `commented:${tall.id}`
    await page
      .locator(".file-row", { hasText: "src/sync/backoff.ts" })
      .getByRole("button")
      .click()
    await expect(post(page, "Why three?")).toBeInViewport()
    await expect(post(page, "Step 40 of the plan.")).not.toBeInViewport()
    await expect.poll(() => seen().has(`review_comment:${inline[0]!.id}`)).toBe(true)
    // After the dwell time and the batch's send, the comment above the jump is
    // still unseen
    await page.waitForTimeout(2500)
    expect(seen().has(tallKey)).toBe(false)
    await expect(tab(page, "Activity").locator(".tab-dot")).toBeVisible()

    await post(page, "Step 40 of the plan.").scrollIntoViewIfNeeded()
    await expect.poll(() => seen().has(tallKey)).toBe(true)
  })

  test("a long list shows its first 30 files until Show all, and a pull request with no list links to GitHub", async ({
    page,
    github,
    start,
  }) => {
    const many = Array.from({ length: 35 }, (_, i) => file(`gen/api-${i}.ts`))
    putThread(github, { id: "big", title: "Regenerate the clients", files: many })
    const { repo, number } = putThread(github, {
      id: "huge",
      title: "Vendor everything",
      files: null,
    })
    const sema = await start()
    await page.goto(`${sema.url}thread/${sema.id("big")}/files`)
    const rows = page.locator(".file-list").getByRole("link")
    await expect(rows).toHaveCount(30)
    await page.getByRole("button", { name: "Show all 35 files" }).click()
    await expect(rows).toHaveCount(35)
    await expect(page.getByRole("button", { name: /show all/i })).toHaveCount(0)

    await page.goto(`${sema.url}thread/${sema.id("huge")}/files`)
    await expect(page.getByText(/GitHub gives no list/)).toBeVisible()
    await expect(page.getByRole("link", { name: /see them on github/i })).toHaveAttribute(
      "href",
      `https://github.com/${repo}/pull/${number}/files`,
    )
    // Without a size, the Files tab has no count
    await expect(tab(page, "Files")).toHaveText("Files")
  })

  test("nothing is marked seen while Files is on screen, though the thread counts as opened, and the dot goes once all is seen", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, {
      id: "pr",
      title: "Back off when rate limited",
      files: FILES,
      events: [comment("bob", "Looks right to me", 20)],
    })
    const sema = await start()
    await page.goto(`${sema.url}thread/${sema.id("pr")}/files`)
    await expect(fileLink(page, "docs/sync.md")).toBeVisible()
    await expect.poll(() => sema.store.inboxRows()[0]?.opened).toBe(true)
    // An item is seen after half a second on screen
    await page.waitForTimeout(1500)
    expect(sema.store.seenKeys(sema.id("pr")).size).toBe(0)

    const dot = page.getByTitle("New activity")
    await expect(dot).toBeVisible()
    await tab(page, "Activity").click()
    await expect.poll(() => sema.store.seenKeys(sema.id("pr")).size).toBe(1)
    await expect(dot).toHaveCount(0)
  })

  test("files that fail to load say so with a retry, and the activity loads all the same", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, {
      id: "pr",
      title: "Back off when rate limited",
      files: FILES,
      events: [comment("bob", "Looks right to me", 20)],
    })
    github.state.filesError = new Error("GitHub 502")
    const sema = await start()
    await page.goto(`${sema.url}thread/${sema.id("pr")}/files`)
    await expect(page.getByText("Couldn't load the files: GitHub 502")).toBeVisible()
    await expect(tab(page, "Files")).toHaveText("Files3")

    // A retry that fails says so again
    await page.getByRole("button", { name: "Retry" }).click()
    await expect(page.getByText("Couldn't load the files: GitHub 502")).toBeVisible()
    github.state.filesError = null
    await page.getByRole("button", { name: "Retry" }).click()
    await expect(fileLink(page, "docs/sync.md")).toBeVisible()

    await tab(page, "Activity").click()
    await expect(page.getByText("Looks right to me")).toBeVisible()
  })

  test("the list follows a push that arrives while Files is open, also after the files failed to load", async ({
    page,
    github,
    start,
  }) => {
    const spec = { id: "pr", title: "Back off when rate limited" }
    const { number } = putThread(github, { ...spec, files: FILES.slice(0, 1) })
    github.state.filesError = new Error("GitHub 502")
    const sema = await start()
    await page.goto(`${sema.url}thread/${sema.id("pr")}/files`)
    await expect(page.getByText("Couldn't load the files: GitHub 502")).toBeVisible()
    github.state.filesError = null
    const push = async (sha: string, files: number) => {
      putThread(github, { ...spec, number, head: sha, files: FILES.slice(0, files) })
      addEvents(github, "pr", [event("committed", "alice", 0, { sha })])
      await sema.sync()
    }

    await push("b1", 2)
    await expect(fileLink(page, "rate-limit.ts")).toBeVisible()
    await push("b2", 3)
    await expect(fileLink(page, "backoff.ts")).toBeVisible()
  })
})

test.describe("a pull request's tabs @touch", () => {
  test("Files shows taller rows at phone width, and a badge goes back to the review thread", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, {
      id: "pr",
      title: "Back off when rate limited",
      files: FILES,
      events: review("carol", 30, {
        comments: [{ path: "src/sync/backoff.ts", line: 9, body: "And here?", code: "x" }],
      }),
    })
    const sema = await start()
    await page.goto(sema.url)
    await openThread(page, "Back off when rate limited")
    await tab(page, "Files").tap()
    const link = fileLink(page, "docs/sync.md")
    await expect(link).toBeVisible()
    expect((await link.boundingBox())!.height).toBe(34)
    // The page doesn't scroll sideways
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)

    await page.locator(".file-threads").tap()
    await expect(page).toHaveURL(new RegExp(`/thread/${sema.id("pr")}$`))
    await expect(post(page, "And here?")).toBeInViewport()
  })
})
