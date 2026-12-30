// Shared fixtures and helpers for e2e tests. Extends Playwright's `test` to fail
// on uncaught or console errors, wire up a fake GitHub backend, and manage server lifecycle.

import { test as base, expect, type Locator, type Page } from "@playwright/test"
import { BASE_SHA, HEAD_SHA, makeFakeGitHub } from "../src/fake-github.ts"
import type { ChangedFile, ThreadKind, TimelineEvent, WorkflowRun } from "../src/types.ts"
import { startSema, type Sema, type SemaOptions } from "./sema.ts"

export { expect }
export type FakeGitHub = ReturnType<typeof makeFakeGitHub>

export const test = base.extend<
  {
    github: FakeGitHub
    /** Allow expected console or page errors matching `pattern` (e.g., an intentional 409). */
    allowErrors: (pattern: RegExp) => void
    start: (options?: SemaOptions) => Promise<Sema>
  },
  { serverLog: string[] }
>({
  /** Lines the server logged, since it runs in this process. Captured until the worker exits,
   *  because the last request of a test can be logged after the test ends. */
  serverLog: [
    // oxlint-disable-next-line no-empty-pattern -- Playwright needs the destructuring
    async ({}, use) => {
      const lines: string[] = []
      console.log = console.error = (line: string) => void lines.push(line)
      await use(lines)
    },
    { scope: "worker" },
  ],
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
  start: async ({ github, page, serverLog }, use, testInfo) => {
    serverLog.length = 0
    let sema: Sema | undefined
    try {
      await use(async (options) => (sema = await startSema(github.client, options)))
      // Close the page first so pending requests do not fail during server shutdown.
      await page.close()
      await sema?.close()
    } finally {
      if (testInfo.status !== testInfo.expectedStatus)
        process.stdout.write(`${serverLog.join("\n")}\n`)
    }
  },
})

/** ISO timestamp for `minutes` ago. */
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
  /** Subject creation timestamp. */
  createdAt?: string
  reason?: string
  /** Opening post body; blank lines separate paragraphs. */
  body?: string
  events?: TimelineEvent[]
  /** Latest comment shown for threads without a timeline. */
  comment?: { who: string; body: string }
  updatedAt?: string
  /** Changed files for a PR (populates head SHA and diff stats), or null if too large to list. */
  files?: ChangedFile[] | null
  /** Head commit SHA when `files` is provided. */
  head?: string
}

const html = (text: string) =>
  text
    .split("\n\n")
    .map((p) => `<p>${p}</p>`)
    .join("")

/** Add or replace a thread in the fake GitHub inbox. */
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
    title,
    body: spec.body ?? null,
    body_html: spec.body ? html(spec.body) : null,
    user: { login: spec.author ?? "alice" },
    created_at: spec.createdAt ?? null,
    labels: [],
    state: state === "open" || state === "draft" ? "open" : "closed",
    draft: state === "draft",
    merged: state === "merged",
    state_reason: state === "not_planned" ? "not_planned" : null,
    // When `files` is null, omit head and diff stats to match oversized PRs on GitHub.
    ...(spec.files && {
      head: { sha: spec.head ?? HEAD_SHA },
      base: { sha: BASE_SHA },
      additions: spec.files.reduce((n, f) => n + f.additions, 0),
      deletions: spec.files.reduce((n, f) => n + f.deletions, 0),
      changed_files: spec.files.length,
    }),
  }
  if (spec.files !== undefined) github.state.files[`${repo}#${number}`] = spec.files
  if (spec.comment && commentUrl) {
    github.state.subjects[commentUrl] = {
      html_url: `https://github.com/${repo}/releases#comment`,
      body: spec.comment.body,
      body_html: html(spec.comment.body),
      user: { login: spec.comment.who },
    }
  }
  const events = spec.events ?? []
  setEvents(github, `${repo}#${number}`, events)
  const notification = {
    id,
    reason: spec.reason ?? "subscribed",
    unread: true,
    updatedAt: spec.updatedAt ?? events.at(-1)?.at ?? minutesAgo(30),
    repo,
    privateRepo: false,
    subject: { title, kind, url, latestCommentUrl: commentUrl },
  }
  github.state.inbox = [...github.state.inbox.filter((n) => n.id !== id), notification]
  return { repo, number }
}

/** Split review comments and other events into their separate GitHub endpoints. */
function setEvents(github: FakeGitHub, key: string, events: TimelineEvent[]) {
  const inline = (e: TimelineEvent) => e.event === "review_comment"
  github.state.timelines[key] = events.filter((e) => !inline(e))
  github.state.reviewComments[key] = events.filter(inline)
}

/** Append events to a thread and bump its notification timestamp without syncing. */
export function addEvents(
  github: FakeGitHub,
  id: string,
  events: TimelineEvent[],
  reason?: string,
) {
  const n = github.state.inbox.find((t) => t.id === id)!
  const key = `${n.repo}#${n.subject.url!.split("/").pop()}`
  const { timelines, reviewComments } = github.state
  setEvents(github, key, [
    ...(timelines[key] ?? []),
    ...(reviewComments[key] ?? []),
    ...events,
  ])
  const updatedAt = events.at(-1)?.at ?? new Date().toISOString()
  github.state.inbox = github.state.inbox.map((t) =>
    t.id === id ? { ...t, updatedAt, reason: reason ?? t.reason } : t,
  )
}

let eventId = 1000

