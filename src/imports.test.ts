import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

/** The server modules, lowest first, each with the server modules it
 *  imports. A module imports only modules listed before it, so the graph has
 *  no cycles and its direction is the order here. A new module, or a new
 *  import between modules, needs a change to this table. */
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

/** Modules that only tests import */
const TEST_ONLY = new Set(["fake-github", "test-log", "test-setup"])

/** Each relative specifier in `source`: of a static import or export, a
 *  side-effect import, or a dynamic import */
const relativeImports = (source: string) =>
  [...source.matchAll(/\b(?:from|import)\s*\(?\s*(["'])(\.\.?\/.*?)\1/g)].map((m) => m[2]!)

test("each server module imports only the modules in src/ that IMPORTS lists for it, all of them lower", () => {
  const dir = import.meta.dirname
  const modules = readdirSync(dir)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .map((f) => f.slice(0, -3))
    .filter((m) => !TEST_ONLY.has(m))
  // Relative imports of anything but a module in src/, such as one in web/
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
