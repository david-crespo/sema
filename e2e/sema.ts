// Starts a sema for one end-to-end test: an in-memory store, the given GitHub
// client, simulate mode unless told otherwise, and the real server on a free
// port on 127.0.0.1.
// This is the one place that knows how the server is constructed.

import { serve } from "@hono/node-server"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AddressInfo } from "node:net"
import type { GitHubClient } from "../src/github.ts"
import { Inbox } from "../src/inbox.ts"
import { createApp } from "../src/server.ts"
import { Store } from "../src/store.ts"
import type { Mode } from "../src/types.ts"

export interface SemaOptions {
  /** Contents of filters.json */
  filters?: unknown
  /** How long an action can be undone before its calls go out */
  undoMs?: number
  /** The write mode, which with the fake GitHub client sends nothing anywhere */
  mode?: Mode
}

export async function startSema(github: GitHubClient, options: SemaOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sema-e2e-"))
  const filtersPath = join(dir, "filters.json")
  if (options.filters) writeFileSync(filtersPath, JSON.stringify(options.filters))
  const store = new Store(":memory:", options.mode ?? "simulate")
  const inbox = new Inbox({
    store,
    github,
    filtersPath,
    undoMs: options.undoMs,
  })
  await inbox.sync()
  await inbox.idle()

  // The built page, from npm run build
  const app = createApp({ inbox, staticDir: join(import.meta.dirname, "../dist") })
  const listening = Promise.withResolvers<AddressInfo>()
  const server = serve(
    { fetch: app.fetch, port: 0, hostname: "127.0.0.1" },
    listening.resolve,
  )
  const { port } = await listening.promise

  return {
    url: `http://127.0.0.1:${port}/`,
    store,
    /** Sync with the fake GitHub and wait for it to finish */
    async sync() {
      await inbox.idle()
      await inbox.sync()
      await inbox.idle()
    },
    async close() {
      if ("closeAllConnections" in server) server.closeAllConnections()
      await Promise.all([new Promise((r) => server.close(r)), inbox.close()])
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

export type Sema = Awaited<ReturnType<typeof startSema>>
