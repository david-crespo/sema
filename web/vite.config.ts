// Builds the page into dist/, with the files in static/ copied alongside.

import { defineConfig } from "vite"

export default defineConfig({
  publicDir: "../static",
  oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    rolldownOptions: { output: { entryFileNames: "app.js", chunkFileNames: "[name].js" } },
  },
})
