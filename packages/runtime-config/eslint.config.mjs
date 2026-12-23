import parser from "@typescript-eslint/parser"

import { plugin } from "../../tools/eslint/boundaries.mjs"

// Every service imports this package, the web included: it must not bring a framework, a database
// or telemetry with it.
export default [
  {
    files: ["src/**/*.ts"],
    languageOptions: {
      parser,
      parserOptions: { ecmaVersion: "latest", sourceType: "module" },
    },
    plugins: { portfolio: plugin },
    rules: { "portfolio/no-domain-forbidden-imports": "error" },
  },
]
