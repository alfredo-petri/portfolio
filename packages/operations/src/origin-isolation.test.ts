import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { ManualClock } from "./clock.ts"
import {
  checkIsolatedOriginExpiry,
  discardIsolatedOrigin,
  registerIsolatedOrigin,
  type IsolatedOriginAlert,
} from "./origin-isolation.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const makeRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-origin-isolation-"))
  roots.push(root)
  return root
}

const setup = async () => {
  const root = makeRoot()
  const stateDirectory = join(root, "state")
  const originDirectory = join(root, "origin-db-volume")
  const activeDirectory = join(root, "active-db-volume")
  mkdirSync(originDirectory, { recursive: true })
  mkdirSync(activeDirectory, { recursive: true })
  writeFileSync(join(originDirectory, "data"), "origin")
  writeFileSync(join(activeDirectory, "data"), "active")
  const clock = new ManualClock("2026-12-24T10:00:00.000Z")
  const origin = await registerIsolatedOrigin({
    directory: stateDirectory,
    originId: "origin-2026-12-24",
    targetPath: originDirectory,
    activeTargetPath: activeDirectory,
    clock,
  })
  return { root, stateDirectory, originDirectory, activeDirectory, clock, origin }
}

describe("isolated origin retention and confirmed discard (Spec 004, 8.2, T41)", () => {
  it("alerts after the retention deadline without removing the origin", async () => {
    const { stateDirectory, originDirectory, clock } = await setup()
    const alerts: IsolatedOriginAlert[] = []
    expect(
      await checkIsolatedOriginExpiry({
        directory: stateDirectory,
        clock,
        alert: (alert) => alerts.push(alert),
      })
    ).toMatchObject({ due: false })
    expect(alerts).toEqual([])
    expect(existsSync(originDirectory)).toBe(true)

    clock.advance(7 * 24 * 60 * 60 * 1000)
    expect(
      await checkIsolatedOriginExpiry({
        directory: stateDirectory,
        clock,
        alert: (alert) => alerts.push(alert),
      })
    ).toMatchObject({ due: true })
    expect(alerts).toEqual([
      expect.objectContaining({ code: "origin-isolation-expired", originId: "origin-2026-12-24" }),
    ])
    expect(existsSync(originDirectory)).toBe(true)
  })

  it("rejects a restoration authorization, an early attempt, the active target and a failed removal while auditing every attempt", async () => {
    const { stateDirectory, originDirectory, activeDirectory, clock } = await setup()
    clock.advance(7 * 24 * 60 * 60 * 1000)
    const audit: unknown[] = []
    const base = {
      directory: stateDirectory,
      originId: "origin-2026-12-24",
      clock,
      activeTargetPath: activeDirectory,
      audit: (entry: unknown) => audit.push(entry),
    }
    const restorationAuthorization = {
      kind: "restoration",
      owner: "Synthetic Owner",
      backupId: "backup-1",
      confirmedAt: "2026-12-31T10:00:00.000Z",
    }
    const wrongKind = await discardIsolatedOrigin({
      ...base,
      confirmation: restorationAuthorization as never,
    })
    expect(wrongKind).toEqual({ discarded: false, reason: "confirmation_kind_invalid" })

    const early = await discardIsolatedOrigin({
      ...base,
      clock: new ManualClock("2026-12-30T10:00:00.000Z"),
      confirmation: {
        kind: "origin-discard",
        originId: "origin-2026-12-24",
        owner: "Synthetic Owner",
        confirmedAt: "2026-12-30T09:59:00.000Z",
      },
    })
    expect(early).toEqual({ discarded: false, reason: "retention_period_not_elapsed" })

    const active = await discardIsolatedOrigin({
      ...base,
      activeTargetPath: originDirectory,
      confirmation: {
        kind: "origin-discard",
        originId: "origin-2026-12-24",
        owner: "Synthetic Owner",
        confirmedAt: "2026-12-31T10:00:00.000Z",
      },
    })
    expect(active).toEqual({ discarded: false, reason: "target_is_active_database" })

    const failing = await discardIsolatedOrigin({
      ...base,
      confirmation: {
        kind: "origin-discard",
        originId: "origin-2026-12-24",
        owner: "Synthetic Owner",
        confirmedAt: "2026-12-31T10:00:00.000Z",
      },
      removeOrigin: () => {
        throw new Error("volume busy")
      },
    })
    expect(failing).toEqual({ discarded: false, reason: "removal_failed" })
    expect(existsSync(originDirectory)).toBe(true)
    expect(existsSync(activeDirectory)).toBe(true)
    expect(audit).toEqual([
      expect.objectContaining({ decision: "denied", reason: "confirmation_kind_invalid" }),
      expect.objectContaining({ decision: "denied", reason: "retention_period_not_elapsed" }),
      expect.objectContaining({ decision: "denied", reason: "target_is_active_database" }),
      expect.objectContaining({ decision: "denied", reason: "removal_failed", result: "failed" }),
    ])
  })

  it("refuses discard without specific owner confirmation even after the deadline and audits both attempts", async () => {
    const { stateDirectory, originDirectory, activeDirectory, clock } = await setup()
    clock.advance(7 * 24 * 60 * 60 * 1000 + 1)
    const audit: unknown[] = []
    const missing = await discardIsolatedOrigin({
      directory: stateDirectory,
      originId: "origin-2026-12-24",
      clock,
      activeTargetPath: activeDirectory,
      confirmation: undefined,
      audit: (entry) => audit.push(entry),
    })
    expect(missing).toMatchObject({ discarded: false, reason: "confirmation_required" })
    expect(existsSync(originDirectory)).toBe(true)

    const confirmed = await discardIsolatedOrigin({
      directory: stateDirectory,
      originId: "origin-2026-12-24",
      clock,
      activeTargetPath: activeDirectory,
      confirmation: {
        kind: "origin-discard",
        originId: "origin-2026-12-24",
        owner: "Synthetic Owner",
        confirmedAt: "2026-12-31T10:00:00.000Z",
      },
      audit: (entry) => audit.push(entry),
    })
    expect(confirmed).toEqual({ discarded: true })
    expect(existsSync(originDirectory)).toBe(false)
    expect(existsSync(activeDirectory)).toBe(true)
    expect(audit).toEqual([
      expect.objectContaining({
        action: "origin.discard",
        originId: "origin-2026-12-24",
        decision: "denied",
        reason: "confirmation_required",
      }),
      expect.objectContaining({
        action: "origin.discard",
        originId: "origin-2026-12-24",
        decision: "allowed",
        result: "removed",
      }),
    ])
    for (const entry of audit) {
      expect(JSON.stringify(entry)).not.toMatch(/Synthetic|example\.com/)
    }
  })
})
