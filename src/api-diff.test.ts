import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import {
  API_REPO,
  changeTo,
  diffClients,
  hunksOf,
  parseGitstub,
  pickSchemas,
  SCHEMA_DIR,
} from "./api-diff.ts"
import { makeFakeGitHub, makeNotification, nexusSchema } from "./fake-github.ts"
import { Inbox } from "./inbox.ts"
import { Store } from "./store.ts"
import { captureLog } from "./test-log.ts"
import type { ChangedFile } from "./types.ts"

const sha = (c: string) => c.repeat(40)
const changed = (
  status: ChangedFile["status"],
  name: string,
  previous?: string,
): ChangedFile => ({
  path: `${SCHEMA_DIR}/${name}`,
  status,
  additions: 1,
  deletions: 1,
  ...(previous && { previousPath: `${SCHEMA_DIR}/${previous}` }),
})

describe("pickSchemas", () => {
  test("picks the two highest numeric versions and ignores other files", () => {
    const { latest, previous } = pickSchemas([
      "nexus-2026121000.0.0-bbbbbb.json",
      "nexus-2026120900.10.0-aaaaaa.json.gitstub",
      "nexus-2026120900.9.0-aaaaaa.json.gitstub",
      "nexus-20261209.0.0-aaaaaa.json.gitstub",
      "nexus-latest.json",
      "nexus-2026121100.0.0-../../x.json",
      "README.md",
    ])
    expect(latest).toEqual({
      name: "nexus-2026121000.0.0-bbbbbb.json",
      version: "2026121000.0.0",
      stub: false,
    })
    expect(previous?.name).toBe("nexus-2026120900.10.0-aaaaaa.json.gitstub")
  })

  test("does not pick another file of the latest version as previous", () => {
    const names = ["nexus-1.0.0-a.json.gitstub", "nexus-2.0.0-a.json", "nexus-2.0.0-b.json"]
    expect(pickSchemas(names).previous?.version).toBe("1.0.0")
    expect(pickSchemas(names.slice(1)).previous).toBeUndefined()
    expect(pickSchemas([]).latest).toBeUndefined()
  })
})

describe("changeTo", () => {
  const latest = { name: "nexus-2.0.0-b.json", version: "2.0.0", stub: false }
  test("treats a new version as added even when GitHub lists it as a rename of the previous version", () => {
    const stub = changed("added", "nexus-1.0.0-a.json.gitstub")
    expect(changeTo(latest, [stub, changed("added", latest.name)])).toBe("added")
    expect(
      changeTo(latest, [stub, changed("renamed", latest.name, "nexus-1.0.0-a.json")]),
    ).toBe("added")
  })
  test("treats a replaced or modified file of the latest version as an in-place edit", () => {
    const before = "nexus-2.0.0-a.json"
    expect(changeTo(latest, [changed("renamed", latest.name, before)])).toEqual({ before })
    expect(
      changeTo(latest, [changed("added", latest.name), changed("removed", before)]),
    ).toEqual({ before })
    expect(changeTo(latest, [changed("modified", latest.name)])).toEqual({
      before: latest.name,
    })
  })
  test("returns none when only older versions change", () => {
    expect(changeTo(latest, [changed("modified", "nexus-1.0.0-a.json.gitstub")])).toBe(
      "none",
    )
  })
})

describe("parseGitstub", () => {
  test("parses a commit SHA and schema filename", () => {
    expect(parseGitstub(`${sha("a")}:openapi/nexus/nexus-1.0.0-a1b2c3.json\n`)).toEqual({
      commit: sha("a"),
      name: "nexus-1.0.0-a1b2c3.json",
    })
  })
  test.each([
    "",
    "main:openapi/nexus/nexus-1.0.0-a.json",
    "abc1234:openapi/nexus/nexus-1.0.0-a.json",
    `${sha("A")}:openapi/nexus/nexus-1.0.0-a.json`,
    `${sha("a")}:openapi/nexus/../../nexus-1.0.0-a.json`,
    `${sha("a")}:openapi/nexus/nexus-latest.json`,
    `${sha("a")}:openapi/nexus/nexus-1.0.0-a.json.gitstub`,
    `${sha("a")}:openapi/wicketd.json`,
    `${sha("a")}:/etc/passwd`,
    `${sha("a")}:openapi/nexus/nexus-1.0.0-a.json:x`,
    `${sha("a")}:openapi/nexus/nexus-1.0.0-a.json\n${sha("b")}:x`,
    `${sha("a")}:openapi/nexus/nexus-1.0.0-a.json?ref=x`,
  ])("rejects %j", (text) => {
    expect(() => parseGitstub(text)).toThrow("a gitstub isn't")
  })
})

