// Keyboard shortcuts at desktop size: moving a highlight through the list,
// acting on the highlighted or open thread, moving between threads, and the
// dialog that lists them.

import {
  actions,
  comment,
  expect,
  file,
  minutesAgo,
  openThread,
  putThread,
  row,
  test,
  toast,
  type FakeGitHub,
} from "./fixtures.ts"
import { vercelBody } from "../src/fake-github.ts"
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
    await expect(row(page, "Add caching")).toBeFocused()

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
    // z undoes the last action
    await page.keyboard.press("z")
    await expect(toast(page)).toContainText(/undone/i)
    await expect(row(page, "Release checklist")).toBeVisible()

    expect(await actions(sema, "a")).toEqual([["done", "user"]])
    expect(await actions(sema, "b")).toEqual([["done", "user"]])
    expect(await actions(sema, "c")).toEqual([])
    expect(await actions(sema, "d")).toEqual([["done", "user"]])
  })

  test("Enter right after d opens the next thread, or nothing after the last", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "a", title: "Crash on save", updatedAt: minutesAgo(10) })
    putThread(github, { id: "b", title: "Add caching", updatedAt: minutesAgo(20) })
    const sema = await start()
    await page.goto(sema.url)
    await expect(row(page, "Crash on save")).toBeVisible()
    await page.keyboard.press("j")
    await page.keyboard.press("d")
    await expect(row(page, "Add caching")).toBeFocused()
    await page.keyboard.press("Enter")
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Add caching")
    await page.goBack()
    await expectHighlight(page, "Add caching")

    await page.keyboard.press("d")
    await page.keyboard.press("Enter")
    await expect(page.getByText(/inbox is clear/i)).toBeVisible()
    await expect(page).toHaveURL(sema.url)
  })

  test("z undoes the newest held action, then the one before, also after the toast goes, but not while an act waits for its response", async ({
    page,
    github,
    start,
  }) => {
    putThree(github)
    const sema = await start({ undoMs: 15000 })
    await page.goto(sema.url)
    await expect(row(page, "Crash on save")).toBeVisible()
    await page.keyboard.press("j")
    await page.keyboard.press("d")
    await expect(toast(page).getByRole("button", { name: "Undo" })).toBeVisible()

    // While the next act waits for its response, z means that act, so it
    // doesn't undo the one before
    let respond!: () => void
    const responding = new Promise<void>((resolve) => (respond = resolve))
    await page.route("**/api/act", async (route) => {
      await responding
      await route.continue()
    })
    await page.keyboard.press("u")
    await expect(toast(page)).toContainText("Unsubscribed: Add caching")
    await page.keyboard.press("z")
    respond()
    await expect(toast(page).getByRole("button", { name: "Undo" })).toBeVisible()
    await expect(toast(page)).toContainText("Unsubscribed: Add caching")
    await page.unroute("**/api/act")

    // The toast lasts 4 s, and the actions stay held for 15
    await expect(toast(page)).toBeHidden({ timeout: 7000 })
    await page.keyboard.press("z")
    await expect(toast(page)).toContainText("Undone · Unsubscribe · Add caching")
    await expect(row(page, "Add caching")).toBeVisible()
    await expect(row(page, "Crash on save")).toHaveCount(0)
    await page.keyboard.press("z")
    await expect(toast(page)).toContainText("Undone · Done · Crash on save")
    await expect(row(page, "Crash on save")).toBeVisible()

    await toast(page).getByRole("button", { name: "Redo" }).click()
    await expect(toast(page)).toContainText("Marked done: Crash on save")
    await expect(row(page, "Crash on save")).toHaveCount(0)
    await expect(row(page, "Add caching")).toBeVisible()
  })

  test("Cmd+Z undoes the last action while Undo is showing", async ({
    page,
    github,
    start,
  }) => {
    putThree(github)
    const sema = await start()
    await page.goto(sema.url)
    await expect(row(page, "Crash on save")).toBeVisible()

    await page.keyboard.press("j")
    await page.keyboard.press("d")
    await expect(toast(page).getByRole("button", { name: /undo/i })).toBeVisible()
    await page.keyboard.press("Meta+z")
    await expect(toast(page)).toContainText(/undone/i)
    await expect(row(page, "Crash on save")).toBeVisible()
    expect(await actions(sema, "a")).toEqual([])
  })

  test("Ctrl+Z, and Cmd+Z with Caps Lock, undo as Cmd+Z does, but not while a dialog is open; with nothing to undo the browser has Cmd+Z", async ({
    page,
    github,
    start,
  }) => {
    putThree(github)
    const sema = await start()
    await page.goto(sema.url)
    await expect(row(page, "Crash on save")).toBeVisible()
    const undoButton = toast(page).getByRole("button", { name: /undo/i })

    await page.keyboard.press("j")
    await page.keyboard.press("d")
    await expect(undoButton).toBeVisible()
    await page.keyboard.press("Control+z")
    await expect(toast(page)).toContainText(/undone/i)
    await expect(row(page, "Crash on save")).toBeVisible()

    await page.keyboard.press("d")
    await expect(undoButton).toBeVisible()
    // Caps Lock gives Z with no Shift
    await page.evaluate(() =>
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Z", metaKey: true })),
    )
    await expect(toast(page)).toContainText(/undone/i)

    await page.keyboard.press("d")
    await expect(undoButton).toBeVisible()
    await page.keyboard.press("?")
    // The shortcuts list the chord with z
    await expect(page.getByRole("dialog", { name: "Keyboard" })).toContainText(
      "z or ⌘ZUndo",
    )
    await page.keyboard.press("Meta+z")
    await page.keyboard.press("?")
    await expect(undoButton).toBeVisible()
    await page.keyboard.press("z")
    await expect(toast(page)).toContainText(/undone/i)
    for (const id of ["a", "b", "c"]) expect(await actions(sema, id)).toEqual([])

    // With nothing to undo, nothing takes Cmd+Z from the browser
    const prevented = await page.evaluate(() => {
      const e = new KeyboardEvent("keydown", { key: "z", metaKey: true, cancelable: true })
      document.dispatchEvent(e)
      return e.defaultPrevented
    })
    expect(prevented).toBe(false)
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

  test("a pull request with a Vercel preview has a link to it, or to its failed deployment, which p opens in a new tab", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, {
      id: "a",
      title: "Crash on save",
      events: [
        comment("vercel[bot]", vercelBody(["DEPLOYED", "widgets-git-fix.vercel.app"])),
      ],
    })
    putThread(github, { id: "b", title: "Add caching", updatedAt: minutesAgo(20) })
    putThread(github, {
      id: "c",
      title: "Release checklist",
      updatedAt: minutesAgo(30),
      events: [comment("vercel[bot]", vercelBody(["FAILED"]))],
    })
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
    const preview = page.getByRole("link", { name: "Open Vercel preview" })

    await openThread(page, "Add caching")
    await expect(page.getByRole("link", { name: "Open on GitHub" })).toBeVisible()
    await expect(preview).toBeHidden()
    await page.keyboard.press("p")
    await page.goBack()

    await openThread(page, "Crash on save")
    await expect(preview).toHaveAttribute("href", "https://widgets-git-fix.vercel.app/")
    await page.keyboard.press("p")
    await page.goBack()

    // A failed deploy's link goes to the deployment's page on Vercel
    await openThread(page, "Release checklist")
    await expect(page.getByRole("link", { name: "Vercel deploy failed" })).toBeVisible()
    await page.keyboard.press("p")
    expect(await page.evaluate(() => Reflect.get(window, "opened"))).toEqual([
      "https://widgets-git-fix.vercel.app/",
      "https://vercel.com/acme/FAILED",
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
    await page.goBack()
    await expectHighlight(page, "Add caching")

    await page.keyboard.press("Enter")
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Add caching")
    await page.keyboard.press("d")
    await expect(row(page, "Add caching")).toHaveCount(0)
    await expectHighlight(page, "Release checklist")
    expect(await actions(sema, "b")).toEqual([["done", "user"]])
  })

  test("d in a thread that is already done goes to the list", async ({
    page,
    github,
    start,
  }) => {
    putThree(github)
    const sema = await start()
    await page.goto(sema.url)
    await page.keyboard.press("j")
    await page.keyboard.press("Enter")
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Crash on save")
    const thread = page.url()
    await page.keyboard.press("d")
    await expect.poll(() => actions(sema, "a")).toEqual([["done", "user"]])

    await page.goto(thread)
    await expect(page.locator(".done-callout")).toBeVisible()
    await page.keyboard.press("d")
    await expect(row(page, "Add caching")).toBeVisible()
    expect(new URL(page.url()).pathname).toBe("/")
    expect(await actions(sema, "a")).toEqual([["done", "user"]])
  })

  test("d in a thread marked done from its page and opened again from Done goes back to Done, from Activity or Files, so Back doesn't return to it", async ({
    page,
    github,
    start,
  }) => {
    putThree(github)
    const sema = await start()
    await page.goto(sema.url)
    await row(page, "Crash on save").click()
    await page.locator('.thread-head [data-key="d"]').click()
    await expect.poll(() => actions(sema, "a")).toEqual([["done", "user"]])
    await page.keyboard.press("g")
    await page.keyboard.press("d")
    for (const tab of ["", "f"]) {
      await row(page, "Crash on save").click()
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Crash on save")
      if (tab) {
        await page.keyboard.press(tab)
        await expect(page).toHaveURL(/\/files$/)
      }
      await expect(page.locator('.thread-head [data-key="d"]')).toHaveCount(0)
      await page.keyboard.press("d")
      await expect(page).toHaveURL(/\/done$/)
      await page.goBack()
      await expect(row(page, "Add caching")).toBeVisible()
      expect(new URL(page.url()).pathname).toBe("/")
      await page.goForward()
      await expect(page).toHaveURL(/\/done$/)
    }
    expect(await actions(sema, "a")).toEqual([["done", "user"]])
  })

  test("in a thread, j and k show the next or previous thread and pressed again go to it; Enter goes, and Escape, a scroll, a click, or another key closes it", async ({
    page,
    github,
    start,
  }) => {
    putThread(github, { id: "a", title: "Crash on save", updatedAt: minutesAgo(10) })
    // Long enough to scroll
    const events = Array.from({ length: 20 }, (_, i) =>
      comment("bob", `Comment ${i}`, 20 + i),
    ).reverse()
    putThread(github, { id: "b", title: "Add caching", events, updatedAt: minutesAgo(20) })
    putThread(github, { id: "c", title: "Release checklist", updatedAt: minutesAgo(30) })
    const sema = await start()
    await page.goto(sema.url)
    await openThread(page, "Add caching")
    const title = page.getByRole("heading", { level: 1 })
    const next = page.getByRole("complementary", { name: "Next thread" })
    const previous = page.getByRole("complementary", { name: "Previous thread" })

    await page.keyboard.press("j")
    await expect(next).toContainText("Release checklist")
    await expect(title).toHaveText("Add caching")
    await page.keyboard.press("j")
    await expect(title).toHaveText("Release checklist")
    await expect(next).toContainText("Already at last item")
    await page.keyboard.press("j")
    await expect(title).toHaveText("Release checklist")
    await expect(next).toContainText("Already at last item")

    // k turns the card without moving
    await page.keyboard.press("k")
    await expect(previous).toContainText("Add caching")
    await expect(title).toHaveText("Release checklist")
    await page.keyboard.press("Enter")
    await expect(title).toHaveText("Add caching")
    await expect(previous).toContainText("Crash on save")

    await page.keyboard.press("Escape")
    await expect(previous).toBeHidden()
    await page.keyboard.press("j")
    await expect(next).toContainText("Release checklist")
    await expect(title).toHaveText("Add caching")

    await page.mouse.wheel(0, 400)
    await expect(next).toBeHidden()
    await page.keyboard.press("j")
    await expect(next).toBeVisible()
    await title.click()
    await expect(next).toBeHidden()
    await page.keyboard.press("j")
    await expect(next).toBeVisible()
    await page.keyboard.press("?")
    await expect(next).toBeHidden()
    await page.keyboard.press("Escape")

    await page.keyboard.press("k")
    await page.keyboard.press("k")
    await expect(title).toHaveText("Crash on save")
    await expect(previous).toContainText("Already at first item")
    expect(await actions(sema, "a")).toEqual([])
  })

  test("the thread j or k shows goes away by itself, unless a key keeps it up or the pointer is over it; j then shows it again without moving", async ({
    page,
    github,
    start,
  }) => {
    for (const [i, id] of ["a", "b", "c", "d", "e"].entries()) {
      putThread(github, { id, title: `Thread ${id}`, updatedAt: minutesAgo(10 * (i + 1)) })
    }
    const sema = await start()
    // The page's clock, to pass the two seconds the thread stays shown
    await page.clock.install()
    await page.goto(sema.url)
    await openThread(page, "Thread a")
    const title = page.getByRole("heading", { level: 1 })
    const next = page.getByRole("complementary", { name: "Next thread" })

    await page.keyboard.press("j")
    await expect(next).toContainText("Thread b")
    // A j before the time is up goes, and the thread after is shown for a
    // full period more, so the next j goes too
    await page.clock.fastForward(1200)
    await page.keyboard.press("j")
    await expect(title).toHaveText("Thread b")
    await page.clock.fastForward(1200)
    await page.keyboard.press("j")
    await expect(title).toHaveText("Thread c")
    await expect(next).toContainText("Thread d")

    await page.clock.fastForward(2100)
    await expect(next).toBeHidden()
    await page.keyboard.press("j")
    await expect(next).toContainText("Thread d")
    await expect(title).toHaveText("Thread c")

    // It stays while the pointer is over it, and goes once the pointer leaves
    await next.hover()
    await page.clock.fastForward(5000)
    await page.keyboard.press("j")
    await expect(title).toHaveText("Thread d")
    await expect(next).toContainText("Thread e")
    await page.clock.fastForward(5000)
    await expect(next).toBeVisible()
    await page.mouse.move(5, 5)
    await page.clock.fastForward(2100)
    await expect(next).toBeHidden()
    await expect(title).toHaveText("Thread d")
  })

  test("after j or k move between threads, from Activity or Files, Back returns to the list with the last one highlighted", async ({
    page,
    github,
    start,
  }) => {
    const files = [file("src/cache.ts")]
    putThread(github, { id: "a", title: "Crash on save", files, updatedAt: minutesAgo(10) })
    putThread(github, { id: "b", title: "Add caching", files, updatedAt: minutesAgo(20) })
    putThread(github, {
      id: "c",
      title: "Release checklist",
      files,
      updatedAt: minutesAgo(30),
    })
    const sema = await start()
    await page.goto(sema.url)
    const title = page.getByRole("heading", { level: 1 })

    await openThread(page, "Crash on save")
    await page.keyboard.press("j")
    await page.keyboard.press("j")
    await expect(title).toHaveText("Add caching")
    await page.goBack()
    await expect(page).toHaveURL(sema.url)
    await expectHighlight(page, "Add caching")

    await page.keyboard.press("Enter")
    await expect(title).toHaveText("Add caching")
    await page.keyboard.press("f")
    await expect(page).toHaveURL(/\/files$/)
    // j, j, and a at once, so a comes while the move goes back past Files,
    // when it is too late to count
    await page.evaluate(() => {
      for (const key of ["j", "j", "a"]) {
        document.dispatchEvent(new KeyboardEvent("keydown", { key }))
      }
    })
    await expect(title).toHaveText("Release checklist")
    await expect(page).not.toHaveURL(/\/files$/)
    await page.goBack()
    await expect(page).toHaveURL(sema.url)
    await expectHighlight(page, "Release checklist")
  })

  test("keys typed in a text field go to the field, in the list and in a thread", async ({
    page,
    github,
    start,
  }) => {
    putThree(github)
    const sema = await start()
    await page.goto(sema.url)
    await expect(row(page, "Crash on save")).toBeVisible()
    const typeInField = async () => {
      await page.evaluate(() => document.body.append(document.createElement("textarea")))
      const field = page.locator("body > textarea")
      await field.focus()
      await page.keyboard.type("jk d?")
      await page.keyboard.press("Escape")
      await expect(field).toHaveValue("jk d?")
      await field.evaluate((el) => el.remove())
    }
    const help = page.getByRole("dialog", { name: "Keyboard" })

    await typeInField()
    await expectHighlight(page, null)
    await expect(help).toBeHidden()

    await openThread(page, "Add caching")
    await page.keyboard.press("j")
    const next = page.getByRole("complementary", { name: "Next thread" })
    await expect(next).toContainText("Release checklist")
    await typeInField()
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Add caching")
    await expect(next).toContainText("Release checklist")
    await expect(help).toBeHidden()
    await expect(toast(page)).toBeHidden()
    expect(await actions(sema, "b")).toEqual([])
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
    await expect(help.getByText("Mark done")).toBeVisible()
    await expect(help.getByText("Next thread")).toBeVisible()
    await expect(help.getByText("Next row")).toHaveCount(0)
    // Escape closes the dialog and stays in the thread
    await page.keyboard.press("Escape")
    await expect(help).toBeHidden()
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Add caching")
    expect(await actions(sema, "a")).toEqual([])
  })
})
