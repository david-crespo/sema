// Presentation shared by the list and thread views: times, a thread's kind
// and state, who marked it done, icons, the mode pill, and status messages.

import { match } from "ts-pattern"
import { ICONS, type IconName } from "./icons.ts"
import type { Done, RuleActor, ThreadRow, ThreadState, Mode } from "../src/types.ts"

export function ago(iso: string | null): string {
  if (!iso) return ""
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60_000)
  if (mins < 1) return "now"
  if (mins < 60) return `${mins}m`
  if (mins < 24 * 60) return `${Math.round(mins / 60)}h`
  if (mins < 7 * 24 * 60) return `${Math.round(mins / 1440)}d`
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" })
}

const recent = (iso: string) => Date.now() - Date.parse(iso) < 24 * 60 * 60_000

/** The local date of a time more than a day ago, like "Nov 19" (with the year
 *  when it isn't this one), and "" for a later time */
export function dayOf(iso: string | null | undefined): string {
  if (!iso || recent(iso)) return ""
  const date = new Date(iso)
  const sameYear = date.getFullYear() === new Date().getFullYear()
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(!sameYear && { year: "numeric" }),
  })
}

/** How long ago within the last day, and after that the local time of day,
 *  like "2:30pm" */
export function timeOf(iso: string | null): string {
  if (!iso || recent(iso)) return ago(iso)
  return new Date(iso)
    .toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    .replace(/\s+/g, "")
    .toLowerCase()
}

/** The date and time together, like "Nov 19, 2:30pm" */
export const when = (iso: string | null) =>
  [dayOf(iso), timeOf(iso)].filter(Boolean).join(", ")

export function fullTime(iso: string | null): string {
  if (!iso) return ""
  return new Date(iso).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  })
}

type Color = "open" | "done" | "closed" | "gray"
const STATES: Record<
  ThreadState,
  { color: Color; word: string; pr: IconName; issue: IconName }
> = {
  open: { color: "open", word: "open", pr: "pr-open", issue: "issue-open" },
  draft: { color: "gray", word: "draft", pr: "pr-draft", issue: "issue-open" },
  merged: { color: "done", word: "merged", pr: "pr-merged", issue: "issue-open" },
  closed: { color: "closed", word: "closed", pr: "pr-closed", issue: "issue-open" },
  completed: { color: "done", word: "closed", pr: "pr-open", issue: "issue-closed" },
  "not planned": { color: "gray", word: "closed", pr: "pr-open", issue: "issue-skip" },
}
const NO_STATE = { color: "gray", word: "", pr: "pr-open", issue: "issue-open" } as const

/** Icon, color, and words for a thread's kind and state */
export function kindInfo(row: Pick<ThreadRow, "kind" | "state">) {
  const s = row.state ? STATES[row.state] : NO_STATE
  const icon = match<string, IconName | null>(row.kind)
    .with("PullRequest", () => s.pr)
    .with("Issue", () => s.issue)
    .with("Discussion", () => "discussion")
    .with("Release", () => "release")
    .with("CheckSuite", () => "play")
    .otherwise(() => null)
  const kindWord = match(row.kind)
    .with("PullRequest", () => "PR")
    .with("CheckSuite", () => "Workflow run")
    .otherwise((kind) => kind)
  const label = [s.word, kindWord].filter(Boolean).join(" ")
  return { icon, color: s.color, stateWord: s.word, kindWord, label }
}

const RULES: Record<RuleActor, string> = {
  merged: "Merged rule",
  unsubscribed: "Unsubscribed rule",
  own: "Own rule",
  filter: "Filter",
}

/** Who marked a thread done and why, such as `You · unsubscribed` or
 *  `Filter "omicron: internals" · title has "wicket"` */
export function doneBy({ actor, unsubscribed, why }: Done): string {
  if (actor === "user") return unsubscribed ? "You · unsubscribed" : "You"
  if (!why) return RULES[actor]
  const n = why.items ?? why.newsTotal ?? why.news?.length
  const items = n ? ` (${n} item${n === 1 ? "" : "s"})` : ""
  const what = match(why.condition)
    .with("mergedByYou", () => "you merged it")
    .with("closedByYou", () => "you closed it")
    .with("unaddressed", () => "not addressed to you")
    .with("onlyYou", () => `only your activity${items}`)
    .with("itemActors", () => `activity only by listed people${items}`)
    .with("title", () => `title has "${why.term}"`)
    .with("body", () => `body has "${why.term}"`)
    .with("files", () => `changes ${why.term}`)
    .with("authors", () => `opened by ${why.term}`)
    .with("repo", () => `in ${why.term}`)
    .otherwise((condition) => condition)
  const who = actor === "filter" ? `Filter "${why.name ?? why.rule}"` : RULES[actor]
  return `${who} · ${what}`
}

/** A badge with a check mark and who marked a thread done and why */
export function DoneBadge({ done }: { done: Done }) {
  return (
    <span class="done-badge row">
      <Icon name="check" />
      <span>{doneBy(done)}</span>
    </span>
  )
}

/** An icon in the text's color, or in a state's color */
export function Icon(props: { name: IconName; color?: string; title?: string }) {
  return (
    <svg
      class={props.color ? `icon state-${props.color}` : "icon"}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
    >
      {props.title && <title>{props.title}</title>}
      {ICONS[props.name].map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  )
}

export function ModePill({ mode }: { mode: Mode | undefined }) {
  if (mode !== "simulate") return null
  return (
    <span class="mode-pill nowrap" title="Simulate mode (writes are simulated locally)">
      Simulate
    </span>
  )
}

export function Status(props: { text: string; error?: boolean; retry?: () => void }) {
  return (
    <div class={props.error ? "status-box error" : "status-box muted"}>
      {props.text}
      {props.retry && (
        <>
          <br />
          <button type="button" class="btn" onClick={props.retry}>
            Retry
          </button>
        </>
      )}
    </div>
  )
}
