import { tmpdir } from "node:os"
import { describe, expect, test } from "vitest"
import {
  checkRequest,
  checkToken,
  createGitHubClient,
  resolveTokens,
  type RateLimited,
  type Tokens,
} from "./github.ts"
import { Inbox } from "./inbox.ts"
import { createApp } from "./server.ts"
import { Store } from "./store.ts"
import { captureLog } from "./test-log.ts"
import type { ActionKind } from "./types.ts"

const ONE_TOKEN: Tokens = { notifications: "tok", read: new Map() }

const NOTIFICATIONS = "ghp_notifications_secret"
const OXIDE = "github_pat_oxide_secret"
const DAVID = "github_pat_david_secret"
const TOKENS: Tokens = {
  notifications: NOTIFICATIONS,
  read: new Map([
    ["oxidecomputer", OXIDE],
    ["david-crespo", DAVID],
  ]),
}
const SECRETS = [NOTIFICATIONS, OXIDE, DAVID]
const FALLBACK = "fallback-secret"
const ENV = {
  SEMA_NOTIFICATIONS_TOKEN: ` ${NOTIFICATIONS} `,
  SEMA_READ_TOKEN_OXIDECOMPUTER: OXIDE,
  SEMA_READ_TOKEN_DAVID_CRESPO: ` ${DAVID}\n`,
  SEMA_READ_TOKEN_EMPTY: " ",
  SEMA_GITHUB_TOKEN: FALLBACK,
}
const FALLBACK_ENV = {
  SEMA_GITHUB_TOKEN: ` ${FALLBACK} `,
  SEMA_READ_TOKEN_OXIDECOMPUTER: OXIDE,
}

/** The promise's error message, or "started" when it resolves */
const refusal = (p: Promise<unknown>) => p.then(() => "started", String)

const noFetch: typeof fetch = async () => {
  throw new Error("unexpected request")
}

