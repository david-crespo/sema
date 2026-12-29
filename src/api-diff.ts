// Generates TypeScript client diffs for Nexus external API schema changes in
// Omicron pull requests.
//
// Omicron stores versioned schemas under openapi/nexus/. The latest is a full
// file; older versions are usually gitstubs (`<commit>:<path>`).
//
// PR contents are untrusted. Reads are restricted to Omicron's openapi/nexus/
// directory. The generator and formatter run in an isolated temp directory
// with an empty environment and strict time and memory limits. Generated code
// is never executed.

import { structuredPatch } from "diff"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { promisify } from "node:util"
import { match } from "ts-pattern"
import type { Context } from "./context.ts"
import { log, logError } from "./log.ts"
import { MAX_FILE_BYTES, SchemaCache } from "./schema-cache.ts"
import {
  CommitSha,
  isPull,
  nameOf,
  type ApiDiff,
  type ApiHunk,
  type ChangedFile,
  type PullContent,
} from "./types.ts"

export const API_REPO = "oxidecomputer/omicron"
export const SCHEMA_DIR = "openapi/nexus"

/** Timeout per codegen or format child process (normally well under 1s). */
const STEP_MS = 20_000
/** Timeout for synchronous diffing (normally a few milliseconds). */
const DIFF_MS = 1000
/** Max cached diffs in memory (most are a few KB). */
const DIFFS = 50
/** Minimum interval between schema cache sweeps. */
const SWEEP_MS = 60 * 60_000

/** Parsed Nexus schema filename, e.g., `nexus-2026121600.0.0-a7509a.json[.gitstub]`. */
interface Schema {
  name: string
  version: string
  stub: boolean
}

function schemaOf(name: string): Schema | null {
  const m = /^nexus-(\d+\.\d+\.\d+)-[0-9a-f]+\.json(\.gitstub)?$/.exec(name)
  return m && { name, version: m[1]!, stub: !!m[2] }
}

const inSchemaDir = (path: string) => path.startsWith(`${SCHEMA_DIR}/`)

/** Parse a schema path under SCHEMA_DIR, excluding gitstubs. */
function wholeSchemaAt(path: string | undefined): Schema | null {
  const s = path && inSchemaDir(path) ? schemaOf(path.slice(SCHEMA_DIR.length + 1)) : null
  return s?.stub ? null : s
}

const compareVersions = (a: string, b: string) => {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number))
  return x!.map((n, i) => n - y![i]!).find((d) => d !== 0) ?? 0
}

/** Return the latest and previous schema versions from SCHEMA_DIR filenames.
 *  Uses versioned files rather than the nexus-latest.json symlink, which GitHub
 *  truncates at 1 MB. */
export function pickSchemas(names: string[]) {
  const schemas = names
    .flatMap((n) => schemaOf(n) ?? [])
    .sort(
      (a, b) => compareVersions(a.version, b.version) || Number(b.stub) - Number(a.stub),
    )
  const latest = schemas.at(-1)
  const previous = schemas.findLast((s) => s.version !== latest?.version)
  return { latest, previous }
}

/** Determine whether `files` added `latest`, edited it in place (returning the
 *  prior filename in `before`), or left it untouched. */
export function changeTo(latest: Schema, files: ChangedFile[]) {
  const is = (path: string | undefined) => {
    const s = wholeSchemaAt(path)
    return s?.version === latest.version ? s.name : undefined
  }
  const before = files
    .map((f) =>
      match(f.status)
        .with("added", () => undefined)
        .with("renamed", () => is(f.previousPath))
        .with("removed", "modified", () => is(f.path))
        .exhaustive(),
    )
    .find((name) => name !== undefined)
  if (before) return { before }
  return files.some((f) => is(f.path)) ? "added" : "none"
}

/** Parse a `<commit>:<path>` gitstub into a commit SHA and schema filename, or throw. */
export function parseGitstub(text: string): { commit: string; name: string } {
  const [commit = "", path = "", ...rest] = text.trim().split(":")
  const schema = wholeSchemaAt(path)
  if (rest.length || !CommitSha.safeParse(commit).success || !schema)
    throw new Error("a gitstub isn't a commit and a schema's path")
  return { commit, name: schema.name }
}

