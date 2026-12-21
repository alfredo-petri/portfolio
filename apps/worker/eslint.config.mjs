import parser from "@typescript-eslint/parser"

import { plugin } from "../../tools/eslint/boundaries.mjs"

export default [
  {
    files: ["src/**/*.ts"],
    languageOptions: {
      parser,
      parserOptions: { ecmaVersion: "latest", sourceType: "module" },
    },
    plugins: { portfolio: plugin },
  },
  {
    files: ["src/handlers/*.ts"],
    ignores: ["src/handlers/*.test.ts"],
    rules: {
      "portfolio/no-usage-forbidden-imports": "error",
      "portfolio/no-direct-table-access": "error",
    },
  },
]
