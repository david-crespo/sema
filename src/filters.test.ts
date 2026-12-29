import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "vitest"
import {
  compileRules,
  compileTerm,
  type CompiledRule,
  evaluateFilters,
  type FilterInput,
  parseFiltersFile,
  readFiltersFile,
} from "./filters.ts"

const baseInput = (overrides: Partial<FilterInput> = {}): FilterInput => ({
  repo: "acme/core",
  kind: "PullRequest",
  reason: "subscribed",
  title: "Routine change",
  author: "alice",
  body: "",
  cleared: false,
  items: [],
  files: null,
  ...overrides,
})

/** The done of the first ordinary rule that matches, when no keep rule does */
const done = (rules: CompiledRule[], input: FilterInput) =>
  evaluateFilters(rules, input).done

describe("compileTerm", () => {
  test("enforces word boundaries on word-character edges and handles punctuation", () => {
    const tq = compileTerm("tq")
    expect(tq.test("fix tq state")).toBe(true)
    expect(tq.test("TQ: cleanup")).toBe(true)
    expect(tq.test("fastquery")).toBe(false)
    expect(tq.test("atq")).toBe(false)

    const slashN = compileTerm("/n")
    expect(slashN.test("[3/n] part three")).toBe(true)
    expect(slashN.test("3/next")).toBe(false)

    const dot = compileTerm("M.2")
    expect(dot.test("Replace M.2 drive")).toBe(true)
    expect(dot.test("M32 drive")).toBe(false)

    const multi = compileTerm("rack setup")
    expect(multi.test("fix rack   setup script")).toBe(true)
    expect(multi.test("track setup")).toBe(false)
  })
})

