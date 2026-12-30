// In-memory GitHub client for tests. Mutable `state` holds notifications,
// subjects, timelines, PR files, workflow runs, and merge settings while
// recording requests and writes.
//
// Merge and auto-merge methods mirror GitHub's validations, errors, and state
// transitions. `autoMerge` triggers a pending auto-merge as GitHub would once
// requirements are met.

import { createHash } from "node:crypto"
import { gitHubError, type GitHubClient, type Listing, type Subject } from "./github.ts"
import type {
  ChangedFile,
  MergeMethod,
  MergeState,
  Push,
  Reactors,
  ThreadNotification,
  TimelineEvent,
  WorkflowRun,
  RepoMerge,
} from "./types.ts"

/** Default head commit SHA for fake pull requests. */
export const HEAD_SHA = "c0ffee0000000000000000000000000000000000"
/** Default base commit SHA for fake pull requests. */
export const BASE_SHA = "ba5e000000000000000000000000000000000000"

export const PR_URL = "https://api.github.com/repos/o/r/pulls/7"
const PR_8_URL = "https://api.github.com/repos/o/r/pulls/8"
export const COMMENT_URL = "https://api.github.com/repos/o/r/issues/comments/99"
export const T0 = "2026-11-20T10:00:00.000Z"
export const T1 = "2026-11-20T11:00:00.000Z"

/** Build a PullRequest notification for `repo` (default o/r#7). */
export const makeNotification = (
  id: string,
  updatedAt = T0,
  reason = "subscribed",
  repo = "o/r",
  number = 7,
): ThreadNotification => ({
  id,
  reason,
  updatedAt,
  repo,
  privateRepo: false,
  subject: {
    title: `Thread ${id}`,
    kind: "PullRequest",
    url: `https://api.github.com/repos/o/r/pulls/${number}`,
    latestCommentUrl: COMMENT_URL,
  },
})

