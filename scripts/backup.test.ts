import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { afterEach, expect, test } from "vitest"
import { Store } from "../src/store.ts"

const SCRIPT = fileURLToPath(new URL("./backup.ts", import.meta.url))
const BACKUP_NAME = /^sema-simulate-\d{8}T\d{6}Z\.db$/

let dir = ""
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function setup() {
  dir = mkdtempSync(join(tmpdir(), "sema-backup-"))
  return { dbPath: join(dir, "sema-simulate.db"), backups: join(dir, "backups") }
}

const run = (...args: string[]) =>
  spawnSync(
    process.execPath,
    ["--import", "data:text/javascript,process.umask(0o022)", SCRIPT, ...args],
    { encoding: "utf8" },
  )

test("backs up an open WAL database with uncheckpointed writes and strict permissions", () => {
  const { dbPath, backups } = setup()
  const store = new Store(dbPath, "simulate")
  try {
    store.setMeta("synced_at", "2026-11-22T10:00:00.000Z")
    expect(existsSync(`${dbPath}-wal`)).toBe(true)

    const result = run(dbPath, backups)
    expect(result.stderr).toBe("")
    expect(result.status).toBe(0)
    const [file, ...rest] = readdirSync(backups)
    expect(rest).toEqual([])
    expect(file).toMatch(BACKUP_NAME)
    expect(statSync(backups).mode & 0o777).toBe(0o700)
    expect(statSync(join(backups, file!)).mode & 0o777).toBe(0o600)

    const copy = new DatabaseSync(join(backups, file!), { readOnly: true })
    expect(copy.prepare("SELECT value FROM meta WHERE key = 'synced_at'").get()).toEqual({
      value: "2026-11-22T10:00:00.000Z",
    })
    copy.close()
    // Verify the open store remains writable after the backup.
    store.setMeta("synced_at", null)
  } finally {
    store.close()
  }
})

test("retains the newest --keep backups and leaves unrelated files untouched", () => {
  const { dbPath, backups } = setup()
  new Store(dbPath, "simulate").close()
  mkdirSync(backups)
  const others = [
    "sema-live-20200101T000000Z.db",
    "sema-simulate-notes.db",
    "sema-simulate-20200101T000000Z.db.txt",
  ]
  for (const name of [
    "sema-simulate-20200101T000000Z.db",
    "sema-simulate-20200102T000000Z.db",
    "sema-simulate-20200103T000000Z.db",
    ...others,
  ]) {
    writeFileSync(join(backups, name), "")
  }

  expect(run(dbPath, backups, "--keep", "2").status).toBe(0)
  const left = readdirSync(backups)
  expect(left.filter((f) => !others.includes(f)).sort()).toEqual([
    "sema-simulate-20200103T000000Z.db",
    expect.stringMatching(BACKUP_NAME),
  ])
  expect(left.filter((f) => others.includes(f)).sort()).toEqual(others.sort())
})

test("exits with an error and creates no files for a missing database or invalid arguments", () => {
  const { dbPath, backups } = setup()
  const missing = run(dbPath, backups)
  expect(missing.status).toBe(1)
  expect(missing.stderr).toContain("Backup failed")
  expect(existsSync(dbPath)).toBe(false)
  expect(readdirSync(backups)).toEqual([])

  for (const args of [[dbPath], [dbPath, backups, "--keep", "0"]]) {
    const bad = run(...args)
    expect(bad.status).toBe(1)
    expect(bad.stderr).toMatch(/^Backup failed: (Usage|--keep)/)
  }
})
