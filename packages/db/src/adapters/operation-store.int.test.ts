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

  it("starts a new operation when the conflicting one is purged before it can be read", async () => {
    const key = erasureKey()
    const respond = (operationId: string) => ({ statusCode: 202, body: { operationId } })
    const original = await createOperationStore(drizzle({ client: database.pool })).begin(
      key,
      target,
      "hash-a",
      respond
    )
    expect(original.kind).toBe("new")

    // Deletes the stored operation right after the conflicting insert, before the read.
    const db = drizzle({ client: database.pool })
    const purgeOnFirstRead = new Proxy(db, {
      get(target_, property, receiver) {
        if (property === "select" && !purged.done) {
          return (...args: Parameters<typeof db.select>) => {
            purged.done = true
            const builder = target_.select(...args)
            return new Proxy(builder, {
              get(inner, innerProperty, innerReceiver) {
                if (innerProperty === "from") {
                  return (...fromArgs: Parameters<typeof builder.from>) => {
                    const query = inner.from(...fromArgs)
                    const where = query.where.bind(query)
                    return Object.assign(query, {
                      where: (...whereArgs: Parameters<typeof query.where>) => {
                        const pending = database.pool
                          .query("delete from app.operation where idempotency_key = $1", [
                            key.idempotencyKey,
                          ])
                          .then(() => where(...whereArgs))
                        return pending
                      },
                    })
                  }
                }
                return Reflect.get(inner, innerProperty, innerReceiver)
              },
            })
          }
        }
        return Reflect.get(target_, property, receiver)
      },
    })
    const purged = { done: false }

    const retried = await createOperationStore(purgeOnFirstRead).begin(
      key,
      target,
      "hash-a",
      respond
    )

    expect(purged.done).toBe(true)
    expect(retried.kind).toBe("new")
    if (retried.kind !== "new" || original.kind !== "new") return
    expect(retried.id).not.toBe(original.id)
    const stored = await database.pool.query(
      "select id from app.operation where idempotency_key = $1",
      [key.idempotencyKey]
    )
    expect(stored.rows).toEqual([{ id: retried.id }])
  })
})
