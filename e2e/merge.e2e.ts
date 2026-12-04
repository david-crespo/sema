// Merging a pull request from the menu of its state pill: Merge and `m` open a
// dialog that confirms it, a merge marks the thread done, and the dialog
// shows GitHub's refusal and keeps Merge off when GitHub says the pull
// request can't merge. Auto-merge and `M` enable auto-merge at once with the
// method the server picks and mark the thread done, or disable it. Either
// request may still be in flight when the page has moved on.

import type { Page } from "@playwright/test"
import type { TimelineEvent } from "../src/types.ts"
import {
  actions,
  event,
  expect,
  file,
  openThread,
  putThread,
  row,
  test,
  toast,
  type FakeGitHub,
} from "./fixtures.ts"

const SHA = "0123456789abcdef0123456789abcdef01234567"

/** Pull request 7 of o/r, whose owner has a fine-grained token, with
 *  `events`, and one in a repo whose owner has none */
function putPulls(github: FakeGitHub, events: TimelineEvent[] = []) {
  putThread(github, {
    id: "a",
    title: "Fix the widget",
    repo: "o/r",
    number: 7,
    files: [file("src/widget.ts")],
    head: SHA,
    events,
  })
  putThread(github, { id: "b", title: "Add caching" })
}

/** The state pill, which opens the merge menu */
const pill = (page: Page) => page.locator(".pill-menu")
const menu = (page: Page) => page.locator(".merge-menu")
// Hidden ones too, since the keys work with the menu closed
const mergeButton = (page: Page) =>
  menu(page).getByRole("menuitem", { name: "Merge…", includeHidden: true })
const autoMergeButton = (page: Page, label = "Enable auto-merge") =>
  menu(page).getByRole("menuitem", { name: label, includeHidden: true })
/** The pill while auto-merge is enabled, which says so in its name */
const autoMergePill = (page: Page) =>
  page.getByRole("button", { name: "Open, auto-merge enabled" })
const dialog = (page: Page) => page.getByRole("dialog", { name: "Merge pull request" })

test("Merge and m open a dialog that Cancel and Escape close, and its Merge merges with the method chosen and marks the thread done", async ({
  page,
  github,
  start,
}) => {
  putPulls(github)
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Add caching")
  await expect(page.getByRole("button", { name: "Done" })).toBeVisible()
  await expect(mergeButton(page)).toHaveCount(0)
  await page.goBack()

  await openThread(page, "Fix the widget")
  await page.keyboard.press("?")
  const keys = page.getByRole("dialog", { name: "Keyboard" })
  await expect(keys).toContainText("mMerge pull request")
  await expect(keys).toContainText("MEnable or disable auto-merge")
  await page.keyboard.press("?")
  await expect(keys).toBeHidden()

  await expect(menu(page)).toBeHidden()
  await pill(page).click()
  await mergeButton(page).click()
  await expect(menu(page)).toBeHidden()
  const d = dialog(page)
  await expect(d).toContainText("o/r #7")
  await expect(d).toContainText("Fix the widget")
  await expect(d).toContainText("Ready to merge.")
  const squash = d.getByRole("button", { name: "Squash and merge" })
  await expect(squash).toBeFocused()
  await d.getByRole("button", { name: "Cancel" }).click()
  await expect(d).toBeHidden()

  await page.keyboard.press("m")
  await expect(squash).toBeFocused()
  // No other shortcut works while it is open
  await page.keyboard.press("d")
  await page.keyboard.press("Escape")
  await expect(d).toBeHidden()
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Fix the widget")
  expect(github.state.merges).toEqual([])

  await page.keyboard.press("m")
  await d.getByRole("radio", { name: "Rebase and merge" }).check()
  await d.getByRole("button", { name: "Rebase and merge" }).click()
  await expect(d).toBeHidden()
  await expect(toast(page)).toContainText("Merged · Marked done: Fix the widget")
  await expect(row(page, "Add caching")).toBeVisible()
  await expect(row(page, "Fix the widget")).toHaveCount(0)
  expect(github.state.merges).toEqual([`o/r#7 ${SHA} rebase`])
  expect(await actions(sema, "a")).toEqual([["done", "user"]])
})