describe("hunksOf", () => {
  const type = (name: string, fields: string[]) =>
    [
      "/**",
      ` * About ${name}`,
      " */",
      `export type ${name} = {`,
      ...fields.map((f) => `  ${f}: string;`),
      "};",
      "",
    ].join("\n")
  const fields = ["a", "b", "c", "d", "e", "f"]

  test("tags a hunk with its enclosing type when the declaration is out of context", () => {
    const before = type("Rack", ["x"]) + "\n" + type("Sled", fields)
    const after = type("Rack", ["x"]) + "\n" + type("Sled", [...fields, "g"])
    expect(hunksOf(before, after)).toEqual([
      {
        within: "Sled",
        lines: ["   d: string;", "   e: string;", "   f: string;", "+  g: string;", " };"],
      },
    ])
    expect(hunksOf(after, before)[0]!.within).toBe("Sled")
  })

  test("omits within when the type declaration is visible in the hunk", () => {
    const [hunk] = hunksOf(type("Sled", fields), type("Sled", ["z", ...fields]))
    expect(hunk!.within).toBeNull()
  })

  test("starts an added or deleted type at its doc comment with no enclosing type", () => {
    const [a, b, c] = ["A", "B", "C"].map((n) => type(n, ["x"]) + "\n")
    const added = hunksOf(a! + c!, a! + b! + c!)
    expect(added).toHaveLength(1)
    expect(added[0]!.within).toBeNull()
    const block = b!.trimEnd().split("\n").concat("")
    expect(added[0]!.lines.filter((l) => l[0] === "+")).toEqual(block.map((l) => `+${l}`))
    const deleted = hunksOf(a! + b! + c!, a! + c!)
    expect(deleted[0]!.within).toBeNull()
    expect(deleted[0]!.lines.filter((l) => l[0] === "-")).toEqual(block.map((l) => `-${l}`))
  })

  test("tags a change in a long doc comment with the following type name", () => {
    const text = (last: string) =>
      type("Rack", ["x"]) +
      [
        "/**",
        ` * ${last}`,
        ...fields.map((f) => ` * ${f}`),
        " */",
        "export type Sled = string;",
        "",
      ].join("\n")
    expect(hunksOf(text("One"), text("Two"))[0]!.within).toBe("Sled")
  })
})

describe("diffClients", () => {
  test("produces no hunks when only the schema version changes", async () => {
    const types = { Sled: { rack_id: "Its rack" } }
    expect(
      await diffClients(nexusSchema("1.0.0", types), nexusSchema("2.0.0", types)),
    ).toEqual([])
  })

  test("fails on invalid JSON or an invalid type name", async () => {
    const logged = captureLog()
    const good = nexusSchema("1.0.0", {})
    await expect(diffClients(good, "{")).rejects.toThrow("couldn't generate the client")
    await expect(
      diffClients(good, nexusSchema("2.0.0", { "../../x": {} })),
    ).rejects.toThrow("couldn't format the client")
    expect(logged).toHaveLength(2)
  })
})

