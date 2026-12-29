// Pure automatic rule evaluation; Inbox.#decide gathers inputs and delivers resulting dones.

import {
  ClosedState,
  UNADDRESSED_REASONS,
  UNSUBSCRIBED,
  type NewsItem,
  type RuleActor,
  type RuleMatch,
  type ThreadState,
} from "./types.ts"

/** Rule inputs for an inbox thread's newest unresolved sighting. */
export interface Facts {
  state: ThreadState | null
  reason: string
  updatedAt: string
  /** True if this is the thread's only unresolved sighting. */
  sole: boolean
  /** True if this sighting newly addresses the user. */
  addressed: boolean
  /** True if the `merged` rule already cleared the thread since the last external action. */
  closeHandled: boolean
  unsubscribed: boolean
  /** User's latest close or merge with no later external activity (see closedByOwn). */
  closedOwn: { match: RuleMatch; at: string } | null
  /** News since the previous sighting, or null if unknown. */
  news: readonly NewsItem[] | null
  /** Matching filters.json rule, if any. */
  filter: RuleMatch | null
}

/** Pick the first automatic rule (`merged`, `unsubscribed`, or `filter`) that
 *  marks the thread done, or null.
 *
 *  `merged` can clear earlier unresolved sightings (and pre-close failed CI runs) because
 *  the user visited the thread to close it. The other rules require `sole` so they never
 *  clear an earlier unresolved sighting. */
export function decide(f: Facts): { actor: RuleActor; match: RuleMatch } | null {
  const close = f.closedOwn
  if (
    close &&
    ClosedState.safeParse(f.state).success &&
    (!f.addressed || (f.reason === "ci_activity" && f.updatedAt < close.at)) &&
    !f.closeHandled
  )
    return { actor: "merged", match: close.match }
  if (!f.sole) return null
  const quiet =
    UNADDRESSED_REASONS.has(f.reason) && !!f.news && f.news.every((e) => !e.mentionsYou)
  if (f.unsubscribed && quiet) return { actor: "unsubscribed", match: UNSUBSCRIBED }
  return f.filter && { actor: "filter", match: f.filter }
}
