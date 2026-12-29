import { serve, type ServerType } from "@hono/node-server"
import { spawn } from "node:child_process"
import { Agent, request as httpRequest } from "node:http"
import { createRequire } from "node:module"
import type { AddressInfo } from "node:net"
import { gunzipSync } from "node:zlib"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { afterEach, describe, expect, test, vi } from "vitest"
import type { GitHubClient, Listing, PullMergeInfo, Subject } from "./github.ts"
import { Inbox } from "./inbox.ts"
import { createApp, normalizeHost } from "./server.ts"
import { SCHEMA_VERSION, Store } from "./store.ts"
import { captureLog } from "./test-log.ts"
import {
  DoneView,
  Health,
  AutoMerge,
  MergeInfo,
  Merged,
  Reactors,
  type InboxView,
  type Mode,
  type ThreadContent,
  type ThreadNotification,
  type TimelineEvent,
} from "./types.ts"

const SHA = "0123456789abcdef0123456789abcdef01234567"

// A stand-in for the built page
const STATIC_DIR = mkdtempSync(join(tmpdir(), "sema-page-"))
writeFileSync(
  join(STATIC_DIR, "index.html"),
  '<!doctype html><html><head></head><body><main id="inbox-app"></main></body></html>',
)
for (const css of ["style.css", "github-markdown.min.css"]) {
  writeFileSync(join(STATIC_DIR, css), "body {}")
}
mkdirSync(join(STATIC_DIR, "assets"))
writeFileSync(
  join(STATIC_DIR, "assets", "index-B1x2Y3z4.js"),
  "console.log(1)\n".repeat(100),
)
writeFileSync(join(STATIC_DIR, "assets", "index-C5d6E7f8.css"), "body {}\n".repeat(200))
const T0 = "2026-11-20T10:00:00.000Z"

/** The inbox view in a page, as the page reads it */
function pageView(html: string) {
  const block = /<script type="application\/json" id="inbox-view">(.*?)<\/script>/s.exec(
    html,
  )
  return { raw: block?.[1] ?? "", view: JSON.parse(block?.[1] ?? "null") as InboxView }
}

/** The thread content in a page, as the page reads it, or null when there is none */
function pageThread(html: string) {
  const raw = /<script type="application\/json" id="thread-content">(.*?)<\/script>/s.exec(
    html,
  )?.[1]
  return raw === undefined ? null : { raw, content: JSON.parse(raw) as ThreadContent }
}

function makeClient(title = "Fix server", body?: string): GitHubClient {
  const notif: ThreadNotification = {
    id: "t1",
    reason: "mention",
    updatedAt: T0,
    repo: "acme/core",
    privateRepo: false,
    subject: {
      title,
      kind: "PullRequest",
      url: "https://api.github.com/repos/acme/core/pulls/5",
      latestCommentUrl: null,
    },
  }
  const subject: Subject = {
    html_url: "https://github.com/acme/core/pull/5",
    body: body ?? "Body **md**",
    body_html: body ?? "<p>Body <strong>md</strong></p>",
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
    async getPull() {
      return { subject, etag: null }
    },
    async getTimeline() {
      return events
    },
    async getBodyHtml() {
      return null
    },
    async getComment() {
      return null
    },
    async getReactors() {
      return {}
    },
    async getReviewComments() {
      return []
    },
    async getFiles() {
      return []
    },
    async getResolvedThreads() {
      return []
    },
    async listFiles() {
      return new Map()
    },
    async getBlob() {
      return Buffer.from("")
    },
    async getMergeBase() {
      return SHA
    },
    async listRuns() {
      return []
    },
    async viewer() {
      return { login: "me", name: "Me Myself" }
    },
    async getMergeInfo() {
      return {
        headSha: SHA,
        state: "clean",
        methods: ["squash"],
        nodeId: "PR_1",
        autoMerge: null,
        autoMergeAllowed: true,
      }
    },
    async getAutoMerge() {
      return { nodeId: "PR_1", autoMerge: null }
    },
    async getRepoMerge() {
      return { methods: ["squash"], autoMergeAllowed: true }
    },
    async merge() {},
    async enableAutoMerge() {},
    async disableAutoMerge() {},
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
    agent?: Agent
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
        agent: options.agent,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (c: Buffer) => chunks.push(c))
        res.on("end", () => {
          const body = Buffer.concat(chunks)
          resolveReq({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: (res.headers["content-encoding"] === "gzip" && body.length
              ? gunzipSync(body)
              : body
            ).toString("utf8"),
          })
        })
      },
    )
    req.on("error", rejectReq)
    if (options.body) req.write(options.body)
    req.end()
  })
}

const JSON_HEADERS = { "content-type": "application/json", "sec-fetch-site": "same-origin" }

const postJson = (url: string, body: unknown) =>
  fetch(url, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body) })

/** The server tests' undo window: the page is told a second less */
const UNDO_MS = 1100

