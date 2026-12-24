import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, describe, expect, it } from "vitest"

import { setupTestDatabase } from "@portfolio/db/testing/vitest"

import { PNPM_ENV, deployIntoTemporaryWorkspace } from "../../../scripts/packaging-runtime.mts"
import { generateEd25519KeyPair, signJson } from "./crypto.ts"

const root = fileURLToPath(new URL("../../../", import.meta.url))
const roots: string[] = []
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true })
})

const writePrivate = (path: string, data: string | Uint8Array) => {
  writeFileSync(path, data, { mode: 0o600 })
  chmodSync(path, 0o600)
}

const createExpiredBackup = (base: string, privateKey: string): string => {
  const id = "expired-service-backup"
  mkdirSync(base, { recursive: true, mode: 0o700 })
  const directory = join(base, id)
  mkdirSync(directory, { mode: 0o700 })
  chmodSync(directory, 0o700)
  const dump = Buffer.from("age-encryption.org/v1\nsynthetic-dump")
  const baseline = Buffer.from("age-encryption.org/v1\nsynthetic-baseline")
  writePrivate(join(directory, "database.dump.age"), dump)
  writePrivate(join(directory, "baseline.json.age"), baseline)
  const manifest = signJson(
    {
      version: 1 as const,
      id,
      kind: "manual",
      snapshotAt: "2026-12-01T00:00:00.000Z",
      erasureSequence: "0",
      configVersion: 1,
      configSha256: "a".repeat(64),
      configSize: "1",
      keyRef: "host-ed25519:test-1",
      files: {
        dump: {
          name: "database.dump.age",
          sha256: createHash("sha256").update(dump).digest("hex"),
          size: String(dump.byteLength),
          encryptedAt: "2026-12-01T00:00:00.000Z",
        },
        baseline: {
          name: "baseline.json.age",
          sha256: createHash("sha256").update(baseline).digest("hex"),
          size: String(baseline.byteLength),
          encryptedAt: "2026-12-01T00:00:00.000Z",
        },
      },
    },
    privateKey
  )
  writePrivate(join(directory, "backup-manifest.json"), JSON.stringify(manifest))
  return directory
}

describe("production deployment of the operations package", () => {
  const database = setupTestDatabase()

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
      const cli = join(target, "dist", "cli", "local-backup.js")
      expect(existsSync(cli)).toBe(true)
      const result = spawnSync(process.execPath, [cli], {
        cwd: "/",
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
        timeout: 15_000,
      })
      expect(result.status).toBe(1)
      expect(result.stdout).toBe("")
      expect(result.stderr).toContain("PORTFOLIO_ERASURE_DESTINATION_DIRECTORY")
      expect(result.stderr).not.toContain("ERR_MODULE_NOT_FOUND")
      expect(result.stderr).not.toContain("ERR_UNSUPPORTED")

      const service = readFileSync(
        join(root, "infra", "systemd", "portfolio-local-backup-retention.service"),
        "utf8"
      )
      const installed = target
      const execLine = service
        .split("\n")
        .find((line) => line.startsWith("ExecStart="))
        ?.slice("ExecStart=".length)
        .replaceAll("/opt/portfolio/operations", installed)
      expect(execLine).toBeDefined()
      const tokens = execLine!.split(" ")
      const pruneScript = tokens.at(-1)!
      const signing = generateEd25519KeyPair()
      const backupRoot = join(sandbox, "backups")
      const expired = createExpiredBackup(backupRoot, signing.privateKey)
      const env = {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        DATABASE_URL: database.backupUrl,
        PORTFOLIO_BACKUP_DIRECTORY: backupRoot,
        PORTFOLIO_SIGNING_PUBLIC_KEYS: JSON.stringify({
          "host-ed25519:test-1": signing.publicKey,
        }),
        PORTFOLIO_LOCAL_RETENTION_DAYS: "0.0000001",
      }
      const pruned = spawnSync(tokens[0]!, [...tokens.slice(1, -1), pruneScript], {
        cwd: "/",
        encoding: "utf8",
        env,
        timeout: 15_000,
      })
      expect(pruned.status, pruned.stderr).toBe(0)
      expect(pruned.stdout).toContain("removed=1 kept=0")
      expect(existsSync(expired)).toBe(false)
      expect(readdirSync(backupRoot).filter((name) => !name.startsWith("."))).toEqual([])

      const absent = spawnSync(
        tokens[0]!,
        [
          ...tokens.slice(1, -1),
          await Promise.resolve(pruneScript.replace("prune-local-backups", "missing")),
        ],
        { cwd: "/", encoding: "utf8", env, timeout: 15_000 }
      )
      expect(absent.status).not.toBe(0)
      expect(absent.stderr).not.toBe("")
    }
  )
})
