// GitHub REST API client and token resolution.
//
// The token comes from SEMA_GITHUB_TOKEN, falling back to `gh auth token`.
// Tokens are never logged. Every request passes checkRequest just before the
// authenticated fetch: reads may only go to the API origin, and the only
// requests that change anything are the three notification-thread writes.

import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { match } from "ts-pattern"
import { z } from "zod"
import {
  canonicalIso,
  type Call,
  type ThreadNotification,
  type TimelineEvent,
} from "./types.ts"

const execFileAsync = promisify(execFile)
const API = "https://api.github.com"

const Login = z.object({ login: z.string() }).nullish()

/** GitHub subject fields used for issues, PRs, comments, and releases */
const Subject = z.object({
  html_url: z.string().nullish(),
  body: z.string().nullish(),
  body_html: z.string().nullish(),
  user: Login,
  author: Login,
  labels: z.array(z.object({ name: z.string() })).nullish(),
  state: z.string().nullish(),
  state_reason: z.string().nullish(),
  merged: z.boolean().nullish(),
  draft: z.boolean().nullish(),
  additions: z.number().optional(),
  deletions: z.number().nullish(),
  changed_files: z.number().nullish(),
})
export type Subject = z.infer<typeof Subject>

export interface Listing {
  threads: ThreadNotification[]
  lastModified: string | null
  pollSeconds: number
}

export type RateLimited = Error & { rateLimit: { retryAfterMs: number | null } }

/** A failed request. `rateLimit` is set when GitHub asked for a retry later,
 *  and `unknownOutcome` when no response came back, so a write may have landed. */
export const RequestError = z.object({
  message: z.string(),
  rateLimit: z.object({ retryAfterMs: z.number().or(z.nan()).nullable() }).optional(),
  unknownOutcome: z.boolean().optional(),
})

export interface GitHubClient {
  listInbox(since: string | null): Promise<Listing | null>
  getSubject(url: string): Promise<Subject | null>
  getTimeline(repo: string, number: number): Promise<TimelineEvent[]>
  getReviewComments(repo: string, number: number): Promise<TimelineEvent[]>
  viewer(): Promise<{ login: string; name: string | null }>
  myTeams(): Promise<string[]>
  write(op: Call, threadId: string): Promise<void>
}

const DONE_PATH = /^\/notifications\/threads\/[0-9]+$/
const SUBSCRIPTION_PATH = /^\/notifications\/threads\/[0-9]+\/subscription$/
const IGNORED_BODIES = ['{"ignored":true}', '{"ignored":false}']

/** Throw unless the request is a GET to the API origin or one of the three
 *  notification-thread writes, with no query, fragment, or other body. */
export function checkRequest(method: string, url: string, body: string | undefined) {
  const u = new URL(url)
  if (u.origin !== API || u.username || u.password) {
    throw new Error(`Refusing request outside ${API}`)
  }
  if (method === "GET" && body === undefined) return
  const exact = url === `${API}${u.pathname}`
  const allowed =
    exact &&
    ((method === "DELETE" && DONE_PATH.test(u.pathname) && body === undefined) ||
      (method === "PUT" &&
        SUBSCRIPTION_PATH.test(u.pathname) &&
        IGNORED_BODIES.includes(body!)))
  if (!allowed) throw new Error(`Refusing GitHub write ${method} ${u.pathname}`)
}

/** Method, URL, and body for one notification-thread write */
function writeRequest(op: Call, threadId: string) {
  if (!/^[0-9]+$/.test(threadId)) throw new Error("Refusing write: bad thread ID")
  const thread = `${API}/notifications/threads/${threadId}`
  return match(op)
    .with("done", () => ({ method: "DELETE", url: thread, body: undefined }))
    .with("unsubscribe", "subscribe", (op) => {
      const body = JSON.stringify({ ignored: op === "unsubscribe" })
      return { method: "PUT", url: `${thread}/subscription`, body }
    })
    .exhaustive((op) => {
      throw new Error(`Refusing write: unknown operation ${String(op)}`)
    })
}

