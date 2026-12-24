import parser from "@typescript-eslint/parser"

// Operations package: Node-only infrastructure code and its focused tests.
export default [
  {
    files: ["src/**/*.ts"],
    languageOptions: {
      parser,
      parserOptions: { ecmaVersion: "latest", sourceType: "module" },
    },
  },
]
