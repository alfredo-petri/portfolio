import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"

import { setupTestDatabase } from "@portfolio/db/testing/vitest"

import { ManualClock } from "./clock.ts"
import { decryptAge, generateAgeIdentity, generateEd25519KeyPair, signJson } from "./crypto.ts"
import { createS3ErasureDestination, verifyStoredErasureBatch } from "./erasure-destination.ts"
import { createExternalBackup, verifyRemoteBackupSet } from "./external-backup.ts"
import type { S3ObjectStorage } from "./s3.ts"
import { decryptErasureBatch, runErasureExportCycle } from "./erasure-export.ts"
import { parseBackupManifest, parseBaseline } from "./formats.ts"
import { S3Storage, sendSignedS3Request } from "./s3.ts"
import { createTestBucket, startTestS3, type TestS3 } from "./testing/s3.ts"
import { createPgToolWrappers } from "./testing/pg-tools.ts"

const roots: string[] = []
const wrappers: Array<{ cleanup: () => void }> = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  for (const wrapper of wrappers.splice(0)) wrapper.cleanup()
})
const getTools = () => {
  const tools = createPgToolWrappers()
  wrappers.push(tools)
  return tools
}
const makeRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-p3q-r2-"))
  roots.push(root)
  return root
}

const CONFIG = { version: 4, sha256: "d".repeat(64), size: "128" }

const insertErasure = async (
  pool: { query: (text: string, values?: unknown[]) => Promise<unknown> },
  organizationId: string,
  status: "pending" | "succeeded"
): Promise<{ operationId: string; messageId: string }> => {
  const operationId = randomUUID()
  const messageId = randomUUID()
  await pool.query(
    `insert into app.operation (organization_id, id, actor_key, action, resource_type, resource_id,
        idempotency_key, request_hash, status, created_at, completed_at)
      values ($1, $2, 'user:owner', 'contact-message.erase', 'contact-message', $3, $4, 'hash', $5,
        now(), case when $5 = 'pending' then null else now() end)`,
    [organizationId, operationId, messageId, randomUUID(), status]
  )
  return { operationId, messageId }
}

const database = setupTestDatabase()
let s3: TestS3
beforeAll(async () => {
  s3 = await startTestS3()
})
afterAll(() => {
  s3?.cleanup()
})

