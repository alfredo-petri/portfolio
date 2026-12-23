import { randomUUID } from "node:crypto"

import type pg from "pg"
import { beforeAll, describe, expect, it } from "vitest"

import { uuidv7 } from "@portfolio/shared-kernel"

import { createOperationStore } from "./adapters/unit-of-work.ts"
import { createDatabase } from "./database.ts"
import { setupTestDatabase } from "./testing/test-database.ts"

type Executor = Pick<pg.Pool, "query">

const insertOperation = async (
  executor: Executor,
  organizationId: string,
  { id = uuidv7(), action = "contact-message.erase" } = {}
): Promise<string> => {
  await executor.query(
    `insert into app.operation (organization_id, id, actor_key, action, resource_type, resource_id,
        idempotency_key, request_hash, status, created_at)
      values ($1, $2, 'user:example-owner', $3, 'contact-message', $4, $5, 'hash', 'pending', now())`,
    [organizationId, id, action, randomUUID(), randomUUID()]
  )
  return id
}

describe("erasure registry (Spec 004, 8.1)", () => {
  const database = setupTestDatabase()
  let organizationId: string

  beforeAll(async () => {
    organizationId = await database.createOrganization()
  })

  const entries = async (...operationIds: string[]) => {
    const { rows } = await database.pool.query<{ operation_id: string; sequence: number }>(
      `select operation_id, state, state_version, reason, sequence::int
        from app.erasure_registry where operation_id = any($1) order by sequence`,
      [operationIds]
    )
    return rows
  }

  describe("sequence", () => {
    const PAUSE_LOCK = 1

    // Pauses the COMMIT of the given operation after the registry was written.
    const pauseCommit = async (operationId: string) => {
      await database.pool.query(`
        create function public.pause_commit() returns trigger language plpgsql as
        $$ begin perform pg_advisory_xact_lock(${PAUSE_LOCK}); return null; end $$;
        create constraint trigger zz_pause_commit after insert on app.operation
          deferrable initially deferred
          for each row when (new.id = '${operationId}') execute function public.pause_commit();
      `)
      const holder = await database.pool.connect()
      await holder.query("begin")
      await holder.query("select pg_advisory_xact_lock($1)", [PAUSE_LOCK])
      return async () => {
        await holder.query("rollback")
        holder.release()
      }
    }

    it("makes a commit wait for the one that already took a value", async () => {
      const [first, second] = [uuidv7(), uuidv7()]
      const resume = await pauseCommit(first)
      const commits: Promise<unknown>[] = []
      let visible: unknown
      try {
        commits.push(insertOperation(database.pool, organizationId, { id: first }))
        await database.waitForBlocked(1)
        const next = insertOperation(database.pool, organizationId, { id: second })
        commits.push(next)
        await Promise.race([next, database.waitForBlocked(2)])
        visible = await entries(first, second)
      } finally {
        await resume()
      }
      await Promise.all(commits)

      expect(visible).toEqual([])
      expect((await entries(first, second)).map((entry) => entry.operation_id)).toEqual([
        first,
        second,
      ])
    })

    it("follows the commits, not the order in which the requests were written", async () => {
      const [early, late] = await Promise.all([database.pool.connect(), database.pool.connect()])
      try {
        await early.query("begin")
        const first = await insertOperation(early, organizationId)
        await late.query("begin")
        // Fails instead of hanging if writing the operation already took the registry lock.
        await late.query("set local lock_timeout = '5s'")
        const second = await insertOperation(late, organizationId)
        await late.query("commit")
        await early.query("commit")

        expect((await entries(first, second)).map((entry) => entry.operation_id)).toEqual([
          second,
          first,
        ])
      } finally {
        early.release(true)
        late.release(true)
      }
    })
  })

  describe("transitions", () => {
    const complete = (id: string, status: "succeeded" | "denied" | "failed") =>
      createOperationStore(createDatabase({ client: database.pool })).complete(
        organizationId,
        id,
        status,
        { reason: "example" }
      )

    it.each([
      ["succeeded", "done", null],
      ["denied", "denied", "denied"],
      ["failed", "denied", "failed"],
    ] as const)("registers %s as %s with a new value", async (status, state, reason) => {
      const id = await insertOperation(database.pool, organizationId)
      const [pending] = await entries(id)
      expect(pending).toMatchObject({ state: "pending", state_version: 1, reason: null })

      await complete(id, status)

      const [terminal] = await entries(id)
      expect(terminal).toMatchObject({ state, state_version: 2, reason })
      expect(terminal!.sequence).toBeGreaterThan(pending!.sequence)
      const { rows } = await database.pool.query(
        `select r.occurred_at = o.completed_at as same_instant, r.message_id = o.resource_id as same_message
          from app.erasure_registry r join app.operation o on o.id = r.operation_id where o.id = $1`,
        [id]
      )
      expect(rows).toEqual([{ same_instant: true, same_message: true }])
    })

    it("keeps the terminal entry when the operation changes again", async () => {
      const id = await insertOperation(database.pool, organizationId)
      await complete(id, "denied")
      const before = await entries(id)

      await database.pool.query("update app.operation set status = 'succeeded' where id = $1", [id])

      expect(await entries(id)).toEqual(before)
    })

    it("leaves no entry when the transaction rolls back", async () => {
      const client = await database.pool.connect()
      try {
        await client.query("begin")
        const id = await insertOperation(client, organizationId)
        await client.query("rollback")
        expect(await entries(id)).toEqual([])
      } finally {
        client.release()
      }
    })

    it("ignores operations that are not erasures", async () => {
      const id = await insertOperation(database.pool, organizationId, {
        action: "contact-message.submit",
      })
      await complete(id, "succeeded")
      expect(await entries(id)).toEqual([])
    })

    it("keeps one entry per organization for the same operation id", async () => {
      const id = await insertOperation(database.pool, organizationId)
      const other = await database.createOrganization()
      await insertOperation(database.pool, other, { id })
      await complete(id, "succeeded")

      const { rows } = await database.pool.query(
        "select organization_id, state from app.erasure_registry where operation_id = $1",
        [id]
      )
      expect(rows).toHaveLength(2)
      expect(rows).toEqual(
        expect.arrayContaining([
          { organization_id: organizationId, state: "done" },
          { organization_id: other, state: "pending" },
        ])
      )
    })
  })
})
