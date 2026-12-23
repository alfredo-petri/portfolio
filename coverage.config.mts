// Shared Vitest coverage configuration. Every workspace package that declares Vitest imports it,
// and the root `test:coverage` script runs each package with `vitest run --coverage`.
export const coverage = {
  provider: "v8" as const,
  include: ["src/**/*.{ts,tsx}"],
  exclude: [
    "**/dist/**",
    "**/e2e/**",
    "**/test/**",
    "**/src/test/**",
    "**/src/testing/**",
    "**/*.test.{ts,tsx}",
    "**/*.int.test.ts",
    "**/*.spec.{ts,tsx}",
    "**/migrations/**",
    "src/components/ui/**",
  ],
  reporter: ["text-summary", "json-summary", "html"] as ["text-summary", "json-summary", "html"],
}
