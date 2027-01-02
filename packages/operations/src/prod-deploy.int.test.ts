import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, describe, expect, it } from "vitest"

import { PNPM_ENV, deployIntoTemporaryWorkspace } from "../../../scripts/packaging-runtime.mts"

const root = fileURLToPath(new URL("../../../", import.meta.url))
const roots: string[] = []
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe("production deployment of the operations package", () => {
  it(
    "runs the compiled backup CLI after pnpm deploy --prod without devDependencies",
    { timeout: 90_000 },
    async () => {
      expect(existsSync(join(root, "pnpm-workspace.yaml"))).toBe(true)
      expect(existsSync(join(root, "packages", "operations", "package.json"))).toBe(true)
      const build = spawnSync("pnpm", ["--filter", "@portfolio/operations", "build"], {
        cwd: root,
        encoding: "utf8",
        timeout: 60_000,
        env: PNPM_ENV,
      })
      expect(build.status, build.stderr).toBe(0)
      const sandbox = mkdtempSync(join(tmpdir(), "portfolio-operations-deploy-"))
      roots.push(sandbox)
      const target = join(sandbox, "operations")
      await deployIntoTemporaryWorkspace(sandbox, [["@portfolio/operations", target]])
      expect(existsSync(join(target, "node_modules", "@portfolio", "db"))).toBe(false)
      expect(existsSync(join(target, "src"))).toBe(false)
      const entrypoints = [
        ["local-backup.js", "PORTFOLIO_ERASURE_DESTINATION_DIRECTORY"],
        ["prune-local-backups.js", "PORTFOLIO_BACKUP_DIRECTORY"],
        ["external-backup.js", "PORTFOLIO_R2_ENDPOINT"],
        ["erasure-export.js", "PORTFOLIO_R2_ENDPOINT"],
        ["upload-config.js", "PORTFOLIO_CONFIG_PAYLOAD_FILE"],
        ["verify-backups.js", "PORTFOLIO_SIGNING_PUBLIC_KEYS"],
        ["mark-pre-migration.js", "PORTFOLIO_BACKUP_DIRECTORY"],
        ["fetch-backup.js", "PORTFOLIO_R2_ENDPOINT"],
        ["restore-backup.js", "PORTFOLIO_RESTORATION_DIRECTORY"],
        ["isolated-origin.js", "PORTFOLIO_ORIGIN_STATE_DIRECTORY"],
        ["erasure-recompose.js", "PORTFOLIO_RECOMPOSITION_DIRECTORY"],
      ] as const
      for (const [file, expectedEnv] of entrypoints) {
        const cli = join(target, "dist", "cli", file)
        expect(existsSync(cli), `${file} must be packaged`).toBe(true)
        const result = spawnSync(process.execPath, [cli], {
          cwd: "/",
          encoding: "utf8",
          env: { PATH: process.env.PATH, HOME: process.env.HOME },
          timeout: 15_000,
        })
        expect(result.status).toBe(1)
        expect(result.stdout).toBe("")
        expect(result.stderr).toContain(expectedEnv)
        expect(result.stderr).not.toContain("ERR_MODULE_NOT_FOUND")
        expect(result.stderr).not.toContain("ERR_UNSUPPORTED")
      }
      const missing = spawnSync(
        process.execPath,
        [join(target, "dist", "cli", "missing-entrypoint.js")],
        { cwd: "/", encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME } }
      )
      expect(missing.status).not.toBe(0)
    }
  )
})
