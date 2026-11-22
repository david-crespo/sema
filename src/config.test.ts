import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "vitest"
import { DEFAULT_PORT, loadConfig } from "./config.ts"

describe("loadConfig", () => {
  let tmp: string | null = null
  afterEach(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true })
    tmp = null
  })

  test("defaults to simulate mode, port 7440, and stateDir/filters.json", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-config-"))
    const cfg = loadConfig({ SEMA_STATE_DIR: tmp })
    expect(cfg).toEqual({
      port: DEFAULT_PORT,
      stateDir: tmp,
      mode: "simulate",
      skipRepos: [],
      allowedHosts: [],
      filtersPath: join(tmp, "filters.json"),
      configPath: join(tmp, "config.json"),
    })
  })

  test("reads JSON config file and lets env vars override every field", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-config-"))
    const cfgPath = join(tmp, "config.json")
    writeFileSync(
      cfgPath,
      JSON.stringify({
        port: 8080,
        mode: "live",
        skipRepos: ["o/private"],
        allowedHosts: ["box.tailnet.ts.net"],
        filtersPath: join(tmp, "custom-filters.json"),
      }),
    )

    const fromFile = loadConfig({ SEMA_STATE_DIR: tmp })
    expect(fromFile.port).toBe(8080)
    expect(fromFile.mode).toBe("live")
    expect(fromFile.skipRepos).toEqual(["o/private"])
    expect(fromFile.allowedHosts).toEqual(["box.tailnet.ts.net"])
    expect(fromFile.filtersPath).toBe(join(tmp, "custom-filters.json"))

    const overridden = loadConfig({
      SEMA_STATE_DIR: tmp,
      SEMA_PORT: "9090",
      SEMA_MODE: "simulate",
      SEMA_SKIP_REPOS: "a/b, c/d",
      SEMA_ALLOWED_HOSTS: "foo.local,bar.local",
      SEMA_FILTERS_PATH: join(tmp, "env-filters.json"),
    })
    expect(overridden.port).toBe(9090)
    expect(overridden.mode).toBe("simulate")
    expect(overridden.skipRepos).toEqual(["a/b", "c/d"])
    expect(overridden.allowedHosts).toEqual(["foo.local", "bar.local"])
    expect(overridden.filtersPath).toBe(join(tmp, "env-filters.json"))
  })

  test("rejects invalid mode, port, and unknown config keys", () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-config-"))
    expect(() => loadConfig({ SEMA_STATE_DIR: tmp!, SEMA_MODE: "bogus" })).toThrow(/mode/)
    expect(() => loadConfig({ SEMA_STATE_DIR: tmp!, SEMA_PORT: "99999" })).toThrow(/port/)

    writeFileSync(join(tmp, "config.json"), JSON.stringify({ unknownKey: true }))
    expect(() => loadConfig({ SEMA_STATE_DIR: tmp! })).toThrow(/unknown config field/)
  })
})
