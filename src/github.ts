// GitHub API client and token resolution.
//
// Tokens are SEMA_NOTIFICATIONS_TOKEN (falling back to SEMA_GITHUB_TOKEN or
// `gh auth token` in simulate mode) and optional per-owner fine-grained tokens
// (SEMA_FG_TOKEN_<OWNER>). Tokens are never logged. Every request passes
// checkRequest and checkToken before fetch: requests go only to the API origin,
// GETs accept any token (preferring the repo owner's fine-grained token under
// /repos/{owner}/), and ALLOWED enumerates every allowed non-GET request with
// its required body and token.

import { execFile } from "node:child_process"
import { STATUS_CODES } from "node:http"
import { promisify } from "node:util"
import { match } from "ts-pattern"
import { z } from "zod"
import { DetailedError, logError } from "./log.ts"
import {
  CanonicalIso,
  CommitSha,
  type ActionKind,
  type ChangedFile,
  type CommentRef,
  MergeMethod,
  type MergeInfo,
  type MergeState,
  type Push,
  REACTIONS,
  type Reactors,
  type ThreadNotification,
  type TimelineEvent,
  type Mode,
  type WorkflowRun,
  type RepoMerge,
} from "./types.ts"

const execFileAsync = promisify(execFile)
const API = "https://api.github.com"

const User = z.object({ login: z.string() })
const Login = User.nullish()

/** GitHub subject fields used for issues, PRs, comments, and releases. */
const Subject = z.object({
  html_url: z.string().nullish(),
  title: z.string().nullish(),
  body: z.string().nullish(),
  body_html: z.string().nullish(),
  user: Login,
  author: Login,
  created_at: z.string().nullish(),
  /** Release publication time (`created_at` is the commit timestamp). */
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
  /** Base branch commit that GitHub compares `head` against. */
  base: z.object({ sha: z.string() }).nullish(),
  /** Present when fetching a PR via the issues endpoint. */
  pull_request: z.object({ merged_at: z.string().nullish() }).nullish(),
})
export type Subject = z.infer<typeof Subject>

export interface Listing {
  threads: ThreadNotification[]
  lastModified: string | null
  pollSeconds: number
}

export type RateLimited = Error & { rateLimit: { retryAfterMs: number | null } }

/** Failed GitHub request. `rateLimit` is set on rate-limit responses (for writes,
 *  only when GitHub refused the request). */
export const RequestError = z.object({
  message: z.string(),
  rateLimit: z.object({ retryAfterMs: z.number().nullable() }).optional(),
})

/** Notifications token plus fine-grained tokens keyed by lowercase repo owner. */
export interface Tokens {
  notifications: string
  fineGrained: ReadonlyMap<string, string>
}

/** Merge and auto-merge state for a PR, including its GraphQL node ID and repo settings. */
export interface PullMergeInfo extends MergeInfo, RepoMerge {
  nodeId: string
  autoMerge: MergeMethod | null
}

export interface GitHubReads {
  listInbox(since: string | null): Promise<Listing | null>
  getSubject(url: string): Promise<Subject | null>
  /** Fetch a PR subject with its response ETag, or null on 304 Not Modified. */
  getPull(
    repo: string,
    number: number,
    etag: string | null,
  ): Promise<{ subject: Subject | null; etag: string | null } | null>
  /** Fetch rendered HTML for an issue/PR body or a specific comment or review.
   *  Returns null on 404/410 or for event kinds without a body. */
  getBodyHtml(
    repo: string,
    number: number,
    item?: { event: string; id: number },
  ): Promise<string | null>
  /** Fetch raw Markdown for an issue or PR comment, or null on 404/410. */
  getComment(repo: string, id: number): Promise<string | null>
  /** Fetch logins per reaction on a comment or review comment ("ghost" for deleted accounts). */
  getReactors(repo: string, comment: CommentRef): Promise<Reactors>
  getTimeline(repo: string, number: number): Promise<TimelineEvent[]>
  getReviewComments(repo: string, number: number): Promise<TimelineEvent[]>
  /** Fetch the latest 100 pushes to a PR's branch, oldest first, or null if the head repo was deleted. */
  getPushes(repo: string, number: number): Promise<Push[] | null>
  /** Fetch PR changed files in GitHub's order, or null on 422 or if the list may be truncated. */
  getFiles(repo: string, number: number): Promise<ChangedFile[] | null>
  /** Fetch REST IDs of root comments for resolved review threads, or null without an owner fine-grained token. */
  getResolvedThreads(repo: string, number: number): Promise<number[] | null>
  /** Map filenames in `dir` at `commit` to their blob SHAs (GitHub returns at most 1,000 entries). */
  listFiles(repo: string, dir: string, commit: string): Promise<Map<string, string>>
  /** Fetch raw content for blob `sha`, throwing if it exceeds `maxBytes`. */
  getBlob(repo: string, sha: string, maxBytes: number): Promise<Buffer>
  /** Return the merge-base commit SHA between `base` and `head`. */
  getMergeBase(repo: string, base: string, head: string): Promise<string>
  /** List a repo's most recent completed workflow runs, newest first. */
  listRuns(repo: string): Promise<WorkflowRun[]>
  viewer(): Promise<{ login: string }>
  /** Fetch PR mergeability, auto-merge state, and repo merge settings.
   *  Retries briefly while GitHub computes mergeability for an open non-draft PR. */
  getMergeInfo(repo: string, number: number): Promise<PullMergeInfo>
  /** Fetch a repo's allowed merge methods and auto-merge setting in a single GET. */
  getRepoMerge(repo: string): Promise<RepoMerge>
  /** Fetch a PR's GraphQL node ID and current auto-merge method in a single GET. */
  getAutoMerge(
    repo: string,
    number: number,
  ): Promise<{ nodeId: string; autoMerge: MergeMethod | null }>
}

