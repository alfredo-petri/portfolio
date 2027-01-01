// Root Vitest project graph: one project per nature of test, with the files that
// scripts/suite-projects.mts gives to each. The commands of the root, the CI and
// `pnpm test:coverage` run it, so every apps/* and packages/* source file shares one denominator and
// pnpm workspace symlinks resolve to their real paths once. The `vitest.config.ts` of a package only
// serves `pnpm --filter <package> test`.
import { relative } from "node:path"
import { fileURLToPath } from "node:url"

import { leaveLinksUnread } from "./scripts/suite-files.mts"
import { classify, readSources, ROOT } from "./scripts/suite-projects.mts"
import { forPush, PUSH_FILES } from "./scripts/suite-push.mts"

const evidenceSetup = fileURLToPath(
  new URL("./scripts/suite-vitest-evidence-setup.mts", import.meta.url)
)

if (process.env[PUSH_FILES] !== undefined) leaveLinksUnread()
const files = classify(readSources())
const filesOf = (project: string): string[] => files.get(project) ?? []

const alias = { "@": fileURLToPath(new URL("./apps/web/src", import.meta.url)) }
// The dom project extends the web Vitest/Astro configuration rooted at apps/web. Include every
// classified dom file (including apps/web/test and packages/*) relative to that root; the web
// config's inherited src glob is narrowed by excluding every non-dom file under apps/web.
const web = (file: string): boolean => file.startsWith("apps/web/")
const nonDomWebFiles = [...files]
  .filter(([project]) => project !== "dom")
  .flatMap(([, own]) => own.filter(web))
  .map((file) => relative("apps/web", file))
const domFiles = filesOf("dom").map((file) => relative("apps/web", file))

export default forPush({
  test: {
    projects: [
      {
        resolve: { alias },
        test: {
          name: "functional",
          root: ROOT,
          environment: "node",
          include: filesOf("functional"),
          setupFiles: ["./scripts/suite-functional-setup.mts", evidenceSetup],
        },
      },
      {
        extends: "./apps/web/vitest.config.ts",
        resolve: { alias },
        test: {
          name: "dom",
          root: "apps/web",
          include: domFiles,
          exclude: ["**/node_modules/**", ...nonDomWebFiles],
        },
      },
      {
        resolve: { alias },
        test: {
          name: "process",
          root: ROOT,
          environment: "node",
          include: filesOf("process"),
          setupFiles: [evidenceSetup],
        },
      },
      {
        test: {
          name: "db",
          root: ROOT,
          environment: "node",
          include: filesOf("db"),
          setupFiles: [evidenceSetup],
          globalSetup: ["./packages/db/src/testing/global-setup.ts"],
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
      // Reserved for the mutation sweep of the runbook (#36): it appears with its file.
      ...(filesOf("runbook").length > 0
        ? [
            {
              test: {
                name: "runbook",
                root: ROOT,
                environment: "node",
                include: filesOf("runbook"),
                setupFiles: [evidenceSetup],
                testTimeout: 1_200_000,
                hookTimeout: 1_200_000,
              },
            },
          ]
        : []),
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
})
