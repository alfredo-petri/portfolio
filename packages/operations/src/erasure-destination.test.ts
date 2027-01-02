import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { signJson, generateEd25519KeyPair } from "./crypto.ts"
import { createLocalErasureDestination, verifyStoredErasureBatch } from "./erasure-destination.ts"
import type { ErasureEnvelope } from "./formats.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const makeRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-ops-destination-"))
  roots.push(root)
  return root
}

const makeBatch = (pair: ReturnType<typeof generateEd25519KeyPair>, ciphertext: Uint8Array) => {
  const envelope = signJson(
    {
      version: 1 as const,
      sequence: "1",
      coverageAt: "2030-02-03T04:05:06.000Z",
      ciphertextSha256: "a".repeat(64),
      ciphertextSize: String(ciphertext.byteLength),
      keyRef: "host-ed25519:test-1",
    },
    pair.privateKey
  ) as ErasureEnvelope
  return { envelope, ciphertext }
}

describe("local erasure destination", () => {
  it("persists unique private objects and verifies them by reading back with the public key", async () => {
    const root = makeRoot()
    const directory = join(root, "erasures")
    const pair = generateEd25519KeyPair()
    const ciphertext = new TextEncoder().encode("synthetic ciphertext")
    const digest = createHash("sha256").update(ciphertext).digest("hex")
    const envelope = signJson(
      {
        version: 1 as const,
        sequence: "1",
        coverageAt: "2030-02-03T04:05:06.000Z",
        ciphertextSha256: digest,
        ciphertextSize: String(ciphertext.byteLength),
        keyRef: "host-ed25519:test-1",
      },
      pair.privateKey
    ) as ErasureEnvelope
    const destination = createLocalErasureDestination(directory)
    const first = await destination.write({ envelope, ciphertext })
    const second = await destination.write({ envelope, ciphertext })
    expect(first.key).not.toBe(second.key)
    expect(statSync(directory).mode & 0o777).toBe(0o700)
    for (const key of [first.key, second.key]) {
      expect(statSync(join(directory, key)).mode & 0o077).toBe(0)
      expect(readdirSync(join(directory, key)).sort()).toEqual(["ciphertext.age", "envelope.json"])
      expect(
        await verifyStoredErasureBatch({
          destination,
          key,
          signingPublicKey: pair.publicKey,
        })
      ).toEqual(envelope)
    }
    await expect(
      verifyStoredErasureBatch({
        destination,
        key: first.key,
        signingPublicKey: generateEd25519KeyPair().publicKey,
      })
    ).rejects.toThrow(/signature|ciphertext/)
  })

  it("refuses path traversal and tampered stored objects", async () => {
    const root = makeRoot()
    const directory = join(root, "erasures")
    const pair = generateEd25519KeyPair()
    const batch = makeBatch(pair, new Uint8Array([1, 2, 3]))
    const destination = createLocalErasureDestination(directory)
    const { key } = await destination.write(batch)
    await expect(destination.read("../escape")).rejects.toThrow(/key/)
    writeFileSync(join(directory, key, "ciphertext.age"), "tampered")
    expect((statSync(join(directory, key, "ciphertext.age")).mode & 0o777) !== 0).toBe(true)
    await expect(
      verifyStoredErasureBatch({ destination, key, signingPublicKey: pair.publicKey })
    ).rejects.toThrow(/signature|ciphertext/)
  })

  it("lists like the S3 destination: ignores a ciphertext-only residue and nothing else", async () => {
    const directory = join(makeRoot(), "erasures")
    const destination = createLocalErasureDestination(directory)
    const ciphertext = new Uint8Array([1, 2, 3])
    const { key } = await destination.write(makeBatch(generateEd25519KeyPair(), ciphertext))
    const add = (name: string, files: string[]): void => {
      mkdirSync(join(directory, name), { mode: 0o700 })
      for (const file of files) writeFileSync(join(directory, name, file), "x", { mode: 0o600 })
    }
    add("a-ciphertext-residue", ["ciphertext.age"])
    add("b-envelope-only", ["envelope.json"])
    add("c-renamed-envelope", ["ciphertext.age", "envelope.json.partial"])
    add("d-empty", [])
    writeFileSync(join(directory, "e-file"), "x", { mode: 0o600 })
    expect(await destination.list!()).toEqual(
      [key, "b-envelope-only", "c-renamed-envelope", "d-empty", "e-file"].sort()
    )
    // Never a batch, but never silent either.
    expect(await destination.residues!()).toEqual(["a-ciphertext-residue"])
    for (const name of ["b-envelope-only", "c-renamed-envelope", "d-empty", "e-file"]) {
      await expect(destination.read(name), name).rejects.toThrow()
    }
  })
})