test("m and then Enter merge with the first method the repo allows @touch", async ({
  page,
  github,
  start,
}) => {
  putPulls(github)
  github.state.mergeInfo["o/r#7"] = { headSha: SHA, state: "clean", methods: ["merge"] }
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  await pill(page).tap()
  await mergeButton(page).tap()
  const d = dialog(page)
  // The only method is on the button, with nothing to choose
  await expect(d.getByRole("button", { name: "Create a merge commit" })).toBeEnabled()
  await expect(d.getByRole("radio")).toHaveCount(0)
  await d.getByRole("button", { name: "Cancel" }).tap()
  await expect(d).toBeHidden()

  await page.keyboard.press("m")
  await expect(d.getByRole("button", { name: "Create a merge commit" })).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(toast(page)).toContainText("Merged · Marked done: Fix the widget")
  await expect(row(page, "Fix the widget")).toHaveCount(0)
  expect(github.state.merges).toEqual([`o/r#7 ${SHA} merge`])
  expect(await actions(sema, "a")).toEqual([["done", "user"]])
})

test("a merge GitHub refuses, or a check that fails, shows GitHub's error in the dialog, which stays open, and the thread stays", async ({
  page,
  github,
  start,
  allowErrors,
}) => {
  allowErrors(/502/)
  putPulls(github)
  github.state.mergeError = new Error("GitHub 405 merging: Pull Request is not mergeable")
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  await page.keyboard.press("m")
  const d = dialog(page)
  const squash = d.getByRole("button", { name: "Squash and merge" })
  await squash.click()
  await expect(d.getByRole("alert")).toHaveText(
    "Couldn't merge: GitHub 405 merging: Pull Request is not mergeable",
  )
  await expect(d).toBeVisible()
  await expect(squash).toBeEnabled()
  await d.getByRole("button", { name: "Cancel" }).click()
  expect(github.state.merges).toEqual([`o/r#7 ${SHA} squash`])

  github.state.mergeInfoError = new Error("GitHub 403 reading the pull request to merge")
  await page.keyboard.press("m")
  await expect(d.getByRole("alert")).toHaveText(
    "Couldn't check the pull request: GitHub 403 reading the pull request to merge",
  )
  await expect(squash).toBeDisabled()
  await page.keyboard.press("Escape")
  await page.goBack()
  await expect(row(page, "Fix the widget")).toBeVisible()
  expect(await actions(sema, "a")).toEqual([])
})

test("Merge is off while GitHub says the pull request can't merge or the repo allows no method, and on in a state where GitHub decides", async ({
  page,
  github,
  start,
}) => {
  putPulls(github)
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  const d = dialog(page)
  const squash = d.getByRole("button", { name: "Squash and merge" })
  const cases = [
    ["dirty", "Has conflicts with its base branch.", false],
    ["draft", "Still a draft.", false],
    ["merged", "Already merged.", false],
    ["blocked", "Blocked by a required review or check.", true],
    ["unknown", "GitHub hasn't said yet whether it can merge.", true],
  ] as const
  for (const [state, text, enabled] of cases) {
    github.state.mergeInfo["o/r#7"] = { headSha: SHA, state, methods: ["squash", "merge"] }
    await page.keyboard.press("m")
    await expect(d.locator(".merge-status")).toHaveText(text)
    await expect(d.locator(".merge-status")).toHaveClass(/is-warning/)
    if (enabled) await expect(squash).toBeEnabled()
    else await expect(squash).toBeDisabled()
    await d.getByRole("button", { name: "Cancel" }).click()
    await expect(d).toBeHidden()
  }
  github.state.mergeInfo["o/r#7"] = { headSha: SHA, state: "clean", methods: [] }
  await page.keyboard.press("m")
  await expect(d.locator(".merge-status")).toHaveText(
    "The repository allows no merge method.",
  )
  await expect(d.locator(".merge-status")).toHaveClass(/is-warning/)
  await expect(squash).toBeDisabled()
  expect(github.state.merges).toEqual([])
})

test("Auto-merge enables auto-merge at once with the first method the repo allows, and marks the thread done", async ({
  page,
  github,
  start,
}) => {
  putPulls(github)
  github.state.mergeInfo["o/r#7"] = { methods: ["merge", "rebase"], state: "blocked" }
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Add caching")
  await expect(page.getByRole("button", { name: "Done" })).toBeVisible()
  await expect(pill(page)).toHaveCount(0)
  await expect(page.locator("span.state-pill")).toBeVisible()
  await page.goBack()

  await openThread(page, "Fix the widget")
  await expect(autoMergePill(page)).toHaveCount(0)
  // It is in the page, not in the bar of actions on the notification
  await expect(page.locator(".thread-actions")).not.toContainText("Merge")
  await pill(page).click()
  await autoMergeButton(page).click()
  await expect(toast(page)).toContainText(
    "Auto-merge enabled (merge) · Marked done: Fix the widget",
  )
  await expect(row(page, "Add caching")).toBeVisible()
  await expect(row(page, "Fix the widget")).toHaveCount(0)
  expect(github.state.autoMerges).toEqual([`enable o/r#7 ${SHA} merge`])
  expect(github.state.merges).toEqual([])
  expect(await actions(sema, "a")).toEqual([["done", "user"]])
})

