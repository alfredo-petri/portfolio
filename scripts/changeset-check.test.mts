import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { describe, it } from "node:test"

import { evaluateChanges, parseChangeset, type ChangeInput } from "./changeset-check.mts"

/** Git hooks export GIT_DIR and friends; compute a clean environment for the given repository. */
const isolatedEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")))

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
    assert.match(invalid.reason, /invalid change|huge/i)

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

  const INVALID_CHANGESETS = {
    "unknown package": '---\n"@portfolio/ghost": minor\n---\n\nGhost note.\n',
    "empty bump": '---\n"@portfolio/web": none\n---\n\nNo bump.\n',
    "invalid bump": '---\n"@portfolio/web": huge\n---\n\nHuge bump.\n',
    "unquoted key": "---\n@portfolio/web: minor\n---\n\nUnquoted key.\n",
    "unbalanced quote": '---\n"@portfolio/web: minor\n---\n\nUnbalanced quote.\n',
    duplicate: '---\n"@portfolio/web": minor\n"@portfolio/web": patch\n---\n\nDuplicate.\n',
    malformed: '---\n"@portfolio/web" minor\n---\n\nMalformed.\n',
    "valid entry plus invalid secondary":
      '---\n"@portfolio/web": minor\n"@portfolio/api": huge\n---\n\nMixed.\n',
  } as const

  for (const [name, content] of Object.entries(INVALID_CHANGESETS)) {
    it(`rejects ${name} changeset even when only documentation changed`, () => {
      const changeset = parseChangeset(".changeset/bad.md", content)
      const result = evaluateChanges(
        input({
          files: [...modified("README.md"), { path: ".changeset/bad.md", status: "A" }],
          addedChangesets: [changeset],
          workspacePackages: ["@portfolio/web", "@portfolio/api"],
        })
      )
      assert.equal(result.ok, false, `${name} was accepted`)
    })

    it(`rejects ${name} when an existing changeset was modified in a code change`, () => {
      const changeset = parseChangeset(".changeset/existing.md", content)
      const result = evaluateChanges(
        input({
          files: [...modified("README.md", "apps/web/src/x.ts", ".changeset/existing.md")],
          addedChangesets: [changeset],
          workspacePackages: ["@portfolio/web", "@portfolio/api"],
        })
      )
      assert.equal(result.ok, false, `${name} was accepted`)
    })
  }

  it("accepts documentation-only changes that carry a valid changeset", () => {
    const valid = parseChangeset(
      ".changeset/note.md",
      '---\n"@portfolio/web": patch\n---\n\nDocumented behaviour.\n'
    )
    const result = evaluateChanges(
      input({
        files: [...modified("README.md"), { path: ".changeset/note.md", status: "A" }],
        addedChangesets: [valid],
      })
    )
    assert.equal(result.ok, true, result.reason)
  })

  it("accepts a code change that modifies an existing changeset to a valid entry", () => {
    const valid = parseChangeset(
      ".changeset/existing.md",
      '---\n"@portfolio/web": minor\n---\n\nUpdated note.\n'
    )
    const result = evaluateChanges(
      input({
        files: modified("apps/web/src/x.ts", ".changeset/existing.md"),
        addedChangesets: [valid],
      })
    )
    assert.equal(result.ok, true, result.reason)
  })

  it("accepts single-quoted keys and rejects unquoted keys like Changesets", () => {
    const single = parseChangeset(
      ".changeset/single.md",
      "---\n'@portfolio/web': patch\n---\n\nSingle quoted.\n"
    )
    const accepted = evaluateChanges(
      input({ files: modified("apps/web/src/x.ts"), addedChangesets: [single] })
    )
    assert.equal(accepted.ok, true, accepted.reason)

    const unquoted = parseChangeset(
      ".changeset/unquoted.md",
      "---\n@portfolio/web: patch\n---\n\nUnquoted.\n"
    )
    assert.notEqual(unquoted.malformed.length, 0)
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
        env: isolatedEnv(),
        encoding: "utf8",
      }).trim()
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
      spawnSync("node", [script, "--base", against], {
        cwd: dir,
        encoding: "utf8",
        env: isolatedEnv(),
      })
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

  it("rejects invalid additions and modifications in docs-only changes on real history", () => {
    const { dir, write, commit, check, base, git } = repo()
    try {
      write("README.md", "Updated documentation.\n")
      write(".changeset/bad.md", '---\n"@portfolio/ghost": minor\n---\n\nGhost.\n')
      commit()
      const added = check(base)
      assert.equal(added.status, 1)
      assert.match(added.stderr, /@portfolio\/ghost/)

      // Existing changeset modified in place, with documentation only.
      write(".changeset/bad.md", '---\n"@portfolio/web": minor\n---\n\nGood.\n')
      commit()
      write(".changeset/bad.md", "---\n@portfolio/web: minor\n---\n\nUnquoted key.\n")
      commit()
      const modified = check(base)
      assert.equal(modified.status, 1)
      assert.match(modified.stderr, /malformed|frontmatter|quote|YAML/i)

      // Renamed changeset carrying invalid content.
      git("mv", ".changeset/web.md", ".changeset/renamed.md")
      write(".changeset/renamed.md", '---\n"@portfolio/web: minor\n---\n\nBroken quote.\n')
      write(".changeset/bad.md", '---\n"@portfolio/web": minor\n---\n\nGood.\n')
      commit()
      const renamed = check(base)
      assert.equal(renamed.status, 1)
      write(".changeset/renamed.md", '---\n"@portfolio/web": minor\n---\n\nValid note.\n')
      commit()
      const valid = check(base)
      assert.equal(valid.status, 0, valid.stderr)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("keeps fixtures isolated when the parent checkout exports GIT_DIR and GIT_WORK_TREE", () => {
    const checkout = realpathSync(resolve(import.meta.dirname, ".."))
    const gitAt = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-C", cwd, ...args], {
        encoding: "utf8",
        env: isolatedEnv(),
      }).trim()
    const headBefore = gitAt(checkout, "rev-parse", "HEAD")
    const saved = {
      GIT_DIR: process.env.GIT_DIR,
      GIT_WORK_TREE: process.env.GIT_WORK_TREE,
    }
    process.env.GIT_DIR = join(checkout, ".git")
    process.env.GIT_WORK_TREE = checkout
    try {
      const { dir, write, commit, check, base, git } = repo()
      try {
        assert.equal(realpathSync(git("rev-parse", "--show-toplevel")), realpathSync(dir))
        write("apps/web/src/x.ts", "export const x = 1\n")
        commit()
        const result = check(base)
        assert.equal(result.status, 1)
        assert.match(result.stderr, /apps\/web\/src\/x\.ts/)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) Reflect.deleteProperty(process.env, key)
        else process.env[key] = value
      }
    }
    assert.equal(gitAt(checkout, "rev-parse", "HEAD"), headBefore)
  })

  it("runs this validation from the product CI workflow on pull requests", () => {
    const workflow = readFileSync(
      resolve(import.meta.dirname, "../.github/workflows/ci.yml"),
      "utf8"
    )
    assert.match(
      workflow,
      /if: github\.event_name == 'pull_request'\s*\n\s*run: pnpm changeset:check origin\/\$\{\{ github\.base_ref \}\}/
    )
    const manifest = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "../package.json"), "utf8")
    ) as { scripts: Record<string, string> }
    assert.match(manifest.scripts["changeset:check"] ?? "", /changeset-check\.mts --base/)
  })
})

