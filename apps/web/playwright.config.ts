import { fileURLToPath } from "node:url"

import { defineConfig, devices } from "@playwright/test"

/** Runs against the release images behind the test Nginx, supplied by scripts/release-e2e.mts. */
const baseURL = process.env.PORTFOLIO_E2E_BASE_URL ?? "https://127.0.0.1:8443"

const ciReporters = process.env.CI ? [["github"] as const] : []
// One file per run of the release suite, which starts Playwright once per mode.
const reportDirectory = process.env.PORTFOLIO_E2E_REPORT_DIR
const jsonReporters = reportDirectory
  ? [
      [
        "json",
        { outputFile: `${reportDirectory}/${process.env.PORTFOLIO_E2E_MODE ?? "local"}.json` },
      ] as const,
    ]
  : []
const evidenceReporter = fileURLToPath(
  new URL("../../scripts/suite-playwright-reporter.mts", import.meta.url)
)

export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  // Fail without retries so a real browser or harness failure is never hidden.
  retries: 0,
  reporter: [...ciReporters, ["list"], ...jsonReporters, [evidenceReporter]],
  use: { baseURL, ignoreHTTPSErrors: true, trace: "retain-on-failure" },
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
