// Enforces the changeset policy of the release guide (spec 002, CA-18) for the whole repository,
// including root tooling that `changeset status` does not track. The decision depends only on the
// diff against the base branch, never on the branch name.
// Usage: node scripts/changeset-check.mts --base origin/main
import { parseChangesetFile } from "@changesets/parse"
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

export interface ChangedFile {
  readonly path: string
  readonly status: "A" | "M" | "D"
}

export interface Changeset {
  readonly path: string
  readonly releases: Readonly<Record<string, string>>
  readonly summary: string
  /** Front matter lines that could not be parsed, including duplicate packages. */
  readonly malformed: readonly string[]
}

export interface ChangeInput {
  readonly files: readonly ChangedFile[]
  readonly addedChangesets: readonly Changeset[]
  /** Modified package.json files whose only difference is the `version` field. */
  readonly versionOnlyManifests: readonly string[]
  /** Real `@portfolio/*` package names in the workspace. */
  readonly workspacePackages: readonly string[]
}

export interface Verdict {
  readonly ok: boolean
  readonly reason: string
}

const PRODUCT_PACKAGE = /^@portfolio\//
const EFFECTIVE_BUMPS = new Set(["patch", "minor", "major"])

const isChangeset = (path: string) =>
  path.startsWith(".changeset/") && path.endsWith(".md") && path !== ".changeset/README.md"
const isChangelog = (path: string) => path === "CHANGELOG.md" || path.endsWith("/CHANGELOG.md")
const isManifest = (path: string) => path === "package.json" || path.endsWith("/package.json")
/** Editorial documentation: Markdown that is neither a changeset nor generated release notes. */
const isDocumentation = (path: string) =>
  path.endsWith(".md") && !isChangeset(path) && !isChangelog(path)

/**
 * Parses with the same package Changesets uses, so syntax accepted or rejected here matches the
 * release CLI (quoted scoped keys, unique keys, valid bump names). A parse error is reported as a
 * malformed changeset instead of throwing.
 */
export const parseChangeset = (path: string, content: string): Changeset => {
  try {
    const parsed = parseChangesetFile(content)
    const releases: Record<string, string> = {}
    for (const { name, type } of parsed.releases) releases[name] = type
    return { path, releases, summary: parsed.summary, malformed: [] }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const detail =
      message
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line !== "") ?? "invalid changeset"
    return { path, releases: {}, summary: content.trim(), malformed: [detail] }
  }
}

const describeInvalid = (
  { path, releases, summary, malformed }: Changeset,
  workspacePackages: readonly string[]
): string | undefined => {
  if (malformed.length > 0) return `${path} has malformed entries: ${malformed.join("; ")}`
  const entries = Object.entries(releases)
  if (entries.length === 0) return `${path} is empty: it names no package`
  const unknown = entries
    .filter(([name]) => !workspacePackages.includes(name))
    .map(([name]) => name)
  if (unknown.length > 0)
    return `${path} names packages that are not in the workspace: ${unknown.join(", ")}`
  const invalidBumps = entries
    .filter(([, bump]) => !EFFECTIVE_BUMPS.has(bump))
    .map(([name, bump]) => `${name}: ${bump}`)
  if (invalidBumps.length > 0)
    return `${path} has entries without an effective bump (patch, minor or major): ${invalidBumps.join(", ")}`
  if (summary === "") return `${path} has no release note`
  return undefined
}

export const evaluateChanges = ({
  files,
  addedChangesets,
  versionOnlyManifests,
  workspacePackages,
}: ChangeInput): Verdict => {
  const versionOnly = new Set(versionOnlyManifests)
  const consumed = files.filter(({ path, status }) => isChangeset(path) && status === "D")
  const isReleaseArtifact = (path: string) =>
    isChangelog(path) || (isManifest(path) && versionOnly.has(path))
  const implementation = files
    .map(({ path }) => path)
    .filter((path) => !isDocumentation(path) && !isChangeset(path))

  const problems = addedChangesets
    .map((changeset) => describeInvalid(changeset, workspacePackages))
    .filter((problem) => problem !== undefined)

  if (problems.length > 0) {
    return { ok: false, reason: `invalid changeset(s): ${problems.join("; ")}` }
  }

  if (implementation.length === 0) return { ok: true, reason: "documentation only" }

  const isVersionRelease = consumed.length > 0 && versionOnlyManifests.length > 0
  const unexplained = isVersionRelease
    ? implementation.filter((path) => !isReleaseArtifact(path))
    : implementation

  if (unexplained.length === 0) {
    return { ok: true, reason: `version release consuming ${consumed.length} changeset(s)` }
  }

  if (addedChangesets.length === 0) {
    return {
      ok: false,
      reason: `implementation changes need a changeset with a note (no changeset was added): ${unexplained.join(", ")}`,
    }
  }
  return {
    ok: true,
    reason: `${addedChangesets.length} changeset(s) describe the change`,
  }
}

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" })

/** True when the manifests differ, and only in their `version` field. */
const onlyVersionChanged = (before: string, after: string) => {
  const parse = (json: string): Record<string, unknown> => JSON.parse(json)
  const [old, current] = [parse(before), parse(after)]
  const rest = (manifest: Record<string, unknown>) =>
    JSON.stringify(Object.entries(manifest).filter(([key]) => key !== "version"))
  return old.version !== current.version && rest(old) === rest(current)
}

/** Discovers the real `@portfolio/*` packages from `apps/*` and `packages/*`, sorted by name. */
export const listWorkspacePackages = (root = process.cwd()): string[] =>
  ["apps", "packages"]
    .flatMap((group) => {
      const dir = join(root, group)
      if (!existsSync(dir)) return []
      return readdirSync(dir)
        .map((name) => join(dir, name, "package.json"))
        .filter((manifest) => existsSync(manifest))
        .map((manifest) => JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown })
    })
    .map(({ name }) => name)
    .filter((name): name is string => typeof name === "string" && PRODUCT_PACKAGE.test(name))
    .sort()

export const collectChanges = (base: string): ChangeInput => {
  const files = git("diff", "--name-status", "--no-renames", `${base}...HEAD`)
    .split("\n")
    .filter(Boolean)
    .map((line): ChangedFile => {
      const [code = "M", path = ""] = line.split("\t")
      return { path, status: code === "A" || code === "D" ? code : "M" }
    })
  const addedChangesets = files
    .filter(({ path, status }) => isChangeset(path) && status !== "D")
    .map(({ path }) => parseChangeset(path, readFileSync(path, "utf8")))
  const mergeBase = git("merge-base", base, "HEAD").trim()
  const versionOnlyManifests = files
    .filter(({ path, status }) => isManifest(path) && status === "M")
    .filter(({ path }) =>
      onlyVersionChanged(git("show", `${mergeBase}:${path}`), readFileSync(path, "utf8"))
    )
    .map(({ path }) => path)
  return {
    files,
    addedChangesets,
    versionOnlyManifests,
    workspacePackages: listWorkspacePackages(process.cwd()),
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const baseIndex = process.argv.indexOf("--base")
  const base = baseIndex >= 0 ? process.argv[baseIndex + 1] : undefined
  if (!base) {
    console.error("Usage: node scripts/changeset-check.mts --base <ref>")
    process.exit(2)
  }
  const verdict = evaluateChanges(collectChanges(base))
  if (verdict.ok) {
    console.log(`changeset policy: ${verdict.reason}`)
  } else {
    console.error(`changeset policy: ${verdict.reason}`)
    process.exit(1)
  }
}
