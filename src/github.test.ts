import { describe, expect, test } from "vitest"
import { createGitHubClient, resolveTokens, type RateLimited } from "./github.ts"

describe("github client", () => {
  test("routes /notifications* calls to notificationsToken and content calls to primary token", async () => {
    const seen: { url: string; auth: string | null; method: string }[] = []
    const client = createGitHubClient(
      { token: "primary-tok", notificationsToken: "notif-tok" },
      async (input, init) => {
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
      },
    )

    await client.listInbox(null)
    await client.viewer()
    await client.markDone("42")
    await client.unsubscribe("42")
    await client.subscribe("42")

    expect(seen.map((s) => [s.method, new URL(s.url).pathname, s.auth])).toEqual([
      ["GET", "/notifications", "Bearer notif-tok"],
      ["GET", "/user", "Bearer primary-tok"],
      ["DELETE", "/notifications/threads/42", "Bearer notif-tok"],
      ["PUT", "/notifications/threads/42/subscription", "Bearer notif-tok"],
      ["PUT", "/notifications/threads/42/subscription", "Bearer notif-tok"],
    ])
  })

  test("handles 304 Not Modified and pagination on listInbox", async () => {
    let calls = 0
    const client = createGitHubClient(
      { token: "tok", notificationsToken: null },
      async (input, init) => {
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
                repository: { full_name: "o/r" },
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
              repository: { full_name: "o/r" },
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
      },
    )

    const listing = await client.listInbox(null)
    expect(listing?.threads.map((t) => [t.id, t.updatedAt])).toEqual([
      ["1", "2026-11-20T10:00:00.000Z"],
      ["2", "2026-11-20T10:00:00.000Z"],
    ])
    expect(listing?.pollSeconds).toBe(30)
    expect(listing?.lastModified).toBe("same")

    const unchanged = await client.listInbox("same")
    expect(unchanged).toBeNull()
    expect(calls).toBe(3)
  })

  test("attaches rateLimit metadata on 429 and never leaks token in errors", async () => {
    const secret = "ghp_super_secret_token_value"
    const client = createGitHubClient(
      { token: secret, notificationsToken: null },
      async () =>
        new Response("rate limit exceeded", {
          status: 429,
          headers: { "retry-after": "12" },
        }),
    )

    let caught: RateLimited | null = null
    try {
      await client.markDone("99")
    } catch (e) {
      caught = e as RateLimited
    }
    expect(caught).not.toBeNull()
    expect(caught!.rateLimit.retryAfterMs).toBe(12_000)
    expect(caught!.message).not.toContain(secret)
  })

  test("normalizes timeline timestamps, requested_team, and rename payloads", async () => {
    const client = createGitHubClient(
      { token: "tok", notificationsToken: null },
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
    ])
  })

  test("resolveTokens reads env vars without invoking gh", async () => {
    const tokens = await resolveTokens({
      SEMA_GITHUB_TOKEN: "tok-main",
      SEMA_GITHUB_NOTIFICATIONS_TOKEN: "tok-notif",
    })
    expect(tokens).toEqual({ token: "tok-main", notificationsToken: "tok-notif" })
  })
})
