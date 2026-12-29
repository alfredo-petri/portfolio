import { randomUUID } from "node:crypto"

import pg from "pg"
import { afterEach, beforeAll, describe, expect, inject, it } from "vitest"

import { createEmptyDatabase, dropDatabase, uniqueTestDatabaseName } from "@portfolio/db/testing"
import { setupTestDatabase } from "@portfolio/db/testing/vitest"

import { ManualClock } from "./clock.ts"
import { generateAgeIdentity, generateEd25519KeyPair } from "./crypto.ts"
import { decryptErasureBatch, exportErasureBatch, runErasureExportCycle } from "./erasure-export.ts"
import { mergeErasureRegistry } from "./erasure-merge.ts"
import type { ErasureEntry } from "./formats.ts"
import {
  readKnownErasures,
  readNextErasureSequence,
  type ErasureEvidenceAlert,
} from "./known-erasures.ts"
import { runGuideSql } from "./testing/guide-sql.ts"

// What each witness of one request may say. `null` is a witness that was lost.
type Witnesses = {
  registry: "done" | "denied" | "pending" | null
  operation: "succeeded" | "denied" | null
  event: "erased" | null
  message: "clear" | "content"
}
const STATES: Witnesses[] = (["done", "denied", "pending", null] as const).flatMap((registry) =>
  (["succeeded", "denied", null] as const).flatMap((operation) =>
    (["erased", null] as const).flatMap((event) =>
      (["clear", "content"] as const).map((message) => ({ registry, operation, event, message }))
    )
  )
)

