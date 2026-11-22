// Shared steps for the end-to-end tests: a `test` whose page fails on any
// uncaught error or console error, a fake GitHub to describe threads in, and
// helpers to start sema, add activity, open a thread, and swipe.

import { test as base, expect, type Locator, type Page } from "@playwright/test"
import { makeFakeGitHub } from "../src/fake-github.ts"
import type { ThreadKind, TimelineEvent } from "../src/types.ts"
import { startSema, type Sema, type SemaOptions } from "./sema.ts"

export { expect }
export type FakeGitHub = ReturnType<typeof makeFakeGitHub>

export const test = base.extend<{
  github: FakeGitHub
  /** Expect page console errors matching `pattern`, such as a 409 the test causes */
  allowErrors: (pattern: RegExp) => void
  start: (options?: SemaOptions) => Promise<Sema>
}>({
  // oxlint-disable-next-line no-empty-pattern -- Playwright needs the destructuring
  github: async ({}, use) => {
    const github = makeFakeGitHub()
    github.state.inbox = []
    github.state.subjects = {}
    await use(github)
  },
  allowErrors: [
    async ({ page }, use) => {
      const errors: string[] = []
      const allowed: RegExp[] = []
      page.on("pageerror", (e) => errors.push(`uncaught: ${e.message}`))
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(`console: ${m.text()} (${m.location().url})`)
      })
      await use((pattern) => allowed.push(pattern))
      expect(errors.filter((e) => !allowed.some((p) => p.test(e)))).toEqual([])
    },
    { auto: true },
  ],
  start: async ({ github, page }, use) => {
    let sema: Sema | undefined
    await use(async (options) => (sema = await startSema(github.client, options)))
    // Close the page first, so its pending requests don't fail as the server stops
    await page.close()
    await sema?.close()
  },
})

/** An ISO timestamp `minutes` ago */
export const minutesAgo = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString()

export interface ThreadSpec {
  id: string
  title: string
  repo?: string
  kind?: ThreadKind
  number?: number
  state?: "open" | "draft" | "merged" | "closed" | "not_planned"
  author?: string
  reason?: string
  /** Opening post; blank lines separate paragraphs */
  body?: string
  events?: TimelineEvent[]
  /** Latest comment, which the page shows for a thread without a timeline */
  comment?: { who: string; body: string }
  updatedAt?: string
}

const html = (text: string) =>
  text
    .split("\n\n")
    .map((p) => `<p>${p}</p>`)
    .join("")

/** Add a thread to the fake GitHub's inbox, or replace it */
export function putThread(github: FakeGitHub, spec: ThreadSpec) {
  const { id, title, kind = "PullRequest", repo = "acme/widgets", state = "open" } = spec
  const number = spec.number ?? 100 + github.state.inbox.length
  const path =
    kind === "Release"
      ? `releases/${number}`
      : `${kind === "Issue" ? "issues" : "pulls"}/${number}`
  const url = `https://api.github.com/repos/${repo}/${path}`
  const commentUrl = spec.comment
    ? `https://api.github.com/repos/${repo}/issues/comments/${number}`
    : null
  github.state.subjects[url] = {
    html_url: `https://github.com/${repo}/${kind === "Issue" ? "issues" : "pull"}/${number}`,
    body: spec.body ?? null,
    body_html: spec.body ? html(spec.body) : null,
    user: { login: spec.author ?? "alice" },
    labels: [],
    state: state === "open" || state === "draft" ? "open" : "closed",
    draft: state === "draft",
    merged: state === "merged",
    state_reason: state === "not_planned" ? "not_planned" : null,
  }
  if (spec.comment && commentUrl) {
    github.state.subjects[commentUrl] = {
      html_url: `https://github.com/${repo}/releases#comment`,
      body: spec.comment.body,
      body_html: html(spec.comment.body),
      user: { login: spec.comment.who },
    }
  }
  const events = spec.events ?? []
  github.state.timelines[`${repo}#${number}`] = events
  const notification = {
    id,
    reason: spec.reason ?? "subscribed",
    unread: true,
    updatedAt: spec.updatedAt ?? events.at(-1)?.at ?? minutesAgo(30),
    repo,
    subject: { title, kind, url, latestCommentUrl: commentUrl },
  }
  github.state.inbox = [...github.state.inbox.filter((n) => n.id !== id), notification]
  return { repo, number }
}

