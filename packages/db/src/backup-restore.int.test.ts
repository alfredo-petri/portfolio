import { spawnSync } from "node:child_process"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

const SCRIPT = fileURLToPath(new URL("../scripts/backup-restore.sh", import.meta.url))
const context = process.env.PORTFOLIO_DOCKER_CONTEXT

describe.skipIf(!context)("CA22 backup and restore", () => {
  it("dumps migrated synthetic data and restores it into a new isolated database", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "portfolio-backup-test-"))
    let result: ReturnType<typeof spawnSync>
    try {
      result = spawnSync("sh", [SCRIPT], {
        encoding: "utf8",
        env: { ...process.env, PORTFOLIO_DOCKER_CONTEXT: context, TMPDIR: tempRoot },
        timeout: 120_000,
      })
      expect(result.status).toBe(0)
      expect(result.stderr).toBe("")
      expect(readdirSync(tempRoot)).toEqual([])
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }

    if (result.status !== 0) return
    expect(result.status).toBe(0)
    expect(result.stderr).toBe("")
    expect(result.stdout).toMatch(/backup-restore: OK/)
    expect(result.stdout).toMatch(/organizations=1/)
    expect(result.stdout).toMatch(/messages=3/)
    expect(result.stdout).toMatch(/migrations_hash=[0-9a-f]{32}/)
    expect(result.stdout).toMatch(/dump_bytes=[1-9][0-9]+/)
    expect(result.stdout).not.toMatch(/postgres(?:ql)?:\/\//)
    expect(result.stdout).not.toContain("portfolio-backup-password")

    const leftovers = spawnSync(
      "docker",
      [
        "--context",
        context ?? "",
        "ps",
        "-a",
        "--filter",
        "name=portfolio-backup-test-",
        "--format",
        "{{.Names}}",
      ],
      { encoding: "utf8" }
    )
    expect(leftovers.status).toBe(0)
    expect(leftovers.stdout.trim()).toBe("")
  })
})

it("refuses to run without an explicit Docker context even when the integration suite is skipped", () => {
  const env = { ...process.env }
  delete env.PORTFOLIO_DOCKER_CONTEXT
  const result = spawnSync("sh", [SCRIPT], { encoding: "utf8", env })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain("PORTFOLIO_DOCKER_CONTEXT")
})
