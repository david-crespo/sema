// Backs up a sema database, also while sema is running: writes a consistent
// copy with VACUUM INTO to <backup dir>/<name>-<UTC timestamp>.db, checks that
// the copy opens and passes PRAGMA quick_check, and then deletes all but the
// newest --keep backups of that database (14 by default). Exits with status 1
// and keeps every older backup when a step fails.

import { mkdirSync, readdirSync, rmSync } from "node:fs"
import { basename, extname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { parseArgs } from "node:util"
import { z } from "zod"

const USAGE = "Usage: node scripts/backup.ts <database> <backup dir> [--keep <n>]"
const Args = z.object({
  positionals: z.tuple([z.string().min(1), z.string().min(1)], USAGE),
  values: z.object({
    keep: z.coerce.number().int().min(1, "--keep must be a positive integer"),
  }),
})

function backup(dbPath: string, dir: string, keep: number) {
  const name = basename(dbPath, extname(dbPath))
  const stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, "")
  const target = join(dir, `${name}-${stamp}.db`)
  mkdirSync(dir, { recursive: true })

  // Read-only, so a wrong path fails instead of creating an empty database
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 10_000 })
  try {
    db.prepare("VACUUM INTO ?").run(target)
  } finally {
    db.close()
  }

  const copy = new DatabaseSync(target, { readOnly: true })
  try {
    const check = copy
      .prepare("PRAGMA quick_check")
      .all()
      .map((row) => String(row.quick_check))
    if (check.join() !== "ok") {
      throw new Error(`${target} failed PRAGMA quick_check: ${check.join("; ")}`)
    }
  } finally {
    copy.close()
  }

  const backups = readdirSync(dir)
    .filter(
      (file) =>
        file.startsWith(`${name}-`) &&
        /^\d{8}T\d{6}Z\.db$/.test(file.slice(name.length + 1)),
    )
    .sort()
  for (const old of backups.slice(0, -keep)) rmSync(join(dir, old))
  console.log(
    `Backed up ${dbPath} to ${target}, keeping the newest ${Math.min(keep, backups.length)}`,
  )
}

try {
  // Cover both the backup directory and the file SQLite creates with VACUUM INTO.
  process.umask(0o077)
  const { positionals, values } = Args.parse(
    parseArgs({
      options: { keep: { type: "string", default: "14" } },
      allowPositionals: true,
    }),
  )
  backup(...positionals, values.keep)
} catch (e) {
  const message =
    e instanceof z.ZodError ? e.issues[0]?.message : e instanceof Error ? e.message : e
  console.error(`Backup failed: ${message}`)
  process.exit(1)
}
