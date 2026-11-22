// GitHub REST API client and token resolution.
//
// The token comes from SEMA_GITHUB_TOKEN, falling back to `gh auth token`.
// Tokens are never logged. Every request passes checkRequest just before the
// authenticated fetch: reads may only go to the API origin, and the only
// requests that change anything are the three notification-thread writes.

import { execFile } from "node:child_process"
import { promisify } from "node:util"
import {
  canonicalIso,
  type Call,
  type ReviewState,
  type ThreadKind,
  type ThreadNotification,
  type TimelineEvent,
} from "./types.ts"

const execFileAsync = promisify(execFile)
const API = "https://api.github.com"

/** Raw GitHub subject fields used for issues, PRs, comments, and releases */
export interface Subject {
  html_url?: string
  body?: string | null
  body_html?: string | null
  user?: { login: string } | null
  author?: { login: string } | null
  labels?: { name: string }[]
  state?: string
  state_reason?: string | null
  merged?: boolean
  merged_by?: { login: string } | null
  draft?: boolean
  additions?: number
  deletions?: number
  changed_files?: number
}

export interface Listing {
  threads: ThreadNotification[]
  lastModified: string | null
  pollSeconds: number
}

export type RateLimited = Error & { rateLimit: { retryAfterMs: number | null } }

/** A failed request. `rateLimit` is set when GitHub asked for a retry later,
 *  and `unknownOutcome` when no response came back, so a write may have landed. */
export type RequestError = Error & Partial<RateLimited> & { unknownOutcome?: boolean }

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
  if (op === "done") return { method: "DELETE", url: thread, body: undefined }
  if (op === "unsubscribe" || op === "subscribe") {
    const body = JSON.stringify({ ignored: op === "unsubscribe" })
    return { method: "PUT", url: `${thread}/subscription`, body }
  }
  throw new Error(`Refusing write: unknown operation ${String(op)}`)
}

interface RawNotification {
  id: string
  reason: string
  unread: boolean
  updated_at: string
  repository: { full_name: string }
  subject: {
    title: string
    type: string
    url: string | null
    latest_comment_url: string | null
  }
}

interface RawEvent {
  event?: string
  id?: number | null
  sha?: string
  actor?: { login: string } | null
  user?: { login: string } | null
  created_at?: string
  submitted_at?: string
  body?: string | null
  body_html?: string | null
  html_url?: string
  state?: string
  message?: string
  author?: { name?: string; date?: string }
  requested_reviewer?: { login: string } | null
  requested_team?: { slug: string } | null
  rename?: { from: string; to: string } | null
  path?: string
  line?: number | null
  original_line?: number | null
  diff_hunk?: string
}

function normalizeNotification(n: RawNotification): ThreadNotification {
  return {
    id: n.id,
    reason: n.reason,
    unread: n.unread,
    updatedAt: canonicalIso(n.updated_at) ?? n.updated_at,
    repo: n.repository.full_name,
    subject: {
      title: n.subject.title,
      kind: n.subject.type as ThreadKind,
      url: n.subject.url,
      latestCommentUrl: n.subject.latest_comment_url,
    },
  }
}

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
    ...(e.state && { state: e.state as ReviewState }),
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

  async function getAll<T>(first: string): Promise<T[]> {
    const items: T[] = []
    let url: string | null = first
    while (url) {
      const res = await ghFetch(url, {
        headers: { accept: "application/vnd.github.full+json" },
      })
      if (!res.ok) throw new Error(`GitHub ${res.status} for ${url}: ${await res.text()}`)
      items.push(...((await res.json()) as T[]))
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
      }) as RateLimited
    }
    if (res.headers.get("x-ratelimit-remaining") === "0" && reset) {
      throw Object.assign(error, {
        rateLimit: { retryAfterMs: Number(reset) * 1000 - Date.now() },
      }) as RateLimited
    }
    if (res.status === 429 || (res.status === 403 && /rate limit/i.test(text))) {
      throw Object.assign(error, { rateLimit: { retryAfterMs: null } }) as RateLimited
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
        const page = (await res.json()) as RawNotification[]
        for (const n of page) threads.push(normalizeNotification(n))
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
      return (await res.json()) as Subject
    },

    async getTimeline(repo: string, number: number): Promise<TimelineEvent[]> {
      const raw = await getAll<RawEvent>(
        `${API}/repos/${repo}/issues/${number}/timeline?per_page=100`,
      )
      return raw.map((e) => eventOf(e, repo))
    },

    async getReviewComments(repo: string, number: number): Promise<TimelineEvent[]> {
      const raw = await getAll<RawEvent>(
        `${API}/repos/${repo}/pulls/${number}/comments?per_page=100`,
      )
      return raw.map((e) => eventOf(e, repo, "review_comment"))
    },

    async viewer() {
      const res = await ghFetch(`${API}/user`, {
        headers: { accept: "application/vnd.github+json" },
      })
      if (!res.ok) throw new Error(`GitHub ${res.status} for /user: ${await res.text()}`)
      const user = (await res.json()) as { login: string; name?: string | null }
      return { login: user.login, name: user.name ?? null }
    },

    async myTeams(): Promise<string[]> {
      const raw = await getAll<{ slug: string; organization: { login: string } }>(
        `${API}/user/teams?per_page=100`,
      )
      return raw.map((t) => `${t.organization.login}/${t.slug}`)
    },

    write,
  }
}