describe("pull request API diff", () => {
  const V1 = "nexus-1.0.0-a1.json"
  const V2 = "nexus-2.0.0-b2.json"
  const [MAIN, HEAD, NEXT] = [sha("1"), sha("a"), sha("b")]
  const at = (commit: string) => `${commit}:${SCHEMA_DIR}`
  const v1 = nexusSchema("1.0.0", { Sled: { id: "Its id" } })
  const v2 = nexusSchema("2.0.0", { Sled: { id: "Its id", rack_id: "Its rack" } })
  const ADDED = [changed("added", `${V1}.gitstub`), changed("renamed", V2, V1)]

  let dir: string
  let github: ReturnType<typeof makeFakeGitHub>
  let store: Store
  let inbox: Inbox

  /** Registers a PR notification and its changed files at `head`. */
  function putPull(number: number, head = HEAD, files: ChangedFile[] = ADDED) {
    const n = makeNotification(`${number}`, undefined, "subscribed", API_REPO, number)
    n.subject.latestCommentUrl = null
    github.state.inbox = [...github.state.inbox.filter((t) => t.id !== n.id), n]
    push(number, head, files)
  }
  function push(number: number, head: string, files: ChangedFile[]) {
    github.state.subjects[`https://api.github.com/repos/${API_REPO}/pulls/${number}`] = {
      state: "open",
      base: { sha: MAIN },
      head: { sha: head },
    }
    github.state.files[`${API_REPO}#${number}`] = files
  }
  const start = async () => {
    inbox = new Inbox({ store, github: github.client, schemaCacheDir: dir, undoMs: 5 })
    await inbox.sync()
  }
  const id = (number: number) => store.threadOf(`${number}`)!
  const diff = (number = 7) => inbox.apiDiffs.diff(id(number))
  const lines = (d: Awaited<ReturnType<typeof diff>>) =>
    d!.hunks.flatMap((h) => h.lines).filter((l) => /^[-+]/.test(l))
  const RACK = ["+  /** Its rack */", "+  rackId?: string;"]

  beforeEach(() => {
    captureLog()
    dir = mkdtempSync(join(tmpdir(), "sema-schemas-"))
    store = new Store(":memory:", "simulate")
    github = makeFakeGitHub()
    github.state.inbox = []
    github.state.dirs = {
      [at(MAIN)]: { [V1]: v1 },
      [at(HEAD)]: { [`${V1}.gitstub`]: `${MAIN}:${SCHEMA_DIR}/${V1}\n`, [V2]: v2 },
    }
  })
  afterEach(async () => {
    await inbox.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test("diffs the previous version (via gitstub) against the latest and caches the result", async () => {
    putPull(7)
    await start()
    const [d, again] = await Promise.all([diff(), diff()])
    expect([d!.from, d!.to, lines(d)]).toEqual(["1.0.0", "2.0.0", RACK])
    expect(again).toBe(d)
    expect(await diff()).toBe(d)
    expect(github.state.blobReads.sort()).toEqual([V1, `${V1}.gitstub`, V2])
  })

  test("recomputes for a newer GitHub head commit and fetches only new blobs", async () => {
    putPull(7)
    await start()
    await diff()
    github.state.blobReads = []
    const v3 = nexusSchema("2.0.0", { Sled: { id: "Its id", rack: "Its rack" } })
    github.state.dirs[at(NEXT)] = { ...github.state.dirs[at(HEAD)], [V2]: v3 }
    push(7, NEXT, ADDED)
    expect(lines(await diff())).toEqual(["+  /** Its rack */", "+  rack?: string;"])
    expect(github.state.blobReads).toEqual([V2])
  })

  test("diffs an in-place schema edit against the merge base", async () => {
    const old = nexusSchema("2.0.0", { Sled: { id: "Its id", rack: "Its rack" } })
    github.state.dirs[at(NEXT)] = { "nexus-2.0.0-a2.json": old }
    github.state.mergeBases[`${MAIN}...${HEAD}`] = NEXT
    putPull(7, HEAD, [changed("renamed", V2, "nexus-2.0.0-a2.json")])
    await start()
    const d = await diff()
    expect([d!.from, d!.to]).toEqual(["2.0.0", "2.0.0"])
    expect(lines(d)).toEqual(["-  rack?: string;", "+  rackId?: string;"])
  })

  test("returns an empty diff when the latest schema version is unchanged", async () => {
    putPull(7, HEAD, [changed("modified", `${V1}.gitstub`)])
    await start()
    expect(await diff()).toEqual({ from: "2.0.0", to: "2.0.0", hunks: [] })
    expect(github.state.blobReads).toEqual([])
  })

  test("returns null for PRs without schema changes or in other repos", async () => {
    putPull(7, HEAD, [
      { path: "README.md", status: "modified", additions: 1, deletions: 0 },
    ])
    github.state.inbox.push(makeNotification("8", undefined, "subscribed", "o/r", 8))
    github.state.dirs = {}
    await start()
    expect(await diff()).toBeNull()
    github.state.pullChecks = []
    expect(await diff(8)).toBeNull()
    expect(github.state.pullChecks).toEqual([])
    const outlook = async (n: number) => (await inbox.pages.thread(id(n)))!.pull!.apiDiff
    expect([await outlook(7), await outlook(8)]).toEqual(["possible", null])
    // A later push adding a schema produces a diff even without a new notification.
    github.state.dirs = { [at(NEXT)]: { [`${V1}`]: v1, [V2]: v2 } }
    push(7, NEXT, ADDED)
    expect(lines(await diff())).toEqual(RACK)
  })

  test("retries after a blob fetch error and rejects gitstubs outside the schema directory", async () => {
    putPull(7)
    await start()
    github.state.blobError = new Error("GitHub 502")
    await expect(diff()).rejects.toThrow("GitHub 502")
    github.state.blobError = null
    expect(lines(await diff())).toEqual(RACK)
    github.state.dirs[at(NEXT)] = {
      [`${V1}.gitstub`]: `${MAIN}:.github/secrets.json`,
      [V2]: v2,
    }
    push(7, NEXT, ADDED)
    await expect(diff()).rejects.toThrow("a gitstub isn't")
  })

  test("keeps old cached schema files while an inbox PR still references them", async () => {
    putPull(7)
    putPull(8)
    await start()
    await diff(7)
    await diff(8)
    /** Backdates every cached file, adds an unused stray file, and waits for a sync sweep to remove it. */
    const sweep = async () => {
      const stray = `${sha("0")}.gz`
      writeFileSync(join(dir, stray), "")
      const old = new Date(Date.now() - 8 * 24 * 60 * 60_000)
      for (const f of readdirSync(dir)) utimesSync(join(dir, f), old, old)
      inbox = new Inbox({ store, github: github.client, schemaCacheDir: dir, undoMs: 5 })
      await inbox.sync()
      await vi.waitFor(() => expect(readdirSync(dir)).not.toContain(stray))
      return readdirSync(dir).filter((f) => f.endsWith(".gz")).length
    }
    const done = async (number: number) => {
      const row = store.inboxRows().find((r) => r.id === id(number))!
      inbox.act([{ id: row.id, arrived: row.arrived }], "done")
      await inbox.flush()
      expect(store.inboxRows().some((r) => r.id === row.id)).toBe(false)
    }
    expect(await sweep()).toBe(3)
    await done(7)
    expect(await sweep()).toBe(3)
    await done(8)
    expect(await sweep()).toBe(0)
  })
})
