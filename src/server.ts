// Local HTTP server for sema: enforces Host allowlist, Sec-Fetch-Site on POSTs,
// and Content-Security-Policy on the HTML page, and serves /api/* JSON routes
// plus static UI assets.

import { readFile } from "node:fs/promises"
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http"
import { join } from "node:path"
import type { Inbox } from "./inbox.ts"
import {
  isRecord,
  OPEN_WHATS,
  USER_ACTS,
  type OpenWhat,
  type ShownThread,
  type UserAct,
} from "./types.ts"

const MAX_BODY_BYTES = 1024 * 1024
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"]
const PAGE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src * data: blob:; media-src *; frame-src 'none'; object-src 'none'; base-uri 'self'; form-action 'self'"

const STATIC_FILES: Readonly<
  Record<string, { file: string; type: string; html?: boolean }>
> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8", html: true },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8", html: true },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
  "/github-markdown.min.css": {
    file: "github-markdown.min.css",
    type: "text/css; charset=utf-8",
  },
}

export interface ServerOptions {
  inbox: Inbox
  staticDir: string
  allowedHosts?: string[]
}

/** Extract lowercase hostname (preserving brackets for IPv6) from a Host header */
export function normalizeHost(raw: string | undefined): string | null {
  if (!raw) return null
  const value = raw.trim().toLowerCase()
  if (!value || /\s/.test(value)) return null
  if (value.startsWith("[")) {
    const end = value.indexOf("]")
    if (end === -1) return null
    const rest = value.slice(end + 1)
    if (rest && !/^:\d+$/.test(rest)) return null
    return value.slice(0, end + 1)
  }
  const colon = value.indexOf(":")
  if (colon === -1) return value
  const port = value.slice(colon + 1)
  if (!/^\d+$/.test(port)) return null
  return value.slice(0, colon)
}

function allowedHostSet(configured: readonly string[] = []): Set<string> {
  const set = new Set<string>(LOCAL_HOSTS)
  for (const raw of configured) {
    const host = normalizeHost(raw)
    if (host) set.add(host)
  }
  return set
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const data = JSON.stringify(body)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  })
  res.end(data)
}

function sendText(res: ServerResponse, status: number, text: string) {
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  })
  res.end(text)
}

async function readJsonBody(
  req: IncomingMessage,
): Promise<
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; status: number; message: string }
> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer)
    total += buf.length
    if (total > MAX_BODY_BYTES) {
      return { ok: false, status: 413, message: "Request body too large" }
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString("utf8").trim()
  if (!text) return { ok: true, value: {} }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, status: 400, message: "Invalid JSON body" }
  }
  if (!isRecord(parsed)) {
    return { ok: false, status: 400, message: "JSON body must be an object" }
  }
  return { ok: true, value: parsed }
}

function checkSecFetchSite(req: IncomingMessage): boolean {
  const raw = req.headers["sec-fetch-site"]
  if (raw === undefined) return true
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim().toLowerCase()
  return value === "same-origin" || value === "none"
}

