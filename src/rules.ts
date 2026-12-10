// The automatic rules: which rule, if any, marks a thread done, as a pure
// function of what sema knows about the sighting the rules judge. The inbox
// gathers the facts and sends the done (see Inbox.#decide).

import {
  ClosedState,
  OWN,
  UNADDRESSED_REASONS,
  UNSUBSCRIBED,
  type Found,
  type NewsItem,
  type RuleActor,
  type RuleMatch,
  type ThreadState,
} from "./types.ts"

/** The facts the rules decide by, for one inbox thread. They are about the
 *  thread's newest unresolved sighting, so that a done covers what was
 *  judged. */
export interface Facts {
  state: ThreadState | null
  reason: string
  /** The sighting's time */
  updatedAt: string
  /** What sema found at the sighting and whether the user read someone
   *  else's new text on GitHub then (see foundSince), when this sync stored
   *  the sighting. Otherwise `found` is null: what an earlier sync found may
   *  no longer hold. */
  found: Found | null
  readText: boolean
  /** Whether it is the thread's only unresolved sighting */
  sole: boolean
  /** Whether it newly addresses the user */
  addressed: boolean
  /** Whether the merged rule has marked the thread done since someone else
   *  last acted on it */
  closeHandled: boolean
  /** Whether the user has unsubscribed from the thread */
  unsubscribed: boolean
  /** The user's close of the thread that nobody has acted after, with its
   *  time (see closedByOwn), or null when there is none or the thread has no
   *  timeline */
  closedOwn: { match: RuleMatch; at: string } | null
  /** The news since the previous sighting, or null when unknown */
  news: readonly NewsItem[] | null
  /** The filter rules' match */
  filter: RuleMatch | null
}

/** The rule that marks the thread done, with what matched, or null. The
 *  first of these that holds:
 *
 *  - `merged`: the user merged or closed the thread and nobody has acted
 *    since. It acts once per close, and never on a sighting that newly
 *    addresses the user, except one for a failed run from before the close,
 *    since the user was on the page at the close. For the same reason it
 *    clears earlier unresolved sightings too.
 *  - `unsubscribed`: the user unsubscribed, the sighting's reason doesn't
 *    address the user, and no news mentions the user.
 *  - `own`: the sighting found only the user's own activity, with no text by
 *    someone else that the user read on GitHub, since the user may reply
 *    again.
 *  - `filter`: a rule in filters.json matches.
 *
 *  The last three act only on a thread's sole unresolved sighting, so they
 *  never clear an earlier one. */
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
  if (f.found === "own" && !f.readText && !f.addressed) return { actor: "own", match: OWN }
  return f.filter && { actor: "filter", match: f.filter }
}