describe("evaluateFilters", () => {
  const internals = compileRules([
    {
      id: "internals",
      name: "core: internals",
      repo: "acme/core",
      skipIfAddressed: true,
      title: ["planner", "spool"],
    },
  ])
  const byInternals = { rule: "internals", name: "core: internals", condition: "title" }

  test("a title rule that skips addressed threads matches only unaddressed ones", () => {
    expect(done(internals, baseInput({ title: "Refactor planner loop" }))).toEqual({
      ...byInternals,
      term: "planner",
    })
    expect(
      done(internals, baseInput({ repo: "acme/other", title: "Refactor planner loop" })),
    ).toBeNull()
    for (const reason of [
      "author",
      "comment",
      "mention",
      "review_requested",
      "assign",
      "team_mention",
    ]) {
      const items = [{ event: "commented", who: "bob", body: "looks good" }]
      expect(
        done(internals, baseInput({ reason, title: "Refactor planner", items })),
        reason,
      ).toBeNull()
    }
  })

  test("a new item that mentions the user is an address", () => {
    const items = [{ event: "commented", who: "bob", body: "@me look", mentionsYou: true }]
    expect(done(internals, baseInput({ title: "Fix planner", items }))).toBeNull()
  })

  test("pushes alone match a repeated author or comment reason, but never a direct address", () => {
    const pushes = [
      { event: "committed", who: "bob", body: "wip" },
      { event: "head_ref_force_pushed", who: "bob" },
    ]
    const input = (reason: string, items = pushes) =>
      baseInput({ reason, title: "Refactor planner loop", cleared: true, items })
    expect(done(internals, input("comment"))).toEqual({
      ...byInternals,
      term: "planner",
    })
    expect(done(internals, input("author"))).not.toBeNull()
    for (const reason of ["mention", "team_mention", "review_requested", "assign"]) {
      expect(done(internals, input(reason)), reason).toBeNull()
    }
    const reply = { event: "commented", who: "bob", body: "ready for another look" }
    expect(done(internals, input("comment", [pushes[0]!, reply]))).toBeNull()
  })

  test("a rule that looks at new items doesn't match without them, and one that doesn't can", () => {
    const title = compileRules([{ id: "t", name: "T", title: ["bump"] }])
    expect(done(title, baseInput({ title: "Bump foo", items: null }))).toEqual({
      rule: "t",
      name: "T",
      condition: "title",
      term: "bump",
    })
    for (const rule of [
      { id: "s", name: "S", title: ["bump"], skipIfAddressed: true },
      { id: "b", name: "B", body: ["bump"] },
      { id: "x", name: "X", title: ["bump"], excludeBody: ["security"] },
      { id: "a", name: "A", itemActors: ["bot"] },
    ]) {
      const input = baseInput({ title: "Bump foo", items: null })
      expect(done(compileRules([rule]), input), rule.id).toBeNull()
    }
  })

  test("a rule that looks at the message text doesn't match an unknown opening body, unless the thread was cleared", () => {
    const rules = compileRules([
      { id: "x", name: "X", title: ["bump"], excludeBody: ["security"] },
      { id: "b", name: "B", body: ["bump"] },
    ])
    expect(done(rules, baseInput({ title: "Bump foo", body: null }))).toBeNull()
    const title = compileRules([{ id: "t", name: "T", title: ["bump"] }])
    expect(done(title, baseInput({ title: "Bump foo", body: null }))).toMatchObject({
      rule: "t",
    })
    expect(
      done(rules, baseInput({ title: "Bump foo", body: null, cleared: true })),
    ).toMatchObject({ rule: "x" })
  })

  test("excludeBody checks review comment file paths and opening body only when never cleared", () => {
    const rules = compileRules([
      {
        id: "internals",
        name: "core: internals",
        repo: "acme/core",
        skipIfAddressed: true,
        title: ["planner"],
        excludeBody: ["openapi/spec", "public API"],
      },
    ])
    const path = "openapi/spec/v1.json"
    const review = [{ event: "review_comment", who: "bob", body: "nit", path }]
    expect(
      done(rules, baseInput({ title: "Update planner", cleared: true, items: review })),
    ).toBeNull()
    const opening = (cleared: boolean) =>
      baseInput({
        title: "Update planner",
        body: "Touches the public API surface.",
        cleared,
        items: [{ event: "commented", who: "bob", body: "lgtm" }],
      })
    expect(done(rules, opening(false))).toBeNull()
    expect(done(rules, opening(true))).toEqual({
      ...byInternals,
      term: "planner",
    })
  })

  test("a body rule checks the opening body when never cleared and the new items", () => {
    const rules = compileRules([
      {
        id: "series",
        name: "core: series",
        repo: "acme/core",
        skipIfAddressed: true,
        title: ["/n"],
        body: ["quorum_state", "quorum state"],
      },
    ])
    const bySeries = { rule: "series", name: "core: series", condition: "body" }
    expect(
      done(
        rules,
        baseInput({ title: "[2/n] Add helper", body: "Part of quorum state refactor" }),
      ),
    ).toEqual({ ...bySeries, term: "quorum state" })
    expect(
      done(
        rules,
        baseInput({
          title: "[2/n] Add helper",
          body: "Unrelated opening text",
          cleared: true,
          items: [
            {
              event: "review_comment",
              who: "bob",
              body: "nit",
              path: "src/quorum_state/a.rs",
            },
          ],
        }),
      ),
    ).toEqual({ ...bySeries, term: "quorum_state" })
  })

  test("an itemActors rule matches when every new item is by one of its actors", () => {
    const rules = compileRules([
      { id: "bots", name: "bots", itemActors: ["Preview[bot]", "ci[bot]"] },
    ])
    const comment = (who: string) => ({ event: "commented", who, body: "text" })
    expect(
      done(
        rules,
        baseInput({
          reason: "author",
          items: [comment("preview[bot]"), comment("CI[bot]")],
        }),
      ),
    ).toEqual({ rule: "bots", name: "bots", condition: "itemActors", items: 2 })
    const mixed = [comment("preview[bot]"), comment("bob")]
    expect(done(rules, baseInput({ items: mixed }))).toBeNull()
    const commit = { event: "committed", who: "ci[bot]" }
    expect(done(rules, baseInput({ items: [commit, comment("ci[bot]")] }))).toBeNull()
    expect(done(rules, baseInput({ items: [] }))).toBeNull()
    expect(done(rules, baseInput({ items: null }))).toBeNull()
  })

  test("an authors rule matches only its authors, and respects the addressed exception and title exclusion", () => {
    const rules = compileRules([
      {
        id: "bot-prs",
        name: "bot PRs",
        skipIfAddressed: true,
        authors: ["Dep-bot[bot]", "mirror-bot[bot]"],
        excludeTitle: ["SECURITY"],
      },
    ])
    const byBotPrs = {
      rule: "bot-prs",
      name: "bot PRs",
      condition: "authors",
      term: "dep-bot[bot]",
    }
    const input = (overrides: Partial<FilterInput>) =>
      baseInput({ repo: "acme/any-repo", author: "dep-bot[bot]", ...overrides })
    expect(done(rules, input({ title: "Bump foo from 1.0 to 1.1" }))).toEqual(byBotPrs)
    expect(done(rules, input({ author: "Dep-Bot[bot]" }))).toMatchObject({
      rule: "bot-prs",
    })
    expect(done(rules, input({ author: "alice" }))).toBeNull()
    expect(done(rules, input({ author: null }))).toBeNull()
    expect(done(rules, input({ title: "Bump foo [SECURITY]" }))).toBeNull()
    expect(
      done(
        rules,
        input({
          reason: "mention",
          items: [{ event: "commented", who: "bob", body: "cc" }],
        }),
      ),
    ).toBeNull()
    expect(
      done(
        rules,
        input({
          reason: "comment",
          cleared: true,
          items: [{ event: "head_ref_force_pushed", who: "dep-bot[bot]" }],
        }),
      ),
    ).toEqual(byBotPrs)
  })

  test("a repo-only rule matches on the repo, and the first matching rule wins", () => {
    const rules = compileRules([
      { id: "none", name: "None", title: ["nothing here"] },
      { id: "repo", name: "Repo", repo: ["acme/other", "ACME/core"] },
      { id: "later", name: "Later", title: ["routine"] },
    ])
    expect(done(rules, baseInput({ repo: "Acme/Core" }))).toMatchObject({ rule: "repo" })
    expect(done(rules, baseInput())).toEqual({
      rule: "repo",
      name: "Repo",
      condition: "repo",
      term: "acme/core",
    })
  })
})

