import { defineConfig } from "@playwright/test"

// Needs Playwright's own builds: `npx playwright install chromium webkit`
export default defineConfig({
  testDir: "e2e",
  testMatch: "*.e2e.ts",
  fullyParallel: true,
  forbidOnly: true,
  reporter: "list",
  projects: [
    {
      name: "desktop",
      use: { channel: "chromium", viewport: { width: 1280, height: 800 } },
      grepInvert: /@touch/,
    },
    {
      name: "phone",
      use: {
        channel: "chromium",
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      },
      grep: /@touch/,
    },
    {
      name: "iphone",
      use: {
        browserName: "webkit",
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      },
      grep: /@touch/,
    },
  ],
})
