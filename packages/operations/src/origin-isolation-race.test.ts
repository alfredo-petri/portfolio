import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, it, vi } from "vitest"

import { ManualClock } from "./clock.ts"
import { discardIsolatedOrigin, registerIsolatedOrigin } from "./origin-isolation.ts"

// Runs between the rename to the quarantine and the verification that follows it.
let afterRename: () => void = () => undefined
vi.mock("./filesystem-isolation.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./filesystem-isolation.ts")>()
  const removeThroughQuarantine: typeof original.removeThroughQuarantine = (options) =>
    original.removeThroughQuarantine({
      ...options,
      verify: (path) => {
        afterRename()
        return options.verify(path)
      },
    })
  return { ...original, removeThroughQuarantine }
})

const root = mkdtempSync(join(tmpdir(), "portfolio-origin-race-"))
afterEach(() => rmSync(root, { recursive: true, force: true }))

it("checks the origin again under its quarantine name and gives the name back on refusal", async () => {
  const directory = join(root, "state")
  const targetPath = join(root, "origin")
  const activeTargetPath = join(root, "active")
  mkdirSync(join(targetPath, "tablespace"), { recursive: true })
  mkdirSync(activeTargetPath)
  writeFileSync(join(targetPath, "tablespace/rows"), "active rows")
  const clock = new ManualClock("2026-12-24T10:00:00.000Z")
  const base = { directory, originId: "origin", activeTargetPath, clock }
  await registerIsolatedOrigin({ ...base, targetPath })
  clock.set("2027-01-02T10:00:00.000Z")
  afterRename = () => {
    expect(existsSync(targetPath)).toBe(false)
    symlinkSync(join(targetPath, "tablespace"), join(activeTargetPath, "16400"))
  }
  expect(
    await discardIsolatedOrigin({
      ...base,
      confirmation: {
        kind: "origin-discard",
        originId: "origin",
        owner: "Synthetic Owner",
        confirmedAt: "2027-01-02T09:00:00.000Z",
      },
    })
  ).toEqual({ discarded: false, reason: "target_is_active_database" })
  expect(readFileSync(join(activeTargetPath, "16400/rows"), "utf8")).toBe("active rows")
  expect(JSON.parse(readFileSync(join(directory, "origin.json"), "utf8"))).toMatchObject({
    quarantinePath: null,
    removalStartedAt: null,
    discardedAt: null,
  })
})
