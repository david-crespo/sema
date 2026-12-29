// Shared UI helpers and components: timestamps, thread metadata, row summaries, icons, and status boxes.

import { match } from "ts-pattern"
import { ICONS, type IconName } from "./icons.ts"
import { newsDesc } from "./timeline.ts"
import type {
  Done,
  DoneRow,
  InboxRow,
  RowNews,
  RuleActor,
  ThreadRow,
  ThreadState,
  Mode,
} from "../src/types.ts"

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

/** Local date (e.g. "Nov 19", plus year if not current) for timestamps older than 24h, or "". */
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

/** Relative age within 24h, or local time of day (e.g. "2:30pm") for older timestamps. */
export function timeOf(iso: string | null): string {
  if (!iso || recent(iso)) return ago(iso)
  return new Date(iso)
    .toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    .replace(/\s+/g, "")
    .toLowerCase()
}

/** Combined date and time (e.g. "Nov 19, 2:30pm"). */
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
  merged: { color: "done", word: "merged", pr: "git-merge", issue: "issue-open" },
  closed: { color: "closed", word: "closed", pr: "pr-closed", issue: "issue-open" },
  completed: { color: "done", word: "closed", pr: "pr-open", issue: "issue-closed" },
  "not planned": { color: "gray", word: "closed", pr: "pr-open", issue: "issue-skip" },
}
const NO_STATE = { color: "gray", word: "", pr: "pr-open", issue: "issue-open" } as const

/** Icon, color token, and labels for a thread's kind and state. */
export function kindInfo(row: Pick<ThreadRow, "kind" | "state">) {
  const s = row.state ? STATES[row.state] : NO_STATE
  const icon = match<string, IconName | null>(row.kind)
    .with("PullRequest", () => s.pr)
    .with("Issue", () => s.issue)
    .with("Discussion", () => "discussion")
    .with("Release", () => "tag")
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

/** Format who marked a thread done and why (e.g. `You · unsubscribed` or `Filter "..." · ...`). */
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

export function DoneBadge({ done }: { done: Done }) {
  return (
    <span class="done-badge row">
      <Icon name="check" />
      <span>{doneBy(done)}</span>
    </span>
  )
}

/** Red cross badge shown when a PR's latest completed workflow run failed. */
export function FailedMark({ row }: { row: ThreadRow }) {
  const label = `CI failed: ${row.failedRuns.map((r) => r.name).join(", ")}`
  return (
    <span class="ci-cross shrink-0" role="img" aria-label={label} title={label}>
      ✕
    </span>
  )
}

/** Single-line activity preview under an inbox row's title. */
function NewsLine({ news }: { news: RowNews }) {
  return (
    <div class="row-news muted">
      <span class="truncate">
        <span class="row-news-who">{news.who || "someone"}</span> {newsDesc(news)}
        {news.text && `: ${news.text}`}
      </span>
      {news.more > 0 && <span class="nowrap shrink-0">+{news.more} more</span>}
    </div>
  )
}

/** Shared content of an inbox or done list row (icon, metadata, title, and news or done badge). */
export function RowSummary({ row }: { row: InboxRow | DoneRow }) {
  const k = kindInfo(row)
  const done = "done" in row ? row.done : null
  // Done rows display and sort by the done timestamp rather than latest activity.
  const at = done?.at ?? row.updatedAt
  return (
    <>
      <span class="row-icon row shrink-0">
        {k.icon && <Icon name={k.icon} color={k.color} title={k.label} />}
      </span>
      <span class="row-main">
        <span class="row-top muted">
          <span class="row-repo truncate" title={row.repo}>
            {row.repo.split("/").at(-1)}
          </span>
          <span class="shrink-0">
            {row.number ? `#${row.number}` : k.kindWord.toLowerCase()}
          </span>
          {row.failedRuns.length > 0 && <FailedMark row={row} />}
          {k.stateWord && k.stateWord !== "open" && (
            <span class={`row-state shrink-0 state-${k.color}`}>{k.stateWord}</span>
          )}
          {row.createdAt && (
            <time class="nowrap shrink-0" title={`Opened ${fullTime(row.createdAt)}`}>
              {dayOf(row.createdAt) || ago(row.createdAt)}
            </time>
          )}
          {"unseen" in row && row.unseen && (
            <span class="row-unseen shrink-0" role="img" aria-label="Unseen activity" />
          )}
          <time class="row-time nowrap shrink-0" title={fullTime(at)}>
            {ago(at)}
          </time>
        </span>
        <div class="row-subject">{row.title}</div>
        {"news" in row && row.news && <NewsLine news={row.news} />}
        {done && (done.actor !== "user" || done.unsubscribed) && <DoneBadge done={done} />}
      </span>
    </>
  )
}

/** Inline Octicon SVG tinted by currentColor or an optional state color. */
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
