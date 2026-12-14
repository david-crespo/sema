// A thread's page while new activity arrives for it: the page stays as the
// reader left it, with the new activity added in place.

import type { Page, Route } from "@playwright/test"
import {
  addEvents,
  comment,
  event,
  expect,
  openThread,
  putThread,
  reply,
  review,
  test,
} from "./fixtures.ts"

/** A timeline item (a one-line event or a comment card) containing `text` */
const item = (page: Page, text: string) =>
  page.locator(".timeline").locator(".event-line, .event-card").filter({ hasText: text })

type Fixtures = Parameters<Parameters<typeof test>[2]>[0]

/** Start sema and open a thread taller than a 500-pixel window: 17 commits, a
 *  short comment, and a tall one at the bottom */
async function openTallThread({
  page,
  github,
  start,
}: Pick<Fixtures, "page" | "github" | "start">) {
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
  return sema
}

test.describe("new activity on an open thread", () => {
  test("shows above a reader scrolled down without moving the rows on screen, and is seen only once its end has been on screen", async ({
    page,
    github,
    start,
  }) => {
    const sema = await openTallThread({ page, github, start })
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
    const seen = () => sema.store.seenKeys(sema.id("m"))
    await expect.poll(() => seen().size).toBe(19)
    const top = async () => (await page.getByText("Step 30 of the plan.").boundingBox())!.y
    const before = await top()

    const late = comment("dave", "Ready when you are", 1)
    addEvents(github, "m", [late])
    await sema.sync()
    await expect(item(page, "Ready when you are")).not.toBeInViewport()
    expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(1)
    // After the dwell time and the batch's send, the new comment is still unseen
    await page.waitForTimeout(2500)
    expect(seen().has(`commented:${late.id}`)).toBe(false)

    await item(page, "Ready when you are").scrollIntoViewIfNeeded()
    await expect.poll(() => seen().has(`commented:${late.id}`)).toBe(true)
  })

  test("a restart of sema fetches the thread again and leaves the reader where they were", async ({
    page,
    github,
    start,
  }) => {
    const sema = await openTallThread({ page, github, start })
    await page.evaluate(() => window.scrollTo(0, 900))
    // The server's answers as they are after a restart
    const restarted = async (route: Route) => {
      const response = await route.fetch({ timeout: 0 }).catch(() => null)
      if (!response) return
      const json = await response.json()
      const again = (t: object) => ({ ...t, revision: 1 })
      await route
        .fulfill({
          response,
          json: json.rows
            ? { ...json, boot: "restarted", rows: json.rows.map(again) }
            : again(json),
        })
        .catch(() => {})
    }
    await page.route("**/api/inbox*", restarted)
    await page.route("**/api/thread?*", restarted)
    const fetched = page.waitForResponse("**/api/thread?*")
    putThread(github, { id: "n", title: "Add caching" })
    await sema.sync()
    await fetched
    await page.waitForTimeout(300)
    expect(await page.evaluate(() => scrollY)).toBe(900)
  })

  test("leaves a card opened by hand open, and opens a review thread that was folded to one line for its new reply", async ({
    page,
    github,
    start,
  }) => {
    const [root, verdict] = review("bob", 60, {
      comments: [
        { path: "src/cache.ts", line: 12, code: "let c = {}", body: "Rename to cache" },
      ],
    })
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
    await openThread(page, "Add caching")
    await expect(page.getByText("Rename to cache")).toBeHidden()
    await item(page, "carol").getByRole("button", { name: /carol/ }).click()
    await expect(page.getByText("Ship it?")).toBeVisible()

    addEvents(github, "pr", [
      comment("erin", "Looks good", 2),
      ...reply(root!, "alice", "Renamed it", 1),
    ])
    await sema.sync()
    await expect(page.getByText("Looks good")).toBeVisible()
    await expect(page.getByText("Ship it?")).toBeVisible()
    await expect(page.getByText("Renamed it")).toBeVisible()
    await expect(page.getByRole("button", { name: /1 earlier comment/i })).toBeVisible()
  })

  test("keeps the rows below in place when a review thread filling the window gets a reply and moves to the top", async ({
    page,
    github,
    start,
  }) => {
    const plan = Array.from({ length: 40 }, (_, i) => `Step ${i + 1} of the plan.`)
    const [root, verdict] = review("bob", 60, {
      comments: [{ path: "src/cache.ts", line: 12, code: "x", body: plan.join("\n\n") }],
    })
    putThread(github, {
      id: "pr",
      title: "Add caching",
      events: [comment("carol", "Before the review", 120), root!, verdict!],
    })
    const sema = await start()
    await page.setViewportSize({ width: 1280, height: 500 })
    await page.goto(sema.url)
    await openThread(page, "Add caching")
    await page.getByText("Step 20 of the plan.").evaluate((e) => e.scrollIntoView())
    const top = async () => (await item(page, "Before the review").boundingBox())!.y
    const before = await top()

    addEvents(github, "pr", [
      comment("erin", "Looks good", 2),
      ...reply(root!, "alice", "Renamed it", 1),
    ])
    await sema.sync()
    await expect(page.getByText("Renamed it")).toBeAttached()
    expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(1)
  })

  test("shows at the top for a reader at the top, without scrolling", async ({
    page,
    github,
    start,
  }) => {
    const sema = await openTallThread({ page, github, start })

    addEvents(github, "m", [comment("dave", "Ready when you are", 1)])
    await sema.sync()
    await expect(item(page, "Ready when you are")).toBeInViewport()
    expect(await page.evaluate(() => scrollY)).toBe(0)
  })
})
