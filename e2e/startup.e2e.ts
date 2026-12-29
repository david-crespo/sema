// Runs src/main.ts as `npm start` does, with a config file and GitHub stubbed
// (see github-stub.ts). The other tests construct the server themselves (see
// sema.ts), so only this one fails when main.ts doesn't pass a setting on.

import { expect, test } from "@playwright/test"
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { request } from "node:http"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

const ROOT = join(import.meta.dirname, "..")

/** A port that nothing listens on */
const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo
      server.close(() => resolve(port))
    })
  })

/** The status of a GET of the inbox from `port` with `host` as its Host */
const statusFor = (port: number, host: string) =>
  new Promise<number | undefined>((resolve, reject) => {
    request({ port, host: "127.0.0.1", path: "/api/inbox", headers: { host } }, (res) => {
      res.resume()
      resolve(res.statusCode)
    })
      .on("error", reject)
      .end()
  })

test("main.ts starts a server with every setting in config.json", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sema-startup-"))
  const stateDir = join(dir, "state")
  const configPath = join(dir, "config.json")
  const filtersPath = join(dir, "my-filters.json")
  const bumps = { id: "bumps", name: "Bumps", title: ["bump"] }
  writeFileSync(filtersPath, JSON.stringify({ rules: [bumps] }))
  const port = await freePort()
  const config = {
    port,
    skipRepos: ["acme/secret"],
    allowedHosts: ["sema.example"],
    filtersPath,
    idleSyncSeconds: 120,
  }
  writeFileSync(configPath, JSON.stringify(config))

  const stub = join(ROOT, "e2e/github-stub.ts")
  const child = spawn(process.execPath, ["--import", stub, join(ROOT, "src/main.ts")], {
    // Only these, so that no setting or token of the user's is used
    env: {
      PATH: process.env.PATH,
      SEMA_CONFIG: configPath,
      SEMA_STATE_DIR: stateDir,
      SEMA_NOTIFICATIONS_TOKEN: "not-a-token",
      SEMA_FG_TOKEN_ACME: "not-a-token",
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  const exited = new Promise((resolve) => child.on("exit", resolve))
  let output = ""
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (data: Buffer) => (output += data.toString()))

  try {
    await expect.poll(() => output).toContain(`listening on http://127.0.0.1:${port},`)
    // Before a request for the inbox, which counts as a page in view
    await expect.poll(() => output).toContain("timer 120s")
    const get = async (path: string) =>
      (await fetch(`http://127.0.0.1:${port}${path}`)).json()
    const titles = async (path: string) =>
      (await get(path)).rows.map((r: { title: string }) => r.title)

    // The filter took one thread, and the skipped repo's isn't fetched
    await expect.poll(() => titles("/api/done")).toEqual(["Bump the widget"])
    expect(await titles("/api/inbox")).toEqual(["Fix the widget"])
    expect(output).not.toContain("/repos/acme/secret")

    // A merge needs the owner's fine-grained token
    const { rows } = await get("/api/inbox")
    expect((await get(`/api/thread?id=${rows[0].id}`)).pull.canMerge).toBe(true)

    expect(await statusFor(port, "sema.example")).toBe(200)
    expect(await statusFor(port, "other.example")).toBe(403)
    const db = join(stateDir, "sema-simulate.db")
    expect(output).toContain(`database ${db}`)
    expect(statSync(stateDir).mode & 0o777).toBe(0o700)
    for (const file of [db, `${db}-wal`, `${db}-shm`, `${db}.lock`]) {
      expect(statSync(file).mode & 0o777, file).toBe(0o600)
    }

    child.kill("SIGTERM")
    expect(await exited, output).toBe(0)
  } finally {
    child.kill("SIGKILL")
    rmSync(dir, { recursive: true, force: true })
  }
})