describe("external R2-style backup (Spec 004, 8.1/T13)", () => {

  const storage = () =>
    new S3Storage({
      endpoint: s3.endpoint,
      bucket: s3.bucket,
      region: s3.region,
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
      checksum: "content-md5",
    })

  it("fails first when a second attempt on the same UTC day would create another valid set", async () => {
    const organizationId = await database.createOrganization()
    const erasure = await insertErasure(database.pool, organizationId, "pending")
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const tools = getTools()
    const client = storage()
    const destination = createS3ErasureDestination(client)
    const root = makeRoot()
    const options = {
      storage: client,
      connectionString: database.backupUrl,
      clock: new ManualClock("2026-12-24T03:00:00.000Z"),
      ageRecipient: age.recipient,
      signingPrivateKey: signing.privateKey,
      configVersion: CONFIG.version,
      configSha256: CONFIG.sha256,
      configSize: CONFIG.size,
      keyRef: "host-ed25519:test-1",
      erasureDestination: destination,
      tempRoot: join(root, "tmp"),
      pgDumpBinary: tools.pgDump,
      pgRestoreBinary: tools.pgRestore,
    }
    const first = await createExternalBackup(options)
    expect(first.status).toBe("created")
    expect(first.date).toBe("2026-12-24")
    expect(first.manifestKey).toBe("daily/2026-12-24/backup-manifest.json")
    expect(first.manifest.kind).toBe("external")
    expect(first.manifest.configVersion).toBe(4)
    expect(first.manifest.configSha256).toBe(CONFIG.sha256)
    expect(first.manifest.erasureSequence).toBe("1")
    const verified = await parseBackupManifest(
      JSON.parse(new TextDecoder().decode(await client.getObject(first.manifestKey))),
      signing.publicKey
    )
    expect(verified).toEqual(first.manifest)
    const dumpKey = `daily/2026-12-24/${first.manifest.id}/database.dump.age`
    const baselineKey = `daily/2026-12-24/${first.manifest.id}/baseline.json.age`
    const dumpCiphertext = await client.getObject(dumpKey)
    const baselineCiphertext = await client.getObject(baselineKey)
    expect(Buffer.from(dumpCiphertext).toString("utf8", 0, 19)).toContain("age-encryption.org/")
    expect(await decryptAge(dumpCiphertext, age.identity)).toBeInstanceOf(Uint8Array)
    const baseline = parseBaseline(
      JSON.parse(new TextDecoder().decode(await decryptAge(baselineCiphertext, age.identity)))
    )
    expect(baseline.snapshotAt).toBe("2026-12-24T03:00:00.000Z")
    expect(baseline.erasureSequence).toBe("1")
    expect(baseline.counts["app.erasure_registry"]).toBe("1")
    expect(baseline.counts["app.operation"]).toBe("1")
    expect(Object.hasOwn(baseline.counts, "app.contact_rate_limit")).toBe(false)
    const erasureKeys = await destination.list!()
    expect(erasureKeys).toHaveLength(1)
    const envelope = await verifyStoredErasureBatch({
      destination,
      key: erasureKeys[0]!,
      signingPublicKey: signing.publicKey,
    })
    expect(envelope.sequence).toBe("1")
    expect(await verifyRemoteBackupSet({
      storage: client,
      manifestKey: first.manifestKey,
      signingPublicKeys: { "host-ed25519:test-1": signing.publicKey },
    })).toEqual(first.manifest)

    const beforeRetry = await client.listKeys("")
    const beforeDaily = beforeRetry.filter((key) => key === first.manifestKey)
    expect(beforeDaily).toHaveLength(1)
    const second = await createExternalBackup({
      ...options,
      clock: new ManualClock("2026-12-24T11:59:59.000Z"),
    })
    expect(second.status).toBe("existing")
    expect(second.manifest).toEqual(first.manifest)
    expect(await client.listKeys("")).toEqual(beforeRetry)

    // A corrupted existing daily set is reported and never replaced by another valid set.
    const raw = JSON.parse(new TextDecoder().decode(await client.getObject(first.manifestKey))) as Record<
      string,
      unknown
    >
    const tampered = signJson(
      { ...raw, snapshotAt: "2026-12-24T03:00:01.000Z" },
      generateEd25519KeyPair().privateKey
    )
    await client.putObject(
      first.manifestKey,
      new TextEncoder().encode(JSON.stringify(tampered)),
      { condition: false }
    )
    const alerts: string[] = []
    const failed = await createExternalBackup({
      ...options,
      alert: (alert) => alerts.push(alert.code),
    }).catch((error: Error) => error)
    expect(String(failed)).toMatch(/existing backup set is invalid/)
    expect(alerts).toContain("remote-backup-existing-invalid")
    expect(await client.listKeys("")).toEqual(beforeRetry)
    expect(erasure.operationId).toBeTruthy()
  })
})

let bucketCounter = 0
const freshStorage = async (): Promise<{ test: TestS3; client: S3Storage }> => {
  bucketCounter += 1
  const bucket = `portfolio-p3q-gfs-${process.pid}-${bucketCounter}`
  const test = await createTestBucket(s3, bucket)
  const client = new S3Storage({
    endpoint: test.endpoint,
    bucket: test.bucket,
    region: test.region,
    accessKeyId: test.accessKeyId,
    secretAccessKey: test.secretAccessKey,
    checksum: "content-md5",
  })
  return { test, client }
}

const deleteForTest = async (test: TestS3, key: string): Promise<void> => {
  await sendSignedS3Request(
    {
      endpoint: test.endpoint,
      bucket: test.bucket,
      region: test.region,
      accessKeyId: test.accessKeyId,
      secretAccessKey: test.secretAccessKey,
      checksum: "content-md5",
    },
    { method: "DELETE", path: `/${test.bucket}/${key}` }
  )
}

const backupOptions = async (
  client: S3Storage,
  clock: ManualClock,
  age: Awaited<ReturnType<typeof generateAgeIdentity>>,
  signing: ReturnType<typeof generateEd25519KeyPair>,
  overrides: { storage?: S3ObjectStorage; erasureDestination?: ReturnType<typeof createS3ErasureDestination> } = {}
) => {
  const organizationId = await database.createOrganization()
  await insertErasure(database.pool, organizationId, "pending")
  const tools = getTools()
  const root = makeRoot()
  return {
    storage: overrides.storage ?? client,
    connectionString: database.backupUrl,
    clock,
    ageRecipient: age.recipient,
    signingPrivateKey: signing.privateKey,
    configVersion: CONFIG.version,
    configSha256: CONFIG.sha256,
    configSize: CONFIG.size,
    keyRef: "host-ed25519:test-1",
    erasureDestination: overrides.erasureDestination ?? createS3ErasureDestination(client),
    tempRoot: join(root, "tmp"),
    pgDumpBinary: tools.pgDump,
    pgRestoreBinary: tools.pgRestore,
  }
}

