import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

/**
 * Allowed server module imports, ordered lowest-first.
 * Each module may only import modules listed before it, keeping the dependency graph acyclic.
 */
const IMPORTS: Record<string, string[]> = {
  types: [],
  log: ["types"],
  "schema-cache": ["log", "types"],
  config: ["types"],
  filters: ["types"],
  judge: ["types"],
  news: ["types"],
  rules: ["types"],
  store: ["types"],
  github: ["log", "types"],
  context: ["github", "judge", "store", "types"],
  timelines: ["context", "judge", "log", "store", "types"],
  subjects: ["context", "github", "log", "store", "timelines", "types"],
  pulls: ["context", "github", "log", "types"],
  "api-diff": ["context", "log", "schema-cache", "types"],
  page: [
    "api-diff",
    "context",
    "judge",
    "log",
    "news",
    "pulls",
    "store",
    "timelines",
    "types",
  ],
  inbox: [
    "api-diff",
    "context",
    "filters",
    "github",
    "judge",
    "log",
    "page",
    "pulls",
    "rules",
    "store",
    "subjects",
    "timelines",
    "types",
  ],
  server: ["inbox", "log", "types"],
  main: ["config", "github", "inbox", "log", "server", "store"],
}

/** Test-only helpers excluded from the server dependency table. */
const TEST_ONLY = new Set(["fake-github", "test-log", "test-setup"])

/** Extracts all relative import/export specifiers (static, side-effect, and dynamic) from `source`. */
const relativeImports = (source: string) =>
  [...source.matchAll(/\b(?:from|import)\s*\(?\s*(["'])(\.\.?\/.*?)\1/g)].map((m) => m[2]!)

test("server modules only import lower modules listed in IMPORTS", () => {
  const dir = import.meta.dirname
  const modules = readdirSync(dir)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .map((f) => f.slice(0, -3))
    .filter((m) => !TEST_ONLY.has(m))
  // Track relative imports pointing outside src/ (such as web/).
  const others: string[] = []
  const actual = Object.fromEntries(
    modules.map((m) => {
      const specifiers = relativeImports(readFileSync(join(dir, `${m}.ts`), "utf8"))
      const names = specifiers.flatMap((s) => {
        const name = s.match(/^\.\/([^/]+)\.ts$/)?.[1]
        if (!name) others.push(`${m} imports ${s}`)
        return name ? [name] : []
      })
      return [m, [...new Set(names)].sort()]
    }),
  )
  expect(others).toEqual([])
  expect(actual).toEqual(IMPORTS)
  const order = Object.keys(IMPORTS)
  for (const [m, imports] of Object.entries(IMPORTS))
    for (const i of imports)
      expect(order.indexOf(i), `${m} imports ${i}`).toBeLessThan(order.indexOf(m))
})
