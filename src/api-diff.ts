// What a pull request in Omicron changes in the TypeScript client of the
// Nexus external API: a diff of the clients generated from two versions of the
// API's schema, made for the pull request's head commit as GitHub has it now.
//
// Omicron keeps every version of the schema in openapi/nexus/. The latest is
// a whole file, and an older one is usually a gitstub, a file whose content is
// `<commit>:<path>`, which is where the whole file is.
//
// Anyone can open a pull request, so what is read from one isn't trusted.
// Files are read only from Omicron, and only from openapi/nexus/. The
// generator writes only files with fixed names, and it and the formatter run
// as processes with no environment, limits on time and memory, and a new
// directory. What they generate is never run.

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
  errorMessage,
  isPull,
  nameOf,
  type ApiDiff,
  type ApiHunk,
  type ChangedFile,
  type PullContent,
} from "./types.ts"

export const API_REPO = "oxidecomputer/omicron"
export const SCHEMA_DIR = "openapi/nexus"

/** How long each step of making a diff can take, in place of well under a
 *  second */
const STEP_MS = 20_000
/** How long comparing two clients can take, which holds up everything else.
 *  It takes a few milliseconds. */
const DIFF_MS = 1000
/** How many diffs to keep in memory. Most are a few KB. */
const DIFFS = 50
/** How often to look for schema files to delete */
const SWEEP_MS = 60 * 60_000

/** A version of the schema, by its file's name, such as
 *  `nexus-2026121600.0.0-a7509a.json`, or with `.gitstub` after it */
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

/** The schema a changed file's path is for, unless it is a gitstub */
function wholeSchemaAt(path: string | undefined): Schema | null {
  const s = path && inSchemaDir(path) ? schemaOf(path.slice(SCHEMA_DIR.length + 1)) : null
  return s?.stub ? null : s
}

const compareVersions = (a: string, b: string) => {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number))
  return x!.map((n, i) => n - y![i]!).find((d) => d !== 0) ?? 0
}

/** The latest version of the schema among the files of SCHEMA_DIR, and the
 *  version before it. nexus-latest.json is a link to the latest, but GitHub
 *  cuts a file read through a link off at 1 MB. */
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

/** What a pull request that changes `files` does to the `latest` version of
 *  the schema: adds it, edits it in place, when `before` is the name of the
 *  file it replaces, or neither */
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

/** Where the schema that a gitstub is for is: a commit, and a file's name in
 *  SCHEMA_DIR. Throws for anything else. */
export function parseGitstub(text: string): { commit: string; name: string } {
  const [commit = "", path = "", ...rest] = text.trim().split(":")
  const schema = wholeSchemaAt(path)
  if (rest.length || !CommitSha.safeParse(commit).success || !schema)
    throw new Error("a gitstub isn't a commit and a schema's path")
  return { commit, name: schema.name }
}

