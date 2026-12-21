import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, it } from "node:test"

const root = resolve(import.meta.dirname, "..")
const read = (path: string) => readFileSync(join(root, path), "utf8")
const { morphicReader } = JSON.parse(read("package.json"))

/** Git hooks export GIT_DIR and friends; drop them so commands target the given repository. */
const gitEnv: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))
)

describe("pinned documentation reader (CA-19)", () => {
  it("pins Morphic v0.1.0 by full commit SHA in the manifest", () => {
    assert.match(morphicReader.sha, /^[0-9a-f]{40}$/)
    assert.equal(morphicReader.tag, "v0.1.0")
  })

  it("keeps the manifest as the only source of the SHA used by the workflow", () => {
    const workflow = read(".github/workflows/docs.yml")
    assert.match(workflow, /pnpm docs:setup/)
    assert.match(workflow, /pnpm docs:check/)
    assert.doesNotMatch(workflow, /alfredo-petri\/morphic/)
    assert.doesNotMatch(workflow, /\b[0-9a-f]{40}\b/)
  })

  it("matches the SHA recorded in spec 002", () => {
    assert.ok(read("specs/002-web-astro.md").includes(morphicReader.sha))
  })

  it("refuses a reader checkout at another commit", () => {
    const dir = mkdtempSync(join(tmpdir(), "morphic-"))
    try {
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", dir, ...args], { stdio: "pipe", env: gitEnv })
      git("init", "--quiet")
      writeFileSync(join(dir, "README.md"), "other\n")
      git("add", ".")
      git("-c", "user.email=ci@example.com", "-c", "user.name=CI", "commit", "--quiet", "-m", "x")
      const result = spawnSync("node", [join(root, "scripts/docs-reader.mts"), "check"], {
        env: { ...gitEnv, MORPHIC_DIR: dir },
        encoding: "utf8",
      })
      assert.equal(result.status, 1)
      assert.match(result.stderr, new RegExp(`expected pinned ${morphicReader.sha}`))
      assert.equal(result.stdout, "")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
