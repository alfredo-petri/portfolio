import { createHash } from "node:crypto"
import http from "node:http"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { generateEd25519KeyPair, signJson } from "./crypto.ts"
import { createS3ErasureDestination } from "./erasure-destination.ts"
import { verifyStoredErasureBatch } from "./erasure-destination.ts"
import { S3Storage, isObjectConflictError, sendSignedS3Request } from "./s3.ts"
import {
  listContainerVolumes,
  listTestDockerVolumes,
  startTestS3,
  type TestS3,
} from "./testing/s3.ts"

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

  it("lists more than 1000 keys across every pagination page", async () => {
    const storage = new S3Storage({
      endpoint: s3.endpoint,
      bucket: s3.bucket,
      region: s3.region,
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
      checksum: "content-md5",
    })
    const total = 1005
    const body = new TextEncoder().encode("x")
    for (let start = 0; start < total; start += 32) {
      await Promise.all(
        Array.from({ length: Math.min(32, total - start) }, (_, offset) =>
          storage.putObject(`pagination/${String(start + offset).padStart(4, "0")}.bin`, body, {
            condition: true,
          })
        )
      )
    }
    const keys = await storage.listKeys("pagination/")
    expect(keys).toHaveLength(total)
    expect(keys).toEqual(
      Array.from(
        { length: total },
        (_, index) => `pagination/${String(index).padStart(4, "0")}.bin`
      )
    )
  })

  it("removes its anonymous MinIO volume after cleanup", async () => {
    const extra = await startTestS3()
    const volumes = listContainerVolumes(extra.containerName)
    expect(volumes.length).toBeGreaterThan(0)
    extra.cleanup()
    expect(listTestDockerVolumes().filter((name) => volumes.includes(name))).toEqual([])
  })

  it("putObject actually sends the configured checksum and conditional headers", async () => {
    const captured: Array<{
      method: string | undefined
      url: string | undefined
      headers: http.IncomingHttpHeaders
      body: Buffer
    }> = []
    const server = http.createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on("data", (chunk: Buffer) => chunks.push(chunk))
      request.on("end", () => {
        captured.push({
          method: request.method,
          url: request.url,
          headers: request.headers,
          body: Buffer.concat(chunks),
        })
        response.writeHead(200)
        response.end()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      const address = server.address()
      if (address === null || typeof address === "string") throw new Error("server address")
      const endpoint = `http://127.0.0.1:${address.port}`
      const body = new TextEncoder().encode("synthetic object body")
      const storage = new S3Storage({
        endpoint,
        bucket: "portfolio-headers-test",
        region: "us-east-1",
        accessKeyId: "testaccess",
        secretAccessKey: "testsecret",
        checksum: "content-md5",
      })
      await storage.putObject("daily/checksum.bin", body, { condition: true })
      expect(captured).toHaveLength(1)
      expect(captured[0]?.method).toBe("PUT")
      expect(captured[0]?.headers["content-md5"]).toBe(
        createHash("md5").update(body).digest("base64")
      )
      expect(captured[0]?.headers["if-none-match"]).toBe("*")
      expect(captured[0]?.body).toEqual(Buffer.from(body))

      const shaStorage = new S3Storage({
        endpoint,
        bucket: "portfolio-headers-test",
        region: "us-east-1",
        accessKeyId: "testaccess",
        secretAccessKey: "testsecret",
        checksum: "sha256",
      })
      await shaStorage.putObject("daily/checksum-sha.bin", body)
      expect(captured[1]?.headers["x-amz-checksum-sha256"]).toBe(
        createHash("sha256").update(body).digest("base64")
      )
      expect(captured[1]?.headers["x-amz-sdk-checksum-algorithm"]).toBe("SHA256")
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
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
    expect((await destination.list!()).slice(-2)).toEqual([first.key, second.key].sort())
    expect(
      await verifyStoredErasureBatch({
        destination,
        key: first.key,
        signingPublicKey: pair.publicKey,
      })
    ).toEqual(batch.envelope)
    // A partial attempt (only ciphertext, no envelope) is not a valid batch and is ignored.
    await client.putObject(`erasures/partial-attempt/ciphertext.age`, ciphertext, {
      condition: true,
    })
    expect(await destination.list!()).not.toContain("partial-attempt")
    await expect(destination.read("../escape")).rejects.toThrow(/key/)
  })
})
