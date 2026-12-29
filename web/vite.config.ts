// Vite build config for the frontend (`dist/`).
// Uses root-relative asset paths so `/thread/<id>` loads assets correctly.

import { defineConfig } from "vite"

export default defineConfig({
  oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
  base: "/",
  build: { outDir: "../dist", emptyOutDir: true },
})
