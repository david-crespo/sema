import { request as httpRequest, type Server } from "node:http"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, test } from "vitest"
import type { GitHubClient, Listing, Subject } from "./github.ts"
import { Inbox } from "./inbox.ts"
import { createServer, normalizeHost } from "./server.ts"
import { Store } from "./store.ts"
import type { ThreadNotification, TimelineEvent } from "./types.ts"

const STATIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "static")
const T0 = "2026-11-20T10:00:00.000Z"

function makeClient(): GitHubClient {
  const notif: ThreadNotification = {
    id: "t1",
    reason: "mention",
    unread: true,
    updatedAt: T0,
    repo: "acme/core",
    subject: {
      title: "Fix server",
      kind: "PullRequest",
      url: "https://api.github.com/repos/acme/core/pulls/5",
      latestCommentUrl: null,
    },
  }
  const subject: Subject = {
    html_url: "https://github.com/acme/core/pull/5",
    body: "Body **md**",
    body_html: "<p>Body <strong>md</strong></p>",
    user: { login: "alice" },
    labels: [],
    state: "open",
  }
  const events: TimelineEvent[] = [
    {
      event: "commented",
      id: 77,
      who: "bob",
      at: T0,
      body: "Ping @me",
      bodyHtml: "<p>Ping @me</p>",
      url: "https://github.com/acme/core/pull/5#issuecomment-77",
    },
  ]
  return {
    async listInbox(): Promise<Listing> {
      return { threads: [notif], lastModified: "lm-1", pollSeconds: 60 }
    },
    async getSubject() {
      return subject
    },
    async getTimeline() {
      return events
    },
    async getReviewComments() {
      return []
    },
    async viewer() {
      return { login: "me", name: "Me Myself" }
    },
    async myTeams() {
      return []
    },
    async write() {},
  }
}

function rawRequest(
  port: number,
  options: {
    method?: string
    path: string
    headers?: Record<string, string>
    body?: string
  },
): Promise<{
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (c: Buffer) => chunks.push(c))
        res.on("end", () =>
          resolveReq({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        )
      },
    )
    req.on("error", rejectReq)
    if (options.body) req.write(options.body)
    req.end()
  })
}

