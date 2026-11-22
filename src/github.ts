// GitHub REST API client and token resolution.
//
// Notifications endpoints (/notifications*) can use a separate token
// (SEMA_GITHUB_NOTIFICATIONS_TOKEN) when set; all other endpoints use
// SEMA_GITHUB_TOKEN, falling back to `gh auth token`. Tokens are never logged.

import { execFile } from "node:child_process"
import { promisify } from "node:util"
import {
  canonicalIso,
  type ReviewState,
  type ThreadKind,
  type ThreadNotification,
  type TimelineEvent,
} from "./types.ts"

const execFileAsync = promisify(execFile)
const API = "https://api.github.com"

export interface GitHubTokens {
  token: string
  notificationsToken: string | null
}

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

export interface GitHubClient {
  listInbox(since: string | null): Promise<Listing | null>
  getSubject(url: string): Promise<Subject | null>
  getTimeline(repo: string, number: number): Promise<TimelineEvent[]>
  getReviewComments(repo: string, number: number): Promise<TimelineEvent[]>
  viewer(): Promise<string>
  myTeams(): Promise<string[]>
  markDone(id: string): Promise<void>
  unsubscribe(id: string): Promise<void>
  subscribe(id: string): Promise<void>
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

/** Resolve GitHub tokens from environment variables or `gh auth token` */
export async function resolveTokens(
  env: NodeJS.ProcessEnv = process.env,
): Promise<GitHubTokens> {
  const notificationsToken = env.SEMA_GITHUB_NOTIFICATIONS_TOKEN?.trim() || null
  let token = env.SEMA_GITHUB_TOKEN?.trim() || ""
  if (!token) {
    try {
      const { stdout } = await execFileAsync("gh", ["auth", "token"], {
        encoding: "utf8",
      })
      token = stdout.trim()
    } catch {
      throw new Error(
        "No GitHub token found: set SEMA_GITHUB_TOKEN or sign in with `gh auth login`",
      )
    }
  }
  if (!token) {
    throw new Error(
      "No GitHub token found: set SEMA_GITHUB_TOKEN or sign in with `gh auth login`",
    )
  }
  return { token, notificationsToken }
}

function isNotificationsUrl(url: string): boolean {
  try {
    const { pathname } = new URL(url)
    return pathname === "/notifications" || pathname.startsWith("/notifications/")
  } catch {
    return false
  }
}

/** Create a GitHub REST API client using the supplied token(s) */
export function createGitHubClient(
  tokens: GitHubTokens,
  fetchImpl: typeof fetch = fetch,
): GitHubClient {
  const ghFetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const authToken =
      isNotificationsUrl(url) && tokens.notificationsToken
        ? tokens.notificationsToken
        : tokens.token
    const headers = new Headers(init.headers)
    headers.set("authorization", `Bearer ${authToken}`)
    headers.set("x-github-api-version", "2022-11-28")
    headers.set("user-agent", "sema")
    if (init.body !== undefined && !headers.has("content-type")) {
      headers.set("content-type", "application/json")
    }
    return fetchImpl(url, { ...init, headers })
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

  async function write(method: string, path: string, body?: unknown): Promise<void> {
    const res = await ghFetch(`${API}${path}`, {
      method,
      headers: { accept: "application/vnd.github+json" },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    })
    if (res.ok) return
    const text = await res.text()
    const error = new Error(`GitHub ${res.status} for ${method} ${path}: ${text}`)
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

    async viewer(): Promise<string> {
      const res = await ghFetch(`${API}/user`, {
        headers: { accept: "application/vnd.github+json" },
      })
      if (!res.ok) throw new Error(`GitHub ${res.status} for /user: ${await res.text()}`)
      return ((await res.json()) as { login: string }).login
    },

    async myTeams(): Promise<string[]> {
      const raw = await getAll<{ slug: string; organization: { login: string } }>(
        `${API}/user/teams?per_page=100`,
      )
      return raw.map((t) => `${t.organization.login}/${t.slug}`)
    },

    markDone: (id: string) => write("DELETE", `/notifications/threads/${id}`),
    unsubscribe: (id: string) =>
      write("PUT", `/notifications/threads/${id}/subscription`, { ignored: true }),
    subscribe: (id: string) =>
      write("PUT", `/notifications/threads/${id}/subscription`, { ignored: false }),
  }
}
