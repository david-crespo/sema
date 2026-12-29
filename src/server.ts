// HTTP layer for sema: logs each request, checks the Host header against an
// allowlist and Sec-Fetch-Site on POSTs, validates each route's input, calls
// Inbox, and serves the page at /, /done, /thread/<id>, /thread/<id>/files, and
// /thread/<id>/api, with the current inbox view in it, under a
// Content-Security-Policy, and the sync status at /api/health for monitoring. Responses are compressed when
// the client accepts it. The chained app's type is the page's typed API client.
// exitOnSignals closes the server, sends the held actions, and closes the
// inbox on SIGINT and SIGTERM.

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
import {
  CommitSha,
  errorMessage,
  MergeMethod,
  USER_ACTS,
  type CommentRef,
  type Health,
} from "./types.ts"

const MAX_BODY_BYTES = 1024 * 1024
const SHUTDOWN_GRACE_MS = 1000
/** A thread's page, by sema's id for the thread */
const THREAD_PAGE = "/thread/:id{[0-9]+}"
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"]
const PAGE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src * data: blob:; media-src *; frame-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'"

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
  /** Present when the page isn't in view */
  hidden: z.string().optional(),
})

/** A positive whole number in the query parameter `name` */
const positive = (name: string) => {
  const error = `Invalid ${name} parameter`
  return z.coerce.number(error).int(error).min(1, error)
}

/** A query with a thread's id */
const ThreadQuery = z.object({ id: positive("id") })
const ITEM_ERROR = "item must be the key of a comment or review comment"
/** A query with a thread's id and the key of one of its comments or review
 *  comments, such as `commented:123` */
const ReactorsQuery = ThreadQuery.extend({
  item: z
    .string(ITEM_ERROR)
    .regex(/^(commented|review_comment):[0-9]+$/, ITEM_ERROR)
    .transform((key): CommentRef => {
      const [event, id] = key.split(":")
      return { event: event === "commented" ? event : "review_comment", id: Number(id) }
    }),
})
const DoneQuery = z.object({
  before: positive("before").optional(),
  limit: positive("limit").default(50),
})

const THREADS_ERROR = "threads must be an array of { id, arrived }"
const ActBody = z.object({
  act: z.enum(USER_ACTS, `act must be one of ${USER_ACTS.join(", ")}`),
  // Each thread comes with its sighting that had arrived last when the page
  // showed it
  threads: z
    .array(
      z.object(
        {
          id: z.number(THREADS_ERROR).int(THREADS_ERROR).min(1, THREADS_ERROR),
          arrived: z.number(THREADS_ERROR).int(THREADS_ERROR).min(1, THREADS_ERROR),
        },
        THREADS_ERROR,
      ),
      THREADS_ERROR,
    )
    .min(1, "Missing threads"),
})

const THREAD_ERROR = "thread must be a thread's id"
const ITEMS_ERROR = "items must be an array of non-empty strings"
const ARRIVED_ERROR = "arrived must be the id of the sighting the page has last"
/** The thread whose failed-action error the user dismissed */
const DismissBody = z.object({
  thread: z.number(THREAD_ERROR).int(THREAD_ERROR).min(1, THREAD_ERROR),
})

/** The thread whose page is open with its content for when its sighting
 *  `arrived` had arrived last, and the items the user has seen on it */
const SeenBody = z.object({
  thread: z.number(THREAD_ERROR).int(THREAD_ERROR).min(1, THREAD_ERROR),
  arrived: z.number(ARRIVED_ERROR).int(ARRIVED_ERROR).min(1, ARRIVED_ERROR),
  items: z.array(z.string().min(1, ITEMS_ERROR), ITEMS_ERROR),
})

const SHA_ERROR = "sha must be a commit's full hex SHA"
/** A merge of the pull request `thread` at its head commit `sha` */
const MergeBody = z.object({
  thread: z.number(THREAD_ERROR).int(THREAD_ERROR).min(1, THREAD_ERROR),
  sha: z.string(SHA_ERROR).refine((s) => CommitSha.safeParse(s).success, SHA_ERROR),
  method: z.enum(
    MergeMethod.options,
    `method must be one of ${MergeMethod.options.join(", ")}`,
  ),
})

/** Enabling or disabling the auto-merge of the pull request `thread` */
const AutoMergeBody = z.object({
  thread: z.number(THREAD_ERROR).int(THREAD_ERROR).min(1, THREAD_ERROR),
  enable: z.boolean("enable must be true or false"),
  sha: CommitSha.nullish(),
})

/** Throw GitHub's error, or any other from asking it, as a 502 */
const upstream = (e: unknown): never => {
  throw new HTTPException(502, { message: errorMessage(e) })
}

/** The build of a built page (see InboxView): the path of its entry script */
const buildOf = (page: string) =>
  /<script type="module"[^>]*\ssrc="([^"]+)"/.exec(page)?.[1] ?? null

