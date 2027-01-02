import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { generateEd25519KeyPair, signJson } from "./crypto.ts"
import { listRejectedBatches, setAsideBatch } from "./rejected-batches.ts"
import { restorationPaths } from "./restoration-files.ts"
import { isUncovered, type BatchResidue } from "./residues.ts"
import type { S3ObjectStorage } from "./s3.ts"
import { withFault } from "./testing/fs-faults.ts"

const KEY_REF = "host-ed25519:test-1"
const KEY = "20260101T000000000Z-damaged"
const NAME = `erasures/${KEY}`
const COVERAGE = "2026-01-01T00:00:00.000Z"
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

const injected = <T>(
  code: "EACCES" | "EIO",
  path: string,
  at: number | "all",
  action: () => Promise<T>
): Promise<T> => withFault({ method: "readFileSync", code, path, at }, action)

// The batch is schema-valid but signed by another key: the storage no longer has it to replace it.
const createBatch = (root: string): { envelope: string } => {
  const ciphertext = new TextEncoder().encode("partial ciphertext")
  const other = generateEd25519KeyPair()
  const envelope = signJson(
    {
      version: 1 as const,
      sequence: "10",
      coverageAt: COVERAGE,
      ciphertextSha256: sha256(ciphertext),
      ciphertextSize: String(ciphertext.byteLength),
      keyRef: KEY_REF,
    },
    other.privateKey
  )
  const directory = join(restorationPaths(root).erasures, KEY)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  writeFileSync(join(directory, "envelope.json"), JSON.stringify(envelope), { mode: 0o600 })
  writeFileSync(join(directory, "ciphertext.age"), ciphertext, { mode: 0o600 })
  return { envelope: JSON.stringify(envelope) }
}

const storage: S3ObjectStorage = {
  putObject: async () => undefined,
  getObject: async () => {
    throw new Error("the storage does not have it")
  },
  listKeys: async () => [],
}

