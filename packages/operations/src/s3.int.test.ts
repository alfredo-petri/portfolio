import { createHash } from "node:crypto"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { generateEd25519KeyPair, signJson } from "./crypto.ts"
import { createS3ErasureDestination } from "./erasure-destination.ts"
import { verifyStoredErasureBatch } from "./erasure-destination.ts"
import { S3Storage, isObjectConflictError, sendSignedS3Request } from "./s3.ts"
import { startTestS3, type TestS3 } from "./testing/s3.ts"

describe("S3-compatible object storage (T13 test bucket)", () => {
  let s3: TestS3
  beforeAll(async () => {
    s3 = await startTestS3()
  })
  afterAll(() => {
    s3?.cleanup()
  })

  it("writes conditionally with a validated checksum, preserves bytes and lists keys", async () => {
    const storage = new S3Storage({
      endpoint: s3.endpoint,
      bucket: s3.bucket,
      region: s3.region,
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
      checksum: "content-md5",
    })
    const first = new TextEncoder().encode("synthetic first object")
    const second = new TextEncoder().encode("synthetic second object")
    await storage.putObject("daily/2026-12-24/a.bin", first, { condition: true })
    await expect(
      storage.putObject("daily/2026-12-24/a.bin", second, { condition: true })
    ).rejects.toSatisfy((error: unknown) => isObjectConflictError(error))
    expect(await storage.getObject("daily/2026-12-24/a.bin")).toEqual(first)
    await storage.putObject("daily/2026-12-24/b.bin", second, { condition: true })
    expect(await storage.listKeys("daily/2026-12-24/")).toEqual([
      "daily/2026-12-24/a.bin",
      "daily/2026-12-24/b.bin",
    ])
    await expect(storage.getObject("daily/2026-12-24/missing.bin")).rejects.toThrow(/not found/)
  })

  it("rejects a request whose checksum header does not match the body without storing bytes", async () => {
    const storage = new S3Storage({
      endpoint: s3.endpoint,
      bucket: s3.bucket,
      region: s3.region,
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
      checksum: "content-md5",
    })
    const body = new TextEncoder().encode("synthetic bad digest body")
    await expect(
      sendSignedS3Request(
        {
          endpoint: s3.endpoint,
          bucket: s3.bucket,
          region: s3.region,
          accessKeyId: s3.accessKeyId,
          secretAccessKey: s3.secretAccessKey,
          checksum: "content-md5",
        },
        {
          method: "PUT",
          path: `/${s3.bucket}/daily/bad-digest.bin`,
          body,
          headers: { "content-md5": "AAAAAAAAAAAAAAAAAAAAAA==", "if-none-match": "*" },
        }
      )
    ).rejects.toThrow(/object storage request failed/)
    await expect(storage.getObject("daily/bad-digest.bin")).rejects.toThrow(/not found/)
  })
})

describe("S3 erasure destination (T13/T14 erasures prefix)", () => {
  let s3: TestS3
  beforeAll(async () => {
    s3 = await startTestS3()
  })
  afterAll(() => {
    s3?.cleanup()
  })

  const storage = () =>
    new S3Storage({
      endpoint: s3.endpoint,
      bucket: s3.bucket,
      region: s3.region,
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
      checksum: "content-md5",
    })

  const makeBatch = (pair: ReturnType<typeof generateEd25519KeyPair>, ciphertext: Uint8Array) => {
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
    )
    return { envelope, ciphertext }
  }

  it("stores private batch pairs under unique conditional keys and lists only complete batches", async () => {
    const client = storage()
    const pair = generateEd25519KeyPair()
    const ciphertext = new TextEncoder().encode("synthetic encrypted erasure batch")
    const batch = makeBatch(pair, ciphertext)
    const destination = createS3ErasureDestination(client, "erasures/")
    const first = await destination.write(batch)
    const second = await destination.write(batch)
    expect(first.key).not.toBe(second.key)
    expect(first.key).toMatch(/^[A-Za-z0-9._-]+$/)
    expect((await destination.list!()).slice(-2)).toEqual(
      [first.key, second.key].sort()
    )
    expect(
      await verifyStoredErasureBatch({
        destination,
        key: first.key,
        signingPublicKey: pair.publicKey,
      })
    ).toEqual(batch.envelope)
    // A partial attempt (only ciphertext, no envelope) is not a valid batch and is ignored.
    await client.putObject(`erasures/partial-attempt/ciphertext.age`, ciphertext, { condition: true })
    expect(await destination.list!()).not.toContain("partial-attempt")
    await expect(destination.read("../escape")).rejects.toThrow(/key/)
  })
})
