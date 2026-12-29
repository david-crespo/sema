// Pull request merge and auto-merge actions, plus cached per-repo merge settings.

import { match } from "ts-pattern"
import type { Context } from "./context.ts"
import type { PullWrites } from "./github.ts"
import { log, logError } from "./log.ts"
import {
  isPull,
  nameOf,
  type AutoMerge,
  type MergeInfo,
  type MergeMethod,
  type ThreadRef,
  type RepoMerge,
} from "./types.ts"

/** Cache TTL for a repository's allowed merge methods and auto-merge setting. */
const REPO_MERGE_MS = 60 * 60_000
type RepoMergeEntry = {
  at: number
  value: RepoMerge | null
  pending: Promise<RepoMerge | null> | null
}

export class Pulls {
  #ctx: Context
  /** Pull request write client (isolated to Pulls). */
  #github: PullWrites
  /** Lowercase repo owners with a configured fine-grained token. */
  #fineGrainedOwners: Set<string>
  /** Wakes the sync loop after GitHub accepts a write (see Inbox.wake). */
  #wake: () => void
  /** In-memory cache of per-repo merge settings, keyed by lowercase repo name. */
  #repoMerge = new Map<string, RepoMergeEntry>()

  constructor(
    ctx: Context,
    github: PullWrites,
    fineGrainedOwners: Iterable<string>,
    wake: () => void,
  ) {
    this.#ctx = ctx
    this.#github = github
    this.#fineGrainedOwners = new Set([...fineGrainedOwners].map((o) => o.toLowerCase()))
    this.#wake = wake
  }

  /** Return cached merge settings for `repo`, refreshing after REPO_MERGE_MS and
   *  deduplicating in-flight reads. Never fetches or waits when `storedOnly` is true. */
  async settings(repo: string, storedOnly: boolean): Promise<RepoMerge | null> {
    const key = repo.toLowerCase()
    const known = this.#repoMerge.get(key)
    if (known?.pending && !storedOnly) return known.pending
    const fresh = known && Date.now() - known.at < REPO_MERGE_MS
    if (storedOnly || fresh || this.#ctx.throttled) return known?.value ?? null
    const entry: RepoMergeEntry = {
      at: Date.now(),
      value: known?.value ?? null,
      pending: null,
    }
    entry.pending = this.#ctx.github
      .getRepoMerge(repo)
      .then(
        (value) => (entry.value = value),
        (e: unknown) => {
          logError(`couldn't read the merge settings of ${repo}`, e)
          return entry.value
        },
      )
      .finally(() => (entry.pending = null))
    this.#repoMerge.set(key, entry)
    return entry.pending
  }

  /** Update cached merge settings for `repo` from a merge-info response. */
  #noteRepoMerge(repo: string, { methods, autoMergeAllowed }: RepoMerge) {
    const value = { methods, autoMergeAllowed }
    this.#repoMerge.set(repo.toLowerCase(), { at: Date.now(), value, pending: null })
  }

  /** Return why `t` cannot be merged (not a PR, skipped repo, or missing token), or null. */
  refusal(t: ThreadRef & { kind: string }) {
    const owner = t.repo.split("/")[0]!
    return !isPull(t)
      ? "it isn't a pull request"
      : this.#ctx.skips(t.repo)
        ? `${t.repo} is in skipRepos`
        : !this.#fineGrainedOwners.has(owner.toLowerCase())
          ? `sema has no fine-grained token for ${owner}`
          : null
  }

  /** Validate thread `id` for merge actions, returning its detail, a refusal, or null if unknown. */
  #mergeable(id: number) {
    this.#ctx.open()
    const t = this.#ctx.store.threadData(id)?.detail
    if (!t) return null
    const why = this.refusal(t)
    return isPull(t) && !why ? t : { refused: `Can't merge ${nameOf(t)}: ${why}` }
  }

  /** Fetch live mergeability and allowed methods for PR `id`, or return a refusal or null. */
  async mergeInfo(id: number): Promise<MergeInfo | { refused: string } | null> {
    const m = this.#mergeable(id)
    if (!m || "refused" in m) return m
    const info = await this.#ctx.github.getMergeInfo(m.repo, m.number)
    this.#noteRepoMerge(m.repo, info)
    return { headSha: info.headSha, state: info.state, methods: info.methods }
  }

  /** Merge PR `id` at `sha` using `method` and wake sync (logged only in simulate mode).
   *  Stores nothing; the merge arrives in the next timeline sync. */
  async merge(
    id: number,
    sha: string,
    method: MergeMethod,
  ): Promise<{ ok: true } | { refused: string } | null> {
    const m = this.#mergeable(id)
    if (!m || "refused" in m) return m
    const { repo, number } = m
    await this.#sendAtOnce(`merge ${nameOf(m)}`, `by ${method} at ${sha}`, () =>
      this.#github.merge(repo, number, sha, method),
    )
    return { ok: true }
  }

  /** Enable auto-merge (using the repo's first allowed method) or disable it for PR `id`.
   *  Returns `{ changed }` if `displayedSha` is null or differs from GitHub's head SHA,
   *  no-ops if already in the requested state, and refuses states GitHub rejects (draft,
   *  closed, conflicting, or immediately mergeable). Stores nothing and wakes sync on success. */
  async autoMerge(
    id: number,
    enable: boolean,
    displayedSha: string | null = null,
  ): Promise<AutoMerge | { refused: string } | null> {
    const m = this.#mergeable(id)
    if (!m || "refused" in m) return m
    const { repo, number } = m
    if (!enable) {
      const { nodeId, autoMerge } = await this.#ctx.github.getAutoMerge(repo, number)
      if (autoMerge) {
        await this.#sendAtOnce(`disable auto-merge ${nameOf(m)}`, "", () =>
          this.#github.disableAutoMerge(repo, nodeId),
        )
      }
      return { method: null }
    }
    const info = await this.#ctx.github.getMergeInfo(repo, number)
    this.#noteRepoMerge(repo, info)
    if (displayedSha !== info.headSha) return { changed: info.headSha }
    if (info.autoMerge) return { method: info.autoMerge }
    const method = info.methods[0]
    const name = nameOf(m)
    const refused = !info.autoMergeAllowed
      ? `${repo} doesn't allow auto-merge`
      : match(info.state)
          .with("draft", () => `${name} is a draft`)
          .with("merged", () => `${name} is already merged`)
          .with("closed", () => `${name} is closed`)
          .with("dirty", () => `${name} has conflicts with its base branch`)
          .with(
            "clean",
            "unstable",
            () => `${name} can merge now, so auto-merge has nothing to wait for`,
          )
          .otherwise(() => null)
    if (refused) return { refused }
    if (!method) return { refused: `${repo} allows no merge method` }
    await this.#sendAtOnce(
      `enable auto-merge ${nameOf(m)}`,
      `by ${method} at ${info.headSha}`,
      () => this.#github.enableAutoMerge(repo, info.nodeId, info.headSha, method),
    )
    return { method }
  }

  /** Send a PR mutation immediately (no undo window) and wake sync on success.
   *  In simulate mode, only logs the action. */
  async #sendAtOnce(what: string, how: string, send: () => Promise<void>) {
    const line = `user ${what}${how && ` ${how}`}`
    if (this.#ctx.mode === "simulate") {
      log(`action ${line}, simulated: nothing sent`)
      return
    }
    try {
      await send()
    } catch (e) {
      const result = this.#ctx.throttle(e) ? "throttled" : "failed"
      logError(`request ${what} ${result}`, e)
      throw e
    }
    log(`action ${line}`)
    this.#wake()
  }
}
