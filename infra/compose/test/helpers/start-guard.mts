// A copy of start-guard.py with its two places of the host inside a folder of the test, and the processes
// that run it (Spec 004, 8.5, B2). Nothing of the host is read or changed.
import assert from "node:assert/strict"
import { type ChildProcess, spawn } from "node:child_process"
import { once } from "node:events"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { TestContext } from "node:test"

const SCRIPT = resolve(import.meta.dirname, "../../start-guard.py")
export const PYTHON = "/usr/bin/python3"
export const BOOT = "0a1b2c3d-0000-4000-8000-00000000000a"

export type Guard = {
  root: string
  script: string
  directory: string
  record: string
  boot: string
  // What ends a process of the test. The last one goes first, and the folder goes after all of them.
  after: (end: () => void) => void
}

// A copy of the script with the two places of the host inside a folder of the test.
export const install = (t: TestContext): Guard => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-start-guard-"))
  const ends: (() => void)[] = []
  t.after(() => {
    try {
      for (const last of ends.reverse()) last()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  const guard = {
    root,
    script: join(root, "start-guard.py"),
    directory: join(root, "state"),
    record: join(root, "state/attempt.json"),
    boot: join(root, "boot_id"),
    after: (last: () => void) => void ends.push(last),
  }
  let source = readFileSync(SCRIPT, "utf8")
  for (const [path, own] of [
    ["/var/lib/portfolio/start-guard", guard.directory],
    ["/proc/sys/kernel/random/boot_id", guard.boot],
  ] as const) {
    assert.equal(source.split(`"${path}"`).length, 2, `${path} is there once`)
    source = source.replace(`"${path}"`, JSON.stringify(own))
  }
  writeFileSync(guard.script, source)
  writeFileSync(guard.boot, `${BOOT}\n`)
  mkdirSync(guard.directory)
  chmodSync(guard.directory, 0o700)
  // Any program that the command calls leaves its name.
  mkdirSync(join(root, "bin"))
  for (const name of ["docker", "systemctl", "sh"]) {
    const program = join(root, "bin", name)
    writeFileSync(program, `#!/bin/sh\necho ${name} >> ${join(root, "calls")}\n`)
    chmodSync(program, 0o755)
  }
  return guard
}

// No process of these tests outlives its limit, and only that one process is ended.
export const LIMIT = { timeout: 30_000, killSignal: "SIGKILL" } as const

export const python = (guard: Guard, args: readonly string[], env: Record<string, string> = {}) =>
  spawn(PYTHON, ["-I", "-B", ...args], {
    ...LIMIT,
    env: { PATH: join(guard.root, "bin"), ...env },
    stdio: ["pipe", "pipe", "pipe"],
  })

export const result = async (child: ReturnType<typeof python>) => {
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()))
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()))
  const [status] = (await once(child, "close")) as [number | null]
  return { status, stdout, stderr }
}

export const end = (child: ChildProcess) => {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
}
