// Scenarios at phone size with touch input: swiping rows and the toast, and
// moving between threads.

import {
  actions,
  addEvents,
  comment,
  expect,
  minutesAgo,
  openThread,
  post,
  putThread,
  row,
  startSwipe,
  swipe,
  test,
  toast,
} from "./fixtures.ts"

test.describe("swiping @touch", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "startSwipe needs Chromium")

  test("swiping a row right marks it done and left unsubscribes, each on the swiped thread, and the toast swipes away", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "a", title: "Crash on save", kind: "Issue" })
    putThread(github, { id: "b", title: "Add caching" })
    putThread(github, { id: "c", title: "Release checklist" })
    const sema = await start()
    await page.goto(sema.url)

    await swipe(page, row(page, "Crash on save"), 250)
    await expect(row(page, "Crash on save")).toHaveCount(0)
    await expect(toast(page)).toContainText(/done/i)

    await swipe(page, row(page, "Add caching"), -250)
    await expect(row(page, "Add caching")).toHaveCount(0)
    await expect(toast(page)).toContainText(/unsubscribed/i)
    await expect(row(page, "Release checklist")).toBeVisible()

    await swipe(page, toast(page), 150)
    await expect(toast(page)).toBeHidden()
    expect(await actions(sema, "a")).toEqual([["done", "user"]])
    expect(await actions(sema, "b")).toEqual([
      ["unsubscribe", "user"],
      ["done", "user"],
    ])
    expect(await actions(sema, "c")).toEqual([])
  })

  // The toast shows for 4 seconds, and the page offers Undo until about 5.7
  // seconds after the act
  test("a finger on the toast keeps its Undo past the toast's time, and lifting it on Undo undoes", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "a", title: "Crash on save" })
    const sema = await start({ undoMs: 7000 })
    await page.goto(sema.url)
    await swipe(page, row(page, "Crash on save"), 250)
    const undo = toast(page).getByRole("button", { name: /undo/i })
    await expect(undo).toBeVisible()

    const lift = await startSwipe(page, undo, 0)
    await page.waitForTimeout(4300)
    await expect(undo).toBeVisible()
    await lift()
    await expect(toast(page)).toContainText(/undone/i)
    await expect(row(page, "Crash on save")).toBeVisible()
    expect(await actions(sema, "a")).toEqual([])
  })

  test("Undo goes away at the action's deadline while a finger is on the toast, and the toast goes when it lifts", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "a", title: "Crash on save" })
    const sema = await start({ undoMs: 7000 })
    await page.goto(sema.url)
    await swipe(page, row(page, "Crash on save"), 250)
    const undo = toast(page).getByRole("button", { name: /undo/i })
    await expect(undo).toBeVisible()

    const lift = await startSwipe(page, toast(page).locator(".undo-text"), 0)
    await page.waitForTimeout(4300)
    await expect(undo).toBeVisible()
    await expect(undo).toBeHidden({ timeout: 3000 })
    await expect(toast(page)).toContainText(/done/i)
    await lift()
    await expect(toast(page)).toBeHidden()
    expect(await actions(sema, "a")).toEqual([["done", "user"]])
  })

  test("a short swipe or a vertical drag on a row springs back and does nothing", async ({
    page,
    github,
    start,
  }) => {
    for (const id of ["a", "b", "c"]) putThread(github, { id, title: `Thread ${id}` })
    const sema = await start()
    await page.goto(sema.url)
    const target = row(page, "Thread b")
    const { x } = (await target.boundingBox())!

    await swipe(page, target, 10, 200)
    await swipe(page, target, 40)
    await expect.poll(async () => (await target.boundingBox())!.x).toBe(x)
    await expect(toast(page)).toBeHidden()
    for (const id of ["a", "b", "c"]) expect(await actions(sema, id)).toEqual([])
    await expect(page.getByRole("link", { name: /thread/i })).toHaveCount(3)
  })

  test("new activity that the page hears of during a swipe keeps the swipe from acting on it", async ({
    page,
    github,
    start,
    allowErrors,
  }) => {
    allowErrors(/status of 409/)
    putThread(github, {
      id: "s",
      title: "Crash on save",
      events: [comment("bob", "Stack trace attached", 30)],
    })
    const sema = await start()
    await page.goto(sema.url)
    await expect(row(page, "Crash on save")).toBeVisible()
    const shown = sema.store.inboxRows().find((r) => r.id === sema.id("s"))!.arrived

    const lift = await startSwipe(page, row(page, "Crash on save"), 250)
    const heard = page.waitForResponse(
      async (r) =>
        new URL(r.url()).pathname === "/api/inbox" &&
        (await r.json()).rows.some(
          (t: { id: number; arrived: number }) =>
            t.id === sema.id("s") && t.arrived > shown,
        ),
    )
    addEvents(github, "s", [comment("carol", "It also loses the file name", 1)])
    await sema.sync()
    await heard
    const acted = page.waitForResponse("**/api/act")
    await lift()

    const response = await acted
    expect(response.request().postDataJSON().threads).toEqual([
      { id: sema.id("s"), arrived: shown },
    ])
    expect(response.status()).toBe(409)
    await expect(toast(page)).toContainText(/new activity/i)
    await expect(row(page, "Crash on save")).toBeVisible()
    expect(await actions(sema, "s")).toEqual([])
  })
})

