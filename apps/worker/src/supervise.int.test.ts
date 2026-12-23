import { describe, expect, it } from "vitest"

import { QUEUES } from "@portfolio/db"

import { setupTestWorker } from "../test/test-worker.ts"

describe("queue maintenance with the login of the worker (Spec 004, 6.4)", () => {
  const harness = setupTestWorker()

  const send = async (queue: string, marker: string): Promise<string> => {
    const id = await harness.context.boss.send(queue, { marker })
    if (!id) throw new Error(`Queue ${queue} did not take the job`)
    return id
  }

  it("expires, retries, dead-letters and deletes jobs without any error", async () => {
    const { context, database } = harness
    const errors: Error[] = []
    context.boss.on("error", (error) => errors.push(error))
    const change = (id: string, assignment: string) =>
      database.pool.query(`update pgboss.job set ${assignment} where id = $1`, [id])
    const expired = "state = 'active', started_on = now() - interval '1 day'"

    await change(await send(QUEUES.contactNotify, "expired"), expired)
    await change(await send(QUEUES.contactErase, "last"), `${expired}, retry_count = retry_limit`)
    await change(
      await send(QUEUES.operationsPurge, "completed long ago"),
      "state = 'completed', completed_on = now() - interval '30 days'"
    )
    await change(
      await send(QUEUES.contactNotify, "never run"),
      "keep_until = now() - interval '1 day'"
    )
    await send(QUEUES.contactNotify, "waiting")

    await context.boss.supervise()

    expect(errors).toEqual([])
    const { rows } = await database.pool.query(
      `select name, data->>'marker' as marker, state::text from pgboss.job order by name, marker`
    )
    expect(rows).toEqual([
      { name: QUEUES.contactErase, marker: "last", state: "failed" },
      { name: QUEUES.contactEraseDead, marker: "last", state: "created" },
      { name: QUEUES.contactNotify, marker: "expired", state: "retry" },
      { name: QUEUES.contactNotify, marker: "waiting", state: "created" },
    ])
    const { rows: queues } = await database.pool.query(
      `select count(*) filter (where monitor_on is null or maintain_on is null)::int as skipped
        from pgboss.queue`
    )
    expect(queues).toEqual([{ skipped: 0 }])
  })

  it("leaves rebuilding indexes to the role that owns them", async () => {
    const { rows } = await harness.database.pool.query("select reindex_on from pgboss.version")
    expect(rows).toEqual([{ reindex_on: null }])
  })
})
