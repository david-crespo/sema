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
  test("title rule with addressed exception filters subscribed threads and keeps addressed ones", () => {
    const rules = compileRules([
      {
        id: "internals",
        name: "core: internals",
        repo: "acme/core",
        skipIfAddressed: true,
        title: ["planner", "spool"],
      },
    ])

    expect(
      evaluateFilters(rules, baseInput({ title: "Refactor planner loop" })).filteredBy,
    ).toEqual({ id: "internals", name: "core: internals", scope: "thread" })

    expect(
      evaluateFilters(
        rules,
        baseInput({ repo: "acme/other", title: "Refactor planner loop" }),
      ).filteredBy,
    ).toBeNull()

    for (const reason of [
      "author",
      "comment",
      "mention",
      "review_requested",
      "assign",
      "team_mention",
    ]) {
      expect(
        evaluateFilters(
          rules,
          baseInput({
            reason,
            title: "Refactor planner loop",
            items: [{ event: "commented", who: "bob", body: "looks good" }],
          }),
        ).filteredBy,
      ).toBeNull()
    }

    expect(
      evaluateFilters(
        rules,
        baseInput({ reason: "mention", title: "Refactor planner loop", items: null }),
      ).filteredBy,
    ).toBeNull()
  })

  test("push-only new items on an addressed thread still match skipIfAddressed rules", () => {
    const rules = compileRules([
      {
        id: "internals",
        name: "core: internals",
        repo: "acme/core",
        skipIfAddressed: true,
        title: ["planner"],
      },
    ])

    expect(
      evaluateFilters(
        rules,
        baseInput({
          reason: "comment",
          title: "Refactor planner loop",
          cleared: true,
          items: [
            { event: "committed", who: "bob", body: "wip" },
            { event: "head_ref_force_pushed", who: "bob" },
          ],
        }),
      ).filteredBy,
    ).toEqual({ id: "internals", name: "core: internals", scope: "thread" })

    expect(
      evaluateFilters(
        rules,
        baseInput({
          reason: "comment",
          title: "Refactor planner loop",
          cleared: true,
          items: [
            { event: "committed", who: "bob", body: "wip" },
            { event: "commented", who: "bob", body: "ready for another look" },
          ],
        }),
      ).filteredBy,
    ).toBeNull()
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

    expect(
      evaluateFilters(
        rules,
        baseInput({
          title: "Update planner",
          cleared: true,
          items: [
            {
              event: "review_comment",
              who: "bob",
              body: "nit: rename field",
              path: "openapi/spec/v1.json",
            },
          ],
        }),
      ).filteredBy,
    ).toBeNull()

    expect(
      evaluateFilters(
        rules,
        baseInput({
          title: "Update planner",
          body: "Touches the public API surface.",
          cleared: false,
          items: [{ event: "commented", who: "bob", body: "lgtm" }],
        }),
      ).filteredBy,
    ).toBeNull()

    expect(
      evaluateFilters(
        rules,
        baseInput({
          title: "Update planner",
          body: "Touches the public API surface.",
          cleared: true,
          items: [{ event: "commented", who: "bob", body: "rebased" }],
        }),
      ).filteredBy,
    ).toEqual({ id: "internals", name: "core: internals", scope: "thread" })
  })

  test("body matcher checks opening body when never cleared and new items", () => {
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

    expect(
      evaluateFilters(
        rules,
        baseInput({
          title: "[2/n] Add helper",
          body: "Part of quorum_state refactor",
          cleared: false,
          items: [],
        }),
      ).filteredBy,
    ).toEqual({ id: "series", name: "core: series", scope: "thread" })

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
              path: "src/quorum_state/mod.rs",
            },
          ],
        }),
      ).filteredBy,
    ).toEqual({ id: "series", name: "core: series", scope: "thread" })
  })

  test("per-item bots rule filters bot-only threads and hides bot items alongside human items", () => {
    const rules = compileRules([
      {
        id: "bots",
        name: "bots",
        itemActors: ["preview[bot]", "ci[bot]"],
      },
    ])

    const botOnly = evaluateFilters(
      rules,
      baseInput({
        reason: "author",
        items: [
          { event: "commented", who: "preview[bot]", body: "deployed" },
          { event: "commented", who: "ci[bot]", body: "passed" },
        ],
      }),
    )
    expect(botOnly.filteredBy).toEqual({ id: "bots", name: "bots", scope: "all_items" })
    expect(botOnly.hiddenBy).toEqual([
      { id: "bots", name: "bots", scope: "item" },
      { id: "bots", name: "bots", scope: "item" },
    ])

    const mixed = evaluateFilters(
      rules,
      baseInput({
        reason: "author",
        items: [
          { event: "commented", who: "preview[bot]", body: "deployed" },
          { event: "commented", who: "bob", body: "nice work" },
        ],
      }),
    )
    expect(mixed.filteredBy).toBeNull()
    expect(mixed.hiddenBy).toEqual([{ id: "bots", name: "bots", scope: "item" }, null])

    expect(evaluateFilters(rules, baseInput({ items: [] })).filteredBy).toBeNull()
    expect(evaluateFilters(rules, baseInput({ items: null })).filteredBy).toBeNull()
  })

  test("thread-author rule respects addressed exception and title exclusion", () => {
    const rules = compileRules([
      {
        id: "bot-prs",
        name: "bot PRs",
        skipIfAddressed: true,
        authors: ["dep-bot[bot]", "mirror-bot[bot]"],
        excludeTitle: ["SECURITY"],
      },
    ])

    expect(
      evaluateFilters(
        rules,
        baseInput({
          repo: "acme/any-repo",
          author: "dep-bot[bot]",
          title: "Bump foo from 1.0 to 1.1",
        }),
      ).filteredBy,
    ).toEqual({ id: "bot-prs", name: "bot PRs", scope: "thread" })

    expect(
      evaluateFilters(
        rules,
        baseInput({
          author: "dep-bot[bot]",
          title: "Bump foo [SECURITY]",
        }),
      ).filteredBy,
    ).toBeNull()

    expect(
      evaluateFilters(
        rules,
        baseInput({
          reason: "mention",
          author: "dep-bot[bot]",
          title: "Bump foo",
          items: [{ event: "commented", who: "bob", body: "cc @me" }],
        }),
      ).filteredBy,
    ).toBeNull()

    expect(
      evaluateFilters(
        rules,
        baseInput({
          reason: "comment",
          author: "dep-bot[bot]",
          title: "Bump foo",
          cleared: true,
          items: [{ event: "head_ref_force_pushed", who: "dep-bot[bot]" }],
        }),
      ).filteredBy,
    ).toEqual({ id: "bot-prs", name: "bot PRs", scope: "thread" })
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
