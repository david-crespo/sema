import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomBytes } from "node:crypto"
import { afterEach, beforeEach, expect, test } from "vitest"
import { blobSha, SchemaCache } from "./schema-cache.ts"
import { captureLog } from "./test-log.ts"

let dir: string
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "sema-schemas-"))))
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const WEEK_MS = 7 * 24 * 60 * 60_000
/** Make the file `name` one written `ms` ago */
const age = (name: string, ms: number) => {
  const at = new Date(Date.now() - ms)
  utimesSync(join(dir, name), at, at)
}

/** A file, and its downloads, counted */
function remote(text: string) {
  const content = Buffer.from(text)
  const file = {
    sha: blobSha(content),
    name: `${blobSha(content)}.gz`,
    downloads: 0,
    get: (cache: SchemaCache) =>
      cache.get(file.sha, async () => {
        file.downloads++
        return content
      }),
  }
  return file
}

test("a sha is git's for the content", () => {
  // printf hello | git hash-object --stdin
  expect(blobSha(Buffer.from("hello"))).toBe("b6fc4c620b67d95f953a5c1c1230aaab5db5a1b0")
})

test("a file is downloaded once, by two requests at a time and after a restart", async () => {
  const cache = new SchemaCache(dir)
  const a = remote("a")
  expect(await Promise.all([a.get(cache), a.get(cache)])).toEqual(["a", "a"])
  expect(await a.get(new SchemaCache(dir))).toBe("a")
  expect(a.downloads).toBe(1)
  expect(readdirSync(dir)).toEqual([a.name])
})

test("a corrupt file, or one with other content, is downloaded again and replaced", async () => {
  const cache = new SchemaCache(dir)
  const [a, b] = [remote("a"), remote("b")]
  await a.get(cache)
  await b.get(cache)
  writeFileSync(join(dir, a.name), "not gzip")
  expect(await a.get(cache)).toBe("a")
  writeFileSync(join(dir, a.name), readFileSync(join(dir, b.name)))
  expect(await a.get(cache)).toBe("a")
  expect(await a.get(cache)).toBe("a")
  expect(a.downloads).toBe(3)
})

test("a download that isn't the file asked for is refused and not kept", async () => {
  const cache = new SchemaCache(dir)
  const wrong = cache.get(remote("a").sha, async () => Buffer.from("b"))
  await expect(wrong).rejects.toThrow("wrong file")
  expect(readdirSync(dir)).toEqual([])
})

test("a file that can't be kept is still returned", async () => {
  const logged = captureLog()
  writeFileSync(join(dir, "file"), "")
  expect(await remote("a").get(new SchemaCache(join(dir, "file")))).toBe("a")
  expect(logged.join("\n")).toContain("couldn't keep")
})

test("a sweep deletes what is over a week old, except what a pull request in the inbox uses", async () => {
  const cache = new SchemaCache(dir)
  const [mine, shared, done, fresh] = ["mine", "shared", "done", "fresh"].map(remote)
  for (const f of [mine!, shared!, done!, fresh!]) await f.get(cache)
  await cache.use(1, [mine!.sha, shared!.sha])
  await cache.use(2, [shared!.sha, done!.sha])
  for (const name of readdirSync(dir)) if (name !== fresh!.name) age(name, WEEK_MS + 1000)
  writeFileSync(join(dir, "x.gz.part"), "")
  age("x.gz.part", WEEK_MS + 1000)

  await cache.sweep(new Set([1, 2]))
  expect(readdirSync(dir)).toHaveLength(6)
  await cache.sweep(new Set([1]))
  expect(readdirSync(dir).sort()).toEqual(
    [mine!.name, shared!.name, fresh!.name, "pull-1.json"].sort(),
  )
  await cache.sweep(new Set())
  expect(readdirSync(dir)).toEqual([fresh!.name])

  // What was deleted is downloaded again
  await done!.get(cache)
  expect(done!.downloads).toBe(2)
})

test("a pull request's new files take the place of the ones it used", async () => {
  const cache = new SchemaCache(dir)
  const [old, now] = [remote("old"), remote("now")]
  await old.get(cache)
  await now.get(cache)
  await cache.use(1, [old.sha])
  await cache.use(1, [now.sha])
  for (const f of [old, now]) age(f.name, WEEK_MS + 1000)
  await cache.sweep(new Set([1]))
  expect(readdirSync(dir).sort()).toEqual([now.name, "pull-1.json"].sort())
})

test("over the size limit, a sweep deletes files not in use first, then the oldest", async () => {
  // Random, so that gzip doesn't make it smaller
  const files = [1, 2, 3, 4].map(() => remote(randomBytes(1000).toString("hex")))
  const size = 1200
  const cache = new SchemaCache(dir, 2.5 * size)
  for (const [i, f] of files.entries()) {
    await f.get(cache)
    age(f.name, (10 - i) * 60_000)
  }
  await cache.use(1, [files[0]!.sha, files[1]!.sha, files[2]!.sha])
  await cache.sweep(new Set([1]))
  expect(
    readdirSync(dir)
      .filter((n) => n.endsWith(".gz"))
      .sort(),
  ).toEqual([files[1]!.name, files[2]!.name].sort())
})
