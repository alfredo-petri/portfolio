import { randomUUID } from "node:crypto"

import pg from "pg"
import { createHash } from "node:crypto"
import { inject, describe, expect, it } from "vitest"

import { closePool, listenPoolErrors } from "@portfolio/db"
import { dropDatabase, uniqueTestDatabaseName } from "@portfolio/db/testing"
import { setupTestDatabase } from "@portfolio/db/testing/vitest"

import { ManualClock, PostgresClock } from "./clock.ts"
import { generateAgeIdentity, generateEd25519KeyPair } from "./crypto.ts"
import { decryptErasureBatch, exportErasureBatch, runErasureExportCycle } from "./erasure-export.ts"
import { parseErasureEnvelope, verifyErasureEnvelope } from "./formats.ts"
import { openSnapshot } from "./snapshot.ts"
import { createLegacy042Database } from "./testing/legacy.ts"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const insertErasureOperation = async (
  pool: pg.Pool,
  organizationId: string,
  status: "pending" | "succeeded" | "denied" | "failed"
): Promise<{ operationId: string; messageId: string }> => {
  const operationId = randomUUID()
  const messageId = randomUUID()
  await pool.query(
    `insert into app.operation (organization_id, id, actor_key, action, resource_type, resource_id,
        idempotency_key, request_hash, status, created_at, completed_at)
      values ($1, $2, 'user:owner', 'contact-message.erase', 'contact-message', $3, $4, 'hash', $5, now(),
        case when $5 = 'pending' then null else now() end)`,
    [organizationId, operationId, messageId, randomUUID(), status]
  )
  return { operationId, messageId }
}

