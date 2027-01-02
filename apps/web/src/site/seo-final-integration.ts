import { readFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import type { AstroIntegration } from "astro"

import { LOCALES, ROUTE_IDS, type SitePages } from "../i18n/routes.ts"
import { regularBuildFiles, withOutputAccess } from "./build-traversal.ts"
import { DISCOVERY_FILES } from "./discovery-files.ts"
import type { FinalArtifact, finalSeoCheck } from "./seo-final.ts"
import { seoError } from "./seo-texts.ts"

export const checkFinalSeo = (
  pages: SitePages,
  { artifactProblems, pathProblems }: ReturnType<typeof finalSeoCheck>,
  nodeAdapter: boolean
): AstroIntegration => {
  let outDir: URL
  let serverDir: URL | undefined
  return {
    name: "portfolio-final-seo",
    hooks: {
      "astro:config:done": ({ config }) => {
        outDir = config.outDir
        if (nodeAdapter) serverDir = config.build.server
      },
      "astro:build:done": ({ dir }) => {
        const client = resolve(fileURLToPath(dir))
        const roots = new Map([
          [resolve(fileURLToPath(outDir)), true],
          [client, false],
        ])
        if (serverDir) roots.set(resolve(fileURLToPath(serverDir)), false)
        const expected = new Map<string, { label: string; artifact: FinalArtifact }>([
          [join(client, "404.html"), { label: "404", artifact: { kind: "html", notFound: true } }],
        ])
        for (const route of ROUTE_IDS) {
          for (const locale of LOCALES) {
            const path = pages[route][locale]
            if (path === undefined) continue
            expected.set(join(client, path, "index.html"), {
              label: `${route} ${locale}`,
              artifact: { kind: "html", route, locale },
            })
          }
        }
        // None of these is required. Their place only tells which bytes to compare with.
        const discovered = new Map<string, FinalArtifact>(
          DISCOVERY_FILES.map((discovery) => [
            join(client, discovery),
            { kind: "file", discovery, pages },
          ])
        )
        const seen = new Map<string, { label: string; findings: Set<string> }>()
        const counts = new Map<string, number>()
        const inspect = (file: string) => {
          const page = expected.get(file)
          const artifact: FinalArtifact = /\.html?$/i.test(file)
            ? { kind: "html" }
            : /\.map$/i.test(file)
              ? { kind: "map" }
              : (discovered.get(file) ?? { kind: "file" })
          const type = /\.css$/i.test(file)
            ? "style"
            : /\.[cm]?js$/i.test(file)
              ? "script"
              : artifact.kind
          const count = (counts.get(type) ?? 0) + 1
          counts.set(type, count)
          const label = page?.label ?? `${type} ${count}`
          const bytes = withOutputAccess(() => readFileSync(file))
          try {
            return { label, findings: new Set(artifactProblems(bytes, page?.artifact ?? artifact)) }
          } catch {
            return { label, findings: new Set(["could not be safely checked"]) }
          }
        }
        // Prerender and image-service working directories are not additional delivery roots.
        for (const [root, optional] of roots) {
          for (const file of regularBuildFiles(root, "output", optional)) {
            const report = seen.get(file) ?? inspect(file)
            seen.set(file, report)
            // A file can have a different delivered path under each overlapping root.
            for (const problem of pathProblems(relative(root, file))) report.findings.add(problem)
          }
        }
        const problems = [...seen.values()].flatMap(({ label, findings }) =>
          [...findings].map((problem) => `${label}: ${problem}`)
        )
        for (const [file, { label }] of expected) {
          if (!seen.has(file)) problems.push(`${label}: is not there`)
        }
        if (problems.length > 0) {
          throw seoError(`SEO in the final build output:\n  ${problems.join("\n  ")}`)
        }
      },
    },
  }
}
