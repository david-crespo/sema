// Starts an isolated sema server on a random 127.0.0.1 port with an in-memory
// store (simulate mode by default). Centralizes server wiring for e2e tests.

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
  /** Contents to write to filters.json. */
  filters?: unknown
  /** Undo window duration in milliseconds before actions are sent. */
  undoMs?: number
  /** Write mode (defaults to "simulate"). */
  mode?: Mode
  /** Repo owners configured with fine-grained tokens for merges (defaults to ["o"]). */
  fineGrainedOwners?: string[]
}

export async function startSema(github: GitHubClient, options: SemaOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sema-e2e-"))
  const filtersPath = join(dir, "filters.json")
  if (options.filters) writeFileSync(filtersPath, JSON.stringify(options.filters))
  const store = new Store(":memory:", options.mode ?? "simulate")
  const undoMs = options.undoMs ?? 2500
  const fineGrainedOwners = options.fineGrainedOwners ?? ["o"]
  const inbox = new Inbox({
    store,
    github,
    filtersPath,
    schemaCacheDir: join(dir, "schemas"),
    undoMs,
    fineGrainedOwners,
  })
  // Track last action time so settle() can wait out the undo window.
  let actedAt = 0
  const act = inbox.act.bind(inbox)
  inbox.act = (shown, kind) => {
    actedAt = Date.now()
    return act(shown, kind)
  }
  await inbox.sync()
  await inbox.idle()

  // Serve static assets built by `npm run build`.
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
    /** Look up the internal thread ID for a GitHub notification ID. */
    id: (notification: string) => store.threadOf(notification)!,
    /** Wait until all pending actions pass their undo window and finish sending. */
    async settle() {
      const wait = actedAt + undoMs + 100 - Date.now()
      await new Promise((r) => setTimeout(r, Math.max(0, wait)))
      await inbox.idle()
    },
    /** Trigger a sync with fake GitHub and wait until idle. */
    async sync() {
      await inbox.idle()
      await inbox.sync()
      await inbox.idle()
    },
    /** Shut down the server and audit store invariants via Store.check(). */
    async close() {
      if ("closeAllConnections" in server) server.closeAllConnections()
      await inbox.idle()
      const problems = store.check()
      await Promise.all([new Promise((r) => server.close(r)), inbox.close()])
      rmSync(dir, { recursive: true, force: true })
      if (problems.length)
        throw new Error(`The store audit failed:\n${problems.join("\n")}`)
    },
  }
}

export type Sema = Awaited<ReturnType<typeof startSema>>
