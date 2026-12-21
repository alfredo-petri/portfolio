import { randomUUID } from "node:crypto"

import { drizzle } from "drizzle-orm/node-postgres"
import { beforeAll, describe, expect, it } from "vitest"

import { useTestDatabase } from "../testing/use-test-database.ts"
import { createOperationStore } from "./unit-of-work.ts"

describe("OperationStore", () => {
  const database = useTestDatabase()
  let organizationId: string

  beforeAll(async () => {
    organizationId = await database.createOrganization()
  })

  const erasureKey = () => ({
    organizationId,
    actorKey: "user:example-user",
    action: "contact-message.erase",
    idempotencyKey: randomUUID(),
  })
  const target = { resourceType: "contact-message", resourceId: randomUUID() }

  it("replays the original 202 pending response after the operation ends with a different result", async () => {
    const store = createOperationStore(drizzle({ client: database.pool }))
    const key = erasureKey()

    const first = await store.begin(key, target, "hash-a", (operationId) => ({
      statusCode: 202,
      body: { operationId, status: "pending" },
    }))
    expect(first.kind).toBe("new")
    if (first.kind !== "new") return

    await store.complete(organizationId, first.id, "denied", { reason: "grant_revoked" })

    const replay = await store.begin(key, target, "hash-a", (operationId) => ({
      statusCode: 200,
      body: { operationId, status: "denied" },
    }))
    expect(replay).toEqual({
      kind: "replay",
      id: first.id,
      response: { statusCode: 202, body: { operationId: first.id, status: "pending" } },
    })

    const stored = await database.pool.query(
      "select status, response, result, completed_at is not null as completed from app.operation where id = $1",
      [first.id]
    )
    expect(stored.rows).toEqual([
      {
        status: "denied",
        response: { statusCode: 202, body: { operationId: first.id, status: "pending" } },
        result: { reason: "grant_revoked" },
        completed: true,
      },
    ])
  })

  it("reports a conflict without touching the stored operation when the request hash differs", async () => {
    const store = createOperationStore(drizzle({ client: database.pool }))
    const key = erasureKey()
    const first = await store.begin(key, target, "hash-a", (operationId) => ({
      statusCode: 202,
      body: { operationId, status: "pending" },
    }))

    const second = await store.begin(key, target, "hash-b", (operationId) => ({
      statusCode: 202,
      body: { operationId, status: "pending" },
    }))

    expect(second).toEqual({ kind: "conflict" })
    const count = await database.pool.query(
      "select count(*)::int as total from app.operation where idempotency_key = $1",
      [key.idempotencyKey]
    )
    expect(count.rows).toEqual([{ total: 1 }])
    expect(first.kind).toBe("new")
  })
})
