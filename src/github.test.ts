import { tmpdir } from "node:os"
import { describe, expect, test, vi } from "vitest"
import {
  checkRequest,
  checkToken,
  createGitHubClient,
  resolveTokens,
  type RateLimited,
  type Tokens,
} from "./github.ts"
import { Inbox } from "./inbox.ts"
import payloads from "./github-payloads.json" with { type: "json" }
import { createApp } from "./server.ts"
import { Store } from "./store.ts"
import { captureLog } from "./test-log.ts"
import type { ActionKind } from "./types.ts"

const ONE_TOKEN: Tokens = { notifications: "tok", fineGrained: new Map() }
/** Notifications token plus a fine-grained token for owner `o`. */
const O_TOKENS: Tokens = { notifications: "tok", fineGrained: new Map([["o", "o-tok"]]) }
const API = "https://api.github.com"
const GRAPHQL = `${API}/graphql`
const SHA = "0123456789abcdef0123456789abcdef01234567"
const OXIDE_MERGE = `${API}/repos/OxideComputer/omicron/pulls/7/merge`
const MERGE_BODY = JSON.stringify({ sha: SHA, merge_method: "squash" })

const NOTIFICATIONS = "ghp_notifications_secret"
const OXIDE = "github_pat_oxide_secret"
const DAVID = "github_pat_david_secret"
const TOKENS: Tokens = {
  notifications: NOTIFICATIONS,
  fineGrained: new Map([
    ["oxidecomputer", OXIDE],
    ["david-crespo", DAVID],
  ]),
}
const SECRETS = [NOTIFICATIONS, OXIDE, DAVID]
const FALLBACK = "fallback-secret"
const ENV = {
  SEMA_NOTIFICATIONS_TOKEN: ` ${NOTIFICATIONS} `,
  SEMA_FG_TOKEN_OXIDECOMPUTER: OXIDE,
  SEMA_FG_TOKEN_DAVID_CRESPO: ` ${DAVID}\n`,
  SEMA_FG_TOKEN_EMPTY: " ",
  SEMA_GITHUB_TOKEN: FALLBACK,
}
const FALLBACK_ENV = {
  SEMA_GITHUB_TOKEN: ` ${FALLBACK} `,
  SEMA_FG_TOKEN_OXIDECOMPUTER: OXIDE,
}

/** Builds the GraphQL review-thread request body for a PR owned by `owner`. */
async function reviewThreadsBody(owner: string) {
  const bodies: string[] = []
  const client = createGitHubClient(TOKENS, async (_input, init) => {
    bodies.push(String(init?.body))
    return Response.json({})
  })
  await client.getResolvedThreads(`${owner}/omicron`, 7).catch(() => {})
  return bodies[0]!
}

/** Captures the request bodies for enabling (by squash) and disabling auto-merge. */
async function autoMergeBodies() {
  const bodies: string[] = []
  const client = createGitHubClient(O_TOKENS, async (_input, init) => {
    bodies.push(String(init?.body))
    return Response.json({ data: {} })
  })
  await client.enableAutoMerge("o/r", "PR_kwDOAbc123", SHA, "squash")
  await client.disableAutoMerge("o/r", "PR_kwDOAbc123")
  return bodies as [string, string]
}

/** Builds a GitHub PR payload, defaulting to open and mergeable. */
const openPull = (fields: Record<string, unknown>) => ({
  node_id: "PR_kwDOAbc123",
  auto_merge: null,
  head: { sha: SHA },
  state: "open",
  draft: false,
  merged: false,
  mergeable: true,
  mergeable_state: "clean",
  ...fields,
})

/** Returns the rejection string, or `"started"` if the promise resolves. */
const refusal = (p: Promise<unknown>) => p.then(() => "started", String)

const noFetch: typeof fetch = async () => {
  throw new Error("unexpected request")
}

