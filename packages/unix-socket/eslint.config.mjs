import parser from "@typescript-eslint/parser"

import { plugin } from "../../tools/eslint/boundaries.mjs"

// No framework or web dependency belongs here: API, web and the RUM gateway all import it.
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
