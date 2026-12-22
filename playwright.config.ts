import { defineConfig } from "@playwright/test"

// The Chromium build that this Playwright version expects, already installed
const CHROMIUM =
  "/Users/david/Library/Caches/ms-playwright/chromium-1254/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"

export default defineConfig({
  testDir: "e2e",
  testMatch: "*.e2e.ts",
  fullyParallel: true,
  forbidOnly: true,
  reporter: "list",
  use: { browserName: "chromium", launchOptions: { executablePath: CHROMIUM } },
  projects: [
    {
      name: "desktop",
      use: { viewport: { width: 1280, height: 800 } },
      grepInvert: /@touch/,
    },
    {
      name: "phone",
      use: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
      grep: /@touch/,
    },
    {
      // Needs Playwright's own WebKit build: `npx playwright install webkit`
      name: "iphone",
      use: {
        browserName: "webkit",
        launchOptions: {},
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      },
      grep: /@touch/,
    },
  ],
})