/** Fetch that answers 200 with the given x-oauth-scopes header, or none for null */
function scopesFetch(scopes: string | null) {
  const sent: string[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const auth = new Headers(init?.headers).get("authorization")
    sent.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname} ${auth}`)
    const headers = new Headers()
    if (scopes !== null) headers.set("x-oauth-scopes", scopes)
    return new Response('{"login":"alice"}', { headers })
  }
  return { fetchImpl, sent }
}

/** Client whose fetch records the method, path, and token of every request */
function tokenClient(tokens: Tokens, respond = (_url: string) => new Response("{}")) {
  const sent: string[] = []
  const client = createGitHubClient(tokens, async (input, init) => {
    const url = new URL(String(input))
    const auth = new Headers(init?.headers).get("authorization")
    sent.push(`${init?.method ?? "GET"} ${url.pathname}${url.search} ${auth}`)
    return respond(url.href)
  })
  return { client, sent }
}

/** Client whose fetch records every request and answers 204 */
function recordingClient(status = 204, headers: Record<string, string> = {}) {
  const sent: { method: string; url: string; body: unknown; redirect: unknown }[] = []
  const client = createGitHubClient(ONE_TOKEN, async (input, init) => {
    sent.push({
      method: init?.method ?? "GET",
      url: String(input),
      body: init?.body,
      redirect: init?.redirect,
    })
    return new Response(status === 204 ? null : "{}", { status, headers })
  })
  return { client, sent }
}

describe("github client", () => {
  test("lists a repo's completed runs, each with the pull request in the repo that GitHub lists it for", async () => {
    const run = (id: number, pulls: string[], conclusion: string | null = "failure") => ({
      id,
      name: "CI",
      display_title: "Fix",
      event: "pull_request",
      head_branch: "fix",
      head_sha: "c0ffee",
      pull_requests: pulls.map((url) => ({ number: Number(url.split("/").at(-1)), url })),
      conclusion,
      run_attempt: 1,
      created_at: "2026-11-20T10:00:00Z",
      updated_at: "2026-11-20T10:00:00Z",
      html_url: `https://github.com/O/R/actions/runs/${id}`,
    })
    const { client, sent } = tokenClient(ONE_TOKEN, () =>
      Response.json({
        total_count: 3,
        workflow_runs: [
          run(1, [
            "https://api.github.com/repos/Fork/r/pulls/3",
            "https://api.github.com/repos/o/r/pulls/9",
          ]),
          run(2, ["https://api.github.com/repos/fork/r/pulls/3"]),
          run(3, [], null),
        ],
      }),
    )
    const runs = await client.listRuns("O/R")
    expect(sent.map((s) => s.split(" ")[1])).toEqual([
      "/repos/O/R/actions/runs?status=completed&per_page=100",
    ])
    expect(runs.map((r) => [r.id, r.pullNumber, r.conclusion])).toEqual([
      [1, 9, "failure"],
      [2, null, "failure"],
    ])
  })

  test("sends the token with every request", async () => {
    const seen: { url: string; auth: string | null; method: string }[] = []
    const client = createGitHubClient(ONE_TOKEN, async (input, init) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      seen.push({
        url,
        auth: headers.get("authorization"),
        method: init?.method ?? "GET",
      })
      if (url.includes("/notifications?all=true")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "last-modified": "Mon, 01 Jan 2026 00:00:00 GMT" },
        })
      }
      if (url.endsWith("/user")) {
        return new Response(JSON.stringify({ login: "alice" }), { status: 200 })
      }
      return new Response(null, { status: 204 })
    })

    await client.listInbox(null)
    await client.viewer()
    await client.write("done", "42")
    await client.write("unsubscribe", "42")

    expect(seen.map((s) => [s.method, new URL(s.url).pathname, s.auth])).toEqual([
      ["GET", "/notifications", "Bearer tok"],
      ["GET", "/user", "Bearer tok"],
      ["DELETE", "/notifications/threads/42", "Bearer tok"],
      ["PUT", "/notifications/threads/42/subscription", "Bearer tok"],
    ])
  })

  test("handles 304 Not Modified and pagination on listInbox, with whether each repo is private", async () => {
    let calls = 0
    const client = createGitHubClient(ONE_TOKEN, async (input, init) => {
      calls++
      const url = String(input)
      const headers = new Headers(init?.headers)
      if (headers.get("if-modified-since") === "same") {
        return new Response(null, { status: 304 })
      }
      if (url.includes("page=2")) {
        return new Response(
          JSON.stringify([
            {
              id: "2",
              reason: "subscribed",
              unread: true,
              updated_at: "2026-11-20T10:00:00Z",
              repository: { full_name: "o/r", private: false },
              subject: {
                title: "Two",
                type: "Issue",
                url: null,
                latest_comment_url: null,
              },
            },
          ]),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify([
          {
            id: "1",
            reason: "mention",
            unread: true,
            updated_at: "2026-11-20T11:00:00+01:00",
            repository: { full_name: "o/r", private: true },
            subject: {
              title: "One",
              type: "PullRequest",
              url: null,
              latest_comment_url: null,
            },
          },
        ]),
        {
          status: 200,
          headers: {
            "last-modified": "same",
            "x-poll-interval": "30",
            link: '<https://api.github.com/notifications?page=2>; rel="next"',
          },
        },
      )
    })

    const listing = await client.listInbox(null)
    expect(listing?.threads.map((t) => [t.id, t.updatedAt, t.privateRepo])).toEqual([
      ["1", "2026-11-20T10:00:00.000Z", true],
      ["2", "2026-11-20T10:00:00.000Z", false],
    ])
    expect(listing?.pollSeconds).toBe(30)
    expect(listing?.lastModified).toBe("same")

    const unchanged = await client.listInbox("same")
    expect(unchanged).toBeNull()
    expect(calls).toBe(3)
  })

  test("attaches rateLimit metadata on 429, and no error or log line has a token", async () => {
    const secret = "ghp_super_secret_token_value"
    const log = captureLog()
    const client = createGitHubClient(
      { notifications: secret, read: new Map() },
      async () =>
        new Response("rate limit exceeded", {
          status: 429,
          headers: { "retry-after": "12" },
        }),
    )

    let caught: RateLimited | null = null
    try {
      await client.write("done", "99")
    } catch (e) {
      caught = e as RateLimited
    }
    await client.listInbox(null).catch(() => {})
    await client.getSubject("https://api.github.com/repos/o/r/issues/1").catch(() => {})
    await client.viewer().catch(() => {})
    expect(caught).not.toBeNull()
    expect(caught!.rateLimit.retryAfterMs).toBe(12_000)
    expect(caught!.message).not.toContain(secret)
    expect(log).toHaveLength(4)
    expect(log.join()).not.toContain(secret)

    // A run of the inbox and the server with read tokens set too, over a fetch
    // that answers the listing and the subject and refuses everything else
    log.length = 0
    const PR = "https://api.github.com/repos/oxidecomputer/omicron/pulls/5"
    const github = createGitHubClient(TOKENS, async (input) => {
      const { pathname } = new URL(String(input))
      if (pathname === "/notifications") {
        return Response.json([
          {
            id: "1",
            reason: "mention",
            updated_at: "2026-11-20T10:00:00.000Z",
            repository: { full_name: "oxidecomputer/omicron", private: false },
            subject: {
              title: "Fix",
              type: "PullRequest",
              url: PR,
              latest_comment_url: null,
            },
          },
        ])
      }
      if (pathname === new URL(PR).pathname) return Response.json({ state: "open" })
      return Response.json({ message: "Bad credentials" }, { status: 401 })
    })
    const store = new Store(":memory:", "live")
    const inbox = new Inbox({ store, github, undoMs: 0 })
    try {
      const app = createApp({ inbox, staticDir: tmpdir() })
      const request = (path: string, body?: unknown) =>
        app.request(path, {
          method: body === undefined ? "GET" : "POST",
          headers: { host: "localhost", "content-type": "application/json" },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        })
      await request("/api/inbox")
      await inbox.idle()
      await request("/api/thread?id=1")
      const threads = [{ id: 1, arrived: 1 }]
      await request("/api/act", { act: "done", threads })
      await expect.poll(async () => (await inbox.view()).failures).toHaveLength(1)
    } finally {
      await inbox.close()
    }
    for (const line of [
      /^GET \/api\/inbox 200 \d+ms$/,
      /^sync \d+ms: 1 listed, 1 new$/,
      /^stderr: GitHub 401 for GET https:\/\/api.github.com\/repos\/oxidecomputer\/omicron\/issues\/5\/timeline/,
      /^POST \/api\/act 200 \d+ms$/,
      /^stderr: request done oxidecomputer\/omicron#5 failed: GitHub 401: Bad credentials$/,
    ]) {
      expect(log).toContainEqual(expect.stringMatching(line))
    }
    for (const token of SECRETS) expect(log.join("\n")).not.toContain(token)
  })

  describe("a failed response", () => {
    const SAML =
      "Resource protected by organization SAML enforcement. You must grant your Personal Access token access to this organization."
    const TIMELINE =
      "https://api.github.com/repos/oxidecomputer/omicron/issues/3211/timeline"

    /** The error message of a timeline read answered with `res`, and the log */
    const fail = async (res: () => Response, tokens = TOKENS) => {
      const log = captureLog()
      const client = createGitHubClient(tokens, async () => res())
      const message = await client.getTimeline("oxidecomputer/omicron", 3211).then(
        () => "loaded",
        (e: Error) => e.message,
      )
      return { message, log }
    }

    test("has GitHub's message from a JSON body, and the log has the whole response", async () => {
      const body = JSON.stringify({
        message: SAML,
        documentation_url: "https://docs.github.com/articles/saml",
        status: "403",
      })
      const { message, log } = await fail(() => new Response(body, { status: 403 }))
      expect(message).toBe(`GitHub 403: ${SAML}`)
      expect(log).toEqual([`stderr: GitHub 403 for GET ${TIMELINE}?per_page=100: ${body}`])
      for (const secret of SECRETS) expect([message, ...log].join()).not.toContain(secret)
    })

    test("has only the status for a body that isn't JSON or is empty", async () => {
      const html = "<html><body>" + "x".repeat(500) + "</body></html>"
      expect((await fail(() => new Response(html, { status: 502 }))).message).toBe(
        "GitHub 502",
      )
      expect((await fail(() => new Response("", { status: 502 }))).message).toBe(
        "GitHub 502",
      )
      const noMessage = JSON.stringify({ errors: ["x"] })
      expect((await fail(() => new Response(noMessage, { status: 422 }))).message).toBe(
        "GitHub 422",
      )
    })

    test("cuts a long message", async () => {
      const long = "word ".repeat(100)
      const body = JSON.stringify({ message: long })
      const { message } = await fail(() => new Response(body, { status: 403 }))
      expect(message).toBe(`GitHub 403: ${long.slice(0, 200)}…`)
    })

    test("says what failed for a listing, and keeps a write's metadata", async () => {
      const body = JSON.stringify({ message: "Bad credentials" })
      const log = captureLog()
      const listing = createGitHubClient(
        ONE_TOKEN,
        async () => new Response(body, { status: 401 }),
      )
      await expect(listing.listInbox(null)).rejects.toThrow(
        /^GitHub 401 listing notifications: Bad credentials$/,
      )
      const write = createGitHubClient(
        ONE_TOKEN,
        async () => new Response(body, { status: 502 }),
      )
      await expect(write.write("done", "42")).rejects.toThrow(
        /^GitHub 502: Bad credentials$/,
      )
      expect(log).toEqual([
        `stderr: GitHub 401 for GET https://api.github.com/notifications?all=true&is_done=false&per_page=50: ${body}`,
        `stderr: GitHub 502 for DELETE https://api.github.com/notifications/threads/42: ${body}`,
      ])
    })
  })

  test("a rate-limited listing has the time GitHub says to retry after", async () => {
    const reset = Math.ceil(Date.now() / 1000) + 600
    const responses = [
      new Response("slow down", { status: 429, headers: { "retry-after": "120" } }),
      new Response("API rate limit exceeded", {
        status: 403,
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": `${reset}` },
      }),
      new Response("boom", { status: 502 }),
    ]
    const client = createGitHubClient(ONE_TOKEN, async () => responses.shift()!)
    const retryAfterMs = () =>
      client.listInbox(null).then(
        () => "listed",
        (e: Partial<RateLimited>) => e.rateLimit?.retryAfterMs,
      )

    expect(await retryAfterMs()).toBe(120_000)
    const untilReset = await retryAfterMs()
    expect(untilReset).toBeGreaterThan(590_000)
    expect(untilReset).toBeLessThanOrEqual(601_000)
    expect(await retryAfterMs()).toBeUndefined()
  })

  test("a listing throttle with no usable time has no retry time, and any other has one", async () => {
    const responses = [
      new Response("slow down", { status: 429 }),
      new Response("slow down", { status: 429, headers: { "retry-after": "soon" } }),
      new Response("unavailable", { status: 503, headers: { "retry-after": "30" } }),
      new Response("Resource not accessible", { status: 403 }),
    ]
    const client = createGitHubClient(ONE_TOKEN, async () => responses.shift()!)
    const rateLimit = () =>
      client.listInbox(null).then(
        () => "listed",
        (e: Partial<RateLimited>) => e.rateLimit,
      )

    expect(await rateLimit()).toEqual({ retryAfterMs: null })
    expect(await rateLimit()).toEqual({ retryAfterMs: null })
    expect(await rateLimit()).toEqual({ retryAfterMs: 30_000 })
    expect(await rateLimit()).toBeUndefined()
  })

  test("rejects a listing or a timeline with a timestamp that isn't a date", async () => {
    const respond = (body: unknown) =>
      createGitHubClient(ONE_TOKEN, async () => new Response(JSON.stringify(body)))
    const listing = respond([
      {
        id: "1",
        reason: "mention",
        updated_at: "soon",
        repository: { full_name: "o/r", private: false },
        subject: { title: "One", type: "Issue", url: null, latest_comment_url: null },
      },
    ])
    await expect(listing.listInbox(null)).rejects.toThrow(/ISO-8601/)
    const timeline = respond([{ event: "commented", id: 1, created_at: "soon" }])
    await expect(timeline.getTimeline("o/r", 1)).rejects.toThrow(/ISO-8601/)
    // A missing timestamp is still allowed
    const undated = respond([{ event: "commented", id: 1 }])
    expect((await undated.getTimeline("o/r", 1)).map((e) => e.at)).toEqual([null])
  })

  test("normalizes timeline timestamps, requested_team, rename, assignee, label, and milestone payloads", async () => {
    const client = createGitHubClient(
      ONE_TOKEN,
      async () =>
        new Response(
          JSON.stringify([
            {
              event: "review_requested",
              id: 1,
              actor: { login: "alice" },
              created_at: "2026-11-20T12:00:00+02:00",
              requested_team: { slug: "web" },
            },
            {
              event: "renamed",
              id: 2,
              actor: { login: "bob" },
              created_at: "2026-11-20T10:00:00.500Z",
              rename: { from: "Old", to: "New" },
            },
            {
              event: "assigned",
              id: 3,
              actor: { login: "carol" },
              created_at: "2026-11-20T10:00:01Z",
              assignee: { login: "dave" },
            },
            {
              event: "unlabeled",
              id: 4,
              actor: { login: "carol" },
              created_at: "2026-11-20T10:00:02Z",
              label: { name: "bug", color: "d73a4a" },
            },
            {
              event: "milestoned",
              id: 5,
              actor: { login: "carol" },
              created_at: "2026-11-20T10:00:03Z",
              milestone: { title: "19" },
            },
          ]),
          { status: 200 },
        ),
    )
    const events = await client.getTimeline("acme/core", 7)
    expect(events).toEqual([
      {
        event: "review_requested",
        id: 1,
        who: "alice",
        at: "2026-11-20T10:00:00.000Z",
        body: null,
        bodyHtml: null,
        url: null,
        requested: "acme/web",
      },
      {
        event: "renamed",
        id: 2,
        who: "bob",
        at: "2026-11-20T10:00:00.500Z",
        body: null,
        bodyHtml: null,
        url: null,
        rename: { from: "Old", to: "New" },
      },
      {
        event: "assigned",
        id: 3,
        who: "carol",
        at: "2026-11-20T10:00:01.000Z",
        body: null,
        bodyHtml: null,
        url: null,
        assignee: "dave",
      },
      {
        event: "unlabeled",
        id: 4,
        who: "carol",
        at: "2026-11-20T10:00:02.000Z",
        body: null,
        bodyHtml: null,
        url: null,
        label: "bug",
        labelColor: "d73a4a",
      },
      {
        event: "milestoned",
        id: 5,
        who: "carol",
        at: "2026-11-20T10:00:03.000Z",
        body: null,
        bodyHtml: null,
        url: null,
        milestone: "19",
      },
    ])
  })

  test("keeps the review and the replied-to comment of review comments", async () => {
    const client = createGitHubClient(
      ONE_TOKEN,
      async () =>
        new Response(
          JSON.stringify([
            { id: 5, user: { login: "bob" }, pull_request_review_id: 50, path: "a.ts" },
            {
              id: 6,
              user: { login: "carol" },
              pull_request_review_id: 60,
              in_reply_to_id: 5,
              path: "a.ts",
            },
          ]),
          { status: 200 },
        ),
    )
    const events = await client.getReviewComments("acme/core", 7)
    expect(events.map((e) => [e.id, e.reviewId, e.inReplyTo])).toEqual([
      [5, 50, undefined],
      [6, 60, 5],
    ])
  })

  test("reads the first comment ids of resolved review threads a page at a time, with the owner's read token", async () => {
    const thread = (isResolved: boolean, databaseId: number | null) => ({
      isResolved,
      comments: { nodes: [{ databaseId }] },
    })
    const pages = [
      { hasNextPage: true, endCursor: "c1", nodes: [thread(true, 5), thread(false, 6)] },
      { hasNextPage: false, endCursor: "c2", nodes: [thread(true, null), thread(true, 8)] },
    ]
    const sent: { url: string; method: string; auth: string | null; body: unknown }[] = []
    const client = createGitHubClient(TOKENS, async (input, init) => {
      const body = JSON.parse(String(init?.body)) as { variables: { after: string | null } }
      sent.push({
        url: String(input),
        method: init?.method ?? "GET",
        auth: new Headers(init?.headers).get("authorization"),
        body,
      })
      const page = pages[body.variables.after === null ? 0 : 1]!
      const { nodes, ...pageInfo } = page
      return Response.json({
        data: { repository: { pullRequest: { reviewThreads: { pageInfo, nodes } } } },
      })
    })
    expect(await client.getResolvedThreads("OxideComputer/omicron", 7)).toEqual([5, 8])
    expect(sent.map((s) => [s.method, s.url, s.auth])).toEqual([
      ["POST", "https://api.github.com/graphql", `Bearer ${OXIDE}`],
      ["POST", "https://api.github.com/graphql", `Bearer ${OXIDE}`],
    ])
    const vars = { owner: "OxideComputer", name: "omicron", number: 7 }
    expect(sent.map((s) => s.body)).toEqual([
      { query: expect.stringMatching(/^query\(/), variables: { ...vars, after: null } },
      { query: expect.stringMatching(/^query\(/), variables: { ...vars, after: "c1" } },
    ])
    expect(String((sent[0]!.body as { query: string }).query)).toMatch(
      /reviewThreads\(first: 100, after: \$after\)[^]*isResolved[^]*comments\(first: 1\) \{ nodes \{ databaseId \} \}/,
    )
  })

  test("asks nothing for resolved review threads without a read token, and fails on a GraphQL error", async () => {
    const { client, sent } = tokenClient(TOKENS)
    expect(await client.getResolvedThreads("rust-lang/rust", 1)).toBeNull()
    const fallback = tokenClient({ notifications: FALLBACK, read: new Map() })
    expect(await fallback.client.getResolvedThreads("oxidecomputer/omicron", 1)).toBeNull()
    expect([...sent, ...fallback.sent]).toEqual([])

    captureLog()
    const answer = (res: Response) => createGitHubClient(TOKENS, async () => res)
    const notFound = { data: { repository: null }, errors: [{ type: "NOT_FOUND" }] }
    await expect(
      answer(Response.json(notFound)).getResolvedThreads("oxidecomputer/r", 1),
    ).rejects.toThrow(/GitHub 200 reading review threads/)
    await expect(
      answer(new Response("{}", { status: 502 })).getResolvedThreads("oxidecomputer/r", 1),
    ).rejects.toThrow(/GitHub 502/)
    const limited = {
      errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
    }
    await expect(
      answer(Response.json(limited)).getResolvedThreads("oxidecomputer/r", 1),
    ).rejects.toMatchObject({ rateLimit: { retryAfterMs: null } })
  })

  test("lists a pull request's changed files with their status and lines, and none for 3000 or a 422", async () => {
    const file = (filename: string, status: string, extra = {}) => ({
      filename,
      status,
      additions: 2,
      deletions: 1,
      patch: "@@ -1 +1 @@",
      ...extra,
    })
    const pages = [
      [
        file("a.ts", "modified"),
        file("b/new.ts", "renamed", { previous_filename: "b/old.ts" }),
        file("c.ts", "copied", { previous_filename: "a.ts" }),
      ],
      [file("d.ts", "removed"), file("e.ts", "changed")],
    ]
    const urls: string[] = []
    const client = createGitHubClient(ONE_TOKEN, async (input) => {
      const url = new URL(String(input))
      urls.push(`${url.pathname}${url.search}`)
      const page = Number(url.searchParams.get("page") ?? 1)
      const next = `<https://api.github.com/repositories/1/pulls/7/files?page=${page + 1}>; rel="next"`
      return Response.json(pages[page - 1], {
        headers: page < pages.length ? { link: next } : {},
      })
    })
    const lines = { additions: 2, deletions: 1 }
    // The patch is left out, and a copy is a new file
    expect(await client.getFiles("acme/core", 7)).toEqual([
      { path: "a.ts", status: "modified", ...lines },
      { path: "b/new.ts", previousPath: "b/old.ts", status: "renamed", ...lines },
      { path: "c.ts", previousPath: "a.ts", status: "added", ...lines },
      { path: "d.ts", status: "removed", ...lines },
      { path: "e.ts", status: "modified", ...lines },
    ])
    expect(urls).toEqual([
      "/repos/acme/core/pulls/7/files?per_page=100",
      "/repos/acme/core/pulls/7/files?per_page=100&page=2",
    ])

    const many = createGitHubClient(ONE_TOKEN, async () =>
      Response.json(Array.from({ length: 3000 }, (_, i) => file(`f${i}`, "added"))),
    )
    expect(await many.getFiles("acme/core", 7)).toBeNull()
    const refused = createGitHubClient(ONE_TOKEN, async () =>
      Response.json(
        { message: "Sorry, the diff exceeded the maximum number of files" },
        { status: 422 },
      ),
    )
    expect(await refused.getFiles("acme/core", 7)).toBeNull()
  })

  test("writes send exactly the two notification requests without following redirects", async () => {
    const { client, sent } = recordingClient()
    await client.write("done", "42")
    await client.write("unsubscribe", "42")
    expect(sent).toEqual([
      {
        method: "DELETE",
        url: "https://api.github.com/notifications/threads/42",
        body: undefined,
        redirect: "manual",
      },
      {
        method: "PUT",
        url: "https://api.github.com/notifications/threads/42/subscription",
        body: '{"ignored":true}',
        redirect: "manual",
      },
    ])
  })

  test("write refuses thread IDs that are not ASCII digits and unknown operations", async () => {
    const { client, sent } = recordingClient()
    const badIds = [
      "",
      "1/../../user",
      "../repos/o/r",
      "1?x=1",
      "1#frag",
      "1/subscription",
      "%31",
      "1%2F2",
      " 1",
      "1\n",
      "\uFF11",
      "https://evil.example/1",
    ]
    for (const id of badIds) {
      await expect(client.write("done", id), id).rejects.toThrow(/thread ID/)
    }
    for (const op of [
      null,
      undefined,
      "",
      "subscribe",
      "subscribe ",
      "delete",
      "constructor",
      "__proto__",
    ]) {
      await expect(
        client.write(op as unknown as ActionKind, "1"),
        String(op),
      ).rejects.toThrow(/operation/)
    }
    expect(sent).toEqual([])
  })

  test("a redirect on a write is a failure, not a request elsewhere", async () => {
    const { client, sent } = recordingClient(307, {
      location: "https://api.github.com/repos/o/r",
    })
    await expect(client.write("done", "1")).rejects.toThrow(/307/)
    expect(sent).toHaveLength(1)
  })

  test("checkRequest allows only GETs to the API origin and the two writes", () => {
    const ok: [string, string, string | undefined][] = [
      ["GET", "https://api.github.com/repos/o/r/pulls/1", undefined],
      ["DELETE", "https://api.github.com/notifications/threads/1", undefined],
      [
        "PUT",
        "https://api.github.com/notifications/threads/1/subscription",
        '{"ignored":true}',
      ],
    ]
    for (const [method, url, body] of ok) {
      expect(() => checkRequest(method, url, body), `${method} ${url}`).not.toThrow()
    }
    const bad: [string, string, string | undefined][] = [
      ["GET", "https://evil.example/repos/o/r", undefined],
      ["GET", "http://api.github.com/user", undefined],
      ["GET", "https://api.github.com.evil.example/user", undefined],
      ["GET", "https://user:pw@api.github.com/user", undefined],
      ["GET", "https://api.github.com:8443/user", undefined],
      ["DELETE", "https://evil.example/notifications/threads/1", undefined],
      ["DELETE", "https://api.github.com/notifications/threads/1?x", undefined],
      ["DELETE", "https://api.github.com/notifications/threads/1?", undefined],
      ["DELETE", "https://api.github.com/notifications/threads/1#", undefined],
      ["DELETE", "https://api.github.com/notifications/threads/1/", undefined],
      ["DELETE", "https://api.github.com/notifications/threads/1/subscription", undefined],
      [
        "DELETE",
        "https://api.github.com/notifications/threads/1/../../../repos/o/r",
        undefined,
      ],
      ["DELETE", "https://api.github.com/notifications/threads/%31", undefined],
      ["DELETE", "https://api.github.com/notifications/threads/1", "{}"],
      ["DELETE", "https://api.github.com/repos/o/r", undefined],
      ["PUT", "https://api.github.com/notifications/threads/1/subscription", undefined],
      // Resubscribing
      [
        "PUT",
        "https://api.github.com/notifications/threads/1/subscription",
        '{"ignored":false}',
      ],
      [
        "PUT",
        "https://api.github.com/notifications/threads/1/subscription",
        '{"ignored": true}',
      ],
      [
        "PUT",
        "https://api.github.com/notifications/threads/1/subscription",
        '{"ignored":1}',
      ],
      ["PUT", "https://api.github.com/notifications/threads/1", '{"ignored":true}'],
      ["PUT", "https://api.github.com/repos/o/r/subscription", '{"ignored":true}'],
      ["PATCH", "https://api.github.com/notifications/threads/1", undefined],
      ["POST", "https://api.github.com/notifications/threads/1", undefined],
      ["delete", "https://api.github.com/notifications/threads/1", undefined],
      ["GET", "not a url", undefined],
    ]
    for (const [method, url, body] of bad) {
      expect(() => checkRequest(method, url, body), `${method} ${url} ${body}`).toThrow()
    }
  })

  test("checkRequest allows only the review-thread query, as the client writes it, to /graphql", async () => {
    const bodies: string[] = []
    const client = createGitHubClient(TOKENS, async (_input, init) => {
      bodies.push(String(init?.body))
      return Response.json({})
    })
    await client.getResolvedThreads("oxidecomputer/omicron", 7).catch(() => {})
    const sent = bodies[0]!
    const graphql = "https://api.github.com/graphql"
    expect(() => checkRequest("POST", graphql, sent)).not.toThrow()

    const { query, variables } = JSON.parse(sent) as {
      query: string
      variables: Record<string, unknown>
    }
    const body = (q: unknown, v: unknown, extra = {}) =>
      JSON.stringify({ query: q, variables: v, ...extra })
    const badBodies = [
      undefined,
      "",
      "{}",
      `${sent} `,
      sent.replace("{", "{ "),
      body(`mutation { addComment(input: {}) { clientMutationId } }`, variables),
      body(query.replace(/^query/, "mutation"), variables),
      body(`${query}\nmutation { x }`, variables),
      body(query.replace("isResolved", "isResolved viewer { login }"), variables),
      body(` ${query}`, variables),
      body(query, { ...variables, extra: 1 }),
      body(query, { ...variables, number: "7" }),
      body(query, { owner: "o", name: "r", number: 7 }),
      body(query, variables, { operationName: "x" }),
      JSON.stringify({ variables, query }),
      sent.replace('{"query":', '{"query":"mutation { x }","query":'),
      JSON.stringify([JSON.parse(sent)]),
    ]
    for (const b of badBodies) {
      expect(() => checkRequest("POST", graphql, b), String(b)).toThrow()
    }
    for (const [method, url] of [
      ["POST", `${graphql}/`],
      ["POST", `${graphql}?query=x`],
      ["POST", `${graphql}#`],
      ["POST", "https://api.github.com/repos/o/r/graphql"],
      ["POST", "https://evil.example/graphql"],
      ["PUT", graphql],
      ["PATCH", graphql],
      ["DELETE", graphql],
      ["post", graphql],
    ] as const) {
      expect(() => checkRequest(method, url, sent), `${method} ${url}`).toThrow()
    }
  })

  test("authenticated GETs never leave the API origin", async () => {
    const { client, sent } = recordingClient(200)
    await expect(
      client.getSubject("https://evil.example/repos/o/r/pulls/1"),
    ).rejects.toThrow()
    expect(sent).toEqual([])

    const pages: string[] = []
    const paging = createGitHubClient(ONE_TOKEN, async (input) => {
      pages.push(String(input))
      return new Response("[]", {
        status: 200,
        headers: { link: '<https://evil.example/next>; rel="next"' },
      })
    })
    await expect(paging.getTimeline("o/r", 1)).rejects.toThrow()
    await expect(paging.listInbox(null)).rejects.toThrow()
    expect(pages.every((u) => u.startsWith("https://api.github.com/"))).toBe(true)
    expect(pages).toHaveLength(2)
  })
})

test("a pull request that GitHub can't return, for too many changed files, comes from its issue", async () => {
  const paths: string[] = []
  const client = createGitHubClient(ONE_TOKEN, async (input) => {
    const { pathname } = new URL(String(input))
    paths.push(pathname)
    return pathname.endsWith("/pulls/7")
      ? Response.json(
          { message: "The request could not be processed because too many files changed" },
          { status: 422 },
        )
      : Response.json({
          html_url: "https://github.com/o/r/pull/7",
          state: "closed",
          draft: false,
          user: { login: "alice" },
          pull_request: { merged_at: "2026-11-20T00:00:00Z" },
        })
  })
  const subject = await client.getSubject("https://api.github.com/repos/o/r/pulls/7")
  expect(subject).toMatchObject({ state: "closed", merged: true, draft: false })
  expect(paths).toEqual(["/repos/o/r/pulls/7", "/repos/o/r/issues/7"])
})

test("getComment gets the Markdown a comment has now, or null when it is gone", async () => {
  const sent: string[] = []
  const client = createGitHubClient(TOKENS, async (input) => {
    const { pathname } = new URL(String(input))
    sent.push(pathname)
    return pathname.endsWith("/9")
      ? Response.json({ message: "Not Found" }, { status: 404 })
      : Response.json({ body: "Now" })
  })
  expect(await client.getComment("oxidecomputer/omicron", 1)).toBe("Now")
  expect(await client.getComment("oxidecomputer/omicron", 9)).toBeNull()
  expect(sent).toEqual([
    "/repos/oxidecomputer/omicron/issues/comments/1",
    "/repos/oxidecomputer/omicron/issues/comments/9",
  ])
})

test("getBodyHtml gets the HTML of an opening post or of one comment, review comment, or review, with the owner's read token", async () => {
  const sent: string[] = []
  const client = createGitHubClient(TOKENS, async (input, init) => {
    const { pathname } = new URL(String(input))
    const headers = new Headers(init?.headers)
    sent.push(`${pathname} ${headers.get("accept")} ${headers.get("authorization")}`)
    return pathname.endsWith("/9")
      ? Response.json({ message: "Not Found" }, { status: 404 })
      : Response.json({ body: "Shot", body_html: `<p>${pathname}</p>` })
  })
  const repo = "oxidecomputer/omicron"
  const paths = [
    "/repos/oxidecomputer/omicron/issues/7",
    "/repos/oxidecomputer/omicron/issues/comments/1",
    "/repos/oxidecomputer/omicron/pulls/comments/2",
    "/repos/oxidecomputer/omicron/pulls/7/reviews/3",
  ]
  expect([
    await client.getBodyHtml(repo, 7),
    await client.getBodyHtml(repo, 7, { event: "commented", id: 1 }),
    await client.getBodyHtml(repo, 7, { event: "review_comment", id: 2 }),
    await client.getBodyHtml(repo, 7, { event: "reviewed", id: 3 }),
  ]).toEqual(paths.map((p) => `<p>${p}</p>`))
  // A comment that is gone, and an event with no body of its own
  expect(await client.getBodyHtml(repo, 7, { event: "commented", id: 9 })).toBeNull()
  expect(await client.getBodyHtml(repo, 7, { event: "committed", id: 4 })).toBeNull()
  expect(sent).toEqual(
    [...paths, "/repos/oxidecomputer/omicron/issues/comments/9"].map(
      (p) => `${p} application/vnd.github.full+json Bearer ${OXIDE}`,
    ),
  )
})

describe("tokens", () => {
  test("writes use the notifications token, also for a thread in a repo with a read token", async () => {
    const { client, sent } = tokenClient(TOKENS)
    await client.getSubject("https://api.github.com/repos/oxidecomputer/omicron/issues/1")
    await client.write("done", "42")
    await client.write("unsubscribe", "42")
    expect(sent).toEqual([
      `GET /repos/oxidecomputer/omicron/issues/1 Bearer ${OXIDE}`,
      `DELETE /notifications/threads/42 Bearer ${NOTIFICATIONS}`,
      `PUT /notifications/threads/42/subscription Bearer ${NOTIFICATIONS}`,
    ])
  })

  test("checkToken refuses every read token on every request but a GET and the review-thread POST", () => {
    for (const token of TOKENS.read.values()) {
      expect(() => checkToken("GET", token, TOKENS)).not.toThrow()
      expect(() => checkToken("POST", token, TOKENS)).not.toThrow()
      for (const method of ["DELETE", "PUT", "PATCH", "get", "post", ""]) {
        expect(() => checkToken(method, token, TOKENS), method).toThrow(/read token/)
        try {
          checkToken(method, token, TOKENS)
        } catch (e) {
          for (const secret of SECRETS) expect(String(e)).not.toContain(secret)
        }
      }
    }
    expect(() => checkToken("PUT", NOTIFICATIONS, TOKENS)).not.toThrow()
    expect(() => checkToken("DELETE", "some-other-token", TOKENS)).toThrow(/read token/)
  })

  test("the notifications token never carries a POST to /graphql", async () => {
    expect(() => checkToken("POST", NOTIFICATIONS, TOKENS)).toThrow(/other than a read/)
    expect(() => checkToken("POST", "some-other-token", TOKENS)).toThrow(
      /other than a read/,
    )
    // A read token that is the notifications token too is refused
    const same: Tokens = { notifications: OXIDE, read: new Map([["oxidecomputer", OXIDE]]) }
    expect(() => checkToken("POST", OXIDE, same)).toThrow(/other than a read/)
    const { client, sent } = tokenClient(same)
    await expect(client.getResolvedThreads("oxidecomputer/omicron", 1)).rejects.toThrow()
    expect(sent).toEqual([])
  })

  test("GETs under /repos/{owner}/ use the owner's read token, others the notifications token", async () => {
    const { client, sent } = tokenClient(TOKENS, (url) =>
      url.includes("/notifications") ? new Response("[]") : new Response("{}"),
    )
    await client.getSubject("https://api.github.com/repos/OxideComputer/omicron/issues/1")
    await client.getSubject("https://api.github.com/repos/David-Crespo/sema/pulls/2")
    await client.getSubject("https://api.github.com/repos/rust-lang/rust/issues/3")
    await client.getSubject("https://api.github.com/repos/oxidecomputer-x/r/issues/4")
    await client.listInbox(null)
    expect(sent).toEqual([
      `GET /repos/OxideComputer/omicron/issues/1 Bearer ${OXIDE}`,
      `GET /repos/David-Crespo/sema/pulls/2 Bearer ${DAVID}`,
      `GET /repos/rust-lang/rust/issues/3 Bearer ${NOTIFICATIONS}`,
      `GET /repos/oxidecomputer-x/r/issues/4 Bearer ${NOTIFICATIONS}`,
      `GET /notifications?all=true&is_done=false&per_page=50 Bearer ${NOTIFICATIONS}`,
    ])
  })

  test("later pages of a repo listing keep the owner's read token", async () => {
    // GitHub's link to the next page has the repo's id, not its owner and name
    const next =
      "https://api.github.com/repositories/249571104/issues/1/timeline?per_page=100&page=2"
    const { client, sent } = tokenClient(TOKENS, (url) =>
      url.includes("page=2")
        ? new Response("[]")
        : new Response("[]", { headers: { link: `<${next}>; rel="next"` } }),
    )
    await client.getTimeline("oxidecomputer/omicron", 1)
    expect(sent).toEqual([
      `GET /repos/oxidecomputer/omicron/issues/1/timeline?per_page=100 Bearer ${OXIDE}`,
      `GET /repos/oxidecomputer/omicron/issues/1/timeline?per_page=100&page=2 Bearer ${OXIDE}`,
    ])
  })

  test("resolveTokens reads every SEMA_READ_TOKEN_{OWNER} with the suffix rule", async () => {
    const { tokens, summary } = await resolveTokens("simulate", ENV, noFetch)
    expect(tokens).toEqual(TOKENS)
    expect(summary).toBe(
      "SEMA_NOTIFICATIONS_TOKEN, read tokens for oxidecomputer, david-crespo",
    )
    for (const secret of SECRETS) expect(summary).not.toContain(secret)
  })

  test("simulate mode falls back to SEMA_GITHUB_TOKEN for every request, with a warning", async () => {
    const { tokens, summary } = await resolveTokens("simulate", FALLBACK_ENV, noFetch)
    expect(tokens).toEqual({ notifications: FALLBACK, read: new Map() })
    expect(summary).toMatch(/^warning: .*SEMA_GITHUB_TOKEN for every request/)
    for (const secret of [...SECRETS, FALLBACK]) expect(summary).not.toContain(secret)
  })

  test("live mode refuses to start without SEMA_NOTIFICATIONS_TOKEN", async () => {
    const error = await refusal(resolveTokens("live", FALLBACK_ENV, noFetch))
    expect(error).toMatch(/live mode requires SEMA_NOTIFICATIONS_TOKEN/)
    for (const secret of [...SECRETS, FALLBACK]) expect(error).not.toContain(secret)
  })

  test("live mode refuses a notifications token with any scopes but exactly notifications", async () => {
    for (const scopes of ["notifications, repo", "repo", "", null]) {
      const { fetchImpl, sent } = scopesFetch(scopes)
      const error = await refusal(resolveTokens("live", ENV, fetchImpl))
      expect(error, String(scopes)).toMatch(/Refusing live mode/)
      expect(error).toContain(scopes ? `scopes ${scopes}` : "no classic scopes")
      expect(error).toMatch(/write to repositories/)
      for (const secret of [...SECRETS, FALLBACK]) expect(error).not.toContain(secret)
      expect(sent).toEqual([`GET /user Bearer ${NOTIFICATIONS}`])
    }
  })

  test("live mode starts with a notifications token whose only scope is notifications", async () => {
    const { fetchImpl, sent } = scopesFetch("notifications")
    const { tokens, summary } = await resolveTokens("live", ENV, fetchImpl)
    expect(tokens).toEqual(TOKENS)
    for (const secret of SECRETS) expect(summary).not.toContain(secret)
    expect(sent).toEqual([`GET /user Bearer ${NOTIFICATIONS}`])
  })
})
