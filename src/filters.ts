// Filter rules: the parser and compiler for the user-editable filters.json,
// and the evaluation of the rules against one notification. A matching rule
// is the filter rule among the automatic rules, which marks the notification
// done.

import { readFile } from "node:fs/promises"
import { z } from "zod"
import {
  ADDRESSED_REASONS,
  DIRECT_REASONS,
  errorCode,
  errorMessage,
  isRecord,
  type RuleMatch,
} from "./types.ts"

export const FILTERS_FILE = "filters.json"

const hasText = (s: string) => s.trim().length > 0
const TERMS_ERROR = "must be an array of non-empty strings"
const terms = z.array(z.string(TERMS_ERROR).min(1, TERMS_ERROR), TERMS_ERROR).optional()
const REPO_ERROR = "must be a non-empty string or non-empty array of strings"

/** A single rule from filters.json. Schema messages are completed with the
 *  rule's label by `issueText`. */
const Rule = z
  .strictObject(
    {
      id: z
        .string("must be a non-empty string")
        .refine(hasText, "must be a non-empty string"),
      name: z
        .string("must be a non-empty string")
        .refine(hasText, "must be a non-empty string"),
      /** Repository full name ("owner/repo") or list of repo names */
      repo: z
        .union(
          [
            z.string().refine(hasText, REPO_ERROR),
            z.array(z.string().refine(hasText, REPO_ERROR)).min(1, REPO_ERROR),
          ],
          REPO_ERROR,
        )
        .nullish(),
      /** When true, do not match a notification where the user is addressed:
       *  by its reason or by a mention in a new item. A reason of `author` or
       *  `comment`, which GitHub repeats, still matches when every new item is
       *  a push. */
      skipIfAddressed: z.boolean("must be a boolean").optional(),
      /** Match thread author login (case-insensitive; any login matches) */
      authors: terms,
      /** Match when there is at least one new item and every new item is by
       *  one of these logins (case-insensitive) */
      itemActors: terms,
      /** Match thread title (word-boundary, case-insensitive; any term matches) */
      title: terms,
      /** Match message text anywhere: title, opening body when never cleared,
       *  and every new item's body and file path */
      body: terms,
      /** Exclude when thread title matches any term */
      excludeTitle: terms,
      /** Exclude when message text anywhere matches any term */
      excludeBody: terms,
    },
    {
      error: (issue) =>
        issue.code === "unrecognized_keys"
          ? `unknown field "${issue.keys[0]}"`
          : "isn't an object",
    },
  )
  .refine(
    (r) =>
      r.repo != null ||
      [r.authors, r.itemActors, r.title, r.body].some((list) => !!list?.length),
    "needs at least one matcher (repo, authors, itemActors, title, or body)",
  )

const FiltersFile = z.strictObject(
  {
    rules: z.array(Rule, `"rules" must be an array`).superRefine((rules, ctx) => {
      const seen = new Set<string>()
      for (const { id } of rules) {
        if (seen.has(id)) ctx.addIssue(`duplicate rule id "${id}"`)
        seen.add(id)
      }
    }),
  },
  {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? `unknown top-level field "${issue.keys[0]}"`
        : `${FILTERS_FILE} isn't an object`,
  },
)

export type FilterRule = z.infer<typeof Rule>

/** A search term and its compiled pattern */
interface Term {
  term: string
  re: RegExp
}

export interface CompiledRule {
  rule: FilterRule
  repos: Set<string> | null
  authors: Set<string> | null
  itemActors: Set<string> | null
  title: Term[]
  body: Term[]
  excludeTitle: Term[]
  excludeBody: Term[]
}

export interface LoadedFilters {
  rules: CompiledRule[]
  error: string | null
}

export interface FilterItem {
  event: string
  who: string | null
  body?: string | null
  path?: string
  mentionsYou?: boolean
}

export interface FilterInput {
  repo: string
  reason: string
  title: string
  author: string | null
  /** The opening body, or null when unknown */
  body: string | null
  /** Whether the user has cleared the thread before */
  cleared: boolean
  /** New items since the previous sighting, or null without a complete timeline */
  items: FilterItem[] | null
}

/** Timeline events that represent pushes rather than direct replies */
const PUSH_EVENTS = new Set(["committed", "head_ref_force_pushed"])
const isPush = (item: FilterItem) => PUSH_EVENTS.has(item.event)

/** Compile a plain search term into a case-insensitive regex with word
 *  boundaries on sides that begin or end with a word character */
export function compileTerm(term: string): RegExp {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")
  const start = /^\w/.test(term) ? "(?<!\\w)" : ""
  const end = /\w$/.test(term) ? "(?!\\w)" : ""
  return new RegExp(`${start}${escaped}${end}`, "i")
}

/** An issue's message, led by the rule it is about: `rule "id"` when the rule
 *  has an ID, otherwise its index */
