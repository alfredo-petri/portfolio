import { spawn } from "node:child_process"
import { once } from "node:events"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import pg from "pg"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"

import { setupTestDatabase } from "@portfolio/db/testing/vitest"

import { ManualClock } from "./clock.ts"
import { decryptAge, generateAgeIdentity, generateEd25519KeyPair, signJson } from "./crypto.ts"
import {
  createLocalErasureDestination,
  createS3ErasureDestination,
  verifyStoredErasureBatch,
  type ErasureDestination,
} from "./erasure-destination.ts"
import { createExternalBackup, verifyRemoteBackupSet } from "./external-backup.ts"
import { pruneLocalBackups } from "./local-retention.ts"
import { runPreMigrationGate } from "./pre-migration.ts"
import { fileURLToPath } from "node:url"
import { uploadConfigPackage } from "./config-package.ts"
import type { SigningPublicKeys } from "./signing-keys.ts"
import { verifyRemoteState } from "./remote-verification.ts"
import type { S3ObjectStorage } from "./s3.ts"
import { decryptErasureBatch, runErasureExportCycle } from "./erasure-export.ts"
import { parseBackupManifest, parseBaseline } from "./formats.ts"
import { ObjectStorageError, S3Storage, sendSignedS3Request } from "./s3.ts"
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
    expect(
      await verifyRemoteBackupSet({
        storage: client,
        manifestKey: first.manifestKey,
        signingPublicKeys: { "host-ed25519:test-1": signing.publicKey },
      })
    ).toEqual(first.manifest)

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
    const raw = JSON.parse(
      new TextDecoder().decode(await client.getObject(first.manifestKey))
    ) as Record<string, unknown>
    const tampered = signJson(
      { ...raw, snapshotAt: "2026-12-24T03:00:01.000Z" },
      generateEd25519KeyPair().privateKey
    )
    await client.putObject(first.manifestKey, new TextEncoder().encode(JSON.stringify(tampered)), {
      condition: false,
    })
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
  overrides: {
    storage?: S3ObjectStorage
    erasureDestination?: ErasureDestination
    keyRef?: string
    signingPublicKeys?: SigningPublicKeys
  } = {}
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
    keyRef: overrides.keyRef ?? "host-ed25519:test-1",
    ...(overrides.signingPublicKeys ? { signingPublicKeys: overrides.signingPublicKeys } : {}),
    erasureDestination: overrides.erasureDestination ?? createS3ErasureDestination(client),
    tempRoot: join(root, "tmp"),
    pgDumpBinary: tools.pgDump,
    pgRestoreBinary: tools.pgRestore,
  }
}

const failingStorage = (
  base: S3ObjectStorage,
  blocked: (key: string) => boolean
): S3ObjectStorage => ({
  putObject: async (key, data, options) => {
    if (blocked(key)) throw new Error("injected boundary failure")
    return base.putObject(key, data, options)
  },
  getObject: (key) => base.getObject(key),
  listKeys: (prefix) => base.listKeys(prefix),
})