/** Matches top-level type/class declarations or API methods in generated client code. */
const DECLARATION = /^export (?:type|interface|class) (\w+)|^ {4}(\w+): \(/
/** Matches standalone JSDoc opening lines (`/**`), excluding inline field docs. */
const DOC_START = /^(?: {4})?\/\*\*$/

/** Find the enclosing type or method declaration for line `at`. */
function declarationOf(lines: string[], at: number) {
  let i = at
  while (i >= 0 && !DOC_START.test(lines[i]!) && !DECLARATION.test(lines[i]!)) i--
  // A JSDoc block precedes the declaration it belongs to.
  if (DOC_START.test(lines[i] ?? ""))
    i = lines.findIndex((l, j) => j > i && DECLARATION.test(l))
  const m = DECLARATION.exec(lines[i] ?? "")
  return m && { line: i, name: m[1] ?? m[2]! }
}

/** Shift added/removed JSDoc boundaries so each declaration starts at its own
 *  comment instead of borrowing the next declaration's opening `/**`. */
function withOwnComment(lines: string[]): string[] {
  const out = [...lines]
  out.forEach((line, i) => {
    const sign = out[i + 1]?.[0]
    if (line[0] !== " " || !sign || !"+-".includes(sign) || !DOC_START.test(line.slice(1)))
      return
    let last = i + 1
    while (out[last + 1]?.[0] === sign) last++
    if (out[last]!.slice(1) !== line.slice(1)) return
    out[i] = out[last]!
    out[last] = line
  })
  return out
}

/** Compute diff hunks between two generated clients, annotating each hunk with
 *  its enclosing declaration when not already visible in the hunk. */
export function hunksOf(before: string, after: string): ApiHunk[] {
  const patch = structuredPatch("", "", before, after, "", "", {
    context: 3,
    timeout: DIFF_MS,
  })
  if (!patch) throw new Error("the clients are too different to compare")
  const sides = { "-": before.split("\n"), "+": after.split("\n") }
  return patch.hunks.map(({ oldStart, newStart, lines: raw }) => {
    const lines = withOwnComment(raw)
    // Skip leading blank lines or closing braces from the preceding declaration.
    const first = lines.findIndex((l) => /^[-+].*[\w*]/.test(l))
    const sign = lines[first]?.[0] === "-" ? "-" : "+"
    const own = (l: string) => l[0] === " " || l[0] === sign
    const start = (sign === "-" ? oldStart : newStart) - 1
    const at = start + lines.slice(0, Math.max(first, 0)).filter(own).length
    const found = declarationOf(sides[sign], at)
    const shown =
      found && found.line >= start && found.line < start + lines.filter(own).length
    return { within: found && !shown ? found.name : null, lines }
  })
}

const execFileAsync = promisify(execFile)
const require = createRequire(import.meta.url)
const GENERATOR = require.resolve("@oxide/openapi-gen-ts")
const FORMATTER = join(dirname(require.resolve("oxfmt/package.json")), "bin", "oxfmt")

/** Run a Node script in `dir` with an empty environment so GitHub tokens are never exposed. */
async function runNode(dir: string, script: string, ...args: string[]) {
  try {
    await execFileAsync(process.execPath, ["--max-old-space-size=512", script, ...args], {
      cwd: dir,
      env: {},
      timeout: STEP_MS,
      killSignal: "SIGKILL",
    })
  } catch (e) {
    logError(`${basename(script)} failed`, e)
    const step = script === GENERATOR ? "generate" : "format"
    throw new Error(`couldn't ${step} the client`, { cause: e })
  }
}

/** Generate and format `Api.ts` from `schema` in a fresh directory, blanking
 *  `apiVersion` so version bumps don't clutter the diff. */
async function generate(schema: string, dir: string): Promise<string> {
  await mkdir(dir)
  await writeFile(join(dir, "schema.json"), schema)
  // Empty config prevents oxfmt from searching parent directories.
  await writeFile(join(dir, "oxfmt.json"), "{}")
  await runNode(dir, GENERATOR, "schema.json", ".")
  await runNode(dir, FORMATTER, "--config", "oxfmt.json", "Api.ts")
  const client = await readFile(join(dir, "Api.ts"), "utf8")
  return client.replace(/^( *apiVersion = )".*";$/m, '$1"";')
}

/** Generate clients from two schemas and return their diff hunks. */
export async function diffClients(before: string, after: string): Promise<ApiHunk[]> {
  const dir = await mkdtemp(join(tmpdir(), "sema-api-diff-"))
  try {
    // Generate sequentially to halve peak memory usage.
    const a = await generate(before, join(dir, "a"))
    return hunksOf(a, await generate(after, join(dir, "b")))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Computed diff (null if no schema changed) and the git blob SHAs it used. */
interface Made {
  diff: ApiDiff | null
  files: string[]
}

export class ApiDiffs {
  #ctx: Context
  /** Null when no cache directory is configured (disables API diffs). */
  #cache: SchemaCache | null
  /** LRU cache of in-flight and completed diffs, keyed by `base...head`. */
  #made = new Map<string, Promise<Made>>()
  /** Serializes client generation one diff at a time. */
  #queue: Promise<unknown> = Promise.resolve()
  #sweptAt = 0

  constructor(ctx: Context, cacheDir: string | null) {
    this.#ctx = ctx
    this.#cache = cacheDir === null ? null : new SchemaCache(cacheDir)
  }

  /** Predict whether a PR in `repo` may have an API diff based on stored `files`. */
  outlook(repo: string, files: ChangedFile[] | null): PullContent["apiDiff"] {
    if (!this.#cache || repo !== API_REPO || this.#ctx.skips(repo)) return null
    return files?.some((f) => inSchemaDir(f.path)) ? "expected" : "possible"
  }

  /** Return the API diff for PR `id` at its current GitHub head, or null if none.
   *  Failed diffs are evicted so subsequent requests retry. */
  async diff(id: number): Promise<ApiDiff | null> {
    this.#ctx.open()
    const d = this.#ctx.store.threadData(id)?.detail
    const cache = this.#cache
    if (!cache || !d || !isPull(d) || !this.outlook(d.repo, null)) return null
    if (this.#ctx.throttled) throw new Error("GitHub is limiting requests")
    // Fetch the live PR because GitHub doesn't always emit a notification on push.
    const pull = (await this.#ctx.github.getPull(d.repo, d.number, null))?.subject
    const [base, head] = [pull?.base?.sha, pull?.head?.sha]
    if (!base || !head) return null
    const key = `${base}...${head}`
    let making = this.#made.get(key)
    if (!making) {
      const started = Date.now()
      making = this.#make(cache, { ...d, base, head })
      making.then(
        ({ diff }) => {
          const took = `${Date.now() - started}ms`
          if (diff) log(`api diff ${nameOf(d)} ${head} ${diff.from}..${diff.to} ${took}`)
        },
        (e: unknown) => {
          logError(`api diff ${nameOf(d)} ${head} failed`, e)
          if (this.#made.get(key) === making) this.#made.delete(key)
        },
      )
    }
    // Refresh LRU order and evict the oldest entries.
    this.#made.delete(key)
    this.#made.set(key, making)
    for (const old of this.#made.keys()) if (this.#made.size > DIFFS) this.#made.delete(old)
    const { diff, files } = await making
    await cache.use(d.number, files)
    return diff
  }

  async #make(
    cache: SchemaCache,
    pull: { id: number; number: number; base: string; head: string },
  ): Promise<Made> {
    const { github, store } = this.#ctx
    const { base, head } = pull
    const changed =
      store.files(pull.id, head) ?? (await github.getFiles(API_REPO, pull.number))
    if (!changed?.some((f) => inSchemaDir(f.path))) return { diff: null, files: [] }

    const files: string[] = []
    const read = (sha: string) => {
      files.push(sha)
      return cache.get(sha, () => github.getBlob(API_REPO, sha, MAX_FILE_BYTES))
    }
    const atHead = await github.listFiles(API_REPO, SCHEMA_DIR, head)
    /** Resolve schema `name` at `commit`, following gitstubs. */
    const readSchema = async (commit: string, name: string): Promise<string> => {
      const shas =
        commit === head ? atHead : await github.listFiles(API_REPO, SCHEMA_DIR, commit)
      const sha = shas.get(name)
      if (!sha) throw new Error(`${commit.slice(0, 7)} has no ${name}`)
      const text = await read(sha)
      if (!schemaOf(name)?.stub) return text
      const stub = parseGitstub(text)
      return readSchema(stub.commit, stub.name)
    }

    const { latest, previous } = pickSchemas([...atHead.keys()])
    if (!latest) throw new Error("the pull request has no schema")
    const change = changeTo(latest, changed)
    const to = latest.version
    if (change === "none") return { diff: { from: to, to, hunks: [] }, files }
    const inPlace = change !== "added"
    if (!inPlace && !previous) throw new Error(`${to} is the only version of the schema`)
    const [before, after] = await Promise.all([
      inPlace
        ? github
            .getMergeBase(API_REPO, base, head)
            .then((commit) => readSchema(commit, change.before))
        : readSchema(head, previous!.name),
      readSchema(head, latest.name),
    ])
    const making = this.#queue.then(() => diffClients(before, after))
    this.#queue = making.catch(() => {})
    return {
      diff: { from: inPlace ? to : previous!.version, to, hunks: await making },
      files,
    }
  }

  /** Delete unused schema files older than a week, at most once per hour. */
  async sweep() {
    if (!this.#cache || Date.now() - this.#sweptAt < SWEEP_MS) return
    this.#sweptAt = Date.now()
    const inbox = this.#ctx.store
      .inboxRows()
      .flatMap((r) => (r.repo === API_REPO && isPull(r) ? [r.number] : []))
    await this.#cache.sweep(new Set(inbox))
  }
}
