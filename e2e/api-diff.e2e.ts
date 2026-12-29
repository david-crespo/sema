// API tab for Omicron PRs that change the Nexus schema, using the real generator on small schemas.

import type { Page } from "@playwright/test"
import { BASE_SHA, HEAD_SHA, nexusSchema } from "../src/fake-github.ts"
import {
  addEvents,
  comment,
  expect,
  file,
  openThread,
  post,
  putThread,
  row,
  test,
  type FakeGitHub,
} from "./fixtures.ts"

const REPO = "oxidecomputer/omicron"
const DIR = "openapi/nexus"
const OLD = "nexus-2026121500.0.0-aaaaaa.json"
const NEW = "nexus-2026121600.0.0-bbbbbb.json"
const TITLE = "Show how much RAM a sled has"
const ADDED = [
  file(`${DIR}/${OLD}.gitstub`, { status: "added" }),
  file(`${DIR}/${NEW}`, { status: "renamed", previousPath: `${DIR}/${OLD}` }),
]
const FIELDS = { id: "The sled's id", rack_id: "Its rack" }

/** Serve a Nexus schema at `head` with `fields` on the Sled type. */
function putSchema(github: FakeGitHub, fields: Record<string, string>, head = HEAD_SHA) {
  const at = (version: string, f: Record<string, string>) =>
    nexusSchema(version, { Sled: f })
  github.state.dirs[`${BASE_SHA}:${DIR}`] = { [OLD]: at("2026121500.0.0", FIELDS) }
  github.state.dirs[`${head}:${DIR}`] = {
    [`${OLD}.gitstub`]: `${BASE_SHA}:${DIR}/${OLD}\n`,
    [NEW]: at("2026121600.0.0", fields),
  }
}

const putPull = (
  github: FakeGitHub,
  head = HEAD_SHA,
  events = [comment("bob", "Looks right")],
) =>
  putThread(github, {
    id: "pr",
    title: TITLE,
    repo: REPO,
    number: 7,
    files: ADDED,
    head,
    events,
  })

const tabs = (page: Page) => page.getByRole("navigation", { name: "Pull request" })
const tab = (page: Page, name: "Activity" | "Files" | "API") =>
  tabs(page).getByRole("link", { name: new RegExp(`^${name}`) })
const diff = (page: Page) => page.locator(".api-diff")
const added = (page: Page) => diff(page).locator(".add")
const RAM = ["+   /** Its RAM */", "+   ram?: string;"]

test("loads the API diff in its own tab with its size and updates on push", async ({
  page,
  github,
  start,
}) => {
  putSchema(github, { ...FIELDS, ram: "Its RAM" })
  putPull(github)
  const hold = Promise.withResolvers<void>()
  github.state.blobHold = hold.promise
  const sema = await start()
  await page.goto(sema.url)
  await openThread(page, TITLE)
  await expect(post(page, "Looks right")).toBeVisible()
  await expect(tab(page, "API")).toHaveText("API")
  const boxes = () =>
    Promise.all(
      [tabs(page), tab(page, "Files"), tab(page, "API"), page.locator(".tabs-size")].map(
        async (l) => {
          const { x, y, height } = (await l.boundingBox())!
          return [x, y, height]
        },
      ),
    )
  // Wait for the Activity dot to clear before measuring, since removing it shifts the tabs.
  await expect(page.locator(".tab-dot")).toHaveCount(0)
  const before = await boxes()

  hold.resolve()
  await expect(tab(page, "API")).toHaveText("API2")
  await expect(page.getByTitle("2 changed lines")).toBeVisible()
  expect(await boxes()).toEqual(before)
  await expect(page.locator(".timeline")).not.toContainText("API")
  await expect(diff(page)).toBeHidden()

  await tab(page, "API").click()
  await expect(page).toHaveURL(new RegExp(`/thread/${sema.id("pr")}/api$`))
  await expect(post(page, "Looks right")).toBeHidden()
  await expect(added(page)).toHaveText(RAM)
  await expect(diff(page)).toContainText("2026121500.0.0 → 2026121600.0.0")
  await expect(diff(page).locator(".lines")).toHaveText("+2")
  await expect(diff(page)).not.toContainText("apiVersion")

  const head = "b".repeat(40)
  putSchema(github, { ...FIELDS, reservoir_ram: "Its RAM", slot: "Its slot" }, head)
  putPull(github, head)
  addEvents(github, "pr", [
    { event: "committed", sha: head, who: "alice", at: new Date().toISOString() },
    comment("alice", "Renamed it", 0),
  ])
  await sema.sync()
  await expect(added(page)).toHaveText([
    RAM[0]!,
    "+   reservoirRam?: string;",
    "+   /** Its slot */",
    "+   slot?: string;",
  ])
  await expect(tab(page, "API")).toHaveText("API4")
})

