import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { ManualClock } from "./clock.ts"
import { discardIsolatedOrigin, registerIsolatedOrigin } from "./origin-isolation.ts"

// Runs between the rename to the quarantine and the verification that follows it.
let afterRename: () => void = () => undefined
// Runs after that verification, right before the removal.
let beforeRemoval: () => void = () => undefined
vi.mock("./filesystem-isolation.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./filesystem-isolation.ts")>()
  const removeThroughQuarantine: typeof original.removeThroughQuarantine = (options) =>
    original.removeThroughQuarantine({
      ...options,
      verify: (path) => {
        afterRename()
        return options.verify(path)
      },
      onVerified: () => {
        options.onVerified()
        beforeRemoval()
      },
    })
  return { ...original, removeThroughQuarantine }
})

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "portfolio-origin-race-"))
  afterRename = () => undefined
  beforeRemoval = () => undefined
})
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

it.each([
  ["with", undefined],
  ["without", null],
])(
  "gives the origin its name back when the removal fails halfway, %s a birth time",
  async (_label, targetBirthtime) => {
    const directory = join(root, "state")
    const targetPath = join(root, "origin")
    const activeTargetPath = join(root, "active")
    mkdirSync(join(targetPath, "a-removed-first"), { recursive: true })
    mkdirSync(join(targetPath, "locked"))
    writeFileSync(join(targetPath, "locked/data"), "origin")
    mkdirSync(activeTargetPath)
    const clock = new ManualClock("2026-12-24T10:00:00.000Z")
    const base = { directory, originId: "origin", activeTargetPath, clock }
    await registerIsolatedOrigin({ ...base, targetPath })
    const statePath = join(directory, "origin.json")
    const readState = () => JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>
    if (targetBirthtime === null) {
      writeFileSync(statePath, JSON.stringify({ ...readState(), targetBirthtime }))
    }
    clock.set("2027-01-02T10:00:00.000Z")
    const discard = () =>
      discardIsolatedOrigin({
        ...base,
        confirmation: {
          kind: "origin-discard",
          originId: "origin",
          owner: "Synthetic Owner",
          confirmedAt: "2027-01-02T09:00:00.000Z",
        },
      })
    beforeRemoval = () => {
      const [quarantine] = readdirSync(root).filter((name) => name.startsWith(".portfolio-"))
      chmodSync(join(root, quarantine!, "locked"), 0o500)
    }
    expect(await discard()).toEqual({ discarded: false, reason: "removal_failed" })
    expect(readFileSync(join(targetPath, "locked/data"), "utf8")).toBe("origin")
    expect(existsSync(join(targetPath, "a-removed-first"))).toBe(false)
    expect(readState()).toMatchObject({ quarantinePath: null, removalStartedAt: null })
    beforeRemoval = () => undefined
    chmodSync(join(targetPath, "locked"), 0o700)
    // The part already removed does not turn the origin into another directory.
    expect(await discard()).toEqual({ discarded: true })
    expect(readdirSync(root).sort()).toEqual(["active", "state"])
  }
)
