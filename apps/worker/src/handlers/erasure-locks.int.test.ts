import { describe, expect, it } from "vitest"

import {
  QUEUES,
  bootstrapOwner,
  createDatabase,
  createRateLimitStore,
  revokeAccessGrant,
} from "@portfolio/db"

import { setupTestWorker } from "../../test/test-worker.ts"
import { createEraseHandler, type EraseJobData } from "./erase-contact-message.ts"
import { createPurgeOperationsHandler } from "./purge-operations.ts"

// The lock taken by app.register_erasure (migration 0002).
const REGISTRY_LOCK = 7_303_004

describe("lock order with the erasure registry (Spec 004, 8.1)", () => {
  const harness = setupTestWorker()

  it("never deadlocks with bootstrap, revocation, submission, erasure or cleanups", async () => {
    const { context, database, organizationId } = harness
    const ownerInput = {
      organizationId,
      organizationName: "Example Portfolio",
      email: "owner@example.com",
      name: "Example Owner",
    }
    const { userId } = await bootstrapOwner(createDatabase({ client: database.pool }), ownerInput)
    const [erasedMessage, deniedMessage, requestedMessage] = [
      await harness.submitMessage(),
      await harness.submitMessage(),
      await harness.submitMessage(),
    ] as const
    const erased = await harness.requestErasure(erasedMessage, userId)
    const denied = await harness.requestErasure(deniedMessage, "revoked-owner")
    await harness.revoke(denied.grantId)
    const jobs = await context.boss.fetch<EraseJobData>(QUEUES.contactErase, { batchSize: 2 })
    // The purge wants the submission record that the erasure deletes.
    await database.pool.query(
      `update app.operation set created_at = now() - interval '2 days'
        where action = 'contact-message.submit' and resource_id = $1`,
      [erasedMessage]
    )

    const waiting: Promise<unknown>[] = []
    const holder = await database.pool.connect()
    try {
      await holder.query("begin")
      await holder.query("select pg_advisory_xact_lock($1)", [REGISTRY_LOCK])
      // These stop at their commit, with every other lock already taken.
      waiting.push(...jobs.map((job) => createEraseHandler(context)(job)))
      waiting.push(harness.requestErasure(requestedMessage, userId))
      await database.waitForBlocked(3)

      // The registry does not stop anyone else.
      await harness.submitMessage()
      expect(
        await bootstrapOwner(createDatabase({ client: database.pool }), ownerInput)
      ).toMatchObject({ created: false })
      await createRateLimitStore(database.pool).deleteExpired()

      // These wait for rows that the transactions above hold, and the revocation also holds the
      // organization, which the registry entries reference.
      waiting.push(createPurgeOperationsHandler(context)())
      await database.waitForBlocked(4)
      waiting.push(
        revokeAccessGrant(createDatabase({ client: database.pool }), {
          organizationId,
          grantId: erased.grantId,
        })
      )
      await database.waitForBlocked(5)
      await holder.query("commit")
    } finally {
      await holder.query("rollback")
      holder.release()
      await Promise.allSettled(waiting)
    }

    const outcomes = await Promise.all(waiting)
    expect(outcomes.slice(0, 2)).toEqual(
      expect.arrayContaining([
        { outcome: "erased", operationId: erased.operationId },
        { outcome: "denied", operationId: denied.operationId, reason: "grant_revoked" },
      ])
    )
    const { operationId } = outcomes[2] as { operationId: string }
    expect(outcomes.slice(3)).toEqual([0, "revoked"])
    const { rows } = await database.pool.query(
      `select r.operation_id, r.state, o.status
        from app.erasure_registry r join app.operation o on o.id = r.operation_id`
    )
    expect(rows).toHaveLength(3)
    expect(rows).toEqual(
      expect.arrayContaining([
        { operation_id: erased.operationId, state: "done", status: "succeeded" },
        { operation_id: denied.operationId, state: "denied", status: "denied" },
        { operation_id: operationId, state: "pending", status: "pending" },
      ])
    )
  })

  it("takes the registry lock only at the commit, after the job is completed", async () => {
    const { context, database } = harness
    const { operationId } = await harness.requestErasure(await harness.submitMessage())
    const jobs = await context.boss.fetch<EraseJobData>(QUEUES.contactErase, { batchSize: 5 })
    const job = jobs.find((candidate) => candidate.data.operationId === operationId)!
    let erasing!: Promise<unknown>

    const holder = await database.pool.connect()
    try {
      await holder.query("begin")
      await holder.query("lock table pgboss.job in exclusive mode")
      erasing = createEraseHandler(context)(job)
      await database.waitForBlocked(1)
      const free = await database.pool.query("select pg_try_advisory_xact_lock($1) as free", [
        REGISTRY_LOCK,
      ])
      expect(free.rows).toEqual([{ free: true }])
      await holder.query("commit")
    } finally {
      await holder.query("rollback")
      holder.release()
    }

    expect(await erasing).toEqual({ outcome: "erased", operationId })
  })
})