test("Disable auto-merge in the menu disables it at once and leaves the thread, and M toggles it @touch", async ({
  page,
  github,
  start,
}) => {
  putPulls(github, [event("auto_rebase_enabled", "me", 20)])
  github.state.autoMerge["o/r#7"] = "rebase"
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  await expect(autoMergePill(page)).toBeVisible()
  await expect(autoMergePill(page)).toHaveAttribute("title", "Open, auto-merge enabled")
  await expect(pill(page).locator(".pill-auto")).toBeVisible()
  await pill(page).tap()
  await autoMergeButton(page, "Disable auto-merge").tap()
  await expect(toast(page)).toContainText("Auto-merge disabled")
  // The page shows what GitHub has until the timeline brings the event
  await expect(autoMergePill(page)).toHaveCount(0)
  await expect(pill(page)).toHaveAccessibleName(/^open$/i)
  await expect(pill(page).locator(".pill-auto")).toHaveCount(0)
  await expect(autoMergeButton(page)).toHaveCount(1)
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Fix the widget")
  expect(github.state.autoMerges).toEqual(["disable o/r#7"])

  await page.keyboard.press("M")
  await expect(toast(page)).toContainText(
    "Auto-merge enabled (squash) · Marked done: Fix the widget",
  )
  await expect(row(page, "Fix the widget")).toHaveCount(0)
  expect(github.state.autoMerges).toEqual(["disable o/r#7", `enable o/r#7 ${SHA} squash`])
  expect(await actions(sema, "a")).toEqual([["done", "user"]])
})

test("a refused auto-merge shows why in a toast and leaves the thread", async ({
  page,
  github,
  start,
  allowErrors,
}) => {
  allowErrors(/400|502/)
  putPulls(github)
  github.state.mergeInfo["o/r#7"] = { state: "dirty" }
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  await page.keyboard.press("M")
  await expect(toast(page)).toContainText(
    "Couldn't enable auto-merge: o/r#7 has conflicts with its base branch",
  )
  expect(github.state.autoMerges).toEqual([])

  github.state.mergeInfo["o/r#7"] = {}
  github.state.autoMergeError = new Error(
    "GitHub enabling auto-merge: Pull request Pull request is in clean status",
  )
  await pill(page).click()
  await autoMergeButton(page).click()
  await expect(toast(page)).toContainText(
    "Couldn't enable auto-merge: GitHub enabling auto-merge: Pull request Pull request is in clean status",
  )
  await expect(autoMergeButton(page)).toBeEnabled()
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Fix the widget")
  expect(github.state.autoMerges).toEqual([`enable o/r#7 ${SHA} squash`])
  expect(await actions(sema, "a")).toEqual([])
})

test("m and M work on the Files tab too", async ({ page, github, start }) => {
  putPulls(github)
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  await page
    .getByRole("navigation", { name: "Pull request" })
    .getByRole("link", { name: /^Files/ })
    .click()
  await expect(page).toHaveURL(/\/files$/)
  await page.keyboard.press("m")
  await expect(dialog(page)).toContainText("Ready to merge.")
  await page.keyboard.press("Escape")
  await expect(dialog(page)).toBeHidden()
  await page.keyboard.press("M")
  await expect(toast(page)).toContainText(
    "Auto-merge enabled (squash) · Marked done: Fix the widget",
  )
  expect(github.state.autoMerges).toEqual([`enable o/r#7 ${SHA} squash`])
  expect(await actions(sema, "a")).toEqual([["done", "user"]])
})

