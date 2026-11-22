// Builds the page into dist/: the script and stylesheets under assets/ with
// content hashes in their names, and the files in web/public/ copied as-is.

import { defineConfig } from "vite"

export default defineConfig({
  oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
  build: { outDir: "../dist", emptyOutDir: true },
})
