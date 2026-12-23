import { randomUUID } from "node:crypto"

import { afterAll, beforeAll } from "vitest"

import {
  requestContactMessageErasure,
  submitContactMessage,
  type ContactNotifier,
} from "@portfolio/contact"
import {
  createDatabase,
  type Database,
  createContactErasureUnitOfWork,
  createContactUnitOfWork,
  insertGrant,
  revokeGrant,
  type QueueName,
} from "@portfolio/db"
import { setupTestDatabase, type TestDatabase } from "@portfolio/db/testing/vitest"
import { createRequestHasher, uuidv7 } from "@portfolio/shared-kernel"

import type { WorkerConfig } from "../src/config.ts"
import { createWorkerContext, type WorkerContext, type WorkerOptions } from "../src/context.ts"

export type NotifierCall = Parameters<ContactNotifier["notify"]>[0]

export type TestWorker = {
  database: TestDatabase
  fixtureDb: Database
  context: WorkerContext
  organizationId: string
  notifierCalls: NotifierCall[]
  failNextNotification: () => void
  submitMessage: (
    locale?: "en" | "pt-BR",
    idempotencyKey?: string,
    traceparent?: string | null
  ) => Promise<string>
  grantOwner: (userId?: string) => Promise<{ userId: string; grantId: string }>
  revoke: (grantId: string) => Promise<void>
  requestErasure: (
    messageId: string,
    userId?: string,
    idempotencyKey?: string
  ) => Promise<{ operationId: string; userId: string; grantId: string }>
  runNext: <T>(
    queue: QueueName,
    handler: (job: { id: string; data: T; retryCount: number }) => Promise<unknown>
  ) => Promise<{ outcome?: unknown; error?: unknown } | null>
}

// Drives a worker context against a cloned database; jobs are fetched and settled by hand,
// the same way pg-boss `work()` settles them.
export const setupTestWorker = (
  options: Omit<WorkerOptions, "notifier" | "telemetry"> & {
    telemetry?: WorkerOptions["telemetry"]
  } = {},
  config: Partial<WorkerConfig> = {}
): TestWorker => {
  const database = setupTestDatabase()
  const grantIds = new Map<string, string>()
  const state = { database, notifierCalls: [] as NotifierCall[] } as TestWorker
  const flags = { failNext: false }

  beforeAll(async () => {
    state.organizationId = await database.createOrganization()
    state.context = await createWorkerContext(
      {
        databaseUrl: database.workerUrl,
        serviceVersion: "0.0.0-test",
        runtimeEnv: "development",
        deploymentEnvironment: "test",
        background: false,
        concurrency: 2,
        healthPort: 0,
        healthHost: "127.0.0.1",
        shutdownTimeoutMs: 13_000,
        traceSampleRatio: 1,
        ...config,
      },
      {
        ...options,
        telemetry: { logLevel: "silent", ...options.telemetry },
        notifier: {
          notify: async (input) => {
            state.notifierCalls.push(input)
            if (flags.failNext) {
              flags.failNext = false
              throw new Error("provider unavailable")
            }
          },
        },
      }
    )
    state.failNextNotification = () => {
      flags.failNext = true
    }

    const fixtureDb = createDatabase({ client: database.pool })
    state.fixtureDb = fixtureDb
    const submit = submitContactMessage({
      unitOfWork: createContactUnitOfWork(fixtureDb, state.context.boss),
      clock: state.context.clock,
      hasher: createRequestHasher("test-operation-hash-secret"),
    })
    state.submitMessage = async (
      locale = "en",
      idempotencyKey = randomUUID(),
      traceparent: string | null = null
    ) => {
      const result = await submit({
        organizationId: state.organizationId,
        actor: { type: "anonymous" },
        idempotencyKey,
        input: {
          name: "Example Person",
          email: "person@example.com",
          message: "Hello, I would like to talk about a project.",
          locale,
        },
        traceparent,
      })
      if (result.kind !== "accepted") throw new Error(`Unexpected submission result ${result.kind}`)
      return (result.response.body as { id: string }).id
    }

    const hashSecret = "test-operation-hash-secret"
    state.grantOwner = async (userId = "example-owner") => {
      const grantId = await insertGrant(fixtureDb, {
        organizationId: state.organizationId,
        userId,
        role: "owner",
        locales: "all",
        grantedBy: null,
      })
      return { userId, grantId }
    }
    state.revoke = (grantId) =>
      revokeGrant(fixtureDb, state.organizationId, grantId, state.context.clock.now())
    state.requestErasure = async (messageId, userId, idempotencyKey = uuidv7()) => {
      const actorUserId = userId ?? "example-owner"
      if (!grantIds.has(actorUserId)) {
        const granted = await state.grantOwner(actorUserId)
        grantIds.set(actorUserId, granted.grantId)
      }
      const grantId = grantIds.get(actorUserId)!
      const request = requestContactMessageErasure({
        unitOfWork: createContactErasureUnitOfWork(
          fixtureDb,
          state.context.boss,
          state.context.clock
        ),
        clock: state.context.clock,
        hasher: createRequestHasher(hashSecret),
      })
      const result = await request({
        organizationId: state.organizationId,
        actor: { type: "user", userId: actorUserId },
        idempotencyKey,
        messageId,
        input: { confirm: true },
        traceparent: null,
        traceId: null,
      })
      if (result.kind !== "accepted") throw new Error(`Erase request failed: ${result.kind}`)
      return {
        operationId: (result.body as { operationId: string }).operationId,
        userId: actorUserId,
        grantId,
      }
    }

    state.runNext = async (queue, handler) => {
      const [job] = await state.context.boss.fetch(queue, { ignoreStartAfter: true })
      if (!job) return null
      try {
        const outcome = await handler(job as never)
        await state.context.boss.complete(queue, job)
        return { outcome }
      } catch (error) {
        await state.context.boss.fail(queue, job, error)
        return { error }
      }
    }
  })

  afterAll(async () => {
    await state.context?.close()
  })

  return state
}