const transientOnGet = (
  base: S3ObjectStorage,
  blocked: (key: string) => boolean,
  onCreate?: (key: string) => void
): S3ObjectStorage => ({
  putObject: async (key, data, options) => {
    await base.putObject(key, data, options)
    onCreate?.(key)
  },
  getObject: async (key) => {
    if (blocked(key)) throw new ObjectStorageError(503, "SlowDown")
    return base.getObject(key)
  },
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
    if (!(client instanceof S3Storage)) throw new Error("the test needs the S3 client")
    const copied = `weekly/2026-W51/${weekly.id}`
    expect(await client.objectMetadata("weekly/2026-W51/backup-manifest.json")).toEqual({
      "dump-created-at": (
        await client.objectModifiedAt(`${copied}/database.dump.age`)
      ).toISOString(),
      "baseline-created-at": (
        await client.objectModifiedAt(`${copied}/baseline.json.age`)
      ).toISOString(),
    })
    const listed = await client.listObjects("weekly/")
    expect(listed).toHaveLength(3)
    expect(listed.every(({ modifiedAt }) => modifiedAt !== null)).toBe(true)
    expect(await client.getObject(`weekly/2026-W51/${weekly.id}/database.dump.age`)).toEqual(
      await client.getObject(`daily/2026-12-20/${first.manifest.id}/database.dump.age`)
    )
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
    expect(await client.getObject("daily/2026-12-20/backup-manifest.json")).toBeInstanceOf(
      Uint8Array
    )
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
    const publish = async (
      batch: Parameters<ReturnType<typeof createS3ErasureDestination>["write"]>[0]
    ) => {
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
    // Leave no erasure witness behind: the export reads operations, events and erased messages too.
    await database.adminPool.query("delete from app.erasure_registry")
    await database.adminPool.query(
      "delete from app.domain_event where type like 'contact.message-%'"
    )
    await database.adminPool.query(
      "delete from app.operation where action = 'contact-message.erase'"
    )
    await database.adminPool.query(
      "update app.contact_message set name = null, email = null, message = null, erased_at = null"
    )
    await database.adminPool.query("delete from app.contact_message")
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

it("fails GFS compensation when a period has daily candidates but none is valid", async () => {
  const { test, client } = await freshStorage()
  const age = await generateAgeIdentity()
  const oldKey = generateEd25519KeyPair()
  const newKey = generateEd25519KeyPair()
  const old = await createExternalBackup(
    await backupOptions(client, new ManualClock("2026-12-20T03:00:00.000Z"), age, oldKey, {
      keyRef: "host-ed25519:OLD",
    })
  )
  expect(old.manifestKey).toBe("daily/2026-12-20/backup-manifest.json")
  // Remove the weekly copy so Monday compensation has only the now-revoked daily candidate.
  const weeklyKey = "weekly/2026-W51/backup-manifest.json"
  for (const key of await client.listKeys("weekly/2026-W51/")) {
    await deleteForTest(test, key)
  }
  await expect(client.getObject(weeklyKey)).rejects.toThrow(/not found/)
  const monday = await backupOptions(
    client,
    new ManualClock("2026-12-21T03:00:00.000Z"),
    age,
    newKey,
    {
      keyRef: "host-ed25519:NEW",
      signingPublicKeys: {
        "host-ed25519:OLD": {
          publicKey: oldKey.publicKey,
          revokedAt: "2026-12-19T00:00:00.000Z",
        },
        "host-ed25519:NEW": newKey.publicKey,
      },
    }
  )
  const alerts: string[] = []
  await expect(
    createExternalBackup({ ...monday, alert: (alert) => alerts.push(alert.code) })
  ).rejects.toThrow(/latest daily backup for copy is invalid/)
  expect(alerts).toContain("remote-backup-copy-invalid")
  await expect(client.getObject(weeklyKey)).rejects.toThrow(/not found/)
})

it("compensates a failed Sunday week on the following Sunday, publishing both weeks", async () => {
  const { client } = await freshStorage()
  const age = await generateAgeIdentity()
  const signing = generateEd25519KeyPair()
  const keys = { "host-ed25519:test-1": signing.publicKey }
  const sunday20 = await backupOptions(
    client,
    new ManualClock("2026-12-20T03:00:00.000Z"),
    age,
    signing,
    {
      storage: failingStorage(client, (key) => key === "weekly/2026-W51/backup-manifest.json"),
    }
  )
  await expect(createExternalBackup(sunday20)).rejects.toThrow(/injected boundary failure/)
  const daily20 = await verifyRemoteBackupSet({
    storage: client,
    manifestKey: "daily/2026-12-20/backup-manifest.json",
    signingPublicKeys: keys,
  })
  await expect(client.getObject("weekly/2026-W51/backup-manifest.json")).rejects.toThrow(
    /not found/
  )
  const sunday27 = await backupOptions(
    client,
    new ManualClock("2026-12-27T03:00:00.000Z"),
    age,
    signing
  )
  const next = await createExternalBackup(sunday27)
  expect(next.weekly).toMatchObject({
    period: "2026-W52",
    manifestKey: "weekly/2026-W52/backup-manifest.json",
    status: "created",
  })
  const week51 = await verifyRemoteBackupSet({
    storage: client,
    manifestKey: "weekly/2026-W51/backup-manifest.json",
    signingPublicKeys: keys,
  })
  const week52 = await verifyRemoteBackupSet({
    storage: client,
    manifestKey: "weekly/2026-W52/backup-manifest.json",
    signingPublicKeys: keys,
  })
  expect(week51.id).toBe(daily20.id)
  expect(week52.id).toBe(next.manifest.id)
  expect(await client.getObject(`weekly/2026-W51/${week51.id}/database.dump.age`)).toBeInstanceOf(
    Uint8Array
  )
})

it("treats transient 503 failures while rereading existing sets as storage failures without integrity alerts", async () => {
  const { client } = await freshStorage()
  const age = await generateAgeIdentity()
  const signing = generateEd25519KeyPair()
  const options = await backupOptions(
    client,
    new ManualClock("2026-12-24T03:00:00.000Z"),
    age,
    signing
  )
  const created = await createExternalBackup(options)
  // Existing daily verification: manifest GET succeeds, dump GET returns 503.
  const dumpKey = `daily/2026-12-24/${created.manifest.id}/database.dump.age`
  const dailyAlerts: string[] = []
  const dailyRead = await createExternalBackup({
    ...options,
    storage: transientOnGet(client, (key) => key === dumpKey),
    alert: (alert) => dailyAlerts.push(alert.code),
  }).catch((error: Error) => error)
  expect(String(dailyRead)).toMatch(/503|SlowDown|unavailable/)
  expect(dailyAlerts).not.toContain("remote-backup-existing-invalid")

  // Existing weekly copy verification: manifest GET succeeds, copy dump GET returns 503.
  const weeklySetup = await backupOptions(
    client,
    new ManualClock("2026-12-27T03:00:00.000Z"),
    age,
    signing
  )
  const withWeekly = await createExternalBackup(weeklySetup)
  const weekly = withWeekly.weekly
  expect(weekly).not.toBeNull()
  const weeklyDumpKey = `weekly/${weekly!.period}/${weekly!.manifest.id}/database.dump.age`
  const weeklyAlerts: string[] = []
  const weeklyRead = await createExternalBackup({
    ...weeklySetup,
    clock: new ManualClock("2026-12-27T12:00:00.000Z"),
    storage: transientOnGet(client, (key) => key === weeklyDumpKey),
    alert: (alert) => weeklyAlerts.push(alert.code),
  }).catch((error: Error) => error)
  expect(String(weeklyRead)).toMatch(/503|SlowDown|unavailable/)
  expect(weeklyAlerts).not.toContain("remote-backup-copy-invalid")

  // Created copy verification: manifest PUT succeeds, verification GET of copy dump returns 503.
  const { client: copyClient } = await freshStorage()
  const copyOptions = await backupOptions(
    copyClient,
    new ManualClock("2026-12-20T03:00:00.000Z"),
    age,
    signing
  )
  const uploaded = new Set<string>()
  const copyAlerts: string[] = []
  const copyRead = await createExternalBackup({
    ...copyOptions,
    storage: transientOnGet(
      copyClient,
      (key) => key.startsWith("weekly/2026-W51/") && key.endsWith("/database.dump.age"),
      (key) => uploaded.add(key)
    ),
    alert: (alert) => copyAlerts.push(alert.code),
  }).catch((error: Error) => error)
  expect(String(copyRead)).toMatch(/503|SlowDown|unavailable/)
  expect(copyAlerts).not.toContain("remote-backup-copy-invalid")
  expect(uploaded.size).toBeGreaterThan(0)
})

it("advances from 23:59:59 to 00:00 between the day check and the snapshot, including an existing next-day set", async () => {
  const rolloverClock = (before: string, after: string) => {
    let calls = 0
    return {
      now: async () => {
        const instant = calls === 0 ? before : after
        calls += 1
        return new Date(instant)
      },
    }
  }
  const { client } = await freshStorage()
  const age = await generateAgeIdentity()
  const signing = generateEd25519KeyPair()
  const keys = { "host-ed25519:test-1": signing.publicKey }
  const rollover = await backupOptions(
    client,
    rolloverClock("2026-12-24T23:59:59.000Z", "2026-12-25T00:00:00.000Z") as ManualClock,
    age,
    signing
  )
  const created = await createExternalBackup(rollover)
  expect(created.date).toBe("2026-12-25")
  expect(created.manifestKey).toBe("daily/2026-12-25/backup-manifest.json")
  expect(created.manifest.snapshotAt).toBe("2026-12-25T00:00:00.000Z")
  await expect(client.getObject("daily/2026-12-24/backup-manifest.json")).rejects.toThrow(
    /not found/
  )
  expect(
    await verifyRemoteBackupSet({
      storage: client,
      manifestKey: created.manifestKey,
      signingPublicKeys: keys,
    })
  ).toEqual(created.manifest)

  const { client: existingClient } = await freshStorage()
  const existing = await createExternalBackup(
    await backupOptions(existingClient, new ManualClock("2026-12-25T00:00:00.000Z"), age, signing)
  )
  const before = await existingClient.listKeys("")
  const late = await createExternalBackup(
    await backupOptions(
      existingClient,
      rolloverClock("2026-12-24T23:59:59.000Z", "2026-12-25T00:00:00.000Z") as ManualClock,
      age,
      signing
    )
  )
  expect(late.status).toBe("existing")
  expect(late.manifest).toEqual(existing.manifest)
  expect(await existingClient.listKeys("")).toEqual(before)
})
describe("encrypted versioned config package (Spec 004, 8.1)", () => {
  it("encrypts, uploads conditionally and keeps an existing version immutable", async () => {
    const { client } = await freshStorage()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const payload = {
      version: 4,
      secrets: { BETTER_AUTH_SECRET: "synthetic-secret-value-0000000000000000" },
      signingPublicKeys: { "host-ed25519:test-1": signing.publicKey },
    }
    const first = await uploadConfigPackage({
      storage: client,
      payload,
      ageRecipient: age.recipient,
    })
    expect(first).toMatchObject({
      version: 4,
      key: "config/config-v4.json.enc",
      status: "created",
    })
    const stored = await client.getObject(first.key)
    expect(stored.byteLength).toBe(Number(first.size))
    expect(createHash("sha256").update(stored).digest("hex")).toBe(first.sha256)
    const clear = JSON.parse(new TextDecoder().decode(await decryptAge(stored, age.identity)))
    expect(clear).toEqual(payload)
    expect(new TextDecoder().decode(stored)).not.toContain("BETTER_AUTH_SECRET")
    expect(await client.listKeys("config/")).toEqual(["config/config-v4.json.enc"])
    await expect(
      uploadConfigPackage({
        storage: client,
        payload,
        ageRecipient: age.recipient,
      })
    ).rejects.toThrow(/already exists/)
    await expect(
      uploadConfigPackage({
        storage: client,
        payload: { ...payload, secrets: { BETTER_AUTH_SECRET: "different-secret" } },
        ageRecipient: age.recipient,
      })
    ).rejects.toThrow(/already exists/)
    expect(await client.getObject(first.key)).toEqual(stored)
  })
})

const runCli = async (
  cli: string,
  env: NodeJS.ProcessEnv
): Promise<{ code: number | null; stdout: string; stderr: string }> => {
  const child = spawn(process.execPath, [cli], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
  const timer = setTimeout(() => child.kill("SIGKILL"), 60_000)
  const [code] = (await once(child, "exit")) as [number | null]
  clearTimeout(timer)
  return { code, stdout, stderr }
}

describe("P3q operations CLIs", () => {
  it("uploads an encrypted config payload and reports no secret values", async () => {
    const { client } = await freshStorage()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const root = makeRoot()
    const payloadFile = join(root, "config-payload.json")
    const payload = {
      version: 5,
      secrets: { BETTER_AUTH_SECRET: "synthetic-secret-value-0000000000000000" },
      signingPublicKeys: { "host-ed25519:test-1": signing.publicKey },
    }
    writeFileSync(payloadFile, JSON.stringify(payload), { mode: 0o600 })
    const env = {
      PORTFOLIO_CONFIG_PAYLOAD_FILE: payloadFile,
      PORTFOLIO_AGE_RECIPIENT: age.recipient,
      PORTFOLIO_R2_ENDPOINT: s3.endpoint,
      PORTFOLIO_R2_BUCKET:
        client instanceof S3Storage
          ? (client as unknown as { base: { bucket: string } }).base.bucket
          : "",
      PORTFOLIO_R2_ACCESS_KEY_ID: s3.accessKeyId,
      PORTFOLIO_R2_SECRET_ACCESS_KEY: s3.secretAccessKey,
    }
    const cli = fileURLToPath(new URL("./cli/upload-config.ts", import.meta.url))
    const result = await runCli(cli, env)
    expect(result.code).toBe(0)
    expect(result.stdout).toMatch(
      /^config package published: version=5 sha256=[0-9a-f]{64} size=\d+ status=created\n$/
    )
    expect(result.stdout + result.stderr).not.toContain("synthetic-secret-value")
    const object = await client.getObject("config/config-v5.json.enc")
    expect(JSON.parse(new TextDecoder().decode(await decryptAge(object, age.identity)))).toEqual(
      payload
    )
    const repeated = await runCli(cli, env)
    expect(repeated.code).toBe(1)
    expect(repeated.stderr).toContain("config package version already exists")
    expect(repeated.stdout + repeated.stderr).not.toContain("synthetic-secret-value")
  })

  it("runs the cumulative erasure export CLI into the configured erasures prefix", async () => {
    const { test, client } = await freshStorage()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const root = makeRoot()
    const cli = fileURLToPath(new URL("./cli/erasure-export.ts", import.meta.url))
    const result = await runCli(cli, {
      DATABASE_URL: database.backupUrl,
      PORTFOLIO_AGE_RECIPIENT: age.recipient,
      PORTFOLIO_SIGNING_PRIVATE_KEY: signing.privateKey,
      PORTFOLIO_SIGNING_KEY_REF: "host-ed25519:test-1",
      PORTFOLIO_R2_ENDPOINT: test.endpoint,
      PORTFOLIO_R2_BUCKET: test.bucket,
      PORTFOLIO_R2_ACCESS_KEY_ID: test.accessKeyId,
      PORTFOLIO_R2_SECRET_ACCESS_KEY: test.secretAccessKey,
      TMPDIR: root,
    })
    expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" })
    expect(result.stdout).toMatch(
      /^erasure export completed: sequence=[0-9]+ coverage=.* key=[A-Za-z0-9._-]+\n$/
    )
    const keys = await client.listKeys("erasures/")
    expect(keys).toHaveLength(2)
    const destination = createS3ErasureDestination(client)
    const batches = await destination.list!()
    expect(batches).toHaveLength(1)
    await verifyStoredErasureBatch({
      destination,
      key: batches[0]!,
      signingPublicKey: signing.publicKey,
    })
  })

  it("runs the external daily backup CLI and verifies a same-day retry without a second manifest", async () => {
    const { test, client } = await freshStorage()
    const organizationId = await database.createOrganization()
    await insertErasure(database.pool, organizationId, "pending")
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const tools = getTools()
    const root = makeRoot()
    const cli = fileURLToPath(new URL("./cli/external-backup.ts", import.meta.url))
    const env = {
      DATABASE_URL: database.backupUrl,
      PORTFOLIO_AGE_RECIPIENT: age.recipient,
      PORTFOLIO_SIGNING_PRIVATE_KEY: signing.privateKey,
      PORTFOLIO_SIGNING_KEY_REF: "host-ed25519:test-1",
      PORTFOLIO_CONFIG_VERSION: String(CONFIG.version),
      PORTFOLIO_CONFIG_SHA256: CONFIG.sha256,
      PORTFOLIO_CONFIG_SIZE: CONFIG.size,
      PORTFOLIO_TEMP_DIRECTORY: join(root, "tmp"),
      PORTFOLIO_R2_ENDPOINT: test.endpoint,
      PORTFOLIO_R2_BUCKET: test.bucket,
      PORTFOLIO_R2_ACCESS_KEY_ID: test.accessKeyId,
      PORTFOLIO_R2_SECRET_ACCESS_KEY: test.secretAccessKey,
      PATH: `${tools.directory}:${process.env.PATH}`,
    }
    const first = await runCli(cli, env)
    expect({ code: first.code, stderr: first.stderr }).toEqual({ code: 0, stderr: "" })
    expect(first.stdout).toMatch(
      /^external backup completed: [A-Za-z0-9-]+ \(daily\/[0-9]{4}-[0-9]{2}-[0-9]{2}\/backup-manifest\.json\)\n$/
    )
    const before = await client.listKeys("daily/")
    const second = await runCli(cli, env)
    expect({ code: second.code, stderr: second.stderr }).toEqual({ code: 0, stderr: "" })
    expect(second.stdout).toMatch(
      /^external backup verified: [A-Za-z0-9-]+ \(daily\/[0-9]{4}-[0-9]{2}-[0-9]{2}\/backup-manifest\.json\)\n$/
    )
    expect(await client.listKeys("daily/")).toEqual(before)
  })

  it("runs local-retention and backup-verify CLIs with the non-superuser portfolio_backup role", async () => {
    const { test, client } = await freshStorage()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const roleClient = new pg.Client({ connectionString: database.backupUrl })
    roleClient.on("error", () => undefined)
    await roleClient.connect()
    try {
      const { rows } = await roleClient.query<{ current_user: string; rolsuper: boolean }>(
        "select current_user, rolsuper from pg_catalog.pg_roles where rolname = current_user"
      )
      expect(rows).toEqual([{ current_user: "portfolio_backup", rolsuper: false }])
    } finally {
      await roleClient.end().catch(() => undefined)
    }
    const root = makeRoot()
    const backups = join(root, "backups")
    const pruneCli = fileURLToPath(new URL("./cli/prune-local-backups.ts", import.meta.url))
    const prune = await runCli(pruneCli, {
      DATABASE_URL: database.backupUrl,
      PORTFOLIO_BACKUP_DIRECTORY: backups,
      PORTFOLIO_SIGNING_PUBLIC_KEYS: JSON.stringify({
        "host-ed25519:test-1": signing.publicKey,
      }),
    })
    expect({ code: prune.code, stderr: prune.stderr }).toEqual({ code: 0, stderr: "" })
    expect(prune.stdout).toMatch(
      /^local backups pruned: removed=0 kept=0 residues=0 erasures-removed=0 erasures-kept=0\n$/
    )

    const created = await createExternalBackup(
      await backupOptions(client, new ManualClock("2026-12-24T03:00:00.000Z"), age, signing)
    )
    const verifyCli = fileURLToPath(new URL("./cli/verify-backups.ts", import.meta.url))
    const verify = await runCli(verifyCli, {
      DATABASE_URL: database.backupUrl,
      PORTFOLIO_SIGNING_PUBLIC_KEYS: JSON.stringify({
        "host-ed25519:test-1": signing.publicKey,
      }),
      PORTFOLIO_R2_ENDPOINT: test.endpoint,
      PORTFOLIO_R2_BUCKET: test.bucket,
      PORTFOLIO_R2_ACCESS_KEY_ID: test.accessKeyId,
      PORTFOLIO_R2_SECRET_ACCESS_KEY: test.secretAccessKey,
      PORTFOLIO_MAX_BACKUP_AGE_SECONDS: "9000000",
      PORTFOLIO_MAX_COVERAGE_DELAY_SECONDS: "9000000",
    })
    expect({ code: verify.code, stderr: verify.stderr }).toEqual({ code: 0, stderr: "" })
    expect(verify.stdout).toMatch(/^remote verification ok: manifests=1 batches=1\n$/)
    expect(created.manifest.id).toBeTruthy()
  })
})

describe("periodic remote verification with public keys only (Spec 004, 8.1/T13)", () => {
  it("reports tampered objects, invalid erasure batches and delayed coverage with an action deadline", async () => {
    const { client } = await freshStorage()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const keys = { "host-ed25519:test-1": signing.publicKey }
    const clock = new ManualClock("2026-12-24T03:00:00.000Z")
    const options = await backupOptions(client, clock, age, signing)
    const created = await createExternalBackup(options)
    const ok = await verifyRemoteState({
      storage: client,
      signingPublicKeys: keys,
      clock: new ManualClock("2026-12-24T03:30:00.000Z"),
      maxCoverageDelayMs: 60 * 60 * 1000,
      maxBackupAgeMs: 25 * 60 * 60 * 1000,
      actionDeadlineMs: 30 * 60 * 1000,
    })
    expect(ok).toEqual({ manifestsVerified: 1, batchesVerified: 1, alerts: [] })

    const dumpKey = `daily/${created.date}/${created.manifest.id}/database.dump.age`
    await client.putObject(dumpKey, new TextEncoder().encode("truncated"), { condition: false })
    const tampered = await verifyRemoteState({
      storage: client,
      signingPublicKeys: keys,
      clock: new ManualClock("2026-12-24T03:30:00.000Z"),
      maxCoverageDelayMs: 60 * 60 * 1000,
      maxBackupAgeMs: 25 * 60 * 60 * 1000,
      actionDeadlineMs: 30 * 60 * 1000,
    })
    expect(tampered.alerts).toContainEqual(
      expect.objectContaining({ code: "backup-set-invalid", subject: created.manifestKey })
    )

    const destination = createS3ErasureDestination(client)
    const batchKey = (await destination.list!())[0]!
    await client.putObject(`erasures/${batchKey}/ciphertext.age`, new TextEncoder().encode("bad"), {
      condition: false,
    })
    const badBatch = await verifyRemoteState({
      storage: client,
      signingPublicKeys: keys,
      clock: new ManualClock("2026-12-24T03:30:00.000Z"),
      maxCoverageDelayMs: 60 * 60 * 1000,
      maxBackupAgeMs: 25 * 60 * 60 * 1000,
      actionDeadlineMs: 30 * 60 * 1000,
    })
    expect(badBatch.alerts).toContainEqual(
      expect.objectContaining({ code: "erasure-batch-invalid", subject: batchKey })
    )
    expect(badBatch.alerts).toContainEqual(
      expect.objectContaining({ code: "erasure-batch-missing", subject: "erasures/" })
    )

    const fresh = await freshStorage()
    const age2 = await generateAgeIdentity()
    const signing2 = generateEd25519KeyPair()
    const created2 = await createExternalBackup(
      await backupOptions(fresh.client, new ManualClock("2026-12-24T03:00:00.000Z"), age2, signing2)
    )
    const delayed = await verifyRemoteState({
      storage: fresh.client,
      signingPublicKeys: { "host-ed25519:test-1": signing2.publicKey },
      clock: new ManualClock("2026-12-24T09:00:00.000Z"),
      maxCoverageDelayMs: 60 * 60 * 1000,
      maxBackupAgeMs: 25 * 60 * 60 * 1000,
      actionDeadlineMs: 30 * 60 * 1000,
    })
    expect(delayed.alerts).toContainEqual(
      expect.objectContaining({
        code: "erasure-coverage-delayed",
        subject: "erasures/",
        coverageAt: "2026-12-24T03:00:00.000Z",
        actionBy: "2026-12-24T09:30:00.000Z",
      })
    )
    expect(created2.manifest.id).toBeTruthy()
  })

  it("prints a copy whose missing objects may be a loss or an expiration", async () => {
    const { test, client } = await freshStorage()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const now = new ManualClock(new Date())
    await createExternalBackup(await backupOptions(client, now, age, signing))
    // Encrypted longer ago than the weekly lock, published now and without the dates of its objects.
    const encryptedAt = new Date(Date.now() - 40 * 86_400_000).toISOString()
    const file = (name: string) => ({ name, sha256: "a".repeat(64), size: "1", encryptedAt })
    const manifest = signJson(
      {
        version: 1 as const,
        id: "synthetic-copy",
        kind: "external" as const,
        snapshotAt: encryptedAt,
        erasureSequence: "0",
        configVersion: CONFIG.version,
        configSha256: CONFIG.sha256,
        configSize: CONFIG.size,
        keyRef: "host-ed25519:test-1",
        files: { dump: file("database.dump.age"), baseline: file("baseline.json.age") },
      },
      signing.privateKey
    )
    const monday = new Date(encryptedAt)
    monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7))
    const thursday = new Date(monday.getTime() + 3 * 86_400_000)
    const dayOfYear =
      (Date.UTC(thursday.getUTCFullYear(), thursday.getUTCMonth(), thursday.getUTCDate()) -
        Date.UTC(thursday.getUTCFullYear(), 0, 1)) /
      86_400_000
    const week = String(Math.floor(dayOfYear / 7) + 1).padStart(2, "0")
    const manifestKey = `weekly/${thursday.getUTCFullYear()}-W${week}/backup-manifest.json`
    await client.putObject(manifestKey, new TextEncoder().encode(JSON.stringify(manifest)))
    const cli = fileURLToPath(new URL("./cli/verify-backups.ts", import.meta.url))
    const result = await runCli(cli, {
      DATABASE_URL: database.backupUrl,
      PORTFOLIO_SIGNING_PUBLIC_KEYS: JSON.stringify({ "host-ed25519:test-1": signing.publicKey }),
      PORTFOLIO_R2_ENDPOINT: test.endpoint,
      PORTFOLIO_R2_BUCKET: test.bucket,
      PORTFOLIO_R2_ACCESS_KEY_ID: test.accessKeyId,
      PORTFOLIO_R2_SECRET_ACCESS_KEY: test.secretAccessKey,
    })
    expect(result.stderr).toBe("")
    expect(result.stdout.split("\n")).toContain(
      `remote-verification: expiration-unconfirmed ${manifestKey}`
    )
    expect(result.code).toBe(0)
  })

  it("runs the non-decrypting backup verification CLI with only public keys", async () => {
    const { test, client } = await freshStorage()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const created = await createExternalBackup(
      await backupOptions(client, new ManualClock("2026-12-24T03:00:00.000Z"), age, signing)
    )
    await client.putObject(
      "erasures/20261223T030000000Z-oldpartial/ciphertext.age",
      new TextEncoder().encode("partial residue"),
      { condition: true }
    )
    const cli = fileURLToPath(new URL("./cli/verify-backups.ts", import.meta.url))
    const result = await runCli(cli, {
      DATABASE_URL: database.backupUrl,
      PORTFOLIO_SIGNING_PUBLIC_KEYS: JSON.stringify({
        "host-ed25519:test-1": signing.publicKey,
      }),
      PORTFOLIO_R2_ENDPOINT: test.endpoint,
      PORTFOLIO_R2_BUCKET: test.bucket,
      PORTFOLIO_R2_ACCESS_KEY_ID: test.accessKeyId,
      PORTFOLIO_R2_SECRET_ACCESS_KEY: test.secretAccessKey,
      PORTFOLIO_MAX_BACKUP_AGE_SECONDS: "9000000",
      PORTFOLIO_MAX_COVERAGE_DELAY_SECONDS: "9000000",
    })
    expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" })
    expect(result.stdout).toMatch(/^remote verification ok: manifests=[0-9]+ batches=[0-9]+\n$/)
    expect(created.manifest.id).toBeTruthy()
  })
})

describe("backup and local-retention locking (Spec 004, 8.1/T13)", () => {
  it("refuses concurrent retention while an external backup is paused in pg_dump and lets it finish", async () => {
    const { client } = await freshStorage()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const options = await backupOptions(
      client,
      new ManualClock("2026-12-24T03:00:00.000Z"),
      age,
      signing
    )
    const root = makeRoot()
    const backups = join(root, "backups")
    const tempRoot = join(backups, ".tmp")
    const marker = join(root, "dump-started")
    const release = join(root, "dump-release")
    const pgDump = join(root, "paused-pg-dump")
    const pgRestore = join(root, "ok-pg-restore")
    writeFileSync(
      pgDump,
      `#!/bin/sh\nset -eu\ntouch ${JSON.stringify(marker)}\nwhile [ ! -f ${JSON.stringify(release)} ]; do sleep 0.05; done\nprintf PGDMP\n`,
      { mode: 0o700 }
    )
    writeFileSync(pgRestore, "#!/bin/sh\nexit 0\n", { mode: 0o700 })
    const pending = createExternalBackup({
      ...options,
      tempRoot,
      pgDumpBinary: pgDump,
      pgRestoreBinary: pgRestore,
    })
    const deadline = Date.now() + 15_000
    while (!existsSync(marker)) {
      if (Date.now() > deadline) throw new Error("paused pg_dump did not start")
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const retention = await pruneLocalBackups({
      directory: backups,
      clock: new ManualClock("2026-12-24T04:00:00.000Z"),
      signingPublicKeys: { "host-ed25519:test-1": signing.publicKey },
    }).catch((error: Error) => error)
    expect(String(retention)).toMatch(/another local backup operation is already running/)
    expect(existsSync(marker)).toBe(true)
    writeFileSync(release, "go", { mode: 0o600 })
    const result = await pending
    expect(result.status).toBe("created")
    expect(await client.listKeys("daily/")).toContain(result.manifestKey)
  })
})

describe("Ed25519 signing key rotation across daily and GFS copies (Spec 004, 8.1)", () => {
  it("compensates a weekly copy signed by the old key after rotating to a new key", async () => {
    const { client } = await freshStorage()
    const age = await generateAgeIdentity()
    const oldKey = generateEd25519KeyPair()
    const newKey = generateEd25519KeyPair()
    const history = {
      "host-ed25519:A": oldKey.publicKey,
      "host-ed25519:B": newKey.publicKey,
    }
    const sunday = await backupOptions(
      client,
      new ManualClock("2026-12-20T03:00:00.000Z"),
      age,
      oldKey,
      {
        keyRef: "host-ed25519:A",
        storage: failingStorage(client, (key) => key === "weekly/2026-W51/backup-manifest.json"),
      }
    )
    await expect(createExternalBackup(sunday)).rejects.toThrow(/injected boundary failure/)
    const monday = await backupOptions(
      client,
      new ManualClock("2026-12-21T03:00:00.000Z"),
      age,
      newKey,
      {
        keyRef: "host-ed25519:B",
        signingPublicKeys: history,
      }
    )
    const next = await createExternalBackup(monday)
    expect(next.status).toBe("created")
    expect(next.weekly).toMatchObject({
      period: "2026-W51",
      manifestKey: "weekly/2026-W51/backup-manifest.json",
      status: "created",
    })
    expect(next.weekly?.manifest.keyRef).toBe("host-ed25519:A")
    expect(
      await verifyRemoteBackupSet({
        storage: client,
        manifestKey: "weekly/2026-W51/backup-manifest.json",
        signingPublicKeys: history,
      })
    ).toEqual(next.weekly?.manifest)
  })

  it("compensates a monthly copy signed by the old key and verifies existing weekly copies after rotation", async () => {
    const { client } = await freshStorage()
    const age = await generateAgeIdentity()
    const oldKey = generateEd25519KeyPair()
    const newKey = generateEd25519KeyPair()
    const history = {
      "host-ed25519:A": oldKey.publicKey,
      "host-ed25519:B": newKey.publicKey,
    }
    const nov29 = await backupOptions(
      client,
      new ManualClock("2026-11-29T03:00:00.000Z"),
      age,
      oldKey,
      { keyRef: "host-ed25519:A" }
    )
    const prior = await createExternalBackup(nov29)
    const dec1 = await backupOptions(
      client,
      new ManualClock("2026-12-01T03:00:00.000Z"),
      age,
      newKey,
      { keyRef: "host-ed25519:B", signingPublicKeys: history }
    )
    const next = await createExternalBackup(dec1)
    expect(next.status).toBe("created")
    expect(next.monthly).toMatchObject({
      period: "2026-11",
      manifestKey: "monthly/2026-11/backup-manifest.json",
      status: "created",
    })
    expect(next.monthly?.manifest.keyRef).toBe("host-ed25519:A")
    expect(next.monthly?.manifest.id).toBe(prior.manifest.id)
    expect(next.weekly).toMatchObject({
      period: "2026-W48",
      manifestKey: "weekly/2026-W48/backup-manifest.json",
      status: "existing",
    })
    expect(next.weekly?.manifest.keyRef).toBe("host-ed25519:A")
  })

  it("refuses a daily set signed by an unknown key or by a revoked key", async () => {
    const { client } = await freshStorage()
    const age = await generateAgeIdentity()
    const oldKey = generateEd25519KeyPair()
    const otherKey = generateEd25519KeyPair()
    const createdAt = new ManualClock("2026-12-19T03:00:00.000Z")
    const original = await backupOptions(client, createdAt, age, oldKey, {
      keyRef: "host-ed25519:A",
    })
    await createExternalBackup(original)

    const unknown = await backupOptions(client, createdAt, age, otherKey, {
      keyRef: "host-ed25519:X",
    })
    const alerts: string[] = []
    await expect(
      createExternalBackup({ ...unknown, alert: (alert) => alerts.push(alert.code) })
    ).rejects.toThrow(/existing backup set is invalid/)
    expect(alerts).toContain("remote-backup-existing-invalid")

    const revoked = await backupOptions(
      client,
      new ManualClock("2026-12-19T12:00:00.000Z"),
      age,
      otherKey,
      {
        keyRef: "host-ed25519:B",
        signingPublicKeys: {
          "host-ed25519:A": {
            publicKey: oldKey.publicKey,
            revokedAt: "2026-12-19T00:00:00.000Z",
          },
          "host-ed25519:B": otherKey.publicKey,
        },
      }
    )
    const revokedAlerts: string[] = []
    await expect(
      createExternalBackup({ ...revoked, alert: (alert) => revokedAlerts.push(alert.code) })
    ).rejects.toThrow(/existing backup set is invalid/)
    expect(revokedAlerts).toContain("remote-backup-existing-invalid")
  })
})

describe("conditional uploads during concurrent same-day attempts (Spec 004, 8.1/T13)", () => {
  it("uses conditional PUTs for every daily object and settles a race between two tempRoots", async () => {
    const { client } = await freshStorage()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const optionsA = await backupOptions(
      client,
      new ManualClock("2026-12-24T03:00:00.000Z"),
      age,
      signing
    )
    const optionsB = await backupOptions(
      client,
      new ManualClock("2026-12-24T03:00:01.000Z"),
      age,
      signing
    )
    const manifestKey = "daily/2026-12-24/backup-manifest.json"
    const puts: Array<{ key: string; condition: boolean | undefined }> = []
    let arrivals = 0
    let releaseGate: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve
    })
    const barrier = async () => {
      arrivals += 1
      if (arrivals === 2) releaseGate?.()
      await gate
    }
    const racing = (base: S3ObjectStorage) => {
      let waited = false
      const wrapped: S3ObjectStorage = {
        getObject: async (key) => {
          if (key === manifestKey && !waited) {
            waited = true
            await barrier()
          }
          return base.getObject(key)
        },
        putObject: async (key, bytes, options) => {
          puts.push({ key, condition: options?.condition })
          return base.putObject(key, bytes, options)
        },
        listKeys: (prefix) => base.listKeys(prefix),
      }
      return wrapped
    }
    const [first, second] = await Promise.all([
      createExternalBackup({
        ...optionsA,
        storage: racing(client),
        erasureDestination: createS3ErasureDestination(racing(client)),
      }),
      createExternalBackup({
        ...optionsB,
        storage: racing(client),
        erasureDestination: createS3ErasureDestination(racing(client)),
      }),
    ])
    expect(new Set([first.status, second.status])).toEqual(new Set(["created", "existing"]))
    const winner = first.status === "created" ? first : second
    const dailyPuts = puts.filter((put) => put.key.startsWith("daily/2026-12-24/"))
    expect(dailyPuts.length).toBeGreaterThanOrEqual(6)
    expect(dailyPuts.every((put) => put.condition === true)).toBe(true)
    expect(dailyPuts.filter((put) => put.key === manifestKey).length).toBeGreaterThanOrEqual(2)
    expect((await client.listKeys("daily/")).filter((key) => key === manifestKey)).toEqual([
      manifestKey,
    ])
    expect(
      await verifyRemoteBackupSet({
        storage: client,
        manifestKey,
        signingPublicKeys: { "host-ed25519:test-1": signing.publicKey },
      })
    ).toEqual(winner.manifest)
  })
})

describe("same-day retry after a transient R2 failure (Spec 004, 8.1)", () => {
  it("converges to one valid daily set when the next invocation succeeds", async () => {
    const { client } = await freshStorage()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const manifestKey = "daily/2026-12-24/backup-manifest.json"
    const options = await backupOptions(
      client,
      new ManualClock("2026-12-24T03:00:00.000Z"),
      age,
      signing,
      { storage: failingStorage(client, (key) => key === manifestKey) }
    )
    await expect(createExternalBackup(options)).rejects.toThrow(/injected boundary failure/)
    expect(
      (await client.listKeys("daily/")).filter((key) => key.endsWith("/backup-manifest.json"))
    ).toEqual([])
    const retry = await createExternalBackup({
      ...options,
      storage: client,
      clock: new ManualClock("2026-12-24T03:15:00.000Z"),
    })
    expect(retry.status).toBe("created")
    expect(
      (await client.listKeys("daily/")).filter((key) => key.endsWith("/backup-manifest.json"))
    ).toEqual([manifestKey])
    expect(
      await verifyRemoteBackupSet({
        storage: client,
        manifestKey,
        signingPublicKeys: { "host-ed25519:test-1": signing.publicKey },
      })
    ).toEqual(retry.manifest)
  })
})

describe("current signing key validity (Spec 004, 8.1)", () => {
  it("refuses to sign a new daily set with a revoked current key", async () => {
    const { client } = await freshStorage()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const options = await backupOptions(
      client,
      new ManualClock("2026-12-24T03:00:00.000Z"),
      age,
      signing,
      {
        signingPublicKeys: {
          "host-ed25519:test-1": {
            publicKey: signing.publicKey,
            revokedAt: "2026-12-24T00:00:00.000Z",
          },
        },
      }
    )
    await expect(createExternalBackup(options)).rejects.toThrow(/manifest signing key/)
    expect(await client.listKeys("daily/")).toEqual([])
  })
})

describe("pre-migration gate with an R2 erasure destination (Spec 004, 6.1/8.1)", () => {
  it("writes and verifies the erasure batch in S3 and blocks migration when S3 fails", async () => {
    const { client } = await freshStorage()
    const organizationId = await database.createOrganization()
    await insertErasure(database.pool, organizationId, "pending")
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const tools = getTools()
    const root = makeRoot()
    const localDestination = createLocalErasureDestination(join(root, "local-erasures"))
    const remoteDestination = createS3ErasureDestination(client)
    const base = {
      connectionString: database.backupUrl,
      configVersion: CONFIG.version,
      configSha256: CONFIG.sha256,
      configSize: CONFIG.size,
      kind: "pre-migration" as const,
      ageRecipient: age.recipient,
      signingPrivateKey: signing.privateKey,
      keyRef: "host-ed25519:test-1",
      clock: new ManualClock("2026-12-03T03:00:00.000Z"),
      pgDumpBinary: tools.pgDump,
      pgRestoreBinary: tools.pgRestore,
    }
    let migrated = 0
    const result = await runPreMigrationGate({
      ...base,
      directory: join(root, "backups"),
      erasureDestination: localDestination,
      remoteErasureDestination: remoteDestination,
      migrate: async () => {
        migrated += 1
      },
    })
    expect(migrated).toBe(1)
    expect(result.backup?.manifest.kind).toBe("pre-migration")
    expect(await remoteDestination.list!()).toHaveLength(1)
    expect(
      await verifyStoredErasureBatch({
        destination: remoteDestination,
        key: (await remoteDestination.list!())[0]!,
        signingPublicKey: signing.publicKey,
      })
    ).toMatchObject({ sequence: result.backup?.manifest.erasureSequence })

    let blocked = 0
    const blockedRoot = makeRoot()
    await expect(
      runPreMigrationGate({
        ...base,
        directory: join(blockedRoot, "blocked-backups"),
        erasureDestination: createLocalErasureDestination(join(blockedRoot, "local-erasures")),
        remoteErasureDestination: {
          write: async () => {
            throw new Error("R2 write failed")
          },
          read: async () => ({ envelope: {}, ciphertext: new Uint8Array() }),
        },
        migrate: async () => {
          blocked += 1
        },
      })
    ).rejects.toThrow("R2 write failed")
    expect(blocked).toBe(0)
    expect(existsSync(join(blockedRoot, "blocked-backups"))).toBe(true)
    expect(
      readdirSync(join(blockedRoot, "blocked-backups"), { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .map((entry) => entry.name)
    ).toEqual([])
  })

  it("accepts a UTC midnight rollover and rejects a signed set copied to another day key", async () => {
    const { client } = await freshStorage()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const keys = { "host-ed25519:test-1": signing.publicKey }
    const late = await createExternalBackup(
      await backupOptions(client, new ManualClock("2026-12-24T23:59:59.000Z"), age, signing)
    )
    const early = await createExternalBackup(
      await backupOptions(client, new ManualClock("2026-12-25T00:00:00.000Z"), age, signing)
    )
    expect(late.manifestKey).toBe("daily/2026-12-24/backup-manifest.json")
    expect(early.manifestKey).toBe("daily/2026-12-25/backup-manifest.json")
    for (const key of [late.manifestKey, early.manifestKey]) {
      await verifyRemoteBackupSet({ storage: client, manifestKey: key, signingPublicKeys: keys })
    }

    const wrongBucket = await freshStorage()
    const wrong = wrongBucket.client
    const wrongAge = await generateAgeIdentity()
    const wrongSigning = generateEd25519KeyPair()
    const wrongKeys = { "host-ed25519:test-1": wrongSigning.publicKey }
    await createExternalBackup(
      await backupOptions(
        wrong,
        new ManualClock("2026-12-23T03:00:00.000Z"),
        wrongAge,
        wrongSigning
      )
    )
    for (const key of await wrong.listKeys("daily/2026-12-23/")) {
      const copied = key.replace("daily/2026-12-23/", "daily/2026-12-24/")
      await wrong.putObject(copied, await wrong.getObject(key), { condition: true })
    }
    const wrongManifest = await wrong.getObject("daily/2026-12-24/backup-manifest.json")
    const alerts: string[] = []
    const options = await backupOptions(
      wrong,
      new ManualClock("2026-12-24T03:15:00.000Z"),
      wrongAge,
      wrongSigning
    )
    await expect(
      createExternalBackup({ ...options, alert: (alert) => alerts.push(alert.code) })
    ).rejects.toThrow(/existing backup set is invalid/)
    expect(alerts).toContain("remote-backup-existing-invalid")
    expect(await wrong.getObject("daily/2026-12-24/backup-manifest.json")).toEqual(wrongManifest)
    const verified = await verifyRemoteState({
      storage: wrong,
      signingPublicKeys: wrongKeys,
      clock: new ManualClock("2026-12-24T04:00:00.000Z"),
      maxCoverageDelayMs: 60 * 60 * 1000,
      maxBackupAgeMs: 25 * 60 * 60 * 1000,
      actionDeadlineMs: 60 * 60 * 1000,
    })
    expect(verified.alerts).toContainEqual(
      expect.objectContaining({
        code: "backup-set-invalid",
        subject: "daily/2026-12-24/backup-manifest.json",
      })
    )
  })

  it("rejects supplied public-key history that omits the current keyRef before writing", async () => {
    const { client } = await freshStorage()
    const age = await generateAgeIdentity()
    const current = generateEd25519KeyPair()
    const old = generateEd25519KeyPair()
    const options = await backupOptions(
      client,
      new ManualClock("2026-12-24T03:00:00.000Z"),
      age,
      current,
      {
        keyRef: "host-ed25519:B",
        signingPublicKeys: { "host-ed25519:A": old.publicKey },
      }
    )
    await expect(createExternalBackup(options)).rejects.toThrow(/manifest signing key/)
    expect(await client.listKeys("daily/")).toEqual([])
    expect(await client.listKeys("erasures/")).toEqual([])
  })

  it("never publishes a daily manifest when the erasure export write or read verification fails", async () => {
    const { client } = await freshStorage()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const writeFailure = await backupOptions(
      client,
      new ManualClock("2026-12-24T03:00:00.000Z"),
      age,
      signing
    )
    await expect(
      createExternalBackup({
        ...writeFailure,
        erasureDestination: {
          write: async () => {
            throw new Error("export publish failed")
          },
          read: async () => ({ envelope: {}, ciphertext: new Uint8Array() }),
        },
      })
    ).rejects.toThrow(/export publish failed/)
    expect(await client.listKeys("daily/")).toEqual([])

    const realDestination = createS3ErasureDestination(client)
    const readFailure = await backupOptions(
      client,
      new ManualClock("2026-12-24T03:00:00.000Z"),
      age,
      signing
    )
    await expect(
      createExternalBackup({
        ...readFailure,
        erasureDestination: {
          write: (batch) => realDestination.write(batch),
          read: async () => ({ envelope: {}, ciphertext: new TextEncoder().encode("bad") }),
        },
      })
    ).rejects.toThrow(/erasure|invalid|signature/)
    expect(await client.listKeys("daily/")).toEqual([])
  })

  it("uses conditional PUTs for daily, weekly, monthly and erasure objects", async () => {
    const { client } = await freshStorage()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const puts: Array<{ key: string; condition: boolean | undefined }> = []
    const recording: S3ObjectStorage = {
      putObject: async (key, bytes, options) => {
        puts.push({ key, condition: options?.condition })
        return client.putObject(key, bytes, options)
      },
      getObject: (key) => client.getObject(key),
      listKeys: (prefix) => client.listKeys(prefix),
    }
    const options = await backupOptions(
      client,
      new ManualClock("2026-05-31T03:00:00.000Z"),
      age,
      signing,
      {
        storage: recording,
        erasureDestination: createS3ErasureDestination(recording),
      }
    )
    const result = await createExternalBackup(options)
    expect(result.weekly).toMatchObject({ kind: "weekly", status: "created" })
    expect(result.monthly).toMatchObject({ kind: "monthly", status: "created" })
    for (const prefix of ["daily/", "weekly/", "monthly/", "erasures/"]) {
      const prefixPuts = puts.filter((put) => put.key.startsWith(prefix))
      expect(prefixPuts.length, prefix).toBeGreaterThan(0)
      expect(
        prefixPuts.every((put) => put.condition === true),
        prefix
      ).toBe(true)
    }
  })

  it("falls back to the last valid daily when the latest daily is invalid, and still alerts", async () => {
    const { client } = await freshStorage()
    const age = await generateAgeIdentity()
    const oldKey = generateEd25519KeyPair()
    const newKey = generateEd25519KeyPair()
    const history = {
      "host-ed25519:A": {
        publicKey: oldKey.publicKey,
        revokedAt: "2026-12-20T00:00:00.000Z",
      },
      "host-ed25519:B": newKey.publicKey,
    }
    const saturday = await backupOptions(
      client,
      new ManualClock("2026-12-19T03:00:00.000Z"),
      age,
      oldKey,
      { keyRef: "host-ed25519:A" }
    )
    const sat = await createExternalBackup(saturday)
    const sunday = await backupOptions(
      client,
      new ManualClock("2026-12-20T03:00:00.000Z"),
      age,
      oldKey,
      {
        keyRef: "host-ed25519:A",
        storage: failingStorage(client, (key) => key === "weekly/2026-W51/backup-manifest.json"),
      }
    )
    await expect(createExternalBackup(sunday)).rejects.toThrow(/injected boundary failure/)
    const monday = await backupOptions(
      client,
      new ManualClock("2026-12-21T03:00:00.000Z"),
      age,
      newKey,
      { keyRef: "host-ed25519:B", signingPublicKeys: history }
    )
    const alerts: string[] = []
    const next = await createExternalBackup({ ...monday, alert: (a) => alerts.push(a.code) })
    expect(next.status).toBe("created")
    expect(next.weekly).toMatchObject({
      period: "2026-W51",
      manifestKey: "weekly/2026-W51/backup-manifest.json",
      status: "created",
    })
    expect(next.weekly?.manifest.id).toBe(sat.manifest.id)
    expect(alerts).toContain("remote-backup-copy-invalid")
    expect(
      await verifyRemoteBackupSet({
        storage: client,
        manifestKey: "weekly/2026-W51/backup-manifest.json",
        signingPublicKeys: history,
      })
    ).toEqual(sat.manifest)
  })

  it("still publishes the monthly copy when the weekly copy fails", async () => {
    const { client } = await freshStorage()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const keys = { "host-ed25519:test-1": signing.publicKey }
    const dec26 = await backupOptions(
      client,
      new ManualClock("2026-12-26T03:00:00.000Z"),
      age,
      signing
    )
    await createExternalBackup(dec26)
    const jan1 = await backupOptions(
      client,
      new ManualClock("2027-01-01T03:00:00.000Z"),
      age,
      signing,
      {
        storage: failingStorage(
          client,
          (key) => key.startsWith("weekly/") && key.endsWith("/backup-manifest.json")
        ),
      }
    )
    await expect(createExternalBackup(jan1)).rejects.toThrow(/injected boundary failure/)
    const monthly = await verifyRemoteBackupSet({
      storage: client,
      manifestKey: "monthly/2026-12/backup-manifest.json",
      signingPublicKeys: keys,
    })
    expect(monthly.snapshotAt).toBe("2026-12-26T03:00:00.000Z")
    await expect(client.getObject("weekly/2026-W52/backup-manifest.json")).rejects.toThrow(
      /not found/
    )
  })
})

describe("creation dates of a copy when HEAD fails (Spec 004, 8.1/T14)", () => {
  // The real MinIO behind a proxy that answers 503 to the first HEAD requests of the weekly copy.
  const behindFaultyHead = async (failures: number) => {
    const upstream = new URL(s3.endpoint)
    let remaining = failures
    const proxy = http.createServer((request, response) => {
      if (request.method === "HEAD" && request.url?.includes("/weekly/") && remaining > 0) {
        remaining -= 1
        response.writeHead(503).end()
        return
      }
      const forwarded = http.request(
        {
          host: upstream.hostname,
          port: upstream.port,
          method: request.method,
          path: request.url,
          headers: request.headers,
        },
        (answer) => {
          response.writeHead(answer.statusCode ?? 500, answer.headers)
          answer.pipe(response)
        }
      )
      request.pipe(forwarded)
    })
    await new Promise<void>((ready) => proxy.listen(0, "127.0.0.1", ready))
    const bucket = await createTestBucket(s3, `portfolio-head-${randomUUID().slice(0, 8)}`)
    const storage = new S3Storage({
      endpoint: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
      bucket: bucket.bucket,
      region: s3.region,
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
    })
    const tools = getTools()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const alerts: string[] = []
    const options = {
      storage,
      connectionString: database.backupUrl,
      clock: new ManualClock("2026-12-20T03:00:00.000Z"),
      ageRecipient: age.recipient,
      signingPrivateKey: signing.privateKey,
      configVersion: CONFIG.version,
      configSha256: CONFIG.sha256,
      configSize: CONFIG.size,
      keyRef: "host-ed25519:test-1",
      erasureDestination: createS3ErasureDestination(storage),
      tempRoot: join(makeRoot(), "tmp"),
      pgDumpBinary: tools.pgDump,
      pgRestoreBinary: tools.pgRestore,
      alert: ({ code }: { code: string }) => alerts.push(code),
    }
    return {
      storage,
      options,
      alerts,
      close: () => new Promise<void>((closed) => proxy.close(() => closed())),
    }
  }
  const WEEKLY_MANIFEST = "weekly/2026-W51/backup-manifest.json"
  const dates = { "dump-created-at": expect.any(String), "baseline-created-at": expect.any(String) }

  it("repeats a transient HEAD failure and publishes the copy with its dates", async () => {
    const { storage, options, alerts, close } = await behindFaultyHead(2)
    try {
      expect((await createExternalBackup(options)).weekly?.status).toBe("created")
      expect(await storage.objectMetadata(WEEKLY_MANIFEST)).toEqual(dates)
      expect(alerts).toEqual([])
    } finally {
      await close()
    }
  })

  it("never publishes a copy without dates: alerts, fails and completes it in the next attempt", async () => {
    const { storage, options, alerts, close } = await behindFaultyHead(3)
    try {
      await expect(createExternalBackup(options)).rejects.toThrow(/503/)
      expect(alerts).toEqual(["remote-backup-copy-failed"])
      expect(await storage.listKeys(WEEKLY_MANIFEST)).toEqual([])
      const retried = await createExternalBackup(options)
      expect(retried).toMatchObject({ status: "existing", weekly: { status: "created" } })
      expect(await storage.objectMetadata(WEEKLY_MANIFEST)).toEqual(dates)
    } finally {
      await close()
    }
  })
})
