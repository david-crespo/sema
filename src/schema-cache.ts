// The schema files the API diffs are made from (see api-diff.ts), kept on disk
// so that each is downloaded once. A file is gzipped under its git blob sha,
// which GitHub's listings have for it and which is checked against its content
// each time it is read or downloaded, so a pull request can't put a wrong file
// in another's place, and a corrupt file is downloaded again. Beside the files
// is a small record for each pull request of which ones its diff needed. A file
// is deleted once it was downloaded over a week ago and no pull request in the
// inbox uses it. Everything here can be deleted at any time.

import { createHash } from "node:crypto"
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { gunzip, gzip } from "node:zlib"
import { z } from "zod"
import { logError } from "./log.ts"
import { errorMessage } from "./types.ts"

/** How long a file that no inbox pull request uses is kept */
const KEEP_MS = 7 * 24 * 60 * 60_000
/** The most the files take on disk, about 500 of them */
const MAX_BYTES = 50 * 1024 * 1024
/** The largest file, unpacked. The schemas are about 1 MB. */
export const MAX_FILE_BYTES = 8 * 1024 * 1024

const BLOB = /^[0-9a-f]{40}\.gz$/
const USE = /^pull-(\d+)\.json$/

/** The record of a pull request: the blob shas of the files it uses */
const Use = z.array(z.string())

/** The sha git gives a file with this content */
export const blobSha = (content: Buffer) =>
  createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex")

export class SchemaCache {
  #dir: string
  #maxBytes: number
  /** Reads and downloads in flight, by sha */
  #pending = new Map<string, Promise<string>>()

  constructor(dir: string, maxBytes = MAX_BYTES) {
    this.#dir = dir
    this.#maxBytes = maxBytes
  }

  /** The file with the blob sha `sha`, from disk or else from `download` */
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
      // Missing or corrupt, so downloaded
    }
    const content = await download()
    if (blobSha(content) !== sha) throw new Error(`GitHub sent the wrong file for ${sha}`)
    await this.#write(name, await promisify(gzip)(content))
    return content.toString()
  }

  /** Write a file whole or not at all. A failure, such as a full disk, is
   *  logged, since the cache only saves downloads. */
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

  /** Record that the diff of the pull request `number` is made from the files
   *  with the blob shas `files`, in place of what it was made from before */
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

  /** Delete what is over a week old and that no pull request in `inbox`, by
   *  number, uses. If the files left still take too much space, delete the
   *  oldest, those not in use first. */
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