export function makeFakeGitHub() {
  const state = {
    inbox: [
      makeNotification("1"),
      makeNotification("2", T0, "subscribed", "o/r", 8),
    ] as ThreadNotification[],
    unchanged: false,
    /** Value returned for GitHub's X-Poll-Interval header. */
    pollSeconds: 60,
    listingError: null as Error | null,
    /** Timestamps (Date.now()) of each listInbox call. */
    listings: [] as number[],
    /** Recorded violations when listInbox is called before X-Poll-Interval elapses. */
    pollViolations: [] as string[],
    pollExempt: false,
    /** If-Modified-Since argument from each listInbox call. */
    listedSince: [] as (string | null)[],
    /** Recorded getPull calls as "repo#number status". */
    pullChecks: [] as string[],
    subjects: {
      [PR_URL]: {
        html_url: "https://github.com/o/r/pull/7",
        body: "Opening **markdown**",
        body_html: "<p>Opening <strong>markdown</strong></p>",
        user: { login: "alice" },
        labels: [{ name: "api" }],
        state: "open",
        additions: 120,
        deletions: 30,
        changed_files: 4,
        head: { sha: HEAD_SHA },
      },
      [PR_8_URL]: {
        html_url: "https://github.com/o/r/pull/8",
        body: "Another opening",
        body_html: "<p>Another opening</p>",
        user: { login: "alice" },
        labels: [],
        state: "open",
        head: { sha: "decaf" },
      },
      [COMMENT_URL]: {
        html_url: "https://github.com/o/r/pull/7#c99",
        body: "Latest comment",
        body_html: "<p>Latest comment</p>",
        user: { login: "bob" },
      },
    } as Record<string, Subject>,
    timelines: {} as Record<string, TimelineEvent[]>,
    reviewComments: {} as Record<string, TimelineEvent[]>,
    /** Root comment IDs of resolved review threads, keyed by "repo#number". */
    resolved: {} as Record<string, number[] | null>,
    resolvedFetches: 0,
    resolvedError: null as Error | null,
    timelineFetches: 0,
    timelineError: null as Error | null,
    /** Pushes to a PR's branch keyed by "repo#number", oldest first. */
    pushes: {} as Record<string, Push[]>,
    pushFetches: 0,
    pushesError: null as Error | null,
    /** PR changed files keyed by "repo#number" (null simulates an unavailable list). */
    files: {} as Record<string, ChangedFile[] | null>,
    fileFetches: 0,
    filesError: null as Error | null,
    /** Directory contents keyed by "commit:dir" then filename. */
    dirs: {} as Record<string, Record<string, string>>,
    /** Filenames read via getBlob. */
    blobReads: [] as string[],
    blobError: null as Error | null,
    /** Optional barrier pausing getBlob calls until resolved. */
    blobHold: null as Promise<void> | null,
    /** Merge-base commits keyed by "base...head". */
    mergeBases: {} as Record<string, string>,
    /** Rendered HTML keyed by "repo#number" (opening post) or "repo#number event:id". Missing entries return null. */
    bodyHtml: {} as Record<string, string>,
    /** Keys requested via getBodyHtml. */
    bodyHtmlFetches: [] as string[],
    bodyHtmlError: null as Error | null,
    /** Current comment Markdown keyed by "owner/repo id", overriding timeline text. */
    comments: {} as Record<string, string>,
    /** Keys requested via getComment. */
    commentFetches: [] as string[],
    commentError: null as Error | null,
    /** Comment reactors keyed by "owner/repo event:id". */
    reactors: {} as Record<string, Reactors>,
    /** Keys requested via getReactors. */
    reactorFetches: [] as string[],
    reactorsError: null as Error | null,
    /** Completed workflow runs per repo, newest first. */
    runs: {} as Record<string, WorkflowRun[]>,
    /** Repos requested via listRuns. */
    runFetches: [] as string[],
    runsError: null as Error | null,
    writes: [] as string[],
    /** GitHub `mergeable_state` for open non-draft PRs keyed by "repo#number" (default "clean").
     *  Open/merged/draft status and head SHA come from `subjects`; auto-merge state comes from `timelines`. */
    mergeable: {} as Record<string, Mergeable>,
    mergeInfoError: null as Error | null,
    /** Per-repo merge setting overrides (default: all methods and auto-merge allowed). */
    repoMerge: {} as Record<string, Partial<RepoMerge>>,
    /** Repos requested via getRepoMerge. */
    repoMergeReads: [] as string[],
    repoMergeError: null as Error | null,
    /** Optional barrier pausing getRepoMerge calls until resolved. */
    repoMergeHold: null as Promise<void> | null,
    /** Recorded merge calls as "repo#number sha method". */
    merges: [] as string[],
    /** Forced error for merge calls regardless of PR state. */
    mergeError: null as Error | null,
    /** Recorded auto-merge calls as "enable repo#number sha method" or "disable repo#number". */
    autoMerges: [] as string[],
    /** Forced error for enable/disable auto-merge calls. */
    autoMergeError: null as Error | null,
    /** Optional barrier pausing merge and auto-merge calls before recording. */
    mergeHold: null as Promise<void> | null,
    /** Whether own merge/auto-merge actions bump notification updatedAt (matching GitHub). */
    listsOwnActivity: true,
  }

  const repoMerge = (repo: string): RepoMerge => ({
    methods: ["squash", "merge", "rebase"],
    autoMergeAllowed: true,
    ...state.repoMerge[repo],
  })

  /** Current state of `repo#number` from subjects, timelines, and mergeable. */
  const pullOf = (repo: string, number: number) => {
    const key = `${repo}#${number}`
    const url = `https://api.github.com/repos/${repo}/pulls/${number}`
    const subject = state.subjects[url]
    const events = state.timelines[key] ?? []
    const mergeState: MergeState = subject?.merged
      ? "merged"
      : subject?.state === "closed"
        ? "closed"
        : subject?.draft
          ? "draft"
          : (state.mergeable[key] ?? "clean")
    const open = mergeState !== "merged" && mergeState !== "closed"
    return {
      key,
      url,
      subject,
      events,
      headSha: subject?.head?.sha ?? HEAD_SHA,
      mergeState,
      autoMerge: open ? autoMergeIn(events) : null,
    }
  }
  type Pull = ReturnType<typeof pullOf>
  /** Resolve a GraphQL node ID ("pr:repo#number") to its pull state. */
  const pullByNode = (nodeId: string) => {
    const [, repo, number] = nodeId.match(/^pr:(.+)#(\d+)$/) ?? []
    return repo ? pullOf(repo, Number(number)) : null
  }

  let eventId = 1_000_000
  /** Append `events` to `pull`'s timeline at a monotonic timestamp and bump
   *  matching notifications unless only ME acted with `listsOwnActivity` off. */
  const happen = (pull: Pull, ...events: { event: string; who: string }[]) => {
    const notifications = state.inbox.filter((n) => n.subject.url === pull.url)
    const latest = Math.max(
      Date.now(),
      ...[...pull.events.map((e) => e.at), ...notifications.map((n) => n.updatedAt)]
        .filter((t) => t !== null)
        .map((t) => Date.parse(t) + 1000),
    )
    const at = new Date(latest).toISOString()
    const added = events.map((e) => ({ ...e, id: eventId++, at }))
    state.timelines[pull.key] = [...pull.events, ...added]
    if (events.every((e) => e.who === ME) && !state.listsOwnActivity) return
    state.inbox = state.inbox.map((n) =>
      n.subject.url === pull.url ? { ...n, updatedAt: at } : n,
    )
  }
  /** Mark `pull` merged and closed by `who`. */
  const merge = (pull: Pull, who: string) => {
    state.subjects[pull.url] = { ...pull.subject, state: "closed", merged: true }
    happen(pull, { event: "merged", who }, { event: "closed", who })
  }
  // Poll interval returned by the previous listing.
  let polled = 0
  const client: GitHubClient = {
    async listInbox(since: string | null): Promise<Listing | null> {
      const last = state.listings.at(-1)
      if (last !== undefined && !state.pollExempt && Date.now() - last < polled * 1000)
        state.pollViolations.push(
          `listed ${(Date.now() - last) / 1000}s after the last listing, within its ${polled}s poll interval`,
        )
      state.listings.push(Date.now())
      state.listedSince.push(since)
      if (state.listingError) throw state.listingError
      polled = state.pollSeconds
      if (since && state.unchanged) return null
      return {
        threads: state.inbox,
        lastModified: "etag-1",
        pollSeconds: state.pollSeconds,
      }
    },
    async getSubject(url: string) {
      return state.subjects[url] ?? null
    },
    async getPull(repo, number, etag) {
      const p = pullOf(repo, number)
      // Mirror GitHub: ETag changes whenever the PR subject or timeline changes.
      const hash = createHash("sha1").update(JSON.stringify([p.subject, p.events]))
      const tag = p.subject ? `"${hash.digest("hex")}"` : null
      const status = !tag ? 404 : tag === etag ? 304 : 200
      state.pullChecks.push(`${p.key} ${status}`)
      return status === 304 ? null : { subject: p.subject ?? null, etag: tag }
    },
    async getBodyHtml(repo, number, item) {
      const key = `${repo}#${number}${item ? ` ${item.event}:${item.id}` : ""}`
      state.bodyHtmlFetches.push(key)
      if (state.bodyHtmlError) throw state.bodyHtmlError
      return state.bodyHtml[key] ?? null
    },
    async getComment(repo, id) {
      const key = `${repo} ${id}`
      state.commentFetches.push(key)
      if (state.commentError) throw state.commentError
      return state.comments[key] ?? null
    },
    async getReactors(repo, { event, id }) {
      const key = `${repo} ${event}:${id}`
      state.reactorFetches.push(key)
      if (state.reactorsError) throw state.reactorsError
      return state.reactors[key] ?? {}
    },
    async getTimeline(repo: string, number: number) {
      state.timelineFetches++
      if (state.timelineError) throw state.timelineError
      return state.timelines[`${repo}#${number}`] ?? []
    },
    async getReviewComments(repo: string, number: number) {
      return state.reviewComments[`${repo}#${number}`] ?? []
    },
    async getResolvedThreads(repo: string, number: number) {
      state.resolvedFetches++
      if (state.resolvedError) throw state.resolvedError
      return state.resolved[`${repo}#${number}`] ?? []
    },
    async getPushes(repo, number) {
      state.pushFetches++
      if (state.pushesError) throw state.pushesError
      return state.pushes[`${repo}#${number}`] ?? null
    },
    async getFiles(repo: string, number: number) {
      state.fileFetches++
      if (state.filesError) throw state.filesError
      const key = `${repo}#${number}`
      return key in state.files ? state.files[key]! : []
    },
    async listFiles(_repo, dir, commit) {
      const files = state.dirs[`${commit}:${dir}`]
      if (!files) throw gitHubError(404, `listing ${dir}`, "Not Found")
      return new Map(Object.entries(files).map(([name, text]) => [name, shaOf(text)]))
    },
    async getBlob(_repo, sha) {
      const files = Object.values(state.dirs).flatMap((d) => Object.entries(d))
      const [name, text] = files.find(([, text]) => shaOf(text) === sha)!
      state.blobReads.push(name)
      await state.blobHold
      if (state.blobError) throw state.blobError
      return Buffer.from(text)
    },
    async getMergeBase(_repo, base, head) {
      return state.mergeBases[`${base}...${head}`]!
    },
    async listRuns(repo: string) {
      state.runFetches.push(repo)
      if (state.runsError) throw state.runsError
      return state.runs[repo] ?? []
    },
    async viewer() {
      return { login: "me", name: "Me Myself" }
    },
    async getMergeInfo(repo, number) {
      if (state.mergeInfoError) throw state.mergeInfoError
      const p = pullOf(repo, number)
      return {
        headSha: p.headSha,
        state: p.mergeState,
        nodeId: `pr:${p.key}`,
        autoMerge: p.autoMerge,
        ...repoMerge(repo),
      }
    },
    async getRepoMerge(repo) {
      state.repoMergeReads.push(repo)
      await state.repoMergeHold
      if (state.repoMergeError) throw state.repoMergeError
      return repoMerge(repo)
    },
    async getAutoMerge(repo, number) {
      if (state.mergeInfoError) throw state.mergeInfoError
      const p = pullOf(repo, number)
      return { nodeId: `pr:${p.key}`, autoMerge: p.autoMerge }
    },
    async merge(repo, number, sha, method) {
      await state.mergeHold
      state.merges.push(`${repo}#${number} ${sha} ${method}`)
      if (state.mergeError) throw state.mergeError
      const p = pullOf(repo, number)
      const [status, message] = mergeRefusal(p, sha, method, repoMerge(repo)) ?? []
      if (status) throw gitHubError(status, "merging", message)
      merge(p, ME)
    },
    async enableAutoMerge(repo, nodeId, sha, method) {
      const p = pullByNode(nodeId)
      await state.mergeHold
      state.autoMerges.push(`enable ${p?.key ?? nodeId} ${sha} ${method}`)
      if (state.autoMergeError) throw state.autoMergeError
      const refused = p ? enableRefusal(p, sha, repoMerge(repo)) : unresolved(nodeId)
      if (refused) throw gitHubError(null, "enabling auto-merge", refused)
      happen(p!, { event: AUTO_MERGE_ENABLE[method], who: ME })
    },
    async disableAutoMerge(_repo, nodeId) {
      const p = pullByNode(nodeId)
      await state.mergeHold
      state.autoMerges.push(`disable ${p?.key ?? nodeId}`)
      if (state.autoMergeError) throw state.autoMergeError
      const refused = !p
        ? unresolved(nodeId)
        : !p.autoMerge
          ? "Pull request auto merge is not enabled"
          : null
      if (refused) throw gitHubError(null, "disabling auto-merge", refused)
      happen(p!, { event: "auto_merge_disabled", who: ME })
    },
    async write(op, id) {
      state.writes.push(`${op} ${id}`)
    },
  }

  /** Complete auto-merge for `repo#number` using its enabled method and actor,
   *  or throw if auto-merge is not enabled. */
  function autoMerge(repo: string, number: number) {
    const p = pullOf(repo, number)
    const enabled =
      p.autoMerge && byTime(p.events).findLast((e) => AUTO_MERGE_ENABLED.has(e.event))
    if (!enabled) throw new Error(`${p.key} has no auto-merge enabled`)
    merge(p, enabled.who ?? ME)
  }

  return { state, client, autoMerge }
}

/** Git blob SHA-1 for `text`. */
const shaOf = (text: string) =>
  createHash("sha1")
    .update(`blob ${Buffer.byteLength(text)}\0${text}`)
    .digest("hex")

/** Build a minimal Omicron OpenAPI schema with string-typed object fields. */
export const nexusSchema = (
  version: string,
  types: Record<string, Record<string, string>>,
) => {
  const schemas = Object.entries(types).map(([name, fields]) => {
    const properties = Object.entries(fields).map(([field, description]) => [
      field,
      { description, type: "string" },
    ])
    return [name, { type: "object", properties: Object.fromEntries(properties) }]
  })
  return JSON.stringify({
    openapi: "3.0.3",
    info: { title: "Oxide Region API", version },
    paths: {},
    components: { schemas: Object.fromEntries(schemas) },
  })
}

const ME = "me"

/** Merge states for an open, non-draft pull request. */
export type Mergeable = Exclude<MergeState, "merged" | "closed" | "draft">

/** Timeline event name for enabling auto-merge with each method. */
const AUTO_MERGE_ENABLE: Record<MergeMethod, string> = {
  squash: "auto_squash_enabled",
  merge: "auto_merge_enabled",
  rebase: "auto_rebase_enabled",
}
const AUTO_MERGE_ENABLED = new Map(
  Object.entries(AUTO_MERGE_ENABLE).map(([m, e]) => [e, m as MergeMethod]),
)

/** Dated events sorted oldest first. */
const byTime = (events: readonly TimelineEvent[]) =>
  events.filter((e) => e.at !== null).sort((a, b) => Date.parse(a.at!) - Date.parse(b.at!))

/** Currently enabled auto-merge method from `events`, or null. */
function autoMergeIn(events: readonly TimelineEvent[]): MergeMethod | null {
  const last = byTime(events).findLast(
    (e) => AUTO_MERGE_ENABLED.has(e.event) || e.event === "auto_merge_disabled",
  )
  return (last && AUTO_MERGE_ENABLED.get(last.event)) ?? null
}

/** Return [status, message] if GitHub would refuse to merge `p`, or null.
 *  Statuses follow GitHub's REST docs (405 unmergeable, 409 head mismatch):
 *  https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request */
function mergeRefusal(
  p: { subject: Subject | undefined; headSha: string; mergeState: MergeState },
  sha: string,
  method: MergeMethod,
  repo: RepoMerge,
): [number, string] | null {
  if (!p.subject) return [404, "Not Found"]
  return p.mergeState === "merged" || p.mergeState === "closed"
    ? [405, "Pull Request is not mergeable"]
    : p.mergeState === "draft"
      ? [405, "Pull Request is still a draft"]
      : sha !== p.headSha
        ? [409, "Head branch was modified. Review and try the merge again."]
        : !repo.methods.includes(method)
          ? [405, `${METHOD_NAMES[method]} are not allowed on this repository`]
          : p.mergeState === "dirty"
            ? [405, "Pull Request is not mergeable"]
            : p.mergeState === "blocked"
              ? [
                  405,
                  "At least 1 approving review is required by reviewers with write access.",
                ]
              : p.mergeState === "behind"
                ? [405, "Head branch is not up to date with the base branch"]
                : null
}

const METHOD_NAMES: Record<MergeMethod, string> = {
  squash: "Squash merges",
  merge: "Merge commits",
  rebase: "Rebase merges",
}

/** Return the GraphQL error message if GitHub would refuse auto-merge on `p`, or null.
 *  GitHub only allows auto-merge when a PR cannot merge immediately (clean or unstable
 *  returns "Pull request Pull request is in <state> status"; see
 *  https://github.com/orgs/community/discussions/53088 and
 *  https://github.com/cli/cli/blob/a2e5290/pkg/cmd/pr/merge/merge.go#L826-L833). */
function enableRefusal(
  p: { headSha: string; mergeState: MergeState },
  sha: string,
  repo: RepoMerge,
): string | null {
  return !repo.autoMergeAllowed
    ? "Auto merge is not allowed for this repository"
    : p.mergeState === "merged" || p.mergeState === "closed"
      ? "Pull request is closed"
      : sha !== p.headSha
        ? "Pull request head does not match expected head"
        : ["clean", "unstable", "dirty", "draft"].includes(p.mergeState)
          ? `Pull request Pull request is in ${p.mergeState} status`
          : null
}

/** GitHub GraphQL error for an unknown node ID. */
const unresolved = (nodeId: string) =>
  `Could not resolve to a node with the global id of '${nodeId}'`

/** Build a vercel[bot] comment body encoding deployment `[status, previewUrl?]` tuples. */
export const vercelBody = (...deployments: [status: string, previewUrl?: string][]) =>
  `[vc]: #hash+/=:${Buffer.from(
    JSON.stringify({
      projects: deployments.map(([nextCommitStatus, previewUrl = ""]) => ({
        previewUrl,
        inspectorUrl: `https://vercel.com/acme/${nextCommitStatus}`,
        nextCommitStatus,
      })),
    }),
  ).toString("base64")}\nThe latest updates on your projects.`
