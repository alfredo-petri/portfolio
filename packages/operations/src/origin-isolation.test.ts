import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { ManualClock, type Clock } from "./clock.ts"
import { directoryIdentity, type TreeSummary } from "./filesystem-isolation.ts"
import {
  auditOriginRefusal,
  checkIsolatedOriginExpiry,
  discardIsolatedOrigin,
  provenDiscard,
  recoverLegacyOriginIdentity,
  registerIsolatedOrigin,
  summarizeOrigin,
  type IsolatedOriginAlert,
} from "./origin-isolation.ts"

// Runs after the last verification of the origin, right before its first entry is removed.
let beforeRemoval: () => void = () => undefined
vi.mock("./filesystem-isolation.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./filesystem-isolation.ts")>()
  const removeThroughQuarantine: typeof original.removeThroughQuarantine = (options) =>
    original.removeThroughQuarantine({
      ...options,
      onVerified: () => {
        options.onVerified()
        beforeRemoval()
      },
    })
  return { ...original, removeThroughQuarantine }
})

const roots: string[] = []
afterEach(() => {
  beforeRemoval = () => undefined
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

  it("limits the retention to 366 days and still protects a state recorded with more", async () => {
    const { root, originDirectory, activeDirectory, clock } = await setup()
    const register = (directory: string, retentionDays: number) =>
      registerIsolatedOrigin({
        directory,
        originId: "origin-limit",
        targetPath: originDirectory,
        activeTargetPath: activeDirectory,
        retentionDays,
        clock,
      })
    const refused = join(root, "refused")
    await expect(register(refused, 367)).rejects.toThrow(
      "origin retention days must be at most 366"
    )
    expect(existsSync(refused)).toBe(false)
    const accepted = join(root, "accepted")
    const state = await register(accepted, 366)
    expect(state.discardAfter).toBe("2027-12-25T10:00:00.000Z")
    expect(await checkIsolatedOriginExpiry({ directory: accepted, clock })).toMatchObject({
      due: false,
      overlong: false,
    })

    // Written by a version without the limit.
    writeFileSync(
      join(accepted, "origin.json"),
      JSON.stringify({ ...state, discardAfter: "2028-12-24T10:00:00.000Z" })
    )
    expect(await checkIsolatedOriginExpiry({ directory: accepted, clock })).toMatchObject({
      due: false,
      overlong: true,
    })
    clock.advance(400 * 24 * 60 * 60 * 1000)
    expect(
      await discardIsolatedOrigin({
        directory: accepted,
        originId: "origin-limit",
        clock,
        activeTargetPath: activeDirectory,
        confirmation: {
          kind: "origin-discard",
          originId: "origin-limit",
          owner: "owner",
          confirmedAt: "2027-12-26T10:00:00.000Z",
        },
      })
    ).toEqual({ discarded: false, reason: "retention_period_not_elapsed" })
    expect(existsSync(originDirectory)).toBe(true)
  })

  it("discards only the tree and the state that the simulation showed", async () => {
    const { stateDirectory, originDirectory, activeDirectory, clock, origin } = await setup()
    // Below the first level, where the recorded identity does not see the change.
    const nested = join(originDirectory, "base", "1")
    mkdirSync(join(originDirectory, "base"))
    writeFileSync(nested, "before")
    writeFileSync(
      join(stateDirectory, "origin.json"),
      JSON.stringify({
        ...origin,
        targetFingerprint: directoryIdentity(originDirectory)!.fingerprint,
      })
    )
    clock.advance(7 * 24 * 60 * 60 * 1000)
    const discard = (expectedTree: TreeSummary | null) =>
      discardIsolatedOrigin({
        directory: stateDirectory,
        originId: origin.originId,
        clock,
        activeTargetPath: activeDirectory,
        confirmation: {
          kind: "origin-discard",
          originId: origin.originId,
          owner: "owner",
          confirmedAt: "2026-12-31T10:00:00.000Z",
        },
        expectedTree,
      })
    const shown = summarizeOrigin(origin)
    writeFileSync(nested, "after!")
    expect(await discard(shown)).toEqual({ discarded: false, reason: "target_changed" })
    expect(await discard(null)).toEqual({ discarded: false, reason: "target_changed" })
    expect(readFileSync(nested, "utf8")).toBe("after!")
    expect(await discard(summarizeOrigin(origin))).toEqual({ discarded: true })
    expect(existsSync(originDirectory)).toBe(false)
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

describe("isolated origin recovery after interrupted or changed states (Spec 004, 8.2, T41)", () => {
  const ORIGIN_ID = "origin-2026-12-24"
  const discardConfirmation = {
    kind: "origin-discard" as const,
    originId: ORIGIN_ID,
    owner: "Synthetic Owner",
    confirmedAt: "2026-12-31T10:00:01.000Z",
  }
  const expired = async () => {
    const context = await setup()
    context.clock.advance(7 * 24 * 60 * 60 * 1000 + 2_000)
    const statePath = join(context.stateDirectory, "origin.json")
    const auditPath = join(context.stateDirectory, "audit.jsonl")
    const base = {
      directory: context.stateDirectory,
      originId: ORIGIN_ID,
      clock: context.clock,
      activeTargetPath: context.activeDirectory,
    }
    return {
      ...context,
      auditPath,
      base,
      readState: () => JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>,
      patchState: (change: Record<string, unknown>) => {
        const state = { ...JSON.parse(readFileSync(statePath, "utf8")), ...change }
        writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 })
      },
      discard: () => discardIsolatedOrigin({ ...base, confirmation: discardConfirmation }),
    }
  }

  it("clears an old removal attempt when the identity is recovered, so a moved origin is target_missing", async () => {
    const { root, originDirectory, base, patchState, readState, discard } = await expired()
    patchState({
      targetDev: undefined,
      targetIno: undefined,
      removalStartedAt: "2026-12-31T09:00:00.000Z",
    })
    expect(
      await recoverLegacyOriginIdentity({
        ...base,
        confirmation: { ...discardConfirmation, kind: "origin-identity" },
      })
    ).toMatchObject({ recovered: true })
    expect(readState().removalStartedAt).toBeNull()
    const moved = join(root, "origin-moved")
    renameSync(originDirectory, moved)
    expect(await discard()).toEqual({ discarded: false, reason: "target_missing" })
    expect(readFileSync(join(moved, "data"), "utf8")).toBe("origin")
  })

  it("recovers a changed device number only for the same inode and the identity the owner confirms", async () => {
    const { originDirectory, activeDirectory, auditPath, base, patchState, readState, discard } =
      await expired()
    const { targetDev, targetIno } = readState() as { targetDev: string; targetIno: string }
    patchState({ targetDev: "999999", removalStartedAt: "2026-12-31T09:00:00.000Z" })
    expect(await discard()).toEqual({ discarded: false, reason: "target_identity_mismatch" })
    const recover = (confirmation: object | undefined, activeTargetPath = activeDirectory) =>
      recoverLegacyOriginIdentity({
        ...base,
        activeTargetPath,
        confirmation: confirmation as never,
      })
    const change = {
      ...discardConfirmation,
      kind: "origin-identity-change",
      targetDev,
      targetIno,
    }
    expect(await recover(undefined)).toMatchObject({ reason: "confirmation_required" })
    expect(await recover({ ...discardConfirmation, kind: "origin-identity" })).toMatchObject({
      reason: "confirmation_kind_invalid",
    })
    expect(await recover({ ...change, targetDev: "999998" })).toMatchObject({
      reason: "confirmation_identity_mismatch",
    })
    expect(await recover(change, originDirectory)).toMatchObject({
      reason: "target_is_active_database",
    })
    // The active database reaches the origin through a tablespace link.
    symlinkSync(originDirectory, join(activeDirectory, "tablespace"))
    expect(await recover(change)).toMatchObject({ reason: "target_is_active_database" })
    rmSync(join(activeDirectory, "tablespace"))
    expect(await recover(change)).toMatchObject({
      recovered: true,
      state: { targetDev, targetIno, removalStartedAt: null },
    })
    expect(readFileSync(auditPath, "utf8").trim().split("\n").at(-1)).toContain(
      '"reason":"filesystem_device_changed"'
    )
    expect(await recover(change)).toEqual({
      recovered: false,
      reason: "identity_already_recorded",
    })
    expect(await discard()).toEqual({ discarded: true })
    expect(existsSync(originDirectory)).toBe(false)
  })

  it("never recovers another directory as the registered origin, even with the owner confirmation", async () => {
    const { root, originDirectory, base, patchState, discard } = await expired()
    renameSync(originDirectory, join(root, "origin-moved"))
    mkdirSync(originDirectory)
    writeFileSync(join(originDirectory, "data"), "someone else")
    patchState({ targetDev: "999999" })
    const stat = statSync(originDirectory, { bigint: true })
    expect(
      await recoverLegacyOriginIdentity({
        ...base,
        confirmation: {
          ...discardConfirmation,
          kind: "origin-identity-change",
          targetDev: stat.dev.toString(),
          targetIno: stat.ino.toString(),
        },
      })
    ).toEqual({ recovered: false, reason: "target_identity_mismatch" })
    expect(await discard()).toEqual({ discarded: false, reason: "target_identity_mismatch" })
    expect(readFileSync(join(originDirectory, "data"), "utf8")).toBe("someone else")
  })

  it.each([
    ["an unfinished entry", '{"action":"origin.discard","originId":"origin-2026'],
    ["a denied entry without its line break", '{"action":"origin.discard","decision":"denied"}'],
  ])("keeps the success audit readable and unique after %s", async (_label, fragment) => {
    const { auditPath, discard } = await expired()
    writeFileSync(auditPath, fragment, { mode: 0o600 })
    expect(await discard()).toEqual({ discarded: true })
    const lines = readFileSync(auditPath, "utf8").split("\n")
    expect(lines).toHaveLength(3)
    expect(lines[0]).toBe(fragment)
    expect(JSON.parse(lines[1]!)).toMatchObject({ decision: "allowed", result: "removed" })
    expect(lines[2]).toBe("")
  })

  it("reuses a success entry that only lacks its line break", async () => {
    const { auditPath, originDirectory, patchState, discard } = await expired()
    rmSync(originDirectory, { recursive: true })
    const parent = statSync(dirname(originDirectory), { bigint: true })
    patchState({
      removalStartedAt: "2026-12-31T09:00:00.000Z",
      parentIno: parent.ino.toString(),
      parentBirthtime: parent.birthtimeNs.toString(),
    })
    const success = JSON.stringify({
      action: "origin.discard",
      originId: ORIGIN_ID,
      target: originDirectory,
      decision: "allowed",
      confirmedAt: "2026-12-31T09:00:00.000Z",
      occurredAt: "2026-12-31T09:00:00.000Z",
      result: "removed",
    })
    writeFileSync(auditPath, success, { mode: 0o600 })
    expect(await discard()).toEqual({ discarded: true })
    expect(readFileSync(auditPath, "utf8")).toBe(success)
  })

  // --- the clock is the active database, and it may not answer
  const linesOf = (auditPath: string): Array<Record<string, unknown>> =>
    existsSync(auditPath)
      ? readFileSync(auditPath, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : []
  const BROKEN: ReadonlyArray<readonly [string, Clock]> = [
    ["fails", { now: () => Promise.reject(new Error("SENTINEL")) }],
    ["answers no instant", { now: async () => new Date(Number.NaN) }],
  ]
  const undated = (originDirectory: string, action: string) => ({
    ...{ action, originId: ORIGIN_ID, target: originDirectory, decision: "denied" },
    ...{ reason: "clock_unavailable", clock: "unavailable" },
  })

  it.each(BROKEN)(
    "refuses and records an attempt without an instant when the clock %s",
    async (_, clock) => {
      const { originDirectory, auditPath, base, readState } = await expired()
      const before = readState()
      const seen: unknown[] = []
      const discard = { ...base, clock, confirmation: discardConfirmation }
      const recover = {
        ...{ ...base, clock },
        confirmation: { ...discardConfirmation, kind: "origin-identity" as const },
      }
      // A simulation says the same, and leaves nothing behind.
      expect(await discardIsolatedOrigin({ ...discard, simulate: true })).toEqual({
        ...{ discarded: false, reason: "clock_unavailable" },
      })
      expect(await recoverLegacyOriginIdentity({ ...recover, simulate: true })).toEqual({
        ...{ recovered: false, reason: "clock_unavailable" },
      })
      expect(existsSync(auditPath)).toBe(false)
      const audit = (entry: unknown): void => void seen.push(entry)
      expect(await discardIsolatedOrigin({ ...discard, audit })).toEqual({
        ...{ discarded: false, reason: "clock_unavailable" },
      })
      expect(await recoverLegacyOriginIdentity({ ...recover, audit })).toEqual({
        ...{ recovered: false, reason: "clock_unavailable" },
      })
      const expected = [
        undated(originDirectory, "origin.discard"),
        undated(originDirectory, "origin.identity"),
      ]
      expect([linesOf(auditPath), seen]).toEqual([expected, expected])
      expect(readFileSync(auditPath, "utf8")).not.toMatch(/\d{4}-\d\d-\d\dT|SENTINEL|Synthetic/)
      expect([readState(), existsSync(originDirectory)]).toEqual([before, true])
    }
  )

  it("does nothing when a refusal without an instant cannot be written", async () => {
    const { originDirectory, auditPath, base, readState } = await expired()
    const before = readState()
    mkdirSync(auditPath)
    const attempt = { ...base, clock: BROKEN[0]![1], confirmation: discardConfirmation }
    await expect(discardIsolatedOrigin(attempt)).rejects.toThrow()
    expect([readState(), existsSync(originDirectory)]).toEqual([before, true])
  })

  it("never takes an entry without an instant for a discard, whatever it says", async () => {
    const { originDirectory, auditPath, patchState, readState, discard } = await expired()
    const absent = undated(originDirectory, "origin.discard")
    const forged = { ...absent, reason: undefined, decision: "allowed", result: "removed" }
    const lines = [
      absent,
      forged,
      { ...forged, occurredAt: "2026-12-30T10:00:00.000Z" },
      { ...forged, clock: undefined },
      { ...forged, clock: undefined, occurredAt: null },
    ].map((entry) => JSON.stringify(entry))
    writeFileSync(auditPath, `${lines.join("\n")}\n`, { mode: 0o600 })
    // Without the origin, only a removal that began and a later confirmation prove anything.
    renameSync(originDirectory, `${originDirectory}-moved`)
    expect(await discard()).toEqual({ discarded: false, reason: "target_missing" })
    expect(readState().discardedAt).toBeNull()
    rmSync(`${originDirectory}-moved`, { recursive: true })
    const parent = statSync(dirname(originDirectory), { bigint: true })
    patchState({
      removalStartedAt: "2026-12-31T09:00:00.000Z",
      parentIno: parent.ino.toString(),
      parentBirthtime: parent.birthtimeNs.toString(),
    })
    expect(await discard()).toEqual({ discarded: true })
    // It wrote its own success, with its own instant.
    expect(linesOf(auditPath).slice(lines.length)).toEqual([
      expect.objectContaining({ decision: "denied", reason: "target_missing" }),
      expect.objectContaining({ result: "removed", occurredAt: "2026-12-31T10:00:02.000Z" }),
    ])
    expect(readState().discardedAt).toBe("2026-12-31T10:00:02.000Z")
  })

  it("resumes a discard that was audited before attempts without a clock, with its first instant", async () => {
    const { stateDirectory, originDirectory, auditPath, base, patchState, readState, discard } =
      await expired()
    rmSync(originDirectory, { recursive: true })
    const parent = statSync(dirname(originDirectory), { bigint: true })
    const success = {
      ...{ action: "origin.discard", originId: ORIGIN_ID, target: originDirectory },
      ...{ decision: "allowed", confirmedAt: "2026-12-31T09:00:00.000Z" },
      ...{ occurredAt: "2026-12-31T09:00:01.000Z", result: "removed" },
    }
    patchState({
      removalStartedAt: "2026-12-31T09:00:00.000Z",
      parentIno: parent.ino.toString(),
      parentBirthtime: parent.birthtimeNs.toString(),
    })
    writeFileSync(auditPath, `${JSON.stringify(success)}\n`, { mode: 0o600 })
    expect(provenDiscard(stateDirectory)).toBeNull()
    const attempt = { ...base, clock: BROKEN[0]![1], confirmation: discardConfirmation }
    expect(await discardIsolatedOrigin(attempt)).toMatchObject({ reason: "clock_unavailable" })
    expect(await discard()).toEqual({ discarded: true })
    expect(readState().discardedAt).toBe(success.occurredAt)
    expect(linesOf(auditPath)).toEqual([success, undated(originDirectory, "origin.discard")])
    // Trying again after the success adds a refusal, and what proves the discard stays the same.
    expect(await discard()).toEqual({ discarded: false, reason: "already_discarded" })
    expect(linesOf(auditPath).at(-1)).toMatchObject({ reason: "already_discarded" })
    expect(provenDiscard(stateDirectory)).toEqual(success)
  })

  it.each<readonly [string, Record<string, unknown>]>([
    ["another action", { action: "origin.identity" }],
    ["another origin", { originId: "origin-other" }],
    ["another target", { target: "/elsewhere" }],
    ["a refusal", { decision: "denied" }],
    ["a failure", { result: "failed" }],
    ["another instant", { occurredAt: "2026-12-31T10:00:03.000Z" }],
    ["no instant", { occurredAt: undefined }],
    ["no clock", { clock: "unavailable" }],
  ])("does not prove a discard with an entry of %s", async (_label, change) => {
    const { stateDirectory, auditPath, discard } = await expired()
    expect(await discard()).toEqual({ discarded: true })
    const [entry] = linesOf(auditPath)
    expect(provenDiscard(stateDirectory)).toEqual(entry)
    const other = JSON.stringify({ ...entry, ...change, note: '"result":"removed"' })
    writeFileSync(auditPath, `${other}\n`, { mode: 0o600 })
    expect(provenDiscard(stateDirectory)).toBeNull()
    // The right one counts wherever it is, also with something else after it.
    writeFileSync(auditPath, `${other}\n${JSON.stringify(entry)}\n{"half\n${other}\n`, {
      mode: 0o600,
    })
    expect(provenDiscard(stateDirectory)).toEqual(entry)
  })

  it("records a refusal of the caller with the instant of the clock, and only words of its own", async () => {
    const { stateDirectory, originDirectory, auditPath, clock, base } = await expired()
    const refusal = { directory: stateDirectory, action: "origin.discard" as const, clock }
    await auditOriginRefusal({ ...refusal, reason: "confirmation_code_mismatch" })
    await auditOriginRefusal({ ...refusal, reason: "target_in_use", clock: null })
    const about = { action: "origin.discard", originId: ORIGIN_ID, target: originDirectory }
    expect(linesOf(auditPath)).toEqual([
      {
        ...{ ...about, decision: "denied", reason: "confirmation_code_mismatch" },
        occurredAt: "2026-12-31T10:00:02.000Z",
      },
      undated(originDirectory, "origin.discard"),
    ])
    for (const reason of ["", "with spaces", "SENTINEL", "a\nb", "x".repeat(65), "e@example.com"]) {
      await expect(auditOriginRefusal({ ...refusal, reason })).rejects.toThrow(
        "origin refusal reason is invalid"
      )
    }
    expect(linesOf(auditPath)).toHaveLength(2)
    // The name that somebody asked for is not the one of the origin, and it is not repeated.
    expect(
      await discardIsolatedOrigin({
        ...base,
        originId: "SENTINEL",
        confirmation: discardConfirmation,
      })
    ).toEqual({ discarded: false, reason: "origin_mismatch" })
    expect(linesOf(auditPath).at(-1)).toMatchObject({ ...about, reason: "origin_mismatch" })
  })

  it("resumes an interrupted removal from its quarantine and never reports moved data as removed", async () => {
    const interrupted = async () => {
      const context = await expired()
      const quarantinePath = join(context.root, ".portfolio-discard-test")
      renameSync(context.originDirectory, quarantinePath)
      context.patchState({ quarantinePath, removalStartedAt: null })
      return { ...context, quarantinePath }
    }
    const resumed = await interrupted()
    expect(await resumed.discard()).toEqual({ discarded: true })
    expect(existsSync(resumed.quarantinePath)).toBe(false)
    expect(resumed.readState()).toMatchObject({ quarantinePath: null, removalStartedAt: null })

    const moved = await interrupted()
    renameSync(moved.quarantinePath, join(moved.root, "moved"))
    expect(await moved.discard()).toEqual({ discarded: false, reason: "target_missing" })

    const recreated = await interrupted()
    mkdirSync(recreated.originDirectory)
    expect(await recreated.discard()).toEqual({
      discarded: false,
      reason: "removal_state_incomplete",
    })
    expect(existsSync(join(recreated.quarantinePath, "data"))).toBe(true)

    const remounted = await interrupted()
    const { targetDev, targetIno } = remounted.readState() as Record<string, string>
    remounted.patchState({ targetDev: "999999" })
    expect(
      await recoverLegacyOriginIdentity({
        ...remounted.base,
        confirmation: {
          ...discardConfirmation,
          kind: "origin-identity-change",
          targetDev: targetDev!,
          targetIno: targetIno!,
        },
      })
    ).toMatchObject({ recovered: true })
    expect(await remounted.discard()).toEqual({ discarded: true })
    expect(existsSync(remounted.quarantinePath)).toBe(false)
  })

  it("gives the origin its name back when the removal fails halfway", async () => {
    // With the birth time of the origin and without it, as in a filesystem that does not record one.
    for (const change of [{}, { targetBirthtime: null }]) {
      const { root, originDirectory, patchState, readState, discard } = await expired()
      const locked = join(originDirectory, "locked")
      mkdirSync(locked)
      writeFileSync(join(locked, "data"), "origin")
      patchState({
        ...change,
        targetFingerprint: directoryIdentity(originDirectory)!.fingerprint,
      })
      beforeRemoval = () => {
        expect(existsSync(originDirectory)).toBe(false)
        const [quarantine] = readdirSync(root).filter((name) => name.startsWith(".portfolio-"))
        chmodSync(join(root, quarantine!, "locked"), 0o500)
      }
      expect(await discard()).toEqual({ discarded: false, reason: "removal_failed" })
      expect(readdirSync(root).sort()).toEqual(["active-db-volume", "origin-db-volume", "state"])
      // It had already removed the first entry.
      expect(readdirSync(originDirectory)).toEqual(["locked"])
      expect(readFileSync(join(locked, "data"), "utf8")).toBe("origin")
      expect(readState()).toMatchObject({ quarantinePath: null, removalStartedAt: null })

      beforeRemoval = () => undefined
      chmodSync(locked, 0o700)
      expect(await discard()).toEqual({ discarded: true })
      expect(readdirSync(root).sort()).toEqual(["active-db-volume", "state"])
    }
  })
})
