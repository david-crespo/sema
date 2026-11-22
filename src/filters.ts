// Read-time inbox filter engine. Rules are read from a user-editable
// filters.json file and evaluated on read without modifying the journal.

import { readFile } from "node:fs/promises"
import { z } from "zod"
import {
  ADDRESSED_REASONS,
  errorCode,
  errorMessage,
  isRecord,
  type FilterMatch,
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
      /** When true, do not filter threads where the user is addressed, unless
       *  every new item is a push event */
      skipIfAddressed: z.boolean("must be a boolean").optional(),
      /** Match thread author login (case-insensitive; any login matches) */
      authors: terms,
      /** Per-item rule: match individual timeline items by actor login
       *  (case-insensitive). Marks matching items with hiddenBy: rule.id and
       *  filters the thread only when at least one new item exists and every
       *  new item matches. */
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

export interface CompiledRule {
  rule: FilterRule
  repos: Set<string> | null
  authors: Set<string> | null
  itemActors: Set<string> | null
  title: RegExp[]
  body: RegExp[]
  excludeTitle: RegExp[]
  excludeBody: RegExp[]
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
}

export interface FilterInput {
  repo: string
  reason: string
  title: string
  author: string | null
  body: string
  /** Whether the user has previously cleared the thread */
  cleared: boolean
  /** New items since last clear, or null when the timeline is unavailable */
  items: FilterItem[] | null
}

export interface FilterEvaluation {
  filteredBy: FilterMatch | null
  /** Parallel to input.items (empty when input.items is null): the first
   *  per-item rule match that hid each item, or null */
  hiddenBy: (FilterMatch | null)[]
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
      title: (rule.title ?? []).map(compileTerm),
      body: (rule.body ?? []).map(compileTerm),
      excludeTitle: (rule.excludeTitle ?? []).map(compileTerm),
      excludeBody: (rule.excludeBody ?? []).map(compileTerm),
    }
  })
}

const fileCache = new Map<string, { text: string; loaded: LoadedFilters }>()

/** Read and compile filters.json at `filePath`. Absent file returns empty rules
 *  with no error; invalid JSON or schema returns empty rules with an error. */
export async function readFiltersFile(filePath: string): Promise<LoadedFilters> {
  let text: string | null
  try {
    text = await readFile(filePath, "utf8")
  } catch (e) {
    fileCache.delete(filePath)
    if (errorCode(e) === "ENOENT") return { rules: [], error: null }
    return { rules: [], error: `${FILTERS_FILE}: ${errorMessage(e)}` }
  }
  const cached = fileCache.get(filePath)
  if (cached && cached.text === text) return cached.loaded
  let loaded: LoadedFilters
  try {
    loaded = { rules: compileRules(parseFiltersFile(text)), error: null }
  } catch (e) {
    loaded = { rules: [], error: `${FILTERS_FILE}: ${errorMessage(e)}` }
  }
  fileCache.set(filePath, { text, loaded })
  return loaded
}

function matchesAny(regexes: readonly RegExp[], text: string): boolean {
  return regexes.some((re) => re.test(text))
}

function messageText(input: FilterInput): string {
  const parts = [input.title]
  if (!input.cleared && input.body) parts.push(input.body)
  if (input.items) {
    for (const item of input.items) {
      if (item.body) parts.push(item.body)
      if (item.path) parts.push(item.path)
    }
  }
  return parts.join("\n")
}

/** Evaluate `rules` against one thread and its new items. Returns the first
 *  matching rule for the thread (filteredBy) and, for each new item, the first
 *  per-item rule ID that hides it (hiddenBy). */
export function evaluateFilters(
  rules: readonly CompiledRule[],
  input: FilterInput,
): FilterEvaluation {
  const hiddenBy: (FilterMatch | null)[] = input.items ? input.items.map(() => null) : []
  if (!rules.length) return { filteredBy: null, hiddenBy }

  const addressed = ADDRESSED_REASONS.has(input.reason)
  const repoLower = input.repo.toLowerCase()
  const authorLower = input.author?.toLowerCase() ?? null
  let text: string | null = null
  const getText = () => (text ??= messageText(input))

  let filteredBy: FilterMatch | null = null

  for (const c of rules) {
    if (filteredBy && !c.itemActors) continue
    if (c.repos && !c.repos.has(repoLower)) continue
    if (c.authors && (!authorLower || !c.authors.has(authorLower))) continue
    if (c.title.length > 0 && !matchesAny(c.title, input.title)) continue
    if (c.body.length > 0 && !matchesAny(c.body, getText())) continue
    if (c.excludeTitle.length > 0 && matchesAny(c.excludeTitle, input.title)) continue
    if (c.excludeBody.length > 0 && matchesAny(c.excludeBody, getText())) continue

    if (c.itemActors) {
      if (!input.items || input.items.length === 0) continue
      let allMatched = true
      for (let i = 0; i < input.items.length; i++) {
        const item = input.items[i]!
        const actorMatch = !!item.who && c.itemActors.has(item.who.toLowerCase())
        const allowed = !c.rule.skipIfAddressed || !addressed || isPush(item)
        if (actorMatch && allowed) {
          if (hiddenBy[i] === null) {
            hiddenBy[i] = { id: c.rule.id, name: c.rule.name, scope: "item" }
          }
        } else {
          allMatched = false
        }
      }
      if (allMatched && !filteredBy) {
        filteredBy = { id: c.rule.id, name: c.rule.name, scope: "all_items" }
      }
      continue
    }

    if (c.rule.skipIfAddressed && addressed) {
      if (!input.items || input.items.length === 0 || !input.items.every(isPush)) continue
    }

    if (!filteredBy) {
      filteredBy = { id: c.rule.id, name: c.rule.name, scope: "thread" }
    }
  }

  return { filteredBy, hiddenBy }
}
