/// <reference types="vitest/config" />
import { fileURLToPath } from "node:url"

import { getViteConfig } from "astro/config"

export default getViteConfig({
  test: {
    environment: "node",
    include: ["{src,measure}/**/*.test.{ts,tsx}"],
    setupFiles: [
      "./src/test/setup.ts",
      fileURLToPath(new URL("../../scripts/suite-vitest-evidence-setup.mts", import.meta.url)),
    ],
    // Node 26 ships its own localStorage global, which would shadow the Happy DOM storage.
    execArgv: ["--no-experimental-webstorage"],
  },
})