export interface NotificationWrites {
  write(op: ActionKind, notificationId: string): Promise<void>
}

export interface PullWrites {
  /** Merge a PR at head `sha` using `method` and the repo's default commit message. */
  merge(repo: string, number: number, sha: string, method: MergeMethod): Promise<void>
  /** Enable auto-merge on PR `nodeId` with `method` if head is still `sha`. */
  enableAutoMerge(
    repo: string,
    nodeId: string,
    sha: string,
    method: MergeMethod,
  ): Promise<void>
  disableAutoMerge(repo: string, nodeId: string): Promise<void>
}

export interface GitHubClient extends GitHubReads, NotificationWrites, PullWrites {}

/** Parse `body` with `schema` only if re-serializing produces the exact same string. */
function exactly<T>(schema: z.ZodType<T>, body: string | undefined): T | null {
  try {
    const parsed = schema.parse(JSON.parse(body ?? ""))
    return JSON.stringify(parsed) === body ? parsed : null
  } catch {
    return null
  }
}

/** GraphQL query for one page of PR review threads (resolved status and root comment REST ID). */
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

/** GraphQL auto-merge mutations. Bodies contain only the PR node ID (not the
 *  repo owner), so callers pass `owner` to gitHubFetch and checkToken checks
 *  for any fine-grained token; GitHub rejects tokens for other owners. */
const ENABLE_AUTO_MERGE = `mutation($pullRequestId: ID!, $mergeMethod: PullRequestMergeMethod!, $expectedHeadOid: GitObjectID!) {
  enablePullRequestAutoMerge(input: {pullRequestId: $pullRequestId, mergeMethod: $mergeMethod, expectedHeadOid: $expectedHeadOid}) {
    clientMutationId
  }
}`
const DISABLE_AUTO_MERGE = `mutation($pullRequestId: ID!) {
  disablePullRequestAutoMerge(input: {pullRequestId: $pullRequestId}) {
    clientMutationId
  }
}`

const NodeId = z.string().regex(/^[A-Za-z0-9_=-]+$/)

/** Allowlist entry for a non-GET GitHub request. */
interface AllowedRequest {
  method: "DELETE" | "PATCH" | "POST" | "PUT"
  /** Must match the full URL pathname. */
  path: RegExp
  /** Exact body string, strict JSON schema checked with `exactly`, or omitted for no body. */
  body?: string | z.ZodType
  /** Required token: notifications, any fine-grained token, or a callback extracting the owner name. */
  token:
    | "notifications"
    | "fineGrained"
    | ((path: RegExpExecArray, body: string | undefined) => string | undefined)
}

/** Allowlist of every non-GET GitHub request. Keep entries independent of the
 *  client methods that send them: if a client method built its request from
 *  this table, a bug here would widen both what is sent and what is allowed. */
const ALLOWED: AllowedRequest[] = [
  // Mark a notification done
  {
    method: "DELETE",
    path: /^\/notifications\/threads\/[0-9]+$/,
    token: "notifications",
  },
  // Unsubscribe from a notification
  {
    method: "PUT",
    path: /^\/notifications\/threads\/[0-9]+\/subscription$/,
    body: '{"ignored":true}',
    token: "notifications",
  },
  // Read a page of PR review threads
  {
    method: "POST",
    path: /^\/graphql$/,
    body: ReviewThreadsBody,
    token: (_, body) => exactly(ReviewThreadsBody, body)?.variables.owner,
  },
  // Merge a PR at its head commit
  {
    method: "PUT",
    path: /^\/repos\/([A-Za-z0-9-]+)\/[A-Za-z0-9._-]+\/pulls\/[0-9]+\/merge$/,
    body: z.strictObject({ sha: CommitSha, merge_method: MergeMethod }),
    token: (path) => path[1],
  },
  // Enable PR auto-merge
  {
    method: "POST",
    path: /^\/graphql$/,
    body: z.strictObject({
      query: z.literal(ENABLE_AUTO_MERGE),
      variables: z.strictObject({
        pullRequestId: NodeId,
        mergeMethod: z.enum(["SQUASH", "MERGE", "REBASE"]),
        expectedHeadOid: CommitSha,
      }),
    }),
    token: "fineGrained",
  },
  // Disable PR auto-merge
  {
    method: "POST",
    path: /^\/graphql$/,
    body: z.strictObject({
      query: z.literal(DISABLE_AUTO_MERGE),
      variables: z.strictObject({ pullRequestId: NodeId }),
    }),
    token: "fineGrained",
  },
]