test("pressing i opens the API tab and Back returns through Activity to the list", async ({
  page,
  github,
  start,
}) => {
  putSchema(github, { ...FIELDS, ram: "Its RAM" })
  putPull(github)
  const sema = await start()
  const at = (path: string) => new RegExp(`/thread/${sema.id("pr")}${path}$`)
  await page.goto(sema.url)
  await openThread(page, TITLE)
  await expect(tab(page, "API")).toBeVisible()
  await page.keyboard.press("f")
  await expect(page).toHaveURL(at("/files"))
  await page.keyboard.press("i")
  await expect(page).toHaveURL(at("/api"))
  await expect(tab(page, "API")).toHaveAttribute("aria-current", "page")
  await expect(added(page)).toHaveText(RAM)
  await page.keyboard.press("?")
  await expect(page.getByRole("dialog", { name: "Keyboard" })).toContainText(
    "Show API diff",
  )
  await page.keyboard.press("?")

  await page.reload()
  await expect(added(page)).toHaveText(RAM)
  await page.goBack()
  await expect(page).toHaveURL(at(""))
  await expect(post(page, "Looks right")).toBeVisible()
  await page.goBack()
  await expect(row(page, TITLE)).toBeVisible()

  await openThread(page, TITLE)
  await tab(page, "API").click()
  await expect(added(page)).toHaveText(RAM)
  await page.getByRole("button", { name: /inbox/i }).click()
  await expect(row(page, TITLE)).toBeVisible()
  await expect(page).not.toHaveURL(/\/thread/)
})

test("Copy diff copies the diff as a fenced Markdown code block", async ({
  page,
  context,
  github,
  start,
}) => {
  const fields = { ...FIELDS, name: "Its name", slot: "Its slot" }
  putSchema(github, {
    ...fields,
    ram: "Its RAM, as in\n\n```json\n8\n```",
  })
  github.state.dirs[`${BASE_SHA}:${DIR}`] = {
    [OLD]: nexusSchema("2026121500.0.0", { Sled: fields }),
  }
  putPull(github)
  const sema = await start()
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  await page.goto(`${sema.url}thread/${sema.id("pr")}/api`)
  await page.getByRole("button", { name: "Copy diff" }).click()
  await expect(page.getByRole("button", { name: "Diff copied" })).toBeVisible()
  // Outer fence uses four backticks so the inner ```json block does not close it.
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    [
      "````diff",
      "@@ Sled @@",
      "   name?: string;",
      "   /** Its slot */",
      "   slot?: string;",
      "+  /** Its RAM, as in",
      "+",
      "+```json",
      "+8",
      "+``` */",
      "+  ram?: string;",
      " };",
      " ",
      " type EmptyObj = Record<string, never>;",
      "````",
      "",
    ].join("\n"),
  )
  await expect(page.getByRole("button", { name: "Copy diff" })).toBeVisible()
})

