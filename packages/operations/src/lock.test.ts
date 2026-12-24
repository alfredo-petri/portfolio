import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { acquireOperationLock, releaseActiveOperationLocks } from "./lock.ts"

const roots: string[] = []
afterEach(() => {
  releaseActiveOperationLocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const makeRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-ops-lock-"))
  roots.push(root)
  return root
}

describe("local backup operation lock", () => {
  it("refuses a concurrent holder explicitly and releases cleanly", () => {
    const directory = join(makeRoot(), "backups")
    const first = acquireOperationLock(directory)
    expect(() => acquireOperationLock(directory)).toThrow(/already running/)
    first.release()
    const second = acquireOperationLock(directory)
    second.release()
  })

  it("reclaims a lock left by a dead process and cleans active locks on signal", () => {
    const directory = join(makeRoot(), "backups")
    mkdirSync(directory, { mode: 0o700 })
    writeFileSync(join(directory, ".operation.lock"), "999999\nstale\n", { mode: 0o600 })
    const lock = acquireOperationLock(directory)
    expect(lock.path).toBe(join(directory, ".operation.lock"))
    releaseActiveOperationLocks()
    // A new holder can acquire after the synchronous signal cleanup.
    const next = acquireOperationLock(directory)
    next.release()
  })
})
