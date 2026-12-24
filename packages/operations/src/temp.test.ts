import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { cleanupActiveTempDirectories, withTempDirectory } from "./temp.ts"

const roots: string[] = []
const makeRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-ops-temp-test-"))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("secure temporary workspace", () => {
  it("creates private 0700 directories and removes residues before and after work", async () => {
    const root = join(makeRoot(), "work")
    mkdirSync(root, { mode: 0o755 })
    const stale = join(root, "portfolio-backup-stale")
    mkdirSync(stale, { mode: 0o700 })
    writeFileSync(join(stale, "dump"), "plaintext leftover")
    const unrelated = join(root, "other-stale")
    mkdirSync(unrelated, { mode: 0o700 })

    let seen: string | undefined
    const result = await withTempDirectory({ root, prefix: "portfolio-backup-" }, (dir) => {
      seen = dir
      expect(statSync(dir).mode & 0o777).toBe(0o700)
      expect(existsSync(stale)).toBe(false)
      expect(existsSync(unrelated)).toBe(true)
      writeFileSync(join(dir, "dump"), "plaintext")
      return "done"
    })

    expect(result).toBe("done")
    expect(seen).toBeDefined()
    expect(existsSync(seen!)).toBe(false)
    expect(readdirSync(root)).toEqual(["other-stale"])
    expect(statSync(root).mode & 0o777).toBe(0o700)
  })

  it("cleans the directory when the work fails and preserves the original error", async () => {
    const root = makeRoot()
    let seen: string | undefined
    await expect(
      withTempDirectory({ root, prefix: "portfolio-backup-" }, (dir) => {
        seen = dir
        throw new Error("expected failure")
      })
    ).rejects.toThrow("expected failure")
    expect(seen).toBeDefined()
    expect(existsSync(seen!)).toBe(false)
    expect(readdirSync(root)).toEqual([])
  })

  it("refuses a prefix that could match unrelated paths", async () => {
    const root = makeRoot()
    await expect(withTempDirectory({ root, prefix: "../escape" }, () => undefined)).rejects.toThrow(
      /prefix/
    )
  })
  it("cleans only active temporary directories on synchronous interruption cleanup", async () => {
    const root = makeRoot()
    const unrelated = join(root, "other-live")
    mkdirSync(unrelated, { mode: 0o700 })
    let active: string | undefined
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const running = withTempDirectory({ root, prefix: "portfolio-backup-" }, async (dir) => {
      active = dir
      await gate
    })
    const deadline = Date.now() + 2_000
    while (!active) {
      if (Date.now() > deadline) throw new Error("temp directory was not created")
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    cleanupActiveTempDirectories()
    expect(existsSync(active)).toBe(false)
    expect(existsSync(unrelated)).toBe(true)
    release()
    await running
  })
})
