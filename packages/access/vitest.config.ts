import { defineConfig } from "vitest/config"
import { coverage } from "../../coverage.config.mts"

export default defineConfig({
  test: {
    coverage,
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
})