/** Token requirement for a request (`owner` is lowercase). For `"any"`,
 *  `owner` names the preferred fine-grained token if configured. */
interface Need {
  token: "any" | "notifications" | "fineGrained" | "owner"
  owner?: string
}

/** Determine the token requirement for a request, or null if disallowed.
 *  GETs accept any token (preferring the owner under /repos/{owner}/); non-GETs
 *  must have no query or fragment and match an entry in ALLOWED. */
function needOf(method: string, url: string, body: string | undefined): Need | null {
  const { pathname } = new URL(url)
  if (method === "GET") {
    return {
      token: "any",
      owner: pathname.match(/^\/repos\/([^/]+)\//)?.[1]?.toLowerCase(),
    }
  }
  if (url !== `${API}${pathname}`) return null
  for (const r of ALLOWED) {
    const path = method === r.method ? r.path.exec(pathname) : null
    const fits =
      typeof r.body === "object" ? exactly(r.body, body) !== null : body === r.body
    if (!path || !fits) continue
    return typeof r.token === "string"
      ? { token: r.token }
      : { token: "owner", owner: r.token(path, body)?.toLowerCase() }
  }
  return null
}

/** GraphQL response with `data` and no `errors` (GraphQL returns errors,
 *  including rate limits, with HTTP 200). */
const GraphqlData = z.object({
  data: z.record(z.string(), z.unknown()),
  errors: z.never().optional(),
})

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

/** Throw unless the request targets the API origin and is a bodyless GET or an ALLOWED request. */
export function checkRequest(method: string, url: string, body: string | undefined) {
  const u = new URL(url)
  if (u.origin !== API || u.username || u.password) {
    throw new Error(`Refusing request outside ${API}`)
  }
  if (method === "GET" ? body !== undefined : !needOf(method, url, body)) {
    throw new Error(`Refusing GitHub request ${method} ${u.pathname}`)
  }
}

/** Throw unless `token` satisfies `needOf` for the request (falling back to
 *  the notifications token for disallowed requests). A token configured as both
 *  the notifications token and a fine-grained token counts only as the former,
 *  so it is rejected on requests requiring a fine-grained token. */
export function checkToken(
  method: string,
  url: string,
  body: string | undefined,
  token: string,
  tokens: Tokens,
) {
  const fineGrained =
    token !== tokens.notifications && [...tokens.fineGrained.values()].includes(token)
  const need: Need = needOf(method, url, body) ?? { token: "notifications" }
  const why = match(need)
    .with({ token: "any" }, () => null)
    .with({ token: "notifications" }, () =>
      token === tokens.notifications ? null : "a token other than the notifications token",
    )
    .with({ token: "fineGrained" }, () =>
      fineGrained ? null : "a token other than a fine-grained token",
    )
    .with({ token: "owner" }, ({ owner }) =>
      fineGrained && owner !== undefined && token === tokens.fineGrained.get(owner)
        ? null
        : `a token other than ${owner ?? "the owner"}'s fine-grained token`,
    )
    .exhaustive()
  if (why) throw new Error(`Refusing ${why} on a ${method} request`)
}

function writeRequest(op: ActionKind, notificationId: string) {
  if (!/^[0-9]+$/.test(notificationId)) throw new Error("Refusing write: bad thread ID")
  const url = `${API}/notifications/threads/${notificationId}`
  return match(op)
    .with("done", () => ({ method: "DELETE", url, body: undefined }))
    .with("unsubscribe", () => ({
      method: "PUT",
      url: `${url}/subscription`,
      body: '{"ignored":true}',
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

/** Raw GitHub timeline event, review, commit, or review comment fields. */
const RawEvent = z.object({
  event: z.string().nullish(),
  id: z.number().nullish(),
  sha: z.string().nullish(),
  /** New head commit SHA on a force push. */
  commit_id: z.string().nullish(),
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
  parents: z.array(z.object({ sha: z.string() })).nullish(),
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
  /** Reaction counts keyed by emoji name, plus `url` and `total_count`. */
  reactions: z.record(z.string(), z.unknown()).nullish(),
})
type RawEvent = z.infer<typeof RawEvent>

/** Single comment reaction (`user` is null for deleted accounts). */
const Reaction = z.object({ content: z.string(), user: Login })

const PullHead = z.object({
  head: z.object({
    ref: z.string(),
    repo: z.object({ full_name: z.string() }).nullable(),
  }),
})

/** Entry in a repo's activity, which lists every update of its branches. */
const Activity = z
  .object({
    activity_type: z.string(),
    actor: Login,
    timestamp: CanonicalIso,
    before: z.string(),
    after: z.string(),
  })
  .transform((a): Push => ({
    who: a.actor?.login ?? null,
    at: a.timestamp,
    forced: a.activity_type === "force_push",
    before: a.before,
    after: a.after,
  }))

/** PR file entry from GitHub (`copied` maps to `added`; `changed` and `unchanged` map to `modified`). */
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
/** Completed workflow runs for `repo` (skips runs without a conclusion). */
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
                  // GitHub can include a fork's PR targeting a parent repo; keep only PRs in `repo`.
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
/** Max completed workflow runs GitHub returns per page. */
const RUNS = 100

const BLOB_MS = 30_000
const DirEntry = z.object({ name: z.string(), sha: CommitSha })
const Comparison = z.object({ merge_base_commit: z.object({ sha: CommitSha }) })

/** GitHub's cap on PR files returned; a list this size may be truncated. */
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
  const reactions = REACTIONS.flatMap((r) => {
    const n = e.reactions?.[r]
    return typeof n === "number" && n > 0 ? [[r, n] as const] : []
  })
  const sha = event === "head_ref_force_pushed" ? e.commit_id : e.sha
  return {
    event,
    ...(e.id != null && { id: e.id }),
    ...(sha && { sha }),
    ...(e.parents && { parents: e.parents.map((p) => p.sha) }),
    who:
      event === "committed"
        ? (e.author?.name ?? null)
        : ((e.actor ?? e.user)?.login ?? null),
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
    ...(reactions.length > 0 && { reactions: Object.fromEntries(reactions) }),
  }
}

/** Load `SEMA_NOTIFICATIONS_TOKEN` and any `SEMA_FG_TOKEN_<OWNER>` env vars
 *  (hyphens in owner names become underscores). Simulate mode falls back to
 *  `SEMA_GITHUB_TOKEN` or `gh auth token`; live mode requires
 *  `SEMA_NOTIFICATIONS_TOKEN` and validates scopes and account ownership. */
export async function resolveTokens(
  mode: Mode,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<{ tokens: Tokens; summary: string }> {
  const fineGrained = new Map<string, string>()
  for (const [name, value] of Object.entries(env)) {
    const suffix = name.match(/^SEMA_FG_TOKEN_(.+)$/)?.[1]
    if (!suffix) continue
    const token = value?.trim()
    if (!token) continue
    const owner = suffix.toLowerCase().replaceAll("_", "-")
    if (mode === "live" && fineGrained.has(owner))
      throw new Error(`Refusing live mode: more than one token configured for ${owner}`)
    fineGrained.set(owner, token)
  }
  const owners = `fine-grained tokens for ${[...fineGrained.keys()].join(", ") || "no owners"}`
  const notifications = env.SEMA_NOTIFICATIONS_TOKEN?.trim()
  if (notifications) {
    const tokens = { notifications, fineGrained }
    if (mode === "live") await checkLiveTokens(tokens, fetchImpl)
    return { tokens, summary: `SEMA_NOTIFICATIONS_TOKEN, ${owners}` }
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
    tokens: { notifications: token, fineGrained },
    summary: `warning: SEMA_NOTIFICATIONS_TOKEN is unset; using ${source} in its place, though it may be able to write to repositories; ${owners}`,
  }
}

/** Validate tokens for live mode: no duplicates, fine-grained format for owner
 *  tokens, `notifications`-only scope on the notifications token, and one
 *  GitHub account across all tokens. An expired owner token (401) is logged
 *  and kept configured so its requests fail with 401 rather than falling back
 *  to the notifications token (which gets 404 on private repos). */
async function checkLiveTokens(tokens: Tokens, fetchImpl: typeof fetch) {
  const notifications = "SEMA_NOTIFICATIONS_TOKEN"
  const names = new Map([[tokens.notifications, notifications]])
  for (const [owner, token] of tokens.fineGrained) {
    const name = `SEMA_FG_TOKEN_${owner.toUpperCase().replaceAll("-", "_")}`
    const other = names.get(token)
    if (other)
      throw new Error(`Refusing live mode: ${name} and ${other} use the same token`)
    if (!/^github_pat_[A-Za-z0-9_]+$/.test(token))
      throw new Error(
        `Refusing live mode: ${name} must be a fine-grained personal access token`,
      )
    names.set(token, name)
  }

  const request = gitHubFetch(tokens, fetchImpl)
  const account = z.object({ id: z.int().positive() })
  const viewerId = async (name: string, owner?: string) => {
    const operation = `checking ${name}`
    // A transport error can quote the Authorization header. Report only the
    // setting that failed and the response status when available.
    const res = await request(`${API}/user`, {
      owner,
      headers: { accept: "application/vnd.github+json" },
    }).catch(() => null)
    if (!res) throw new Error(`Refusing live mode: request failed while ${operation}`)
    if (owner && res.status === 401) {
      logError(`GitHub refused ${name} (401), so requests for ${owner} will fail`)
      return null
    }
    if (res.ok && !owner) checkScopes(res)
    const user = await readJson(res, account, operation).catch(() => null)
    if (!user)
      throw new Error(`Refusing live mode: couldn't verify ${name} (GitHub ${res.status})`)
    return user.id
  }

  const id = await viewerId(notifications)
  for (const [owner, token] of tokens.fineGrained) {
    const name = names.get(token)!
    const ownerId = await viewerId(name, owner)
    if (ownerId !== null && ownerId !== id)
      throw new Error(
        `Refusing live mode: ${name} and ${notifications} belong to different GitHub accounts`,
      )
  }
}

function checkScopes(res: Response) {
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

/** Wrap `fetch` to validate requests with `checkRequest` and `checkToken` and
 *  attach the appropriate token. Explicit `owner` is only needed for
 *  auto-merge mutations and startup token checks. */
function gitHubFetch(tokens: Tokens, fetchImpl: typeof fetch) {
  return async (
    url: string,
    { owner: given, ...init }: RequestInit & { body?: string; owner?: string } = {},
  ) => {
    const method = init.method ?? "GET"
    checkRequest(method, url, init.body)
    const owner = given?.toLowerCase() ?? needOf(method, url, init.body)?.owner
    const token = (owner && tokens.fineGrained.get(owner)) || tokens.notifications
    checkToken(method, url, init.body, token, tokens)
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
    }).catch(requestFailed)
  }
}

/** Max length of GitHub's error message kept for the UI. */
const MESSAGE_MAX = 200
const ErrorBody = z.union([
  z.object({ message: z.string() }),
  z.object({ errors: z.array(z.object({ message: z.string() })).min(1) }),
])

/** Log only local descriptions and the request ID. Avoid logging URLs or
 *  response bodies, since they can contain private parameters or partial data. */
function logFailure(res: Response, method: string, operation: string, reason: string) {
  const id = res.headers.get("x-github-request-id")
  const request = id && /^[A-Za-z0-9:-]{1,80}$/.test(id) ? ` (request ${id})` : ""
  logError(`GitHub ${res.status} ${method} ${operation}: ${reason}${request}`)
}

/** Wrap transport errors (no response or dropped connection). */
const requestFailed = (e: Error) => {
  throw new Error(`GitHub request failed: ${e.message}`)
}

const textOf = (res: Response) => res.text().catch(requestFailed)

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body)
  } catch {
    return undefined
  }
}

/** Build and log an error for a failed GitHub response. Keeps GitHub's short
 *  message for the UI (pass an empty `what` when the page provides context),
 *  logs `operation` without the body, and attaches `rateLimit` when throttled. */
async function failure(
  res: Response,
  method: string,
  operation: string,
  { write = false, what = operation } = {},
) {
  const body = await textOf(res)
  const parsed = ErrorBody.safeParse(parseJson(body)).data
  const message =
    parsed &&
    ("message" in parsed ? parsed.message : parsed.errors.map((e) => e.message).join("; "))
  const error = gitHubError(res.ok ? null : res.status, what, message)
  const throttle = throttleOf(res, body)
  const reason = throttle
    ? "rate limited"
    : !res.ok
      ? (STATUS_CODES[res.status] ?? "request failed")
      : parsed
        ? "GraphQL error"
        : "unexpected GraphQL response"
  logFailure(res, method, operation, reason)
  // Only retry a write if GitHub refused it. A server error with a
  // Retry-After might have come after GitHub accepted the write.
  const refused = res.status === 429 || res.status === 403 || res.ok
  return throttle && (!write || refused)
    ? Object.assign(error, { rateLimit: throttle })
    : error
}

/** Format an error for a failed GitHub `what` (`status` is null for an HTTP
 *  200 GraphQL error), truncating `message` to `MESSAGE_MAX` characters.
 *  Returns a `DetailedError` when `message` is present so the page can show it
 *  without logging it. */
export function gitHubError(status: number | null, what: string, message?: string | null) {
  const m = message?.trim()
  const cut = m && m.length > MESSAGE_MAX ? `${m.slice(0, MESSAGE_MAX)}…` : m
  const summary = `GitHub${status === null ? "" : ` ${status}`}${what && ` ${what}`}`
  return cut ? new DetailedError(summary, cut) : new Error(summary)
}

/** Parse and validate a JSON response. Never propagate JSON.parse exceptions,
 *  since syntax errors can quote private response text. */
async function readJson<T>(
  res: Response,
  schema: z.ZodType<T>,
  operation: string,
  what = operation,
): Promise<T> {
  if (!res.ok) throw await failure(res, "GET", operation, { what })
  const json = parseJson(await textOf(res))
  const result = schema.safeParse(json)
  if (result.success) return result.data
  const reason = json === undefined ? "invalid JSON" : "unexpected response"
  logFailure(res, "GET", operation, reason)
  throw gitHubError(
    res.status,
    operation,
    json === undefined ? reason : result.error.issues[0]?.message,
  )
}

/** Parse a whole-seconds header into milliseconds, or NaN if invalid. */
const seconds = (v: string) => (/^\d+$/.test(v.trim()) ? Number(v) * 1000 : NaN)

/** Extract rate-limit backoff from a failed response, or null if not throttled.
 *  Checks Retry-After, exhausted x-ratelimit-remaining, 429, and 403/200 bodies
 *  mentioning a rate limit. */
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

export function createGitHubClient(
  tokens: Tokens,
  fetchImpl: typeof fetch = fetch,
): GitHubClient {
  const ghFetch = gitHubFetch(tokens, fetchImpl)

  /** Fetch all pages of a paginated endpoint, returning null if any page returns `none`. */
  async function getAll<T>(
    operation: string,
    first: string,
    schema: z.ZodType<T>,
  ): Promise<T[]>
  async function getAll<T>(
    operation: string,
    first: string,
    schema: z.ZodType<T>,
    none: number,
  ): Promise<T[] | null>
  async function getAll<T>(
    operation: string,
    first: string,
    schema: z.ZodType<T>,
    none?: number,
  ) {
    const items: T[] = []
    let url: string | null = first
    while (url) {
      const res = await ghFetch(url, {
        headers: { accept: "application/vnd.github.full+json" },
      })
      if (res.status === none) return null
      items.push(...(await readJson(res, z.array(schema), operation, "")))
      // GitHub's Link header uses the numeric repo ID instead of owner/name,
      // which gitHubFetch can't match to a fine-grained token. Reuse `first`
      // with the next page number instead.
      const next = res.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1]
      const page = next && new URL(next).searchParams.get("page")
      if (next && !page) throw new Error(`GitHub's next link for ${operation} has no page`)
      const paged = new URL(first)
      if (page) paged.searchParams.set("page", page)
      url = page ? paged.href : null
    }
    return items
  }

  async function write(op: ActionKind, notificationId: string): Promise<void> {
    const { method, url, body } = writeRequest(op, notificationId)
    const res = await ghFetch(url, {
      method,
      headers: { accept: "application/vnd.github+json" },
      ...(body !== undefined && { body }),
    })
    if (!res.ok) {
      const operation = op === "done" ? "marking done" : "unsubscribing"
      throw await failure(res, method, operation, { write: true, what: "" })
    }
  }

  /** POST a GraphQL query or mutation and parse it with `schema`. GraphQL
   *  errors return HTTP 200 without matching data, so parse failures go through
   *  `failure`. Pass `owner` for mutations to use that owner's fine-grained
   *  token and write error handling. */
  async function graphql<T>(
    schema: z.ZodType<T>,
    query: string,
    variables: object,
    what: string,
    owner?: string,
  ): Promise<T> {
    const url = `${API}/graphql`
    const res = await ghFetch(url, {
      method: "POST",
      headers: { accept: "application/vnd.github+json" },
      body: JSON.stringify({ query, variables }),
      ...(owner !== undefined && { owner }),
    })
    const json: unknown = await res
      .clone()
      .json()
      .catch(() => null)
    const answer = res.ok ? schema.safeParse(json) : null
    if (answer?.success) return answer.data
    throw await failure(res, "POST", what, { write: owner !== undefined })
  }

  /** POST an auto-merge mutation using the repo owner's fine-grained token. */
  const mutate = (repo: string, query: string, variables: object, what: string) =>
    graphql(GraphqlData, query, variables, what, repo.split("/")[0])

  async function getJson<T>(url: string, schema: z.ZodType<T>, what: string): Promise<T> {
    const res = await ghFetch(url, { headers: { accept: "application/vnd.github+json" } })
    return readJson(res, schema, what)
  }

  /** Fetch a subject with optional If-None-Match `etag`, returning null on 304. */
  async function fetchSubject(
    url: string,
    etag: string | null = null,
  ): Promise<{ subject: Subject | null; etag: string | null } | null> {
    const res = await ghFetch(url, {
      headers: {
        accept: "application/vnd.github.full+json",
        ...(etag && { "if-none-match": etag }),
      },
    })
    if (res.status === 304) return null
    if (res.status === 404 || res.status === 410) return { subject: null, etag: null }
    // GitHub returns 422 for PRs with too many changed files. Fall back to the
    // issues endpoint, which has everything except head SHA and diff stats.
    const issue = res.status === 422 && url.replace(/\/pulls\/(\d+)$/, "/issues/$1")
    if (issue && issue !== url) {
      const got = await fetchSubject(issue, etag)
      const s = got?.subject ?? null
      return (
        got && {
          ...got,
          subject: s && { ...s, merged: Boolean(s.pull_request?.merged_at) },
        }
      )
    }
    return {
      subject: await readJson(res, Subject, "reading a subject", ""),
      etag: res.headers.get("etag"),
    }
  }

  async function getRepoMerge(repo: string, what: string): Promise<RepoMerge> {
    const r = await getJson(`${API}/repos/${repo}`, MergeRepo, what)
    return { methods: methodsOf(r), autoMergeAllowed: r.allow_auto_merge !== false }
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
        first ??= res
        threads.push(
          ...(await readJson(res, z.array(Notification), "listing notifications")),
        )
        url = res.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1] ?? null
      }
      return {
        threads,
        lastModified: first!.headers.get("last-modified"),
        pollSeconds: Number(first!.headers.get("x-poll-interval")) || 60,
      }
    },

    async getSubject(url: string): Promise<Subject | null> {
      return (await fetchSubject(url))?.subject ?? null
    },

    getPull: (repo, number, etag) =>
      fetchSubject(`${API}/repos/${repo}/pulls/${number}`, etag),

    async getBodyHtml(repo, number, item) {
      // The issues endpoint returns the opening body for PRs too.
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

    async getReactors(repo, { event, id }) {
      const path = event === "commented" ? "issues" : "pulls"
      const all = await getAll(
        "listing reactions",
        `${API}/repos/${repo}/${path}/comments/${id}/reactions?per_page=100`,
        Reaction,
      )
      return Object.fromEntries(
        REACTIONS.flatMap((r) => {
          const logins = all.flatMap((a) =>
            a.content === r ? [a.user?.login ?? "ghost"] : [],
          )
          return logins.length ? [[r, logins]] : []
        }),
      )
    },

    async getTimeline(repo: string, number: number): Promise<TimelineEvent[]> {
      const raw = await getAll(
        "reading a timeline",
        `${API}/repos/${repo}/issues/${number}/timeline?per_page=100`,
        RawEvent,
      )
      return raw.map((e) => eventOf(e, repo))
    },

    async getReviewComments(repo: string, number: number): Promise<TimelineEvent[]> {
      const raw = await getAll(
        "reading review comments",
        `${API}/repos/${repo}/pulls/${number}/comments?per_page=100`,
        RawEvent,
      )
      return raw.map((e) => eventOf(e, repo, "review_comment"))
    },

    async getPushes(repo, number) {
      const what = "listing the pushes to a pull request"
      const pull = await getJson(`${API}/repos/${repo}/pulls/${number}`, PullHead, what)
      const { ref, repo: from } = pull.head
      if (!from) return null
      // A fork's pushes are in the fork's activity, not the base repo's.
      const branch = encodeURIComponent(`refs/heads/${ref}`)
      const url = `${API}/repos/${from.full_name}/activity?ref=${branch}&per_page=100`
      return (await getJson(url, z.array(Activity), what)).reverse()
    },

    async getFiles(repo: string, number: number): Promise<ChangedFile[] | null> {
      const files = await getAll(
        "listing changed files",
        `${API}/repos/${repo}/pulls/${number}/files?per_page=100`,
        PullFile,
        422,
      )
      return files && files.length < MAX_FILES ? files : null
    },

    async getResolvedThreads(repo: string, number: number): Promise<number[] | null> {
      const [owner = "", name = ""] = repo.split("/")
      if (!tokens.fineGrained.has(owner.toLowerCase())) return null
      const ids: number[] = []
      let after: string | null = null
      do {
        const page: z.infer<typeof ReviewThreadsResponse> = await graphql(
          ReviewThreadsResponse,
          REVIEW_THREADS,
          { owner, name, number, after },
          "reading review threads",
        )
        const threads = page.data.repository.pullRequest.reviewThreads
        for (const t of threads.nodes) {
          const id = t.comments.nodes[0]?.databaseId
          if (t.isResolved && id != null) ids.push(id)
        }
        after = threads.pageInfo.hasNextPage ? threads.pageInfo.endCursor : null
      } while (after)
      return ids
    },

    async listFiles(repo, dir, commit) {
      const url = `${API}/repos/${repo}/contents/${dir}?ref=${commit}`
      const files = await getJson(url, z.array(DirEntry), "listing schema files")
      return new Map(files.map((f) => [f.name, f.sha]))
    },

    async getBlob(repo, sha, maxBytes) {
      const url = `${API}/repos/${repo}/git/blobs/${sha}`
      const res = await ghFetch(url, {
        headers: { accept: "application/vnd.github.raw+json" },
        signal: AbortSignal.timeout(BLOB_MS),
      })
      if (!res.ok) throw await failure(res, "GET", "reading a file")
      const chunks: Uint8Array[] = []
      let size = 0
      for await (const chunk of res.body ?? []) {
        size += chunk.length
        if (size > maxBytes) throw new Error(`A file on GitHub is over ${maxBytes} bytes`)
        chunks.push(chunk)
      }
      return Buffer.concat(chunks)
    },

    async getMergeBase(repo, base, head) {
      // Page 2 omits the changed-files list, which isn't needed here.
      const url = `${API}/repos/${repo}/compare/${base}...${head}?per_page=1&page=2`
      const c = await getJson(url, Comparison, "comparing commits")
      return c.merge_base_commit.sha
    },

    async listRuns(repo: string): Promise<WorkflowRun[]> {
      const url = `${API}/repos/${repo}/actions/runs?status=completed&per_page=${RUNS}`
      const runs = await getJson(url, WorkflowRuns(repo), "listing workflow runs")
      return runs.workflow_runs.flat()
    },

    viewer() {
      return getJson(`${API}/user`, User, "reading the viewer")
    },

    async getMergeInfo(repo, number) {
      const what = "reading the pull request to merge"
      // Stop retrying the PR if the parallel repo fetch already failed.
      let failed = false
      const pull = async () => {
        let p = await getJson(`${API}/repos/${repo}/pulls/${number}`, MergePull, what)
        for (let i = 1; i < MERGEABLE_TRIES && unworked(p) && !failed; i++) {
          await new Promise((r) => setTimeout(r, MERGEABLE_RETRY_MS))
          if (failed) break
          p = await getJson(`${API}/repos/${repo}/pulls/${number}`, MergePull, what)
        }
        return p
      }
      const [p, r] = await Promise.all([
        pull(),
        getRepoMerge(repo, "reading the repository to merge").catch((e: unknown) => {
          failed = true
          throw e
        }),
      ])
      return {
        headSha: p.head.sha,
        state: mergeStateOf(p),
        nodeId: p.node_id,
        autoMerge: p.auto_merge?.merge_method ?? null,
        ...r,
      }
    },

    getRepoMerge: (repo) => getRepoMerge(repo, "reading the repository's merge settings"),

    async merge(repo, number, sha, method) {
      const url = `${API}/repos/${repo}/pulls/${number}/merge`
      const res = await ghFetch(url, {
        method: "PUT",
        headers: { accept: "application/vnd.github+json" },
        body: JSON.stringify({ sha, merge_method: method }),
      })
      if (!res.ok) throw await failure(res, "PUT", "merging", { write: true })
    },

    async getAutoMerge(repo, number) {
      const url = `${API}/repos/${repo}/pulls/${number}`
      const p = await getJson(url, MergePull, "reading the pull request")
      return { nodeId: p.node_id, autoMerge: p.auto_merge?.merge_method ?? null }
    },

    async enableAutoMerge(repo, nodeId, sha, method) {
      const variables = {
        pullRequestId: nodeId,
        mergeMethod: method.toUpperCase(),
        expectedHeadOid: sha,
      }
      await mutate(repo, ENABLE_AUTO_MERGE, variables, "enabling auto-merge")
    },

    async disableAutoMerge(repo, nodeId) {
      const variables = { pullRequestId: nodeId }
      await mutate(repo, DISABLE_AUTO_MERGE, variables, "disabling auto-merge")
    },

    write,
  }
}