describe("parser parity with the real Changesets CLI", () => {
  const cli = resolve(import.meta.dirname, "../node_modules/@changesets/cli/bin.js")
  const realCliAccepts = (content: string) => {
    const dir = mkdtempSync(join(tmpdir(), "changeset-parity-"))
    try {
      const write = (path: string, body: string) => {
        mkdirSync(dirname(join(dir, path)), { recursive: true })
        writeFileSync(join(dir, path), body)
      }
      write("package.json", JSON.stringify({ name: "portfolio", version: "0.2.0", private: true }))
      write("pnpm-workspace.yaml", "packages:\n  - apps/*\n")
      write(
        "apps/web/package.json",
        JSON.stringify({ name: "@portfolio/web", version: "0.2.0", private: true })
      )
      write(
        ".changeset/config.json",
        JSON.stringify({
          baseBranch: "main",
          access: "restricted",
          privatePackages: { version: true, tag: false },
          changelog: "@changesets/cli/changelog",
          commit: false,
        })
      )
      write(".changeset/case.md", content)
      const run = spawnSync(process.execPath, [cli, "version"], {
        cwd: dir,
        encoding: "utf8",
        env: isolatedEnv(),
      })
      return run.status === 0
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const acceptedByPolicy = (content: string) =>
    evaluateChanges({
      files: [{ path: ".changeset/case.md", status: "A" }],
      addedChangesets: [parseChangeset(".changeset/case.md", content)],
      versionOnlyManifests: [],
      workspacePackages: ["@portfolio/web"],
    }).ok

  const cases: ReadonlyArray<readonly [string, string, boolean]> = [
    ["double-quoted key", '---\n"@portfolio/web": minor\n---\n\nNote.\n', true],
    ["single-quoted key", "---\n'@portfolio/web': patch\n---\n\nNote.\n", true],
    ["unquoted key", "---\n@portfolio/web: minor\n---\n\nNote.\n", false],
    ["unbalanced quote", '---\n"@portfolio/web: minor\n---\n\nNote.\n', false],
    [
      "duplicate key",
      '---\n"@portfolio/web": minor\n"@portfolio/web": patch\n---\n\nNote.\n',
      false,
    ],
    ["malformed line", '---\n"@portfolio/web" minor\n---\n\nNote.\n', false],
  ]
  for (const [name, content, expected] of cases) {
    it(`${name} matches the CLI (${expected ? "accept" : "reject"})`, () => {
      assert.equal(realCliAccepts(content), expected)
      assert.equal(acceptedByPolicy(content), expected)
    })
  }
})