export function createServer(options: ServerOptions): Server {
  const { inbox, staticDir } = options
  const hosts = allowedHostSet(options.allowedHosts)

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const host = normalizeHost(req.headers.host)
    if (!host || !hosts.has(host)) {
      sendText(res, 403, "Forbidden host")
      return
    }

    const method = req.method ?? "GET"
    if (method !== "GET" && method !== "HEAD" && !checkSecFetchSite(req)) {
      sendText(res, 403, "Forbidden cross-origin request")
      return
    }

    let url: URL
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1")
    } catch {
      sendText(res, 400, "Invalid URL")
      return
    }
    const { pathname } = url

    // Static assets
    if (method === "GET" || method === "HEAD") {
      const asset = STATIC_FILES[pathname]
      if (asset) {
        try {
          const content = await readFile(join(staticDir, asset.file))
          res.writeHead(200, {
            "content-type": asset.type,
            "cache-control": "no-cache",
            "x-content-type-options": "nosniff",
            ...(asset.html && {
              "content-security-policy": PAGE_CSP,
              "referrer-policy": "no-referrer",
            }),
          })
          res.end(method === "HEAD" ? undefined : content)
        } catch {
          sendText(res, 500, "Failed to read static asset")
        }
        return
      }
    }

    // API routes
    if (method === "GET" && pathname === "/api/inbox") {
      const rawSince = url.searchParams.get("since")
      let since: number | null = null
      if (rawSince !== null && rawSince !== "") {
        const parsed = Number(rawSince)
        if (!Number.isInteger(parsed) || parsed < 0) {
          sendText(res, 400, "Invalid since parameter")
          return
        }
        since = parsed
      }
      const view = await inbox.view(since)
      sendJson(res, 200, view)
      return
    }

    if (method === "GET" && pathname === "/api/thread") {
      const id = url.searchParams.get("id")?.trim()
      if (!id) {
        sendText(res, 400, "Missing id parameter")
        return
      }
      const content = await inbox.thread(id)
      if (!content) {
        sendText(res, 404, "Thread not found")
        return
      }
      sendJson(res, 200, content)
      return
    }

    if (method === "POST" && pathname === "/api/act") {
      const body = await readJsonBody(req)
      if (!body.ok) {
        sendText(res, body.status, body.message)
        return
      }
      // Each thread comes with the sighting (updatedAt) the page showed for it
      const { act, threads } = body.value
      if (typeof act !== "string" || !(USER_ACTS as readonly string[]).includes(act)) {
        sendText(res, 400, `act must be one of ${USER_ACTS.join(", ")}`)
        return
      }
      const shown: ShownThread[] = []
      for (const item of Array.isArray(threads) ? threads : []) {
        const { id, updatedAt } = isRecord(item) ? item : {}
        if (typeof id !== "string" || !id.trim() || typeof updatedAt !== "string") {
          sendText(res, 400, "threads must be an array of { id, updatedAt }")
          return
        }
        shown.push({ id: id.trim(), updatedAt })
      }
      if (!shown.length) {
        sendText(res, 400, "Missing threads")
        return
      }
      const { batch, stale } = inbox.act(shown, act as UserAct)
      if (stale.length) sendJson(res, 409, { ok: false, stale })
      else sendJson(res, 200, { ok: true, batch })
      return
    }

    if (method === "POST" && pathname === "/api/undo") {
      const body = await readJsonBody(req)
      if (!body.ok) {
        sendText(res, body.status, body.message)
        return
      }
      let ids: number[] | null = null
      if (body.value.ids !== undefined && body.value.ids !== null) {
        if (
          !Array.isArray(body.value.ids) ||
          !body.value.ids.every((n) => typeof n === "number" && Number.isInteger(n))
        ) {
          sendText(res, 400, "ids must be an array of integers")
          return
        }
        ids = body.value.ids
      }
      const threads = inbox.undo(ids)
      sendJson(res, 200, { ok: true, threads: threads ?? [] })
      return
    }

    if (method === "POST" && pathname === "/api/refresh") {
      inbox.sync(true)
      sendJson(res, 200, { ok: true })
      return
    }

    if (method === "POST" && pathname === "/api/seen") {
      const body = await readJsonBody(req)
      if (!body.ok) {
        sendText(res, body.status, body.message)
        return
      }
      const { thread, items } = body.value
      if (typeof thread !== "string" || !thread.trim()) {
        sendText(res, 400, "Missing thread")
        return
      }
      if (
        !Array.isArray(items) ||
        !items.every((k) => typeof k === "string" && k.length > 0)
      ) {
        sendText(res, 400, "items must be an array of non-empty strings")
        return
      }
      if (!inbox.markSeen(thread.trim(), items)) {
        sendText(res, 404, "Thread not found")
        return
      }
      sendJson(res, 200, { ok: true })
      return
    }

    if (method === "POST" && pathname === "/api/opened") {
      const body = await readJsonBody(req)
      if (!body.ok) {
        sendText(res, body.status, body.message)
        return
      }
      const { thread, what, item } = body.value
      if (typeof thread !== "string" || !thread.trim()) {
        sendText(res, 400, "Missing thread")
        return
      }
      if (typeof what !== "string" || !(OPEN_WHATS as readonly string[]).includes(what)) {
        sendText(res, 400, `what must be one of ${OPEN_WHATS.join(", ")}`)
        return
      }
      if (item !== undefined && item !== null && typeof item !== "string") {
        sendText(res, 400, "item must be a string")
        return
      }
      if (!inbox.recordOpen(thread.trim(), what as OpenWhat, item ?? null)) {
        sendText(res, 404, "Thread not found")
        return
      }
      sendJson(res, 200, { ok: true })
      return
    }

    sendText(res, 404, "Not found")
  }

  return createHttpServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : "Internal server error"
      if (!res.headersSent) sendText(res, 500, message)
      else res.end()
    })
  })
}
