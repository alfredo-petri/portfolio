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
    rules: { "portfolio/no-domain-forbidden-imports": "error" },
  },
]
