// In-memory GitHub client for tests: a mutable `state` holds the notification
// listing, subjects, timelines, PR review comments, resolved review threads,
// PR files, bodies' fresh HTML, and failed workflow runs that the client
// serves, and records listing requests and writes.

import type { GitHubClient, Listing, Subject } from "./github.ts"
import type {
  ChangedFile,
  ThreadNotification,
  TimelineEvent,
  WorkflowRun,
} from "./types.ts"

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
        head: { sha: "c0ffee" },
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
    /** Each repo's completed workflow runs, newest first */
    runs: {} as Record<string, WorkflowRun[]>,
    /** The repo of each listing of runs */
    runFetches: [] as string[],
    runsError: null as Error | null,
    writes: [] as string[],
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
    async listRuns(repo: string) {
      state.runFetches.push(repo)
      if (state.runsError) throw state.runsError
      return state.runs[repo] ?? []
    },
    async viewer() {
      return { login: "me", name: "Me Myself" }
    },
    async write(op, id) {
      state.writes.push(`${op} ${id}`)
    },
  }

  return { state, client }
}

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
