// Read-time inbox filter engine. Rules are read from a user-editable
// filters.json file and evaluated on read without modifying the journal.

import { readFile } from "node:fs/promises"
import { ADDRESSED_REASONS, isRecord, type FilterMatch } from "./types.ts"

export const FILTERS_FILE = "filters.json"

/** A single rule from filters.json */
export interface FilterRule {
  id: string
  name: string
  /** Optional repository full name ("owner/repo") or list of repo names */
  repo?: string | string[]
  /** When true, do not filter threads where the user is addressed, unless
   *  every new item is a push event */
  skipIfAddressed?: boolean
  /** Match thread author login (case-insensitive; any login matches) */
  authors?: string[]
  /** Per-item rule: match individual timeline items by actor login
   *  (case-insensitive). Marks matching items with hiddenBy: rule.id and
   *  filters the thread only when at least one new item exists and every
   *  new item matches. */
  itemActors?: string[]
  /** Match thread title (word-boundary, case-insensitive; any term matches) */
  title?: string[]
  /** Match message text anywhere: title, opening body when never cleared,
   *  and every new item's body and file path */
  body?: string[]
  /** Exclude when thread title matches any term */
  excludeTitle?: string[]
  /** Exclude when message text anywhere matches any term */
  excludeBody?: string[]
}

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

const RULE_KEYS = new Set([
  "id",
  "name",
  "repo",
  "skipIfAddressed",
  "authors",
  "itemActors",
  "title",
  "body",
  "excludeTitle",
  "excludeBody",
])

/** Compile a plain search term into a case-insensitive regex with word
 *  boundaries on sides that begin or end with a word character */
export function compileTerm(term: string): RegExp {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")
  const start = /^\w/.test(term) ? "(?<!\\w)" : ""
  const end = /\w$/.test(term) ? "(?!\\w)" : ""
  return new RegExp(`${start}${escaped}${end}`, "i")
}

function stringList(value: unknown, label: string, field: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string" && v.length > 0))
    throw new Error(`${label}.${field} must be an array of non-empty strings`)
  return value as string[]
}

/** Parse and validate the text of a filters.json file */
export function parseFiltersFile(text: string): FilterRule[] {
  const data: unknown = JSON.parse(text)
  if (!isRecord(data)) throw new Error(`${FILTERS_FILE} isn't an object`)
  for (const key of Object.keys(data)) {
    if (key !== "rules") throw new Error(`unknown top-level field "${key}"`)
  }
  if (!Array.isArray(data.rules)) throw new Error(`"rules" must be an array`)

  const seenIds = new Set<string>()
  return data.rules.map((raw, idx): FilterRule => {
    const label = `rules[${idx}]`
    if (!isRecord(raw)) throw new Error(`${label} isn't an object`)
    for (const key of Object.keys(raw)) {
      if (!RULE_KEYS.has(key)) throw new Error(`${label}: unknown field "${key}"`)
    }
    if (typeof raw.id !== "string" || !raw.id.trim())
      throw new Error(`${label}.id must be a non-empty string`)
    if (seenIds.has(raw.id)) throw new Error(`duplicate rule id "${raw.id}"`)
    seenIds.add(raw.id)
    if (typeof raw.name !== "string" || !raw.name.trim())
      throw new Error(`rule "${raw.id}": name must be a non-empty string`)

    let repo: string | string[] | undefined
    if (raw.repo !== undefined && raw.repo !== null) {
      if (typeof raw.repo === "string") {
        if (!raw.repo.trim()) throw new Error(`rule "${raw.id}": repo must be non-empty`)
        repo = raw.repo
      } else if (
        Array.isArray(raw.repo) &&
        raw.repo.length > 0 &&
        raw.repo.every((r) => typeof r === "string" && r.trim().length > 0)
      ) {
        repo = raw.repo as string[]
      } else {
        throw new Error(
          `rule "${raw.id}": repo must be a non-empty string or non-empty array of strings`,
        )
      }
    }

    if (raw.skipIfAddressed !== undefined && typeof raw.skipIfAddressed !== "boolean")
      throw new Error(`rule "${raw.id}": skipIfAddressed must be a boolean`)

    const ruleLabel = `rule "${raw.id}"`
    const authors = stringList(raw.authors, ruleLabel, "authors")
    const itemActors = stringList(raw.itemActors, ruleLabel, "itemActors")
    const title = stringList(raw.title, ruleLabel, "title")
    const body = stringList(raw.body, ruleLabel, "body")
    const excludeTitle = stringList(raw.excludeTitle, ruleLabel, "excludeTitle")
    const excludeBody = stringList(raw.excludeBody, ruleLabel, "excludeBody")

    const hasMatcher =
      repo !== undefined ||
      (authors?.length ?? 0) > 0 ||
      (itemActors?.length ?? 0) > 0 ||
      (title?.length ?? 0) > 0 ||
      (body?.length ?? 0) > 0
    if (!hasMatcher)
      throw new Error(
        `rule "${raw.id}": needs at least one matcher (repo, authors, itemActors, title, or body)`,
      )

    return {
      id: raw.id,
      name: raw.name,
      ...(repo !== undefined && { repo }),
      ...(raw.skipIfAddressed !== undefined && { skipIfAddressed: raw.skipIfAddressed }),
      ...(authors?.length && { authors }),
      ...(itemActors?.length && { itemActors }),
      ...(title?.length && { title }),
      ...(body?.length && { body }),
      ...(excludeTitle?.length && { excludeTitle }),
      ...(excludeBody?.length && { excludeBody }),
    }
  })
}

export function compileRules(rules: readonly FilterRule[]): CompiledRule[] {
  return rules.map((rule) => {
    const repoList =
      rule.repo === undefined ? null : Array.isArray(rule.repo) ? rule.repo : [rule.repo]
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
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { rules: [], error: null }
    return { rules: [], error: `${FILTERS_FILE}: ${(e as Error).message}` }
  }
  const cached = fileCache.get(filePath)
  if (cached && cached.text === text) return cached.loaded
  let loaded: LoadedFilters
  try {
    loaded = { rules: compileRules(parseFiltersFile(text)), error: null }
  } catch (e) {
    loaded = { rules: [], error: `${FILTERS_FILE}: ${(e as Error).message}` }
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
