// Keyboard shortcuts at desktop size: moving a highlight through the list,
// acting on the highlighted or open thread, and the dialog that lists them.

import {
  actions,
  expect,
  minutesAgo,
  openThread,
  putThread,
  row,
  test,
  toast,
  type FakeGitHub,
} from "./fixtures.ts"
import type { Page } from "@playwright/test"

/** Three threads, listed newest first: a, then b, then c */
function putThree(github: FakeGitHub) {
  putThread(github, { id: "a", title: "Crash on save", updatedAt: minutesAgo(10) })
  putThread(github, { id: "b", title: "Add caching", updatedAt: minutesAgo(20) })
  putThread(github, { id: "c", title: "Release checklist", updatedAt: minutesAgo(30) })
}

/** Expect the row highlighted from the keyboard to be the one titled
 *  `title`, or with null no row to be */
async function expectHighlight(page: Page, title: string | null) {
  const highlighted = page.locator(".thread-row.is-current")
  if (title === null) await expect(highlighted).toHaveCount(0)
  else await expect(highlighted).toHaveAccessibleName(new RegExp(title))
}

test.describe("keyboard", () => {
  test("j and k move a highlight through the list and stop at its ends, and a click clears it", async ({
    page,
    github,
    start,
  }) => {
    putThree(github)
    const sema = await start()
    await page.goto(sema.url)
    await expect(row(page, "Crash on save")).toBeVisible()
    await expectHighlight(page, null)

    await page.keyboard.press("k")
    await expectHighlight(page, "Release checklist")
    await page.keyboard.press("j")
    await expectHighlight(page, "Release checklist")
    await page.keyboard.press("k")
    await page.keyboard.press("k")
    await expectHighlight(page, "Crash on save")
    await page.keyboard.press("k")
    await expectHighlight(page, "Crash on save")
    await page.keyboard.press("j")
    await expectHighlight(page, "Add caching")
    // The highlight isn't keyboard focus
    expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true)

    await page.getByRole("heading", { name: /inbox/i }).click()
    await expectHighlight(page, null)
    await page.keyboard.press("j")
    await expectHighlight(page, "Crash on save")
  })

  test("d marks the highlighted thread done and highlights the next, or the previous at the end", async ({
    page,
    github,
    start,
  }) => {
    putThree(github)
    putThread(github, { id: "d", title: "Old bug", updatedAt: minutesAgo(40) })
    const sema = await start()
    await page.goto(sema.url)
    await expect(row(page, "Crash on save")).toBeVisible()

    await page.keyboard.press("j")
    await page.keyboard.press("d")
    await expectHighlight(page, "Add caching")
    await expect(toast(page)).toContainText(/marked done: crash on save/i)
    await expect(toast(page).getByRole("button", { name: /undo/i })).toBeVisible()
    await page.keyboard.press("d")
    await expectHighlight(page, "Release checklist")
    await expect(row(page, "Crash on save")).toHaveCount(0)
    await expect(row(page, "Add caching")).toHaveCount(0)

    await page.keyboard.press("j")
    await page.keyboard.press("d")
    await expect(row(page, "Old bug")).toHaveCount(0)
    await expectHighlight(page, "Release checklist")
    await page.keyboard.press("u")
    await expect(toast(page)).toContainText(/unsubscribed: release checklist/i)
    await expect(page.getByText(/inbox is clear/i)).toBeVisible()

    expect(await actions(sema, "a")).toEqual([["done", "user"]])
    expect(await actions(sema, "b")).toEqual([["done", "user"]])
    expect(await actions(sema, "c")).toEqual([
      ["unsubscribe", "user"],
      ["done", "user"],
    ])
    expect(await actions(sema, "d")).toEqual([["done", "user"]])
  })

  test("u on a release does nothing", async ({ page, github, start }) => {
    putThread(github, { id: "r", title: "v2.0.0", kind: "Release" })
    const sema = await start()
    await page.goto(sema.url)

    await page.keyboard.press("j")
    await page.keyboard.press("u")
    await expectHighlight(page, "v2.0.0")
    await expect(toast(page)).toBeHidden()
    expect(await actions(sema, "r")).toEqual([])
  })

  test("z undoes the last action", async ({ page, github, start }) => {
    putThree(github)
    const sema = await start()
    await page.goto(sema.url)
    await expect(row(page, "Crash on save")).toBeVisible()

    await page.keyboard.press("j")
    await page.keyboard.press("d")
    await expect(toast(page).getByRole("button", { name: /undo/i })).toBeVisible()
    await page.keyboard.press("z")
    await expect(toast(page)).toContainText(/undone/i)
    await expect(row(page, "Crash on save")).toBeVisible()
    expect(await actions(sema, "a")).toEqual([])
  })

  test("o opens the highlighted or open thread on GitHub in a new tab", async ({
    page,
    github,
    start,
  }) => {
    putThree(github)
    const sema = await start()
    await page.addInitScript(() => {
      const opened: string[] = []
      Object.assign(window, { opened })
      window.open = (url) => {
        opened.push(String(url))
        return null
      }
    })
    await page.goto(sema.url)
    await expect(row(page, "Crash on save")).toBeVisible()

    await page.keyboard.press("j")
    await page.keyboard.press("j")
    await page.keyboard.press("o")
    await openThread(page, "Release checklist")
    await page.keyboard.press("o")
    expect(await page.evaluate(() => Reflect.get(window, "opened"))).toEqual([
      "https://github.com/acme/widgets/pull/101",
      "https://github.com/acme/widgets/pull/102",
    ])
  })

  test("y and the Copy GitHub link button each copy the open thread's link and show a check for a moment", async ({
    page,
    context,
    github,
    start,
  }) => {
    putThree(github)
    const sema = await start()
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    await page.goto(sema.url)
    const copied = () => page.evaluate(() => navigator.clipboard.readText())
    await page.evaluate(() => navigator.clipboard.writeText("before"))

    // In the list, y does nothing
    await page.keyboard.press("j")
    await page.keyboard.press("y")
    expect(await copied()).toBe("before")

    await openThread(page, "Add caching")
    await page.keyboard.press("y")
    await expect(page.getByRole("button", { name: "Link copied" })).toBeVisible()
    expect(await copied()).toBe("https://github.com/acme/widgets/pull/101")
    await expect(toast(page)).toBeHidden()
    await expect(page.getByRole("button", { name: "Copy GitHub link" })).toBeVisible()

    await page.evaluate(() => navigator.clipboard.writeText("before"))
    await page.getByRole("button", { name: "Copy GitHub link" }).click()
    await expect(page.getByRole("button", { name: "Link copied" })).toBeVisible()
    expect(await copied()).toBe("https://github.com/acme/widgets/pull/101")
  })

  test("Enter opens the highlighted thread; back in the list, its row or the one in its place is highlighted", async ({
    page,
    github,
    start,
  }) => {
    putThree(github)
    const sema = await start()
    await page.goto(sema.url)
    await expect(row(page, "Crash on save")).toBeVisible()

    await page.keyboard.press("j")
    await page.keyboard.press("j")
    await page.keyboard.press("Enter")
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Add caching")
    // j and k do nothing in a thread
    await page.keyboard.press("j")
    await page.goBack()
    await expectHighlight(page, "Add caching")

    await page.keyboard.press("Enter")
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Add caching")
    await page.keyboard.press("d")
    await expect(row(page, "Add caching")).toHaveCount(0)
    await expectHighlight(page, "Release checklist")
    expect(await actions(sema, "b")).toEqual([["done", "user"]])
  })

  test("? shows the shortcuts for the view, and other keys wait until it closes", async ({
    page,
    github,
    start,
  }) => {
    putThree(github)
    const sema = await start()
    await page.goto(sema.url)
    await expect(row(page, "Crash on save")).toBeVisible()
    const help = page.getByRole("dialog", { name: "Keyboard" })

    await page.keyboard.press("j")
    await page.keyboard.press("?")
    await expect(help).toBeVisible()
    await expect(help.locator("kbd", { hasText: /^j$/ })).toBeVisible()
    await page.keyboard.press("d")
    await page.keyboard.press("Escape")
    await expect(help).toBeHidden()
    await expect(row(page, "Crash on save")).toBeVisible()
    await expect(toast(page)).toBeHidden()

    await page.keyboard.press("?")
    await expect(help).toBeVisible()
    await page.keyboard.press("?")
    await expect(help).toBeHidden()

    await openThread(page, "Add caching")
    await page.keyboard.press("?")
    await expect(help.locator("kbd", { hasText: /^d$/ })).toBeVisible()
    await expect(help.locator("kbd", { hasText: /^j$/ })).toHaveCount(0)
    // Escape closes the dialog and stays in the thread
    await page.keyboard.press("Escape")
    await expect(help).toBeHidden()
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Add caching")
    expect(await actions(sema, "a")).toEqual([])
  })
})
