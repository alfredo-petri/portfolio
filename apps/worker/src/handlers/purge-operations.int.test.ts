import { randomUUID } from "node:crypto"

import { describe, expect, it } from "vitest"

import { QUEUES } from "@portfolio/db"

import { useTestWorker } from "../../test/use-test-worker.ts"
import { createPurgeOperationsHandler } from "./purge-operations.ts"

describe("operations.purge (RF12, CA29)", () => {
  const harness = useTestWorker()

  it("deletes submission records older than 24 hours and lets their key start over", async () => {
    const expiredKey = randomUUID()
    const recentKey = randomUUID()
    const expiredMessage = await harness.submitMessage("en", expiredKey)
    await harness.submitMessage("en", recentKey)
    await harness.database.pool.query(
      "update app.operation set created_at = now() - interval '25 hours' where idempotency_key = $1",
      [expiredKey]
    )
    await harness.context.boss.send(QUEUES.operationsPurge, {})

    const result = await harness.runNext(
      QUEUES.operationsPurge,
      createPurgeOperationsHandler(harness.context)
    )

    expect(result).toEqual({ outcome: 1 })
    const remaining = await harness.database.pool.query<{ idempotency_key: string }>(
      "select idempotency_key from app.operation where action = 'contact-message.submit' order by created_at"
    )
    expect(remaining.rows.map((row) => row.idempotency_key)).toEqual([recentKey])

    const resubmitted = await harness.submitMessage("en", expiredKey)
    expect(resubmitted).not.toBe(expiredMessage)
    const messages = await harness.database.pool.query("select id from app.contact_message")
    expect(messages.rows).toHaveLength(3)
  })
})
