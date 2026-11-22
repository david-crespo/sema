// Process entry point for sema.
// Loads config and the GitHub tokens, opens the local SQLite store, starts the
// HTTP server bound to 127.0.0.1, and logs the active write mode and sync
// intervals on startup.

import { serve } from "@hono/node-server"
import { match } from "ts-pattern"
import { existsSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { loadConfig } from "./config.ts"
import { createGitHubClient, resolveTokens } from "./github.ts"
import { Inbox, POLL_MS } from "./inbox.ts"
import { createApp } from "./server.ts"
import { Store } from "./store.ts"

const PAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist")

async function main() {
  if (!existsSync(join(PAGE_DIR, "index.html"))) {
    throw new Error(`No page build in ${PAGE_DIR}: run npm run build first`)
  }
  const config = loadConfig()
  const { tokens, summary } = await resolveTokens(config.mode)
  const dbPath = join(config.stateDir, "sema.db")
  const store = new Store(dbPath)
  const github = createGitHubClient(tokens)
  const inbox = new Inbox({
    store,
    github,
    mode: config.mode,
    skipRepos: config.skipRepos,
    filtersPath: config.filtersPath,
    idleSyncMs: config.idleSyncSeconds * 1000,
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

  console.log(`sema listening on http://127.0.0.1:${actualPort}`)
  console.log(`  mode: ${modeNote}`)
  console.log(`  tokens: ${summary}`)
  console.log(`  state: ${config.stateDir}`)
  console.log(`  filters: ${config.filtersPath}`)
  const idle = config.idleSyncSeconds
    ? `, every ${config.idleSyncSeconds}s otherwise`
    : ", none otherwise"
  console.log(
    `  sync: every ${POLL_MS / 1000}s while a page is open${idle} (at least GitHub's X-Poll-Interval apart)`,
  )
  if (config.skipRepos.length) console.log(`  skipRepos: ${config.skipRepos.join(", ")}`)
  if (config.allowedHosts.length) {
    console.log(`  allowedHosts: ${config.allowedHosts.join(", ")}`)
  }

  let shuttingDown = false
  const shutdown = (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`sema received ${signal}, shutting down`)
    // Exit once any in-flight GitHub request is recorded. If that takes too
    // long, exit anyway: the next startup records the send as unknown.
    setTimeout(() => process.exit(0), 30_000).unref()
    void Promise.all([inbox.close(), new Promise((r) => server.close(r))]).finally(() =>
      process.exit(0),
    )
  }

  process.on("SIGINT", () => shutdown("SIGINT"))
  process.on("SIGTERM", () => shutdown("SIGTERM"))
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