describe("a files condition", () => {
  const files = (...files: string[]) => baseInput({ files })
  const openapi = compileRules([
    { id: "api", name: "API", files: ["openapi/nexus/*", "**/*.proto"] },
  ])

  test("a pattern's * matches within a path segment and ** across segments", () => {
    const matches = (path: string) => done(openapi, files("README.md", path))?.term
    expect(matches("openapi/nexus/nexus-1.0.json")).toBe("openapi/nexus/nexus-1.0.json")
    expect(matches("openapi/nexus/v1/nexus.json")).toBeUndefined()
    expect(matches("openapi/nexus-internal/a.json")).toBeUndefined()
    expect(matches("openapi/Nexus/a.json")).toBeUndefined()
    expect(matches("a/b/c/d.proto")).toBe("a/b/c/d.proto")
    expect(matches("d.proto")).toBe("d.proto")
    expect(done(openapi, files())).toBeNull()
  })

  test("needs the changed files of a pull request, and never matches another kind", () => {
    expect(evaluateFilters(openapi, baseInput())).toEqual({
      done: null,
      kept: null,
      needsFiles: true,
    })
    expect(evaluateFilters(openapi, files("openapi/nexus/a.json"))).toEqual({
      done: { rule: "api", name: "API", condition: "files", term: "openapi/nexus/a.json" },
      kept: null,
      needsFiles: false,
    })
    for (const kind of ["Issue", "Release", "Discussion"]) {
      expect(evaluateFilters(openapi, baseInput({ kind })), kind).toEqual({
        done: null,
        kept: null,
        needsFiles: false,
      })
    }
  })

  test("an ordinary rule needs the files only once every other condition matched", () => {
    const rules = compileRules([
      { id: "docs", name: "docs", repo: "acme/core", title: ["docs"], files: ["docs/**"] },
      { id: "bumps", name: "bumps", title: ["bump"] },
    ])
    const input = (title: string, files: string[] | null = null) =>
      baseInput({ title, files })
    expect(evaluateFilters(rules, input("Fix typo")).needsFiles).toBe(false)
    expect(
      evaluateFilters(rules, baseInput({ repo: "acme/other", title: "docs" })),
    ).toEqual({ done: null, kept: null, needsFiles: false })
    expect(evaluateFilters(rules, input("Fix docs"))).toEqual({
      done: null,
      kept: null,
      needsFiles: true,
    })
    expect(done(rules, input("Fix docs", ["docs/a/b.md"]))).toMatchObject({ rule: "docs" })
    expect(done(rules, input("Fix docs", ["src/main.rs"]))).toBeNull()
    // While the files are unknown, the rule doesn't match, and a later one can
    expect(evaluateFilters(rules, input("Bump docs"))).toMatchObject({
      done: { rule: "bumps" },
      needsFiles: true,
    })
  })
})