test("Undo after Merge or Auto-merge brings the thread back and undoes only the done", async ({
  page,
  github,
  start,
}) => {
  putPulls(github)
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  await page.keyboard.press("m")
  await expect(dialog(page).getByRole("button", { name: "Squash and merge" })).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(toast(page)).toContainText("Merged · Marked done: Fix the widget")
  await toast(page).getByRole("button", { name: /undo/i }).click()
  await expect(toast(page)).toContainText(/undone/i)
  await expect(row(page, "Fix the widget")).toBeVisible()

  await openThread(page, "Fix the widget")
  await page.keyboard.press("M")
  await expect(toast(page)).toContainText("Auto-merge enabled (squash) · Marked done")
  // z works once the server has answered and the toast offers Undo
  await expect(toast(page).getByRole("button", { name: /undo/i })).toBeVisible()
  await page.keyboard.press("z")
  await expect(toast(page)).toContainText(/undone/i)
  await expect(row(page, "Fix the widget")).toBeVisible()
  expect(github.state.merges).toEqual([`o/r#7 ${SHA} squash`])
  expect(github.state.autoMerges).toEqual([`enable o/r#7 ${SHA} squash`])
  expect(await actions(sema, "a")).toEqual([])
})

/** Hold each merge and auto-merge request to GitHub until the returned
 *  function is called */
function holdMerges(github: FakeGitHub) {
  let release!: () => void
  github.state.mergeHold = new Promise((r) => (release = r))
  return release
}

test("while an auto-merge is in flight, Merge and Auto-merge are off, and after Done the answer only says so", async ({
  page,
  github,
  start,
}) => {
  putPulls(github)
  const release = holdMerges(github)
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  await pill(page).click()
  await autoMergeButton(page).click()
  await expect(autoMergeButton(page)).toBeDisabled()
  await expect(mergeButton(page)).toBeDisabled()
  await page.keyboard.press("d")
  await expect(toast(page)).toContainText("Marked done: Fix the widget")
  await expect(row(page, "Add caching")).toBeVisible()
  release()
  await expect(toast(page)).toContainText("Auto-merge enabled (squash): Fix the widget")
  await expect(row(page, "Add caching")).toBeVisible()
  await expect(row(page, "Fix the widget")).toHaveCount(0)
  expect(github.state.autoMerges).toEqual([`enable o/r#7 ${SHA} squash`])
  expect(await actions(sema, "a")).toEqual([["done", "user"]])
})

test("an auto-merge answered after the page moved on marks its thread done and leaves the page where it is, and its buttons stay off while it is in flight", async ({
  page,
  github,
  start,
}) => {
  putPulls(github)
  const release = holdMerges(github)
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  await page.keyboard.press("M")
  await expect(autoMergeButton(page)).toBeDisabled()
  await page.goBack()
  await openThread(page, "Fix the widget")
  await expect(autoMergeButton(page)).toBeDisabled()
  await expect(mergeButton(page)).toBeDisabled()
  await page.goBack()
  await openThread(page, "Add caching")
  release()
  await expect(toast(page)).toContainText(
    "Auto-merge enabled (squash) · Marked done: Fix the widget",
  )
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Add caching")
  await page.goBack()
  await expect(row(page, "Add caching")).toBeVisible()
  await expect(row(page, "Fix the widget")).toHaveCount(0)
  expect(await actions(sema, "a")).toEqual([["done", "user"]])
})

test("a merge answered after its dialog is gone shows GitHub's refusal in a toast, or marks the thread done where the page is, and is sent once however often Merge is clicked", async ({
  page,
  github,
  start,
  allowErrors,
}) => {
  allowErrors(/502/)
  putPulls(github)
  let release = holdMerges(github)
  github.state.mergeError = new Error("GitHub 405 merging: Pull Request is not mergeable")
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  const d = dialog(page)
  await page.keyboard.press("m")
  await d.getByRole("button", { name: "Squash and merge" }).click()
  await expect(d.getByRole("button", { name: "Merging…" })).toBeDisabled()
  await page.goBack()
  await expect(d).toHaveCount(0)
  release()
  await expect(toast(page)).toContainText(
    "Couldn't merge: GitHub 405 merging: Pull Request is not mergeable",
  )
  await expect(row(page, "Fix the widget")).toBeVisible()

  github.state.mergeError = null
  release = holdMerges(github)
  await openThread(page, "Fix the widget")
  await page.keyboard.press("m")
  await d.getByRole("button", { name: "Squash and merge" }).dblclick()
  await expect(d.getByRole("button", { name: "Merging…" })).toBeDisabled()
  await page.goBack()
  release()
  await expect(toast(page)).toContainText("Merged · Marked done: Fix the widget")
  await expect(row(page, "Add caching")).toBeVisible()
  await expect(row(page, "Fix the widget")).toHaveCount(0)
  expect(github.state.merges).toEqual([`o/r#7 ${SHA} squash`, `o/r#7 ${SHA} squash`])
  expect(await actions(sema, "a")).toEqual([["done", "user"]])
})

