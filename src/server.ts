// HTTP layer for sema: logs each request, checks the Host header against an
// allowlist and Sec-Fetch-Site on POSTs, validates each route's input, calls
// Inbox, and serves the page at /, /done, /thread/<id>, and /thread/<id>/files,
// with the current inbox view in it, under a Content-Security-Policy, each
// login's avatar at /avatar/<login>, and the sync status at /api/health for
// monitoring. Responses are compressed when the client accepts it. The
// chained app's type is the page's typed API client.
// exitOnSignals closes the server and the inbox on SIGINT and SIGTERM.

import type { ServerType } from "@hono/node-server"
import { serveStatic } from "@hono/node-server/serve-static"
import { zValidator } from "@hono/zod-validator"
import { Hono, type ValidationTargets } from "hono"
import { bodyLimit } from "hono/body-limit"
import { compress } from "hono/compress"
import { HTTPException } from "hono/http-exception"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { z } from "zod"
import type { Inbox } from "./inbox.ts"
import { log } from "./log.ts"
import { CanonicalIso, GITHUB_LOGIN, USER_ACTS, type Health } from "./types.ts"

const MAX_BODY_BYTES = 1024 * 1024
const SHUTDOWN_GRACE_MS = 1000
/** A thread id in a page path: GitHub's are digits, and the fake client's are words */
const THREAD_ID = "[\\w-]+"
const THREAD_PAGE = `/thread/:id{${THREAD_ID}}`
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"]
/** How long the browser keeps an avatar, and a login's lack of one, before
 *  asking again. It may use one for a week more while it asks. */
const AVATAR_CACHE = "public, max-age=86400, stale-while-revalidate=604800"
const PAGE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src * data: blob:; media-src *; frame-src 'none'; object-src 'none'; base-uri 'self'; form-action 'self'"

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

/** Validate one input target, answering 400 with the first issue's message */
const valid = <T extends keyof ValidationTargets, S extends z.ZodType>(
  target: T,
  schema: S,
) =>
  zValidator(target, schema, (result, c) => {
    if (!result.success)
      return c.text(result.error.issues[0]?.message ?? "Bad request", 400)
  })

/** A `<script type="application/json">` block of `value`, with each character
 *  that could end the block or start markup written as a `\uXXXX` escape */
const dataBlock = (id: string, value: unknown) =>
  `<script type="application/json" id="${id}">${JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  )}</script>`

const nonEmpty = (message: string) => z.string({ error: message }).trim().min(1, message)

const SINCE_ERROR = "Invalid since parameter"
const InboxQuery = z.object({
  since: z
    .union([
      z.literal("").transform(() => null),
      z.coerce.number(SINCE_ERROR).int(SINCE_ERROR).min(0, SINCE_ERROR),
    ])
    .optional(),
})

/** A positive whole number in the query parameter `name` */
const positive = (name: string) => {
  const error = `Invalid ${name} parameter`
  return z.coerce.number(error).int(error).min(1, error)
}
const DoneQuery = z.object({
  before: positive("before").optional(),
  limit: positive("limit").default(50),
})

const THREADS_ERROR = "threads must be an array of { id, updatedAt }"
const ActBody = z.object({
  act: z.enum(USER_ACTS, `act must be one of ${USER_ACTS.join(", ")}`),
  // Each thread comes with the sighting (updatedAt) the page showed for it
  threads: z
    .array(
      z.object(
        {
          id: z.string(THREADS_ERROR).trim().min(1, THREADS_ERROR),
          updatedAt: z.string(THREADS_ERROR).pipe(CanonicalIso),
        },
        THREADS_ERROR,
      ),
      THREADS_ERROR,
    )
    .min(1, "Missing threads"),
})

const ITEMS_ERROR = "items must be an array of non-empty strings"
const UPDATED_AT_ERROR = "updatedAt must be the time of the sighting the page shows"
/** The thread whose page is open with its content for the sighting at
 *  `updatedAt`, and the items the user has seen on it */
const SeenBody = z.object({
  thread: nonEmpty("Missing thread"),
  updatedAt: z.string(UPDATED_AT_ERROR).pipe(CanonicalIso),
  items: z.array(z.string().min(1, ITEMS_ERROR), ITEMS_ERROR),
})

