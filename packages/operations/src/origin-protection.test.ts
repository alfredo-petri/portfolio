import {
  chmodSync,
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
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { ManualClock } from "./clock.ts"
import { fsDurability, type Durability } from "./durability.ts"
import {
  directoryIdentity,
  inspectOriginIsolation,
  relateLocations,
  removeTreeWithinMount,
} from "./filesystem-isolation.ts"
import {
  discardIsolatedOrigin,
  recoverLegacyOriginIdentity,
  registerIsolatedOrigin,
} from "./origin-isolation.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const ORIGIN_ID = "origin-1"
const confirmation = {
  kind: "origin-discard" as const,
  originId: ORIGIN_ID,
  owner: "Synthetic Owner",
  confirmedAt: "2027-01-02T09:00:00.000Z",
}

// A registered origin whose retention period is over: only the protections remain.
const expired = async () => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-origin-protection-"))
  roots.push(root)
  const directory = join(root, "state")
  const target = join(root, "volume/18/docker")
  const active = join(root, "active")
  mkdirSync(join(target, "base"), { recursive: true })
  mkdirSync(active)
  writeFileSync(join(target, "base/rows"), "origin")
  const clock = new ManualClock("2026-12-24T10:00:00.000Z")
  const base = { directory, originId: ORIGIN_ID, activeTargetPath: active, clock }
  await registerIsolatedOrigin({ ...base, targetPath: target })
  clock.set("2027-01-02T10:00:00.000Z")
  const statePath = join(directory, "origin.json")
  const readState = () => JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>
  return {
    root,
    target,
    active,
    base,
    clock,
    readState,
    patchState: (change: Record<string, unknown>) =>
      writeFileSync(statePath, JSON.stringify({ ...readState(), ...change }), { mode: 0o600 }),
    discard: (options: { durability?: Durability } = {}) =>
      discardIsolatedOrigin({ ...base, confirmation, ...options }),
  }
}

describe("proof required before an origin is reported as discarded", () => {
  it("refuses a legacy state without identity whose target is absent", async () => {
    const { target, patchState, readState, discard } = await expired()
    patchState({
      targetDev: undefined,
      targetIno: undefined,
      removalStartedAt: "2027-01-01T00:00:00.000Z",
    })
    rmSync(target, { recursive: true })
    expect(await discard()).toEqual({ discarded: false, reason: "target_identity_unavailable" })
    expect(readState().discardedAt).toBeNull()
  })

  it("does not take an origin whose volume is not mounted for a removed one", async () => {
    const { root, target, base, patchState, readState } = await expired()
    const discard = (confirmedAt: string) =>
      discardIsolatedOrigin({ ...base, confirmation: { ...confirmation, confirmedAt } })
    // The removal was cut halfway: the rest of the origin is under its private name.
    const quarantinePath = join(target, "../.portfolio-discard-test")
    const parent = statSync(join(target, ".."), { bigint: true })
    renameSync(target, quarantinePath)
    patchState({
      quarantinePath,
      removalStartedAt: "2027-01-02T08:00:00.000Z",
      parentIno: parent.ino.toString(),
      parentBirthtime: parent.birthtimeNs.toString(),
    })
    const volume = join(root, "volume")
    renameSync(volume, join(root, "not-mounted"))
    expect(await discard(confirmation.confirmedAt)).toEqual({
      discarded: false,
      reason: "removal_unproven",
    })
    // Another volume with the same layout was mounted instead.
    mkdirSync(join(volume, "18"), { recursive: true })
    expect(await discard(confirmation.confirmedAt)).toEqual({
      discarded: false,
      reason: "removal_unproven",
    })
    expect(readState().discardedAt).toBeNull()
    rmSync(volume, { recursive: true })
    renameSync(join(root, "not-mounted"), volume)
    expect(await discard(confirmation.confirmedAt)).toEqual({ discarded: true })
    expect(existsSync(quarantinePath)).toBe(false)
  })

  it("flushes the removal before the discard is recorded", async () => {
    const { target, readState, discard } = await expired()
    const parent = join(target, "..")
    const durability: Durability = {
      ...fsDurability,
      syncDirectory: (path) => {
        if (path === parent) {
          expect(existsSync(target)).toBe(false)
          expect(readState().discardedAt).toBeNull()
          throw new Error("disk failure")
        }
        fsDurability.syncDirectory(path)
      },
    }
    expect(await discard({ durability })).toMatchObject({ discarded: false })
    expect(readState().discardedAt).toBeNull()
  })

  it.each(["syncFile", "syncDirectory"] as const)(
    "keeps the origin in place when the state does not reach the disk (%s)",
    async (step) => {
      const { target, base, discard } = await expired()
      const durability: Durability = {
        ...fsDurability,
        [step]: (path: string) => {
          if (path.startsWith(base.directory) && !path.includes("audit")) {
            expect(readFileSync(join(target, "base/rows"), "utf8")).toBe("origin")
            throw new Error("disk failure")
          }
        },
      }
      // When not even the refusal can be audited, the failure itself reaches the caller.
      const result = await discard({ durability }).catch((error: Error) => error.message)
      expect(result).not.toEqual({ discarded: true })
      expect(readFileSync(join(target, "base/rows"), "utf8")).toBe("origin")
    }
  )
})

