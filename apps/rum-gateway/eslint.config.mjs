import parser from "@typescript-eslint/parser"

import { plugin } from "../../tools/eslint/boundaries.mjs"

// The gateway is a public entry and never reaches the domain, database or telemetry internals.
export default [
  {
    files: ["src/**/*.ts"],
    languageOptions: {
      parser,
      parserOptions: { ecmaVersion: "latest", sourceType: "module" },
    },
    plugins: { portfolio: plugin },
    rules: { "portfolio/no-direct-table-access": "error" },
  },
]
