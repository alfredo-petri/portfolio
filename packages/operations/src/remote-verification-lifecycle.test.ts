import { createHash } from "node:crypto"
import http from "node:http"
import type { AddressInfo } from "node:net"

import { afterEach, describe, expect, it } from "vitest"

import { generateEd25519KeyPair, signJson } from "./crypto.ts"
import { verifyRemoteState } from "./remote-verification.ts"
import { S3Storage } from "./s3.ts"

type StoredObject = {
  bytes: Uint8Array
  modifiedAt: string
  metadata?: Record<string, string>
  // Lifecycle removed it right after the listing: GET and HEAD answer 404.
  vanished?: boolean
}

const servers: http.Server[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((closed) => server.close(() => closed()))
  }
})

// The real S3 client against a server with the listing, HEAD and metadata answers of S3.
const serve = async (objects: Map<string, StoredObject>): Promise<S3Storage> => {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost")
    if (url.searchParams.has("list-type")) {
      const contents = [...objects].map(
        ([key, { modifiedAt }]) =>
          `<Contents><Key>${key}</Key><LastModified>${modifiedAt}</LastModified></Contents>`
      )
      response.end(`<ListBucketResult>${contents.join("")}</ListBucketResult>`)
      return
    }
    const object = objects.get(url.pathname.replace("/bucket/", ""))
    if (!object || object.vanished) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, {
      "last-modified": new Date(object.modifiedAt).toUTCString(),
      ...Object.fromEntries(
        Object.entries(object.metadata ?? {}).map(([name, value]) => [`x-amz-meta-${name}`, value])
      ),
    })
    response.end(request.method === "HEAD" ? undefined : object.bytes)
  })
  servers.push(server)
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready))
  return new S3Storage({
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    bucket: "bucket",
    accessKeyId: "synthetic",
    secretAccessKey: "synthetic",
  })
}

const signing = generateEd25519KeyPair()
const ID = "20261220T030000Z-abcdef"
const SNAPSHOT = "2026-12-20T03:00:00.000Z"

const backupSet = (
  prefix: string,
  options: { manifestAt: string; objectsAt: string; metadata?: boolean }
) => {
  const file = (name: string) => {
    const bytes = new TextEncoder().encode(`age-encryption.org/v1\nsynthetic ${name}`)
    return {
      bytes,
      entry: {
        name,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        size: String(bytes.byteLength),
        encryptedAt: SNAPSHOT,
      },
    }
  }
  const dump = file("database.dump.age")
  const baseline = file("baseline.json.age")
  const manifest = signJson(
    {
      version: 1 as const,
      id: ID,
      kind: "external" as const,
      snapshotAt: SNAPSHOT,
      erasureSequence: "1",
      configVersion: 1,
      configSha256: "a".repeat(64),
      configSize: "1",
      keyRef: "host-ed25519:test-1",
      files: { dump: dump.entry, baseline: baseline.entry },
    },
    signing.privateKey
  )
  const keys = {
    manifest: `${prefix}/backup-manifest.json`,
    dump: `${prefix}/${ID}/database.dump.age`,
    baseline: `${prefix}/${ID}/baseline.json.age`,
  }
  const objects = new Map<string, StoredObject>([
    [
      keys.manifest,
      {
        bytes: new TextEncoder().encode(JSON.stringify(manifest)),
        modifiedAt: options.manifestAt,
        ...(options.metadata === false
          ? {}
          : {
              metadata: {
                "dump-created-at": options.objectsAt,
                "baseline-created-at": options.objectsAt,
              },
            }),
      },
    ],
    [keys.dump, { bytes: dump.bytes, modifiedAt: options.objectsAt }],
    [keys.baseline, { bytes: baseline.bytes, modifiedAt: options.objectsAt }],
  ])
  return { keys, objects }
}

const verify = async (objects: Map<string, StoredObject>, now: string) => {
  const result = await verifyRemoteState({
    storage: await serve(objects),
    signingPublicKeys: { "host-ed25519:test-1": signing.publicKey },
    clock: { now: async () => new Date(now) },
    maxCoverageDelayMs: 0,
    maxBackupAgeMs: 0,
    actionDeadlineMs: 60 * 60 * 1000,
  })
  return {
    invalid: result.alerts.filter(({ code }) => code === "backup-set-invalid"),
    unavailable: result.alerts.filter(({ code }) => code === "storage-unavailable"),
    unconfirmed: result.unconfirmedExpirations ?? [],
  }
}

