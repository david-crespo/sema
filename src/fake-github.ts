// In-memory GitHub client for tests: a mutable `state` holds the notification
// listing, subjects, timelines, PR review comments, resolved review threads,
// PR files, bodies' fresh HTML, who reacted to comments, failed workflow
// runs, and each pull request's mergeability and repo's merge settings, and
// records listing requests, pull request checks, writes, merges, and
// auto-merge requests.
//
// A merge and the auto-merge mutations update that state as GitHub does: they
// refuse what GitHub refuses, throwing the same error as the real client, and
// otherwise update the pull request's subject and timeline and list its
// notifications again. `autoMerge` merges a pull request with auto-merge
// enabled, as GitHub does once its requirements are met.

import { createHash } from "node:crypto"
import { gitHubError, type GitHubClient, type Listing, type Subject } from "./github.ts"
import type {
  ChangedFile,
  MergeMethod,
  MergeState,
  Reactors,
  ThreadNotification,
  TimelineEvent,
  WorkflowRun,
  RepoMerge,
} from "./types.ts"

/** The head commit of the fake's pull requests, unless a test gives another */
export const HEAD_SHA = "c0ffee0000000000000000000000000000000000"
/** The commit of the base branch they are compared with */
export const BASE_SHA = "ba5e000000000000000000000000000000000000"

export const PR_URL = "https://api.github.com/repos/o/r/pulls/7"
const PR_8_URL = "https://api.github.com/repos/o/r/pulls/8"
export const COMMENT_URL = "https://api.github.com/repos/o/r/issues/comments/99"
export const T0 = "2026-11-20T10:00:00.000Z"
export const T1 = "2026-11-20T11:00:00.000Z"

/** A notification for pull request `number` of o/r, PR_URL unless another
 *  number is given */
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
    /** GitHub's X-Poll-Interval */
    pollSeconds: 60,
    listingError: null as Error | null,
    /** When each listing was requested, by Date.now() */
    listings: [] as number[],
    /** Each listing requested sooner than the poll interval GitHub gave with
     *  the one before, unless `pollExempt` was set for it */
    pollViolations: [] as string[],
    pollExempt: false,
    /** The If-Modified-Since of each listing request */
    listedSince: [] as (string | null)[],
    /** Each getPull, as "repo#number status" */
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
    /** The first comment ids of each pull request's resolved review threads,
     *  by "repo#number" */
    resolved: {} as Record<string, number[] | null>,
    resolvedFetches: 0,
    resolvedError: null as Error | null,
    timelineFetches: 0,
    timelineError: null as Error | null,
    /** Each pull request's changed files, by "repo#number", or null for one
     *  that GitHub gives no list for */
    files: {} as Record<string, ChangedFile[] | null>,
    fileFetches: 0,
    filesError: null as Error | null,
    /** The content of each file in a directory at a commit, by
     *  "commit:directory" and then by name */
    dirs: {} as Record<string, Record<string, string>>,
    /** Each read of a file, by its name */
    blobReads: [] as string[],
    blobError: null as Error | null,
    /** While set, each read of a file waits for it */
    blobHold: null as Promise<void> | null,
    /** The commit each pair of commits, as "base...head", has in common */
    mergeBases: {} as Record<string, string>,
    /** The HTML GitHub renders now for an opening post, by "repo#number", and
     *  for a comment, review comment, or review, by "repo#number event:id".
     *  A post or item with no entry is gone. */
    bodyHtml: {} as Record<string, string>,
    /** Each fetch of a body's HTML, keyed like `bodyHtml` */
    bodyHtmlFetches: [] as string[],
    bodyHtmlError: null as Error | null,
    /** The Markdown each comment has now, keyed by `owner/repo <id>`, when it
     *  isn't what the timeline has */
    comments: {} as Record<string, string>,
    /** Each fetch of a comment, keyed like `comments` */
    commentFetches: [] as string[],
    commentError: null as Error | null,
    /** Who reacted to each comment or review comment, keyed by
     *  `owner/repo event:id`. A comment with no entry has no reactions. */
    reactors: {} as Record<string, Reactors>,
    /** Each read of who reacted, keyed like `reactors` */
    reactorFetches: [] as string[],
    reactorsError: null as Error | null,
    /** Each repo's completed workflow runs, newest first */
    runs: {} as Record<string, WorkflowRun[]>,
    /** The repo of each listing of runs */
    runFetches: [] as string[],
    runsError: null as Error | null,
    writes: [] as string[],
    /** GitHub's `mergeable_state` for each open pull request that isn't a
     *  draft, by "repo#number": clean unless set. getMergeInfo reports it,
     *  and merge and auto-merge requests check it. Whether the pull request
     *  is open, merged, or a draft, and its head commit, come from
     *  `subjects`. Whether it has auto-merge enabled comes from `timelines`. */
    mergeable: {} as Record<string, Mergeable>,
    mergeInfoError: null as Error | null,
    /** Each repo's merge settings, in place of the defaults: every merge
     *  method and auto-merge allowed */
    repoMerge: {} as Record<string, Partial<RepoMerge>>,
    /** The repo of each read of its merge settings alone */
    repoMergeReads: [] as string[],
    repoMergeError: null as Error | null,
    /** While set, each read of a repo's merge settings waits for it */
    repoMergeHold: null as Promise<void> | null,
    /** Each merge requested, as "repo#number sha method", refused or not */
    merges: [] as string[],
    /** When set, each merge request fails with this error, whatever the
     *  pull request's state */
    mergeError: null as Error | null,
    /** Each auto-merge request, as "enable repo#number sha method" or
     *  "disable repo#number", refused or not */
    autoMerges: [] as string[],
    /** When set, each auto-merge request fails with this error, whatever
     *  the pull request's state */
    autoMergeError: null as Error | null,
    /** While set, each merge and auto-merge request waits for it before it
     *  is recorded, as one does while GitHub hasn't answered */
    mergeHold: null as Promise<void> | null,
    /** Whether a merge or auto-merge change by the user lists the pull
     *  request's notifications again, at the time of the change, as GitHub
     *  does for activity on a thread, the user's own included. sema's "own" and
     *  "merged" rules are for those notifications. */
    listsOwnActivity: true,
  }

  const repoMerge = (repo: string): RepoMerge => ({
    methods: ["squash", "merge", "rebase"],
    autoMergeAllowed: true,
    ...state.repoMerge[repo],
  })

  /** The pull request `repo#number` as GitHub has it: its subject, its
   *  timeline, its state for a merge, and the method of its auto-merge when
   *  that is enabled */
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
  /** The pull request with the GraphQL id `nodeId`, as getMergeInfo gives it */
  const pullByNode = (nodeId: string) => {
    const [, repo, number] = nodeId.match(/^pr:(.+)#(\d+)$/) ?? []
    return repo ? pullOf(repo, Number(number)) : null
  }

  let eventId = 1_000_000
  /** Append `events`, with their actors, to `pull`'s timeline at a time no
   *  earlier than now or than anything there. List the pull request's
   *  notifications again at that time, unless only the user acted and
   *  `listsOwnActivity` is off. */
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
  /** GitHub's merge of `pull` by `who`: it is merged and closed */
  const merge = (pull: Pull, who: string) => {
    state.subjects[pull.url] = { ...pull.subject, state: "closed", merged: true }
    happen(pull, { event: "merged", who }, { event: "closed", who })
  }
  // The poll interval GitHub gave with the last listing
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
      // Like GitHub's, the ETag changes with any change to the pull request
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

  /** Complete auto-merge as GitHub does once the pull request `repo#number`
   *  meets its requirements: merge it with the enabled method, recording
   *  whoever enabled auto-merge as the actor. Throws when auto-merge isn't
   *  enabled. */
  function autoMerge(repo: string, number: number) {
    const p = pullOf(repo, number)
    const enabled =
      p.autoMerge && byTime(p.events).findLast((e) => AUTO_MERGE_ENABLED.has(e.event))
    if (!enabled) throw new Error(`${p.key} has no auto-merge enabled`)
    merge(p, enabled.who ?? ME)
  }

  return { state, client, autoMerge }
}

