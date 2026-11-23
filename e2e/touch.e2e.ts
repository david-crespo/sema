// Scenarios at phone size with touch input: swiping rows and the toast.

import {
  addEvents,
  comment,
  expect,
  holdLiveUpdates,
  journal,
  pauseLiveUpdates,
  putThread,
  row,
  startSwipe,
  swipe,
  test,
  toast,
} from "./fixtures.ts"

test.describe("swiping @touch", () => {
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
    expect(journal(sema, "a")).toEqual([["done", "user"]])

    await swipe(page, row(page, "Add caching"), -250)
    await expect(row(page, "Add caching")).toHaveCount(0)
    await expect(toast(page)).toContainText(/unsubscribed/i)
    expect(journal(sema, "b")).toEqual([
      ["unsubscribe", "user"],
      ["done", "user"],
    ])
    await expect(row(page, "Release checklist")).toBeVisible()
    expect(journal(sema, "c")).toEqual([])

    await swipe(page, toast(page), 150)
    await expect(toast(page)).toBeHidden()
    expect(journal(sema, "b")).toHaveLength(2)
  })

  test("Undo goes away at the server's deadline while a finger is on the toast, and the toast goes when it lifts", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "a", title: "Crash on save" })
    const sema = await start({ undoMs: 2000 })
    await page.goto(sema.url)
    await swipe(page, row(page, "Crash on save"), 250)
    const undo = toast(page).getByRole("button", { name: /undo/i })
    await expect(undo).toBeVisible()

    const lift = await startSwipe(page, toast(page), 0)
    await expect(undo).toBeHidden()
    await expect(toast(page)).toContainText(/done/i)
    await lift()
    await expect(toast(page)).toBeHidden()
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
    for (const id of ["a", "b", "c"]) expect(journal(sema, id)).toEqual([])
    await expect(page.getByRole("link", { name: /thread/i })).toHaveCount(3)
  })

  test("swiping a row that changed since the page showed it leaves it in the list", async ({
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
    const hold = await holdLiveUpdates(page)
    await page.goto(sema.url)
    await expect(row(page, "Crash on save")).toBeVisible()

    hold()
    addEvents(github, "s", [comment("carol", "It also loses the file name", 1)])
    await sema.sync()
    await swipe(page, row(page, "Crash on save"), 250)

    await expect(toast(page)).toContainText(/new activity/i)
    await expect(row(page, "Crash on save")).toBeVisible()
    expect(journal(sema, "s")).toEqual([])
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
    const shown = sema.store.inboxRows().find((r) => r.id === "s")!.updatedAt

    const lift = await startSwipe(page, row(page, "Crash on save"), 250)
    const heard = page.waitForResponse(
      async (r) =>
        new URL(r.url()).pathname === "/api/inbox" &&
        (await r.json()).rows.some(
          (t: { id: string; updatedAt: string }) => t.id === "s" && t.updatedAt > shown,
        ),
    )
    addEvents(github, "s", [comment("carol", "It also loses the file name", 1)])
    await sema.sync()
    await heard
    const acted = page.waitForResponse("**/api/act")
    await lift()

    const response = await acted
    expect(response.request().postDataJSON().threads).toEqual([
      { id: "s", updatedAt: shown },
    ])
    expect(response.status()).toBe(409)
    await expect(toast(page)).toContainText(/new activity/i)
    await expect(row(page, "Crash on save")).toBeVisible()
    expect(journal(sema, "s")).toEqual([])
  })

  test("a row swiped done just before new activity arrives comes back when the page hears of it", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, {
      id: "x",
      title: "Crash on save",
      events: [comment("bob", "Stack trace attached", 30)],
    })
    const sema = await start()
    const updates = await pauseLiveUpdates(page)
    await page.goto(sema.url)
    await expect(row(page, "Crash on save")).toBeVisible()

    // The page hears of nothing until after the new activity is synced
    updates.pause()
    await swipe(page, row(page, "Crash on save"), 250)
    await expect(toast(page).getByRole("button", { name: /undo/i })).toBeVisible()
    addEvents(github, "x", [comment("carol", "Still happens on 2.1", 1)])
    await sema.sync()
    updates.resume()

    await expect(row(page, "Crash on save")).toBeVisible()
  })
})
