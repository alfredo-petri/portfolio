import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { describe, it } from "node:test"

import { evaluateChanges, parseChangeset, type ChangeInput } from "./changeset-check.mts"

/** Git hooks export GIT_DIR and friends; drop them so commands target the given repository. */
const gitEnv: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))
)

const NOTE = '---\n"@portfolio/web": patch\n---\n\nFix the language switcher label.\n'
const EMPTY = "---\n---\n"

const input = (overrides: Partial<ChangeInput>): ChangeInput => ({
  files: [],
  addedChangesets: [],
  versionOnlyManifests: [],
  workspacePackages: ["@portfolio/web"],
  ...overrides,
})

const modified = (...paths: string[]) => paths.map((path) => ({ path, status: "M" as const }))

describe("changeset policy (CA-18)", () => {
  it("accepts documentation-only changes at the root", () => {
    const result = evaluateChanges(
      input({
        files: modified(
          "README.md",
          "aicontext/testes.md",
          "specs/002-web-astro.md",
          "docs/mcp.md"
        ),
      })
    )
    assert.equal(result.ok, true, result.reason)
  })

  it("accepts documentation-only changes inside a package", () => {
    assert.equal(evaluateChanges(input({ files: modified("apps/web/README.md") })).ok, true)
  })

  it("rejects root implementation without a changeset", () => {
    const result = evaluateChanges(input({ files: modified("scripts/docs-reader.mts") }))
    assert.equal(result.ok, false)
    assert.match(result.reason, /scripts\/docs-reader\.mts/)
  })

  it("rejects web implementation without a changeset", () => {
    assert.equal(
      evaluateChanges(input({ files: modified("apps/web/src/i18n/routes.ts") })).ok,
      false
    )
  })

  it("rejects an empty changeset", () => {
    const result = evaluateChanges(
      input({
        files: [
          ...modified("scripts/docs-reader.mts"),
          { path: ".changeset/empty.md", status: "A" },
        ],
        addedChangesets: [parseChangeset(".changeset/empty.md", EMPTY)],
      })
    )
    assert.equal(result.ok, false)
    assert.match(result.reason, /empty/i)
  })

  it("rejects a bump without a release note", () => {
    const changeset = parseChangeset(".changeset/silent.md", '---\n"@portfolio/web": minor\n---\n')
    const result = evaluateChanges(
      input({ files: modified("apps/web/src/x.ts"), addedChangesets: [changeset] })
    )
    assert.equal(result.ok, false)
  })

  it("rejects a changeset for a package outside the product", () => {
    const changeset = parseChangeset(".changeset/x.md", '---\n"left-pad": patch\n---\n\nNote.\n')
    const result = evaluateChanges(
      input({ files: modified("apps/web/src/x.ts"), addedChangesets: [changeset] })
    )
    assert.equal(result.ok, false)
  })

  it("accepts root or web implementation with a note and an effective bump", () => {
    for (const path of [
      "scripts/docs-reader.mts",
      "apps/web/src/x.ts",
      ".github/workflows/ci.yml",
    ]) {
      const result = evaluateChanges(
        input({
          files: [...modified(path), { path: ".changeset/note.md", status: "A" }],
          addedChangesets: [parseChangeset(".changeset/note.md", NOTE)],
        })
      )
      assert.equal(result.ok, true, `${path}: ${result.reason}`)
    }
  })

  it("rejects a changeset naming a package that does not exist in the workspace", () => {
    const changeset = parseChangeset(
      ".changeset/ghost.md",
      '---\n"@portfolio/ghost": minor\n---\n\nGhost note.\n'
    )
    const result = evaluateChanges(
      input({ files: modified("apps/web/src/x.ts"), addedChangesets: [changeset] })
    )
    assert.equal(result.ok, false)
    assert.match(result.reason, /@portfolio\/ghost/)
  })

  it("validates every entry, not only one of them", () => {
    const twoPackages = {
      workspacePackages: ["@portfolio/web", "@portfolio/api"],
      files: modified("apps/web/src/x.ts"),
    }
    const invalidSecondary = parseChangeset(
      ".changeset/mixed.md",
      '---\n"@portfolio/web": minor\n"@portfolio/api": huge\n---\n\nMixed note.\n'
    )
    const invalid = evaluateChanges(input({ ...twoPackages, addedChangesets: [invalidSecondary] }))
    assert.equal(invalid.ok, false)
    assert.match(invalid.reason, /huge/)

    const malformedSecondary = parseChangeset(
      ".changeset/broken.md",
      '---\n"@portfolio/web": minor\n"@portfolio/api" minor\n---\n\nBroken note.\n'
    )
    assert.equal(
      evaluateChanges(input({ ...twoPackages, addedChangesets: [malformedSecondary] })).ok,
      false
    )

    const duplicate = parseChangeset(
      ".changeset/duplicate.md",
      '---\n"@portfolio/web": minor\n"@portfolio/web": patch\n---\n\nDuplicate note.\n'
    )
    assert.equal(evaluateChanges(input({ ...twoPackages, addedChangesets: [duplicate] })).ok, false)

    const valid = parseChangeset(
      ".changeset/valid.md",
      '---\n"@portfolio/web": minor\n"@portfolio/api": patch\n---\n\nValid note.\n'
    )
    const accepted = evaluateChanges(input({ ...twoPackages, addedChangesets: [valid] }))
    assert.equal(accepted.ok, true, accepted.reason)
  })

  it("rejects any entry without an effective bump", () => {
    const changeset = parseChangeset(
      ".changeset/no-bump.md",
      '---\n"@portfolio/web": none\n---\n\nNo bump note.\n'
    )
    const result = evaluateChanges(
      input({ files: modified("apps/web/src/x.ts"), addedChangesets: [changeset] })
    )
    assert.equal(result.ok, false)
  })

  const release = (): ChangeInput =>
    input({
      files: [
        { path: ".changeset/web-astro.md", status: "D" },
        ...modified("CHANGELOG.md", "package.json", "apps/web/package.json"),
        { path: "apps/web/CHANGELOG.md", status: "A" },
      ],
      versionOnlyManifests: ["package.json", "apps/web/package.json"],
    })

  it("accepts a version pull request that only consumes changesets", () => {
    const result = evaluateChanges(release())
    assert.equal(result.ok, true, result.reason)
  })

  it("rejects a version pull request mixed with unrelated code and no note", () => {
    const mixed = release()
    const result = evaluateChanges({
      ...mixed,
      files: [...mixed.files, ...modified("apps/web/src/x.ts")],
    })
    assert.equal(result.ok, false)
    assert.match(result.reason, /apps\/web\/src\/x\.ts/)
  })

  it("rejects a version pull request that changes more than the version in a manifest", () => {
    const result = evaluateChanges({ ...release(), versionOnlyManifests: ["package.json"] })
    assert.equal(result.ok, false)
  })
})

