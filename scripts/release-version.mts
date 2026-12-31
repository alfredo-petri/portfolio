// Runs `changeset version` and keeps the root manifest and CHANGELOG as the product release
// record (spec 002, Q10). `--check` only verifies that every @portfolio/* package shares the root
// version, which the documentation MCP reports.
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { parseFlags } from "./release-descriptor.mts"

const defaultRoot = resolve(import.meta.dirname, "..")
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"))

const workspacePackages = (root: string) =>
  ["apps", "packages"]
    .flatMap((group) => {
      try {
        return readdirSync(join(root, group)).map((name) => join(root, group, name))
      } catch {
        return []
      }
    })
    .map((dir) => ({ dir, manifest: readJson(join(dir, "package.json")) }))
    .filter(({ manifest }) => String(manifest.name).startsWith("@portfolio/"))
    .sort((a, b) => String(a.manifest.name).localeCompare(String(b.manifest.name)))

export const checkProductVersion = (root: string) => {
  const { version } = readJson(join(root, "package.json"))
  const mismatched = workspacePackages(root).filter(({ manifest }) => manifest.version !== version)
  for (const { manifest } of mismatched) {
    console.error(
      `${manifest.name}@${manifest.version} differs from the product version ${version}`
    )
  }
  if (mismatched.length > 0) process.exit(1)
  console.log(`product version ${version} matches ${workspacePackages(root).length} package(s)`)
}

const PLACEHOLDERS = new Set(["No changes in this release.", "Updated dependencies."])

/** Release note bullets for `version` in a package changelog, without headings or placeholders. */
const packageNotes = (packageDir: string, version: string): string[] => {
  const path = join(packageDir, "CHANGELOG.md")
  if (!existsSync(path)) return []
  const log = readFileSync(path, "utf8")
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const section = new RegExp(`(?:^|\\n)## ${escaped}\\r?\\n([\\s\\S]*?)(?=\\n## |$)`).exec(log)
  if (!section?.[1]) return []
  return section[1]
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => line.replace(/^- (?:[0-9a-f]{7,}: )?/, "").trim())
    .filter((line) => line !== "" && !PLACEHOLDERS.has(line))
}

/** Inserts one release section for `version` after the root header, keeping earlier history. */
const syncChangelog = (
  root: string,
  version: string,
  packages: readonly string[],
  date: string
) => {
  const notes = [...new Set(packages.flatMap((dir) => packageNotes(dir, version)))]
  if (notes.length === 0) throw new Error(`No release notes found for ${version}`)
  const rootLog = readFileSync(join(root, "CHANGELOG.md"), "utf8")
  const [preamble = "# Releases\n", ...sections] = rootLog.split(/\n(?=## )/)
  const previous = sections
    .filter((section) => !new RegExp(`^## ${version.replace(/\./g, "\\.")}(?:\\s|$)`).test(section))
    .map((section) => section.trimEnd())
  const release = `## ${version} — ${date}\n\n${notes.map((note) => `- ${note}`).join("\n")}`
  const body = [preamble.trimEnd(), release, ...previous].join("\n\n")
  writeFileSync(join(root, "CHANGELOG.md"), `${body}\n`)
}

export const syncRootRelease = (root: string, date = new Date().toISOString().slice(0, 10)) => {
  const packages = workspacePackages(root)
  if (packages.length === 0) throw new Error("No @portfolio/* package found")
  const versions = new Set(packages.map(({ manifest }) => manifest.version))
  if (versions.size !== 1)
    throw new Error(`Fixed packages have different versions: ${[...versions]}`)
  const version = String(packages[0]?.manifest.version)
  const manifestPath = join(root, "package.json")
  const manifest = readJson(manifestPath)
  writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, version }, null, 2)}\n`)
  syncChangelog(
    root,
    version,
    packages.map(({ dir }) => dir),
    date
  )
  checkProductVersion(root)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  if (parseFlags(process.argv.slice(2), ["--check"]).has("--check")) {
    checkProductVersion(defaultRoot)
  } else {
    execFileSync("pnpm", ["exec", "changeset", "version"], { cwd: defaultRoot, stdio: "inherit" })
    syncRootRelease(defaultRoot)
  }
}