function issueText(issue: z.core.$ZodIssue, data: unknown): string {
  const [, index, field] = issue.path
  if (typeof index !== "number") return issue.message
  const rules = isRecord(data) && Array.isArray(data.rules) ? data.rules : []
  const raw: unknown = rules[index]
  const label =
    isRecord(raw) && typeof raw.id === "string" && hasText(raw.id)
      ? `rule "${raw.id}"`
      : `rules[${index}]`
  return field === undefined
    ? `${label}: ${issue.message}`
    : `${label}.${String(field)} ${issue.message}`
}

/** Parse and validate the text of a filters.json file */
export function parseFiltersFile(text: string): FilterRule[] {
  const data: unknown = JSON.parse(text)
  const result = FiltersFile.safeParse(data)
  if (result.success) return result.data.rules
  const [issue] = result.error.issues
  throw new Error(issue ? issueText(issue, data) : `${FILTERS_FILE} is invalid`)
}

const compileTerms = (terms: readonly string[] = []): Term[] =>
  terms.map((term) => ({ term, re: compileTerm(term) }))

export function compileRules(rules: readonly FilterRule[]): CompiledRule[] {
  return rules.map((rule) => {
    const repoList =
      rule.repo == null ? null : Array.isArray(rule.repo) ? rule.repo : [rule.repo]
    return {
      rule,
      repos: repoList ? new Set(repoList.map((r) => r.toLowerCase())) : null,
      authors: rule.authors?.length
        ? new Set(rule.authors.map((a) => a.toLowerCase()))
        : null,
      itemActors: rule.itemActors?.length
        ? new Set(rule.itemActors.map((a) => a.toLowerCase()))
        : null,
      title: compileTerms(rule.title),
      body: compileTerms(rule.body),
      excludeTitle: compileTerms(rule.excludeTitle),
      excludeBody: compileTerms(rule.excludeBody),
    }
  })
}

/** Read and compile filters.json at `filePath`. An absent file has no rules
 *  and no error. An unreadable or invalid one has no rules and an error, so
 *  that no rule acts rather than some. */
export async function readFiltersFile(filePath: string): Promise<LoadedFilters> {
  try {
    return {
      rules: compileRules(parseFiltersFile(await readFile(filePath, "utf8"))),
      error: null,
    }
  } catch (e) {
    if (errorCode(e) === "ENOENT") return { rules: [], error: null }
    return { rules: [], error: `${FILTERS_FILE}: ${errorMessage(e)}` }
  }
}

const find = (terms: readonly Term[], text: string) => terms.find((t) => t.re.test(text))

/** The title, the opening body when the user has never cleared the thread, and
 *  each new item's body and file path */
function messageText(input: FilterInput): string {
  const parts = [input.title]
  if (!input.cleared && input.body) parts.push(input.body)
  for (const item of input.items ?? []) {
    if (item.body) parts.push(item.body)
    if (item.path) parts.push(item.path)
  }
  return parts.join("\n")
}

/** The first rule that matches the notification, with what matched. A rule
 *  that looks at the new items (`itemActors`, `body`, `excludeBody`, or
 *  `skipIfAddressed`) matches only when they are known, and one that looks at
 *  the message text (`body` or `excludeBody`) only when the opening body is
 *  known or isn't part of it. */
export function evaluateFilters(
  rules: readonly CompiledRule[],
  input: FilterInput,
): RuleMatch | null {
  const repo = input.repo.toLowerCase()
  const author = input.author?.toLowerCase() ?? null
  const text = messageText(input)
  const textKnown = input.body !== null || input.cleared
  for (const c of rules) {
    const { rule } = c
    const { items } = input
    const needsText = !!c.body.length || !!c.excludeBody.length
    const needsItems = needsText || !!c.itemActors || !!rule.skipIfAddressed
    if ((needsItems && !items) || (needsText && !textKnown)) continue
    if (c.repos && !c.repos.has(repo)) continue
    if (c.authors && (!author || !c.authors.has(author))) continue
    const title = find(c.title, input.title)
    if (c.title.length && !title) continue
    const body = find(c.body, text)
    if (c.body.length && !body) continue
    if (find(c.excludeTitle, input.title) || find(c.excludeBody, text)) continue

    // A direct address never matches. A repeated reason that addresses the
    // user matches only when every new item is a push.
    const addressed =
      ADDRESSED_REASONS.has(input.reason) || !!items?.some((i) => i.mentionsYou)
    const pushesOnly = !!items?.length && items.every(isPush)
    if (
      rule.skipIfAddressed &&
      (DIRECT_REASONS.has(input.reason) || (addressed && !pushesOnly))
    )
      continue
    const actors = c.itemActors
    const byActors =
      !!items?.length && items.every((i) => !!i.who && !!actors?.has(i.who.toLowerCase()))
    if (actors && !byActors) continue

    const named = { rule: rule.id, name: rule.name }
    if (actors) return { ...named, condition: "itemActors", items: items?.length }
    if (body) return { ...named, condition: "body", term: body.term }
    if (title) return { ...named, condition: "title", term: title.term }
    if (c.authors) return { ...named, condition: "authors", term: input.author ?? "" }
    return { ...named, condition: "repo", term: input.repo }
  }
  return null
}
