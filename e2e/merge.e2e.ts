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
  addEvents,
  comment,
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
  github.state.repoMerge["o/r"] = { methods: ["merge"] }
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  await pill(page).tap()
  // The menu's merge has the repo's one method
  await menu(page).getByRole("menuitem", { name: "Create a merge commit…" }).tap()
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
  github.state.mergeable["o/r#7"] = "blocked"
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  await page.keyboard.press("m")
  const d = dialog(page)
  const squash = d.getByRole("button", { name: "Squash and merge" })
  await squash.click()
  await expect(d.getByRole("alert")).toHaveText(
    "Couldn't merge: GitHub 405 merging: At least 1 approving review is required by reviewers with write access.",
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
  const pr = github.state.subjects["https://api.github.com/repos/o/r/pulls/7"]!
  const cases = [
    [{}, "dirty", "Has conflicts with its base branch.", false],
    [{ draft: true }, "clean", "Still a draft.", false],
    [{ state: "closed", merged: true }, "clean", "Already merged.", false],
    [{}, "blocked", "Blocked by a required review or check.", true],
    [{}, "unknown", "GitHub hasn't said yet whether it can merge.", true],
  ] as const
  github.state.repoMerge["o/r"] = { methods: ["squash", "merge"] }
  for (const [subject, mergeable, text, enabled] of cases) {
    github.state.subjects["https://api.github.com/repos/o/r/pulls/7"] = {
      ...pr,
      ...subject,
    }
    github.state.mergeable["o/r#7"] = mergeable
    await page.keyboard.press("m")
    await expect(d.locator(".merge-status")).toHaveText(text)
    await expect(d.locator(".merge-status")).toHaveClass(/is-warning/)
    if (enabled) await expect(squash).toBeEnabled()
    else await expect(squash).toBeDisabled()
    await d.getByRole("button", { name: "Cancel" }).click()
    await expect(d).toBeHidden()
  }
  github.state.subjects["https://api.github.com/repos/o/r/pulls/7"] = pr
  github.state.mergeable["o/r#7"] = "clean"
  github.state.repoMerge["o/r"] = { methods: [] }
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
  github.state.repoMerge["o/r"] = { methods: ["merge", "rebase"] }
  github.state.mergeable["o/r#7"] = "blocked"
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
  github.state.mergeable["o/r#7"] = "blocked"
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
  github.state.mergeable["o/r#7"] = "dirty"
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  await page.keyboard.press("M")
  await expect(toast(page)).toContainText(
    "Couldn't enable auto-merge: o/r#7 has conflicts with its base branch",
  )
  // GitHub would refuse one that can merge now
  github.state.mergeable["o/r#7"] = "clean"
  await page.keyboard.press("M")
  await expect(toast(page)).toContainText(
    "Couldn't enable auto-merge: o/r#7 can merge now, so auto-merge has nothing to wait for",
  )
  expect(github.state.autoMerges).toEqual([])

  github.state.mergeable["o/r#7"] = "blocked"
  github.state.autoMergeError = new Error(
    "GitHub enabling auto-merge: Resource not accessible by personal access token",
  )
  await pill(page).click()
  await autoMergeButton(page).click()
  await expect(toast(page)).toContainText(
    "Couldn't enable auto-merge: GitHub enabling auto-merge: Resource not accessible by personal access token",
  )
  await expect(autoMergeButton(page)).toBeEnabled()
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Fix the widget")
  expect(github.state.autoMerges).toEqual([`enable o/r#7 ${SHA} squash`])
  expect(await actions(sema, "a")).toEqual([])
})

test("m and M work on the Files tab too", async ({ page, github, start }) => {
  putPulls(github)
  github.state.mergeable["o/r#7"] = "blocked"
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  await page
    .getByRole("navigation", { name: "Pull request" })
    .getByRole("link", { name: /^Files/ })
    .click()
  await expect(page).toHaveURL(/\/files$/)
  await page.keyboard.press("m")
  await expect(dialog(page)).toContainText("Blocked by a required review or check.")
  await page.keyboard.press("Escape")
  await expect(dialog(page)).toBeHidden()
  await page.keyboard.press("M")
  await expect(toast(page)).toContainText(
    "Auto-merge enabled (squash) · Marked done: Fix the widget",
  )
  expect(github.state.autoMerges).toEqual([`enable o/r#7 ${SHA} squash`])
  expect(await actions(sema, "a")).toEqual([["done", "user"]])
})