/** Record a failed workflow run and its CheckSuite notification without syncing. */
export function failRun(
  github: FakeGitHub,
  workflow: string,
  { head = HEAD_SHA, branch = "fix", pull = null as number | null } = {},
) {
  const repo = "acme/widgets"
  const id = eventId++
  const at = minutesAgo(1)
  const run: WorkflowRun = {
    id,
    name: workflow,
    title: "Fix the widget",
    event: pull === null ? "push" : "pull_request",
    branch,
    headSha: head,
    pullNumber: pull,
    conclusion: "failure",
    attempt: 1,
    url: `https://github.com/${repo}/actions/runs/${id}`,
    createdAt: at,
    updatedAt: at,
  }
  github.state.runs[repo] = [run, ...(github.state.runs[repo] ?? [])]
  github.state.inbox.push({
    id: `run-${id}`,
    reason: "ci_activity",
    // GitHub lists CheckSuite notifications roughly 25 seconds after the run finishes.
    updatedAt: new Date(Date.parse(at) + 25_000).toISOString(),
    repo,
    privateRepo: false,
    subject: {
      title: `${workflow} workflow run failed for ${branch} branch`,
      kind: "CheckSuite",
      url: null,
      latestCommentUrl: null,
    },
  })
  return run
}

/** Build a comment event by `who` from `minutes` ago. */
export const comment = (who: string, body: string, minutes = 5): TimelineEvent => ({
  event: "commented",
  id: eventId++,
  who,
  at: minutesAgo(minutes),
  body,
  bodyHtml: html(body),
  url: `https://github.com/acme/widgets/pull/1#issuecomment-${eventId}`,
})

/** Build a timeline event of kind `event` by `who` from `minutes` ago. */
export const event = (
  event: string,
  who: string,
  minutes = 5,
  extra: Partial<TimelineEvent> = {},
): TimelineEvent => ({ event, id: eventId++, who, at: minutesAgo(minutes), ...extra })

/** Build a review event and its inline review comments by `who` from `minutes` ago. */
export function review(
  who: string,
  minutes: number,
  opts: {
    state?: string
    body?: string
    comments?: { path: string; line: number; code: string; body: string }[]
  },
): TimelineEvent[] {
  const id = eventId++
  const at = minutesAgo(minutes)
  return [
    ...(opts.comments ?? []).map((c) => ({
      event: "review_comment",
      id: eventId++,
      who,
      at,
      body: c.body,
      bodyHtml: html(c.body),
      path: c.path,
      line: c.line,
      diffHunk: `@@ -1,2 +1,2 @@\n context\n+${c.code}`,
      reviewId: id,
    })),
    {
      event: "reviewed",
      id,
      who,
      at,
      state: opts.state ?? "COMMENTED",
      body: opts.body ?? "",
      bodyHtml: opts.body ? html(opts.body) : "",
    },
  ]
}

/** Build a reply to review comment `to` along with its companion review event. */
export function reply(
  to: TimelineEvent,
  who: string,
  body: string,
  minutes = 5,
): TimelineEvent[] {
  const id = eventId++
  const at = minutesAgo(minutes)
  return [
    {
      event: "review_comment",
      id: eventId++,
      who,
      at,
      body,
      bodyHtml: html(body),
      path: to.path,
      line: to.line,
      diffHunk: to.diffHunk,
      reviewId: id,
      inReplyTo: to.id,
    },
    { event: "reviewed", id, who, at, state: "COMMENTED", body: "", bodyHtml: "" },
  ]
}

/** Build a changed file entry, defaulting to status "modified". */
export const file = (path: string, extra: Partial<ChangedFile> = {}): ChangedFile => ({
  path,
  status: "modified",
  additions: 3,
  deletions: 1,
  ...extra,
})

/** Inbox row link matching `title`. */
export const row = (page: Page, title: string | RegExp) =>
  page.locator(".thread-list").getByRole("link", { name: title })

/** Body text inside an expanded post or comment (excluding collapsed header previews). */
export const post = (page: Page, text: string) =>
  page.locator(".event-body").getByText(text)

/** Thread count badge next to the inbox heading. */
export const inboxCount = (page: Page) =>
  page.getByRole("heading", { name: /inbox/i }).locator(".inbox-count")

/** Status toast element. */
export const toast = (page: Page) => page.getByRole("status")

/** Open a thread from the list and wait for its activity to load. */
export async function openThread(page: Page, title: string) {
  await row(page, title).click()
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title)
  await expect(page.getByText(/loading/i)).toHaveCount(0)
}

/** Intercept `/api/inbox?since=...` long-polls and drop responses once the returned callback is invoked. */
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

/** Buffer `/api/inbox?since=...` long-polls between `pause()` and `resume()`, then deliver fresh state. */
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

/** Settle pending actions and return recorded `[kind, actor]` pairs for notification `id`. */
export async function actions(sema: Sema, id: string) {
  await sema.settle()
  return sema.store.actionsFor(sema.id(id)).map((a) => [a.kind, a.actor])
}

/** Start a CDP touch drag on `target` by `(dx, dy)` and return a function to lift the finger. */
export async function startSwipe(page: Page, target: Locator, dx: number, dy = 0) {
  const box = (await target.boundingBox())!
  const x = dx < 0 ? box.x + box.width - 60 : dx > 0 ? box.x + 60 : box.x + box.width / 2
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
  return async () => {
    await touch("touchEnd", [])
    await cdp.detach()
  }
}

/** Drag across `target` by `(dx, dy)` and lift immediately. */
export const swipe = async (page: Page, target: Locator, dx: number, dy = 0) =>
  (await startSwipe(page, target, dx, dy))()