test("on a thread page, a tap on the line for the thread before or after goes to it, and Back returns to the list @touch", async ({
  page,
  github,
  start,
}) => {
  putThread(github, { id: "a", title: "Crash on save", updatedAt: minutesAgo(10) })
  putThread(github, { id: "b", title: "Add caching", updatedAt: minutesAgo(20) })
  putThread(github, { id: "c", title: "Release checklist", updatedAt: minutesAgo(30) })
  const sema = await start()
  await page.goto(sema.url)
  const title = page.getByRole("heading", { level: 1 })
  const lines = page.getByRole("navigation", { name: "Threads before and after" })

  await row(page, "Add caching").tap()
  await expect(title).toHaveText("Add caching")
  await expect(lines.locator(".strip-line")).toHaveCount(2)
  await lines.getByRole("link", { name: /Release checklist/ }).tap()
  await expect(title).toHaveText("Release checklist")
  await expect(lines.locator(".strip-line")).toHaveCount(1)
  await lines.getByRole("link", { name: /Add caching/ }).tap()
  await lines.getByRole("link", { name: /Crash on save/ }).tap()
  await expect(title).toHaveText("Crash on save")
  await expect(lines.locator(".strip-line")).toHaveCount(1)

  await page.goBack()
  await expect(page).toHaveURL(sema.url)
  await expect(row(page, "Release checklist")).toBeVisible()
})

test("a one-item inbox has no phone navigation strip @touch", async ({
  page,
  github,
  start,
}) => {
  putThread(github, { id: "a", title: "Only thread" })
  const sema = await start()
  await page.goto(`${sema.url}thread/${sema.id("a")}`)
  await expect(page.getByRole("heading", { name: "Only thread" })).toBeVisible()
  await expect(page.locator(".strip")).toHaveCount(0)
  await expect(page.getByRole("button", { name: "Done", exact: true })).toBeInViewport()
})

test("a tap on a collapsed comment's verb opens the comment, and the verb is a link once it is open @touch", async ({
  page,
  github,
  start,
}) => {
  putThread(github, {
    id: "a",
    title: "Crash on save",
    events: [comment("me", "Stack trace attached", 30)],
  })
  const sema = await start()
  await page.goto(sema.url)
  await openThread(page, "Crash on save")
  const verb = page.getByRole("link", { name: "Open on GitHub" }).filter({
    hasText: "commented",
  })
  await expect(verb).toHaveCount(0)
  await page.locator(".event-card .event-action").first().tap()
  await expect(post(page, "Stack trace attached")).toBeVisible()
  await expect(verb).toBeVisible()
})

test("a toast on a thread page is above the action bar @touch", async ({
  page,
  github,
  start,
}) => {
  putThread(github, { id: "a", title: "Crash on save" })
  const sema = await start()
  await page.goto(sema.url)
  await openThread(page, "Crash on save")
  await page.keyboard.press("r")
  await expect(toast(page)).toHaveText("Marked read")
  const shown = (await toast(page).boundingBox())!
  const bar = (await page.locator(".thread-actions").boundingBox())!
  expect(bar.y - (shown.y + shown.height)).toBeCloseTo(16, 0)
})