test("shows the error in the API tab when diff generation fails and recovers on Retry", async ({
  page,
  github,
  start,
  allowErrors,
}) => {
  allowErrors(/502/)
  putSchema(github, { ...FIELDS, ram: "Its RAM" })
  putPull(github)
  github.state.blobError = new Error("GitHub 500 reading a file")
  const sema = await start()
  await page.goto(`${sema.url}thread/${sema.id("pr")}/api`)
  await expect(
    page.getByText("Couldn't make the API diff: GitHub 500 reading a file"),
  ).toBeVisible()
  await expect(tab(page, "API")).toHaveText("API")
  github.state.blobError = null
  await page.getByRole("button", { name: "Retry" }).click()
  await expect(added(page)).toHaveText(RAM)
})

test("shows 0 in the API tab when a schema change does not affect the client", async ({
  page,
  github,
  start,
}) => {
  putSchema(github, FIELDS)
  putPull(github)
  const sema = await start()
  await page.goto(`${sema.url}thread/${sema.id("pr")}`)
  await expect(tab(page, "API")).toHaveText("API0")
  await tab(page, "API").click()
  await expect(
    page.getByText("No changes to the API client from 2026121500.0.0 to 2026121600.0.0."),
  ).toBeVisible()
})

test("hides the API tab when there is no schema change, redirects /api to Activity, and adds the tab after a schema push", async ({
  page,
  github,
  start,
}) => {
  const plain = {
    id: "pr",
    title: TITLE,
    repo: REPO,
    number: 7,
    files: [file("a.rs")],
    events: [comment("bob", "Looks right")],
  }
  putThread(github, plain)
  putThread(github, { id: "i", title: "Crash on save", kind: "Issue" })
  const sema = await start()
  const at = (id: string) => new RegExp(`/thread/${sema.id(id)}$`)
  await page.goto(`${sema.url}thread/${sema.id("pr")}/api`)
  await expect(page).toHaveURL(at("pr"))
  await expect(post(page, "Looks right")).toBeVisible()
  await expect(tabs(page).getByRole("link")).toHaveText([/^Activity/, "Files1"])
  await page.keyboard.press("i")
  await expect(page).toHaveURL(at("pr"))
  await page.keyboard.press("?")
  const keys = page.getByRole("dialog", { name: "Keyboard" })
  await expect(keys).toContainText("Show files")
  await expect(keys).not.toContainText("Show API diff")

  // Simulate a push on GitHub before the stored file list has updated.
  const head = "b".repeat(40)
  putSchema(github, { ...FIELDS, ram: "Its RAM" }, head)
  const url = `https://api.github.com/repos/${REPO}/pulls/7`
  github.state.subjects[url] = { ...github.state.subjects[url]!, head: { sha: head } }
  github.state.files[`${REPO}#7`] = ADDED
  await page.reload()
  await expect(tab(page, "API")).toHaveText("API2")

  await page.goto(`${sema.url}thread/${sema.id("i")}/api`)
  await expect(page).toHaveURL(at("i"))
  await expect(tabs(page)).toHaveCount(0)
})

test("tabs fit beside the PR size and long diff lines wrap on phone width @touch", async ({
  page,
  github,
  start,
}) => {
  const fields = Array.from({ length: 60 }, (_, i) => [
    `field_${i}`,
    "Long words here ".repeat(20),
  ])
  putSchema(github, { ...FIELDS, ...Object.fromEntries(fields) })
  putPull(github)
  const sema = await start()
  await page.goto(`${sema.url}thread/${sema.id("pr")}`)
  await expect(tab(page, "API")).toHaveText("API120")
  await tab(page, "API").tap()
  await expect(added(page)).toHaveCount(120)
  const api = (await tab(page, "API").boundingBox())!
  const size = (await page.locator(".tabs-size").boundingBox())!
  expect(api.x + api.width).toBeLessThan(size.x)
  const fits = await diff(page)
    .locator("pre")
    .evaluate(
      (e) => e.scrollWidth <= e.clientWidth && document.body.scrollWidth <= innerWidth,
    )
  expect(fits).toBe(true)
})