describe("HTTP server", () => {
  let server: ServerType | null = null
  let inbox: Inbox | null = null

  async function start(
    allowedHosts: string[] = [],
    title?: string,
    body?: string,
    opts: { mode?: Mode; fineGrainedOwners?: string[]; github?: GitHubClient } = {},
  ) {
    const store = new Store(":memory:", opts.mode ?? "simulate")
    const github = opts.github ?? makeClient(title, body)
    inbox = new Inbox({
      store,
      github,
      undoMs: UNDO_MS,
      fineGrainedOwners: opts.fineGrainedOwners,
    })
    const app = createApp({ inbox, staticDir: STATIC_DIR, allowedHosts })
    const { port } = await new Promise<AddressInfo>((r) => {
      server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, r)
    })
    return { port, store, github }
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

  test("enforces the Host allowlist on reads and writes", async () => {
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

    const badHost = await rawRequest(port, {
      method: "POST",
      path: "/api/sync",
      headers: { host: "evil.example", "sec-fetch-site": "same-origin" },
    })
    expect(badHost.status).toBe(403)
  })

  test("requires same-origin metadata before handling any write", async () => {
    const { port } = await start()
    const sync = vi.spyOn(inbox!, "sync")
    const wake = vi.spyOn(inbox!, "wake")
    for (const route of [
      "sync",
      "refresh",
      "seen",
      "act",
      "undo",
      "dismiss",
      "merge",
      "auto-merge",
    ]) {
      const res = await rawRequest(port, { method: "POST", path: `/api/${route}` })
      expect(res.status, route).toBe(403)
    }
    for (const site of [
      "cross-site",
      "same-site",
      "none",
      "",
      "unknown",
      "same-origin, cross-site",
    ]) {
      const res = await rawRequest(port, {
        method: "POST",
        path: "/api/refresh",
        headers: { "sec-fetch-site": site },
      })
      expect(res.status, site).toBe(403)
    }
    expect(sync).not.toHaveBeenCalled()
    expect(wake).not.toHaveBeenCalled()
  })

  test("accepts writes from the loopback and proxied HTTPS pages only with same-origin metadata", async () => {
    const { port } = await start(["sema.tail123.ts.net"])
    for (const origin of [
      `http://127.0.0.1:${port}`,
      "http://localhost:7440",
      "http://[::1]:7440",
      "https://sema.tail123.ts.net",
      "https://sema.tail123.ts.net:8443",
    ]) {
      const headers = { host: new URL(origin).host, origin }
      const write = { method: "POST", path: "/api/sync" }
      expect((await rawRequest(port, { ...write, headers })).status, origin).toBe(403)
      const res = await rawRequest(port, {
        ...write,
        headers: { ...headers, "sec-fetch-site": "same-origin" },
      })
      expect(res.status, origin).toBe(200)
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
    const view = (await viewRes.json()) as InboxView
    expect(view.mode).toBe("simulate")
    expect(view.rows.map((r) => [r.id, r.unseen])).toEqual([[1, true]])
    const unseen = async () =>
      ((await (await fetch(`${base}/api/inbox`)).json()) as InboxView).rows[0]?.unseen

    // Single thread route returns body + bodyHtml + items
    const threadRes = await fetch(`${base}/api/thread?id=1`)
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
    // Fetching a thread's content isn't opening it, since the list fetches ahead
    expect(await unseen()).toBe(true)

    // Mark seen, with the thread open at the sighting its content is for
    const seen = (body: object) => postJson(`${base}/api/seen`, { thread: 1, ...body })
    expect((await seen({ arrived: 1, items: ["commented:77"] })).status).toBe(200)
    expect(store.seenKeys(1)).toEqual(new Set(["commented:77"]))
    expect(await unseen()).toBe(false)
    const other = await seen({ arrived: 99, items: [] })
    expect([other.status, await other.text()]).toEqual([404, "Thread not found"])

    const dismissed = await postJson(`${base}/api/dismiss`, { thread: 1 })
    expect([dismissed.status, await dismissed.json()]).toEqual([200, { ok: true }])

    // An act on a sighting other than the one that arrived last is refused
    const act = (arrived: unknown) =>
      postJson(`${base}/api/act`, { threads: [{ id: 1, arrived }], act: "done" })
    const staleRes = await act(99)
    expect(staleRes.status).toBe(409)
    expect(await staleRes.json()).toEqual({ ok: false, stale: [1] })
    expect(store.actionsFor(1)).toEqual([])

    // An act on a sighting that isn't an id is refused
    const badRes = await act("yesterday-ish")
    expect(badRes.status).toBe(400)
    expect(await badRes.text()).toBe("threads must be an array of { id, arrived }")
    expect(store.actionsFor(1)).toEqual([])

    // Act (done) on the current sighting, and undo
    const actRes = await act(1)
    expect(actRes.status).toBe(200)
    const { batch, undoMs } = (await actRes.json()) as { batch: string; undoMs: number }
    expect(undoMs).toBe(UNDO_MS - 1000)
    expect(
      ((await (await fetch(`${base}/api/inbox`)).json()) as { rows: unknown[] }).rows,
    ).toEqual([])

    const undo = () => postJson(`${base}/api/undo`, { batch })
    const undoRes = await undo()
    expect(undoRes.status).toBe(200)
    expect(await undoRes.json()).toEqual({ ok: true, threads: [1] })
    // A second undo of the batch finds nothing held, as after its deadline
    const again = await undo()
    expect([again.status, await again.text()]).toEqual([
      409,
      "Too late to undo: it is past its deadline",
    ])
    expect(
      (
        (await (await fetch(`${base}/api/inbox`)).json()) as { rows: { id: string }[] }
      ).rows.map((r) => r.id),
    ).toEqual([1])
  })

  test("serves the page with the current inbox view in it, escaped and uncached", async () => {
    const title = "</script><!-- <script>alert(1)</script> & \u2028\u2029 -->"
    const { port } = await start([], title)
    const base = `http://127.0.0.1:${port}`

    // The page counts as asking for the inbox: it starts a sync and doesn't wait for it
    const first = await fetch(`${base}/`)
    expect(first.status).toBe(200)
    expect(first.headers.get("cache-control")).toBe("no-store")
    expect(first.headers.get("content-type")).toContain("text/html")
    expect(first.headers.get("content-security-policy")).toContain("script-src 'self'")
    const html = await first.text()
    expect(html).toContain('<main id="inbox-app"></main>')
    expect(pageView(html).view).toMatchObject({ syncing: true, rows: [] })
    await inbox!.idle()

    const { raw, view } = pageView(await (await fetch(`${base}/`)).text())
    expect(view.rows.map((r) => r.title)).toEqual([title])
    expect(raw).not.toMatch(/[<>&\u2028\u2029]/)
    expect(view).toEqual(await (await fetch(`${base}/api/inbox`)).json())

    const head = await fetch(`${base}/`, { method: "HEAD" })
    expect(head.status).toBe(200)
    expect(await head.text()).toBe("")
  })

  test("puts the build of the page it serves in the inbox view, and a new build's once it is built", async () => {
    await start()
    const dir = mkdtempSync(join(tmpdir(), "sema-build-"))
    const build = (entry: string) =>
      writeFileSync(
        join(dir, "index.html"),
        `<!doctype html><html><head><script type="module" crossorigin src="${entry}"></script></head><body></body></html>`,
      )
    const app = createApp({ inbox: inbox!, staticDir: dir })
    const get = (path: string) => app.request(path, { headers: { host: "localhost" } })
    const builds = async () => [
      ((await (await get("/api/inbox")).json()) as InboxView).build,
      pageView(await (await get("/")).text()).view.build,
    ]
    try {
      build("/assets/index-A1b2.js")
      expect(await builds()).toEqual(["/assets/index-A1b2.js", "/assets/index-A1b2.js"])
      build("/assets/index-C3d4.js")
      expect(await builds()).toEqual(["/assets/index-C3d4.js", "/assets/index-C3d4.js"])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("serves the page at the inbox and thread paths, and nothing else", async () => {
    const { port } = await start()
    const base = `http://127.0.0.1:${port}`
    await (await fetch(`${base}/api/inbox`)).text()
    await inbox!.idle()

    for (const path of [
      "/",
      "/done",
      "/thread/1",
      "/thread/1/files",
      "/thread/1/api",
      "/thread/99",
      "/?x=1",
    ]) {
      const res = await fetch(`${base}${path}`)
      expect(res.status, path).toBe(200)
      expect(res.headers.get("cache-control")).toBe("no-store")
      expect(res.headers.get("x-content-type-options")).toBe("nosniff")
      expect(res.headers.get("referrer-policy")).toBe("no-referrer")
      const policy = res.headers.get("content-security-policy")?.split("; ")
      expect(policy, path).toContain("script-src 'self'")
      expect(policy, path).toContain("frame-ancestors 'none'")
      expect(pageView(await res.text()).view.rows.map((r) => r.id)).toEqual([1])
    }
    for (const path of [
      "/index.html",
      "/%69ndex.html",
      "/filtered",
      "/inbox",
      "/done/",
      "/thread",
      "/thread/",
      "/thread/1/",
      "/thread/1/x",
      "/thread/1/files/",
      "/thread/nope",
      "/thread/t.1",
      "/thread/t%201",
      "/threads/1",
    ]) {
      const res = await fetch(`${base}${path}`)
      expect(res.status, path).toBe(404)
      expect(res.headers.get("content-security-policy")).toBeNull()
    }
  })

  test("serves a thread's page with its stored content in it, escaped, and with no side effects", async () => {
    const hostile = "</script><!-- <script>alert(1)</script> & \u2028\u2029 -->"
    const { port, store, github } = await start([], hostile, hostile)
    const base = `http://127.0.0.1:${port}`
    await (await fetch(`${base}/api/inbox`)).text()
    await inbox!.idle()
    const effects = [
      ...(["markSeen", "saveTimeline"] as const).map((m) => vi.spyOn(store, m)),
      ...(["getTimeline", "getReviewComments", "getFiles", "viewer"] as const).map((m) =>
        vi.spyOn(github, m),
      ),
    ]

    const html = await (await fetch(`${base}/thread/1`)).text()
    expect(pageView(html).view.rows.map((r) => r.id)).toEqual([1])
    const thread = pageThread(html)
    expect(thread?.raw).not.toMatch(/[<>&\u2028\u2029]/)
    expect(thread?.content).toMatchObject({
      title: hostile,
      body: hostile,
      bodyHtml: hostile,
    })
    expect(pageThread(await (await fetch(`${base}/thread/1/files`)).text())).toEqual(thread)
    for (const path of ["/", "/thread/nope"]) {
      expect(pageThread(await (await fetch(`${base}${path}`)).text()), path).toBeNull()
    }
    // A thread whose timeline or changed files aren't stored yet comes without
    // its content
    for (const method of ["timeline", "files"] as const) {
      const stored = vi
        .spyOn(store, method)
        .mockReturnValue(method === "files" ? undefined : null)
      expect(pageThread(await (await fetch(`${base}/thread/1`)).text()), method).toBeNull()
      stored.mockRestore()
    }
    for (const spy of effects) expect(spy).not.toHaveBeenCalled()

    expect(thread?.content).toEqual(await (await fetch(`${base}/api/thread?id=1`)).json())
  })

  test("sends a thread's activity when its files fail to load, and the files on their own when asked again", async () => {
    const { port, github } = await start()
    const base = `http://127.0.0.1:${port}`
    let error: Error | null = new Error("GitHub 502")
    github.getFiles = async () => {
      if (error) throw error
      return [{ path: "a.ts", status: "added", additions: 1, deletions: 0 }]
    }
    await inbox!.sync()
    const thread = (await (await fetch(`${base}/api/thread?id=1`)).json()) as ThreadContent
    expect(thread.pull!.files).toEqual({ error: "GitHub 502" })
    expect(thread.items.map((e) => e.key)).toEqual(["commented:77"])

    error = null
    const files = await fetch(`${base}/api/files?id=1`)
    expect(files.status).toBe(200)
    expect(await files.json()).toEqual({
      list: [
        {
          path: "a.ts",
          status: "added",
          additions: 1,
          deletions: 0,
          url: expect.stringMatching(
            /^https:\/\/github.com\/acme\/core\/pull\/5\/files#diff-/,
          ),
        },
      ],
    })
  })

  test("puts replacement patterns in a thread's text into the page as they are", async () => {
    const text = "a $& b $$ c $` d $' e $1 f"
    const { port } = await start([], text, text)
    const base = `http://127.0.0.1:${port}`
    await (await fetch(`${base}/api/inbox`)).text()
    await inbox!.idle()

    const html = await (await fetch(`${base}/thread/1`)).text()
    const view = pageView(html).view
    expect(view.rows.map((r) => r.title)).toEqual([text])
    expect(view).toEqual(await (await fetch(`${base}/api/inbox`)).json())
    const thread = pageThread(html)
    expect(thread?.content).toMatchObject({ title: text, body: text, bodyHtml: text })
    expect(thread?.content).toEqual(await (await fetch(`${base}/api/thread?id=1`)).json())
  })

  test("refuses an action naming an unknown thread and records nothing, and acts once on a repeated one", async () => {
    const { port, store } = await start()
    const base = `http://127.0.0.1:${port}`
    await (await fetch(`${base}/api/inbox`)).text()
    await inbox!.idle()
    const act = (ids: number[]) =>
      postJson(`${base}/api/act`, {
        threads: ids.map((id) => ({ id, arrived: 1 })),
        act: "unsubscribe",
      })
    const refused = async (res: Promise<Response>) => {
      const r = await res
      return [r.status, await r.json()]
    }

    expect(await refused(act([98]))).toEqual([400, { ok: false, unknown: [98] }])
    expect(await refused(act([1, 98, 99]))).toEqual([400, { ok: false, unknown: [98, 99] }])
    expect(store.actionsFor(1)).toEqual([])
    expect(store.actionsFor(98)).toEqual([])

    const res = await act([1, 1])
    expect(res.status).toBe(200)
    await expect
      .poll(() => store.actionsFor(1).map((a) => a.kind), { timeout: 3000 })
      .toEqual(["unsubscribe", "done"])
  })

  test("merges a pull request, with what the merge needs first, and answers GitHub's refusal with a 502 and its message", async () => {
    const merges: string[] = []
    let refusal: Error | null = null
    const client = makeClient()
    const github: GitHubClient = {
      ...client,
      async getMergeInfo(repo, number) {
        if (refusal) throw refusal
        return client.getMergeInfo(repo, number)
      },
      async merge(repo, number, sha, method) {
        merges.push(`${repo}#${number} ${sha} ${method}`)
        if (refusal) throw refusal
      },
    }
    const { port } = await start([], undefined, undefined, {
      mode: "live",
      fineGrainedOwners: ["acme"],
      github,
    })
    const base = `http://127.0.0.1:${port}`
    await (await fetch(`${base}/api/inbox`)).text()
    await inbox!.idle()
    const merge = (body: unknown) => postJson(`${base}/api/merge`, body)
    const answer = async (res: Promise<Response>) => {
      const r = await res
      return [r.status, await r.text()]
    }

    const thread = (await (await fetch(`${base}/api/thread?id=1`)).json()) as ThreadContent
    expect(thread.pull!.canMerge).toBe(true)
    const info = await fetch(`${base}/api/merge?id=1`)
    expect([info.status, MergeInfo.parse(await info.json())]).toEqual([
      200,
      {
        headSha: SHA,
        state: "clean",
        methods: ["squash"],
      },
    ])
    const merged = await merge({ thread: 1, sha: SHA, method: "squash" })
    expect([merged.status, Merged.parse(await merged.json())]).toEqual([200, { ok: true }])
    expect(merges).toEqual([`acme/core#5 ${SHA} squash`])

    captureLog()
    refusal = new Error("GitHub 405 merging: Pull Request is not mergeable")
    expect(await answer(merge({ thread: 1, sha: SHA, method: "merge" }))).toEqual([
      502,
      "GitHub 405 merging: Pull Request is not mergeable",
    ])
    expect(await answer(fetch(`${base}/api/merge?id=1`))).toEqual([
      502,
      "GitHub 405 merging: Pull Request is not mergeable",
    ])
    refusal = null

    expect(await answer(fetch(`${base}/api/merge?id=99`))).toEqual([
      404,
      "Thread not found",
    ])
    expect(await answer(fetch(`${base}/api/merge?id=x`))).toEqual([
      400,
      "Invalid id parameter",
    ])
    expect(await answer(merge({ thread: 99, sha: SHA, method: "merge" }))).toEqual([
      404,
      "Thread not found",
    ])
    for (const sha of ["main", "", "c0ffee", SHA.toUpperCase(), `${SHA}0`, 7]) {
      expect(await answer(merge({ thread: 1, sha, method: "merge" }))).toEqual([
        400,
        "sha must be a commit's full hex SHA",
      ])
    }
    expect(await answer(merge({ thread: 1, sha: SHA, method: "ff" }))).toEqual([
      400,
      "method must be one of squash, merge, rebase",
    ])
    expect(merges).toHaveLength(2)
  })

  test("reads who reacted to a comment from GitHub at each request, and answers GitHub's error with a 502", async () => {
    const reads: string[] = []
    let error: Error | null = null
    const github: GitHubClient = {
      ...makeClient(),
      async getReactors(repo, { event, id }) {
        reads.push(`${repo} ${event}:${id}`)
        if (error) throw error
        return { "+1": ["bob", "carol"], eyes: ["dave"] }
      },
    }
    const { port } = await start([], undefined, undefined, { github })
    const base = `http://127.0.0.1:${port}`
    await (await fetch(`${base}/api/inbox`)).text()
    await inbox!.idle()
    expect(reads).toEqual([])
    const answer = async (query: string) => {
      const r = await fetch(`${base}/api/reactions?${query}`)
      return [r.status, r.ok ? Reactors.parse(await r.json()) : await r.text()]
    }

    const reactors = { "+1": ["bob", "carol"], eyes: ["dave"] }
    expect(await answer("id=1&item=commented:77")).toEqual([200, reactors])
    expect(await answer("id=1&item=review_comment:8")).toEqual([200, reactors])
    expect(reads).toEqual(["acme/core commented:77", "acme/core review_comment:8"])

    captureLog()
    error = new Error("GitHub 404: Not Found")
    expect(await answer("id=1&item=commented:77")).toEqual([502, "GitHub 404: Not Found"])
    expect(await answer("id=99&item=commented:77")).toEqual([404, "Thread not found"])
    const bad = "item must be the key of a comment or review comment"
    for (const item of ["", "reviewed:5", "commented:", "commented:5:6", "commented:x"]) {
      expect(await answer(`id=1&item=${item}`)).toEqual([400, bad])
    }
    expect(await answer("id=1")).toEqual([400, bad])
    expect(reads).toHaveLength(3)
  })

  test("enables auto-merge with the method the server picks, disables it, and answers a refusal with a 400 and GitHub's with a 502", async () => {
    const sent: string[] = []
    let info: Partial<PullMergeInfo> = {}
    let refusal: Error | null = null
    const client = makeClient()
    const github: GitHubClient = {
      ...client,
      async getMergeInfo(repo, number) {
        return { ...(await client.getMergeInfo(repo, number)), ...info }
      },
      async getAutoMerge() {
        return { nodeId: "PR_1", autoMerge: info.autoMerge ?? null }
      },
      async enableAutoMerge(repo, nodeId, sha, method) {
        sent.push(`enable ${repo} ${nodeId} ${sha} ${method}`)
        if (refusal) throw refusal
      },
      async disableAutoMerge(repo, nodeId) {
        sent.push(`disable ${repo} ${nodeId}`)
      },
    }
    const { port } = await start([], undefined, undefined, {
      mode: "live",
      fineGrainedOwners: ["acme"],
      github,
    })
    const base = `http://127.0.0.1:${port}`
    await (await fetch(`${base}/api/inbox`)).text()
    await inbox!.idle()
    const autoMerge = async (body: unknown) => {
      const r = await postJson(`${base}/api/auto-merge`, body)
      return [r.status, r.ok ? AutoMerge.parse(await r.json()) : await r.text()]
    }

    const thread = (await (await fetch(`${base}/api/thread?id=1`)).json()) as ThreadContent
    expect(thread.pull!.autoMerge).toBe(false)
    // Blocked by a required review, so that there is something to wait for
    info = { methods: ["merge", "rebase"], state: "blocked" }
    for (const sha of [null, "a".repeat(40)]) {
      expect(await autoMerge({ thread: 1, enable: true, sha })).toEqual([
        200,
        { changed: SHA },
      ])
    }
    expect(sent).toEqual([])
    expect(await autoMerge({ thread: 1, enable: true, sha: SHA })).toEqual([
      200,
      { method: "merge" },
    ])
    info = { autoMerge: "merge" }
    expect(await autoMerge({ thread: 1, enable: true, sha: SHA })).toEqual([
      200,
      { method: "merge" },
    ])
    expect(await autoMerge({ thread: 1, enable: false })).toEqual([200, { method: null }])
    expect(sent).toEqual([`enable acme/core PR_1 ${SHA} merge`, "disable acme/core PR_1"])

    info = { state: "dirty" }
    expect(await autoMerge({ thread: 1, enable: true, sha: SHA })).toEqual([
      400,
      "acme/core#5 has conflicts with its base branch",
    ])
    info = { state: "blocked" }
    captureLog()
    refusal = new Error(
      "GitHub enabling auto-merge: Resource not accessible by personal access token",
    )
    expect(await autoMerge({ thread: 1, enable: true, sha: SHA })).toEqual([
      502,
      "GitHub enabling auto-merge: Resource not accessible by personal access token",
    ])
    expect(await autoMerge({ thread: 99, enable: true })).toEqual([404, "Thread not found"])
    expect(await autoMerge({ thread: 1, enable: "yes" })).toEqual([
      400,
      "enable must be true or false",
    ])
    expect(await autoMerge({ thread: 1 })).toEqual([400, "enable must be true or false"])
    expect(sent).toHaveLength(3)
  })

  test("refuses a merge or auto-merge without a fine-grained token for the owner, and doesn't offer one", async () => {
    const { port } = await start()
    const base = `http://127.0.0.1:${port}`
    await (await fetch(`${base}/api/inbox`)).text()
    await inbox!.idle()
    const thread = (await (await fetch(`${base}/api/thread?id=1`)).json()) as ThreadContent
    expect(thread.pull!.canMerge).toBe(false)
    const why = "Can't merge acme/core#5: sema has no fine-grained token for acme"
    const info = await fetch(`${base}/api/merge?id=1`)
    expect([info.status, await info.text()]).toEqual([400, why])
    const merged = await postJson(`${base}/api/merge`, {
      thread: 1,
      sha: SHA,
      method: "squash",
    })
    expect([merged.status, await merged.text()]).toEqual([400, why])
    for (const enable of [true, false]) {
      const auto = await postJson(`${base}/api/auto-merge`, { thread: 1, enable })
      expect([auto.status, await auto.text()]).toEqual([400, why])
    }
  })

  test("lists done threads with who marked them done, a page at a time", async () => {
    const { port } = await start()
    const base = `http://127.0.0.1:${port}`
    await (await fetch(`${base}/api/inbox`)).text()
    await inbox!.idle()
    const done = async (query = "") => {
      const res = await fetch(`${base}/api/done${query}`)
      return DoneView.parse(await res.json())
    }
    expect(await done()).toEqual({ rows: [], more: false })

    await postJson(`${base}/api/act`, {
      threads: [{ id: 1, arrived: 1 }],
      act: "unsubscribe",
    })
    await expect.poll(async () => (await done()).rows.length, { timeout: 3000 }).toBe(1)
    const { rows, more } = await done("?limit=1")
    expect(more).toBe(false)
    expect(rows[0]).toMatchObject({
      id: 1,
      title: "Fix server",
      done: { actor: "user", unsubscribed: true, why: null },
    })
    expect(await done(`?before=${rows[0]!.done.actionId}`)).toEqual({
      rows: [],
      more: false,
    })
    const thread = (await (await fetch(`${base}/api/thread?id=1`)).json()) as ThreadContent
    expect(thread.done).toEqual(rows[0]!.done)

    for (const query of ["?before=x", "?before=0", "?limit=0", "?limit=1.5"]) {
      const res = await fetch(`${base}/api/done${query}`)
      expect([res.status, await res.text()], query).toEqual([
        400,
        `Invalid ${query.slice(1).split("=")[0]} parameter`,
      ])
    }
  })

  test("refuses a body over 1 MiB with 413, with or without a length, and records nothing", async () => {
    const { store } = await start()
    await inbox!.view()
    await inbox!.idle()
    // In process, so the refusal can't race the client still sending the body
    const app = createApp({ inbox: inbox!, staticDir: STATIC_DIR })
    const body = (padding: number) =>
      JSON.stringify({
        act: "done",
        threads: [{ id: 1, arrived: 1 }],
        padding: "x".repeat(padding),
      })
    const post = (payload: string | ReadableStream<Uint8Array>, length?: number) =>
      app.request("/api/act", {
        method: "POST",
        headers: {
          host: "localhost",
          ...JSON_HEADERS,
          ...(length !== undefined && { "content-length": `${length}` }),
        },
        body: payload,
        ...(typeof payload !== "string" && { duplex: "half" }),
      })
    const stream = (text: string) =>
      new ReadableStream<Uint8Array>({
        start(c) {
          const bytes = new TextEncoder().encode(text)
          for (let i = 0; i < bytes.length; i += 64 * 1024)
            c.enqueue(bytes.slice(i, i + 64 * 1024))
          c.close()
        },
      })
    const big = body(1024 * 1024)

    for (const res of [await post(big, big.length), await post(stream(big))]) {
      expect([res.status, await res.text()]).toEqual([413, "Request body too large"])
    }
    expect(store.actionsFor(1)).toEqual([])

    // A body just under the limit is read
    const fits = body(1024 * 1024 - body(0).length)
    expect(fits.length).toBe(1024 * 1024)
    expect((await post(fits, fits.length)).status).toBe(200)
    expect((await inbox!.view()).rows).toEqual([])
  })

  test("refuses bad input with 400 and a message, and sets cache headers", async () => {
    const { port } = await start()
    const base = `http://127.0.0.1:${port}`
    const post = (path: string, body: string) =>
      fetch(`${base}/api/${path}`, {
        method: "POST",
        headers: JSON_HEADERS,
        body,
      })
    const refused = async (res: Promise<Response>) => {
      const r = await res
      return [r.status, await r.text()]
    }

    expect(await refused(fetch(`${base}/api/inbox?since=-1`))).toEqual([
      400,
      "Invalid since parameter",
    ])
    expect(await refused(fetch(`${base}/api/thread`))).toEqual([
      400,
      "Invalid id parameter",
    ])
    expect(await refused(fetch(`${base}/api/thread?id=nope`))).toEqual([
      400,
      "Invalid id parameter",
    ])
    expect(await refused(fetch(`${base}/api/thread?id=99`))).toEqual([
      404,
      "Thread not found",
    ])
    expect(await refused(fetch(`${base}/api/files`))).toEqual([400, "Invalid id parameter"])
    expect(await refused(fetch(`${base}/api/files?id=99`))).toEqual([
      404,
      "Pull request not found",
    ])
    expect(await refused(post("act", '{"act":"merge","threads":[]}'))).toEqual([
      400,
      "act must be one of done, unsubscribe",
    ])
    expect(await refused(post("act", '{"act":"done","threads":[]}'))).toEqual([
      400,
      "Missing threads",
    ])
    expect((await post("act", "{not json")).status).toBe(400)
    expect(await refused(post("undo", '{"batch":1}'))).toEqual([
      400,
      "batch must be a non-empty string",
    ])
    const seen = (body: object) => post("seen", JSON.stringify(body))
    expect(await refused(seen({ thread: 1, arrived: 1, items: [""] }))).toEqual([
      400,
      "items must be an array of non-empty strings",
    ])
    expect(await refused(seen({ thread: "1", arrived: 1, items: [] }))).toEqual([
      400,
      "thread must be a thread's id",
    ])
    expect(await refused(seen({ thread: 1, items: [] }))).toEqual([
      400,
      "arrived must be the id of the sighting the page has last",
    ])
    expect(await refused(seen({ thread: 1, arrived: "soon", items: [] }))).toEqual([
      400,
      "arrived must be the id of the sighting the page has last",
    ])

    const api = await fetch(`${base}/api/inbox`)
    expect(api.headers.get("cache-control")).toBe("no-store")
    expect(api.headers.get("x-content-type-options")).toBe("nosniff")
    await api.text()
    const css = await fetch(`${base}/style.css`, { method: "HEAD" })
    expect(css.headers.get("cache-control")).toBe("no-cache")
    expect(css.headers.get("x-content-type-options")).toBe("nosniff")
    expect(css.headers.get("content-security-policy")).toBeNull()
    const js = await fetch(`${base}/assets/index-B1x2Y3z4.js`, { method: "HEAD" })
    expect(js.status).toBe(200)
    expect(js.headers.get("cache-control")).toBe("public, max-age=31536000, immutable")
    expect((await fetch(`${base}/nope`)).status).toBe(404)
    expect((await fetch(`${base}/assets/nope.js`)).headers.get("cache-control")).toBe(
      "no-store",
    )
  })

  test("answers /api/health with the last sync's time and error, and starts no sync", async () => {
    captureLog()
    const { port, github } = await start()
    const listInbox = vi.spyOn(github, "listInbox")
    const health = async () => {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`)
      expect(res.status).toBe(200)
      return Health.parse(await res.json())
    }

    expect(await health()).toMatchObject({
      mode: "simulate",
      schemaVersion: SCHEMA_VERSION,
      syncedAt: null,
      error: null,
    })
    await inbox!.idle()
    expect(listInbox).not.toHaveBeenCalled()

    listInbox.mockRejectedValueOnce(new Error("Bad credentials"))
    await inbox!.sync(true)
    expect(await health()).toMatchObject({ syncedAt: null, error: "Bad credentials" })

    await inbox!.sync(true)
    const synced = await health()
    expect(synced.error).toBeNull()
    expect(Date.parse(synced.syncedAt ?? "")).not.toBeNaN()
    expect(synced.uptimeSeconds).toBeGreaterThanOrEqual(0)
  })

  test("logs each request once it is answered, refused ones and a long-poll included", async () => {
    const log = captureLog()
    inbox = new Inbox({
      store: new Store(":memory:", "simulate"),
      github: makeClient(),
      waitMs: 200,
    })
    const app = createApp({ inbox, staticDir: STATIC_DIR })
    const request = (
      path: string,
      init: { method?: string; host?: string; body?: string } = {},
    ) =>
      app.request(path, {
        method: init.method ?? "GET",
        headers: { host: init.host ?? "localhost", ...JSON_HEADERS },
        ...(init.body !== undefined && { body: init.body }),
      })
    await request("/api/inbox")
    await inbox.idle()
    const { version } = (await (await request("/api/inbox")).json()) as InboxView
    log.length = 0

    await request(`/api/inbox?since=${version}`)
    await request("/api/thread?id=1")
    await request("/", { host: "evil.example" })
    await request("/api/inbox?since=-1")
    await request("/api/thread?id=99")
    await request("/api/act", { method: "POST", body: "x".repeat(2 * 1024 * 1024) })
    expect(log).toEqual(
      [
        `GET /api/inbox\\?since=${version} 200`,
        "GET /api/thread\\?id=1 200",
        "GET / 403",
        "GET /api/inbox\\?since=-1 400",
        "GET /api/thread\\?id=99 404",
        "POST /api/act 413",
      ].map((line) => expect.stringMatching(new RegExp(`^${line} \\d+ms$`))),
    )
    // The long-poll's line has its whole wait
    expect(Number(log[0]!.match(/(\d+)ms$/)![1])).toBeGreaterThanOrEqual(190)
  })

  test("compresses responses when the client accepts it, including the long-poll", async () => {
    const { port } = await start()
    await inbox!.idle()
    const get = (path: string, encoding?: string, method = "GET") =>
      rawRequest(port, {
        method,
        path,
        headers: { host: "localhost", ...(encoding && { "accept-encoding": encoding }) },
      })

    for (const path of [
      "/",
      "/api/inbox",
      "/assets/index-B1x2Y3z4.js",
      "/assets/index-C5d6E7f8.css",
    ]) {
      const plain = await get(path)
      const gzipped = await get(path, "gzip, deflate, br")
      expect([plain.status, gzipped.status]).toEqual([200, 200])
      expect(plain.headers["content-encoding"]).toBeUndefined()
      expect(gzipped.headers["content-encoding"]).toBe("gzip")
      expect(gzipped.headers["vary"]).toContain("Accept-Encoding")
      expect(gzipped.body.length).toBeGreaterThan(0)
      if (path !== "/") expect(gzipped.body).toBe(plain.body)
    }
    const head = await get("/api/inbox", "gzip", "HEAD")
    expect(head.status).toBe(200)
    expect(head.body).toBe("")

    // A long-poll answers, compressed, once the inbox changes
    const { version } = JSON.parse((await get("/api/inbox")).body) as InboxView
    const poll = get(`/api/inbox?since=${version}`, "gzip")
    await new Promise((r) => setTimeout(r, 50))
    void inbox!.sync(true)
    const res = await poll
    expect(res.headers["content-encoding"]).toBe("gzip")
    expect((JSON.parse(res.body) as InboxView).version).toBeGreaterThan(version)
  })
})

describe("shutdown", () => {
  /** A script that serves the app over the fake client and exits on signals as main does */
  const script = () => {
    const src = (file: string) => JSON.stringify(new URL(file, import.meta.url).href)
    const hono = pathToFileURL(createRequire(import.meta.url).resolve("@hono/node-server"))
    return `
      import { serve } from ${JSON.stringify(hono.href)}
      import { makeFakeGitHub } from ${src("./fake-github.ts")}
      import { Inbox } from ${src("./inbox.ts")}
      import { createApp, exitOnSignals } from ${src("./server.ts")}
      import { Store } from ${src("./store.ts")}
      const inbox = new Inbox({
        store: new Store(":memory:", "simulate"),
        github: makeFakeGitHub().client,
      })
      const app = createApp({ inbox, staticDir: ${JSON.stringify(STATIC_DIR)} })
      const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) =>
        console.log(\`port \${info.port}\`),
      )
      exitOnSignals(server, inbox)
    `
  }

  test.each(["SIGTERM", "SIGINT"] as const)(
    "%s exits promptly with an idle keep-alive connection and a long-poll open",
    async (signal) => {
      const dir = mkdtempSync(join(tmpdir(), "sema-shutdown-"))
      writeFileSync(join(dir, "serve.ts"), script())
      const child = spawn(process.execPath, [join(dir, "serve.ts")], {
        cwd: fileURLToPath(new URL(".", import.meta.url)),
        stdio: ["ignore", "pipe", "inherit"],
      })
      const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)))
      const idle = new Agent({ keepAlive: true, maxSockets: 1 })
      const proxy = new Agent({ keepAlive: true, maxSockets: 1 })
      let polling = true
      try {
        const port = await new Promise<number>((resolve, reject) => {
          child.stdout.on("data", (b: Buffer) => {
            const m = /port (\d+)/.exec(b.toString())
            if (m) resolve(Number(m[1]))
          })
          child.on("exit", () => reject(new Error("The server exited")))
        })
        const first = await rawRequest(port, { path: "/api/inbox", agent: idle })
        let since = (JSON.parse(first.body) as InboxView).version
        // Like a proxy, the long-poll is sent again over the same connection as
        // soon as it is answered
        void (async () => {
          while (polling) {
            const res = await rawRequest(port, {
              path: `/api/inbox?since=${since}`,
              agent: proxy,
            }).catch(() => null)
            if (!res) return
            if (res.status === 200) since = (JSON.parse(res.body) as InboxView).version
          }
        })()
        await new Promise((r) => setTimeout(r, 200))

        child.kill(signal)
        const timeout = new Promise((r) => setTimeout(() => r("still running"), 4000))
        expect(await Promise.race([exited, timeout])).toBe(0)
      } finally {
        polling = false
        idle.destroy()
        proxy.destroy()
        if (child.exitCode === null) child.kill("SIGKILL")
        rmSync(dir, { recursive: true, force: true })
      }
    },
    10_000,
  )
})
