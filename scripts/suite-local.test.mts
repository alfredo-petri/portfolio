import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, it } from "node:test"

import { affectedTests, changedFilesForPush, parsePushRefs } from "./suite-changes.mts"
import { Repository } from "./suite-files.mts"
import type { Project } from "./suite-projects.mts"
import { selectUnits } from "./suite-run.mts"

const git = (root: string, ...args: string[]): string => {
  const { status, stdout, stderr } = spawnSync("git", args, { cwd: root, encoding: "utf8" })
  assert.equal(status, 0, stderr)
  return stdout
}

const write = (root: string, file: string, content: string): void => {
  mkdirSync(dirname(join(root, file)), { recursive: true })
  writeFileSync(join(root, file), content)
}

const commit = (root: string, message: string): string => {
  git(root, "add", "-A")
  git(
    root,
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "--quiet",
    "-m",
    message
  )
  return git(root, "rev-parse", "HEAD").trim()
}

const inGitRepo = (work: (root: string) => void): void => {
  const root = mkdtempSync(join(tmpdir(), "suite-local-"))
  const saved = { ...process.env }
  for (const key of Object.keys(saved))
    if (key.startsWith("GIT_")) Reflect.deleteProperty(process.env, key)
  try {
    git(root, "init", "--quiet", "--initial-branch=main")
    work(root)
  } finally {
    Object.assign(process.env, saved)
    rmSync(root, { recursive: true, force: true })
  }
}

describe("local selection", () => {
  const project = (changes: Partial<Project>): Project => ({
    name: "p",
    runner: "node",
    summary: "",
    include: ["p/*.test.mts"],
    division: { kind: "shards", total: 1 },
    needs: {},
    timeout: 5,
    ...changes,
  })
  const projects = [
    project({
      name: "db",
      runner: "vitest",
      include: ["db/*.test.ts"],
      needs: { postgres: true, docker: true },
    }),
    project({
      name: "e2e",
      runner: "playwright",
      include: ["e2e/*.spec.ts"],
      needs: { docker: true, browsers: true },
    }),
    project({ name: "functional", runner: "vitest", include: ["apps/*.test.ts"] }),
  ]
  const files = new Map<string, string[]>([
    ["db", ["db/a.test.ts", "db/b.test.ts"]],
    ["e2e", ["e2e/x.spec.ts", "e2e/y.spec.ts"]],
    ["functional", ["apps/f.test.ts"]],
  ])

  it("pnpm test:db <file> filters the project instead of opening all of it", () => {
    const units = selectUnits(["db", "db/a.test.ts"], undefined, {}, projects, files)
    assert.deepEqual(
      units.map(({ files: own }) => own),
      [["db/a.test.ts"]]
    )
    assert.deepEqual(
      selectUnits(["db"], undefined, {}, projects, files).map(({ files: own }) => own),
      [["db/a.test.ts", "db/b.test.ts"]]
    )
    assert.throws(
      () => selectUnits(["db", "missing.test.ts"], undefined, {}, projects, files),
      /no file of db matches/
    )
    assert.throws(() => selectUnits(["db", "test.ts"], undefined, {}, projects, files), /ambiguous/)
  })

  it("never broadens a partial E2E selection and keeps whole E2E explicit", () => {
    assert.throws(
      () => selectUnits(["e2e", "e2e/x.spec.ts"], undefined, {}, projects, files),
      /Playwright e2e runs the whole release suite/
    )
    assert.throws(
      () => selectUnits(["e2e/x.spec.ts"], undefined, {}, projects, files),
      /Playwright e2e runs the whole release suite/
    )
    assert.deepEqual(
      selectUnits(["e2e"], undefined, {}, projects, files).map(({ files: own }) => own),
      [["e2e/x.spec.ts", "e2e/y.spec.ts"]]
    )
    assert.deepEqual(
      selectUnits([], undefined, {}, projects, files).map(({ project }) => project),
      ["functional"]
    )
  })

  it("rejects ambiguous file selectors unless they are a directory path", () => {
    assert.throws(() => selectUnits(["test.ts"], undefined, {}, projects, files), /ambiguous/)
    // The repository directory path selects every file under it.
    const dir = "apps/web/src"
    const withDir = new Map<string, string[]>([
      ["functional", [`${dir}/a.test.ts`, `${dir}/b.test.ts`]],
    ])
    const only = [project({ name: "functional", runner: "vitest", include: [`${dir}/*.test.ts`] })]
    assert.deepEqual(
      selectUnits([dir], undefined, {}, only, withDir).map(({ files: own }) => own),
      [[`${dir}/a.test.ts`, `${dir}/b.test.ts`]]
    )
  })
})

describe("pre-push refs and removed dependencies", () => {
  it("tests only what the pushed refs contain, never the worktree or another HEAD", () => {
    inGitRepo((root) => {
      write(root, "base.txt", "base\n")
      write(root, "src/a.ts", "export const a = 1\n")
      const base = commit(root, "base")
      git(root, "branch", "incoming", base)
      git(root, "checkout", "-q", "-b", "feature")
      write(root, "src/a.ts", "export const a = 2\n")
      const feature = commit(root, "feature")
      git(root, "checkout", "-q", "incoming")
      write(root, "src/b.ts", "export const b = 1\n")
      const incoming = commit(root, "incoming")
      git(root, "checkout", "-q", "feature")
      write(root, "src/worktree.ts", "uncommitted\n")
      write(root, "src/untracked.ts", "untracked\n")

      assert.equal(
        changedFilesForPush(
          `refs/heads/feature ${feature} refs/heads/feature ${base}\n`,
          "main",
          root
        ).join("\n"),
        "src/a.ts"
      )
      assert.deepEqual(
        changedFilesForPush(
          `refs/heads/feature ${feature} refs/heads/feature 0000000000000000000000000000000000000000\n`,
          "main",
          root
        ),
        ["src/a.ts"]
      )
      assert.equal(
        changedFilesForPush(
          `refs/heads/feature ${feature} refs/heads/feature ${base}\nrefs/heads/incoming ${incoming} refs/heads/incoming ${base}\n`,
          "main",
          root
        ).join("\n"),
        "src/a.ts\nsrc/b.ts"
      )
      // The ref being pushed differs from HEAD: use the ref's commit, not HEAD or worktree.
      assert.equal(
        changedFilesForPush(
          `refs/heads/incoming ${incoming} refs/heads/incoming ${base}\n`,
          "main",
          root
        ).join("\n"),
        "src/b.ts"
      )
      assert.throws(() => changedFilesForPush("", "main", root), /no refs/)
      assert.deepEqual(parsePushRefs("a b c d\n"), [
        { local: "a", localSha: "b", remote: "c", remoteSha: "d" },
      ])
    })
  })

  it("follows a dependency that was removed from the worktree", () => {
    inGitRepo((root) => {
      write(root, "src/dep.ts", "export const value = 1\n")
      write(root, "src/use.ts", `export { value } from "./dep.ts"`)
      write(root, "src/use.test.ts", `import { value } from "./use.ts"`)
      write(root, "src/text.test.ts", `const path = "src/dep.ts"`)
      write(root, "src/other.test.ts", `export {}`)
      commit(root, "base")
      git(root, "rm", "-q", "src/dep.ts")
      const tests = ["src/use.test.ts", "src/text.test.ts", "src/other.test.ts"]
      assert.ok(!new Repository(root).files.has("src/dep.ts"))
      assert.deepEqual(affectedTests(["src/dep.ts"], tests, root), [
        "src/use.test.ts",
        "src/text.test.ts",
      ])
    })
  })
})
