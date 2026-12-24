import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, it } from "node:test"

const root = resolve(import.meta.dirname, "..")
const read = (path: string) => readFileSync(join(root, path), "utf8")
const { morpheusReader } = JSON.parse(read("package.json"))

/** Git hooks export GIT_DIR and friends; drop them so commands target the given repository. */
const gitEnv: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))
)

/** The former library name, assembled so this guard does not match its own source. */
const LEGACY_NAME = ["mor", "phic"].join("")
const legacyName = new RegExp(LEGACY_NAME, "i")

/** Historical records keep the names used by the releases they document. */
const HISTORICAL_FILES = new Set([
  "CHANGELOG.md",
  "aicontext/decisoes.md",
  "specs/001-foundation.md",
  "specs/002-web-astro.md",
  "specs/003-api-worker.md",
])

/** Release notes up to 0.3.0 describe the former library; later text in the manual is current. */
const historicalReleaseNotes = (text: string) =>
  text
    .split(/\n(?=## )/)
    .filter((block) => !/^## 0\.[23]\.0\b/.test(block))
    .join("\n")

const currentFiles = (directory = root) =>
  execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: directory,
    encoding: "utf8",
    env: gitEnv,
  })
    .split("\0")
    .filter((path) => path !== "" && existsSync(join(directory, path)))

describe("pinned documentation reader (CA-19)", () => {
  it("pins Morpheus v0.6.0 by commit SHA in the manifest", () => {
    assert.match(morpheusReader.sha, /^[0-9a-f]{40}$/)
    assert.equal(morpheusReader.sha, "fa144648399f70d6c5de0fd4435c592c51547b8e")
    assert.equal(morpheusReader.tag, "v0.6.0")
    assert.equal(morpheusReader.repository, "https://github.com/alfredo-petri/morpheus.git")
  })

  it("keeps the manifest as the only source of the SHA used by the workflow", () => {
    const workflow = read(".github/workflows/docs.yml")
    assert.match(workflow, /pnpm docs:setup/)
    assert.match(workflow, /pnpm docs:check/)
    assert.doesNotMatch(workflow, new RegExp(["alfredo-petri", LEGACY_NAME].join("/")))
    assert.doesNotMatch(workflow, /\b[0-9a-f]{40}\b/)
  })

  it("matches the SHA recorded in the current MCP guide", () => {
    assert.ok(read("docs/mcp.md").includes(morpheusReader.sha))
  })

  it("uses the Morpheus cache, environment variable and reader names", () => {
    const script = read("scripts/docs-reader.mts")
    assert.match(script, /MORPHEUS_DIR/)
    assert.match(script, /\.cache\/morpheus/)
    assert.match(script, /morpheusReader/)
    assert.doesNotMatch(script, legacyName)
  })

  it("rejects the former library name in current files except historical records", () => {
    for (const path of currentFiles()) {
      assert.doesNotMatch(path, legacyName, `historical name in path: ${path}`)
      if (HISTORICAL_FILES.has(path)) continue
      const text = path === "docs/releases.md" ? historicalReleaseNotes(read(path)) : read(path)
      assert.doesNotMatch(text, legacyName, `historical name in current file: ${path}`)
    }
  })

  it("ignores tracked files removed from the working tree by release:version", () => {
    const dir = mkdtempSync(join(tmpdir(), "docs-reader-files-"))
    try {
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", dir, ...args], { stdio: "pipe", env: gitEnv })
      git("init", "--quiet")
      writeFileSync(join(dir, "kept.md"), "current\n")
      writeFileSync(join(dir, "consumed.md"), "changeset\n")
      git("add", ".")
      git("-c", "user.email=ci@example.com", "-c", "user.name=CI", "commit", "--quiet", "-m", "x")
      rmSync(join(dir, "consumed.md"))
      assert.deepEqual(currentFiles(dir), ["kept.md"])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("refuses a reader checkout at another commit", () => {
    const dir = mkdtempSync(join(tmpdir(), "morpheus-"))
    try {
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", dir, ...args], { stdio: "pipe", env: gitEnv })
      git("init", "--quiet")
      writeFileSync(join(dir, "README.md"), "other\n")
      git("add", ".")
      git("-c", "user.email=ci@example.com", "-c", "user.name=CI", "commit", "--quiet", "-m", "x")
      const result = spawnSync("node", [join(root, "scripts/docs-reader.mts"), "check"], {
        env: { ...gitEnv, MORPHEUS_DIR: dir },
        encoding: "utf8",
      })
      assert.equal(result.status, 1)
      assert.match(result.stderr, new RegExp(`expected pinned ${morpheusReader.sha}`))
      assert.equal(result.stdout, "")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
