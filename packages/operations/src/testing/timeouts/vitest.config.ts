import { defineConfig } from "vitest/config"

// The same setup of the integration project, for tests that must time out.
export default defineConfig({
  test: {
    include: ["src/testing/timeouts/*.fixture.ts"],
    globalSetup: ["../db/src/testing/global-setup.ts"],
    setupFiles: ["src/testing/stage-trace.ts"],
  },
})
