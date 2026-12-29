// Process entry point for sema.
// Loads config and the GitHub tokens, opens the local SQLite store, starts the
// HTTP server bound to 127.0.0.1, and logs on startup one line with the port,
// mode, state directory, and database, followed by the setup details.

import { serve } from "@hono/node-server"
import { match } from "ts-pattern"
import { existsSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { loadConfig } from "./config.ts"
import { createGitHubClient, resolveTokens } from "./github.ts"
import { Inbox, POLL_MS } from "./inbox.ts"
import { log, logError } from "./log.ts"
import { createApp, exitOnSignals } from "./server.ts"
import { Store } from "./store.ts"
import { errorMessage } from "./types.ts"

const PAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist")

async function main() {
  // Keep new state private, including SQLite's journal and migration copies.
  process.umask(0o077)
  if (!existsSync(join(PAGE_DIR, "index.html"))) {
    throw new Error(`No page build in ${PAGE_DIR}: run npm run build first`)
  }
  const config = loadConfig()
  const { tokens, summary } = await resolveTokens(config.mode)
  const store = new Store(config.dbPath, config.mode)
  const github = createGitHubClient(tokens)
  const inbox = new Inbox({
    store,
    github,
    skipRepos: config.skipRepos,
    filtersPath: config.filtersPath,
    schemaCacheDir: join(config.stateDir, "schemas"),
    idleSyncMs: config.idleSyncSeconds * 1000,
    fineGrainedOwners: tokens.fineGrained.keys(),
  })
  const app = createApp({
    inbox,
    staticDir: PAGE_DIR,
    allowedHosts: config.allowedHosts,
  })

  const listening = Promise.withResolvers<AddressInfo>()
  const server = serve(
    { fetch: app.fetch, port: config.port, hostname: "127.0.0.1" },
    listening.resolve,
  )
  server.once("error", listening.reject)
  const actualPort = (await listening.promise).port
  server.off("error", listening.reject)
  const modeNote = match(config.mode)
    .with("live", () => "live (GitHub writes ENABLED)")
    .with("simulate", () => "simulate (writes simulated locally, no GitHub writes)")
    .exhaustive()

  log(
    `sema listening on http://127.0.0.1:${actualPort}, mode ${modeNote}, state ${config.stateDir}, database ${config.dbPath}`,
  )
  log(`  tokens: ${summary}`)
  log(`  filters: ${config.filtersPath}`)
  const idle = config.idleSyncSeconds
    ? `, every ${config.idleSyncSeconds}s otherwise`
    : ", none otherwise"
  log(
    `  sync: every ${POLL_MS / 1000}s while a page is in view${idle} (at least GitHub's X-Poll-Interval apart)`,
  )
  if (config.skipRepos.length) log(`  skipRepos: ${config.skipRepos.join(", ")}`)
  if (config.allowedHosts.length) log(`  allowedHosts: ${config.allowedHosts.join(", ")}`)

  exitOnSignals(server, inbox)
}

main().catch((err: unknown) => {
  logError(errorMessage(err))
  process.exit(1)
})
