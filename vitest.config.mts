// Root Vitest project graph for coverage measurement. Regular package test suites keep their own
// `vitest.config.ts`; `pnpm test:coverage` runs all projects together through this config from the
// workspace root so every apps/* and packages/* source file shares one denominator and pnpm
// workspace symlinks resolve to their real paths once.
const ROOT = "."

const unitExclude = ["**/*.int.test.ts", "**/node_modules/**"]

const packageUnit = (name: string, dir: string, include: string[]) => ({
  test: {
    name,
    root: ROOT,
    environment: "node",
    include,
    exclude: unitExclude,
  },
})

const integration = (name: string, include: string[], globalSetup: string) => ({
  test: {
    name,
    root: ROOT,
    environment: "node",
    include,
    globalSetup: [globalSetup],
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
})

export default {
  test: {
    projects: [
      packageUnit("api-unit", "apps/api", [
        "apps/api/src/**/*.test.ts",
        "apps/api/test/**/*.test.ts",
      ]),
      integration(
        "api-integration",
        ["apps/api/src/**/*.int.test.ts", "apps/api/test/**/*.int.test.ts"],
        "./apps/api/test/global-setup.ts"
      ),
      packageUnit("worker-unit", "apps/worker", [
        "apps/worker/src/**/*.test.ts",
        "apps/worker/test/**/*.test.ts",
      ]),
      packageUnit("rum-gateway-unit", "apps/rum-gateway", [
        "apps/rum-gateway/src/**/*.test.ts",
        "apps/rum-gateway/test/**/*.test.ts",
      ]),
      integration(
        "worker-integration",
        ["apps/worker/src/**/*.int.test.ts", "apps/worker/test/**/*.int.test.ts"],
        "./apps/worker/test/global-setup.ts"
      ),
      packageUnit("db-unit", "packages/db", [
        "packages/db/src/**/*.test.ts",
        "packages/db/scripts/**/*.test.ts",
      ]),
      integration(
        "db-integration",
        ["packages/db/src/**/*.int.test.ts"],
        "./packages/db/src/testing/global-setup.ts"
      ),
      packageUnit("access-unit", "packages/access", ["packages/access/src/**/*.test.ts"]),
      packageUnit("contact-unit", "packages/contact", ["packages/contact/src/**/*.test.ts"]),
      packageUnit("telemetry-unit", "packages/telemetry", ["packages/telemetry/src/**/*.test.ts"]),
      packageUnit("runtime-config-unit", "packages/runtime-config", [
        "packages/runtime-config/src/**/*.test.ts",
      ]),
      packageUnit("unix-socket-unit", "packages/unix-socket", [
        "packages/unix-socket/src/**/*.test.ts",
      ]),
      packageUnit("operations-unit", "packages/operations", [
        "packages/operations/src/**/*.test.ts",
      ]),
      integration(
        "operations-integration",
        ["packages/operations/src/**/*.int.test.ts"],
        "./packages/db/src/testing/global-setup.ts"
      ),
      packageUnit("shared-kernel-unit", "packages/shared-kernel", [
        "packages/shared-kernel/src/**/*.test.ts",
      ]),
      {
        extends: "./apps/web/vitest.config.ts",
        test: { name: "web-unit", root: "apps/web" },
        resolve: {
          alias: { "@": new URL("./apps/web/src", import.meta.url).pathname },
        },
      },
    ],
    coverage: {
      provider: "v8",
      allowExternal: true,
      include: ["apps/*/src/**/*.{ts,tsx}", "packages/*/src/**/*.{ts,tsx}"],
      exclude: [
        "**/node_modules/**",
        "**/dist/**",
        "**/e2e/**",
        "**/test/**",
        "**/src/test/**",
        "**/src/testing/**",
        "**/*.test.{ts,tsx}",
        "**/*.int.test.ts",
        "**/*.spec.{ts,tsx}",
        "**/migrations/**",
        "apps/web/src/components/ui/**",
      ],
      reporter: ["text-summary", "json-summary", "html"],
    },
  },
}