/** The sha git gives a file with the content `text` */
const shaOf = (text: string) =>
  createHash("sha1")
    .update(`blob ${Buffer.byteLength(text)}\0${text}`)
    .digest("hex")

/** A schema for Omicron's openapi/nexus/, with `types`: the fields of each by
 *  name, all strings, each with its description */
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

/** The login of the fake's user */
const ME = "me"

/** A pull request's `mergeable_state` while it is open and not a draft */
export type Mergeable = Exclude<MergeState, "merged" | "closed" | "draft">

/** The timeline event GitHub adds when auto-merge is enabled with each method */
const AUTO_MERGE_ENABLE: Record<MergeMethod, string> = {
  squash: "auto_squash_enabled",
  merge: "auto_merge_enabled",
  rebase: "auto_rebase_enabled",
}
const AUTO_MERGE_ENABLED = new Map(
  Object.entries(AUTO_MERGE_ENABLE).map(([m, e]) => [e, m as MergeMethod]),
)

/** The dated ones of `events`, oldest first */
const byTime = (events: readonly TimelineEvent[]) =>
  events.filter((e) => e.at !== null).sort((a, b) => Date.parse(a.at!) - Date.parse(b.at!))

/** The method of the auto-merge that `events` leave enabled, or null */
function autoMergeIn(events: readonly TimelineEvent[]): MergeMethod | null {
  const last = byTime(events).findLast(
    (e) => AUTO_MERGE_ENABLED.has(e.event) || e.event === "auto_merge_disabled",
  )
  return (last && AUTO_MERGE_ENABLED.get(last.event)) ?? null
}

/** Why GitHub refuses to merge `p` at `sha` with `method`, as the status
 *  and message of its response, or null when it merges. GitHub's REST docs
 *  give the statuses: 405 when the merge can't be done and 409 when `sha`
 *  isn't the head commit
 *  (https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request). The
 *  messages match those in other GitHub clients and their tests, except for
 *  a blocked or behind pull request, whose message depends on the repo's
 *  branch protection. */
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

/** Why GitHub refuses to enable auto-merge for `p` at `sha`, as the message
 *  of its GraphQL error, or null when it enables it. GitHub offers auto-merge
 *  only for a pull request that can't merge now
 *  (https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/automatically-merging-a-pull-request).
 *  For a clean or unstable one, it refuses with "Pull request Pull request is
 *  in clean status" (https://github.com/orgs/community/discussions/53088),
 *  which is why `gh pr merge --auto` merges those at once
 *  (https://github.com/cli/cli/blob/a2e5290/pkg/cmd/pr/merge/merge.go#L826-L833).
 *  "Auto merge is not allowed for this repository" is the message gh
 *  reports. GitHub's messages for the other refusals aren't documented, so
 *  this fake has its own: a dirty pull request or a draft in the clean-status
 *  phrasing, and the rest in GitHub's usual words. */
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

/** GitHub's GraphQL error for a node id that is no pull request's */
const unresolved = (nodeId: string) =>
  `Could not resolve to a node with the global id of '${nodeId}'`

/** The Markdown of a comment by Vercel's bot with a project for each of
 *  `deployments`. Each has the project's status as Vercel has it, such as
 *  `DEPLOYED`, and its preview host, left out when the project has no
 *  deployment. The deployment's page on Vercel is
 *  `https://vercel.com/acme/<status>`. */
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
