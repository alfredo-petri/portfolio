import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { ManualClock } from "./clock.ts"
import {
  checkIsolatedOriginExpiry,
  discardIsolatedOrigin,
  recoverLegacyOriginIdentity,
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

  it("honors configured retentionDays and the exact discard deadline", async () => {
    const root = makeRoot()
    const stateDirectory = join(root, "state")
    const originDirectory = join(root, "origin-db-volume")
    const activeDirectory = join(root, "active-db-volume")
    mkdirSync(originDirectory, { recursive: true })
    mkdirSync(activeDirectory, { recursive: true })
    writeFileSync(join(originDirectory, "marker"), "origin-data")
    const clock = new ManualClock("2026-12-24T10:00:00.000Z")
    const origin = await registerIsolatedOrigin({
      directory: stateDirectory,
      originId: "origin-3d",
      targetPath: originDirectory,
      activeTargetPath: activeDirectory,
      retentionDays: 3,
      clock,
    })
    expect(origin.discardAfter).toBe("2026-12-27T10:00:00.000Z")
    const before = new ManualClock("2026-12-27T09:59:59.999Z")
    expect(
      await checkIsolatedOriginExpiry({ directory: stateDirectory, clock: before })
    ).toMatchObject({ due: false, discarded: false })
    expect(
      await discardIsolatedOrigin({
        directory: stateDirectory,
        originId: "origin-3d",
        clock: before,
        activeTargetPath: activeDirectory,
        confirmation: {
          kind: "origin-discard",
          originId: "origin-3d",
          owner: "Synthetic Owner",
          confirmedAt: "2026-12-27T09:30:00.000Z",
        },
      })
    ).toEqual({ discarded: false, reason: "retention_period_not_elapsed" })
    expect(existsSync(originDirectory)).toBe(true)
    clock.advance(3 * 24 * 60 * 60 * 1000)
    expect(await checkIsolatedOriginExpiry({ directory: stateDirectory, clock })).toMatchObject({
      due: true,
      discarded: false,
    })
    expect(
      await discardIsolatedOrigin({
        directory: stateDirectory,
        originId: "origin-3d",
        clock,
        activeTargetPath: activeDirectory,
        confirmation: {
          kind: "origin-discard",
          originId: "origin-3d",
          owner: "Synthetic Owner",
          confirmedAt: "2026-12-27T09:30:00.000Z",
        },
      })
    ).toEqual({ discarded: true })
    expect(existsSync(originDirectory)).toBe(false)
  })

  it("refuses nonexistent and symlink targets at registration without writing state", async () => {
    const root = makeRoot()
    const stateDirectory = join(root, "state")
    const activeDirectory = join(root, "active")
    const realOrigin = join(root, "origin-real")
    const link = join(root, "origin-link")
    mkdirSync(activeDirectory, { recursive: true })
    mkdirSync(realOrigin, { recursive: true })
    writeFileSync(join(realOrigin, "marker"), "origin-data")
    symlinkSync(realOrigin, link)
    const clock = new ManualClock("2026-12-24T10:00:00.000Z")
    await expect(
      registerIsolatedOrigin({
        directory: stateDirectory,
        originId: "origin-missing",
        targetPath: join(root, "does-not-exist"),
        activeTargetPath: activeDirectory,
        clock,
      })
    ).rejects.toThrow(/does not exist/)
    await expect(
      registerIsolatedOrigin({
        directory: stateDirectory,
        originId: "origin-link",
        targetPath: link,
        activeTargetPath: activeDirectory,
        clock,
      })
    ).rejects.toThrow(/symbolic link/)
    expect(existsSync(join(stateDirectory, "origin.json"))).toBe(false)
    expect(existsSync(join(realOrigin, "marker"))).toBe(true)
  })

  it("refuses a target that vanished before discard and distinguishes an interrupted removal state", async () => {
    const { stateDirectory, originDirectory, activeDirectory, clock } = await setup()
    clock.advance(7 * 24 * 60 * 60 * 1000 + 1)
    const confirmation = {
      kind: "origin-discard" as const,
      originId: "origin-2026-12-24",
      owner: "Synthetic Owner",
      confirmedAt: "2026-12-31T10:00:00.000Z",
    }
    rmSync(originDirectory, { recursive: true, force: true })
    const missingAudit: unknown[] = []
    expect(
      await discardIsolatedOrigin({
        directory: stateDirectory,
        originId: "origin-2026-12-24",
        clock,
        activeTargetPath: activeDirectory,
        confirmation,
        audit: (entry) => missingAudit.push(entry),
      })
    ).toEqual({ discarded: false, reason: "target_missing" })
    expect(missingAudit).toEqual([
      expect.objectContaining({ decision: "denied", reason: "target_missing" }),
    ])
    expect(await checkIsolatedOriginExpiry({ directory: stateDirectory, clock })).toMatchObject({
      due: true,
      discarded: false,
    })

    const crash = await setup()
    crash.clock.advance(7 * 24 * 60 * 60 * 1000 + 1)
    const crashConfirmation = {
      kind: "origin-discard" as const,
      originId: "origin-2026-12-24",
      owner: "Synthetic Owner",
      confirmedAt: "2026-12-31T10:00:00.000Z",
    }
    expect(
      await discardIsolatedOrigin({
        directory: crash.stateDirectory,
        originId: "origin-2026-12-24",
        clock: crash.clock,
        activeTargetPath: crash.activeDirectory,
        confirmation: crashConfirmation,
        removeOrigin: () => {
          rmSync(crash.originDirectory, { recursive: true, force: true })
          throw new Error("crash after removal")
        },
      })
    ).toEqual({ discarded: false, reason: "removal_failed" })
    const staleConfirmation = await discardIsolatedOrigin({
      directory: crash.stateDirectory,
      originId: "origin-2026-12-24",
      clock: crash.clock,
      activeTargetPath: crash.activeDirectory,
      confirmation: crashConfirmation,
    })
    expect(staleConfirmation).toEqual({ discarded: false, reason: "confirmation_predates_removal" })
    crash.clock.advance(1_000)
    const recoveryAudit: unknown[] = []
    expect(
      await discardIsolatedOrigin({
        directory: crash.stateDirectory,
        originId: "origin-2026-12-24",
        clock: crash.clock,
        activeTargetPath: crash.activeDirectory,
        confirmation: {
          ...crashConfirmation,
          confirmedAt: "2026-12-31T10:00:01.000Z",
        },
        audit: (entry) => recoveryAudit.push(entry),
      })
    ).toEqual({ discarded: true })
    expect(recoveryAudit).toEqual([
      expect.objectContaining({ decision: "allowed", result: "removed" }),
    ])
    expect(
      await checkIsolatedOriginExpiry({ directory: crash.stateDirectory, clock: crash.clock })
    ).toMatchObject({
      due: false,
      discarded: true,
    })
  })

  it("refuses a registered directory replaced by a symlink before discard without deleting data", async () => {
    const { root, stateDirectory, originDirectory, activeDirectory, clock } = await setup()
    clock.advance(7 * 24 * 60 * 60 * 1000 + 1)
    const replacement = join(root, "origin-replacement")
    mkdirSync(replacement, { recursive: true })
    writeFileSync(join(replacement, "marker"), "origin-data")
    rmSync(originDirectory, { recursive: true, force: true })
    symlinkSync(replacement, originDirectory)
    const audit: unknown[] = []
    const result = await discardIsolatedOrigin({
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
    expect(result).toEqual({ discarded: false, reason: "target_is_symlink" })
    expect(existsSync(originDirectory)).toBe(true)
    expect(existsSync(join(replacement, "marker"))).toBe(true)
    expect(await checkIsolatedOriginExpiry({ directory: stateDirectory, clock })).toMatchObject({
      due: true,
      discarded: false,
    })
    expect(audit).toEqual([
      expect.objectContaining({ decision: "denied", reason: "target_is_symlink" }),
    ])
  })

  it("refuses when the active target path does not exist without removing the origin", async () => {
    const { root, stateDirectory, originDirectory, clock } = await setup()
    clock.advance(7 * 24 * 60 * 60 * 1000 + 1)
    const audit: unknown[] = []
    expect(
      await discardIsolatedOrigin({
        directory: stateDirectory,
        originId: "origin-2026-12-24",
        clock,
        activeTargetPath: join(root, "typo-active"),
        confirmation: {
          kind: "origin-discard",
          originId: "origin-2026-12-24",
          owner: "Synthetic Owner",
          confirmedAt: "2026-12-31T10:00:00.000Z",
        },
        audit: (entry) => audit.push(entry),
      })
    ).toEqual({ discarded: false, reason: "active_target_unavailable" })
    expect(existsSync(originDirectory)).toBe(true)
    expect(audit).toEqual([
      expect.objectContaining({ decision: "denied", reason: "active_target_unavailable" }),
    ])
  })

  it("reports removal_unverified when the remover leaves the origin present", async () => {
    const { stateDirectory, originDirectory, activeDirectory, clock } = await setup()
    clock.advance(7 * 24 * 60 * 60 * 1000 + 1)
    const audit: unknown[] = []
    const result = await discardIsolatedOrigin({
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
      removeOrigin: () => undefined,
      audit: (entry) => audit.push(entry),
    })
    expect(result).toEqual({ discarded: false, reason: "removal_unverified" })
    expect(existsSync(originDirectory)).toBe(true)
    expect(await checkIsolatedOriginExpiry({ directory: stateDirectory, clock })).toMatchObject({
      due: true,
      discarded: false,
    })
    expect(audit).toEqual([
      expect.objectContaining({
        decision: "denied",
        reason: "removal_unverified",
        result: "failed",
      }),
    ])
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

  it("refuses equal, ancestor, descendant and symlink aliases of the active database in both directions", async () => {
    const cases = ["equal", "ancestor", "descendant", "origin-symlink", "active-symlink"] as const
    for (const kind of cases) {
      const root = makeRoot()
      const stateDirectory = join(root, "state")
      const originDirectory = join(root, "origin")
      const activeDirectory = join(root, "active")
      mkdirSync(originDirectory, { recursive: true })
      mkdirSync(activeDirectory, { recursive: true })
      writeFileSync(join(originDirectory, "origin-data"), "origin")
      writeFileSync(join(activeDirectory, "active-data"), "active")
      let targetPath = originDirectory
      let activeTargetPath = activeDirectory
      if (kind === "equal") {
        targetPath = activeDirectory
      } else if (kind === "ancestor") {
        const parent = join(root, "origin-parent")
        const activeChild = join(parent, "active-child")
        mkdirSync(activeChild, { recursive: true })
        writeFileSync(join(activeChild, "active-data"), "active")
        targetPath = parent
        activeTargetPath = activeChild
      } else if (kind === "descendant") {
        targetPath = join(activeDirectory, "origin-child")
        mkdirSync(targetPath, { recursive: true })
        writeFileSync(join(targetPath, "origin-data"), "origin")
      } else if (kind === "origin-symlink") {
        const link = join(root, "origin-link")
        symlinkSync(activeDirectory, link)
        targetPath = link
      } else {
        const link = join(root, "active-link")
        symlinkSync(originDirectory, link)
        activeTargetPath = link
      }
      const clock = new ManualClock("2026-12-24T10:00:00.000Z")
      await expect(
        registerIsolatedOrigin({
          directory: join(root, "guarded-state"),
          originId: `guard-${kind}`,
          targetPath,
          activeTargetPath,
          clock,
        }),
        `register ${kind}`
      ).rejects.toThrow("origin target is the active database")
      if (kind === "origin-symlink") {
        await expect(
          registerIsolatedOrigin({
            directory: stateDirectory,
            originId: `origin-${kind}`,
            targetPath,
            clock,
          }),
          `register symlink ${kind}`
        ).rejects.toThrow(/symbolic link/)
        expect(existsSync(join(stateDirectory, "origin.json"))).toBe(false)
        continue
      }
      await registerIsolatedOrigin({
        directory: stateDirectory,
        originId: `origin-${kind}`,
        targetPath,
        clock,
      })
      clock.advance(7 * 24 * 60 * 60 * 1000 + 1)
      const audit: unknown[] = []
      const result = await discardIsolatedOrigin({
        directory: stateDirectory,
        originId: `origin-${kind}`,
        clock,
        activeTargetPath,
        confirmation: {
          kind: "origin-discard",
          originId: `origin-${kind}`,
          owner: "Synthetic Owner",
          confirmedAt: "2026-12-31T10:00:00.000Z",
        },
        audit: (entry) => audit.push(entry),
      })
      expect(result, kind).toEqual({ discarded: false, reason: "target_is_active_database" })
      expect(existsSync(activeTargetPath), kind).toBe(true)
      expect(
        existsSync(
          join(activeTargetPath, kind === "active-symlink" ? "origin-data" : "active-data")
        ),
        kind
      ).toBe(true)
      expect(existsSync(join(originDirectory, "origin-data")), kind).toBe(true)
      expect(audit, kind).toEqual([
        expect.objectContaining({
          decision: "denied",
          reason: "target_is_active_database",
        }),
      ])
    }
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

  it("clears removalStartedAt when removal fails with the target present so later disappearance is target_missing", async () => {
    const { stateDirectory, originDirectory, activeDirectory, clock } = await setup()
    clock.advance(7 * 24 * 60 * 60 * 1000 + 1)
    const confirmation = {
      kind: "origin-discard" as const,
      originId: "origin-2026-12-24",
      owner: "Synthetic Owner",
      confirmedAt: "2026-12-31T10:00:00.000Z",
    }
    expect(
      await discardIsolatedOrigin({
        directory: stateDirectory,
        originId: "origin-2026-12-24",
        clock,
        activeTargetPath: activeDirectory,
        confirmation,
        removeOrigin: () => {
          throw new Error("volume busy")
        },
      })
    ).toEqual({ discarded: false, reason: "removal_failed" })
    const stateAfterFailure = JSON.parse(
      readFileSync(join(stateDirectory, "origin.json"), "utf8")
    ) as { removalStartedAt?: unknown; discardedAt: unknown }
    expect(
      stateAfterFailure.removalStartedAt === null ||
        stateAfterFailure.removalStartedAt === undefined
    ).toBe(true)
    expect(stateAfterFailure.discardedAt).toBeNull()
    expect(existsSync(join(originDirectory, "data"))).toBe(true)
    rmSync(originDirectory, { recursive: true, force: true })
    expect(
      await discardIsolatedOrigin({
        directory: stateDirectory,
        originId: "origin-2026-12-24",
        clock,
        activeTargetPath: activeDirectory,
        confirmation,
      })
    ).toEqual({ discarded: false, reason: "target_missing" })
  })

  it("refuses an ancestor symlink swap, a replaced directory or a different filesystem identity with data intact", async () => {
    const { root, stateDirectory, originDirectory, activeDirectory, clock } = await setup()
    clock.advance(7 * 24 * 60 * 60 * 1000 + 1)
    const confirmation = {
      kind: "origin-discard" as const,
      originId: "origin-2026-12-24",
      owner: "Synthetic Owner",
      confirmedAt: "2026-12-31T10:00:00.000Z",
    }

    // Replace the registered directory by a fresh directory at the same path (different dev/ino).
    const moved = join(root, "origin-moved")
    renameSync(originDirectory, moved)
    mkdirSync(originDirectory, { recursive: true })
    writeFileSync(join(originDirectory, "marker"), "impostor")
    const replacedAudit: unknown[] = []
    expect(
      await discardIsolatedOrigin({
        directory: stateDirectory,
        originId: "origin-2026-12-24",
        clock,
        activeTargetPath: activeDirectory,
        confirmation,
        audit: (entry) => replacedAudit.push(entry),
      })
    ).toEqual({ discarded: false, reason: "target_identity_mismatch" })
    expect(existsSync(join(originDirectory, "marker"))).toBe(true)
    expect(existsSync(join(moved, "data"))).toBe(true)
    expect(replacedAudit).toEqual([
      expect.objectContaining({ decision: "denied", reason: "target_identity_mismatch" }),
    ])

    // Swap an ancestor directory for a symlink to another tree with the same basename.
    const ancestorRoot = join(root, "ancestor-swap")
    const container = join(ancestorRoot, "container")
    const target = join(container, "origin-volume")
    const active = join(root, "active-swap")
    mkdirSync(target, { recursive: true })
    mkdirSync(active, { recursive: true })
    writeFileSync(join(target, "marker"), "registered")
    const swapClock = new ManualClock("2026-12-24T10:00:00.000Z")
    await registerIsolatedOrigin({
      directory: join(root, "ancestor-state"),
      originId: "ancestor-origin",
      targetPath: target,
      activeTargetPath: active,
      clock: swapClock,
    })
    swapClock.advance(7 * 24 * 60 * 60 * 1000 + 1)
    const otherParent = join(ancestorRoot, "other-parent")
    const otherTarget = join(otherParent, "origin-volume")
    mkdirSync(otherTarget, { recursive: true })
    writeFileSync(join(otherTarget, "marker"), "same-basename-other-tree")
    const originalParent = join(ancestorRoot, "original-parent")
    renameSync(container, originalParent)
    symlinkSync(otherParent, container)
    const swappedAudit: unknown[] = []
    expect(
      await discardIsolatedOrigin({
        directory: join(root, "ancestor-state"),
        originId: "ancestor-origin",
        clock: swapClock,
        activeTargetPath: active,
        confirmation: {
          kind: "origin-discard",
          originId: "ancestor-origin",
          owner: "Synthetic Owner",
          confirmedAt: "2026-12-31T10:00:00.000Z",
        },
        audit: (entry) => swappedAudit.push(entry),
      })
    ).toEqual({ discarded: false, reason: "target_identity_mismatch" })
    expect(existsSync(join(target, "marker"))).toBe(true)
    expect(existsSync(join(otherTarget, "marker"))).toBe(true)
    expect(swappedAudit).toEqual([
      expect.objectContaining({ decision: "denied", reason: "target_identity_mismatch" }),
    ])
  })

  it("writes durable audit.jsonl with mode 0600 and no PII across refusal, failure and success", async () => {
    const { stateDirectory, originDirectory, activeDirectory, clock } = await setup()
    clock.advance(7 * 24 * 60 * 60 * 1000 + 1)
    const confirmation = {
      kind: "origin-discard" as const,
      originId: "origin-2026-12-24",
      owner: "Synthetic Owner",
      confirmedAt: "2026-12-31T10:00:00.000Z",
    }
    await discardIsolatedOrigin({
      directory: stateDirectory,
      originId: "origin-2026-12-24",
      clock,
      activeTargetPath: activeDirectory,
      confirmation: undefined,
    })
    await discardIsolatedOrigin({
      directory: stateDirectory,
      originId: "origin-2026-12-24",
      clock,
      activeTargetPath: activeDirectory,
      confirmation,
      removeOrigin: () => {
        throw new Error("volume busy")
      },
    })
    await discardIsolatedOrigin({
      directory: stateDirectory,
      originId: "origin-2026-12-24",
      clock,
      activeTargetPath: activeDirectory,
      confirmation,
    })
    const auditPath = join(stateDirectory, "audit.jsonl")
    expect(statSync(auditPath).mode & 0o777).toBe(0o600)
    const entries = readFileSync(auditPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(entries).toEqual([
      expect.objectContaining({ decision: "denied", reason: "confirmation_required" }),
      expect.objectContaining({
        decision: "denied",
        reason: "removal_failed",
        result: "failed",
      }),
      expect.objectContaining({ decision: "allowed", result: "removed" }),
    ])
    expect(readFileSync(auditPath, "utf8")).not.toMatch(/Synthetic|example\.com|person@example/)
    expect(existsSync(originDirectory)).toBe(false)
  })

  it("records the success audit before discardedAt and requires a later confirmation after an audit failure", async () => {
    const { stateDirectory, originDirectory, activeDirectory, clock } = await setup()
    clock.advance(7 * 24 * 60 * 60 * 1000 + 1)
    const confirmation = {
      kind: "origin-discard" as const,
      originId: "origin-2026-12-24",
      owner: "Synthetic Owner",
      confirmedAt: "2026-12-31T10:00:00.000Z",
    }
    const auditPath = join(stateDirectory, "audit.jsonl")
    mkdirSync(auditPath)
    expect(
      await discardIsolatedOrigin({
        directory: stateDirectory,
        originId: "origin-2026-12-24",
        clock,
        activeTargetPath: activeDirectory,
        confirmation,
      })
    ).toEqual({ discarded: false, reason: "audit_failed" })
    expect(existsSync(originDirectory)).toBe(false)
    const afterAuditFailure = JSON.parse(
      readFileSync(join(stateDirectory, "origin.json"), "utf8")
    ) as { discardedAt: unknown; removalStartedAt?: string | null }
    expect(afterAuditFailure.discardedAt).toBeNull()
    expect(afterAuditFailure.removalStartedAt).toBe("2026-12-31T10:00:00.001Z")
    rmSync(auditPath, { recursive: true, force: true })
    expect(
      await discardIsolatedOrigin({
        directory: stateDirectory,
        originId: "origin-2026-12-24",
        clock,
        activeTargetPath: activeDirectory,
        confirmation,
      })
    ).toEqual({ discarded: false, reason: "confirmation_predates_removal" })
    clock.advance(1_000)
    const successAudit: unknown[] = []
    expect(
      await discardIsolatedOrigin({
        directory: stateDirectory,
        originId: "origin-2026-12-24",
        clock,
        activeTargetPath: activeDirectory,
        confirmation: { ...confirmation, confirmedAt: "2026-12-31T10:00:01.000Z" },
        audit: (entry) => successAudit.push(entry),
      })
    ).toEqual({ discarded: true })
    expect(successAudit).toEqual([
      expect.objectContaining({ decision: "allowed", result: "removed" }),
    ])
    const durable = readFileSync(auditPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(durable).toEqual([
      expect.objectContaining({ decision: "denied", reason: "confirmation_predates_removal" }),
      expect.objectContaining({ decision: "allowed", result: "removed" }),
    ])
    expect(JSON.parse(readFileSync(join(stateDirectory, "origin.json"), "utf8"))).toMatchObject({
      discardedAt: "2026-12-31T10:00:01.001Z",
      removalStartedAt: null,
    })
  })

  it("never discards a legacy state without dev/ino until an audited identity recovery with new confirmation", async () => {
    const { stateDirectory, originDirectory, activeDirectory, clock } = await setup()
    clock.advance(7 * 24 * 60 * 60 * 1000 + 1)
    const statePath = join(stateDirectory, "origin.json")
    const legacy = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>
    delete legacy.targetDev
    delete legacy.targetIno
    writeFileSync(statePath, JSON.stringify(legacy), { mode: 0o600 })
    const discardConfirmation = {
      kind: "origin-discard" as const,
      originId: "origin-2026-12-24",
      owner: "Synthetic Owner",
      confirmedAt: "2026-12-31T10:00:00.000Z",
    }
    expect(
      await discardIsolatedOrigin({
        directory: stateDirectory,
        originId: "origin-2026-12-24",
        clock,
        activeTargetPath: activeDirectory,
        confirmation: discardConfirmation,
      })
    ).toEqual({ discarded: false, reason: "target_identity_unavailable" })
    expect(existsSync(join(originDirectory, "data"))).toBe(true)
    expect(
      await recoverLegacyOriginIdentity({
        directory: stateDirectory,
        originId: "origin-2026-12-24",
        clock,
        activeTargetPath: activeDirectory,
        confirmation: undefined,
      })
    ).toEqual({ recovered: false, reason: "confirmation_required" })
    expect(
      await recoverLegacyOriginIdentity({
        directory: stateDirectory,
        originId: "origin-2026-12-24",
        clock,
        activeTargetPath: originDirectory,
        confirmation: {
          kind: "origin-identity",
          originId: "origin-2026-12-24",
          owner: "Synthetic Owner",
          confirmedAt: "2026-12-31T10:00:00.000Z",
        },
      })
    ).toEqual({ recovered: false, reason: "target_is_active_database" })
    const recoveryAudit: unknown[] = []
    const recovered = await recoverLegacyOriginIdentity({
      directory: stateDirectory,
      originId: "origin-2026-12-24",
      clock,
      activeTargetPath: activeDirectory,
      confirmation: {
        kind: "origin-identity",
        originId: "origin-2026-12-24",
        owner: "Synthetic Owner",
        confirmedAt: "2026-12-31T10:00:00.000Z",
      },
      audit: (entry) => recoveryAudit.push(entry),
    })
    expect(recovered).toMatchObject({ recovered: true })
    expect(recoveryAudit).toEqual([
      expect.objectContaining({
        action: "origin.identity",
        decision: "allowed",
        result: "identity-recorded",
      }),
    ])
    expect(
      await discardIsolatedOrigin({
        directory: stateDirectory,
        originId: "origin-2026-12-24",
        clock,
        activeTargetPath: activeDirectory,
        confirmation: discardConfirmation,
      })
    ).toEqual({ discarded: true })
    expect(existsSync(originDirectory)).toBe(false)
  })

  it("does not duplicate the success audit when retrying after a crash between audit and state write", async () => {
    const { stateDirectory, originDirectory, activeDirectory, clock } = await setup()
    clock.advance(7 * 24 * 60 * 60 * 1000 + 1)
    const confirmation = {
      kind: "origin-discard" as const,
      originId: "origin-2026-12-24",
      owner: "Synthetic Owner",
      confirmedAt: "2026-12-31T10:00:00.000Z",
    }
    expect(
      await discardIsolatedOrigin({
        directory: stateDirectory,
        originId: "origin-2026-12-24",
        clock,
        activeTargetPath: activeDirectory,
        confirmation,
        removeOrigin: () => {
          rmSync(originDirectory, { recursive: true, force: true })
          throw new Error("crash after removal")
        },
      })
    ).toEqual({ discarded: false, reason: "removal_failed" })
    const state = JSON.parse(readFileSync(join(stateDirectory, "origin.json"), "utf8")) as {
      targetPath: string
      removalStartedAt: string
    }
    const crashAudit = {
      action: "origin.discard",
      originId: "origin-2026-12-24",
      target: state.targetPath,
      decision: "allowed",
      confirmedAt: confirmation.confirmedAt,
      occurredAt: "2026-12-31T10:00:00.001Z",
      result: "removed",
    }
    writeFileSync(join(stateDirectory, "audit.jsonl"), `${JSON.stringify(crashAudit)}\n`, {
      mode: 0o600,
    })
    clock.advance(1_000)
    expect(
      await discardIsolatedOrigin({
        directory: stateDirectory,
        originId: "origin-2026-12-24",
        clock,
        activeTargetPath: activeDirectory,
        confirmation: { ...confirmation, confirmedAt: "2026-12-31T10:00:01.000Z" },
      })
    ).toEqual({ discarded: true })
    const entries = readFileSync(join(stateDirectory, "audit.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ decision: "allowed", result: "removed" })
    expect(JSON.parse(readFileSync(join(stateDirectory, "origin.json"), "utf8"))).toMatchObject({
      discardedAt: "2026-12-31T10:00:00.001Z",
      removalStartedAt: null,
    })
  })
})