export function createApp(options: ServerOptions) {
  const { inbox } = options
  const hosts = new Set(LOCAL_HOSTS)
  for (const raw of options.allowedHosts ?? []) {
    const host = normalizeHost(raw)
    if (host) hosts.add(host)
  }

  return new Hono()
    .onError((err, c) =>
      c.text(err.message, err instanceof HTTPException ? err.status : 500),
    )
    .use(async (c, next) => {
      // The access log: one line per request once it is answered, refused
      // ones included, and a long-poll once it ends
      const started = performance.now()
      await next()
      const { pathname, search } = new URL(c.req.url)
      const ms = Math.round(performance.now() - started)
      log(`${c.req.method} ${pathname}${search} ${c.res.status} ${ms}ms`)
    })
    .use(async (c, next) => {
      c.header("x-content-type-options", "nosniff")
      c.header("cache-control", "no-store")
      const host = normalizeHost(c.req.header("host"))
      if (!host || !hosts.has(host)) return c.text("Forbidden host", 403)
      const site = c.req.header("sec-fetch-site")?.trim().toLowerCase()
      const sameOrigin = site === undefined || site === "same-origin" || site === "none"
      if (c.req.method !== "GET" && c.req.method !== "HEAD" && !sameOrigin) {
        return c.text("Forbidden cross-origin request", 403)
      }
      await next()
    })
    .use(compress())
    .use(
      bodyLimit({
        maxSize: MAX_BODY_BYTES,
        onError: (c) => c.text("Request body too large", 413),
      }),
    )
    .get("/api/health", (c) => {
      const health: Health = {
        ...inbox.health(),
        uptimeSeconds: Math.round(process.uptime()),
      }
      return c.json(health, 200)
    })
    .get("/api/inbox", valid("query", InboxQuery), async (c) => {
      const { since } = c.req.valid("query")
      return c.json(await inbox.view(since ?? null), 200)
    })
    .get(
      "/api/thread",
      valid("query", z.object({ id: nonEmpty("Missing id parameter") })),
      async (c) => {
        const content = await inbox.thread(c.req.valid("query").id)
        return content ? c.json(content, 200) : c.text("Thread not found", 404)
      },
    )
    .get(
      "/api/files",
      valid("query", z.object({ id: nonEmpty("Missing id parameter") })),
      async (c) => {
        const files = await inbox.files(c.req.valid("query").id)
        return files ? c.json(files, 200) : c.text("Pull request not found", 404)
      },
    )
    .get("/api/done", valid("query", DoneQuery), (c) => {
      const { before, limit } = c.req.valid("query")
      return c.json(inbox.done(before ?? null, limit), 200)
    })
    .post("/api/act", valid("json", ActBody), (c) => {
      const { threads, act } = c.req.valid("json")
      const acted = inbox.act(threads, act)
      if ("unknown" in acted) return c.json({ ok: false, unknown: acted.unknown }, 400)
      if ("stale" in acted) return c.json({ ok: false, stale: acted.stale }, 409)
      return c.json({ ok: true, batch: acted.batch, undoMs: acted.undoMs }, 200)
    })
    .post(
      "/api/undo",
      valid("json", z.object({ batch: nonEmpty("batch must be a non-empty string") })),
      (c) => {
        const threads = inbox.undo(c.req.valid("json").batch)
        return threads
          ? c.json({ ok: true, threads }, 200)
          : c.text("Too late to undo: it is past its deadline", 409)
      },
    )
    .post("/api/refresh", (c) => {
      void inbox.sync(true)
      return c.json({ ok: true }, 200)
    })
    .post("/api/seen", valid("json", SeenBody), (c) => {
      const { thread, updatedAt, items } = c.req.valid("json")
      return inbox.markSeen(thread, updatedAt, items)
        ? c.json({ ok: true }, 200)
        : c.text("Thread not found", 404)
    })
    .get("/avatar/:login", async (c) => {
      const login = c.req.param("login")
      const avatar = GITHUB_LOGIN.test(login) ? await inbox.avatar(login) : undefined
      if (avatar === undefined) return c.text("Avatar not found", 404)
      c.header("cache-control", AVATAR_CACHE)
      if (!avatar) return c.text("GitHub has no avatar for this login", 404)
      return c.body(avatar.bytes, 200, { "content-type": avatar.contentType })
    })
    .on("GET", ["/", "/done", THREAD_PAGE, `${THREAD_PAGE}/files`], async (c) => {
      // Read on each request, so the page from the latest build is served
      const page = await readFile(join(options.staticDir, "index.html"), "utf8")
      const view = dataBlock("inbox-view", await inbox.view())
      // A thread's page has its content too, when it can be had without GitHub
      const id = c.req.param("id")
      const thread = id ? await inbox.thread(id, { storedOnly: true }) : null
      const blocks = thread ? view + dataBlock("thread-content", thread) : view
      c.header("content-security-policy", PAGE_CSP)
      c.header("referrer-policy", "no-referrer")
      // A function as the replacement, so `$` patterns in the data stay as they are
      return c.html(page.replace("</body>", () => `${blocks}</body>`))
    })
    .get("/index.html", (c) =>
      // The built page goes out only with the view in it, at the paths above
      c.notFound(),
    )
    .use(
      serveStatic({
        root: options.staticDir,
        // The build puts content hashes in the names of the files in assets/
        onFound: (_, c) => {
          const hashed = c.req.path.startsWith("/assets/")
          c.header(
            "cache-control",
            hashed ? "public, max-age=31536000, immutable" : "no-cache",
          )
        },
      }),
    )
    .notFound((c) => c.text("Not found", 404))
}

export type AppType = ReturnType<typeof createApp>

/** On SIGINT or SIGTERM, stop accepting connections, close idle ones at once
 *  and the rest after a short grace period, and exit once the inbox is closed */
export function exitOnSignals(server: ServerType, inbox: Inbox) {
  let shuttingDown = false
  const shutdown = (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    log(`sema received ${signal}, shutting down`)
    // close() also closes idle keep-alive connections. Busy ones, such as a
    // long-poll or a proxy's reused connection, get a moment to answer.
    server.close()
    setTimeout(() => {
      if ("closeAllConnections" in server) server.closeAllConnections()
    }, SHUTDOWN_GRACE_MS).unref()
    // Exit once a GitHub request in flight is written. If that takes too
    // long, exit anyway: a request whose action isn't written is one sema
    // doesn't know about, and acting on the thread again repeats it.
    setTimeout(() => process.exit(0), 30_000).unref()
    void inbox.close().finally(() => process.exit(0))
  }

  process.on("SIGINT", () => shutdown("SIGINT"))
  process.on("SIGTERM", () => shutdown("SIGTERM"))
}
