import { defineConfig, devices } from "@playwright/test"

import { privacyOptions } from "../../scripts/suite-playwright-privacy.mts"

/** Runs against the release images behind the test Nginx, supplied by scripts/release-e2e.mts. */
const baseURL = process.env.PORTFOLIO_E2E_BASE_URL ?? "https://127.0.0.1:8443"

// Reporters and artifacts that never carry the texts of the pages, also of a failure.
const { use, ...privacy } = privacyOptions()

export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  // Fail without retries so a real browser or harness failure is never hidden.
  retries: 0,
  ...privacy,
  use: { baseURL, ignoreHTTPSErrors: true, ...use },
  projects: [
    {
      name: "desktop",
      testIgnore: /rum-browsers\.spec\.ts/,
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } },
    },
    { name: "tablet", testIgnore: /rum-browsers\.spec\.ts/, use: { ...devices["Galaxy Tab S4"] } },
    { name: "mobile", testIgnore: /rum-browsers\.spec\.ts/, use: { ...devices["Pixel 7"] } },
    {
      name: "firefox-rum",
      testMatch: /rum-browsers\.spec\.ts/,
      use: { browserName: "firefox", ...devices["Desktop Firefox"] },
    },
    {
      name: "webkit-rum",
      testMatch: /rum-browsers\.spec\.ts/,
      use: { browserName: "webkit", ...devices["Desktop Safari"] },
    },
  ],
})
