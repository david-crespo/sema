// Builds the page into dist/: the script and stylesheets under assets/ with
// content hashes in their names, and the files in web/public/ copied as-is.
// The page links them from the root, since it is also served at /thread/<id>.

import { defineConfig } from "vite"

export default defineConfig({
  oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
  base: "/",
  build: { outDir: "../dist", emptyOutDir: true },
})
