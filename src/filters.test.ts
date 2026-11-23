import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "vitest"
import {
  compileRules,
  compileTerm,
  evaluateFilters,
  type FilterInput,
  parseFiltersFile,
  readFiltersFile,
} from "./filters.ts"

const baseInput = (overrides: Partial<FilterInput> = {}): FilterInput => ({
  repo: "acme/core",
  reason: "subscribed",
  title: "Routine change",
  author: "alice",
  body: "",
  cleared: false,
  items: [],
  ...overrides,
})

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
    expect(
      evaluateFilters(internals, baseInput({ title: "Refactor planner loop" })),
    ).toEqual({ ...byInternals, term: "planner" })
    expect(
      evaluateFilters(
        internals,
        baseInput({ repo: "acme/other", title: "Refactor planner loop" }),
      ),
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
        evaluateFilters(internals, baseInput({ reason, title: "Refactor planner", items })),
        reason,
      ).toBeNull()
    }
  })

  test("a new item that mentions the user is an address", () => {
    const items = [{ event: "commented", who: "bob", body: "@me look", mentionsYou: true }]
    expect(
      evaluateFilters(internals, baseInput({ title: "Fix planner", items })),
    ).toBeNull()
  })

  test("pushes alone match a repeated author or comment reason, but never a direct address", () => {
    const pushes = [
      { event: "committed", who: "bob", body: "wip" },
      { event: "head_ref_force_pushed", who: "bob" },
    ]
    const input = (reason: string, items = pushes) =>
      baseInput({ reason, title: "Refactor planner loop", cleared: true, items })
    expect(evaluateFilters(internals, input("comment"))).toEqual({
      ...byInternals,
      term: "planner",
    })
    expect(evaluateFilters(internals, input("author"))).not.toBeNull()
    for (const reason of ["mention", "team_mention", "review_requested", "assign"]) {
      expect(evaluateFilters(internals, input(reason)), reason).toBeNull()
    }
    const reply = { event: "commented", who: "bob", body: "ready for another look" }
    expect(evaluateFilters(internals, input("comment", [pushes[0]!, reply]))).toBeNull()
  })

  test("a rule that looks at new items doesn't match without them, and one that doesn't can", () => {
    const title = compileRules([{ id: "t", name: "T", title: ["bump"] }])
    expect(evaluateFilters(title, baseInput({ title: "Bump foo", items: null }))).toEqual({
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
      expect(evaluateFilters(compileRules([rule]), input), rule.id).toBeNull()
    }
  })

  test("a rule that looks at the message text doesn't match an unknown opening body, unless the thread was cleared", () => {
    const rules = compileRules([
      { id: "x", name: "X", title: ["bump"], excludeBody: ["security"] },
      { id: "b", name: "B", body: ["bump"] },
    ])
    expect(evaluateFilters(rules, baseInput({ title: "Bump foo", body: null }))).toBeNull()
    const title = compileRules([{ id: "t", name: "T", title: ["bump"] }])
    expect(
      evaluateFilters(title, baseInput({ title: "Bump foo", body: null })),
    ).toMatchObject({
      rule: "t",
    })
    expect(
      evaluateFilters(rules, baseInput({ title: "Bump foo", body: null, cleared: true })),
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
      evaluateFilters(
        rules,
        baseInput({ title: "Update planner", cleared: true, items: review }),
      ),
    ).toBeNull()
    const opening = (cleared: boolean) =>
      baseInput({
        title: "Update planner",
        body: "Touches the public API surface.",
        cleared,
        items: [{ event: "commented", who: "bob", body: "lgtm" }],
      })
    expect(evaluateFilters(rules, opening(false))).toBeNull()
    expect(evaluateFilters(rules, opening(true))).toEqual({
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
      evaluateFilters(
        rules,
        baseInput({ title: "[2/n] Add helper", body: "Part of quorum state refactor" }),
      ),
    ).toEqual({ ...bySeries, term: "quorum state" })
    expect(
      evaluateFilters(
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
      { id: "bots", name: "bots", itemActors: ["preview[bot]", "ci[bot]"] },
    ])
    const comment = (who: string) => ({ event: "commented", who, body: "text" })
    expect(
      evaluateFilters(
        rules,
        baseInput({
          reason: "author",
          items: [comment("preview[bot]"), comment("CI[bot]")],
        }),
      ),
    ).toEqual({ rule: "bots", name: "bots", condition: "itemActors", items: 2 })
    const mixed = [comment("preview[bot]"), comment("bob")]
    expect(evaluateFilters(rules, baseInput({ items: mixed }))).toBeNull()
    expect(evaluateFilters(rules, baseInput({ items: [] }))).toBeNull()
    expect(evaluateFilters(rules, baseInput({ items: null }))).toBeNull()
  })

  test("an authors rule respects the addressed exception and title exclusion", () => {
    const rules = compileRules([
      {
        id: "bot-prs",
        name: "bot PRs",
        skipIfAddressed: true,
        authors: ["dep-bot[bot]", "mirror-bot[bot]"],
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
    expect(evaluateFilters(rules, input({ title: "Bump foo from 1.0 to 1.1" }))).toEqual(
      byBotPrs,
    )
    expect(evaluateFilters(rules, input({ title: "Bump foo [SECURITY]" }))).toBeNull()
    expect(
      evaluateFilters(
        rules,
        input({
          reason: "mention",
          items: [{ event: "commented", who: "bob", body: "cc" }],
        }),
      ),
    ).toBeNull()
    expect(
      evaluateFilters(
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
    expect(evaluateFilters(rules, baseInput())).toEqual({
      rule: "repo",
      name: "Repo",
      condition: "repo",
      term: "acme/core",
    })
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