export function createApp(options: ServerOptions) {
  const { inbox } = options
  // Read on each request, so the page from the latest build is served, and
  // the inbox view has that build
  const readPage = () => readFile(join(options.staticDir, "index.html"), "utf8")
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
      // The server can't see the external origin behind an HTTPS proxy, so writes
      // need the browser's Fetch Metadata.
      const read = c.req.method === "GET" || c.req.method === "HEAD"
      if (!read && c.req.header("sec-fetch-site") !== "same-origin") {
        return c.text("Writes require Sec-Fetch-Site: same-origin", 403)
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
      const { since, hidden } = c.req.valid("query")
      const view = await inbox.view(since ?? null, hidden !== undefined)
      // A server with no built page, as in tests, has no build
      const build = buildOf(await readPage().catch(() => ""))
      return c.json({ ...view, build }, 200)
    })
    .get("/api/thread", valid("query", ThreadQuery), async (c) => {
      const content = await inbox.pages.thread(c.req.valid("query").id)
      return content ? c.json(content, 200) : c.text("Thread not found", 404)
    })
    .get("/api/files", valid("query", ThreadQuery), async (c) => {
      const files = await inbox.pages.files(c.req.valid("query").id)
      return files ? c.json(files, 200) : c.text("Pull request not found", 404)
    })
    .get("/api/api-diff", valid("query", ThreadQuery), async (c) => {
      const diff = await inbox.apiDiffs.diff(c.req.valid("query").id).catch(upstream)
      return c.json(diff, 200)
    })
    .get("/api/done", valid("query", DoneQuery), (c) => {
      const { before, limit } = c.req.valid("query")
      return c.json(inbox.done(before ?? null, limit), 200)
    })
    .get("/api/merge", valid("query", ThreadQuery), async (c) => {
      const info = await inbox.pulls.mergeInfo(c.req.valid("query").id).catch(upstream)
      if (!info) return c.text("Thread not found", 404)
      if ("refused" in info) return c.text(info.refused, 400)
      return c.json(info, 200)
    })
    .get("/api/reactions", valid("query", ReactorsQuery), async (c) => {
      const { id, item } = c.req.valid("query")
      const reactors = await inbox.pages.reactors(id, item).catch(upstream)
      return reactors ? c.json(reactors, 200) : c.text("Thread not found", 404)
    })
    .post("/api/merge", valid("json", MergeBody), async (c) => {
      const { thread, sha, method } = c.req.valid("json")
      const merged = await inbox.pulls.merge(thread, sha, method).catch(upstream)
      if (!merged) return c.text("Thread not found", 404)
      if ("refused" in merged) return c.text(merged.refused, 400)
      return c.json(merged, 200)
    })
    .post("/api/auto-merge", valid("json", AutoMergeBody), async (c) => {
      const { thread, enable, sha } = c.req.valid("json")
      const result = await inbox.pulls.autoMerge(thread, enable, sha).catch(upstream)
      if (!result) return c.text("Thread not found", 404)
      if ("refused" in result) return c.text(result.refused, 400)
      return c.json(result, 200)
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
    .post("/api/dismiss", valid("json", DismissBody), (c) => {
      inbox.dismiss(c.req.valid("json").thread)
      return c.json({ ok: true }, 200)
    })
    .post("/api/refresh", (c) => {
      void inbox.sync(true)
      return c.json({ ok: true }, 200)
    })
    .post("/api/sync", (c) => {
      inbox.wake()
      return c.json({ ok: true }, 200)
    })
    .post("/api/seen", valid("json", SeenBody), (c) => {
      const { thread, arrived, items } = c.req.valid("json")
      return inbox.markSeen(thread, arrived, items)
        ? c.json({ ok: true }, 200)
        : c.text("Thread not found", 404)
    })
    .on("GET", ["/", "/done", THREAD_PAGE, `${THREAD_PAGE}/:tab{files|api}`], async (c) => {
      const page = await readPage()
      const view = dataBlock("inbox-view", {
        ...(await inbox.view()),
        build: buildOf(page),
      })
      // A thread's page has its content too, when it can be had without GitHub
      const id = c.req.param("id")
      const thread = id ? await inbox.pages.thread(Number(id), { storedOnly: true }) : null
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
 *  and the rest after a short grace period, send the held actions, and exit
 *  once the inbox is closed */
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
    // Exit once the held actions are sent and written. If that takes too
    // long, exit anyway: a request whose action isn't written is one sema
    // doesn't know about, and acting on the thread again repeats it.
    setTimeout(() => process.exit(0), 30_000).unref()
    void inbox
      .flush()
      .finally(() => inbox.close())
      .finally(() => process.exit(0))
  }

  process.on("SIGINT", () => shutdown("SIGINT"))
  process.on("SIGTERM", () => shutdown("SIGTERM"))
}