const Notification = z
  .object({
    id: z.string(),
    reason: z.string(),
    unread: z.boolean(),
    updated_at: z.string(),
    repository: z.object({ full_name: z.string() }),
    subject: z.object({
      title: z.string(),
      type: z.string(),
      url: z.string().nullable(),
      latest_comment_url: z.string().nullable(),
    }),
  })
  .transform((n): ThreadNotification => ({
    id: n.id,
    reason: n.reason,
    unread: n.unread,
    updatedAt: canonicalIso(n.updated_at) ?? n.updated_at,
    repo: n.repository.full_name,
    subject: {
      title: n.subject.title,
      kind: n.subject.type,
      url: n.subject.url,
      latestCommentUrl: n.subject.latest_comment_url,
    },
  }))

/** Timeline event, review, commit, or review comment fields used for news */
const RawEvent = z.object({
  event: z.string().nullish(),
  id: z.number().nullish(),
  sha: z.string().nullish(),
  actor: Login,
  user: Login,
  created_at: z.string().nullish(),
  submitted_at: z.string().nullish(),
  body: z.string().nullish(),
  body_html: z.string().nullish(),
  html_url: z.string().nullish(),
  state: z.string().nullish(),
  message: z.string().nullish(),
  author: z.object({ name: z.string().nullish(), date: z.string().nullish() }).nullish(),
  requested_reviewer: Login,
  requested_team: z.object({ slug: z.string() }).nullish(),
  rename: z.object({ from: z.string(), to: z.string() }).nullish(),
  path: z.string().nullish(),
  line: z.number().nullish(),
  original_line: z.number().nullish(),
  diff_hunk: z.string().nullish(),
})
type RawEvent = z.infer<typeof RawEvent>

const User = z.object({ login: z.string(), name: z.string().nullish() })
const Team = z.object({ slug: z.string(), organization: z.object({ login: z.string() }) })

function eventOf(e: RawEvent, repo: string, event = e.event ?? ""): TimelineEvent {
  const org = repo.split("/")[0] ?? ""
  const requested =
    e.requested_reviewer?.login ??
    (e.requested_team?.slug
      ? org
        ? `${org}/${e.requested_team.slug}`
        : e.requested_team.slug
      : undefined)
  return {
    event,
    ...(e.id != null && { id: e.id }),
    ...(e.sha && { sha: e.sha }),
    who: (e.actor ?? e.user)?.login ?? e.author?.name ?? null,
    at: canonicalIso(e.created_at ?? e.submitted_at ?? e.author?.date),
    body: e.body ?? e.message ?? null,
    bodyHtml: e.body_html ?? null,
    url: e.html_url ?? null,
    ...(e.state && { state: e.state }),
    ...(requested && { requested }),
    ...(e.path && { path: e.path }),
    ...((e.line ?? e.original_line) && { line: (e.line ?? e.original_line)! }),
    ...(e.diff_hunk && { diffHunk: e.diff_hunk.split("\n").slice(-4).join("\n") }),
    ...(e.rename && { rename: { from: e.rename.from, to: e.rename.to } }),
  }
}

/** Resolve the GitHub token from SEMA_GITHUB_TOKEN or `gh auth token` */
export async function resolveToken(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  let token = env.SEMA_GITHUB_TOKEN?.trim() || ""
  if (!token) {
    try {
      const { stdout } = await execFileAsync("gh", ["auth", "token"], {
        encoding: "utf8",
      })
      token = stdout.trim()
    } catch {}
  }
  if (!token) {
    throw new Error(
      "No GitHub token found: set SEMA_GITHUB_TOKEN or sign in with `gh auth login`",
    )
  }
  return token
}