describe("erasure export (Spec 004, 8.1)", () => {
  const database = setupTestDatabase()

  it("exports the registry in a new transaction, signed and encrypted, with a verifiable envelope", async () => {
    const organizationId = await database.createOrganization()
    const first = await insertErasureOperation(database.pool, organizationId, "pending")
    const second = await insertErasureOperation(database.pool, organizationId, "succeeded")
    const third = await insertErasureOperation(database.pool, organizationId, "failed")
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const snapshotAt = new Date("2020-01-01T00:00:00.000Z")

    const batch = await exportErasureBatch({
      connectionString: database.backupUrl,
      clock: new PostgresClock(database.pool),
      ageRecipient: age.recipient,
      signingPrivateKey: signing.privateKey,
      keyRef: "host-ed25519:test-1",
      snapshotAt,
    })

    expect(batch.envelope.sequence).toMatch(/^[2-9][0-9]*$/)
    expect(Date.parse(batch.envelope.coverageAt)).toBeGreaterThanOrEqual(Date.now() - 5_000)
    expect(batch.envelope.signature).toBeTruthy()
    expect(verifyErasureEnvelope(batch.envelope, signing.publicKey, batch.ciphertext)).toBe(true)
    expect(verifyErasureEnvelope(batch.envelope, signing.publicKey, new Uint8Array())).toBe(false)
    expect(parseErasureEnvelope(batch.envelope, signing.publicKey, batch.ciphertext)).toEqual(
      batch.envelope
    )
    expect(Buffer.from(batch.ciphertext).toString("utf8")).not.toContain(organizationId)

    const entries = await decryptErasureBatch({
      envelope: batch.envelope,
      ciphertext: batch.ciphertext,
      ageIdentity: age.identity,
      signingPublicKey: signing.publicKey,
    })
    const byOperation = new Map(entries.map((entry) => [entry.operationId, entry]))
    expect(byOperation.get(first.operationId)).toMatchObject({
      state: "pending",
      stateVersion: 1,
      reason: null,
      messageId: first.messageId,
    })
    expect(byOperation.get(second.operationId)).toMatchObject({
      state: "done",
      stateVersion: 2,
      reason: null,
    })
    expect(byOperation.get(third.operationId)).toMatchObject({
      state: "denied",
      stateVersion: 2,
      reason: "failed",
    })
    expect(Object.keys(entries[0]!)).toEqual([
      "organizationId",
      "operationId",
      "messageId",
      "occurredAt",
      "state",
      "stateVersion",
      "reason",
      "sequence",
    ])
    expect(entries.map((entry) => Number(entry.sequence)).sort((a, b) => a - b)).toEqual(
      expect.arrayContaining([expect.any(Number), expect.any(Number), expect.any(Number)])
    )
    expect(batch.envelope.ciphertextSha256).toBe(
      createHash("sha256").update(batch.ciphertext).digest("hex")
    )
    expect(batch.envelope.ciphertextSize).toBe(String(batch.ciphertext.byteLength))
  })

  it("refuses to export when coverageAt would precede the snapshot", async () => {
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const future = new Date(Date.parse("2999-01-01T00:00:00.000Z"))
    await expect(
      exportErasureBatch({
        connectionString: database.backupUrl,
        clock: new PostgresClock(database.pool),
        ageRecipient: age.recipient,
        signingPrivateKey: signing.privateKey,
        keyRef: "host-ed25519:test-1",
        snapshotAt: future,
      })
    ).rejects.toThrow(/coverage/)
  })

  it("resends a new authenticated batch on every timer cycle even without new entries", async () => {
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const published: Array<{ envelope: typeof batch.envelope; ciphertext: Uint8Array }> = []
    const batch = await (async () => {
      await sleep(2)
      const result = await runErasureExportCycle({
        connectionString: database.backupUrl,
        clock: new PostgresClock(database.pool),
        ageRecipient: age.recipient,
        signingPrivateKey: signing.privateKey,
        keyRef: "host-ed25519:test-1",
        publish: async (value) => {
          published.push(value)
        },
      })
      await sleep(10)
      const second = await runErasureExportCycle({
        connectionString: database.backupUrl,
        clock: new PostgresClock(database.pool),
        ageRecipient: age.recipient,
        signingPrivateKey: signing.privateKey,
        keyRef: "host-ed25519:test-1",
        publish: async (value) => {
          published.push(value)
        },
      })
      expect(second.envelope.sequence).toBe(result.envelope.sequence)
      return result
    })()
    expect(published).toHaveLength(2)
    expect(published[1]!.envelope.coverageAt > published[0]!.envelope.coverageAt).toBe(true)
    expect(Buffer.from(published[1]!.ciphertext)).not.toEqual(Buffer.from(published[0]!.ciphertext))
    expect(published[1]!.envelope.signature).not.toBe(published[0]!.envelope.signature)
    expect(verifyErasureEnvelope(batch.envelope, signing.publicKey, batch.ciphertext)).toBe(true)
  })

  it("exports a legacy 0.4.2 database without app.erasure_registry with sequence 0", async () => {
    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName("portfolio_test_legacy")
    const { migrationUrl: url, backupUrl } = await createLegacy042Database(adminUrl, name)
    const pool = new pg.Pool({ connectionString: url, max: 2 })
    listenPoolErrors(pool, () => undefined)
    try {
      const organizationId = randomUUID()
      await pool.query("insert into app.organization (id, name) values ($1, 'Legacy')", [
        organizationId,
      ])
      const pendingId = randomUUID()
      const doneId = randomUUID()
      const failedId = randomUUID()
      for (const [id, status, completed] of [
        [pendingId, "pending", null],
        [doneId, "succeeded", new Date().toISOString()],
        [failedId, "failed", new Date().toISOString()],
      ] as const) {
        await pool.query(
          `insert into app.operation (organization_id, id, actor_key, action, resource_type, resource_id,
              idempotency_key, request_hash, status, created_at, completed_at)
            values ($1, $2, 'user:owner', 'contact-message.erase', 'contact-message', $3, $4, 'hash',
              $5, now(), $6)`,
          [organizationId, id, randomUUID(), randomUUID(), status, completed]
        )
      }
      // An erasure event without a terminal operation still participates, like the migration backfill.
      const eventId = randomUUID()
      const eventOperationId = randomUUID()
      await pool.query(
        `insert into app.domain_event (organization_id, id, type, version, occurred_at, actor_type,
            actor_id, subject_type, subject_id, operation_id, payload)
          values ($1, $2, 'contact.message-erased', 1, now(), 'user', 'user:owner', 'contact-message',
            $3, $4, '{}'::jsonb)`,
        [organizationId, eventId, randomUUID(), eventOperationId]
      )
      // The event says that the message of a failed operation was erased.
      const contradicted = randomUUID()
      const { rows: failed } = await pool.query<{ message: string }>(
        `insert into app.operation (organization_id, id, actor_key, action, resource_type, resource_id,
            idempotency_key, request_hash, status, created_at, completed_at)
          values ($1, $2, 'user:owner', 'contact-message.erase', 'contact-message', $3, $4, 'hash',
            'denied', now(), now()) returning resource_id::text as message`,
        [organizationId, contradicted, randomUUID(), randomUUID()]
      )
      await pool.query(
        `insert into app.domain_event (organization_id, id, type, version, occurred_at, actor_type,
            subject_type, subject_id, operation_id, payload)
          values ($1, $2, 'contact.message-erased', 1, now(), 'user', 'contact-message', $3, $4,
            '{}'::jsonb)`,
        [organizationId, randomUUID(), failed[0]!.message, contradicted]
      )
      const age = await generateAgeIdentity()
      const signing = generateEd25519KeyPair()
      const snapshot = await openSnapshot({
        connectionString: backupUrl,
        clock: new PostgresClock(pool),
      })
      let batch: Awaited<ReturnType<typeof exportErasureBatch>>
      let late: { operationId: string }
      try {
        // Fixed after the snapshot: the snapshot must not see it, the new export transaction must.
        late = await insertErasureOperation(pool, organizationId, "pending")
        batch = await exportErasureBatch({
          connectionString: backupUrl,
          clock: new PostgresClock(pool),
          ageRecipient: age.recipient,
          signingPrivateKey: signing.privateKey,
          keyRef: "host-ed25519:test-1",
          snapshotAt: snapshot.snapshotAt,
        })
        expect(snapshot.counts["app.operation"]).toBe("4")
        expect(Number(snapshot.counts["pgboss.queue"])).toBeGreaterThan(0)
        expect(snapshot.erasureSequence).toBe("0")
      } finally {
        await snapshot.commit()
      }
      expect(batch.envelope.sequence).toBe("0")
      const entries = await decryptErasureBatch({
        envelope: batch.envelope,
        ciphertext: batch.ciphertext,
        ageIdentity: age.identity,
        signingPublicKey: signing.publicKey,
      })
      expect(entries).toHaveLength(6)
      expect(entries.every((entry) => entry.sequence === "0")).toBe(true)
      const byOperation = new Map(entries.map((entry) => [entry.operationId, entry]))
      expect(byOperation.get(pendingId)).toMatchObject({ state: "pending", stateVersion: 1 })
      expect(byOperation.get(doneId)).toMatchObject({ state: "done", stateVersion: 2 })
      expect(byOperation.get(failedId)).toMatchObject({
        state: "denied",
        stateVersion: 2,
        reason: "failed",
      })
      expect(byOperation.get(eventOperationId)).toMatchObject({ state: "done", stateVersion: 2 })
      expect(byOperation.get(contradicted)).toMatchObject({ state: "done", stateVersion: 2 })
      expect(byOperation.get(late.operationId)).toMatchObject({ state: "pending", stateVersion: 1 })
    } finally {
      await closePool(pool, { timeoutMs: 2_000 }).catch(() => false)
      await dropDatabase(adminUrl, name)
    }
  })
  it("uses the injected clock for coverageAt and rejects a coverage before the snapshot", async () => {
    const organizationId = await database.createOrganization()
    await insertErasureOperation(database.pool, organizationId, "pending")
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const controlled = "2031-05-06T07:08:09.000Z"
    const batch = await exportErasureBatch({
      connectionString: database.backupUrl,
      clock: new ManualClock(controlled),
      ageRecipient: age.recipient,
      signingPrivateKey: signing.privateKey,
      keyRef: "host-ed25519:test-1",
    })
    expect(batch.envelope.coverageAt).toBe(controlled)
    const early = await exportErasureBatch({
      connectionString: database.backupUrl,
      clock: new ManualClock("2020-01-01T00:00:00.000Z"),
      ageRecipient: age.recipient,
      signingPrivateKey: signing.privateKey,
      keyRef: "host-ed25519:test-1",
      snapshotAt: new Date("2021-01-01T00:00:00.000Z"),
    }).catch((error: Error) => error)
    expect(String(early)).toMatch(/coverage precedes the snapshot/)
  })
})
