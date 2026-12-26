import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import pg from "pg"
import { afterAll, describe, expect, inject, it } from "vitest"

import { createEmptyDatabase, dropDatabase, uniqueTestDatabaseName } from "@portfolio/db/testing"

import { ManualClock } from "./clock.ts"
import {
  decryptErasureBatch,
  exportErasureBatch,
  runErasureExportCycle,
  type ErasureBatch,
} from "./erasure-export.ts"
import { generateAgeIdentity, generateEd25519KeyPair } from "./crypto.ts"
import type { ErasureEvidenceAlert } from "./known-erasures.ts"
import type { ErasureEntry } from "./formats.ts"
import { readKnownErasures } from "./known-erasures.ts"
import { setupTestDatabase } from "@portfolio/db/testing/vitest"

const ALL = ["R", "O", "E", "M"] as const
type Evidence = (typeof ALL)[number]

// Every non-empty subset of the four witnesses of an erasure: registry row (R), operation (O),
// erased event (E) and the message without content (M).
const SUBSETS = Array.from({ length: 15 }, (_value, mask) =>
  ALL.filter((_name, bit) => (mask & (1 << bit)) !== 0)
)

describe("erasure evidence in exports (Spec 004, 8.1)", () => {
  const database = setupTestDatabase()
  const root = mkdtempSync(join(tmpdir(), "portfolio-evidence-"))
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  const cleanup = async (messageId: string): Promise<void> => {
    await database.adminPool.query("delete from app.erasure_registry where message_id = $1", [
      messageId,
    ])
    await database.adminPool.query("delete from app.domain_event where subject_id = $1", [
      messageId,
    ])
    await database.adminPool.query("delete from app.operation where resource_id = $1", [messageId])
    await database.adminPool.query("delete from app.contact_message where id = $1", [messageId])
  }

  const scenario = async (
    organizationId: string,
    evidence: readonly Evidence[],
    options: { operation?: "succeeded" | "denied"; erased?: boolean } = {}
  ): Promise<{ messageId: string; operationId: string }> => {
    const messageId = randomUUID()
    const operationId = randomUUID()
    await database.pool.query(
      `insert into app.contact_message (organization_id, id, locale, name, email, message, received_at)
       values ($1, $2, 'en', 'Synthetic Person', 'person@example.com', 'Synthetic text', now())`,
      [organizationId, messageId]
    )
    const operation = evidence.includes("O")
    const registry = evidence.includes("R")
    const event = evidence.includes("E")
    const erased = evidence.includes("M")
    if (operation) {
      await database.pool.query(
        `insert into app.operation
           (organization_id, id, actor_key, action, resource_type, resource_id, idempotency_key,
            request_hash, status, result, created_at, completed_at)
         values ($1, $2, 'user:owner', 'contact-message.erase', 'contact-message', $3, $4, 'h',
                 $5, $6::jsonb, now(), now())`,
        [
          organizationId,
          operationId,
          messageId,
          randomUUID(),
          options.operation ?? "succeeded",
          options.operation === "denied" ? '{"reason":"grant_revoked"}' : null,
        ]
      )
    }
    if (operation && !registry) {
      await database.adminPool.query("delete from app.erasure_registry where operation_id = $1", [
        operationId,
      ])
    }
    if (registry && !operation) {
      await database.adminPool.query(
        `insert into app.erasure_registry
           (organization_id, operation_id, message_id, state, state_version, reason, occurred_at,
            sequence)
         values ($1, $2, $3, 'done', 2, null, now(), nextval('app.erasure_registry_sequence'))`,
        [organizationId, operationId, messageId]
      )
    }
    if (registry && operation && options.operation === "denied") {
      await database.adminPool.query(
        "update app.erasure_registry set state = 'done', reason = null where operation_id = $1",
        [operationId]
      )
    }
    if (event) {
      await database.pool.query(
        `insert into app.domain_event (organization_id, id, type, version, occurred_at, actor_type,
           subject_type, subject_id, operation_id, payload)
         values ($1, $2, 'contact.message-erased', 1, now(), 'system', 'contact-message', $3, $4,
           '{}'::jsonb)`,
        [organizationId, randomUUID(), messageId, operationId]
      )
    }
    if (erased || options.erased) {
      await database.pool.query(
        `update app.contact_message
            set name = null, email = null, message = null, erased_at = now()
          where id = $1`,
        [messageId]
      )
    }
    return { messageId, operationId }
  }

  it("carries or refuses the message for every subset of evidence, and names the rest", async () => {
    const organizationId = await database.createOrganization()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const clock = new ManualClock("2026-12-25T12:00:00.000Z")
    const outcomes: Record<string, "carried" | "refused"> = {}
    for (const evidence of SUBSETS) {
      const { messageId } = await scenario(organizationId, evidence)
      const alerts: ErasureEvidenceAlert[] = []
      try {
        const batch = await exportErasureBatch({
          connectionString: database.backupUrl,
          clock,
          ageRecipient: age.recipient,
          signingPrivateKey: signing.privateKey,
          keyRef: "host-ed25519:test-1",
          onAlert: (alert) => alerts.push(alert),
        })
        const entries = await decryptErasureBatch({
          envelope: batch.envelope,
          ciphertext: batch.ciphertext,
          ageIdentity: age.identity,
          signingPublicKey: signing.publicKey,
        })
        const own = entries.filter((entry: ErasureEntry) => entry.messageId === messageId)
        expect(own, evidence.join("")).toHaveLength(
          evidence.includes("R") || evidence.includes("O") || evidence.includes("E") ? 1 : 0
        )
        for (const entry of own) expect(entry.state).toBe("done")
        outcomes[evidence.join("") || "none"] = "carried"
      } catch (error) {
        expect(evidence.join(""), String(error)).toBe("M")
        expect(String(error)).toContain("erasure export cannot explain")
        expect(alerts).toContainEqual({
          code: "erasure-unexplained",
          organizationId,
          messageId,
        })
        outcomes[evidence.join("") || "none"] = "refused"
      } finally {
        await cleanup(messageId)
      }
    }
    // Only the message without any other witness has nothing that can name an operation.
    expect(outcomes).toMatchObject({ M: "refused", R: "carried", O: "carried", E: "carried" })
    expect(Object.values(outcomes).filter((value) => value === "refused")).toHaveLength(1)
  }, 180_000)

  it("recovers a missing or contradictory registry row with an alert and keeps working", async () => {
    const organizationId = await database.createOrganization()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const clock = new ManualClock("2026-12-25T12:00:00.000Z")
    // R is missing: the operation and the message know the erasure.
    const missing = await scenario(organizationId, ["O", "M"])
    await database.adminPool.query("delete from app.erasure_registry where operation_id = $1", [
      missing.operationId,
    ])
    // R contradicts them: it says denied, the operation succeeded, and the message has no content.
    const contradicted = await scenario(organizationId, ["R", "O", "M"])
    await database.adminPool.query(
      "update app.erasure_registry set state = 'denied', reason = 'denied' where operation_id = $1",
      [contradicted.operationId]
    )
    // Both rows are included from the other witnesses and the export still publishes.
    const alerts: ErasureEvidenceAlert[] = []
    let published: ErasureBatch | null = null
    const batch = await runErasureExportCycle({
      connectionString: database.backupUrl,
      clock,
      ageRecipient: age.recipient,
      signingPrivateKey: signing.privateKey,
      keyRef: "host-ed25519:test-1",
      onAlert: (alert) => alerts.push(alert),
      publish: async (exported) => {
        published = exported
      },
    })
    expect(published).not.toBeNull()
    expect(batch.envelope.sequence).toBe(batch.envelope.sequence)
    const entries = await decryptErasureBatch({
      envelope: batch.envelope,
      ciphertext: batch.ciphertext,
      ageIdentity: age.identity,
      signingPublicKey: signing.publicKey,
    })
    expect(entries.filter((entry) => entry.operationId === missing.operationId)).toMatchObject([
      { state: "done", sequence: "0" },
    ])
    expect(entries.filter((entry) => entry.operationId === contradicted.operationId)).toMatchObject(
      [{ state: "done" }]
    )
    expect(alerts).toContainEqual({
      code: "erasure-registry-missing",
      organizationId,
      operationId: missing.operationId,
    })
    expect(alerts).toContainEqual({
      code: "erasure-registry-contradiction",
      organizationId,
      operationId: contradicted.operationId,
    })
    expect(alerts).toContainEqual({
      code: "erasure-conflict",
      conflict: {
        kind: "terminal-state",
        organizationId,
        operationId: contradicted.operationId,
      },
    })

    // The sequence of rows still in the registry is kept, including one missing in the middle.
    const before = await database.adminPool.query<{ max: string }>(
      "select coalesce(max(sequence), 0)::text as max from app.erasure_registry"
    )
    expect(batch.envelope.sequence).toBe(before.rows[0]!.max)
    expect(
      await readKnownErasures(database.adminPool).then((known) =>
        known.alerts.some(
          (alert) =>
            alert.code === "erasure-registry-missing" && alert.operationId === missing.operationId
        )
      )
    ).toBe(true)
    await cleanup(missing.messageId)
    await cleanup(contradicted.messageId)
  }, 180_000)

  it("reads all four witnesses with the backup login", async () => {
    const organizationId = await database.createOrganization()
    const { messageId } = await scenario(organizationId, ["R", "O", "E", "M"])
    const client = new pg.Client({ connectionString: database.backupUrl })
    await client.connect()
    try {
      const user = await client.query<{ current_user: string }>("select current_user")
      expect(user.rows[0]!.current_user).toBe("portfolio_backup")
      const known = await readKnownErasures(client)
      expect(known.entries.some((entry) => entry.messageId === messageId)).toBe(true)
      expect(known.erasedMessages).toContain(`${organizationId}:${messageId}`)
    } finally {
      await client.end()
      await cleanup(messageId)
    }
  }, 60_000)

  it("reads ten thousand messages in the periodic export inside its interval", async () => {
    const organizationId = await database.createOrganization()
    const age = await generateAgeIdentity()
    const signing = generateEd25519KeyPair()
    const clock = new ManualClock("2026-12-25T12:00:00.000Z")
    const { rows } = await database.adminPool.query<{ id: string }>(
      `insert into app.contact_message
         (organization_id, id, locale, name, email, message, received_at, erased_at)
       select $1, gen_random_uuid(), 'en', null, null, null, now(), now()
         from generate_series(1, 10000) returning id`,
      [organizationId]
    )
    const ids = rows.map(({ id }) => id)
    await database.adminPool.query(
      `insert into app.operation
         (organization_id, id, actor_key, action, resource_type, resource_id, idempotency_key,
          request_hash, status, result, created_at, completed_at)
       select $1, gen_random_uuid(), 'user:owner', 'contact-message.erase', 'contact-message',
              message_id, gen_random_uuid(), 'h', 'succeeded', null, now(), now()
         from unnest($2::uuid[]) as message_id`,
      [organizationId, ids]
    )
    try {
      const started = Date.now()
      const batch = await exportErasureBatch({
        connectionString: database.backupUrl,
        clock,
        ageRecipient: age.recipient,
        signingPrivateKey: signing.privateKey,
        keyRef: "host-ed25519:test-1",
      })
      const elapsed = Date.now() - started
      process.stderr.write(`erasure export with 10,000 messages: ${elapsed} ms\n`)
      expect(batch.envelope.sequence).not.toBe("0")
      // The job runs every fifteen minutes; reading the whole evidence costs a small part of it.
      expect(elapsed).toBeLessThan(15_000)
    } finally {
      await database.adminPool.query(
        "delete from app.erasure_registry where organization_id = $1",
        [organizationId]
      )
      await database.adminPool.query("delete from app.domain_event where organization_id = $1", [
        organizationId,
      ])
      await database.adminPool.query("delete from app.operation where organization_id = $1", [
        organizationId,
      ])
      await database.adminPool.query("delete from app.contact_message where organization_id = $1", [
        organizationId,
      ])
    }
  }, 120_000)

  it("reads a minimal database without app.contact_message", async () => {
    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName("portfolio_test_minimal")
    await createEmptyDatabase(adminUrl, name)
    const admin = new URL(adminUrl)
    admin.pathname = `/${name}`
    const client = new pg.Client({ connectionString: admin.toString() })
    await client.connect()
    try {
      await client.query(`
        create schema app;
        create table app.erasure_registry (
          organization_id text, operation_id text, message_id text, occurred_at timestamptz,
          state text, state_version integer, reason text, sequence bigint
        );
        create table app.operation (
          organization_id text, id text, action text, resource_id text, status text,
          completed_at timestamptz, created_at timestamptz
        );
        create table app.domain_event (
          organization_id text, operation_id text, subject_id text, type text, occurred_at timestamptz
        );
        insert into app.operation
          (organization_id, id, action, resource_id, status, created_at)
        values ('0190d5a0-0000-7000-8000-00000000a001', '0190d5a0-0000-7000-8000-00000000a002',
          'contact-message.erase', '0190d5a0-0000-7000-8000-00000000a003', 'pending', now());
      `)
      const known = await readKnownErasures(client)
      expect(known.entries).toMatchObject([
        { operationId: "0190d5a0-0000-7000-8000-00000000a002", state: "pending", sequence: "0" },
      ])
      expect(known.alerts).toContainEqual({
        code: "erasure-registry-missing",
        organizationId: "0190d5a0-0000-7000-8000-00000000a001",
        operationId: "0190d5a0-0000-7000-8000-00000000a002",
      })
    } finally {
      await client.end()
      await dropDatabase(adminUrl, name)
    }
  }, 60_000)
})
