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
  /** How long after an action its requests are sent */
  undoMs?: number
  /** The write mode, which with the fake GitHub client sends nothing anywhere */
  mode?: Mode
  /** The owners with a fine-grained token, which a merge needs: `o` unless
   *  given */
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
  // When the last action was taken, for settle()
  let actedAt = 0
  const act = inbox.act.bind(inbox)
  inbox.act = (shown, kind) => {
    actedAt = Date.now()
    return act(shown, kind)
  }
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
    /** Sema's id for the thread of the notification with GitHub's id
     *  `notification` */
    id: (notification: string) => store.threadOf(notification)!,
    /** Wait until every action taken so far is past its deadline and sent */
    async settle() {
      const wait = actedAt + undoMs + 100 - Date.now()
      await new Promise((r) => setTimeout(r, Math.max(0, wait)))
      await inbox.idle()
    },
    /** Sync with the fake GitHub and wait for it to finish */
    async sync() {
      await inbox.idle()
      await inbox.sync()
      await inbox.idle()
    },
    /** Stop the server and the inbox. Throws when the store breaks an
     *  invariant (see Store.check), which fails the test. */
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
