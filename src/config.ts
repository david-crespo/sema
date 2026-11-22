// Configuration loader: reads a JSON config file and applies environment overrides.

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { isRecord, WRITE_MODES, type WriteMode } from "./types.ts"

export interface Config {
  port: number
  stateDir: string
  mode: WriteMode
  skipRepos: string[]
  allowedHosts: string[]
  filtersPath: string
  configPath: string
}

export const DEFAULT_PORT = 7440

export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state")
  return join(base, "sema")
}

function expandHome(p: string): string {
  if (p === "~") return homedir()
  if (p.startsWith("~/")) return join(homedir(), p.slice(2))
  return p
}

function parseMode(raw: unknown, source: string): WriteMode {
  if (typeof raw === "string" && (WRITE_MODES as readonly string[]).includes(raw)) {
    return raw as WriteMode
  }
  throw new Error(`${source}: mode must be one of ${WRITE_MODES.join(", ")}`)
}

function parsePort(raw: unknown, source: string): number {
  const n = typeof raw === "string" ? Number(raw) : raw
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error(`${source}: port must be an integer between 0 and 65535`)
  }
  return n
}

function parseStringArray(raw: unknown, source: string, field: string): string[] {
  if (
    !Array.isArray(raw) ||
    !raw.every((item) => typeof item === "string" && item.trim().length > 0)
  ) {
    throw new Error(`${source}: ${field} must be an array of non-empty strings`)
  }
  return raw.map((item) => item.trim())
}

function parseCsvEnv(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

const CONFIG_KEYS = new Set([
  "port",
  "stateDir",
  "mode",
  "skipRepos",
  "allowedHosts",
  "filtersPath",
])

/** Load configuration from an optional JSON file plus SEMA_* environment variables */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const envStateDir = env.SEMA_STATE_DIR?.trim()
  const initialStateDir = envStateDir
    ? resolve(expandHome(envStateDir))
    : defaultStateDir(env)
  const configPath = env.SEMA_CONFIG?.trim()
    ? resolve(expandHome(env.SEMA_CONFIG.trim()))
    : join(initialStateDir, "config.json")

  let fileData: Record<string, unknown> = {}
  try {
    const text = readFileSync(configPath, "utf8")
    const parsed: unknown = JSON.parse(text)
    if (!isRecord(parsed)) throw new Error(`${configPath}: config must be a JSON object`)
    for (const key of Object.keys(parsed)) {
      if (!CONFIG_KEYS.has(key)) {
        throw new Error(`${configPath}: unknown config field "${key}"`)
      }
    }
    fileData = parsed
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
  }

  let stateDir = initialStateDir
  if (!envStateDir && fileData.stateDir !== undefined) {
    if (typeof fileData.stateDir !== "string" || !fileData.stateDir.trim()) {
      throw new Error(`${configPath}: stateDir must be a non-empty string`)
    }
    stateDir = resolve(expandHome(fileData.stateDir.trim()))
  }

  let port = DEFAULT_PORT
  if (fileData.port !== undefined) port = parsePort(fileData.port, configPath)
  if (env.SEMA_PORT?.trim()) port = parsePort(env.SEMA_PORT.trim(), "SEMA_PORT")

  let mode: WriteMode = "simulate"
  if (fileData.mode !== undefined) mode = parseMode(fileData.mode, configPath)
  if (env.SEMA_MODE?.trim()) mode = parseMode(env.SEMA_MODE.trim(), "SEMA_MODE")

  let skipRepos: string[] = []
  if (fileData.skipRepos !== undefined) {
    skipRepos = parseStringArray(fileData.skipRepos, configPath, "skipRepos")
  }
  if (env.SEMA_SKIP_REPOS !== undefined) skipRepos = parseCsvEnv(env.SEMA_SKIP_REPOS)

  let allowedHosts: string[] = []
  if (fileData.allowedHosts !== undefined) {
    allowedHosts = parseStringArray(fileData.allowedHosts, configPath, "allowedHosts")
  }
  if (env.SEMA_ALLOWED_HOSTS !== undefined) {
    allowedHosts = parseCsvEnv(env.SEMA_ALLOWED_HOSTS)
  }

  let filtersPath = join(stateDir, "filters.json")
  if (fileData.filtersPath !== undefined) {
    if (typeof fileData.filtersPath !== "string" || !fileData.filtersPath.trim()) {
      throw new Error(`${configPath}: filtersPath must be a non-empty string`)
    }
    filtersPath = resolve(expandHome(fileData.filtersPath.trim()))
  }
  if (env.SEMA_FILTERS_PATH?.trim()) {
    filtersPath = resolve(expandHome(env.SEMA_FILTERS_PATH.trim()))
  }

  return {
    port,
    stateDir,
    mode,
    skipRepos,
    allowedHosts,
    filtersPath,
    configPath,
  }
}
