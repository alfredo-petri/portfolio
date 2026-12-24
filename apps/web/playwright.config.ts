import { defineConfig, devices } from "@playwright/test"

const PORT = 4321

/** Runs against the built static site (`pnpm build` first), as served by `astro preview`. */
export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: { baseURL: `http://127.0.0.1:${PORT}`, trace: "retain-on-failure" },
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
  webServer: {
    command: `pnpm exec astro preview --ignore-lock --host 127.0.0.1 --port ${PORT}`,
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: !process.env.CI,
  },
})
