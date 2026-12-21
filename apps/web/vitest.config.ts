/// <reference types="vitest/config" />
import { getViteConfig } from "astro/config"

export default getViteConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["./src/test/setup.ts"],
    // Node 26 ships its own localStorage global, which would shadow the Happy DOM storage.
    execArgv: ["--no-experimental-webstorage"],
  },
})