describe("simulation of a discard", () => {
  it("answers like the real attempt without changing or auditing anything", async () => {
    const { target, active, base, readState } = await expired()
    const simulate = (activeTargetPath = active) =>
      discardIsolatedOrigin({ ...base, activeTargetPath, simulate: true })
    const before = readState()
    expect(await simulate()).toEqual({ discarded: false, reason: "simulated" })
    expect(await simulate(target)).toEqual({
      discarded: false,
      reason: "target_is_active_database",
    })
    expect(readState()).toEqual(before)
    expect(existsSync(join(base.directory, "audit.jsonl"))).toBe(false)
    expect(readFileSync(join(target, "base/rows"), "utf8")).toBe("origin")
  })
})

describe("identity of the registered origin", () => {
  const recreate = async () => {
    const context = await expired()
    renameSync(context.target, join(context.root, "moved"))
    mkdirSync(context.target)
    writeFileSync(join(context.target, "data"), "someone else")
    // The filesystem gave the new directory the inode of the registered one.
    const { dev, ino } = statSync(context.target, { bigint: true })
    context.patchState({ targetDev: dev.toString(), targetIno: ino.toString() })
    return { ...context, confirmed: { targetDev: dev.toString(), targetIno: ino.toString() } }
  }

  it("refuses a directory recreated with the inode of the origin", async () => {
    const { target, base, confirmed, discard } = await recreate()
    expect(await discard()).toEqual({ discarded: false, reason: "target_identity_mismatch" })
    expect(
      await recoverLegacyOriginIdentity({
        ...base,
        confirmation: { ...confirmation, kind: "origin-identity-change", ...confirmed },
      })
    ).toEqual({ recovered: false, reason: "target_identity_mismatch" })
    expect(readFileSync(join(target, "data"), "utf8")).toBe("someone else")
  })

  it("tells the recreated directory apart by its content when there is no birth time", async () => {
    const { target, patchState, readState, discard } = await recreate()
    patchState({ targetBirthtime: null })
    expect(readState().targetFingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(await discard()).toEqual({ discarded: false, reason: "target_identity_mismatch" })
    expect(readFileSync(join(target, "data"), "utf8")).toBe("someone else")
  })

  it("discards by content, and resumes a removal cut halfway, when there is no birth time", async () => {
    const intact = await expired()
    intact.patchState({ targetBirthtime: null })
    expect(await intact.discard()).toEqual({ discarded: true })

    const cut = await expired()
    const quarantinePath = join(cut.target, "../.portfolio-discard-test")
    renameSync(cut.target, quarantinePath)
    rmSync(join(quarantinePath, "base"), { recursive: true })
    cut.patchState({ targetBirthtime: null, quarantinePath, removalStartedAt: null })
    expect(await cut.discard()).toEqual({ discarded: false, reason: "target_identity_mismatch" })
    cut.patchState({ quarantinePath, removalStartedAt: "2027-01-02T08:00:00.000Z" })
    expect(await cut.discard()).toEqual({ discarded: true })
    expect(existsSync(quarantinePath)).toBe(false)
  })

  it("asks the owner to confirm the identity of a state written before the birth time existed", async () => {
    const { target, base, patchState, readState, discard } = await expired()
    const { targetDev, targetIno } = readState() as { targetDev: string; targetIno: string }
    patchState({ targetBirthtime: undefined, targetFingerprint: undefined })
    expect(await discard()).toEqual({ discarded: false, reason: "target_identity_unavailable" })
    expect(existsSync(join(target, "base/rows"))).toBe(true)
    expect(
      await recoverLegacyOriginIdentity({
        ...base,
        confirmation: { ...confirmation, kind: "origin-identity-change", targetDev, targetIno },
      })
    ).toMatchObject({ recovered: true })
    expect(await discard()).toEqual({ discarded: true })
  })

  it("keeps the content of a directory with the right device and another inode", () => {
    const root = mkdtempSync(join(tmpdir(), "portfolio-origin-protection-"))
    roots.push(root)
    const target = join(root, "origin")
    mkdirSync(target)
    writeFileSync(join(target, "data"), "kept")
    const identity = directoryIdentity(target)!
    const another = { ...identity, ino: String(BigInt(identity.ino) + 1n) }
    expect(() => removeTreeWithinMount(target, another)).toThrow(/replaced/)
    expect(() =>
      removeTreeWithinMount(target, { ...identity, birthtime: "1", fingerprint: "" })
    ).toThrow(/replaced/)
    expect(readFileSync(join(target, "data"), "utf8")).toBe("kept")
    removeTreeWithinMount(target, identity)
    expect(existsSync(target)).toBe(false)
  })
})

describe("conditions that refuse before anything is deleted", () => {
  it.each(["pg_tblspc/16400", "pg_wal"])(
    "does not trust an active database whose link %s leads nowhere",
    async (link) => {
      const { root, target, active, discard } = await expired()
      mkdirSync(join(active, "pg_tblspc"))
      symlinkSync(join(root, "not-mounted-here"), join(active, link))
      expect(await discard()).toEqual({ discarded: false, reason: "target_isolation_unverifiable" })
      expect(existsSync(join(target, "base/rows"))).toBe(true)
    }
  )

  it.each(["volume/18/docker/postmaster.pid", "volume/postmaster.pid"])(
    "refuses while %s says that a server uses the origin",
    async (path) => {
      const { root, target, discard } = await expired()
      writeFileSync(join(root, path), "1\n")
      expect(await discard()).toEqual({ discarded: false, reason: "target_in_use" })
      rmSync(join(root, path))
      expect(existsSync(target)).toBe(true)
    }
  )

  it("refuses a tree with a directory it cannot empty and leaves every file", async () => {
    const { target, readState, discard } = await expired()
    chmodSync(join(target, "base"), 0o500)
    expect(await discard()).toEqual({ discarded: false, reason: "target_not_removable" })
    expect(readFileSync(join(target, "base/rows"), "utf8")).toBe("origin")
    expect(readState()).toMatchObject({ removalStartedAt: null, discardedAt: null })
    chmodSync(join(target, "base"), 0o700)
    chmodSync(join(target, ".."), 0o500)
    expect(await discard()).toEqual({ discarded: false, reason: "target_not_removable" })
    chmodSync(join(target, ".."), 0o700)
    expect(await discard()).toEqual({ discarded: true })
  })

  it("trusts no unknown device by default", () => {
    const at = (device: string) => ({ device, path: "/data", fsType: "ext4" })
    expect(relateLocations(at("4095:1"), at("4095:2"))).toBe("unverifiable")
  })

  it("answers isolated only for a tree that nobody uses", async () => {
    const { target, active, base } = await expired()
    expect(
      inspectOriginIsolation({
        targetPath: target,
        activePath: active,
        stateDirectory: base.directory,
      })
    ).toBe("isolated")
  })
})