/** Add events to a thread on the fake GitHub, with a new notification for
 *  them, without syncing */
export function addEvents(
  github: FakeGitHub,
  id: string,
  events: TimelineEvent[],
  reason?: string,
) {
  const n = github.state.inbox.find((t) => t.id === id)!
  const key = `${n.repo}#${n.subject.url!.split("/").pop()}`
  github.state.timelines[key] = [...(github.state.timelines[key] ?? []), ...events]
  const updatedAt = events.at(-1)?.at ?? new Date().toISOString()
  github.state.inbox = github.state.inbox.map((t) =>
    t.id === id ? { ...t, updatedAt, reason: reason ?? t.reason } : t,
  )
}

let eventId = 1000

/** A comment by `who`, `minutes` ago */
export const comment = (who: string, body: string, minutes = 5): TimelineEvent => ({
  event: "commented",
  id: eventId++,
  who,
  at: minutesAgo(minutes),
  body,
  bodyHtml: html(body),
  url: `https://github.com/acme/widgets/pull/1#issuecomment-${eventId}`,
})

/** A timeline event of kind `event` by `who`, `minutes` ago */
export const event = (
  event: string,
  who: string,
  minutes = 5,
  extra: Partial<TimelineEvent> = {},
): TimelineEvent => ({ event, id: eventId++, who, at: minutesAgo(minutes), ...extra })

/** The inbox row for a thread, found by its title */
export const row = (page: Page, title: string | RegExp) =>
  page.locator(".thread-list").getByRole("link", { name: title })

/** The count on the Inbox or Filtered tab */
export const tabCount = (page: Page, tab: "Inbox" | "Filtered") =>
  page.getByRole("navigation").getByRole("link", { name: tab }).locator(".tab-count")

/** The toast that confirms an action and offers Undo */
export const toast = (page: Page) => page.getByRole("status")

/** Open a thread from the list and wait for its activity to load */
export async function openThread(page: Page, title: string) {
  await row(page, title).click()
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title)
  await expect(page.getByText(/loading/i)).toHaveCount(0)
}

/** From the call on, keep live updates from reaching the page, as if they were
 *  slow to arrive. Each long-poll still reaches the server. */
export async function holdLiveUpdates(page: Page) {
  let held = false
  await page.route(
    (url) => url.pathname === "/api/inbox" && url.searchParams.has("since"),
    async (route) => {
      const response = await route.fetch({ timeout: 0 }).catch(() => null)
      if (response && !held) await route.fulfill({ response }).catch(() => {})
    },
  )
  return () => {
    held = true
  }
}

/** Between pause() and resume(), keep live updates waiting, as if the network
 *  were slow, then deliver what the server has at resume() */
export async function pauseLiveUpdates(page: Page) {
  let paused: PromiseWithResolvers<void> | null = null
  await page.route(
    (url) => url.pathname === "/api/inbox" && url.searchParams.has("since"),
    async (route) => {
      let response = await route.fetch({ timeout: 0 }).catch(() => null)
      const wait = paused
      if (wait) {
        await wait.promise
        response = await route.fetch({ timeout: 0 }).catch(() => null)
      }
      if (response) await route.fulfill({ response }).catch(() => {})
    },
  )
  return {
    pause() {
      paused = Promise.withResolvers()
    },
    resume() {
      paused?.resolve()
      paused = null
    },
  }
}

/** Journal entries for a thread as [what, actor] pairs */
export const journal = (sema: Sema, id: string) =>
  sema.store.journalFor(id).map((e) => [e.what, e.actor])

/** Drag a touch point across `target` by (dx, dy), starting away from the
 *  screen edges, through the browser's own touch input */
export async function swipe(page: Page, target: Locator, dx: number, dy = 0) {
  const box = (await target.boundingBox())!
  const x = dx < 0 ? box.x + box.width - 60 : box.x + 60
  const y = box.y + box.height / 2
  const cdp = await page.context().newCDPSession(page)
  const touch = (
    type: "touchStart" | "touchMove" | "touchEnd",
    points: { x: number; y: number }[],
  ) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points })
  await touch("touchStart", [{ x, y }])
  for (let i = 1; i <= 10; i++) {
    await touch("touchMove", [{ x: x + (dx * i) / 10, y: y + (dy * i) / 10 }])
  }
  await touch("touchEnd", [])
  await cdp.detach()
}
