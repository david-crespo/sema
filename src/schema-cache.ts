// On-disk cache of gzipped Nexus schema files for API diffs (see api-diff.ts).
//
// Files are stored by git blob SHA and verified on read and write so a PR cannot
// substitute mismatched content and corrupt entries are re-downloaded. Per-PR usage
// records prevent sweeping schemas still referenced by inbox PRs. Safe to delete anytime.

import { createHash } from "node:crypto"
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { gunzip, gzip } from "node:zlib"
import { z } from "zod"
import { logError } from "./log.ts"
import { errorMessage } from "./types.ts"

/** Retention period for schema files not used by any inbox PR. */
const KEEP_MS = 7 * 24 * 60 * 60_000
/** Total on-disk cache size cap (~500 gzipped schemas). */
const MAX_BYTES = 50 * 1024 * 1024
/** Max uncompressed schema size (schemas are ~1 MB). */
export const MAX_FILE_BYTES = 8 * 1024 * 1024

const BLOB = /^[0-9a-f]{40}\.gz$/
const USE = /^pull-(\d+)\.json$/

/** Blob SHAs used by a single PR's API diff. */
const Use = z.array(z.string())

/** Compute the git blob SHA-1 for `content`. */
export const blobSha = (content: Buffer) =>
  createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex")

export class SchemaCache {
  #dir: string
  #maxBytes: number
  /** In-flight reads and downloads keyed by blob SHA. */
  #pending = new Map<string, Promise<string>>()

  constructor(dir: string, maxBytes = MAX_BYTES) {
    this.#dir = dir
    this.#maxBytes = maxBytes
  }

  /** Load blob `sha` from disk cache, or download, verify, and cache it. */
  get(sha: string, download: () => Promise<Buffer>): Promise<string> {
    let file = this.#pending.get(sha)
    if (!file) {
      file = this.#load(sha, download).finally(() => this.#pending.delete(sha))
      this.#pending.set(sha, file)
    }
    return file
  }

  async #load(sha: string, download: () => Promise<Buffer>): Promise<string> {
    const name = `${sha}.gz`
    try {
      const packed = await readFile(join(this.#dir, name))
      const kept = await promisify(gunzip)(packed, { maxOutputLength: MAX_FILE_BYTES })
      if (blobSha(kept) === sha) return kept.toString()
    } catch {
      // Cache miss or corrupt file; fall through to download.
    }
    const content = await download()
    if (blobSha(content) !== sha) throw new Error(`GitHub sent the wrong file for ${sha}`)
    await this.#write(name, await promisify(gzip)(content))
    return content.toString()
  }

  /** Atomically write a cache file, logging and ignoring disk errors. */
  async #write(name: string, content: string | Buffer) {
    const part = join(this.#dir, `${name}.${crypto.randomUUID()}.part`)
    try {
      await mkdir(this.#dir, { recursive: true })
      await writeFile(part, content)
      await rename(part, join(this.#dir, name))
    } catch (e) {
      logError(`couldn't keep ${name} in the schema cache: ${errorMessage(e)}`)
      await rm(part, { force: true }).catch(() => {})
    }
  }

  /** Record the blob SHAs currently used by PR `number`. */
  use(number: number, files: string[]) {
    return this.#write(`pull-${number}.json`, JSON.stringify(files))
  }

  async #usedBy(record: string): Promise<string[]> {
    try {
      return Use.parse(JSON.parse(await readFile(join(this.#dir, record), "utf8")))
    } catch {
      return []
    }
  }

  /** Delete unused cache entries older than KEEP_MS, then evict oldest files
   *  (unused first) until total size fits under `#maxBytes`. */
  async sweep(inbox: ReadonlySet<number>) {
    const names = await readdir(this.#dir).catch(() => [])
    const used = new Set<string>()
    for (const name of names) {
      if (!inbox.has(Number(USE.exec(name)?.[1]))) continue
      used.add(name)
      for (const sha of await this.#usedBy(name)) used.add(`${sha}.gz`)
    }
    const kept: { name: string; at: number; size: number }[] = []
    for (const name of names) {
      const file = await stat(join(this.#dir, name)).catch(() => null)
      if (!file) continue
      if (!used.has(name) && Date.now() - file.mtimeMs > KEEP_MS) await this.#delete(name)
      else if (BLOB.test(name)) kept.push({ name, at: file.mtimeMs, size: file.size })
    }
    kept.sort((a, b) => Number(used.has(a.name)) - Number(used.has(b.name)) || a.at - b.at)
    let bytes = kept.reduce((n, f) => n + f.size, 0)
    for (const f of kept) {
      if (bytes <= this.#maxBytes) break
      await this.#delete(f.name)
      bytes -= f.size
    }
  }

  #delete(name: string) {
    return rm(join(this.#dir, name), { force: true }).catch((e: unknown) =>
      logError(`couldn't delete ${name} from the schema cache: ${errorMessage(e)}`),
    )
  }
}