/** Each token belongs to account 1 unless the owner token has its own response. */
function scopesFetch(scopes: string | null, ownerResponse?: () => Response) {
  const sent: string[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const auth = new Headers(init?.headers).get("authorization")
    sent.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname} ${auth}`)
    if (auth !== `Bearer ${NOTIFICATIONS}`)
      return ownerResponse?.() ?? Response.json({ id: 1 })
    const headers = new Headers()
    if (scopes !== null) headers.set("x-oauth-scopes", scopes)
    return Response.json({ id: 1, login: "alice" }, { headers })
  }
  return { fetchImpl, sent }
}

/** Client that records each request's method, path, and Authorization header. */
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

/** Client that records each request and responds with `status` (default 204). */
function recordingClient(
  status = 204,
  headers: Record<string, string> = {},
  tokens = ONE_TOKEN,
) {
  const sent: { method: string; url: string; body: unknown; redirect: unknown }[] = []
  const client = createGitHubClient(tokens, async (input, init) => {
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
  test("listRuns returns completed runs with matching same-repo PR numbers", async () => {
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

  test("listInbox handles pagination, repo privacy flags, and 304 Not Modified", async () => {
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

  test("getPull sends If-None-Match, handles 304, and falls back to the issue endpoint on 422", async () => {
    const asked: [string, string | null][] = []
    const client = createGitHubClient(ONE_TOKEN, async (input, init) => {
      const { pathname } = new URL(String(input))
      const etag = new Headers(init?.headers).get("if-none-match")
      asked.push([pathname, etag])
      if (pathname.endsWith("/pulls/9")) return new Response("{}", { status: 422 })
      const issue = pathname.endsWith("/issues/9")
      const tag = issue ? '"i"' : '"p"'
      if (etag === tag) return new Response(null, { status: 304 })
      const merged = issue && { pull_request: { merged_at: "2026-11-20T10:00:00Z" } }
      const body = JSON.stringify({ state: "closed", ...merged })
      return new Response(body, { headers: { etag: tag } })
    })
    expect(await client.getPull("o/r", 7, null)).toEqual({
      subject: { state: "closed" },
      etag: '"p"',
    })
    expect(await client.getPull("o/r", 7, '"p"')).toBeNull()
    expect(await client.getPull("o/r", 9, null)).toMatchObject({
      subject: { state: "closed", merged: true },
      etag: '"i"',
    })
    expect(await client.getPull("o/r", 9, '"i"')).toBeNull()
    expect(asked).toEqual([
      ["/repos/o/r/pulls/7", null],
      ["/repos/o/r/pulls/7", '"p"'],
      ["/repos/o/r/pulls/9", null],
      ["/repos/o/r/issues/9", null],
      ["/repos/o/r/pulls/9", '"i"'],
      ["/repos/o/r/issues/9", '"i"'],
    ])
  })

  test("attaches rateLimit metadata on 429 and never leaks tokens into errors or logs", async () => {
    const secret = "ghp_super_secret_token_value"
    const log = captureLog()
    const client = createGitHubClient(
      { notifications: secret, fineGrained: new Map() },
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

    // Exercise Inbox and server together with fine-grained tokens when later requests return 401.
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
          headers: {
            host: "localhost",
            "content-type": "application/json",
            "sec-fetch-site": "same-origin",
          },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        })
      await request("/api/inbox")
      await inbox.idle()
      await request("/api/thread?id=1")
      await request("/api/act", { act: "done", thread: 1, arrived: 1 })
      await expect.poll(async () => (await inbox.view()).failures).toHaveLength(1)
    } finally {
      await inbox.close()
    }
    for (const line of [
      /^GET \/api\/inbox 200 \d+ms$/,
      /^sync \d+ms: 1 listed, 1 new$/,
      /^stderr: GitHub 401 GET reading a timeline: Unauthorized$/,
      /^POST \/api\/act 200 \d+ms$/,
      /^stderr: request done oxidecomputer\/omicron#5 failed: GitHub 401$/,
    ]) {
      expect(log).toContainEqual(expect.stringMatching(line))
    }
    for (const secret of [...SECRETS, "Bad credentials"])
      expect(log.join("\n")).not.toContain(secret)
  })

  describe("failed responses", () => {
    const SAML =
      "Resource protected by organization SAML enforcement. You must grant your Personal Access token access to this organization."

    /** Runs a failing `getTimeline` call with `res` and returns the error message and logs. */
    const fail = async (res: () => Response, tokens = TOKENS) => {
      const log = captureLog()
      const client = createGitHubClient(tokens, async () => res())
      const message = await client.getTimeline("oxidecomputer/omicron", 3211).then(
        () => "loaded",
        (e: Error) => e.message,
      )
      return { message, log }
    }

    test("keeps the message for the page and logs only the operation, status, and request ID", async () => {
      const body = JSON.stringify({
        message: SAML,
        documentation_url: "https://docs.github.com/articles/saml",
        status: "403",
      })
      const { message, log } = await fail(
        () =>
          new Response(body, {
            status: 403,
            headers: { "x-github-request-id": "AB12:CD34:EF56" },
          }),
      )
      expect(message).toBe(`GitHub 403: ${SAML}`)
      expect(log).toEqual([
        "stderr: GitHub 403 GET reading a timeline: Forbidden (request AB12:CD34:EF56)",
      ])
      for (const secret of SECRETS) expect([message, ...log].join()).not.toContain(secret)
    })

    test("falls back to status only when the error body is empty, non-JSON, or lacks a message", async () => {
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

    test("omits malformed bodies, private URLs, and invalid request IDs", async () => {
      const log = captureLog()
      const url = API + "/repos/acme/private/issues/1?token=private"
      const responses = [
        new Response("<html>private</html>", {
          status: 502,
          headers: { "x-github-request-id": "private".repeat(200) },
        }),
        new Response("private material instead of JSON"),
        Response.json({ body: "private", title: { private: true } }),
      ]
      const client = createGitHubClient(ONE_TOKEN, async () => responses.shift()!)
      await expect(client.getSubject(url)).rejects.toThrow("GitHub 502")
      await expect(client.getSubject(url)).rejects.toThrow("invalid JSON")
      await expect(client.getSubject(url)).rejects.toThrow()
      expect(log).toEqual([
        "stderr: GitHub 502 GET reading a subject: Bad Gateway",
        "stderr: GitHub 200 GET reading a subject: invalid JSON",
        "stderr: GitHub 200 GET reading a subject: unexpected response",
      ])
    })

    test("reports a connection that drops mid-response", async () => {
      const log = captureLog()
      const dropped = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"title": '))
          c.error(new TypeError("terminated"))
        },
      })
      const client = createGitHubClient(ONE_TOKEN, async () => new Response(dropped))
      await expect(client.getSubject(API + "/repos/acme/r/issues/1")).rejects.toThrow(
        "GitHub request failed: terminated",
      )
      expect(log).toEqual([])
    })

    test("omits partial GraphQL data, error messages, and malformed responses on a 200", async () => {
      const log = captureLog()
      const data = { repository: { name: "private repo" } }
      const errors = [{ message: "private detail" }]
      const responses = [
        Response.json({ data }),
        Response.json({ data, errors }),
        new Response("private text"),
      ]
      const client = createGitHubClient(TOKENS, async () => responses.shift()!)
      await expect(client.getResolvedThreads("oxidecomputer/r", 1)).rejects.toThrow(
        "GitHub reading review threads",
      )
      await expect(client.disableAutoMerge("oxidecomputer/r", "PR_1")).rejects.toThrow(
        "private detail",
      )
      await expect(client.disableAutoMerge("oxidecomputer/r", "PR_1")).rejects.toThrow()
      expect(log).toEqual([
        "stderr: GitHub 200 POST reading review threads: unexpected GraphQL response",
        "stderr: GitHub 200 POST disabling auto-merge: GraphQL error",
        "stderr: GitHub 200 POST disabling auto-merge: unexpected GraphQL response",
      ])
    })

    test("truncates long error messages", async () => {
      const long = "word ".repeat(100)
      const body = JSON.stringify({ message: long })
      const { message } = await fail(() => new Response(body, { status: 403 }))
      expect(message).toBe(`GitHub 403: ${long.slice(0, 200)}…`)
    })

    test("includes the operation name for listings and status/message for writes", async () => {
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
        "stderr: GitHub 401 GET listing notifications: Unauthorized",
        "stderr: GitHub 502 DELETE marking done: Bad Gateway",
      ])
    })
  })

  test("parses retry-after and x-ratelimit-reset headers on rate-limited listings", async () => {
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

  test("sets retryAfterMs to null when a throttle lacks a usable retry header", async () => {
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

  test("rejects non-ISO timestamps in listings and timelines", async () => {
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

  // github-payloads.json holds sanitized real GitHub responses, exercising extra
  // fields that hand-written test fixtures omit.
  test("parses a recorded timeline across event types", async () => {
    const client = createGitHubClient(ONE_TOKEN, async () =>
      Response.json(payloads.timeline),
    )
    const events = await client.getTimeline("acme/core", 7)
    expect(events.map((e) => [e.event, e.who, e.at])).toEqual([
      ["committed", "Bob Example", "2025-07-07T21:57:54.000Z"],
      ["reviewed", "alice", "2025-07-09T16:13:27.000Z"],
      ["commented", "alice", "2025-07-09T16:22:48.000Z"],
      ["ready_for_review", "bob", "2025-07-09T20:13:03.000Z"],
      ["renamed", "alice", "2025-09-18T04:51:16.000Z"],
      ["head_ref_force_pushed", "alice", "2025-09-18T04:57:36.000Z"],
      ["review_requested", "alice", "2025-09-18T13:50:19.000Z"],
      ["auto_squash_enabled", "alice", "2025-09-19T20:36:22.000Z"],
      ["merged", "alice", "2025-07-18T02:45:44.000Z"],
      ["closed", "alice", "2025-07-18T02:45:44.000Z"],
    ])
    expect(events[0]).toMatchObject({
      parents: ["3da27b7e41d489f748c1085ffead568ee04594eb"],
    })
    expect(events[5]!.sha).toBe("2c6de5dcf99030a8e37bc62cfb55ca7057551c07")
    const [commit, review, comment] = events
    expect(commit).toMatchObject({
      sha: "47984cf325e1e998c312a3a04297f6cbc246c69f",
      body: "Some text",
    })
    expect(review).toMatchObject({ id: 3002194741, state: "commented", body: null })
    expect(comment).toMatchObject({
      id: 3053272801,
      body: "Some text",
      url: "https://github.com/acme/core/pull/7#issuecomment-3053272801",
    })
    expect(events[4]?.rename).toEqual({ from: "Old title", to: "New title" })
    expect(events[6]?.requested).toBe("bob")
  })

  test("parses recorded review comments, including outdated lines", async () => {
    const client = createGitHubClient(ONE_TOKEN, async () =>
      Response.json(payloads.reviewComments),
    )
    const comments = await client.getReviewComments("acme/core", 7)
    expect(comments.map((c) => [c.id, c.who, c.line, c.reviewId, c.inReplyTo])).toEqual([
      [2195432178, "alice", 480, 3002194741, undefined],
      [2195580277, "bob", 480, 3002411607, 2195432178],
      // Outdated comment: moved from line 495 to 492.
      [2198736753, "alice", 492, 3007362465, undefined],
    ])
    expect(comments[0]).toMatchObject({
      event: "review_comment",
      at: "2025-07-09T16:13:27.000Z",
      path: "src/a.ts",
      diffHunk: "+two\n+three\n+four\n+five",
    })
  })

  test("parses a recorded merged pull request", async () => {
    const client = createGitHubClient(ONE_TOKEN, async () => Response.json(payloads.pull))
    expect(await client.getSubject(`${API}/repos/acme/core/pulls/7`)).toMatchObject({
      state: "closed",
      merged: true,
      draft: false,
      user: { login: "bob" },
      head: { sha: payloads.pull.head.sha },
      changed_files: payloads.pull.changed_files,
    })
  })

  describe("getPushes", () => {
    const head = { ref: "fix#1", repo: { full_name: "bob/core" } }

    test("reads a recorded activity list from the head repo, oldest first", async () => {
      const { client, sent } = tokenClient(ONE_TOKEN, (url) =>
        Response.json(url.includes("/pulls/") ? { head } : payloads.activity),
      )
      const pushes = (await client.getPushes("acme/core", 7))!
      expect(pushes.map((p) => [p.who, p.at, p.forced])).toEqual([
        ["bob", "2026-12-07T23:46:12.000Z", false],
        ["bob", "2026-12-08T00:08:18.000Z", false],
        ["bob", "2026-12-08T02:28:30.000Z", true],
        ["bob", "2026-12-11T17:44:54.000Z", true],
        // Deleting the branch
        ["bob", "2026-12-11T19:05:06.000Z", false],
      ])
      // Each push starts where the one before it ended.
      expect(pushes.slice(1).map((p) => p.before)).toEqual(
        pushes.slice(0, -1).map((p) => p.after),
      )
      expect(sent.map((s) => s.split(" ").slice(0, 2).join(" "))).toEqual([
        "GET /repos/acme/core/pulls/7",
        "GET /repos/bob/core/activity?ref=refs%2Fheads%2Ffix%231&per_page=100",
      ])
    })

    test("returns null for a deleted fork without asking for its pushes", async () => {
      const { client, sent } = tokenClient(ONE_TOKEN, () =>
        Response.json({ head: { ref: "fix", repo: null } }),
      )
      expect(await client.getPushes("acme/core", 7)).toBeNull()
      expect(sent).toHaveLength(1)
    })

    test("rejects refused and malformed responses without logging their contents", async () => {
      const log = captureLog()
      const [push] = payloads.activity
      const answers = [
        Response.json({ message: "private" }, { status: 403 }),
        Response.json([{ ...push, timestamp: "private" }]),
        Response.json([{ ...push, after: undefined }]),
        new Response("private"),
      ]
      const { client } = tokenClient(ONE_TOKEN, (url) =>
        url.includes("/pulls/") ? Response.json({ head }) : answers.shift()!,
      )
      while (answers.length)
        await expect(client.getPushes("acme/core", 7)).rejects.toThrow()
      const operation = "GET listing the pushes to a pull request"
      expect(log).toEqual([
        `stderr: GitHub 403 ${operation}: Forbidden`,
        `stderr: GitHub 200 ${operation}: unexpected response`,
        `stderr: GitHub 200 ${operation}: unexpected response`,
        `stderr: GitHub 200 ${operation}: invalid JSON`,
      ])
    })
  })

  test("preserves reviewId and inReplyTo on review comments", async () => {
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

  test("getReactors paginates reactions and groups users in standard reaction order", async () => {
    const reaction = (content: string, login: string | null) => ({
      id: 1,
      content,
      user: login && { login },
      created_at: "2026-11-20T10:00:00Z",
    })
    const pages = [
      [reaction("heart", "bob"), reaction("+1", "carol"), reaction("heart", null)],
      [reaction("+1", "dave"), reaction("unknown", "erin")],
    ]
    const urls: string[] = []
    const client = createGitHubClient(ONE_TOKEN, async (input) => {
      const url = new URL(String(input))
      urls.push(`${url.pathname}${url.search}`)
      const page = Number(url.searchParams.get("page") ?? 1)
      const next = `<https://api.github.com/repositories/1/issues/comments/5/reactions?page=${page + 1}>; rel="next"`
      if (url.pathname.includes("/pulls/")) return Response.json([])
      return Response.json(pages[page - 1], {
        headers: page < pages.length ? { link: next } : {},
      })
    })
    // Deleted accounts map to "ghost"; unknown reaction types are ignored.
    expect(await client.getReactors("acme/core", { event: "commented", id: 5 })).toEqual({
      "+1": ["carol", "dave"],
      heart: ["bob", "ghost"],
    })
    expect(
      await client.getReactors("acme/core", { event: "review_comment", id: 6 }),
    ).toEqual({})
    expect(urls).toEqual([
      "/repos/acme/core/issues/comments/5/reactions?per_page=100",
      "/repos/acme/core/issues/comments/5/reactions?per_page=100&page=2",
      "/repos/acme/core/pulls/comments/6/reactions?per_page=100",
    ])
  })

  test("keeps non-zero reaction counts on comments and omits empty reaction objects", async () => {
    const reactions = (counts: Record<string, number>) => ({
      url: "https://api.github.com/repos/acme/core/issues/comments/1/reactions",
      total_count: Object.values(counts).reduce((a, b) => a + b, 0),
      ...Object.fromEntries(
        ["+1", "-1", "laugh", "hooray", "confused", "heart", "rocket", "eyes"].map((r) => [
          r,
          counts[r] ?? 0,
        ]),
      ),
    })
    const client = createGitHubClient(ONE_TOKEN, async (input) =>
      Response.json(
        String(input).includes("/timeline")
          ? [
              { event: "commented", id: 1, reactions: reactions({ heart: 1, "+1": 2 }) },
              { event: "commented", id: 2, reactions: reactions({}) },
              { event: "reviewed", id: 3 },
            ]
          : [{ id: 4, path: "a.ts", reactions: reactions({ eyes: 1 }) }],
      ),
    )
    const timeline = await client.getTimeline("acme/core", 7)
    const inline = await client.getReviewComments("acme/core", 7)
    expect([...timeline, ...inline].map((e) => e.reactions)).toEqual([
      { "+1": 2, heart: 1 },
      undefined,
      undefined,
      { eyes: 1 },
    ])
  })

  test("getResolvedThreads paginates resolved thread comment IDs with the owner's fine-grained token", async () => {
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

  test("getResolvedThreads skips requests without a fine-grained token and throws on GraphQL errors", async () => {
    const { client, sent } = tokenClient(TOKENS)
    expect(await client.getResolvedThreads("rust-lang/rust", 1)).toBeNull()
    const fallback = tokenClient({ notifications: FALLBACK, fineGrained: new Map() })
    expect(await fallback.client.getResolvedThreads("oxidecomputer/omicron", 1)).toBeNull()
    expect([...sent, ...fallback.sent]).toEqual([])

    captureLog()
    const answer = (res: Response) => createGitHubClient(TOKENS, async () => res)
    const notFound = { data: { repository: null }, errors: [{ type: "NOT_FOUND" }] }
    await expect(
      answer(Response.json(notFound)).getResolvedThreads("oxidecomputer/r", 1),
    ).rejects.toThrow(/^GitHub reading review threads$/)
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

  test("getFiles paginates changed files and returns null at the 3000-file limit or on 422", async () => {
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
    // Patches are omitted; copied files are normalized to "added".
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

  test.each(["done", "unsubscribe"] as const)(
    "attaches rateLimit metadata on throttled %s writes but not on other errors",
    async (op) => {
      captureLog()
      const reset = Math.ceil(Date.now() / 1000) + 600
      const refused = (status: number, message: string, headers = {}) =>
        createGitHubClient(ONE_TOKEN, async () =>
          Response.json({ message }, { status, headers }),
        )
          .write(op, "1")
          .then(
            () => "sent",
            (e: Partial<RateLimited>) => e.rateLimit,
          )
      const primary = await refused(403, "API rate limit exceeded", {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": `${reset}`,
      })
      expect(primary).toEqual({ retryAfterMs: expect.closeTo(600_000, -4) })
      const secondary = "You have exceeded a secondary rate limit"
      expect(await refused(403, secondary, { "retry-after": "60" })).toEqual({
        retryAfterMs: 60_000,
      })
      expect(await refused(403, secondary)).toEqual({ retryAfterMs: null })
      expect(await refused(429, "slow down", { "retry-after": "7" })).toEqual({
        retryAfterMs: 7000,
      })
      expect(await refused(403, "Resource not accessible")).toBeUndefined()
      expect(await refused(502, "Bad gateway", { "retry-after": "7" })).toBeUndefined()
    },
  )

  test("write rejects non-digit thread IDs and unknown operations", async () => {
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

  test("fails on redirects during writes without following them", async () => {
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

  test("checkRequest allows only the exact review-thread GraphQL query", async () => {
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

  test("checkRequest allows only exact PR merge PUT requests", () => {
    const merge = `${API}/repos/o/r/pulls/7/merge`
    const ok = [
      MERGE_BODY,
      JSON.stringify({ sha: SHA, merge_method: "merge" }),
      JSON.stringify({ sha: SHA, merge_method: "rebase" }),
      JSON.stringify({ sha: "a".repeat(64), merge_method: "squash" }),
    ]
    for (const body of ok)
      expect(() => checkRequest("PUT", merge, body), body).not.toThrow()
    expect(() => checkRequest("PUT", OXIDE_MERGE, MERGE_BODY)).not.toThrow()

    const body = (fields: Record<string, unknown>) =>
      JSON.stringify({ sha: SHA, merge_method: "squash", ...fields })
    const badBodies = [
      undefined,
      "",
      "{}",
      `${MERGE_BODY} `,
      MERGE_BODY.replace("{", "{ "),
      JSON.stringify({ merge_method: "squash", sha: SHA }),
      JSON.stringify({ sha: SHA }),
      JSON.stringify({ merge_method: "squash" }),
      body({ commit_title: "x" }),
      body({ commit_message: "x" }),
      body({ merge_method: "fast-forward" }),
      body({ merge_method: "Squash" }),
      body({ sha: SHA.toUpperCase() }),
      body({ sha: SHA.slice(0, 7) }),
      body({ sha: `${SHA}0` }),
      body({ sha: "main" }),
      body({ sha: null }),
      MERGE_BODY.replace('{"sha":', '{"sha":"main","sha":'),
      JSON.stringify([JSON.parse(MERGE_BODY)]),
    ]
    for (const b of badBodies) {
      expect(() => checkRequest("PUT", merge, b), String(b)).toThrow()
    }
    for (const [method, url] of [
      ["PUT", `${merge}/`],
      ["PUT", `${merge}?merge_method=merge`],
      ["PUT", `${merge}?`],
      ["PUT", `${merge}#`],
      ["PUT", `${API}/repos/o/r/pulls/7`],
      ["PUT", `${API}/repos/o/r/pulls/x/merge`],
      ["PUT", `${API}/repos/o/r/issues/7/merge`],
      ["PUT", `${API}/repos/o/pulls/7/merge`],
      ["PUT", `${API}/repos/o/r/x/pulls/7/merge`],
      ["PUT", `${API}/repos/o/r/merges`],
      ["PUT", `${API}/repos/o/r/pulls/7/../../../git/refs/heads/main`],
      ["PUT", `${API}/repos/o/r/pulls/%37/merge`],
      ["PUT", "https://evil.example/repos/o/r/pulls/7/merge"],
      ["POST", merge],
      ["PATCH", merge],
      ["DELETE", merge],
      ["put", merge],
    ] as const) {
      expect(() => checkRequest(method, url, MERGE_BODY), `${method} ${url}`).toThrow()
    }
  })

  describe("getMergeInfo", () => {
    /** Client that returns successive PR payloads from `pulls` (repeating the last) alongside `repo`. */
    function mergeClient(pulls: Record<string, unknown>[], repo: Record<string, unknown>) {
      const paths: string[] = []
      const client = createGitHubClient(ONE_TOKEN, async (input) => {
        const { pathname } = new URL(String(input))
        paths.push(pathname)
        const pulled = paths.filter((p) => p.includes("/pulls/")).length
        return Response.json(
          pathname.includes("/pulls/") ? pulls[Math.min(pulled, pulls.length) - 1] : repo,
        )
      })
      return { client, paths }
    }
    const ALL = {
      allow_squash_merge: true,
      allow_merge_commit: true,
      allow_rebase_merge: true,
    }

    test("maps PR mergeability state, auto-merge info, and allowed repo methods", async () => {
      const cases: [Record<string, unknown>, string][] = [
        [{}, "clean"],
        [{ mergeable_state: "has_hooks" }, "clean"],
        [{ mergeable_state: "unstable" }, "unstable"],
        [{ mergeable_state: "blocked" }, "blocked"],
        [{ mergeable_state: "behind" }, "behind"],
        [{ mergeable: false, mergeable_state: "dirty" }, "dirty"],
        [{ mergeable_state: "draft" }, "draft"],
        [{ draft: true, mergeable_state: "clean" }, "draft"],
        [{ mergeable_state: "something_new" }, "unknown"],
        [{ state: "closed", mergeable: null, mergeable_state: "unknown" }, "closed"],
        [{ state: "closed", merged: true, mergeable: null }, "merged"],
      ]
      for (const [fields, state] of cases) {
        const { client } = mergeClient([openPull(fields)], ALL)
        expect(await client.getMergeInfo("o/r", 7), JSON.stringify(fields)).toEqual({
          headSha: SHA,
          state,
          methods: ["squash", "merge", "rebase"],
          nodeId: "PR_kwDOAbc123",
          autoMerge: null,
          autoMergeAllowed: true,
        })
      }
      const auto = async (pull: Record<string, unknown>, repo: Record<string, unknown>) => {
        const info = await mergeClient([openPull(pull)], repo).client.getMergeInfo("o/r", 7)
        return [info.autoMerge, info.autoMergeAllowed]
      }
      const enabled = {
        auto_merge: { merge_method: "rebase", enabled_by: { login: "me" } },
      }
      expect(await auto(enabled, { ...ALL, allow_auto_merge: true })).toEqual([
        "rebase",
        true,
      ])
      expect(await auto({}, { ...ALL, allow_auto_merge: false })).toEqual([null, false])
      // GitHub omits allow_auto_merge for tokens without push access.
      expect(await auto({}, ALL)).toEqual([null, true])
      const methods = async (repo: Record<string, unknown>) =>
        (await mergeClient([openPull({})], repo).client.getMergeInfo("o/r", 7)).methods
      expect(await methods({ ...ALL, allow_squash_merge: false })).toEqual([
        "merge",
        "rebase",
      ])
      expect(
        await methods({ ...ALL, allow_merge_commit: false, allow_rebase_merge: false }),
      ).toEqual(["squash"])
      // GitHub omits merge method flags for tokens without push access.
      expect(await methods({})).toEqual(["squash", "merge", "rebase"])
      expect(
        await methods({
          allow_squash_merge: null,
          allow_merge_commit: null,
          allow_rebase_merge: null,
        }),
      ).toEqual(["squash", "merge", "rebase"])
    })

    test("retries while mergeability is unknown, up to a limit", async () => {
      vi.useFakeTimers()
      try {
        const unknown = openPull({ mergeable: null, mergeable_state: "unknown" })
        const known = openPull({ mergeable: true, mergeable_state: "blocked" })
        const later = mergeClient([unknown, unknown, known], ALL)
        const info = later.client.getMergeInfo("o/r", 7)
        await vi.advanceTimersByTimeAsync(999)
        expect(later.paths.filter((p) => p.includes("/pulls/"))).toHaveLength(1)
        await vi.advanceTimersByTimeAsync(5000)
        expect((await info).state).toBe("blocked")
        expect(later.paths).toEqual([
          "/repos/o/r/pulls/7",
          "/repos/o/r",
          "/repos/o/r/pulls/7",
          "/repos/o/r/pulls/7",
        ])

        const never = mergeClient([unknown], ALL)
        const unsure = never.client.getMergeInfo("o/r", 7)
        await vi.advanceTimersByTimeAsync(10_000)
        expect((await unsure).state).toBe("unknown")
        expect(never.paths.filter((p) => p.includes("/pulls/"))).toHaveLength(4)

        // Closed and draft PRs do not retry.
        for (const fields of [{ state: "closed" }, { draft: true }]) {
          const c = mergeClient([{ ...unknown, ...fields }], ALL)
          expect((await c.client.getMergeInfo("o/r", 7)).state).toBe(
            fields.draft ? "draft" : "closed",
          )
          expect(c.paths.filter((p) => p.includes("/pulls/"))).toHaveLength(1)
        }
      } finally {
        vi.useRealTimers()
      }
    })

    test("stops retrying PR reads once the repo request fails", async () => {
      vi.useFakeTimers()
      captureLog()
      try {
        const paths: string[] = []
        const client = createGitHubClient(ONE_TOKEN, async (input) => {
          const { pathname } = new URL(String(input))
          paths.push(pathname)
          return pathname.includes("/pulls/")
            ? Response.json(openPull({ mergeable: null, mergeable_state: "unknown" }))
            : Response.json({ message: "Bad gateway" }, { status: 502 })
        })
        const info = client.getMergeInfo("o/r", 7)
        const failed = expect(info).rejects.toThrow(/^GitHub 502 reading the repository/)
        await vi.advanceTimersByTimeAsync(10_000)
        await failed
        expect(paths).toEqual(["/repos/o/r/pulls/7", "/repos/o/r"])
      } finally {
        vi.useRealTimers()
      }
    })

    test("fails with GitHub's status and message", async () => {
      captureLog()
      const client = createGitHubClient(ONE_TOKEN, async () =>
        Response.json(
          { message: "Resource not accessible by personal access token" },
          { status: 403 },
        ),
      )
      await expect(client.getMergeInfo("o/r", 7)).rejects.toThrow(
        /^GitHub 403 reading the (pull request|repository) to merge: Resource not accessible by personal access token$/,
      )
    })
  })

  test("listFiles, getBlob, and getMergeBase each issue a single GET", async () => {
    const urls: string[] = []
    const client = createGitHubClient(ONE_TOKEN, async (input) => {
      const url = String(input)
      urls.push(url.slice(API.length))
      return url.includes("/contents/")
        ? Response.json([{ name: "a.json", sha: SHA, type: "file" }])
        : url.includes("/compare/")
          ? Response.json({ merge_base_commit: { sha: SHA }, commits: [] })
          : new Response("12345")
    })
    expect(await client.listFiles("o/r", "x/y", "abc")).toEqual(new Map([["a.json", SHA]]))
    expect((await client.getBlob("o/r", SHA, 5)).toString()).toBe("12345")
    expect(await client.getMergeBase("o/r", "abc", "def")).toBe(SHA)
    expect(urls).toEqual([
      "/repos/o/r/contents/x/y?ref=abc",
      `/repos/o/r/git/blobs/${SHA}`,
      "/repos/o/r/compare/abc...def?per_page=1&page=2",
    ])
    await expect(client.getBlob("o/r", SHA, 4)).rejects.toThrow("over 4 bytes")
  })

  test("getRepoMerge reads allowed merge methods and auto-merge setting in one GET", async () => {
    const paths: string[] = []
    const client = createGitHubClient(ONE_TOKEN, async (input) => {
      paths.push(new URL(String(input)).pathname)
      return Response.json({ allow_squash_merge: false, allow_auto_merge: false })
    })
    expect(await client.getRepoMerge("o/r")).toEqual({
      methods: ["merge", "rebase"],
      autoMergeAllowed: false,
    })
    expect(paths).toEqual(["/repos/o/r"])
  })

  test("getAutoMerge reads node ID and auto-merge state in one GET even when mergeability is unknown", async () => {
    const paths: string[] = []
    const pull = (fields: Record<string, unknown>) =>
      createGitHubClient(ONE_TOKEN, async (input) => {
        paths.push(new URL(String(input)).pathname)
        return Response.json(openPull({ mergeable: null, ...fields }))
      })
    expect(await pull({}).getAutoMerge("o/r", 7)).toEqual({
      nodeId: "PR_kwDOAbc123",
      autoMerge: null,
    })
    const enabled = { auto_merge: { merge_method: "squash" } }
    expect(await pull(enabled).getAutoMerge("o/r", 7)).toEqual({
      nodeId: "PR_kwDOAbc123",
      autoMerge: "squash",
    })
    expect(paths).toEqual(["/repos/o/r/pulls/7", "/repos/o/r/pulls/7"])
  })

  test("merge sends only sha and merge_method without following redirects", async () => {
    const { client, sent } = recordingClient(200, {}, O_TOKENS)
    await client.merge("o/r", 7, SHA, "rebase")
    expect(sent).toEqual([
      {
        method: "PUT",
        url: `${API}/repos/o/r/pulls/7/merge`,
        body: JSON.stringify({ sha: SHA, merge_method: "rebase" }),
        redirect: "manual",
      },
    ])
    // Rejects invalid arguments before sending.
    await expect(client.merge("o/r", 7, "main", "merge")).rejects.toThrow(/Refusing/)
    await expect(client.merge("o/r/x", 7, SHA, "merge")).rejects.toThrow(/Refusing/)
    expect(sent).toHaveLength(1)
  })

  test("merge surfaces GitHub's status and message and attaches rateLimit only on throttles", async () => {
    captureLog()
    const refuse = (status: number, message: string, headers = {}) =>
      createGitHubClient(O_TOKENS, async () =>
        Response.json({ message }, { status, headers }),
      ).merge("o/r", 7, SHA, "squash")
    await expect(refuse(405, "Pull Request is not mergeable")).rejects.toThrow(
      /^GitHub 405 merging: Pull Request is not mergeable$/,
    )
    await expect(
      refuse(409, "Head branch was modified. Review and try the merge again."),
    ).rejects.toThrow(/^GitHub 409 merging: Head branch was modified/)
    const notAllowed = await refuse(403, "Resource not accessible by personal access token")
      .then(() => null)
      .catch((e: unknown) => e)
    expect(notAllowed).toMatchObject({
      message: expect.stringMatching(/^GitHub 403 merging/),
    })
    expect(notAllowed).not.toHaveProperty("rateLimit")
    await expect(refuse(404, "Not Found")).rejects.toThrow(
      /^GitHub 404 merging: Not Found$/,
    )
    await expect(refuse(429, "slow down", { "retry-after": "7" })).rejects.toMatchObject({
      rateLimit: { retryAfterMs: 7000 },
    })
    const server = await refuse(502, "Bad gateway", { "retry-after": "7" })
      .then(() => null)
      .catch((e: unknown) => e)
    expect(server).not.toHaveProperty("rateLimit")
  })

  describe("auto-merge", () => {
    test("checkRequest allows only the exact enable and disable auto-merge mutations", async () => {
      const [enable, disable] = await autoMergeBodies()
      expect(() => checkRequest("POST", GRAPHQL, enable)).not.toThrow()
      expect(() => checkRequest("POST", GRAPHQL, disable)).not.toThrow()
      const e = JSON.parse(enable) as { query: string; variables: Record<string, unknown> }
      const d = JSON.parse(disable) as { query: string; variables: Record<string, unknown> }
      const near = [
        // Wrong key order, extra whitespace, or unexpected fields
        JSON.stringify({ variables: e.variables, query: e.query }),
        `${enable} `,
        JSON.stringify({ ...e, variables: { ...e.variables, owner: "o" } }),
        JSON.stringify({ ...d, variables: { ...d.variables, includeStack: true } }),
        JSON.stringify({ ...e, operationName: "x" }),
        // Missing or mistyped variables
        JSON.stringify({ ...e, variables: { ...e.variables, expectedHeadOid: undefined } }),
        JSON.stringify({ ...e, variables: { ...e.variables, mergeMethod: "squash" } }),
        JSON.stringify({ ...e, variables: { ...e.variables, mergeMethod: "MERGE_QUEUE" } }),
        JSON.stringify({ ...e, variables: { ...e.variables, expectedHeadOid: "main" } }),
        JSON.stringify({ ...d, variables: { pullRequestId: "PR_1 } x" } }),
        JSON.stringify({ ...d, variables: { pullRequestId: 7 } }),
        // Mismatched query/variables or disallowed mutations
        JSON.stringify({ query: d.query, variables: e.variables }),
        JSON.stringify({ ...d, query: d.query.replace("disable", "enable") }),
        JSON.stringify({ ...d, query: `${d.query} ` }),
        JSON.stringify({
          query:
            "mutation($id: ID!) { mergePullRequest(input: {pullRequestId: $id}) { clientMutationId } }",
          variables: { id: "PR_1" },
        }),
      ]
      for (const body of near) {
        expect(() => checkRequest("POST", GRAPHQL, body), body).toThrow(/Refusing/)
      }
      for (const [method, url] of [
        ["PUT", GRAPHQL],
        ["post", GRAPHQL],
        ["POST", `${GRAPHQL}?x=1`],
        ["POST", `${GRAPHQL}/`],
        ["POST", `${API}/repos/o/r/pulls/7/merge`],
      ] as const) {
        expect(() => checkRequest(method, url, enable), `${method} ${url}`).toThrow()
      }
    })

    test("enableAutoMerge and disableAutoMerge send the expected variables with the owner's fine-grained token", async () => {
      const { client, sent } = tokenClient(TOKENS, () => Response.json({ data: {} }))
      const bodies: unknown[] = []
      const recording = createGitHubClient(TOKENS, async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)).variables)
        expect(init).not.toHaveProperty("owner")
        expect(init?.redirect).toBe("manual")
        return Response.json({ data: {} })
      })
      await client.enableAutoMerge("OxideComputer/omicron", "PR_1", SHA, "rebase")
      await client.disableAutoMerge("David-Crespo/sema", "PR_2")
      expect(sent).toEqual([
        `POST /graphql Bearer ${OXIDE}`,
        `POST /graphql Bearer ${DAVID}`,
      ])
      await recording.enableAutoMerge("oxidecomputer/omicron", "PR_1", SHA, "squash")
      await recording.disableAutoMerge("oxidecomputer/omicron", "PR_1")
      expect(bodies).toEqual([
        { pullRequestId: "PR_1", mergeMethod: "SQUASH", expectedHeadOid: SHA },
        { pullRequestId: "PR_1" },
      ])
      // Rejects repos without a fine-grained token.
      await expect(
        client.enableAutoMerge("rust-lang/rust", "PR_3", SHA, "merge"),
      ).rejects.toThrow(/Refusing a token other than a fine-grained token/)
      await expect(client.disableAutoMerge("rust-lang/rust", "PR_3")).rejects.toThrow(
        /Refusing a token other than a fine-grained token/,
      )
      expect(sent).toHaveLength(2)
    })

    test("surfaces HTTP and GraphQL errors and attaches rateLimit on RATE_LIMITED responses", async () => {
      captureLog()
      const answer = (res: Response) => createGitHubClient(O_TOKENS, async () => res)
      const enable = (res: Response) =>
        answer(res).enableAutoMerge("o/r", "PR_1", SHA, "squash")
      const clean = {
        data: { enablePullRequestAutoMerge: null },
        errors: [
          {
            type: "UNPROCESSABLE",
            message: "Pull request Pull request is in clean status",
          },
        ],
      }
      await expect(enable(Response.json(clean))).rejects.toThrow(
        /^GitHub enabling auto-merge: Pull request Pull request is in clean status$/,
      )
      const two = { errors: [{ message: "One" }, { message: "two" }] }
      await expect(
        answer(Response.json(two)).disableAutoMerge("o/r", "PR_1"),
      ).rejects.toThrow(/^GitHub disabling auto-merge: One; two$/)
      await expect(enable(Response.json({ data: null }))).rejects.toThrow(
        /^GitHub enabling auto-merge$/,
      )
      await expect(enable(new Response("not json"))).rejects.toThrow(
        /^GitHub enabling auto-merge$/,
      )
      const denied = await enable(
        Response.json({ message: "Bad credentials" }, { status: 401 }),
      )
        .then(() => null)
        .catch((e: unknown) => e)
      expect(denied).toMatchObject({
        message: "GitHub 401 enabling auto-merge: Bad credentials",
      })
      expect(denied).not.toHaveProperty("rateLimit")
      const limited = {
        errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
      }
      await expect(enable(Response.json(limited))).rejects.toMatchObject({
        message: "GitHub enabling auto-merge: API rate limit exceeded",
        rateLimit: { retryAfterMs: null },
      })
    })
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

test("getSubject falls back to the issue endpoint when a PR returns 422", async () => {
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

test("getComment returns the comment body or null on 404", async () => {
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

test("getBodyHtml fetches rendered HTML for issues, comments, review comments, and reviews with the owner's token", async () => {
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
  // Missing comments and bodyless events return null.
  expect(await client.getBodyHtml(repo, 7, { event: "commented", id: 9 })).toBeNull()
  expect(await client.getBodyHtml(repo, 7, { event: "committed", id: 4 })).toBeNull()
  expect(sent).toEqual(
    [...paths, "/repos/oxidecomputer/omicron/issues/comments/9"].map(
      (p) => `${p} application/vnd.github.full+json Bearer ${OXIDE}`,
    ),
  )
})

describe("tokens", () => {
  test("notification writes always use the notifications token even when a fine-grained token exists", async () => {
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

  test("checkToken limits fine-grained tokens to GETs and owner-matched review-thread queries or merges", async () => {
    const query = await reviewThreadsBody("oxidecomputer")
    const done = `${API}/notifications/threads/1`
    const subscription = `${done}/subscription`
    for (const token of TOKENS.fineGrained.values()) {
      expect(() => checkToken("GET", `${API}/user`, undefined, token, TOKENS)).not.toThrow()
      const refused: [string, string, string | undefined][] = [
        ["DELETE", done, undefined],
        ["PUT", subscription, '{"ignored":true}'],
        ["PATCH", done, undefined],
        ["get", `${API}/user`, undefined],
        ["post", GRAPHQL, query],
        ["", done, undefined],
      ]
      for (const [method, url, body] of refused) {
        const check = () => checkToken(method, url, body, token, TOKENS)
        expect(check, method).toThrow(/other than the notifications token/)
        try {
          check()
        } catch (e) {
          for (const secret of SECRETS) expect(String(e)).not.toContain(secret)
        }
      }
    }
    expect(() => checkToken("POST", GRAPHQL, query, OXIDE, TOKENS)).not.toThrow()
    expect(() => checkToken("PUT", OXIDE_MERGE, MERGE_BODY, OXIDE, TOKENS)).not.toThrow()
    // Another owner's fine-grained token
    expect(() => checkToken("POST", GRAPHQL, query, DAVID, TOKENS)).toThrow(
      /other than oxidecomputer's fine-grained token/,
    )
    expect(() => checkToken("PUT", OXIDE_MERGE, MERGE_BODY, DAVID, TOKENS)).toThrow(
      /other than oxidecomputer's fine-grained token/,
    )
    expect(() => checkToken("DELETE", done, undefined, NOTIFICATIONS, TOKENS)).not.toThrow()
    expect(() =>
      checkToken("PUT", subscription, '{"ignored":true}', NOTIFICATIONS, TOKENS),
    ).not.toThrow()
    expect(() => checkToken("DELETE", done, undefined, "some-other-token", TOKENS)).toThrow(
      /other than the notifications token/,
    )
  })

  test("checkToken requires a fine-grained token for auto-merge mutations", async () => {
    const [enable, disable] = await autoMergeBodies()
    for (const body of [enable, disable]) {
      for (const token of [OXIDE, DAVID]) {
        expect(() => checkToken("POST", GRAPHQL, body, token, TOKENS)).not.toThrow()
      }
      for (const token of [NOTIFICATIONS, "some-other-token"]) {
        expect(() => checkToken("POST", GRAPHQL, body, token, TOKENS)).toThrow(
          /^Refusing a token other than a fine-grained token on a POST request$/,
        )
      }
      // A token shared with SEMA_NOTIFICATIONS_TOKEN is not accepted as fine-grained.
      const same: Tokens = {
        notifications: OXIDE,
        fineGrained: new Map([["oxidecomputer", OXIDE]]),
      }
      expect(() => checkToken("POST", GRAPHQL, body, OXIDE, same)).toThrow(
        /other than a fine-grained token/,
      )
    }
  })

  test("blocks the notifications token from GraphQL and merge requests even if reused as a fine-grained token", async () => {
    const query = await reviewThreadsBody("oxidecomputer")
    for (const token of [NOTIFICATIONS, "some-other-token"]) {
      expect(() => checkToken("POST", GRAPHQL, query, token, TOKENS)).toThrow(
        /other than oxidecomputer's fine-grained token/,
      )
      expect(() => checkToken("PUT", OXIDE_MERGE, MERGE_BODY, token, TOKENS)).toThrow(
        /other than oxidecomputer's fine-grained token/,
      )
    }
    // Reusing the notifications token as a fine-grained token is still refused.
    const same: Tokens = {
      notifications: OXIDE,
      fineGrained: new Map([["oxidecomputer", OXIDE]]),
    }
    expect(() => checkToken("POST", GRAPHQL, query, OXIDE, same)).toThrow(
      /fine-grained token/,
    )
    expect(() => checkToken("PUT", OXIDE_MERGE, MERGE_BODY, OXIDE, same)).toThrow(
      /fine-grained token/,
    )
    // That token still works for notification writes.
    const done = `${API}/notifications/threads/1`
    expect(() => checkToken("DELETE", done, undefined, OXIDE, same)).not.toThrow()
    const { client, sent } = tokenClient(same)
    await expect(client.getResolvedThreads("oxidecomputer/omicron", 1)).rejects.toThrow()
    await expect(client.merge("oxidecomputer/omicron", 7, SHA, "squash")).rejects.toThrow()
    await expect(
      client.enableAutoMerge("oxidecomputer/omicron", "PR_1", SHA, "squash"),
    ).rejects.toThrow(/fine-grained token/)
    await expect(client.disableAutoMerge("oxidecomputer/omicron", "PR_1")).rejects.toThrow(
      /fine-grained token/,
    )
    expect(sent).toEqual([])
  })

  test("merge and getMergeInfo use the owner's fine-grained token and refuse repos without one", async () => {
    const { client, sent } = tokenClient(TOKENS, (url) =>
      Response.json(url.includes("/pulls/") ? openPull({}) : {}),
    )
    await client.getMergeInfo("OxideComputer/omicron", 7)
    await client.merge("OxideComputer/omicron", 7, SHA, "squash")
    await expect(client.merge("rust-lang/rust", 1, SHA, "merge")).rejects.toThrow(
      /other than rust-lang's fine-grained token/,
    )
    expect(sent).toEqual([
      `GET /repos/OxideComputer/omicron/pulls/7 Bearer ${OXIDE}`,
      `GET /repos/OxideComputer/omicron Bearer ${OXIDE}`,
      `PUT /repos/OxideComputer/omicron/pulls/7/merge Bearer ${OXIDE}`,
    ])
  })

  test("routes /repos/{owner}/ GETs to the owner's fine-grained token and other GETs to the notifications token", async () => {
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

  test("later pages of a repo listing keep the owner's fine-grained token", async () => {
    // Next-page Link headers use numeric repository IDs instead of owner/name.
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

  test("resolveTokens parses SEMA_FG_TOKEN_{OWNER} entries and normalizes owner names", async () => {
    const { tokens, summary } = await resolveTokens("simulate", ENV, noFetch)
    expect(tokens).toEqual(TOKENS)
    expect(summary).toBe(
      "SEMA_NOTIFICATIONS_TOKEN, fine-grained tokens for oxidecomputer, david-crespo",
    )
    for (const secret of SECRETS) expect(summary).not.toContain(secret)
  })

  test("simulate mode falls back to SEMA_GITHUB_TOKEN with a warning while keeping fine-grained tokens", async () => {
    const { tokens, summary } = await resolveTokens("simulate", FALLBACK_ENV, noFetch)
    expect(tokens).toEqual({
      notifications: FALLBACK,
      fineGrained: new Map([["oxidecomputer", OXIDE]]),
    })
    expect(summary).toMatch(/^warning: .*using SEMA_GITHUB_TOKEN in its place/)
    expect(summary).toMatch(/fine-grained tokens for oxidecomputer$/)
    for (const secret of [...SECRETS, FALLBACK]) expect(summary).not.toContain(secret)
  })

  test("live mode refuses to start without SEMA_NOTIFICATIONS_TOKEN", async () => {
    const error = await refusal(resolveTokens("live", FALLBACK_ENV, noFetch))
    expect(error).toMatch(/live mode requires SEMA_NOTIFICATIONS_TOKEN/)
    for (const secret of [...SECRETS, FALLBACK]) expect(error).not.toContain(secret)
  })

  test("live mode requires the notifications token to have only the notifications scope", async () => {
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

  test("live mode checks each token against the same account, even for organization owners", async () => {
    const { fetchImpl, sent } = scopesFetch("notifications")
    const { tokens, summary } = await resolveTokens("live", ENV, fetchImpl)
    expect(tokens).toEqual(TOKENS)
    for (const secret of SECRETS) expect(summary).not.toContain(secret)
    expect(sent).toEqual(SECRETS.map((token) => `GET /user Bearer ${token}`))
  })

  test("live mode needs just one scope check when there are no owner tokens", async () => {
    const { fetchImpl, sent } = scopesFetch("notifications")
    await resolveTokens("live", { SEMA_NOTIFICATIONS_TOKEN: NOTIFICATIONS }, fetchImpl)
    expect(sent).toEqual([`GET /user Bearer ${NOTIFICATIONS}`])
  })

  test("live mode rejects wrong token classes and reuse before making any requests", async () => {
    const log = captureLog()
    for (const [value, reason] of [
      ["ghp_classic_secret", "fine-grained"],
      ["gho_oauth_secret", "fine-grained"],
      ["github_pat_", "fine-grained"],
      ["github_pat_bad\nheader", "fine-grained"],
      [NOTIFICATIONS, "same token"],
      [` ${OXIDE} `, "same token"],
    ] as const) {
      const env = { ...ENV, SEMA_FG_TOKEN_DAVID_CRESPO: value }
      const { fetchImpl, sent } = scopesFetch("notifications")
      const error = await refusal(resolveTokens("live", env, fetchImpl))
      expect(error).toContain("SEMA_FG_TOKEN_DAVID_CRESPO")
      expect(error).toContain(reason)
      expect(sent).toEqual([])
      expect(error).not.toContain(value.trim())
    }
    expect(log).toEqual([])
  })

  test("live mode rejects duplicate tokens for the same owner", async () => {
    const env = { ...ENV, SEMA_FG_TOKEN_oxidecomputer: DAVID }
    const error = await refusal(resolveTokens("live", env, noFetch))
    expect(error).toContain("more than one token configured for oxidecomputer")
    for (const secret of SECRETS) expect(error).not.toContain(secret)
  })

  test("live mode logs and tolerates an owner token that GitHub rejects with 401", async () => {
    const log = captureLog()
    const refused = () => Response.json({ message: OXIDE }, { status: 401 })
    const { fetchImpl } = scopesFetch("notifications", refused)
    const { tokens } = await resolveTokens("live", ENV, fetchImpl)
    expect(tokens).toEqual(TOKENS)
    expect(log).toContain(
      "stderr: GitHub refused SEMA_FG_TOKEN_OXIDECOMPUTER (401), so requests for oxidecomputer will fail",
    )
    for (const secret of SECRETS) expect(log.join()).not.toContain(secret)
  })

  test("live mode rejects a notifications token that GitHub refuses", async () => {
    captureLog()
    const refused: typeof fetch = async () => Response.json({}, { status: 401 })
    expect(await refusal(resolveTokens("live", ENV, refused))).toContain(
      "couldn't verify SEMA_NOTIFICATIONS_TOKEN (GitHub 401)",
    )
  })

  test("live mode refuses a different or unverifiable account without printing credentials", async () => {
    const log = captureLog()
    for (const response of [
      () => Response.json({ login: "alice", id: 2 }),
      () => Response.json({ login: "alice" }),
      () => Response.json({ message: OXIDE }, { status: 500 }),
      () => {
        throw new Error(OXIDE)
      },
    ]) {
      const { fetchImpl, sent } = scopesFetch("notifications", response)
      const error = await refusal(resolveTokens("live", ENV, fetchImpl))
      expect(error).toContain("SEMA_FG_TOKEN_OXIDECOMPUTER")
      expect(sent).toEqual([
        `GET /user Bearer ${NOTIFICATIONS}`,
        `GET /user Bearer ${OXIDE}`,
      ])
      for (const secret of SECRETS) expect([error, ...log].join()).not.toContain(secret)
    }
  })
})