/** Retry limit and delay while GitHub computes PR mergeability. */
const MERGEABLE_TRIES = 4
const MERGEABLE_RETRY_MS = 1000

/** True while GitHub is still computing mergeability for an open non-draft PR. */
const unworked = (p: z.infer<typeof MergePull>) =>
  p.mergeable == null && p.state === "open" && !p.draft

const MergePull = z.object({
  node_id: z.string(),
  auto_merge: z.object({ merge_method: MergeMethod }).nullish(),
  head: z.object({ sha: z.string() }),
  state: z.string(),
  draft: z.boolean().nullish(),
  merged: z.boolean().nullish(),
  mergeable: z.boolean().nullish(),
  mergeable_state: z.string().nullish(),
})

/** Repo merge settings (only returned by GitHub to tokens with push access). */
const MergeRepo = z.object({
  allow_auto_merge: z.boolean().nullish(),
  allow_squash_merge: z.boolean().nullish(),
  allow_merge_commit: z.boolean().nullish(),
  allow_rebase_merge: z.boolean().nullish(),
})

/** Map GitHub's PR state and `mergeable_state` to MergeState (`has_hooks` counts as `clean`). */
const mergeStateOf = (p: z.infer<typeof MergePull>): MergeState =>
  p.merged
    ? "merged"
    : p.state !== "open"
      ? "closed"
      : p.draft
        ? "draft"
        : match(p.mergeable_state)
            .with("clean", "has_hooks", () => "clean" as const)
            .with("unstable", "blocked", "behind", "dirty", "draft", (s) => s)
            .otherwise(() => "unknown" as const)

/** Allowed merge methods in preference order (omitted flags default to allowed). */
const methodsOf = (r: z.infer<typeof MergeRepo>): MergeMethod[] =>
  MergeMethod.options.filter(
    (m) =>
      ({
        squash: r.allow_squash_merge,
        merge: r.allow_merge_commit,
        rebase: r.allow_rebase_merge,
      })[m] !== false,
  )
