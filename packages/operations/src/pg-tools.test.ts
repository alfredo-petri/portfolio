import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { pgDumpInvocation, runPgDump, verifyDump } from "./pg-tools.ts"

const roots: string[] = []
const makeRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-ops-pg-tools-"))
  roots.push(root)
  return root
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const script = (root: string, name: string, body: string): string => {
  const path = join(root, name)
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o700 })
  chmodSync(path, 0o700)
  return path
}

describe("pg_dump invocation", () => {
  it("keeps the password in the environment and passes snapshot and exclusion flags", () => {
    const invocation = pgDumpInvocation({
      connectionString:
        "postgres://portfolio_backup:p%40ss%2Fword@[::1]:5433/portfolio_test?sslmode=require",
      snapshotId: "00000003-0000001-1",
      outputPath: "/tmp/dump.out",
    })
    expect(invocation.args).toEqual([
      "-Fc",
      "--snapshot",
      "00000003-0000001-1",
      "--exclude-table-data=app.contact_rate_limit",
      "--host",
      "::1",
      "--port",
      "5433",
      "--username",
      "portfolio_backup",
      "--dbname",
      "portfolio_test",
      "--no-password",
    ])
    expect(invocation.args.join(" ")).not.toContain("p@ss")
    expect(invocation.args.join(" ")).not.toContain("p%40ss")
    expect(invocation.env.PGPASSWORD).toBe("p@ss/word")
    expect(invocation.env.PGSSLMODE).toBe("require")
    expect(invocation.env.PGPASSFILE).toBeUndefined()
  })

  it("refuses a connection string without a database name", () => {
    expect(() =>
      pgDumpInvocation({
        connectionString: "postgres://user:pass@localhost:5432/",
        snapshotId: "s",
        outputPath: "/tmp/x",
      })
    ).toThrow(/connection string/)
  })
})

describe("pg tool processes", () => {
  it("writes the custom dump with mode 0600 and verifies it with pg_restore --list", async () => {
    const root = makeRoot()
    const dump = join(root, "dump")
    const dumpBin = script(
      root,
      "fake-pg-dump",
      'test "$PGPASSWORD" = "p@ss" || exit 9\nprintf PGDMP'
    )
    const restoreBin = script(
      root,
      "fake-pg-restore",
      `test -f "${dump}" && test "$1" = "--list" && exit 0`
    )
    await runPgDump({
      connectionString: "postgres://user:p%40ss@127.0.0.1:5432/db",
      snapshotId: "snap",
      outputPath: dump,
      binary: dumpBin,
    })
    expect(statSync(dump).mode & 0o777).toBe(0o600)
    expect(readFileSync(dump, "utf8")).toBe("PGDMP")
    await expect(verifyDump({ path: dump, binary: restoreBin })).resolves.toBeUndefined()
  })

  it("fails closed without echoing credentials when a tool exits nonzero", async () => {
    const root = makeRoot()
    const failingDump = script(root, "failing-pg-dump", 'echo "$PGPASSWORD" >&2; exit 1')
    const dump = join(root, "dump")
    const error = await runPgDump({
      connectionString: "postgres://user:super-secret@127.0.0.1:5432/db",
      snapshotId: "snap",
      outputPath: dump,
      binary: failingDump,
    }).catch((e: Error) => e)
    expect(String(error)).toMatch(/pg_dump failed/)
    expect(String(error)).not.toContain("super-secret")
    expect(String(error)).not.toContain("127.0.0.1")

    const failingRestore = script(root, "failing-pg-restore", "echo dump-path >&2; exit 1")
    const verifyError = await verifyDump({ path: dump, binary: failingRestore }).catch(
      (e: Error) => e
    )
    expect(String(verifyError)).toMatch(/dump verification failed/)
    expect(String(verifyError)).not.toContain(dump)
  })

  it("aborts pg_dump and removes partial output when interrupted", async () => {
    const root = makeRoot()
    const dump = join(root, "dump")
    const marker = join(root, "started")
    const pidFile = join(root, "pid")
    const hanging = script(
      root,
      "hanging-pg-dump",
      `echo $$ > "${pidFile}"
touch "${marker}"
printf 'PGDMP PLAINTEXT'
sleep 30`
    )
    const controller = new AbortController()
    const pending = runPgDump({
      connectionString: "postgres://user:pass@127.0.0.1:5432/db",
      snapshotId: "snap",
      outputPath: dump,
      binary: hanging,
      signal: controller.signal,
    })
    const deadline = Date.now() + 5_000
    while (!existsSync(marker)) {
      if (Date.now() > deadline) throw new Error("fake pg_dump did not start")
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    controller.abort()
    const error = await pending.catch((e: Error) => e)
    expect(String(error)).toMatch(/pg_dump failed|aborted/)
    expect(existsSync(dump)).toBe(false)
    const pid = Number(readFileSync(pidFile, "utf8"))
    let alive = true
    for (let i = 0; i < 50; i += 1) {
      try {
        process.kill(pid, 0)
        await new Promise((resolve) => setTimeout(resolve, 20))
      } catch {
        alive = false
        break
      }
    }
    expect(alive).toBe(false)
  }, 10_000)
  it("does not pass application secrets to external PostgreSQL tools", async () => {
    const root = makeRoot()
    const dump = join(root, "dump")
    const secret = "do-not-pass-this-secret"
    process.env.PORTFOLIO_SIGNING_PRIVATE_KEY = secret
    try {
      const envCheck = script(
        root,
        "env-check-pg-dump",
        `test -z "\${PORTFOLIO_SIGNING_PRIVATE_KEY:-}" || exit 9\nprintf PGDMP`
      )
      await runPgDump({
        connectionString: "postgres://user:pass@127.0.0.1:5432/db",
        snapshotId: "snap",
        outputPath: dump,
        binary: envCheck,
      })
      expect(readFileSync(dump, "utf8")).toBe("PGDMP")
      const verifyCheck = script(
        root,
        "env-check-pg-restore",
        `test -z "\${PORTFOLIO_SIGNING_PRIVATE_KEY:-}" || exit 9\ntest "$1" = "--list"`
      )
      await expect(verifyDump({ path: dump, binary: verifyCheck })).resolves.toBeUndefined()
    } finally {
      delete process.env.PORTFOLIO_SIGNING_PRIVATE_KEY
    }
  })
})