const WEEKLY = "weekly/2026-W51"

describe("lifecycle expiration seen through the S3 listing (Spec 004, 8.1/T14)", () => {
  it.each([
    ["daily/2026-12-20", 7],
    [WEEKLY, 28],
    ["monthly/2026-12", 92],
  ])("judges a manifest of %s that answers 404 by its listed creation", async (prefix, days) => {
    const createdAt = "2026-12-27T03:00:00.000Z"
    const { keys, objects } = backupSet(prefix, { manifestAt: createdAt, objectsAt: createdAt })
    objects.get(keys.manifest)!.vanished = true
    const lockEnd = Date.parse(createdAt) + days * 24 * 60 * 60 * 1000
    const after = await verify(objects, new Date(lockEnd + 1_000).toISOString())
    expect(after).toEqual({ invalid: [], unavailable: [], unconfirmed: [] })
    const before = await verify(objects, new Date(lockEnd - 60 * 60 * 1000).toISOString())
    expect(before.invalid).toEqual([expect.objectContaining({ subject: keys.manifest })])
    expect(Date.parse(before.invalid[0]!.actionBy)).toBeLessThan(lockEnd)
  })

  it.each([
    ["with", true],
    ["without", false],
  ])(
    "does not alert a copy %s creation metadata whose older objects expired before its manifest",
    async (_label, metadata) => {
      const { keys, objects } = backupSet(WEEKLY, {
        manifestAt: "2026-12-27T03:00:00.000Z",
        objectsAt: SNAPSHOT,
        metadata,
      })
      objects.delete(keys.dump)
      objects.delete(keys.baseline)
      for (let day = 18; day <= 24; day += 1) {
        const result = await verify(objects, `2027-01-${day}T02:00:00.000Z`)
        expect(result.invalid, `day ${day}`).toEqual([])
        // Without metadata the doubt is reported instead of assumed.
        expect(result.unconfirmed, `day ${day}`).toEqual(metadata ? [] : [keys.manifest])
      }
      const inside = await verify(objects, "2027-01-10T02:00:00.000Z")
      expect(inside.invalid).toEqual([expect.objectContaining({ subject: keys.manifest })])
      expect(Date.parse(inside.invalid[0]!.actionBy)).toBeLessThan(
        Date.parse("2027-01-17T03:00:00.000Z")
      )
    }
  )

  it("still alerts a copy object lost inside its own lock after the source object expired", async () => {
    const { keys, objects } = backupSet(WEEKLY, {
      manifestAt: "2026-12-27T03:00:00.000Z",
      objectsAt: "2026-12-27T03:00:00.000Z",
    })
    objects.delete(keys.dump)
    expect((await verify(objects, "2027-01-20T02:00:00.000Z")).invalid).toHaveLength(1)
    expect((await verify(objects, "2027-01-24T04:00:00.000Z")).invalid).toEqual([])
  })

  it("does not let an expired dump hide a lost or tampered baseline", async () => {
    const expiredDump = () => {
      const set = backupSet(WEEKLY, {
        manifestAt: "2026-12-27T03:00:00.000Z",
        objectsAt: SNAPSHOT,
      })
      set.objects.delete(set.keys.dump)
      set.objects.get(set.keys.manifest)!.metadata!["baseline-created-at"] =
        "2026-12-27T03:00:00.000Z"
      set.objects.get(set.keys.baseline)!.modifiedAt = "2026-12-27T03:00:00.000Z"
      return set
    }
    const intact = expiredDump()
    expect((await verify(intact.objects, "2027-01-20T02:00:00.000Z")).invalid).toEqual([])
    const lost = expiredDump()
    lost.objects.delete(lost.keys.baseline)
    expect((await verify(lost.objects, "2027-01-20T02:00:00.000Z")).invalid).toHaveLength(1)
    const tampered = expiredDump()
    tampered.objects.get(tampered.keys.baseline)!.bytes = new TextEncoder().encode("tampered")
    expect((await verify(tampered.objects, "2027-01-20T02:00:00.000Z")).invalid).toHaveLength(1)
  })
})
