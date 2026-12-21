import { randomUUID } from "node:crypto"

import { afterAll, beforeAll } from "vitest"

import { submitContactMessage, type ContactNotifier } from "@portfolio/contact"
import { createContactUnitOfWork, type QueueName } from "@portfolio/db"
import { setupTestDatabase, type TestDatabase } from "@portfolio/db/testing/vitest"
import { createRequestHasher } from "@portfolio/shared-kernel"

import { createWorkerContext, type WorkerContext, type WorkerOptions } from "../src/context.ts"

export type NotifierCall = Parameters<ContactNotifier["notify"]>[0]

export type TestWorker = {
  database: TestDatabase
  context: WorkerContext
  organizationId: string
  notifierCalls: NotifierCall[]
  failNextNotification: () => void
  submitMessage: (locale?: "en" | "pt-BR", idempotencyKey?: string) => Promise<string>
  runNext: <T>(
    queue: QueueName,
    handler: (job: { id: string; data: T; retryCount: number }) => Promise<unknown>
  ) => Promise<{ outcome?: unknown; error?: unknown } | null>
}

// Drives a worker context against a cloned database; jobs are fetched and settled by hand,
// the same way pg-boss `work()` settles them.
export const setupTestWorker = (options: Omit<WorkerOptions, "notifier"> = {}): TestWorker => {
  const database = setupTestDatabase()
  const state = { database, notifierCalls: [] as NotifierCall[] } as TestWorker
  const flags = { failNext: false }

  beforeAll(async () => {
    state.organizationId = await database.createOrganization()
    state.context = await createWorkerContext(
      { databaseUrl: database.url, serviceVersion: "0.0.0-test", background: false },
      {
        ...options,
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

    const submit = submitContactMessage({
      unitOfWork: createContactUnitOfWork(state.context.db, state.context.boss),
      clock: state.context.clock,
      hasher: createRequestHasher("test-operation-hash-secret"),
    })
    state.submitMessage = async (locale = "en", idempotencyKey = randomUUID()) => {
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
        traceparent: null,
      })
      if (result.kind !== "accepted") throw new Error(`Unexpected submission result ${result.kind}`)
      return (result.response.body as { id: string }).id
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