/** A line that starts a type or a method in the client */
const DECLARATION = /^export (?:type|interface|class) (\w+)|^ {4}(\w+): \(/
/** The start of a comment on one, unlike a field's, which is `/** text` */
const DOC_START = /^(?: {4})?\/\*\*$/

/** The line in `lines` that declares what line `at` is part of */
function declarationOf(lines: string[], at: number) {
  let i = at
  while (i >= 0 && !DOC_START.test(lines[i]!) && !DECLARATION.test(lines[i]!)) i--
  // A comment comes before what it is on
  if (DOC_START.test(lines[i] ?? ""))
    i = lines.findIndex((l, j) => j > i && DECLARATION.test(l))
  const m = DECLARATION.exec(lines[i] ?? "")
  return m && { line: i, name: m[1] ?? m[2]! }
}

/** `lines` with each added or removed declaration starting at its own comment.
 *  The lines between two comments' starts are the same change with the first
 *  start in it or the second, and a diff can pick the second. */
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

/** The changes from the client `before` to the client `after`, each hunk with
 *  the type or method its first change is in when its lines don't show it */
export function hunksOf(before: string, after: string): ApiHunk[] {
  const patch = structuredPatch("", "", before, after, "", "", {
    context: 3,
    timeout: DIFF_MS,
  })
  if (!patch) throw new Error("the clients are too different to compare")
  const sides = { "-": before.split("\n"), "+": after.split("\n") }
  return patch.hunks.map(({ oldStart, newStart, lines: raw }) => {
    const lines = withOwnComment(raw)
    // Past a blank line or a closing brace, which can be the end of what
    // comes before the change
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

/** Run a Node script in `dir`, without sema's environment, which has the tokens */
async function runNode(dir: string, script: string, ...args: string[]) {
  try {
    await execFileAsync(process.execPath, ["--max-old-space-size=512", script, ...args], {
      cwd: dir,
      env: {},
      timeout: STEP_MS,
      killSignal: "SIGKILL",
    })
  } catch (e) {
    logError(`${basename(script)} failed: ${errorMessage(e)}`)
    const step = script === GENERATOR ? "generate" : "format"
    throw new Error(`couldn't ${step} the client`, { cause: e })
  }
}

/** The client generated from `schema` in `dir`, a new directory. Its version is
 *  blank, so that it is never a change. */
async function generate(schema: string, dir: string): Promise<string> {
  await mkdir(dir)
  await writeFile(join(dir, "schema.json"), schema)
  // Without a config, the formatter looks for one in the directories above
  await writeFile(join(dir, "oxfmt.json"), "{}")
  await runNode(dir, GENERATOR, "schema.json", ".")
  await runNode(dir, FORMATTER, "--config", "oxfmt.json", "Api.ts")
  const client = await readFile(join(dir, "Api.ts"), "utf8")
  return client.replace(/^( *apiVersion = )".*";$/m, '$1"";')
}

/** The changes from the client generated from one schema to that from another */
export async function diffClients(before: string, after: string): Promise<ApiHunk[]> {
  const dir = await mkdtemp(join(tmpdir(), "sema-api-diff-"))
  try {
    // One at a time, to use half the memory
    const a = await generate(before, join(dir, "a"))
    return hunksOf(a, await generate(after, join(dir, "b")))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** A diff, or null for a pull request that doesn't change the schemas, and
 *  the blob shas of the files it is made from */
interface Made {
  diff: ApiDiff | null
  files: string[]
}

export class ApiDiffs {
  #ctx: Context
  /** Null when there is nowhere to keep schema files, as in most tests, and
   *  no pull request has a diff */
  #cache: SchemaCache | null
  /** The newest diffs asked for, by the commits they are for, which decide
   *  what is in them */
  #made = new Map<string, Promise<Made>>()
  /** The end of the queue of clients to generate, one diff's at a time */
  #queue: Promise<unknown> = Promise.resolve()
  #sweptAt = 0

  constructor(ctx: Context, cacheDir: string | null) {
    this.#ctx = ctx
    this.#cache = cacheDir === null ? null : new SchemaCache(cacheDir)
  }

  /** Whether the page of a pull request in `repo` asks for a diff, going by
   *  its stored `files` (see PullContent) */
  outlook(repo: string, files: ChangedFile[] | null): PullContent["apiDiff"] {
    if (!this.#cache || repo !== API_REPO || this.#ctx.skips(repo)) return null
    return files?.some((f) => inSchemaDir(f.path)) ? "expected" : "possible"
  }

  /** The diff for the pull request `id` at its head commit on GitHub now, or
   *  null when it has none. A failure isn't kept, so asking again tries
   *  again. Throws GitHub's error, or why there is no diff. */
  async diff(id: number): Promise<ApiDiff | null> {
    this.#ctx.open()
    const d = this.#ctx.store.threadData(id)?.detail
    const cache = this.#cache
    if (!cache || !d || !isPull(d) || !this.outlook(d.repo, null)) return null
    if (this.#ctx.throttled) throw new Error("GitHub is limiting requests")
    // The stored head commit can be behind, since GitHub doesn't always update
    // a notification at a push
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
          logError(`api diff ${nameOf(d)} ${head} failed: ${errorMessage(e)}`)
          if (this.#made.get(key) === making) this.#made.delete(key)
        },
      )
    }
    // Put it last, and drop the first when there are too many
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
    /** The whole schema in the file `name` of SCHEMA_DIR at `commit` */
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

  /** Delete old schema files that no pull request in the inbox uses, at most
   *  once an hour (see SchemaCache.sweep) */
  async sweep() {
    if (!this.#cache || Date.now() - this.#sweptAt < SWEEP_MS) return
    this.#sweptAt = Date.now()
    const inbox = this.#ctx.store
      .inboxRows()
      .flatMap((r) => (r.repo === API_REPO && isPull(r) ? [r.number] : []))
    await this.#cache.sweep(new Set(inbox))
  }
}