describe("changeset-check CLI on a real Git history", () => {
  const script = resolve(import.meta.dirname, "changeset-check.mts")
  const repo = () => {
    const dir = mkdtempSync(join(tmpdir(), "changeset-check-"))
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", dir, ...args], {
        stdio: "pipe",
        env: gitEnv,
        encoding: "utf8",
      })
    const write = (path: string, content: string) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      writeFileSync(join(dir, path), content)
    }
    git("init", "--quiet", "--initial-branch=main")
    git("config", "user.email", "ci@example.com")
    git("config", "user.name", "CI")
    write("package.json", '{\n  "name": "portfolio",\n  "version": "0.2.0"\n}\n')
    write("apps/web/package.json", '{\n  "name": "@portfolio/web",\n  "version": "0.2.0"\n}\n')
    write("CHANGELOG.md", "# Releases\n")
    write(".changeset/web.md", NOTE)
    git("add", ".")
    git("commit", "--quiet", "-m", "base")
    const base = git("rev-parse", "HEAD").trim()
    const commit = () => {
      git("add", "-A")
      git("commit", "--quiet", "-m", "change")
    }
    const check = (against = "main~1") =>
      spawnSync("node", [script, "--base", against], { cwd: dir, encoding: "utf8", env: gitEnv })
    return { dir, write, git, commit, check, base }
  }

  it("accepts a real version commit and rejects one carrying extra code", () => {
    const { dir, write, git, commit, check } = repo()
    try {
      git("rm", "--quiet", ".changeset/web.md")
      write("package.json", '{\n  "name": "portfolio",\n  "version": "0.2.1"\n}\n')
      write("apps/web/package.json", '{\n  "name": "@portfolio/web",\n  "version": "0.2.1"\n}\n')
      write("apps/web/CHANGELOG.md", "# @portfolio/web\n\n## 0.2.1\n")
      commit()
      assert.equal(check().status, 0, check().stderr)

      write("apps/web/src/x.ts", "export const x = 1\n")
      git("add", "-A")
      git("commit", "--quiet", "--amend", "--no-edit")
      const rejected = check()
      assert.equal(rejected.status, 1)
      assert.match(rejected.stderr, /apps\/web\/src\/x\.ts/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("rejects unknown packages and malformed entries in real history", () => {
    const { dir, write, commit, check, base } = repo()
    try {
      write("scripts/tool.mts", "export {}\n")
      write(".changeset/ghost.md", '---\n"@portfolio/ghost": minor\n---\n\nGhost note.\n')
      commit()
      const ghost = check(base)
      assert.equal(ghost.status, 1)
      assert.match(ghost.stderr, /@portfolio\/ghost/)

      write(
        ".changeset/ghost.md",
        '---\n"@portfolio/web": minor\n"@portfolio/ghost": patch\n---\n\nMixed note.\n'
      )
      commit()
      const mixed = check(base)
      assert.equal(mixed.status, 1)
      assert.match(mixed.stderr, /@portfolio\/ghost/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reads a changeset added on the branch", () => {
    const { dir, write, commit, check } = repo()
    try {
      write("scripts/tool.mts", "export {}\n")
      write(".changeset/tool.md", NOTE)
      commit()
      assert.equal(check().status, 0, check().stderr)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