test("the menu's merge has the name of the repo's one method, and Enable auto-merge is left out, with M doing nothing, where the repo doesn't allow it", async ({
  page,
  github,
  start,
}) => {
  putPulls(github)
  github.state.repoMerge["o/r"] = { methods: ["squash"], autoMergeAllowed: false }
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  await pill(page).click()
  await expect(menu(page).getByRole("menuitem")).toHaveText(["Squash and merge…m"])
  // The key hints are left out of the items' names
  await expect(menu(page).getByRole("menuitem")).toHaveAccessibleName("Squash and merge…")
  await expect(page.getByRole("menu", { name: "Merge" })).toBeVisible()
  await expect(pill(page)).toHaveAttribute("aria-haspopup", "menu")
  await page.keyboard.press("Escape")
  await expect(menu(page)).toBeHidden()
  await page.keyboard.press("M")
  await page.keyboard.press("m")
  await expect(dialog(page).getByRole("button", { name: "Squash and merge" })).toBeFocused()
  expect(github.state.autoMerges).toEqual([])
  expect(await actions(sema, "a")).toEqual([])
})

test("with several methods the menu's merge is Merge…, and Disable auto-merge is offered where the repo doesn't allow auto-merge but has it on", async ({
  page,
  github,
  start,
}) => {
  putPulls(github, [event("auto_rebase_enabled", "me", 20)])
  github.state.autoMerge["o/r#7"] = "rebase"
  github.state.repoMerge["o/r"] = { methods: ["squash", "rebase"], autoMergeAllowed: false }
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  await pill(page).click()
  await expect(menu(page).getByRole("menuitem")).toHaveText([
    "Merge…m",
    "Disable auto-mergeM",
  ])
})

test("after a click opens the menu, the arrow keys, Home, and End move between its items, and ArrowUp with none focused goes to the last", async ({
  page,
  github,
  start,
}) => {
  putPulls(github)
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  const items = menu(page).locator("button")
  await pill(page).click()
  await expect(menu(page)).toBeVisible()
  await page.keyboard.press("ArrowDown")
  await expect(items.first()).toBeFocused()
  await page.keyboard.press("ArrowDown")
  await expect(items.last()).toBeFocused()
  await page.keyboard.press("Home")
  await expect(items.first()).toBeFocused()
  await page.keyboard.press("End")
  await expect(items.last()).toBeFocused()
  await page.keyboard.press("ArrowUp")
  await expect(items.first()).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(menu(page)).toBeHidden()

  await pill(page).click()
  await page.keyboard.press("ArrowUp")
  await expect(items.last()).toBeFocused()
  expect(await page.evaluate(() => scrollY)).toBe(0)
})

test("a menu of one item takes the arrow keys", async ({ page, github, start }) => {
  putPulls(github)
  github.state.repoMerge["o/r"] = { methods: ["squash"], autoMergeAllowed: false }
  const errors: string[] = []
  page.on("pageerror", (e) => errors.push(e.message))
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  await pill(page).click()
  await page.keyboard.press("ArrowUp")
  await expect(menu(page).locator("button")).toBeFocused()
  await page.keyboard.press("ArrowDown")
  await expect(menu(page).locator("button")).toBeFocused()
  expect(errors).toEqual([])
})

test("another shortcut closes the menu as it runs", async ({ page, github, start }) => {
  putPulls(github)
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  await pill(page).click()
  await expect(menu(page)).toBeVisible()
  await page.keyboard.press("?")
  await expect(page.getByRole("dialog", { name: "Keyboard" })).toBeVisible()
  await expect(menu(page)).toBeHidden()
  await page.keyboard.press("?")

  await pill(page).click()
  await expect(menu(page)).toBeVisible()
  await page.keyboard.press("j")
  await expect(menu(page)).toBeHidden()
})

test("the pill opens its menu from the keyboard with the first item focused, and the arrow keys move between the items", async ({
  page,
  github,
  start,
}) => {
  putPulls(github)
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  await pill(page).focus()
  await page.keyboard.press("Enter")
  const items = menu(page).getByRole("menuitem")
  await expect(items.first()).toBeFocused()
  await page.keyboard.press("ArrowDown")
  await expect(items.last()).toBeFocused()
  await page.keyboard.press("ArrowDown")
  await expect(items.first()).toBeFocused()
  await page.keyboard.press("End")
  await expect(items.last()).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(menu(page)).toBeHidden()
  await expect(pill(page)).toBeFocused()
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Fix the widget")
})