const PR = "https://api.github.com/repos/o/r/pulls/7"

/** The activity's one-line items, such as "me merged" */
const lines = (page: Page) => page.locator(".event-line")

for (const early of [true, false]) {
  test(`a merge and its Done leave the thread done and merged, with the merge in its activity, when the merge's notification arrives ${early ? "while the Done is held" : "with the listing before the Done is sent"}`, async ({
    page,
    github,
    start,
  }) => {
    putPulls(github)
    const sema = await start({ mode: "live" })
    await page.goto(sema.url)
    await openThread(page, "Fix the widget")
    await page.keyboard.press("m")
    await expect(
      dialog(page).getByRole("button", { name: "Squash and merge" }),
    ).toBeFocused()
    await page.keyboard.press("Enter")
    await expect(toast(page)).toContainText("Merged · Marked done: Fix the widget")
    await expect(row(page, "Fix the widget")).toHaveCount(0)
    if (early) {
      await sema.sync()
      await expect(row(page, "Fix the widget")).toHaveCount(0)
    }
    await sema.settle()
    await sema.sync()
    await expect(row(page, "Fix the widget")).toHaveCount(0)
    await expect(page.getByText(/couldn't/i)).toHaveCount(0)
    expect(await actions(sema, "a")).toEqual([["done", "user"]])
    expect(github.state.merges).toEqual([`o/r#7 ${SHA} squash`])

    await page.keyboard.press("g")
    await page.keyboard.press("d")
    const done = page
      .locator(".thread-list .thread-row")
      .filter({ hasText: "Fix the widget" })
    await expect(done.locator(".done-badge")).toHaveText("You")
    await done.click()
    await expect(page.locator("span.state-pill")).toHaveText(/merged$/i)
    await expect(pill(page)).toHaveCount(0)
    await expect(lines(page).filter({ hasText: /^me\s*merged/ })).toHaveCount(1)
  })
}

test("Undo after Merge brings the thread back until the merge's notification, which the merged rule marks done", async ({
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
  await sema.sync()
  await expect(row(page, "Fix the widget")).toHaveCount(0)
  expect(await actions(sema, "a")).toEqual([["done", "merged"]])
  await page.keyboard.press("g")
  await page.keyboard.press("d")
  await expect(
    page.locator(".thread-list .thread-row").filter({ hasText: "Fix the widget" }),
  ).toContainText("Merged rule · you merged it")
  expect(github.state.merges).toEqual([`o/r#7 ${SHA} squash`])
})

test("Undo after Auto-merge brings the thread back and undoes only the done, and once its notification is in, the page and a reload show auto-merge on", async ({
  page,
  github,
  start,
}) => {
  putPulls(github)
  github.state.mergeable["o/r#7"] = "blocked"
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  await page.keyboard.press("M")
  await expect(toast(page)).toContainText("Auto-merge enabled (squash) · Marked done")
  // z works once the server has answered and the toast offers Undo
  await expect(toast(page).getByRole("button", { name: /undo/i })).toBeVisible()
  await page.keyboard.press("z")
  await expect(toast(page)).toContainText(/undone/i)
  await expect(row(page, "Fix the widget")).toBeVisible()
  await sema.sync()
  await openThread(page, "Fix the widget")
  await expect(autoMergePill(page)).toBeVisible()
  await expect(autoMergeButton(page, "Disable auto-merge")).toHaveCount(1)
  await page.reload()
  await expect(autoMergePill(page)).toBeVisible()
  await expect(autoMergeButton(page, "Disable auto-merge")).toHaveCount(1)
  expect(github.state.autoMerges).toEqual([`enable o/r#7 ${SHA} squash`])
  expect(await actions(sema, "a")).toEqual([])
})

test("after Auto-merge and a sync the thread is done with auto-merge on, and GitHub's merge later brings it back as merged", async ({
  page,
  github,
  start,
}) => {
  putPulls(github)
  github.state.mergeable["o/r#7"] = "blocked"
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  await page.keyboard.press("M")
  await expect(toast(page)).toContainText("Auto-merge enabled (squash) · Marked done")
  await sema.settle()
  await sema.sync()
  await expect(row(page, "Fix the widget")).toHaveCount(0)
  expect(await actions(sema, "a")).toEqual([["done", "user"]])

  github.autoMerge("o/r", 7)
  await sema.sync()
  await expect(row(page, "Fix the widget")).toBeVisible()
  await openThread(page, "Fix the widget")
  await expect(page.locator("span.state-pill")).toHaveText(/merged$/i)
  await expect(lines(page).filter({ hasText: /^me\s*merged/ })).toHaveCount(1)
  expect(await actions(sema, "a")).toEqual([["done", "user"]])
})

test("a done thread's page shows that auto-merge is on", async ({
  page,
  github,
  start,
}) => {
  // Known gap: only the merge menu has the bolt. A done thread has no merge
  // menu, because `canMerge` requires the thread to be in the inbox. After
  // Auto-merge marks the thread done, the thread's page neither shows that
  // auto-merge is on nor offers Disable auto-merge.
  test.fail()
  putPulls(github)
  github.state.mergeable["o/r#7"] = "blocked"
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  await page.keyboard.press("M")
  await expect(toast(page)).toContainText("Auto-merge enabled (squash) · Marked done")
  await sema.settle()
  await sema.sync()
  await page.goto(new URL(`/thread/${sema.id("a")}`, sema.url).href)
  await expect(page.locator(".done-callout")).toBeVisible()
  await expect(page.getByLabel("Open, auto-merge enabled")).toBeVisible({ timeout: 2000 })
})

test("Disable auto-merge, a sync, and a reload leave the pill without the bolt", async ({
  page,
  github,
  start,
}) => {
  putPulls(github, [event("auto_rebase_enabled", "me", 20)])
  github.state.mergeable["o/r#7"] = "blocked"
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  await expect(autoMergePill(page)).toBeVisible()
  await pill(page).click()
  await autoMergeButton(page, "Disable auto-merge").click()
  await expect(toast(page)).toContainText("Auto-merge disabled")
  await sema.sync()
  await page.reload()
  await expect(pill(page)).toHaveAccessibleName(/^open$/i)
  await expect(pill(page).locator(".pill-auto")).toHaveCount(0)
  await expect(autoMergeButton(page)).toHaveCount(1)
  expect(github.state.autoMerges).toEqual(["disable o/r#7"])
  expect(await actions(sema, "a")).toEqual([])
})

test("auto-merge that someone enables again after Disable shows once its activity arrives", async ({
  page,
  github,
  start,
}) => {
  putPulls(github, [event("auto_squash_enabled", "me", 20)])
  github.state.mergeable["o/r#7"] = "blocked"
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  await page.keyboard.press("Shift+M")
  await expect(toast(page)).toContainText("Auto-merge disabled")
  await expect(autoMergePill(page)).toHaveCount(0)
  // Dated after the disable, which the fake GitHub adds when it happens
  addEvents(github, "a", [
    event("auto_squash_enabled", "bob", -0.1),
    comment("bob", "On again", -0.2),
  ])
  await sema.sync()
  await expect(page.getByText("On again")).toBeVisible()
  await expect(autoMergePill(page)).toBeVisible()
})

test("GitHub's refusal of a merge after the pull request changed since the dialog opened shows in the dialog: a push, or a merge elsewhere", async ({
  page,
  github,
  start,
  allowErrors,
}) => {
  allowErrors(/502/)
  putPulls(github)
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  const d = dialog(page)
  const squash = d.getByRole("button", { name: "Squash and merge" })
  await page.keyboard.press("m")
  await expect(d).toContainText("Ready to merge.")
  // Someone pushes
  const pushed = "fedcba9876543210fedcba9876543210fedcba98"
  github.state.subjects[PR] = { ...github.state.subjects[PR], head: { sha: pushed } }
  await squash.click()
  await expect(d.getByRole("alert")).toHaveText(
    "Couldn't merge: GitHub 409 merging: Head branch was modified. Review and try the merge again.",
  )
  await d.getByRole("button", { name: "Cancel" }).click()

  await page.keyboard.press("m")
  await expect(d).toContainText("Ready to merge.")
  await expect(d).toContainText("New commits")
  await expect(squash).toHaveText("Squash and merge")
  await expect(squash).not.toBeFocused()
  await expect(d.getByRole("link", { name: /Review changes/ })).toHaveAttribute(
    "href",
    "https://github.com/o/r/pull/7/files",
  )
  await page.keyboard.press("Enter")
  expect(github.state.merges).toHaveLength(1)
  // Someone merges it on GitHub
  github.state.subjects[PR] = {
    ...github.state.subjects[PR],
    state: "closed",
    merged: true,
  }
  await squash.click()
  await expect(d.getByRole("alert")).toHaveText(
    "Couldn't merge: GitHub 405 merging: Pull Request is not mergeable",
  )
  await d.getByRole("button", { name: "Cancel" }).click()
  expect(github.state.merges).toEqual([`o/r#7 ${SHA} squash`, `o/r#7 ${pushed} squash`])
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
  github.state.mergeable["o/r#7"] = "blocked"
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
  github.state.mergeable["o/r#7"] = "blocked"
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
  github.state.mergeable["o/r#7"] = "blocked"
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
    "Couldn't merge: GitHub 405 merging: At least 1 approving review is required by reviewers with write access.",
  )
  await expect(row(page, "Fix the widget")).toBeVisible()

  // The review comes, and the pull request can merge
  github.state.mergeable["o/r#7"] = "clean"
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

test("auto-merge needs confirmation for each new head and never marks done while waiting", async ({
  page,
  github,
  start,
}) => {
  putPulls(github)
  github.state.mergeable["o/r#7"] = "blocked"
  const sema = await start({ mode: "live", undoMs: 20 })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  const push = (sha: string) => {
    github.state.subjects[PR] = { ...github.state.subjects[PR], head: { sha } }
  }
  push("a".repeat(40))
  await page.keyboard.press("Shift+M")
  const d = page.getByRole("dialog", { name: "Enable auto-merge" })
  await expect(d).toContainText("New commits")
  await page.keyboard.press("Escape")
  await expect(d).toHaveCount(0)
  await page.keyboard.press("Shift+M")
  await expect(d).toBeVisible()
  push("b".repeat(40))
  const confirm = d.getByRole("button", { name: "Enable auto-merge", exact: true })
  const checkedAgain = page.waitForResponse("**/api/auto-merge")
  await confirm.click()
  expect(await (await checkedAgain).json()).toEqual({ changed: "b".repeat(40) })
  await expect(confirm).toBeVisible()
  expect(github.state.autoMerges).toEqual([])
  expect(await actions(sema, "a")).toEqual([])
  await confirm.click()
  await expect(page).toHaveURL(sema.url)
  expect(github.state.autoMerges).toEqual([`enable o/r#7 ${"b".repeat(40)} squash`])
})

test("auto-merge that needs confirmation after the page moved on says it wasn't enabled", async ({
  page,
  github,
  start,
}) => {
  putPulls(github)
  github.state.mergeable["o/r#7"] = "blocked"
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Fix the widget")
  github.state.subjects[PR] = {
    ...github.state.subjects[PR],
    head: { sha: "a".repeat(40) },
  }
  const answer = Promise.withResolvers<void>()
  await page.route("**/api/auto-merge", async (route) => {
    await answer.promise
    await route.continue()
  })
  await page.keyboard.press("Shift+M")
  await expect(autoMergeButton(page)).toBeDisabled()
  await page.goBack()
  await expect(row(page, "Fix the widget")).toBeVisible()
  answer.resolve()
  await expect(toast(page)).toContainText(
    "Couldn't enable auto-merge: o/r #7 has new commits",
  )
  expect(github.state.autoMerges).toEqual([])
  expect(await actions(sema, "a")).toEqual([])
})

test("an unavailable displayed head requires a choice before auto-merge", async ({
  page,
  github,
  start,
}) => {
  putThread(github, { id: "a", repo: "o/r", number: 7, title: "Large PR", files: null })
  github.state.mergeable["o/r#7"] = "blocked"
  const sema = await start({ mode: "live" })
  await page.goto(sema.url)
  await openThread(page, "Large PR")
  await page.keyboard.press("Shift+M")
  const d = page.getByRole("dialog", { name: "Enable auto-merge" })
  await expect(d).toContainText("no commit to compare")
  await page.keyboard.press("Enter")
  await expect(d).toBeVisible()
  expect(github.state.autoMerges).toEqual([])
  await d.getByRole("button", { name: "Cancel" }).click()
  await expect(page.getByRole("button", { name: "Done", exact: true })).toBeVisible()
})
