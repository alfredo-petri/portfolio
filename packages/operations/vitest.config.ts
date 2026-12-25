import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          environment: "node",
          include: ["src/**/*.test.ts"],
          exclude: ["**/*.int.test.ts", "**/node_modules/**"],
        },
      },
      {
        test: {
          name: "integration",
          environment: "node",
          include: ["src/**/*.int.test.ts"],
          globalSetup: ["../db/src/testing/global-setup.ts"],
          // The integration tests run real PostgreSQL, MinIO and Docker wrappers; under the load
          // of parallel files, one restore or backup can take longer than 30 s.
          testTimeout: 90_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
})
