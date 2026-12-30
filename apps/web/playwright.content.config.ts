import { defineConfig, devices } from "@playwright/test"

import base from "./playwright.config"

/**
 * The image with test content, started by scripts/release-test-image.mts. A folder of its own: the
 * suite of the release must never run against it. The options are copied, because `defineConfig`
 * would add the projects of the other configuration to this one.
 */
export default defineConfig({
  ...base,
  testDir: "e2e-content",
  // Lighthouse measures in some of them, and another test would take its processor.
  workers: 1,
  projects: [{ name: "desktop", use: { ...devices["Desktop Chrome"] } }],
})
