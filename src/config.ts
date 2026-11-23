// Configuration loader: reads a JSON config file and applies environment overrides.

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { z } from "zod"
import { Mode, errorCode } from "./types.ts"

export const DEFAULT_PORT = 7440
export const DEFAULT_IDLE_SYNC_SECONDS = 15 * 60

export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state")
  return join(base, "sema")
}

function expandHome(p: string): string {
  if (p === "~") return homedir()
  if (p.startsWith("~/")) return join(homedir(), p.slice(2))
  return p
}

const absolute = (p: string) => resolve(expandHome(p))

const fromString = (v: unknown) => (typeof v === "string" ? Number(v) : v)

const PORT_ERROR = "port must be an integer between 0 and 65535"
const Port = z.preprocess(
  fromString,
  z.int(PORT_ERROR).min(0, PORT_ERROR).max(65535, PORT_ERROR),
)

const IDLE_SYNC_ERROR = "idleSyncSeconds must be 0 (off) or at least 60"
const IdleSyncSeconds = z.preprocess(
  fromString,
  z.number(IDLE_SYNC_ERROR).refine((s) => s === 0 || s >= 60, IDLE_SYNC_ERROR),
)

const ModeField = z.enum(Mode.options, `mode must be one of ${Mode.options.join(", ")}`)

function path(field: string) {
  const error = `${field} must be a non-empty string`
  return z.string(error).trim().min(1, error).transform(absolute)
}

function strings(field: string) {
  const error = `${field} must be an array of non-empty strings`
  return z.array(z.string(error).trim().min(1, error), error)
}

const ConfigFile = z.strictObject(
  {
    port: Port.optional(),
    stateDir: path("stateDir").optional(),
    mode: ModeField.optional(),
    skipRepos: strings("skipRepos").optional(),
    allowedHosts: strings("allowedHosts").optional(),
    filtersPath: path("filtersPath").optional(),
    dbPath: path("dbPath").optional(),
    idleSyncSeconds: IdleSyncSeconds.optional(),
  },
  {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? `unknown config field "${issue.keys[0]}"`
        : "config must be a JSON object",
  },
)

function parse<T>(schema: z.ZodType<T>, value: unknown, source: string): T {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  throw new Error(`${source}: ${result.error.issues[0]?.message}`)
}

function readConfigFile(configPath: string): unknown {
  try {
    return JSON.parse(readFileSync(configPath, "utf8"))
  } catch (e) {
    if (errorCode(e) === "ENOENT") return {}
    throw e
  }
}

const csv = (raw: string) =>
  raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)

export type Config = ReturnType<typeof loadConfig>

/** Load configuration from an optional JSON file plus SEMA_* environment variables */
export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const envStateDir = env.SEMA_STATE_DIR?.trim()
  const configPath = env.SEMA_CONFIG?.trim()
    ? absolute(env.SEMA_CONFIG.trim())
    : join(envStateDir ? absolute(envStateDir) : defaultStateDir(env), "config.json")
  const file = parse(ConfigFile, readConfigFile(configPath), configPath)
  const fromEnv = <T>(name: string, schema: z.ZodType<T>) => {
    const raw = env[name]?.trim()
    return raw ? parse(schema, raw, name) : undefined
  }

  const stateDir = envStateDir
    ? absolute(envStateDir)
    : (file.stateDir ?? defaultStateDir(env))
  const mode = fromEnv("SEMA_MODE", ModeField) ?? file.mode ?? "simulate"
  return {
    port: fromEnv("SEMA_PORT", Port) ?? file.port ?? DEFAULT_PORT,
    stateDir,
    mode,
    skipRepos:
      env.SEMA_SKIP_REPOS === undefined ? (file.skipRepos ?? []) : csv(env.SEMA_SKIP_REPOS),
    allowedHosts:
      env.SEMA_ALLOWED_HOSTS === undefined
        ? (file.allowedHosts ?? [])
        : csv(env.SEMA_ALLOWED_HOSTS),
    filtersPath:
      fromEnv("SEMA_FILTERS_PATH", z.string().transform(absolute)) ??
      file.filtersPath ??
      join(stateDir, "filters.json"),
    // Each mode has its own database, so changing the mode opens that mode's file
    dbPath:
      fromEnv("SEMA_DB_PATH", z.string().transform(absolute)) ??
      file.dbPath ??
      join(stateDir, `sema-${mode}.db`),
    idleSyncSeconds:
      fromEnv("SEMA_IDLE_SYNC_SECONDS", IdleSyncSeconds) ??
      file.idleSyncSeconds ??
      DEFAULT_IDLE_SYNC_SECONDS,
  }
}
