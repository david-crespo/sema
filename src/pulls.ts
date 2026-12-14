// What the user asks of a pull request on GitHub: its merge, and enabling and
// disabling its auto-merge, each sent at once, with the repo's merge settings
// that its page needs.

import { match } from "ts-pattern"
import type { Context } from "./context.ts"
import type { PullWrites } from "./github.ts"
import { log, logError } from "./log.ts"
import {
  errorMessage,
  isPull,
  nameOf,
  type AutoMerge,
  type MergeInfo,
  type MergeMethod,
  type ThreadRef,
  type RepoMerge,
} from "./types.ts"

/** How long a page open goes without reading a repo's merge settings again */
const REPO_MERGE_MS = 60 * 60_000
type RepoMergeEntry = {
  at: number
  value: RepoMerge | null
  pending: Promise<RepoMerge | null> | null
}

export class Pulls {
  #ctx: Context
  /** The only writes to pull requests that sema sends */
  #github: PullWrites
  /** The lowercase owners with a fine-grained token */
  #fineGrainedOwners: Set<string>
  /** Wakes the sync once GitHub accepts a request (see Inbox.wake) */
  #wake: () => void
  /** Each repo's merge settings, by its lowercase name: when they were last
   *  read, the `value` of the last read that settled, and the read in
   *  flight, if any. In memory only, since GitHub has them and they rarely
   *  change. */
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

  /** The merge settings of `repo` for a page that offers Merge, as last read.
   *  They are read again from GitHub when they are an hour old or were never
   *  read, except for `storedOnly`, which never reads or waits for a read in
   *  flight. Other pages share a read in flight. A failed read is logged,
   *  keeps the settings as they were, or null, and isn't tried again for an
   *  hour. */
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
          logError(`couldn't read the merge settings of ${repo}: ${errorMessage(e)}`)
          return entry.value
        },
      )
      .finally(() => (entry.pending = null))
    this.#repoMerge.set(key, entry)
    return entry.pending
  }

  /** Keep `repo`'s merge settings from a read of what a merge needs */
  #noteRepoMerge(repo: string, { methods, autoMergeAllowed }: RepoMerge) {
    const value = { methods, autoMergeAllowed }
    this.#repoMerge.set(repo.toLowerCase(), { at: Date.now(), value, pending: null })
  }

  /** Why sema can't ask GitHub to merge `t`, or null when it can: it isn't a
   *  pull request, its repo is in skipRepos, for which nothing is sent, or
   *  sema has no fine-grained token for its owner */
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

  /** The pull request `id` when sema can ask GitHub to merge it, or why it
   *  can't (see refusal), or null for an unknown thread */
  #mergeable(id: number) {
    this.#ctx.open()
    const t = this.#ctx.store.threadData(id)?.detail
    if (!t) return null
    const why = this.refusal(t)
    return isPull(t) && !why ? t : { refused: `Can't merge ${nameOf(t)}: ${why}` }
  }

  /** What the merge of the pull request `id` needs from GitHub (see
   *  GitHubClient.getMergeInfo), why sema can't merge it, or null for an
   *  unknown thread. Throws GitHub's error. */
  async mergeInfo(id: number): Promise<MergeInfo | { refused: string } | null> {
    const m = this.#mergeable(id)
    if (!m || "refused" in m) return m
    const info = await this.#ctx.github.getMergeInfo(m.repo, m.number)
    this.#noteRepoMerge(m.repo, info)
    return { headSha: info.headSha, state: info.state, methods: info.methods }
  }

  /** Merge the pull request `id` at its head commit `sha` with `method`, and
   *  wake the sync when GitHub accepts it (see Inbox.wake), or in simulate, only
   *  log that it would have been sent. Nothing is stored: the merge comes in
   *  the pull request's timeline at its next notification. Returns why sema can't merge it, or
   *  null for an unknown thread. Throws GitHub's error. */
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

  /** Enable the auto-merge of the pull request `id` with the first merge
   *  method its repo allows, or disable it, and wake the sync when GitHub
   *  accepts it (see Inbox.wake), or in simulate, only log that it would have been
   *  sent. If the page had no head or GitHub reports a different one, return
   *  that head for confirmation before enabling. Refuse a pull request
   *  that is a draft, is merged or closed, or has conflicts, or whose repo
   *  doesn't allow auto-merge, and sends nothing when auto-merge is already
   *  as asked. It also refuses one that can merge now, clean or unstable,
   *  which GitHub would refuse. A refusal is in words that follow "Couldn't
   *  enable auto-merge: ". Nothing is stored. Returns the method of the
   *  auto-merge, null once it is disabled, why sema refused, or null for an
   *  unknown thread. Throws GitHub's error. */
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

  /** Send a merge or auto-merge request for the user with `send` now, not
   *  held as Done is, log it as `what` and then `how`, and wake the sync
   *  when GitHub accepts it (see Inbox.wake), or in simulate, only log that it
   *  would have been sent */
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
      logError(`request ${what} ${result}: ${errorMessage(e)}`)
      throw e
    }
    log(`action ${line}`)
    this.#wake()
  }
}