describe("a batch that was set aside and whose envelope cannot be read (Spec 004, 8.1)", () => {
  let root: string
  const target = { endpoint: "https://example.com", bucket: "backups" }
  const signing = generateEd25519KeyPair()
  const signingPublicKeys = { [KEY_REF]: signing.publicKey }
  const aside = (confirmationCode?: string) =>
    setAsideBatch({
      ...{ storage, target, directory: root, name: NAME, signingPublicKeys, confirmationCode },
    })

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it.each([
    ["EACCES", 1],
    ["EACCES", 3],
    ["EIO", 1],
    ["EIO", 3],
  ] as const)(
    "does not take %s at read %i for a damaged batch before its confirmation",
    async (code, nth) => {
      root = mkdtempSync(join(tmpdir(), "portfolio-rejected-"))
      createBatch(root)
      const envelope = join(restorationPaths(root).erasures, KEY, "envelope.json")
      // Read 1 is the damage check; read 3 is the claim of the summary shown before the code.
      const outcome = await injected(code, envelope, nth, async () => {
        try {
          return await aside()
        } catch (error) {
          return error
        }
      })
      expect(outcome, `read ${nth}`).toMatchObject({ code })
      expect(
        readFileSync(join(restorationPaths(root).erasures, KEY, "ciphertext.age"))
      ).toBeDefined()
      // A missing or truncated envelope is different: it is a damaged batch that the owner can set
      // aside, with an unknown sequence.
      writeFileSync(envelope, "{", { mode: 0o600 })
      const damaged = await aside()
      expect(damaged.summary.join("\n")).toContain("sequence=unknown")
    }
  )

  it.each(["EACCES", "EIO"] as const)(
    "does not accept by the key date a set-aside batch whose envelope read fails (%s)",
    async (code) => {
      root = mkdtempSync(join(tmpdir(), "portfolio-rejected-"))
      createBatch(root)
      const dry = await aside()
      expect((await aside(dry.confirmationCode)).executed).toBe(true)
      const envelope = join(restorationPaths(root).rejected, "erasures", KEY, "envelope.json")
      // The key date is before the later valid batch, which has a lower sequence. Reading the
      // envelope proves the set-aside batch claimed sequence 10, above the valid one's 5.
      const latest = { coverageAt: "2026-01-02T00:00:00.000Z", sequence: "5" }
      const readable = listRejectedBatches(root)
      expect(readable).toEqual([
        { source: "rejected", key: NAME, coverageAt: Date.parse(COVERAGE), sequence: "10" },
      ])
      expect(isUncovered(readable[0]!, latest)).toBe(true)
      const outcome = await injected(code, envelope, "all", async () => {
        try {
          return listRejectedBatches(root)
        } catch (error) {
          return error
        }
      })
      expect(outcome).toMatchObject({ code })
      // A truncated or missing envelope is not an OS error: it keeps the key date and an unknown
      // sequence.
      writeFileSync(envelope, "{", { mode: 0o600 })
      expect(listRejectedBatches(root)).toEqual([
        { source: "rejected", key: NAME, coverageAt: Date.parse(COVERAGE), sequence: null },
      ])
      rmSync(envelope)
      expect(listRejectedBatches(root)).toEqual([
        { source: "rejected", key: NAME, coverageAt: Date.parse(COVERAGE), sequence: null },
      ])
    }
  )

  it("believes only the claims of an envelope whose signature verifies", async () => {
    root = mkdtempSync(join(tmpdir(), "portfolio-rejected-"))
    createBatch(root)
    const shown = await aside()
    expect(shown.summary.join("\n")).toContain("sequence=10 (its signature does not verify)")
    await aside(shown.confirmationCode)
    const later = { coverageAt: "2026-01-02T00:00:00.000Z", sequence: "10" }
    const envelope = join(restorationPaths(root).rejected, "erasures", KEY, "envelope.json")
    const { signature: _signature, ...claims } = JSON.parse(readFileSync(envelope, "utf8")) as {
      signature: string
    }
    expect(isUncovered(listRejectedBatches(root, signingPublicKeys)[0]!, later)).toBe(true)
    writeFileSync(envelope, JSON.stringify(signJson(claims, signing.privateKey)), { mode: 0o600 })
    const [signed] = listRejectedBatches(root, signingPublicKeys)
    expect(signed).toMatchObject({ sequence: "10", verified: true })
    expect(isUncovered(signed!, later)).toBe(false)
    expect(isUncovered(signed!, { ...later, sequence: "9" })).toBe(true)
    // Without the key that verifies it, it is only a claim.
    expect(isUncovered(listRejectedBatches(root)[0]!, later)).toBe(true)
  })

  it("keeps a second version of the batch apart, and both need coverage", async () => {
    root = mkdtempSync(join(tmpdir(), "portfolio-rejected-"))
    for (const _ of ["first", "second"]) {
      createBatch(root)
      expect((await aside((await aside()).confirmationCode)).executed).toBe(true)
    }
    expect(listRejectedBatches(root).map(({ key, coverageAt }) => [key, coverageAt])).toEqual([
      [NAME, Date.parse(COVERAGE)],
      [`${NAME}.2`, Date.parse(COVERAGE)],
    ])
    expect(readFileSync(join(root, "state/audit.jsonl"), "utf8")).toContain(`"copy":"${KEY}.2"`)
  })

  it("does not set aside an upload that stopped before its envelope", async () => {
    root = mkdtempSync(join(tmpdir(), "portfolio-rejected-"))
    createBatch(root)
    rmSync(join(restorationPaths(root).erasures, KEY, "envelope.json"))
    await expect(aside()).rejects.toThrow("never had its envelope")
  })
})

describe("what covers a batch that proves nothing (Spec 004, 8.1)", () => {
  const at = (day: number): string => `2026-01-0${day}T00:00:00.000Z`
  const latest = { coverageAt: at(3), sequence: "5" }
  const same = { coverageAt: at(2), sequence: "5" }
  type Coverage = typeof latest | null
  const residueOf = (
    source: BatchResidue["source"],
    sequence: string | null,
    verified = false
  ): BatchResidue => ({
    ...{ source, key: NAME, coverageAt: Date.parse(at(2)), sequence },
    ...(verified ? { verified: true } : {}),
  })
  it.each<[string, BatchResidue, Coverage, Coverage, boolean]>([
    ["an upload that stopped, by its date", residueOf("erasures", null), latest, null, true],
    ["an upload that stopped after it", residueOf("erasures", null), same, null, false],
    ["an unknown sequence, by its date", residueOf("rejected", null), latest, null, false],
    ["an unknown sequence, by the final export", residueOf("rejected", null), latest, latest, true],
    [
      "an unknown sequence after the final export",
      residueOf("rejected", null),
      latest,
      same,
      false,
    ],
    ["a claim that nobody signed", residueOf("rejected", "4"), latest, null, false],
    ["the same claim, by the final export", residueOf("rejected", "4"), latest, latest, true],
    ["a claim above the final export", residueOf("rejected", "6"), latest, latest, false],
    ["a signed claim", residueOf("rejected", "5", true), latest, null, true],
    ["a signed claim above it", residueOf("rejected", "6", true), latest, null, false],
    ["a signed claim without a valid batch", residueOf("rejected", "1", true), null, null, false],
  ])("%s", (_, residue, by, finalExport, covered) => {
    expect(isUncovered(residue, by, finalExport)).toBe(!covered)
  })
})
