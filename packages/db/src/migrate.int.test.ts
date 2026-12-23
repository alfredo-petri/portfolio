import { PgBoss } from "pg-boss"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { runMigrations } from "./migrate.ts"
import { PGBOSS_SCHEMA, QUEUES, type QueueName } from "./queues.ts"
import { setupTestDatabase } from "./testing/test-database.ts"

const snapshot = async (boss: PgBoss, query: (sql: string) => Promise<unknown[]>) => ({
  migrations: await query("select hash, created_at from drizzle.__drizzle_migrations order by id"),
  tables: await query(
    "select table_schema, table_name from information_schema.tables where table_schema in ('app', 'auth', 'pgboss') order by 1, 2"
  ),
  queues: (await boss.getQueues()).map(
    ({ name, policy, retryLimit, retryDelay, retryBackoff, deadLetter }) => ({
      name,
      policy,
      retryLimit,
      retryDelay,
      retryBackoff,
      deadLetter,
    })
  ),
  schedules: (await boss.getSchedules()).map(
    ({ name, key, kind, cron, timezone, data, options }) => ({
      name,
      key,
      kind,
      cron,
      timezone,
      data,
      options,
    })
  ),
})

const NO_RETRY = { policy: "standard", retryDelay: 0, retryBackoff: false, deadLetter: null }

describe("runMigrations (CA21)", () => {
  const database = setupTestDatabase()
  let boss: PgBoss

  beforeAll(async () => {
    boss = new PgBoss({
      connectionString: database.url,
      schema: PGBOSS_SCHEMA,
      migrate: false,
      supervise: false,
      schedule: false,
      registerInstance: false,
      max: 2,
    })
    boss.on("error", () => undefined)
    await boss.start()
  })

  afterAll(async () => {
    await boss?.stop({ graceful: false })
  })

  const query = async (sql: string) => (await database.pool.query(sql)).rows

  it("creates queues with dead letters, the purge schedule, and changes nothing on a second run", async () => {
    const before = await snapshot(boss, query)

    const tables = before.tables as { table_schema: string; table_name: string }[]
    expect(tables).toEqual(
      expect.arrayContaining([
        { table_schema: "auth", table_name: "user" },
        { table_schema: "auth", table_name: "session" },
        { table_schema: "auth", table_name: "account" },
        { table_schema: "auth", table_name: "verification" },
      ])
    )
    expect(before.queues).toEqual(
      expect.arrayContaining([
        { ...NO_RETRY, name: QUEUES.contactNotifyDead, retryLimit: 0 },
        {
          name: QUEUES.contactNotify,
          policy: "standard",
          retryLimit: 4,
          retryDelay: 5,
          retryBackoff: true,
          deadLetter: QUEUES.contactNotifyDead,
        },
        { ...NO_RETRY, name: QUEUES.contactEraseDead, retryLimit: 0 },
        {
          name: QUEUES.contactErase,
          policy: "standard",
          retryLimit: 2,
          retryDelay: 5,
          retryBackoff: true,
          deadLetter: QUEUES.contactEraseDead,
        },
        { ...NO_RETRY, name: QUEUES.operationsPurge, retryLimit: 1 },
      ])
    )
    expect(before.schedules).toEqual([
      expect.objectContaining({
        name: QUEUES.operationsPurge,
        kind: "cron",
        cron: "0 * * * *",
        timezone: "UTC",
        data: {},
      }),
    ])

    await runMigrations(database.url)

    expect(await snapshot(boss, query)).toEqual(before)
  })

  // The dead letter tells an exhausted erasure from one that lost its job (Spec 004, 8.1).
  it("keeps the erasure dead letters, also in a queue created with the default retention", async () => {
    const TEN_YEARS = 10 * 365 * 24 * 60 * 60
    await boss.updateQueue(QUEUES.contactEraseDead, { retentionSeconds: 14 * 24 * 60 * 60 })

    await runMigrations(database.url)

    const queue = await boss.getQueue(QUEUES.contactEraseDead)
    expect(queue?.retentionSeconds).toBe(TEN_YEARS)
  })

  // pg-boss `retryLimit` counts retries; the spec counts attempts (runs).
  it.each([
    [QUEUES.contactNotify, QUEUES.contactNotifyDead, 5],
    [QUEUES.contactErase, QUEUES.contactEraseDead, 3],
    [QUEUES.operationsPurge, null, 2],
  ] as const)(
    "runs %s at most the approved number of attempts",
    async (queue, deadLetter, attempts) => {
      const id = await boss.send(queue as QueueName, { probe: true })
      expect(id).not.toBeNull()

      let runs = 0
      for (;;) {
        const [job] = await boss.fetch(queue, { ignoreStartAfter: true })
        if (!job) break
        runs++
        await boss.fail(queue, job.id, new Error("forced failure"))
        if (runs > 10) break
      }

      expect(runs).toBe(attempts)
      if (deadLetter) {
        const copies = await boss.findJobs(deadLetter, { where: { data: { probe: true } } })
        expect(copies).toHaveLength(1)
      }
    }
  )
})
