// Phone touch e2e tests: row and toast swipes, thread navigation strip, and mobile layout.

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

  test("swiping right marks done, swiping left unsubscribes, and swiping the toast dismisses it", async ({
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

  // The toast hides after 4s, while Undo remains available until ~5.7s after the action.
  test("holding a touch on the toast keeps Undo open past 4s and releasing on Undo triggers it", async ({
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

  test("hides Undo at the deadline while held and dismisses the toast on release", async ({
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

  test("cancels a swipe action with 409 when new activity arrives mid-swipe", async ({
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
    expect(response.request().postDataJSON()).toMatchObject({
      thread: sema.id("s"),
      arrived: shown,
    })
    expect(response.status()).toBe(409)
    await expect(toast(page)).toContainText(/new activity/i)
    await expect(row(page, "Crash on save")).toBeVisible()
    expect(await actions(sema, "s")).toEqual([])
  })
})

test("tapping adjacent thread links navigates between threads and Back returns to the list @touch", async ({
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

test("tapping a collapsed comment's action verb expands it and turns the verb into a link @touch", async ({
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
