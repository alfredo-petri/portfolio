import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../../../../", import.meta.url))
const roots: string[] = []
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe("production deployment of the operations package", () => {
  it(
    "runs the backup CLI after pnpm deploy --prod without devDependencies",
    { timeout: 90_000 },
    () => {
      const directory = mkdtempSync(join(tmpdir(), "portfolio-ops-deploy-"))
      roots.push(directory)
      const deploy = spawnSync(
        "pnpm",
        [
          "--filter",
          "@portfolio/operations",
          "deploy",
          "--prod",
          "--legacy",
          "--offline",
          "--ignore-scripts",
          directory,
        ],
        { cwd: root, encoding: "utf8", timeout: 75_000, env: { ...process.env, CI: "true" } }
      )
      expect(deploy.status, deploy.stderr).toBe(0)
      expect(existsSync(join(directory, "node_modules", "@portfolio", "db"))).toBe(false)
      const cli = join(directory, "src", "cli", "local-backup.ts")
      expect(existsSync(cli)).toBe(true)
      const result = spawnSync(process.execPath, [cli], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
        timeout: 15_000,
      })
      expect(result.status).toBe(1)
      expect(result.stdout).toBe("")
      expect(result.stderr).toContain("PORTFOLIO_ERASURE_DESTINATION_DIRECTORY")
      expect(result.stderr).not.toContain("ERR_MODULE_NOT_FOUND")
    }
  )
})
