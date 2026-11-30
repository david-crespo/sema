// GitHub API client and token resolution.
//
// A GET under /repos/{owner}/ uses that owner's read-only token when there is
// one, and the one GraphQL query, for a pull request's review threads, uses
// it always. Every other request, including all writes and everything under
// /notifications, uses the notifications token: SEMA_NOTIFICATIONS_TOKEN, or
// without it SEMA_GITHUB_TOKEN or `gh auth token`. Tokens are never logged.
// Every request passes checkRequest and checkToken just before the
// authenticated fetch: requests may only go to the API origin, the only
// requests that change anything are the two notification-thread writes, the
// only POST is the review-thread query, which carries only a read token, and
// any other request but a GET carries only the notifications token.

import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { match } from "ts-pattern"
import { z } from "zod"
import { logError } from "./log.ts"
import {
  CanonicalIso,
  type ActionKind,
  type ChangedFile,
  type ThreadNotification,
  type TimelineEvent,
  type Mode,
  type WorkflowRun,
} from "./types.ts"

const execFileAsync = promisify(execFile)
const API = "https://api.github.com"

const Login = z.object({ login: z.string() }).nullish()

/** GitHub subject fields used for issues, PRs, comments, and releases */
const Subject = z.object({
  html_url: z.string().nullish(),
  title: z.string().nullish(),
  body: z.string().nullish(),
  body_html: z.string().nullish(),
  user: Login,
  author: Login,
  created_at: z.string().nullish(),
  /** When a release was published. Its `created_at` is its commit's time. */
  published_at: z.string().nullish(),
  labels: z.array(z.object({ name: z.string() })).nullish(),
  state: z.string().nullish(),
  state_reason: z.string().nullish(),
  merged: z.boolean().nullish(),
  draft: z.boolean().nullish(),
  additions: z.number().optional(),
  deletions: z.number().nullish(),
  changed_files: z.number().nullish(),
  head: z.object({ sha: z.string() }).nullish(),
  /** On the issue of a pull request */
  pull_request: z.object({ merged_at: z.string().nullish() }).nullish(),
})
export type Subject = z.infer<typeof Subject>

export interface Listing {
  threads: ThreadNotification[]
  lastModified: string | null
  pollSeconds: number
}

export type RateLimited = Error & { rateLimit: { retryAfterMs: number | null } }

/** A failed request. `rateLimit` is set when GitHub asked for a retry later,
 *  and for a write only when GitHub refused it. */
export const RequestError = z.object({
  message: z.string(),
  rateLimit: z.object({ retryAfterMs: z.number().nullable() }).optional(),
})

/** The notifications token, and read-only tokens by lowercase repository owner */
export interface Tokens {
  notifications: string
  read: ReadonlyMap<string, string>
}

export interface GitHubClient {
  listInbox(since: string | null): Promise<Listing | null>
  getSubject(url: string): Promise<Subject | null>
  /** The HTML GitHub renders now for the opening post of an issue or pull
   *  request, or with `item`, for one of its comments, review comments, or
   *  reviews. Null when it is gone (404 or 410), or when `item` is a kind of
   *  event with no body of its own. */
  getBodyHtml(
    repo: string,
    number: number,
    item?: { event: string; id: number },
  ): Promise<string | null>
  /** The Markdown an issue's or pull request's comment has now, or null when
   *  it is gone (404 or 410) */
  getComment(repo: string, id: number): Promise<string | null>
  getTimeline(repo: string, number: number): Promise<TimelineEvent[]>
  getReviewComments(repo: string, number: number): Promise<TimelineEvent[]>
  /** The files a pull request changes, in GitHub's order, or null when GitHub
   *  gives no list (422) or its list may be cut short */
  getFiles(repo: string, number: number): Promise<ChangedFile[] | null>
  /** The REST ids of the first comments of a pull request's resolved review
   *  threads, or null without a read token for the repository's owner */
  getResolvedThreads(repo: string, number: number): Promise<number[] | null>
  /** A repo's most recent completed workflow runs, newest first */
  listRuns(repo: string): Promise<WorkflowRun[]>
  viewer(): Promise<{ login: string; name: string | null }>
  /** Mark done or unsubscribe from the notification thread with GitHub's id
   *  `threadId` */
  write(op: ActionKind, threadId: string): Promise<void>
}

