// Runs `changeset version` and keeps the root manifest and CHANGELOG as the product release
// record (spec 002, Q10). `--check` only verifies that every @portfolio/* package shares the root
// version, which the documentation MCP reports.
import { execFileSync } from "node:child_process"
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const root = resolve(import.meta.dirname, "..")
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"))

const workspacePackages = () =>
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

const check = () => {
  const { version } = readJson(join(root, "package.json"))
  const mismatched = workspacePackages().filter(({ manifest }) => manifest.version !== version)
  for (const { manifest } of mismatched) {
    console.error(
      `${manifest.name}@${manifest.version} differs from the product version ${version}`
    )
  }
  if (mismatched.length > 0) process.exit(1)
  console.log(`product version ${version} matches ${workspacePackages().length} package(s)`)
}

/** Copies the newest package release section into the root CHANGELOG with its date. */
const syncChangelog = (version: string, packageDir: string) => {
  const packageLog = readFileSync(join(packageDir, "CHANGELOG.md"), "utf8")
  const section = packageLog.split(/^## /m).find((part) => part.startsWith(`${version}\n`))
  if (!section) throw new Error(`No ${version} section in ${packageDir}/CHANGELOG.md`)
  const notes = section
    .slice(version.length)
    .replace(/^### .*$/gm, "")
    .replace(/^- [0-9a-f]{7,}: /gm, "- ")
    .trim()
  const date = new Date().toISOString().slice(0, 10)
  const rootLog = readFileSync(join(root, "CHANGELOG.md"), "utf8")
  const [title, ...rest] = rootLog.split(/\n(?=## )/)
  writeFileSync(
    join(root, "CHANGELOG.md"),
    [title, `## ${version} — ${date}\n\n${notes}\n`, ...rest].join("\n")
  )
}

if (process.argv.includes("--check")) {
  check()
} else {
  execFileSync("pnpm", ["exec", "changeset", "version"], { cwd: root, stdio: "inherit" })
  const [product] = workspacePackages()
  if (!product) throw new Error("No @portfolio/* package found")
  const { version } = product.manifest
  const manifestPath = join(root, "package.json")
  const manifest = readJson(manifestPath)
  writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, version }, null, 2)}\n`)
  syncChangelog(version, product.dir)
  check()
}
