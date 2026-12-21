// Enforces the changeset policy of the release guide (spec 002, CA-18) for the whole repository,
// including root tooling that `changeset status` does not track. The decision depends only on the
// diff against the base branch, never on the branch name.
// Usage: node scripts/changeset-check.mts --base origin/main
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

export interface ChangedFile {
  readonly path: string
  readonly status: "A" | "M" | "D"
}

export interface Changeset {
  readonly path: string
  readonly releases: Readonly<Record<string, string>>
  readonly summary: string
}

export interface ChangeInput {
  readonly files: readonly ChangedFile[]
  readonly addedChangesets: readonly Changeset[]
  /** Modified package.json files whose only difference is the `version` field. */
  readonly versionOnlyManifests: readonly string[]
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

export const parseChangeset = (path: string, content: string): Changeset => {
  const match = /^---\r?\n([\s\S]*?)\r?\n?---\r?\n?([\s\S]*)$/.exec(content)
  const releases: Record<string, string> = {}
  for (const line of (match?.[1] ?? "").split(/\r?\n/)) {
    const entry = /^\s*["']?([^"':]+)["']?\s*:\s*(\w+)\s*$/.exec(line)
    if (entry?.[1] && entry[2]) releases[entry[1]] = entry[2]
  }
  return { path, releases, summary: (match?.[2] ?? "").trim() }
}

const describeInvalid = ({ path, releases, summary }: Changeset): string | undefined => {
  const entries = Object.entries(releases)
  if (entries.length === 0) return `${path} is empty: it names no package`
  const foreign = entries.filter(([name]) => !PRODUCT_PACKAGE.test(name)).map(([name]) => name)
  if (foreign.length > 0) return `${path} names packages outside the product: ${foreign.join(", ")}`
  if (!entries.some(([, bump]) => EFFECTIVE_BUMPS.has(bump)))
    return `${path} has no effective bump (patch, minor or major)`
  if (summary === "") return `${path} has no release note`
  return undefined
}

export const evaluateChanges = ({
  files,
  addedChangesets,
  versionOnlyManifests,
}: ChangeInput): Verdict => {
  const versionOnly = new Set(versionOnlyManifests)
  const consumed = files.filter(({ path, status }) => isChangeset(path) && status === "D")
  const isReleaseArtifact = (path: string) =>
    isChangelog(path) || (isManifest(path) && versionOnly.has(path))
  const implementation = files
    .map(({ path }) => path)
    .filter((path) => !isDocumentation(path) && !isChangeset(path))

  if (implementation.length === 0) return { ok: true, reason: "documentation only" }

  const isVersionRelease = consumed.length > 0 && versionOnlyManifests.length > 0
  const unexplained = isVersionRelease
    ? implementation.filter((path) => !isReleaseArtifact(path))
    : implementation

  if (unexplained.length === 0) {
    return { ok: true, reason: `version release consuming ${consumed.length} changeset(s)` }
  }

  const problems = addedChangesets.map(describeInvalid).filter((problem) => problem !== undefined)
  const valid = addedChangesets.length - problems.length
  if (valid > 0 && problems.length === 0) {
    return { ok: true, reason: `${valid} changeset(s) describe the change` }
  }
  const detail = problems.length > 0 ? problems.join("; ") : "no changeset was added"
  return {
    ok: false,
    reason: `implementation changes need a changeset with a note (${detail}): ${unexplained.join(", ")}`,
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
  return { files, addedChangesets, versionOnlyManifests }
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