const failingStorage = (base: S3ObjectStorage, blocked: (key: string) => boolean): S3ObjectStorage => ({
  putObject: async (key, data, options) => {
    if (blocked(key)) throw new Error("injected boundary failure")
    return base.putObject(key, data, options)
  },
  getObject: (key) => base.getObject(key),
  listKeys: (prefix) => base.listKeys(prefix),
})

describe("external GFS copies and erasure cycles (Spec 004, 8.1/T14)", () => {
  it("publishes self-contained weekly and monthly copies and keeps them after daily expires", async () => {
    const { test, client } = await freshStorage()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const keys = { "host-ed25519:test-1": signing.publicKey }
    const sunday = await backupOptions(
      client,
      new ManualClock("2026-12-20T03:00:00.000Z"),
      age,
      signing
    )
    const first = await createExternalBackup(sunday)
    expect(first.status).toBe("created")
    expect(first.weekly).toMatchObject({
      kind: "weekly",
      period: "2026-W51",
      manifestKey: "weekly/2026-W51/backup-manifest.json",
      status: "created",
    })
    expect(first.weekly?.manifest.id).toBe(first.manifest.id)
    expect(first.monthly).toBeNull()
    const weekly = await verifyRemoteBackupSet({
      storage: client,
      manifestKey: "weekly/2026-W51/backup-manifest.json",
      signingPublicKeys: keys,
    })
    expect(weekly.id).toBe(first.manifest.id)
    expect(
      await client.getObject(`weekly/2026-W51/${weekly.id}/database.dump.age`)
    ).toEqual(await client.getObject(`daily/2026-12-20/${first.manifest.id}/database.dump.age`))
    // Delete the daily set completely to simulate lifecycle expiration; the weekly copy must verify.
    for (const key of await client.listKeys("daily/")) {
      await deleteForTest(test, key)
    }
    expect(await client.listKeys("daily/")).toEqual([])
    expect(
      await verifyRemoteBackupSet({
        storage: client,
        manifestKey: "weekly/2026-W51/backup-manifest.json",
        signingPublicKeys: keys,
      })
    ).toEqual(weekly)

    const monthEnd = await backupOptions(
      client,
      new ManualClock("2026-12-31T03:00:00.000Z"),
      age,
      signing
    )
    const last = await createExternalBackup(monthEnd)
    expect(last.monthly).toMatchObject({
      kind: "monthly",
      period: "2026-12",
      manifestKey: "monthly/2026-12/backup-manifest.json",
      status: "created",
    })
    expect(last.monthly?.manifest.id).toBe(last.manifest.id)
    expect(
      await verifyRemoteBackupSet({
        storage: client,
        manifestKey: "monthly/2026-12/backup-manifest.json",
        signingPublicKeys: keys,
      })
    ).toEqual(last.manifest)
    // A non-boundary day does not replace the completed monthly copy.
    const jan1 = await backupOptions(
      client,
      new ManualClock("2027-01-01T03:00:00.000Z"),
      age,
      signing
    )
    const afterMonth = await createExternalBackup(jan1)
    expect(afterMonth.monthly).toMatchObject({
      period: "2026-12",
      manifestKey: "monthly/2026-12/backup-manifest.json",
      status: "existing",
    })
    expect(afterMonth.monthly?.manifest.id).toBe(last.manifest.id)
  })

  it("compensates a failed Sunday boundary copy on a same-day retry and on the next successful backup", async () => {
    const { client } = await freshStorage()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    // Saturday daily succeeds; Sunday's boundary copy fails, then a same-day retry completes weekly.
    const saturday = await backupOptions(
      client,
      new ManualClock("2026-12-19T03:00:00.000Z"),
      age,
      signing
    )
    const sat = await createExternalBackup(saturday)
    expect(sat.weekly).toBeNull()
    const sunday = await backupOptions(
      client,
      new ManualClock("2026-12-20T03:00:00.000Z"),
      age,
      signing,
      {
        storage: failingStorage(client, (key) => key === "weekly/2026-W51/backup-manifest.json"),
      }
    )
    const alerts: string[] = []
    await expect(
      createExternalBackup({ ...sunday, alert: (event) => alerts.push(event.code) })
    ).rejects.toThrow(/injected boundary failure/)
    expect(alerts).toContain("remote-backup-copy-failed")
    expect(await client.getObject("daily/2026-12-20/backup-manifest.json")).toBeInstanceOf(Uint8Array)
    const retry = await createExternalBackup({
      ...sunday,
      storage: client,
      clock: new ManualClock("2026-12-20T12:00:00.000Z"),
    })
    expect(retry.status).toBe("existing")
    expect(retry.weekly).toMatchObject({
      period: "2026-W51",
      manifestKey: "weekly/2026-W51/backup-manifest.json",
      status: "created",
    })
    expect(retry.weekly?.manifest.id).toBe(retry.manifest.id)
  })

  it("compensates a failed boundary daily backup from the last successful daily of the ISO week", async () => {
    const { client } = await freshStorage()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const keys = { "host-ed25519:test-1": signing.publicKey }
    const saturday = await backupOptions(
      client,
      new ManualClock("2026-12-19T03:00:00.000Z"),
      age,
      signing
    )
    const sat = await createExternalBackup(saturday)
    const sunday = await backupOptions(
      client,
      new ManualClock("2026-12-20T03:00:00.000Z"),
      age,
      signing,
      {
        storage: failingStorage(client, (key) => key === "daily/2026-12-20/backup-manifest.json"),
      }
    )
    await expect(createExternalBackup(sunday)).rejects.toThrow(/injected boundary failure/)
    await expect(client.getObject("daily/2026-12-20/backup-manifest.json")).rejects.toThrow(
      /not found/
    )
    const monday = await backupOptions(
      client,
      new ManualClock("2026-12-21T03:00:00.000Z"),
      age,
      signing
    )
    const next = await createExternalBackup(monday)
    expect(next.weekly).toMatchObject({
      period: "2026-W51",
      manifestKey: "weekly/2026-W51/backup-manifest.json",
      status: "created",
    })
    expect(next.weekly?.manifest.id).toBe(sat.manifest.id)
    expect(
      await verifyRemoteBackupSet({
        storage: client,
        manifestKey: "weekly/2026-W51/backup-manifest.json",
        signingPublicKeys: keys,
      })
    ).toEqual(sat.manifest)
  })

  it("compensates a failed month boundary backup from the last successful daily of the month", async () => {
    const { client } = await freshStorage()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const nov29 = await backupOptions(
      client,
      new ManualClock("2026-11-29T03:00:00.000Z"),
      age,
      signing
    )
    const prior = await createExternalBackup(nov29)
    const nov30 = await backupOptions(
      client,
      new ManualClock("2026-11-30T03:00:00.000Z"),
      age,
      signing,
      {
        storage: failingStorage(client, (key) => key === "daily/2026-11-30/backup-manifest.json"),
      }
    )
    await expect(createExternalBackup(nov30)).rejects.toThrow(/injected boundary failure/)
    const dec1 = await backupOptions(
      client,
      new ManualClock("2026-12-01T03:00:00.000Z"),
      age,
      signing
    )
    const next = await createExternalBackup(dec1)
    expect(next.monthly).toMatchObject({
      period: "2026-11",
      manifestKey: "monthly/2026-11/backup-manifest.json",
      status: "created",
    })
    expect(next.monthly?.manifest.id).toBe(prior.manifest.id)
  })

  it("writes a valid empty cumulative erasure batch on every cycle with a new object key and coverage", async () => {
    const { client } = await freshStorage()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const destination = createS3ErasureDestination(client)
    const publish = async (batch: Parameters<ReturnType<typeof createS3ErasureDestination>["write"]>[0]) => {
      const stored = await destination.write(batch)
      const envelope = await verifyStoredErasureBatch({
        destination,
        key: stored.key,
        signingPublicKey: signing.publicKey,
      })
      expect(envelope).toEqual(batch.envelope)
      return stored.key
    }
    expect(await destination.list!()).toEqual([])
    await database.pool.query("delete from app.erasure_registry")
    const first = await runErasureExportCycle({
      connectionString: database.backupUrl,
      clock: new ManualClock("2026-12-24T10:00:00.000Z"),
      ageRecipient: age.recipient,
      signingPrivateKey: signing.privateKey,
      keyRef: "host-ed25519:test-1",
      publish: async (batch) => {
        await publish(batch)
      },
    })
    expect(first.envelope.sequence).toBe("0")
    expect(first.envelope.coverageAt).toBe("2026-12-24T10:00:00.000Z")
    expect(
      await decryptErasureBatch({
        envelope: first.envelope,
        ciphertext: first.ciphertext,
        ageIdentity: age.identity,
        signingPublicKey: signing.publicKey,
      })
    ).toEqual([])
    const second = await runErasureExportCycle({
      connectionString: database.backupUrl,
      clock: new ManualClock("2026-12-24T10:15:00.000Z"),
      ageRecipient: age.recipient,
      signingPrivateKey: signing.privateKey,
      keyRef: "host-ed25519:test-1",
      publish: async (batch) => {
        await publish(batch)
      },
    })
    expect(second.envelope.sequence).toBe(first.envelope.sequence)
    expect(second.envelope.coverageAt).toBe("2026-12-24T10:15:00.000Z")
    expect(await destination.list!()).toHaveLength(2)
    expect(second.ciphertext).not.toEqual(first.ciphertext)
  })
})
