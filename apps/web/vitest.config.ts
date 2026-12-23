/// <reference types="vitest/config" />
import { getViteConfig } from "astro/config"
import { coverage } from "../../coverage.config.mts"

export default getViteConfig({
  test: {
    coverage,
    environment: "node",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["./src/test/setup.ts"],
    // Node 26 ships its own localStorage global, which would shadow the Happy DOM storage.
    execArgv: ["--no-experimental-webstorage"],
  },
})