/** Create a GitHub REST API client using the supplied token */
export function createGitHubClient(
  token: string,
  fetchImpl: typeof fetch = fetch,
): GitHubClient {
  const ghFetch = async (
    url: string,
    init: RequestInit & { body?: string } = {},
  ): Promise<Response> => {
    const method = init.method ?? "GET"
    checkRequest(method, url, init.body)
    const headers = new Headers(init.headers)
    headers.set("authorization", `Bearer ${token}`)
    headers.set("x-github-api-version", "2022-11-28")
    headers.set("user-agent", "sema")
    if (init.body !== undefined && !headers.has("content-type")) {
      headers.set("content-type", "application/json")
    }
    return fetchImpl(url, {
      ...init,
      headers,
      ...(method !== "GET" && { redirect: "manual" }),
    }).catch((e: Error) => {
      throw Object.assign(new Error(`GitHub request failed: ${e.message}`), {
        unknownOutcome: true,
      })
    })
  }

  async function getAll<T>(first: string, schema: z.ZodType<T>): Promise<T[]> {
    const items: T[] = []
    let url: string | null = first
    while (url) {
      const res = await ghFetch(url, {
        headers: { accept: "application/vnd.github.full+json" },
      })
      if (!res.ok) throw new Error(`GitHub ${res.status} for ${url}: ${await res.text()}`)
      items.push(...z.array(schema).parse(await res.json()))
      url = res.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1] ?? null
    }
    return items
  }

  async function write(op: Call, threadId: string): Promise<void> {
    const { method, url, body } = writeRequest(op, threadId)
    const res = await ghFetch(url, {
      method,
      headers: { accept: "application/vnd.github+json" },
      ...(body !== undefined && { body }),
    })
    if (res.ok) return
    const text = await res.text()
    const error = new Error(`GitHub ${res.status} for ${op} ${threadId}: ${text}`)
    const after = res.headers.get("retry-after")
    const reset = res.headers.get("x-ratelimit-reset")
    if (after) {
      throw Object.assign(error, {
        rateLimit: { retryAfterMs: Number(after) * 1000 },
      })
    }
    if (res.headers.get("x-ratelimit-remaining") === "0" && reset) {
      throw Object.assign(error, {
        rateLimit: { retryAfterMs: Number(reset) * 1000 - Date.now() },
      })
    }
    if (res.status === 429 || (res.status === 403 && /rate limit/i.test(text))) {
      throw Object.assign(error, { rateLimit: { retryAfterMs: null } })
    }
    throw error
  }

  return {
    async listInbox(since: string | null): Promise<Listing | null> {
      const threads: ThreadNotification[] = []
      let url: string | null = `${API}/notifications?all=true&is_done=false&per_page=50`
      let first: Response | null = null
      while (url) {
        const res = await ghFetch(url, {
          headers: {
            accept: "application/vnd.github+json",
            ...(!first && since && { "if-modified-since": since }),
          },
        })
        if (res.status === 304) return null
        if (!res.ok) {
          throw new Error(`GitHub ${res.status} listing notifications: ${await res.text()}`)
        }
        first ??= res
        threads.push(...z.array(Notification).parse(await res.json()))
        url = res.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1] ?? null
      }
      return {
        threads,
        lastModified: first!.headers.get("last-modified"),
        pollSeconds: Number(first!.headers.get("x-poll-interval")) || 60,
      }
    },

    async getSubject(url: string): Promise<Subject | null> {
      const res = await ghFetch(url, {
        headers: { accept: "application/vnd.github.full+json" },
      })
      if (res.status === 404 || res.status === 410) return null
      if (!res.ok) throw new Error(`GitHub ${res.status} for ${url}: ${await res.text()}`)
      return Subject.parse(await res.json())
    },

    async getTimeline(repo: string, number: number): Promise<TimelineEvent[]> {
      const raw = await getAll(
        `${API}/repos/${repo}/issues/${number}/timeline?per_page=100`,
        RawEvent,
      )
      return raw.map((e) => eventOf(e, repo))
    },

    async getReviewComments(repo: string, number: number): Promise<TimelineEvent[]> {
      const raw = await getAll(
        `${API}/repos/${repo}/pulls/${number}/comments?per_page=100`,
        RawEvent,
      )
      return raw.map((e) => eventOf(e, repo, "review_comment"))
    },

    async viewer() {
      const res = await ghFetch(`${API}/user`, {
        headers: { accept: "application/vnd.github+json" },
      })
      if (!res.ok) throw new Error(`GitHub ${res.status} for /user: ${await res.text()}`)
      const user = User.parse(await res.json())
      return { login: user.login, name: user.name ?? null }
    },

    async myTeams(): Promise<string[]> {
      const raw = await getAll(`${API}/user/teams?per_page=100`, Team)
      return raw.map((t) => `${t.organization.login}/${t.slug}`)
    },

    write,
  }
}