const DONE_PATH = /^\/notifications\/threads\/[0-9]+$/
const SUBSCRIPTION_PATH = /^\/notifications\/threads\/[0-9]+\/subscription$/
const IGNORED_BODY = '{"ignored":true}'

/** The only GraphQL query sema sends: a page of a pull request's review
 *  threads, each with whether it is resolved and its first comment's REST id */
const REVIEW_THREADS = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { isResolved comments(first: 1) { nodes { databaseId } } }
      }
    }
  }
}`

const ReviewThreadsBody = z.strictObject({
  query: z.literal(REVIEW_THREADS),
  variables: z.strictObject({
    owner: z.string(),
    name: z.string(),
    number: z.number(),
    after: z.string().nullable(),
  }),
})

/** The variables of a body that is exactly a REVIEW_THREADS request as the
 *  client writes it, or null for any other body */
function reviewThreadsVariables(body: string | undefined) {
  try {
    const parsed = ReviewThreadsBody.parse(JSON.parse(body ?? ""))
    return JSON.stringify(parsed) === body ? parsed.variables : null
  } catch {
    return null
  }
}

const ReviewThreadsResponse = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        reviewThreads: z.object({
          pageInfo: z.object({
            hasNextPage: z.boolean(),
            endCursor: z.string().nullable(),
          }),
          nodes: z.array(
            z.object({
              isResolved: z.boolean(),
              comments: z.object({
                nodes: z.array(z.object({ databaseId: z.number().nullable() })),
              }),
            }),
          ),
        }),
      }),
    }),
  }),
})

/** Throw unless the request is a GET to the API origin, one of the two
 *  notification-thread writes, or the REVIEW_THREADS query POSTed to /graphql,
 *  with no query, fragment, or other body. */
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
      (method === "PUT" && SUBSCRIPTION_PATH.test(u.pathname) && body === IGNORED_BODY) ||
      (method === "POST" && u.pathname === "/graphql" && !!reviewThreadsVariables(body)))
  if (!allowed) throw new Error(`Refusing GitHub request ${method} ${u.pathname}`)
}

/** Throw unless the token may carry the request: any token a GET, only a read
 *  token a POST (the review-thread query), and only the notifications token
 *  anything else */
export function checkToken(method: string, token: string, tokens: Tokens) {
  const read = token !== tokens.notifications && [...tokens.read.values()].includes(token)
  const refused = match(method)
    .with("GET", () => null)
    .with("POST", () => (read ? null : "a token other than a read token"))
    .otherwise(() => (token === tokens.notifications ? null : "a read token"))
  if (refused) throw new Error(`Refusing ${refused} on a ${method} request`)
}

/** Method, URL, and body for one notification-thread write */
function writeRequest(op: ActionKind, threadId: string) {
  if (!/^[0-9]+$/.test(threadId)) throw new Error("Refusing write: bad thread ID")
  const thread = `${API}/notifications/threads/${threadId}`
  return match(op)
    .with("done", () => ({ method: "DELETE", url: thread, body: undefined }))
    .with("unsubscribe", () => ({
      method: "PUT",
      url: `${thread}/subscription`,
      body: IGNORED_BODY,
    }))
    .exhaustive((op) => {
      throw new Error(`Refusing write: unknown operation ${String(op)}`)
    })
}

const Notification = z
  .object({
    id: z.string(),
    reason: z.string(),
    updated_at: CanonicalIso,
    repository: z.object({ full_name: z.string(), private: z.boolean() }),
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
    updatedAt: n.updated_at,
    repo: n.repository.full_name,
    privateRepo: n.repository.private,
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
  created_at: CanonicalIso.nullish(),
  submitted_at: CanonicalIso.nullish(),
  body: z.string().nullish(),
  body_html: z.string().nullish(),
  html_url: z.string().nullish(),
  state: z.string().nullish(),
  message: z.string().nullish(),
  author: z.object({ name: z.string().nullish(), date: CanonicalIso.nullish() }).nullish(),
  requested_reviewer: Login,
  requested_team: z.object({ slug: z.string() }).nullish(),
  rename: z.object({ from: z.string(), to: z.string() }).nullish(),
  assignee: Login,
  label: z
    .object({
      name: z.string(),
      color: z
        .string()
        .regex(/^[0-9a-f]{6}$/i)
        .nullish()
        .catch(null),
    })
    .nullish(),
  milestone: z.object({ title: z.string() }).nullish(),
  path: z.string().nullish(),
  line: z.number().nullish(),
  original_line: z.number().nullish(),
  diff_hunk: z.string().nullish(),
  pull_request_review_id: z.number().nullish(),
  in_reply_to_id: z.number().nullish(),
})
type RawEvent = z.infer<typeof RawEvent>

const User = z.object({ login: z.string(), name: z.string().nullish() })

/** A file GitHub lists for a pull request. Its status can also be `copied`,
 *  which is a new file, and `changed` or `unchanged`, which count as modified. */
const PullFile = z
  .object({
    filename: z.string(),
    previous_filename: z.string().nullish(),
    status: z.string(),
    additions: z.number(),
    deletions: z.number(),
  })
  .transform((f): ChangedFile => ({
    path: f.filename,
    ...(f.previous_filename && { previousPath: f.previous_filename }),
    status: match(f.status)
      .with("added", "removed", "renamed", (s) => s)
      .with("copied", () => "added" as const)
      .otherwise(() => "modified" as const),
    additions: f.additions,
    deletions: f.deletions,
  }))
/** The workflow runs GitHub lists for `repo`, those with a conclusion */
const WorkflowRuns = (repo: string) =>
  z.object({
    workflow_runs: z.array(
      z
        .object({
          id: z.number(),
          name: z.string().nullish(),
          display_title: z.string(),
          event: z.string(),
          head_branch: z.string().nullish(),
          head_sha: z.string(),
          pull_requests: z
            .array(z.object({ number: z.number(), url: z.string() }))
            .nullish(),
          conclusion: z.string().nullish(),
          run_attempt: z.number().nullish(),
          created_at: CanonicalIso,
          updated_at: CanonicalIso,
          html_url: z.string(),
        })
        .transform((r): WorkflowRun[] =>
          r.conclusion
            ? [
                {
                  id: r.id,
                  name: r.name ?? r.display_title,
                  title: r.display_title,
                  event: r.event,
                  branch: r.head_branch ?? null,
                  headSha: r.head_sha,
                  // GitHub can list a fork's pull request into its parent here
                  pullNumber:
                    r.pull_requests?.find((p) =>
                      p.url
                        .toLowerCase()
                        .endsWith(`/repos/${repo.toLowerCase()}/pulls/${p.number}`),
                    )?.number ?? null,
                  conclusion: r.conclusion,
                  attempt: r.run_attempt ?? 1,
                  url: r.html_url,
                  createdAt: r.created_at,
                  updatedAt: r.updated_at,
                },
              ]
            : [],
        ),
    ),
  })
/** How many completed runs to list for a repo, the most GitHub lists at once */
const RUNS = 100

/** The most files GitHub lists for a pull request */
const MAX_FILES = 3000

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
    at: e.created_at ?? e.submitted_at ?? e.author?.date ?? null,
    body: e.body ?? e.message ?? null,
    bodyHtml: e.body_html ?? null,
    url: e.html_url ?? null,
    ...(e.state && { state: e.state }),
    ...(requested && { requested }),
    ...(e.path && { path: e.path }),
    ...((e.line ?? e.original_line) && { line: (e.line ?? e.original_line)! }),
    ...(e.diff_hunk && { diffHunk: e.diff_hunk.split("\n").slice(-4).join("\n") }),
    ...(e.rename && { rename: { from: e.rename.from, to: e.rename.to } }),
    ...(e.assignee && { assignee: e.assignee.login }),
    ...(e.label && { label: e.label.name }),
    ...(e.label?.color && { labelColor: e.label.color }),
    ...(e.milestone && { milestone: e.milestone.title }),
    ...(e.pull_request_review_id != null && { reviewId: e.pull_request_review_id }),
    ...(e.in_reply_to_id != null && { inReplyTo: e.in_reply_to_id }),
  }
}

/** Read SEMA_NOTIFICATIONS_TOKEN and every SEMA_READ_TOKEN_{OWNER}, where
 *  OWNER is the login in uppercase with each hyphen replaced by an underscore,
 *  or without SEMA_NOTIFICATIONS_TOKEN use SEMA_GITHUB_TOKEN or `gh auth token`
 *  for every request. Live mode requires SEMA_NOTIFICATIONS_TOKEN and checks
 *  its scopes. `summary` describes the setup for the startup log. */
export async function resolveTokens(
  mode: Mode,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<{ tokens: Tokens; summary: string }> {
  const notifications = env.SEMA_NOTIFICATIONS_TOKEN?.trim()
  if (notifications) {
    const read = new Map(
      Object.entries(env).flatMap(([name, value]): [string, string][] => {
        const owner = name.match(/^SEMA_READ_TOKEN_(.+)$/)?.[1]
        const token = value?.trim()
        return owner && token ? [[owner.toLowerCase().replaceAll("_", "-"), token]] : []
      }),
    )
    const tokens = { notifications, read }
    if (mode === "live") await checkScopes(tokens, fetchImpl)
    const owners = [...read.keys()].join(", ") || "no owners"
    return { tokens, summary: `SEMA_NOTIFICATIONS_TOKEN, read tokens for ${owners}` }
  }
  if (mode === "live") {
    throw new Error(
      "Refusing to start: live mode requires SEMA_NOTIFICATIONS_TOKEN, since the fallback token may be able to write to repositories",
    )
  }
  let token = env.SEMA_GITHUB_TOKEN?.trim() || ""
  let source = "SEMA_GITHUB_TOKEN"
  if (!token) {
    source = "`gh auth token`"
    try {
      const { stdout } = await execFileAsync("gh", ["auth", "token"], {
        encoding: "utf8",
      })
      token = stdout.trim()
    } catch {}
  }
  if (!token) {
    throw new Error(
      "No GitHub token found: set SEMA_NOTIFICATIONS_TOKEN or SEMA_GITHUB_TOKEN, or sign in with `gh auth login`",
    )
  }
  return {
    tokens: { notifications: token, read: new Map() },
    summary: `warning: SEMA_NOTIFICATIONS_TOKEN is unset; using ${source} for every request, though it may be able to write to repositories`,
  }
}

/** Throw unless the notifications token is a classic token whose only scope
 *  is `notifications`, from the x-oauth-scopes header on one GET */
async function checkScopes(tokens: Tokens, fetchImpl: typeof fetch) {
  const res = await gitHubFetch(tokens, fetchImpl)(`${API}/user`, {
    headers: { accept: "application/vnd.github+json" },
  })
  if (!res.ok)
    throw (await failure(res, "GET", `${API}/user`, "checking token scopes")).error
  const scopes = (res.headers.get("x-oauth-scopes") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .join(", ")
  if (scopes === "notifications") return
  throw new Error(
    `Refusing live mode: SEMA_NOTIFICATIONS_TOKEN has ${scopes ? `scopes ${scopes}` : "no classic scopes, as with a fine-grained token"}. It must be a classic token whose only scope is notifications, so that it cannot write to repositories.`,
  )
}

/** Token for a request: the owner's read token, when there is one, for a GET
 *  under /repos/{owner}/ or a review-thread query with that owner, otherwise
 *  the notifications token */
function tokenFor(tokens: Tokens, method: string, url: string, body: string | undefined) {
  const owner = match(method)
    .with("GET", () => new URL(url).pathname.match(/^\/repos\/([^/]+)\//)?.[1])
    .with("POST", () => reviewThreadsVariables(body)?.owner)
    .otherwise(() => undefined)
  return (owner && tokens.read.get(owner.toLowerCase())) || tokens.notifications
}

/** Fetch with the token for each request, after checkRequest and checkToken */
function gitHubFetch(tokens: Tokens, fetchImpl: typeof fetch) {
  return async (url: string, init: RequestInit & { body?: string } = {}) => {
    const method = init.method ?? "GET"
    checkRequest(method, url, init.body)
    const token = tokenFor(tokens, method, url, init.body)
    checkToken(method, token, tokens)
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
      throw new Error(`GitHub request failed: ${e.message}`)
    })
  }
}

/** The most of GitHub's `message` that an error has */
const MESSAGE_MAX = 200
const ErrorBody = z.object({ message: z.string() })

/** The error for a failed response, and the throttle it asks for (see
 *  throttleOf). Its message, which the page shows, has the status, `what`
 *  failed when given, and GitHub's `message` when the body is JSON with one,
 *  cut to MESSAGE_MAX characters. The log gets the request and the whole body.
 *  Neither has a token, since only the authorization header does. */
async function failure(res: Response, method: string, url: string, what = "") {
  const body = await res.text()
  logError(`GitHub ${res.status} for ${method} ${url}: ${body}`)
  let json: unknown = null
  try {
    json = JSON.parse(body)
  } catch {}
  const message = ErrorBody.safeParse(json).data?.message.trim()
  const cut =
    message && message.length > MESSAGE_MAX ? `${message.slice(0, MESSAGE_MAX)}…` : message
  const error = new Error(
    `GitHub ${res.status}${what && ` ${what}`}${cut ? `: ${cut}` : ""}`,
  )
  return { error, throttle: throttleOf(res, body) }
}

/** The error for a failed read, with any throttle it asks for as its
 *  `rateLimit` (see RequestError) */
async function readFailure(res: Response, url: string, what = "", method = "GET") {
  const { error, throttle } = await failure(res, method, url, what)
  return throttle ? Object.assign(error, { rateLimit: throttle }) : error
}

/** Milliseconds in a header of whole seconds, or NaN when it isn't one */
const seconds = (v: string) => (/^\d+$/.test(v.trim()) ? Number(v) * 1000 : NaN)

/** Whether a failed response asks for a retry later: null when it doesn't,
 *  and otherwise how long to wait, with a null `retryAfterMs` when it gives
 *  no usable time. A response asks with Retry-After, with no requests left
 *  (x-ratelimit-remaining 0), or as a 429, or as a 403 or a GraphQL error (a
 *  200) about a rate limit. */
function throttleOf(res: Response, text: string): { retryAfterMs: number | null } | null {
  const after = res.headers.get("retry-after")
  const reset = res.headers.get("x-ratelimit-reset")
  const exhausted = res.headers.get("x-ratelimit-remaining") === "0"
  const throttled =
    after !== null ||
    exhausted ||
    res.status === 429 ||
    ((res.status === 403 || res.status === 200) && /rate limit/i.test(text))
  if (!throttled) return null
  const ms =
    after !== null
      ? seconds(after)
      : exhausted && reset !== null
        ? seconds(reset) - Date.now()
        : NaN
  return { retryAfterMs: ms > 0 ? ms : null }
}

/** Create a GitHub REST API client using the supplied tokens */
export function createGitHubClient(
  tokens: Tokens,
  fetchImpl: typeof fetch = fetch,
): GitHubClient {
  const ghFetch = gitHubFetch(tokens, fetchImpl)

  /** Every page of a list, or with `none`, null when a page has that status */
  async function getAll<T>(first: string, schema: z.ZodType<T>): Promise<T[]>
  async function getAll<T>(
    first: string,
    schema: z.ZodType<T>,
    none: number,
  ): Promise<T[] | null>
  async function getAll<T>(first: string, schema: z.ZodType<T>, none?: number) {
    const items: T[] = []
    let url: string | null = first
    while (url) {
      const res = await ghFetch(url, {
        headers: { accept: "application/vnd.github.full+json" },
      })
      if (res.status === none) return null
      if (!res.ok) throw await readFailure(res, url)
      items.push(...z.array(schema).parse(await res.json()))
      // GitHub's link to the next page has the repo's id in place of its owner
      // and name, which tokenFor can't match to a read token. So the next
      // request is the first URL with the link's page number.
      const next = res.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1]
      const page = next && new URL(next).searchParams.get("page")
      if (next && !page) throw new Error(`GitHub's next link for ${first} has no page`)
      const paged = new URL(first)
      if (page) paged.searchParams.set("page", page)
      url = page ? paged.href : null
    }
    return items
  }

  async function write(op: ActionKind, threadId: string): Promise<void> {
    const { method, url, body } = writeRequest(op, threadId)
    const res = await ghFetch(url, {
      method,
      headers: { accept: "application/vnd.github+json" },
      ...(body !== undefined && { body }),
    })
    if (res.ok) return
    const { error, throttle } = await failure(res, method, url)
    // Only a throttle that refused the write (a 429 or a 403) holds back later
    // sends. A server error with a Retry-After is a failure like any other.
    if (throttle && (res.status === 429 || res.status === 403)) {
      throw Object.assign(error, { rateLimit: throttle })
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
        if (!res.ok) throw await readFailure(res, url, "listing notifications")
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
      // GitHub answers 422 for a pull request that changes too many files.
      // Its issue has everything but the head commit and the size of the diff.
      const issue = res.status === 422 && url.replace(/\/pulls\/(\d+)$/, "/issues/$1")
      if (issue && issue !== url) {
        const s = await this.getSubject(issue)
        return s && { ...s, merged: Boolean(s.pull_request?.merged_at) }
      }
      if (!res.ok) throw await readFailure(res, url)
      return Subject.parse(await res.json())
    },

    async getBodyHtml(repo, number, item) {
      // The issue of a pull request has its opening post too
      const path = !item
        ? `issues/${number}`
        : match(item.event)
            .with("commented", () => `issues/comments/${item.id}`)
            .with("review_comment", () => `pulls/comments/${item.id}`)
            .with("reviewed", () => `pulls/${number}/reviews/${item.id}`)
            .otherwise(() => null)
      if (!path) return null
      const s = await this.getSubject(`${API}/repos/${repo}/${path}`)
      return s?.body_html ?? null
    },

    async getComment(repo, id) {
      const s = await this.getSubject(`${API}/repos/${repo}/issues/comments/${id}`)
      return s?.body ?? null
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

    async getFiles(repo: string, number: number): Promise<ChangedFile[] | null> {
      const files = await getAll(
        `${API}/repos/${repo}/pulls/${number}/files?per_page=100`,
        PullFile,
        422,
      )
      return files && files.length < MAX_FILES ? files : null
    },

    async getResolvedThreads(repo: string, number: number): Promise<number[] | null> {
      const [owner = "", name = ""] = repo.split("/")
      if (!tokens.read.has(owner.toLowerCase())) return null
      const url = `${API}/graphql`
      const ids: number[] = []
      let after: string | null = null
      do {
        const variables = { owner, name, number, after }
        const res = await ghFetch(url, {
          method: "POST",
          headers: { accept: "application/vnd.github+json" },
          body: JSON.stringify({ query: REVIEW_THREADS, variables }),
        })
        // GraphQL answers an error, a rate limit among them, with a 200 and no data
        const json: unknown = await res
          .clone()
          .json()
          .catch(() => null)
        const page = res.ok && ReviewThreadsResponse.safeParse(json).data
        if (!page) throw await readFailure(res, url, "reading review threads", "POST")
        const threads = page.data.repository.pullRequest.reviewThreads
        for (const t of threads.nodes) {
          const id = t.comments.nodes[0]?.databaseId
          if (t.isResolved && id != null) ids.push(id)
        }
        after = threads.pageInfo.hasNextPage ? threads.pageInfo.endCursor : null
      } while (after)
      return ids
    },

    async listRuns(repo: string): Promise<WorkflowRun[]> {
      const url = `${API}/repos/${repo}/actions/runs?status=completed&per_page=${RUNS}`
      const res = await ghFetch(url, { headers: { accept: "application/vnd.github+json" } })
      if (!res.ok) throw await readFailure(res, url, "listing workflow runs")
      return WorkflowRuns(repo)
        .parse(await res.json())
        .workflow_runs.flat()
    },

    async viewer() {
      const res = await ghFetch(`${API}/user`, {
        headers: { accept: "application/vnd.github+json" },
      })
      if (!res.ok) throw await readFailure(res, `${API}/user`)
      const user = User.parse(await res.json())
      return { login: user.login, name: user.name ?? null }
    },

    write,
  }
}
