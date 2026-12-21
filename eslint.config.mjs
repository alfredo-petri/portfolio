import js from "@eslint/js"
import { defineConfig, globalIgnores } from "eslint/config"
import globals from "globals"
import tseslint from "typescript-eslint"

// Root tooling only. Workspace packages own their lint configuration.
export default defineConfig([
  globalIgnores(["apps/**", "packages/**", ".cache/**", ".tmp/**", "node_modules/**"]),
  js.configs.recommended,
  tseslint.configs.strict,
  {
    files: ["**/*.{mts,mjs}"],
    languageOptions: { globals: globals.node },
  },
])