describe("HTTP server", () => {
  let server: Server | null = null
  let inbox: Inbox | null = null

  async function start(allowedHosts: string[] = []) {
    const store = new Store(":memory:")
    inbox = new Inbox({
      store,
      github: makeClient(),
      mode: "simulate",
      undoMs: 50,
      simulatedMs: 0,
    })
    server = createServer({ inbox, staticDir: STATIC_DIR, allowedHosts })
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r))
    const addr = server.address()
    const port = typeof addr === "object" && addr ? addr.port : 0
    return { port, store }
  }

  afterEach(async () => {
    await inbox?.close()
    inbox = null
    if (server) {
      await new Promise<void>((r) => server!.close(() => r()))
      server = null
    }
  })

  test("normalizeHost parses hostnames, IPv4, and bracketed IPv6", () => {
    expect(normalizeHost("LocalHost:7440")).toBe("localhost")
    expect(normalizeHost("127.0.0.1:7440")).toBe("127.0.0.1")
    expect(normalizeHost("[::1]:7440")).toBe("[::1]")
    expect(normalizeHost("sema.tail123.ts.net")).toBe("sema.tail123.ts.net")
    expect(normalizeHost("bad host")).toBeNull()
    expect(normalizeHost("localhost:abc")).toBeNull()
  })

  test("enforces Host allowlist and Sec-Fetch-Site on POSTs", async () => {
    const { port } = await start(["sema.tail123.ts.net"])

    expect(
      (await rawRequest(port, { path: "/", headers: { host: "evil.example" } })).status,
    ).toBe(403)
    expect(
      (await rawRequest(port, { path: "/", headers: { host: "sema.tail123.ts.net" } }))
        .status,
    ).toBe(200)
    expect(
      (await rawRequest(port, { path: "/", headers: { host: "[::1]:7440" } })).status,
    ).toBe(200)

    // Cross-site and same-site POSTs are refused; same-origin, none, and absent are allowed
    for (const bad of ["cross-site", "same-site"]) {
      const res = await rawRequest(port, {
        method: "POST",
        path: "/api/refresh",
        headers: { host: "localhost:7440", "sec-fetch-site": bad },
      })
      expect(res.status).toBe(403)
    }
    for (const ok of ["same-origin", "none", undefined]) {
      const headers: Record<string, string> = { host: "localhost:7440" }
      if (ok) headers["sec-fetch-site"] = ok
      const res = await rawRequest(port, {
        method: "POST",
        path: "/api/refresh",
        headers,
      })
      expect(res.status).toBe(200)
    }
  })

  test("serves static page with strict CSP and JSON API routes", async () => {
    const { port, store } = await start()
    const base = `http://127.0.0.1:${port}`

    const page = await fetch(`${base}/`)
    expect(page.status).toBe(200)
    expect(page.headers.get("content-security-policy")).toContain("script-src 'self'")
    expect(await page.text()).toContain('<main id="inbox-app"></main>')

    const css = await fetch(`${base}/github-markdown.min.css`)
    expect(css.status).toBe(200)
    expect(css.headers.get("content-type")).toContain("text/css")

    // Initial inbox load triggers sync; wait for idle and inspect
    await fetch(`${base}/api/inbox`)
    await inbox!.idle()
    const viewRes = await fetch(`${base}/api/inbox`)
    expect(viewRes.status).toBe(200)
    const view = (await viewRes.json()) as { mode: string; rows: { id: string }[] }
    expect(view.mode).toBe("simulate")
    expect(view.rows.map((r) => r.id)).toEqual(["t1"])

    // Single thread route returns body + bodyHtml + items
    const threadRes = await fetch(`${base}/api/thread?id=t1`)
    expect(threadRes.status).toBe(200)
    const thread = (await threadRes.json()) as {
      id: string
      body: string
      bodyHtml: string
      items: { key: string; seen: boolean }[]
    }
    expect(thread.body).toBe("Body **md**")
    expect(thread.bodyHtml).toBe("<p>Body <strong>md</strong></p>")
    expect(thread.items[0]).toMatchObject({ key: "commented:77", seen: false })

    // Mark seen and record opens
    expect(
      (
        await fetch(`${base}/api/seen`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ thread: "t1", items: ["commented:77"] }),
        })
      ).status,
    ).toBe(200)
    expect(store.seenKeys("t1")).toEqual(new Set(["commented:77"]))

    expect(
      (
        await fetch(`${base}/api/opened`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ thread: "t1", what: "thread" }),
        })
      ).status,
    ).toBe(200)

    // An act on a sighting other than the current one is refused
    const act = (updatedAt: string) =>
      fetch(`${base}/api/act`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ threads: [{ id: "t1", updatedAt }], act: "done" }),
      })
    const staleRes = await act("2026-11-19T10:00:00.000Z")
    expect(staleRes.status).toBe(409)
    expect(await staleRes.json()).toEqual({ ok: false, stale: ["t1"] })
    expect(store.journalFor("t1")).toEqual([])

    // Act (done) and undo
    const actRes = await act(T0)
    expect(actRes.status).toBe(200)
    const { batch, undoMs } = (await actRes.json()) as { batch: number; undoMs: number }
    expect(undoMs).toBeGreaterThan(0)
    expect(undoMs).toBeLessThanOrEqual(50)
    expect(
      ((await (await fetch(`${base}/api/inbox`)).json()) as { rows: unknown[] }).rows,
    ).toEqual([])

    const undoRes = await fetch(`${base}/api/undo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ batch }),
    })
    expect(undoRes.status).toBe(200)
    expect(await undoRes.json()).toEqual({
      ok: true,
      threads: [{ id: "t1", outcome: "undone" }],
    })
    expect(
      (
        (await (await fetch(`${base}/api/inbox`)).json()) as { rows: { id: string }[] }
      ).rows.map((r) => r.id),
    ).toEqual(["t1"])
  })
})