describe("witnesses of an erasure in the export (Spec 004, 8.1)", () => {
  const database = setupTestDatabase()
  const clock = new ManualClock("2026-12-25T12:00:00.000Z")
  const signing = generateEd25519KeyPair()
  let age: { recipient: string; identity: string }
  beforeAll(async () => {
    age = await generateAgeIdentity()
  })

  const options = () => ({
    connectionString: database.backupUrl,
    clock,
    ageRecipient: age.recipient,
    signingPrivateKey: signing.privateKey,
    keyRef: "host-ed25519:test-1",
  })
  const exported = async () => {
    const alerts: ErasureEvidenceAlert[] = []
    const batch = await exportErasureBatch({
      ...options(),
      onAlert: (alert) => alerts.push(alert),
    })
    const entries = await decryptErasureBatch({
      ...batch,
      ageIdentity: age.identity,
      signingPublicKey: signing.publicKey,
    })
    return { batch, entries, alerts }
  }

  const record = async (
    organizationId: string,
    { registry, operation, event, message }: Witnesses,
    ids = { message: randomUUID(), operation: randomUUID() }
  ) => {
    await database.adminPool.query(
      `insert into app.contact_message (organization_id, id, locale, name, email, message,
         received_at, erased_at)
       values ($1, $2, 'en', $3, $3, $3, now(), case when $3::text is null then now() end)`,
      [organizationId, ids.message, message === "clear" ? null : "synthetic"]
    )
    if (operation !== null) {
      await database.adminPool.query(
        `insert into app.operation (organization_id, id, actor_key, action, resource_type,
           resource_id, idempotency_key, request_hash, status, created_at, completed_at)
         values ($1, $2, 'user:owner', 'contact-message.erase', 'contact-message', $3, $4, 'hash',
           $5, now(), now())`,
        [organizationId, ids.operation, ids.message, randomUUID(), operation]
      )
    }
    // The trigger wrote the row of the operation; the damage comes after it.
    await database.adminPool.query("delete from app.erasure_registry where operation_id = $1", [
      ids.operation,
    ])
    if (registry !== null) {
      await database.adminPool.query(
        `insert into app.erasure_registry (organization_id, operation_id, message_id, state,
           state_version, reason, occurred_at, sequence)
         values ($1, $2, $3, $4, $5, $6, now(), nextval('app.erasure_registry_sequence'))`,
        [
          organizationId,
          ids.operation,
          ids.message,
          registry,
          registry === "pending" ? 1 : 2,
          registry === "denied" ? "denied" : null,
        ]
      )
    }
    if (event !== null) {
      await database.adminPool.query(
        `insert into app.domain_event (organization_id, id, type, version, occurred_at, actor_type,
           subject_type, subject_id, operation_id, payload)
         values ($1, $2, 'contact.message-erased', 1, now(), 'user', 'contact-message', $3, $4,
           '{}'::jsonb)`,
        [organizationId, randomUUID(), ids.message, ids.operation]
      )
    }
    return ids
  }
  const forget = () =>
    database.adminPool.query(
      "truncate app.domain_event, app.operation, app.erasure_registry, app.contact_message cascade"
    )
  // A failure does not leave its messages to the next test.
  afterEach(async () => void (await forget()))

  it("believes whichever witness says that the message was erased", async () => {
    expect(STATES).toHaveLength(48)
    const organizationId = await database.createOrganization()
    const cases: Array<Witnesses & { ids: { message: string; operation: string } }> = []
    for (const state of STATES) {
      cases.push({ ...state, ids: await record(organizationId, state) })
    }
    const { batch, entries, alerts } = await exported()
    const { rows } = await database.adminPool.query<{ max: string }>(
      "select max(sequence)::text as max from app.erasure_registry"
    )
    expect(batch.envelope.sequence).toBe(rows[0]!.max)

    const codesOf = ({ ids }: (typeof cases)[number]): string[] =>
      alerts
        .filter((alert) =>
          alert.code === "erasure-conflict"
            ? alert.conflict.operationId === ids.operation
            : "operationId" in alert
              ? alert.operationId === ids.operation
              : "messageId" in alert && alert.messageId === ids.message
        )
        .map(({ code }) => code)
    for (const one of cases) {
      const { registry, operation, event, message, ids } = one
      const name = JSON.stringify({ registry, operation, event, message })
      const found = entries.filter((entry) => entry.messageId === ids.message)
      const isNamed = registry !== null || operation !== null || event !== null
      expect(found, name).toHaveLength(isNamed ? 1 : 0)
      const erased =
        registry === "done" || operation === "succeeded" || event !== null || message === "clear"
      if (isNamed) {
        // A request that is still open erases the message too, and a message that has no content any
        // more proves that it did.
        const open =
          registry === "pending" &&
          operation !== "succeeded" &&
          event === null &&
          message === "content"
        const state = open ? "pending" : erased ? "done" : "denied"
        expect(found[0]!.state, name).toBe(state)
        expect(found[0]!.operationId, name).toBe(ids.operation)
        expect(found[0]!.sequence === "0", name).toBe(registry === null)
      }
      const codes = codesOf(one)
      expect(codes.includes("erasure-unexplained"), name).toBe(!isNamed && message === "clear")
      expect(codes.includes("erasure-registry-missing"), name).toBe(isNamed && registry === null)
      const agrees =
        registry === null ||
        (registry === (found[0]!.state as string) &&
          !(registry === "pending" && operation === "denied"))
      expect(codes.includes("erasure-registry-contradiction"), name).toBe(!agrees)
      // Each witness that disagrees is one line of the journal.
      expect(new Set(codes).size, name).toBe(
        codes.filter((code) => code !== "erasure-conflict").length +
          (codes.includes("erasure-conflict") ? 1 : 0)
      )
    }
    // The query of the guide finds the same messages as the alert.
    const [unnamed] = await runGuideSql(
      database.backupUrl,
      "Uma mensagem eliminada que nenhum pedido nomeia"
    )
    expect(unnamed!.map(({ id }) => id).sort()).toEqual(
      alerts
        .flatMap((alert) => (alert.code === "erasure-unexplained" ? [alert.messageId] : []))
        .sort()
    )
    await forget()
  }, 180_000)

  // Requests about one message, in the order in which they are written, so the registry numbers them.
  type Request = { id: string; at: string; status: "pending" | "denied" | "failed" | "succeeded" }
  const requestAll = async (organizationId: string, message: string, requests: Request[]) => {
    for (const { id, at, status } of requests) {
      await database.adminPool.query(
        `insert into app.operation (organization_id, id, actor_key, action, resource_type,
           resource_id, idempotency_key, request_hash, status, created_at, completed_at)
         values ($1, $2, 'user:owner', 'contact-message.erase', 'contact-message', $3, $4, 'hash',
           $5, $6, case when $5 = 'pending' then null else $6::timestamptz end)`,
        [organizationId, id, message, randomUUID(), status, at]
      )
    }
  }
  const [ONE, TWO, THREE] = [1, 2, 3].map((n) => `0190d5a0-0000-7000-8000-00000000000${n}`) as [
    string,
    string,
    string,
  ]
  const [EARLY, LATE] = ["2026-12-20T10:00:00.000Z", "2026-12-21T10:00:00.000Z"]
  it.each<readonly [string, Request[], Record<string, string>, string[]]>([
    [
      "the open one, and not a denial that came later",
      [
        { id: ONE, at: EARLY, status: "pending" },
        { id: TWO, at: LATE, status: "denied" },
      ],
      { [ONE]: "done", [TWO]: "denied" },
      [],
    ],
    [
      "the open one, and not a failure that came later",
      [
        { id: ONE, at: EARLY, status: "pending" },
        { id: TWO, at: LATE, status: "failed" },
      ],
      { [ONE]: "done", [TWO]: "failed" },
      [],
    ],
    [
      "the last of the open ones",
      [
        { id: TWO, at: EARLY, status: "pending" },
        { id: ONE, at: LATE, status: "pending" },
        { id: THREE, at: LATE, status: "denied" },
      ],
      { [ONE]: "done", [TWO]: "pending", [THREE]: "denied" },
      [],
    ],
    [
      "of two open ones of the same instant, the one with the higher ID",
      [
        { id: ONE, at: LATE, status: "pending" },
        { id: TWO, at: LATE, status: "pending" },
      ],
      { [ONE]: "pending", [TWO]: "done" },
      [],
    ],
    [
      "the last one, when all were denied",
      [
        { id: TWO, at: EARLY, status: "denied" },
        { id: ONE, at: LATE, status: "failed" },
      ],
      { [ONE]: "done", [TWO]: "denied" },
      [ONE],
    ],
    [
      "of two denials of the same instant, the one with the higher ID",
      [
        { id: ONE, at: LATE, status: "denied" },
        { id: TWO, at: LATE, status: "denied" },
      ],
      { [ONE]: "denied", [TWO]: "done" },
      [TWO],
    ],
    [
      "none, when one was done before",
      [
        { id: ONE, at: EARLY, status: "succeeded" },
        { id: TWO, at: LATE, status: "pending" },
        { id: THREE, at: LATE, status: "denied" },
      ],
      { [ONE]: "done", [TWO]: "pending", [THREE]: "denied" },
      [],
    ],
  ])(
    "gives an erased message to %s",
    async (_name, requests, states, conflicts) => {
      const organizationId = await database.createOrganization()
      // Neither the order in which they were written nor the one of the registry decides.
      for (const written of [requests, [...requests].reverse()]) {
        const message = randomUUID()
        await database.adminPool.query(
          `insert into app.contact_message (organization_id, id, locale, received_at, erased_at)
         values ($1, $2, 'en', now(), now())`,
          [organizationId, message]
        )
        await requestAll(organizationId, message, written)
        const { entries, alerts } = await exported()
        expect(
          Object.fromEntries(
            entries.map(({ operationId, state, reason }) => [
              operationId,
              reason === "failed" ? "failed" : state,
            ])
          )
        ).toEqual(states)
        expect(
          alerts.flatMap((alert) =>
            alert.code === "erasure-conflict"
              ? [[alert.conflict.kind, alert.conflict.operationId]]
              : []
          )
        ).toEqual(conflicts.map((id) => ["terminal-state", id]))
        // The registry is told once of each request that it has in a weaker state.
        const contradicted = alerts.flatMap((alert) =>
          alert.code === "erasure-registry-contradiction" ? [alert.operationId] : []
        )
        const proved = Object.keys(states).filter(
          (id) =>
            states[id] === "done" && requests.find((one) => one.id === id)!.status !== "succeeded"
        )
        expect(contradicted).toEqual(proved)
        await forget()
      }
    },
    60_000
  )

  it("gives an erased message to a request that only the registry has open, and says it once", async () => {
    const organizationId = await database.createOrganization()
    const { operation, message } = await record(organizationId, {
      ...{ registry: "pending", operation: "denied", event: null, message: "clear" },
    } as Witnesses)
    const { entries, alerts } = await exported()
    expect(entries).toMatchObject([{ operationId: operation, messageId: message, state: "done" }])
    const about = { organizationId, operationId: operation }
    expect(alerts).toEqual([
      { code: "erasure-conflict", conflict: { kind: "regression", ...about } },
      { code: "erasure-registry-contradiction", ...about },
    ])
    // The message that the denied operation names still counts, whatever the erased one proves.
    await database.adminPool.query(
      "update app.erasure_registry set message_id = $2 where operation_id = $1",
      [operation, randomUUID()]
    )
    await expect(exported()).rejects.toThrow(`erasure operation ${operation} names two messages`)
    await forget()
  }, 60_000)

  it("keeps the numbering of the batches that are already published", async () => {
    const organizationId = await database.createOrganization()
    const intact: Witnesses = {
      registry: "done",
      operation: "succeeded",
      event: "erased",
      message: "clear",
    }
    const [first, lost] = [
      await record(organizationId, intact),
      await record(organizationId, intact),
      await record(organizationId, intact),
    ]
    // What main publishes: the rows of the registry as they are.
    const { registry: published } = await readKnownErasures(database.adminPool)
    const sequence = published.at(-1)!.sequence
    await database.adminPool.query("delete from app.erasure_registry where operation_id = $1", [
      lost!.operation,
    ])
    const { batch, entries } = await exported()
    expect(batch.envelope.sequence).toBe(sequence)
    const merged = mergeErasureRegistry(
      [],
      [
        { entries: published, sequence, coverageAt: "2026-12-25T11:00:00.000Z" },
        { entries, sequence: batch.envelope.sequence, coverageAt: batch.envelope.coverageAt },
      ]
    )
    // The row that was lost has its number back from the older batch, and nothing conflicts.
    const summary = (list: readonly ErasureEntry[]) =>
      list.map(({ operationId, state, sequence }) => ({ operationId, state, sequence }))
    expect(summary(merged.entries)).toEqual(summary(published))
    expect(merged).toMatchObject({ maxSequence: sequence, conflicts: [] })
    expect(first).toBeDefined()
    const next = await record(organizationId, intact)
    const later = await exported()
    expect(BigInt(later.batch.envelope.sequence)).toBeGreaterThan(BigInt(sequence))
    expect(later.entries.some((entry) => entry.operationId === next.operation)).toBe(true)
    await forget()
  }, 60_000)

  it("publishes before it fails for a message that no operation names", async () => {
    const organizationId = await database.createOrganization()
    const known = await record(organizationId, {
      registry: null,
      operation: "succeeded",
      event: null,
      message: "clear",
    })
    const published: number[] = []
    const cycle = () =>
      runErasureExportCycle({
        ...options(),
        onAlert: () => undefined,
        publish: async (batch) => {
          const entries = await decryptErasureBatch({
            ...batch,
            ageIdentity: age.identity,
            signingPublicKey: signing.publicKey,
          })
          published.push(entries.filter((entry) => entry.operationId === known.operation).length)
        },
      })
    await cycle()
    await record(organizationId, {
      registry: null,
      operation: null,
      event: null,
      message: "clear",
    })
    await expect(cycle()).rejects.toThrow("published without 1 erased messages")
    expect(published).toEqual([1, 1])
    await forget()
  }, 60_000)

  it("refuses to choose between two messages of one operation", async () => {
    const organizationId = await database.createOrganization()
    const ids = await record(organizationId, {
      registry: "done",
      operation: null,
      event: null,
      message: "clear",
    })
    const other = randomUUID()
    await record(
      organizationId,
      { registry: null, operation: null, event: "erased", message: "content" },
      { message: other, operation: ids.operation }
    )
    await database.adminPool.query(
      `insert into app.erasure_registry (organization_id, operation_id, message_id, state,
         state_version, occurred_at, sequence)
       values ($1, $2, $3, 'done', 2, now(), nextval('app.erasure_registry_sequence'))
       on conflict do nothing`,
      [organizationId, ids.operation, ids.message]
    )
    await expect(exported()).rejects.toThrow(
      `erasure operation ${ids.operation} names two messages, in the erasure registry and in the events`
    )
    // The guide shows both sources with the login of the backup.
    const [sources, messages] = await runGuideSql(
      database.backupUrl,
      "Uma operação que nomeia duas mensagens",
      { id: ids.operation, "message_id 1": ids.message, "message_id 2": other }
    )
    const common = { organization_id: organizationId, occurred_at: expect.any(Date) as Date }
    expect(sources).toEqual([
      { ...common, source: "event", message_id: other, state: "contact.message-erased" },
      { ...common, source: "registry", message_id: ids.message, state: "done" },
    ])
    expect(new Map(messages!.map(({ id, erased_at }) => [id, erased_at !== null]))).toEqual(
      new Map([
        [ids.message, true],
        [other, false],
      ])
    )
    await forget()
  }, 60_000)

  // The registry still has the request open and the operation was denied, so the operation stays out
  // of the union. No event names the message either.
  it.each(["denied", "failed"])(
    "checks the message of a %s operation that the open registry hides",
    async (status) => {
      const organizationId = await database.createOrganization()
      const [named, other] = [randomUUID(), randomUUID()]
      const { operation } = await record(
        organizationId,
        {
          ...{ registry: null, operation: "denied", event: null, message: "content" },
        } as Witnesses,
        { message: named, operation: randomUUID() }
      )
      await database.adminPool.query("update app.operation set status = $2 where id = $1", [
        operation,
        status,
      ])
      const openFor = async (message: string) => {
        await database.adminPool.query("delete from app.erasure_registry where operation_id = $1", [
          operation,
        ])
        await database.adminPool.query(
          `insert into app.erasure_registry (organization_id, operation_id, message_id, state,
             state_version, occurred_at, sequence)
           values ($1, $2, $3, 'pending', 1, now(), nextval('app.erasure_registry_sequence'))`,
          [organizationId, operation, message]
        )
      }
      const published: string[] = []
      const cycle = () =>
        runErasureExportCycle({
          ...options(),
          onAlert: () => undefined,
          publish: async ({ envelope }) => void published.push(envelope.sequence),
        })
      await openFor(other)
      const refusal = `erasure operation ${operation} names two messages, in the erasure registry and in the operations`
      await expect(readKnownErasures(database.adminPool)).rejects.toThrow(refusal)
      await expect(cycle()).rejects.toThrow(refusal)
      expect(published).toEqual([])

      // About the same message they only disagree about the state, and the batch goes out.
      await openFor(named)
      const { entries, alerts } = await exported()
      expect(entries).toMatchObject([
        { operationId: operation, messageId: named, state: "pending" },
      ])
      expect(alerts.map(({ code }) => code).sort()).toEqual([
        "erasure-conflict",
        "erasure-registry-contradiction",
      ])
      await cycle()
      expect(published).toHaveLength(1)
      await forget()
    },
    60_000
  )

  it("reads the next number of the registry without using it", async () => {
    const set = (value: string, called: boolean) =>
      database.adminPool.query("select setval('app.erasure_registry_sequence', $1::bigint, $2)", [
        value,
        called,
      ])
    for (const [value, called, next] of [
      ["1", false, 1n],
      ["1", true, 2n],
      ["9007199254740993", false, 9007199254740993n],
      ["9007199254740993", true, 9007199254740994n],
      // There is none after the last one, and the answer says it.
      ["9223372036854775807", false, 9223372036854775807n],
      ["9223372036854775807", true, 9223372036854775808n],
    ] as const) {
      await set(value, called)
      for (const _time of [1, 2]) {
        expect(await readNextErasureSequence(database.adminPool), `${value} ${called}`).toBe(next)
      }
    }
    await set("1", false)
  })

  it("reads every witness with the login of the backup", async () => {
    const organizationId = await database.createOrganization()
    const client = new pg.Client({ connectionString: database.backupUrl })
    await client.connect()
    try {
      const { rows } = await client.query<{ login: string }>("select current_user as login")
      expect(rows).toEqual([{ login: "portfolio_backup" }])
      const alone: Witnesses = { registry: null, operation: null, event: null, message: "content" }
      for (const witness of [
        { registry: "done" },
        { operation: "succeeded" },
        { event: "erased" },
        { message: "clear" },
      ] as const) {
        const ids = await record(organizationId, { ...alone, ...witness })
        const known = await readKnownErasures(client)
        expect(
          [
            ...known.entries.map((entry) => entry.messageId),
            ...known.erasedMessages.map((message) => message.split(":")[1]),
          ],
          JSON.stringify(witness)
        ).toContain(ids.message)
      }
    } finally {
      await client.end()
      await forget()
    }
  }, 60_000)

  it("exports ten thousand erased messages, with every witness, well inside its interval", async () => {
    const organizationId = await database.createOrganization()
    await database.adminPool.query(
      `insert into app.contact_message (organization_id, id, locale, received_at, erased_at)
       select $1, gen_random_uuid(), 'en', now(), now() from generate_series(1, 10000)`,
      [organizationId]
    )
    await database.adminPool.query(
      `insert into app.operation (organization_id, id, actor_key, action, resource_type,
         resource_id, idempotency_key, request_hash, status, created_at, completed_at)
       select organization_id, gen_random_uuid(), 'user:owner', 'contact-message.erase',
              'contact-message', id, gen_random_uuid(), 'hash', 'succeeded', now(), now()
         from app.contact_message where organization_id = $1`,
      [organizationId]
    )
    await database.adminPool.query(
      `insert into app.domain_event (organization_id, id, type, version, occurred_at, actor_type,
         subject_type, subject_id, operation_id, payload)
       select organization_id, gen_random_uuid(), type, 1, now(), 'user', 'contact-message',
              resource_id, id, '{}'::jsonb
         from app.operation,
              unnest(array['contact.message-erasure-requested', 'contact.message-erased']) as type
        where organization_id = $1 and action = 'contact-message.erase'`,
      [organizationId]
    )
    const started = performance.now()
    const { entries, alerts } = await exported()
    const elapsed = Math.round(performance.now() - started)
    process.stderr.write(`erasure export of 10,000 messages: ${elapsed} ms\n`)
    expect(entries).toHaveLength(10_000)
    expect(alerts).toEqual([])
    // The timer runs every 15 minutes and the job may take 5.
    expect(elapsed).toBeLessThan(60_000)
    await forget()
  }, 180_000)

  it("reports the witness that a database does not have", async () => {
    const adminUrl = inject("adminDatabaseUrl")
    const name = uniqueTestDatabaseName("portfolio_test_minimal")
    await createEmptyDatabase(adminUrl, name)
    const url = new URL(adminUrl)
    url.pathname = `/${name}`
    const client = new pg.Client({ connectionString: url.toString() })
    await client.connect()
    try {
      await client.query(`
        create schema app;
        create table app.operation (
          organization_id uuid, id uuid, action text, resource_id uuid, status text,
          completed_at timestamptz, created_at timestamptz
        );
        create table app.domain_event (
          organization_id uuid, operation_id uuid, subject_id uuid, type text,
          occurred_at timestamptz
        )`)
      expect((await readKnownErasures(client)).alerts).toEqual([
        { code: "erasure-witness-missing", table: "app.contact_message" },
      ])
    } finally {
      await client.end()
      await dropDatabase(adminUrl, name)
    }
  }, 60_000)
})
