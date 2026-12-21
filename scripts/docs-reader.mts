// Prepares and runs the pinned Morphic documentation reader (spec 002, Q8).
// Usage: node scripts/docs-reader.mts setup | check | mcp
// MORPHIC_DIR points to an explicit checkout; its HEAD must still match the pinned SHA.
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"

const root = resolve(import.meta.dirname, "..")
const { morphicReader } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const { repository, sha } = morphicReader as { repository: string; sha: string }
const dir = resolve(process.env.MORPHIC_DIR ?? join(root, ".cache/morphic"))
const command = process.argv[2]

// Diagnostics go to stderr: stdout belongs to the MCP stdio transport.
const log = (message: string) => process.stderr.write(`[docs-reader] ${message}\n`)

// Git hooks export GIT_DIR and friends; drop them so commands target the reader checkout.
const gitEnv: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))
)

const git = (...args: string[]) =>
  execFileSync("git", ["-C", dir, ...args], {
    env: gitEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()

const run = (cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env) => {
  const { status } = spawnSync(cmd, args, { stdio: "inherit", env })
  if (status !== 0) process.exit(status ?? 1)
}

const verify = () => {
  if (!existsSync(join(dir, ".git"))) {
    log(`missing reader checkout at ${dir}; run \`pnpm docs:setup\``)
    process.exit(1)
  }
  const head = git("rev-parse", "HEAD")
  if (head !== sha) {
    log(`reader at ${dir} is ${head}, expected pinned ${sha} (v0.1.0)`)
    process.exit(1)
  }
}

const setup = () => {
  if (!existsSync(join(dir, ".git"))) {
    if (process.env.MORPHIC_DIR) {
      log(`MORPHIC_DIR=${dir} is not a Git checkout`)
      process.exit(1)
    }
    mkdirSync(dir, { recursive: true })
    git("init", "--quiet")
    git("remote", "add", "origin", repository)
  }
  if (!process.env.MORPHIC_DIR) {
    git("fetch", "--quiet", "--depth", "1", "origin", sha)
    git("checkout", "--quiet", "--detach", sha)
  }
  verify()
  run("pnpm", ["--dir", dir, "install", "--frozen-lockfile"])
  log(`reader ready at ${dir} (${sha})`)
}

switch (command) {
  case "setup":
    setup()
    break
  case "check":
    verify()
    run("pnpm", ["--dir", dir, "test"], { ...process.env, DOCS_ROOT: root })
    break
  case "mcp":
    verify()
    run("node", [join(dir, "tools/docs-mcp/server.ts"), root])
    break
  default:
    log("usage: node scripts/docs-reader.mts setup | check | mcp")
    process.exit(2)
}