describe("an excludeFiles condition", () => {
  const db = ["db/**", "models/*"]
  const rules = compileRules([
    { id: "planner", name: "planner", title: ["planner"], excludeFiles: db },
    { id: "agent", name: "agent", files: ["agent/**"], excludeFiles: db },
  ])
  const byTitle = { rule: "planner", name: "planner", condition: "title", term: "planner" }
  const byFile = { rule: "agent", name: "agent", condition: "files", term: "agent/a.rs" }
  const changes = (title: string, ...files: string[]) => baseInput({ title, files })

  test("excludes a pull request that changes any matching path", () => {
    expect(done(rules, changes("Fix planner", "docs/a.md"))).toEqual(byTitle)
    expect(done(rules, changes("Fix planner", "docs/a.md", "db/q/a.rs"))).toBeNull()
    expect(done(rules, changes("Fix agent", "agent/a.rs", "models/q/a.rs"))).toEqual(byFile)
    expect(done(rules, changes("Fix agent", "agent/a.rs", "models/a.rs"))).toBeNull()
  })

  test("doesn't match while the pull request's files are unknown, and asks for them", () => {
    const unknown = { done: null, kept: null, needsFiles: true }
    expect(evaluateFilters(rules, baseInput({ title: "Fix planner" }))).toEqual(unknown)
  })

  test("doesn't exclude an issue, which has no files to ask for", () => {
    expect(
      evaluateFilters(rules, baseInput({ title: "Fix planner", kind: "Issue" })),
    ).toEqual({ done: byTitle, kept: null, needsFiles: false })
  })

  test("on a keep rule, lets an ordinary rule act, once the files are known", () => {
    const kept = compileRules([
      { id: "planner", name: "planner", title: ["planner"] },
      {
        id: "alice",
        name: "alice",
        keep: true,
        authors: ["alice"],
        excludeFiles: ["docs/**"],
      },
    ])
    const result = (files: string[] | null) =>
      evaluateFilters(kept, baseInput({ title: "Fix planner", files }))
    expect(result(["docs/a.md"]).done).toEqual(byTitle)
    expect(result(["src/a.rs"]).kept).toBe("alice")
    expect(result(null)).toEqual({ done: null, kept: "alice", needsFiles: true })
  })

  test("isn't a matcher on its own", () => {
    expect(() =>
      parseFiltersFile('{"rules": [{"id": "a", "name": "A", "excludeFiles": ["x"]}]}'),
    ).toThrow("needs at least one matcher")
  })
})

