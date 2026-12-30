// Parser, compiler, and evaluator for user-defined filter rules in filters.json.

import { readFile } from "node:fs/promises"
import { matchesGlob } from "node:path"
import { z } from "zod"
import {
  ADDRESSED_REASONS,
  DIRECT_REASONS,
  actorLogin,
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

/** Schema for a single filters.json rule. `issueText` prefixes validation errors with the rule label. */
const Rule = z
  .strictObject(
    {
      id: z
        .string("must be a non-empty string")
        .refine(hasText, "must be a non-empty string"),
      name: z
        .string("must be a non-empty string")
        .refine(hasText, "must be a non-empty string"),
      /** Repo full name ("owner/repo") or list of repo names. */
      repo: z
        .union(
          [
            z.string().refine(hasText, REPO_ERROR),
            z.array(z.string().refine(hasText, REPO_ERROR)).min(1, REPO_ERROR),
          ],
          REPO_ERROR,
        )
        .nullish(),
      /** Skip when the user is addressed by reason or a mention in a new item.
       *  Repeated `author`/`comment` reasons still match if every new item is a push. */
      skipIfAddressed: z.boolean("must be a boolean").optional(),
      /** Match thread author login (case-insensitive; any login matches). */
      authors: terms,
      /** Match when there is at least one new item and all are by these logins (case-insensitive). */
      itemActors: terms,
      /** Match thread title (word-boundary, case-insensitive; any term matches). */
      title: terms,
      /** Match title, opening body (before first clear), and new item bodies/paths. */
      body: terms,
      /** Exclude if thread title matches any term. */
      excludeTitle: terms,
      /** Exclude if message text matches any term. */
      excludeBody: terms,
      /** Match a PR touching any matching glob (checking both old and new paths on renames). */
      files: terms,
      /** Exclude a PR touching any matching glob. Non-PRs are never excluded. */
      excludeFiles: terms,
      /** Prevent any other filter rule from marking a matching thread done. */
      keep: z.boolean("must be a boolean").optional(),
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
      [r.authors, r.itemActors, r.title, r.body, r.files].some((list) => !!list?.length),
    "needs at least one matcher (repo, authors, itemActors, title, body, or files)",
  )
  .refine(
    (r) => !(r.keep && r.skipIfAddressed),
    "a keep rule can't have skipIfAddressed, since it never marks a thread done",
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
  /** Whether the viewer performed this item. */
  own?: boolean
}

export interface FilterInput {
  repo: string
  kind: string
  reason: string
  title: string
  author: string | null
  /** Opening body, or null if unknown. */
  body: string | null
  /** Whether the user has cleared the thread before. */
  cleared: boolean
  /** New items since the previous sighting, or null without a complete timeline. */
  items: FilterItem[] | null
  /** True when a push arrived that isn't known to be the user's (its commits may be absent
   *  from `items` because commit timestamps use author dates). */
  othersPushed?: boolean
  /** True for an issue or PR whose current timeline could not be fetched. */
  timelineMissing?: boolean
  /** Changed PR file paths, or null if not yet loaded. */
  files: readonly string[] | null
}

export interface FilterResult {
  /** First matching done rule, unless blocked by a keep rule. */
  done: RuleMatch | null
  /** ID of the keep rule that blocked a matching done rule. */
  kept: string | null
  /** True if loading PR changed files could change the outcome. */
  needsFiles: boolean
}

/** Timeline events representing pushes rather than replies. */
const PUSH_EVENTS = new Set(["committed", "head_ref_force_pushed"])
const isPush = (item: FilterItem) => PUSH_EVENTS.has(item.event)

/** Compile a search term to a case-insensitive regex with word boundaries on
 *  sides starting or ending with a word character. */
export function compileTerm(term: string): RegExp {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")
  const start = /^\w/.test(term) ? "(?<!\\w)" : ""
  const end = /\w$/.test(term) ? "(?!\\w)" : ""
  return new RegExp(`${start}${escaped}${end}`, "i")
}

/** Format a Zod validation issue prefixed with its rule ID or index. */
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

/** Parse and validate raw filters.json content. */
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

/** Read and compile filters.json. Missing files return empty rules with no error;
 *  invalid or unreadable files return empty rules plus an error so no rules act. */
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

/** Combine title, opening body (if never cleared), and new item bodies and file paths. */
function messageText(input: FilterInput): string {
  const parts = [input.title]
  if (!input.cleared && input.body) parts.push(input.body)
  for (const item of input.items ?? []) {
    if (item.body) parts.push(item.body)
    if (item.path) parts.push(item.path)
  }
  return parts.join("\n")
}

/** Evaluate compiled rules against `input`, returning the first matching done rule
 *  unless a keep rule overrides it.
 *
 *  Rules requiring missing timeline items or opening body do not match (and a
 *  possible keep defers filtering when `timelineMissing` is set). File globs are
 *  checked last: while PR files are unknown, done rules needing them don't match
 *  and keep rules needing them keep the thread while setting `needsFiles`. */
export function evaluateFilters(
  rules: readonly CompiledRule[],
  input: FilterInput,
): FilterResult {
  const repo = input.repo.toLowerCase()
  const author = input.author?.toLowerCase() ?? null
  const text = messageText(input)
  const textKnown = input.body !== null || input.cleared
  const { items, files } = input
  const isPull = input.kind === "PullRequest"
  const changed = (globs: readonly string[] = []) =>
    files?.find((path) => globs.some((glob) => matchesGlob(path, glob)))

  const judge = (c: CompiledRule): RuleMatch | "files" | "timeline" | null => {
    const { rule } = c
    const needsText = !!c.body.length || !!c.excludeBody.length
    const needsItems = needsText || !!c.itemActors || !!rule.skipIfAddressed
    if (c.repos && !c.repos.has(repo)) return null
    if (c.authors && (!author || !c.authors.has(author))) return null
    const title = find(c.title, input.title)
    if (c.title.length && !title) return null
    if (find(c.excludeTitle, input.title)) return null
    if (rule.files?.length && !isPull) return null
    if ((needsItems && !items) || (needsText && !textKnown))
      return input.timelineMissing ? "timeline" : null
    const body = find(c.body, text)
    if (c.body.length && !body) return null
    if (find(c.excludeBody, text)) return null

    // Direct address reasons never match; repeated reasons only match push-only updates.
    const addressed =
      ADDRESSED_REASONS.has(input.reason) || !!items?.some((i) => i.mentionsYou)
    const pushesOnly = !!items?.length && items.every(isPush)
    if (
      rule.skipIfAddressed &&
      (DIRECT_REASONS.has(input.reason) || (addressed && !pushesOnly))
    )
      return null
    // Ignore the user's own items when checking itemActors.
    const actors = c.itemActors
    const others = items?.filter((i) => !i.own) ?? []
    if (actors) {
      if (input.othersPushed || !others.length) return null
      for (const item of others) {
        const login = actorLogin(item)
        if (!login || !actors.has(login.toLowerCase())) return null
      }
    }

    const needsFiles = !!rule.files?.length || !!rule.excludeFiles?.length
    if (isPull && needsFiles && !files) return "files"
    const file = changed(rule.files)
    if (rule.files?.length && !file) return null
    if (isPull && changed(rule.excludeFiles)) return null

    const named = { rule: rule.id, name: rule.name }
    if (file) return { ...named, condition: "files", term: file }
    if (actors) return { ...named, condition: "itemActors", items: others.length }
    if (body) return { ...named, condition: "body", term: body.term }
    if (title) return { ...named, condition: "title", term: title.term }
    if (c.authors) return { ...named, condition: "authors", term: input.author ?? "" }
    return { ...named, condition: "repo", term: input.repo }
  }

  let done: RuleMatch | null = null
  let needsFiles = false
  for (const c of rules) {
    const m = c.rule.keep ? null : judge(c)
    if (m === "timeline") continue
    if (m === "files") needsFiles = true
    else if (m) {
      done = m
      break
    }
  }
  if (!done && !needsFiles) return { done, kept: null, needsFiles }
  // A keep rule that matches without files settles immediately; one needing files keeps the thread until files load.
  let unsure: string | null = null
  for (const c of rules) {
    const m = c.rule.keep ? judge(c) : null
    if (m === "timeline") return { done: null, kept: null, needsFiles: false }
    if (m === "files") unsure ??= c.rule.id
    else if (m) return { done: null, kept: done ? c.rule.id : null, needsFiles: false }
  }
  if (unsure) return { done: null, kept: done ? unsure : null, needsFiles: true }
  return { done, kept: null, needsFiles }
}
