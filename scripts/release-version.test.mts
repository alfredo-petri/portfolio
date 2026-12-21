import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { describe, it } from "node:test"

import { checkProductVersion, syncRootRelease } from "./release-version.mts"

const changesetBin = resolve(import.meta.dirname, "../node_modules/@changesets/cli/bin.js")
const DATE = "2026-12-21"
const OLD_ROOT_LOG = "# Releases\n\n## 0.2.0 — Unreleased\n\n- Old product note.\n"

interface PackageFixture {
  readonly dir: string
  readonly name: string
}

const FIXED_PACKAGES: readonly PackageFixture[] = [
  { dir: "packages/beta", name: "@portfolio/beta" },
  { dir: "apps/web", name: "@portfolio/web" },
]

/** Isolated pnpm workspace using the repository's Changesets configuration shape. */
const createFixture = (changesets: Readonly<Record<string, string>>) => {
  const root = mkdtempSync(join(tmpdir(), "release-version-"))
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  write("package.json", JSON.stringify({ name: "portfolio", version: "0.2.0", private: true }))
  write("pnpm-workspace.yaml", "packages:\n  - apps/*\n  - packages/*\n")
  write(
    ".changeset/config.json",
    JSON.stringify({
      $schema: "https://unpkg.com/@changesets/config@4.1.0/schema.json",
      baseBranch: "main",
      access: "restricted",
      fixed: [["@portfolio/*"]],
      privatePackages: { version: true, tag: false },
      changelog: "@changesets/cli/changelog",
      commit: false,
    })
  )
  write("CHANGELOG.md", OLD_ROOT_LOG)
  for (const { dir, name } of FIXED_PACKAGES) {
    write(join(dir, "package.json"), JSON.stringify({ name, version: "0.2.0", private: true }))
    write(join(dir, "CHANGELOG.md"), `# ${name}\n\n## 0.2.0\n\n- Old note for ${name}.\n`)
  }
  for (const [file, content] of Object.entries(changesets)) write(`.changeset/${file}`, content)
  return {
    root,
    read: (path: string) => readFileSync(join(root, path), "utf8"),
    manifest: (path: string) =>
      JSON.parse(readFileSync(join(root, path), "utf8")) as { version: string },
    version: () => {
      execFileSync(process.execPath, [changesetBin, "version"], { cwd: root, stdio: "pipe" })
      syncRootRelease(root, DATE)
    },
  }
}

const changeset = (entries: Record<string, string>, note: string) =>
  `---\n${Object.entries(entries)
    .map(([name, bump]) => `"${name}": ${bump}`)
    .join("\n")}\n---\n\n${note}\n`

const occurrences = (text: string, needle: string) => text.split(needle).length - 1

describe("release-version on a fixed group (CA-18, Q10)", () => {
  it("merges every package note deterministically without duplicates or placeholders", () => {
    const fixture = createFixture({
      "web.md": changeset({ "@portfolio/web": "minor" }, "Web note."),
      "beta.md": changeset({ "@portfolio/beta": "minor" }, "Beta note."),
      "shared.md": changeset(
        { "@portfolio/web": "minor", "@portfolio/beta": "minor" },
        "Shared note."
      ),
    })
    try {
      fixture.version()

      for (const path of ["package.json", "apps/web/package.json", "packages/beta/package.json"]) {
        assert.equal(fixture.manifest(path).version, "0.3.0", path)
      }
      assert.doesNotThrow(() => checkProductVersion(fixture.root))

      const rootLog = fixture.read("CHANGELOG.md")
      assert.ok(rootLog.startsWith(`# Releases\n\n## 0.3.0 — ${DATE}\n`), rootLog)
      assert.ok(rootLog.includes("## 0.2.0 — Unreleased\n\n- Old product note.\n"), rootLog)
      assert.equal(occurrences(rootLog, "Beta note."), 1, rootLog)
      assert.equal(occurrences(rootLog, "Shared note."), 1, rootLog)
      assert.equal(occurrences(rootLog, "Web note."), 1, rootLog)
      const order = ["Beta note.", "Shared note.", "Web note."].map((note) => rootLog.indexOf(note))
      assert.deepEqual(
        [...order].sort((a, b) => a - b),
        order,
        rootLog
      )
      assert.doesNotMatch(rootLog, /^### /m)
      assert.doesNotMatch(rootLog, /Old note for @portfolio/)
      assert.doesNotMatch(rootLog, /No changes in this release/)
      assert.equal(occurrences(rootLog, "## 0.3.0"), 1)

      // Repeating the sync keeps one section and the preserved history.
      syncRootRelease(fixture.root, DATE)
      assert.equal(occurrences(fixture.read("CHANGELOG.md"), "## 0.3.0"), 1)
      assert.equal(occurrences(fixture.read("CHANGELOG.md"), "Shared note."), 1)
    } finally {
      rmSync(fixture.root, { recursive: true, force: true })
    }
  })

  it("accepts a fixed package without notes and skips generated placeholders", () => {
    const fixture = createFixture({
      "web.md": changeset({ "@portfolio/web": "minor" }, "Web only note."),
    })
    try {
      fixture.version()

      for (const path of ["package.json", "apps/web/package.json", "packages/beta/package.json"]) {
        assert.equal(fixture.manifest(path).version, "0.3.0", path)
      }
      const rootLog = fixture.read("CHANGELOG.md")
      assert.equal(occurrences(rootLog, "Web only note."), 1, rootLog)
      assert.doesNotMatch(rootLog, /No changes in this release/)
      assert.doesNotMatch(rootLog, /^### /m)
      assert.ok(rootLog.includes("## 0.2.0 — Unreleased"))
    } finally {
      rmSync(fixture.root, { recursive: true, force: true })
    }
  })
})