describe("a keep rule", () => {
  const rules = compileRules([
    { id: "bundles", name: "support bundles", title: ["support bundle"] },
    {
      id: "nexus",
      name: "Nexus API",
      keep: true,
      repo: "acme/core",
      files: ["openapi/nexus/*"],
    },
    { id: "pinned", name: "pinned", keep: true, title: ["pinned"] },
  ])
  const input = (title: string, overrides: Partial<FilterInput> = {}) =>
    baseInput({ title, ...overrides })

  test("keeps a thread that an ordinary rule matches", () => {
    const changes = (files: string[]) => input("Support bundle fix", { files })
    expect(evaluateFilters(rules, changes(["openapi/nexus/a.json"]))).toEqual({
      done: null,
      kept: "nexus",
      needsFiles: false,
    })
    expect(done(rules, changes(["src/bundle.rs"]))).toMatchObject({ rule: "bundles" })
    // Its conditions that need no files come first, so no files are needed
    expect(evaluateFilters(rules, input("Support bundle fix, pinned"))).toEqual({
      done: null,
      kept: "pinned",
      needsFiles: false,
    })
  })

  test("is looked at only when an ordinary rule matches", () => {
    expect(evaluateFilters(rules, input("Pinned: unrelated"))).toEqual({
      done: null,
      kept: null,
      needsFiles: false,
    })
  })

  test("that needs unknown files matches, and asks for them", () => {
    expect(evaluateFilters(rules, input("Support bundle fix"))).toEqual({
      done: null,
      kept: "nexus",
      needsFiles: true,
    })
  })

  test("whose other conditions fail needs no files", () => {
    for (const overrides of [{ repo: "acme/other" }, { kind: "Issue" }]) {
      expect(evaluateFilters(rules, input("Support bundle fix", overrides))).toEqual({
        done: {
          rule: "bundles",
          name: "support bundles",
          condition: "title",
          term: "support bundle",
        },
        kept: null,
        needsFiles: false,
      })
    }
  })
})

describe("parseFiltersFile and readFiltersFile", () => {
  let tmp: string | null = null
  afterEach(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true })
    tmp = null
  })

  test("rejects malformed schemas with clear errors", () => {
    expect(() => parseFiltersFile("[]")).toThrow(/object/)
    expect(() => parseFiltersFile('{"rules": "bad"}')).toThrow(/array/)
    expect(() => parseFiltersFile('{"rules": [], "extra": 1}')).toThrow(/unknown/)
    expect(() => parseFiltersFile('{"rules": [{"id": "a", "name": "A"}]}')).toThrow(
      /matcher/,
    )
    expect(() =>
      parseFiltersFile(
        '{"rules": [{"id": "a", "name": "A", "title": ["x"]}, {"id": "a", "name": "B", "title": ["y"]}]}',
      ),
    ).toThrow(/duplicate/)
    expect(() =>
      parseFiltersFile('{"rules": [{"id": "a", "name": "A", "title": ["x", ""]}]}'),
    ).toThrow('rule "a".title must be an array of non-empty strings')
    expect(() => parseFiltersFile('{"rules": [{"name": "A", "title": ["x"]}]}')).toThrow(
      "rules[0].id must be a non-empty string",
    )
    expect(() =>
      parseFiltersFile('{"rules": [{"id": "a", "name": "A", "files": []}]}'),
    ).toThrow(/matcher/)
    expect(() =>
      parseFiltersFile(
        '{"rules": [{"id": "a", "name": "A", "keep": true, "skipIfAddressed": true, "files": ["x"]}]}',
      ),
    ).toThrow(
      `rule "a": a keep rule can't have skipIfAddressed, since it never marks a thread done`,
    )
  })

  test("absent file returns empty rules without error; invalid JSON returns error and empty rules", async () => {
    tmp = mkdtempSync(join(tmpdir(), "sema-filters-"))
    const filePath = join(tmp, "filters.json")

    expect(await readFiltersFile(filePath)).toEqual({ rules: [], error: null })

    writeFileSync(filePath, "{not json")
    const bad = await readFiltersFile(filePath)
    expect(bad.rules).toEqual([])
    expect(bad.error).toMatch(/filters\.json/)

    writeFileSync(
      filePath,
      JSON.stringify({ rules: [{ id: "r1", name: "Rule 1", title: ["foo"] }] }),
    )
    const ok = await readFiltersFile(filePath)
    expect(ok.error).toBeNull()
    expect(ok.rules).toHaveLength(1)
  })
})
