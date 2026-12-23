import { beforeAll, describe, expect, it } from "vitest"

import { QUEUES } from "@portfolio/db"
import { failAtCommit } from "@portfolio/db/testing"

import { setupTestWorker } from "../../test/test-worker.ts"
import { createNotifyHandler, type NotifyJobData } from "./notify-contact-message.ts"

describe("contact.notify worker", () => {
  describe("delivery and redelivery (CA8)", () => {
    const harness = setupTestWorker()

    const notificationRows = async (messageId: string) =>
      (
        await harness.database.pool.query(
          "select message_id from app.contact_notification where message_id = $1",
          [messageId]
        )
      ).rows.length

    const jobState = async (messageId: string) => {
      const [job] = await harness.context.boss.findJobs<NotifyJobData>(QUEUES.contactNotify, {
        where: { data: { messageId } },
      })
      return job?.state
    }

    it("notifies once with the stored locale and records the notification", async () => {
      const messageId = await harness.submitMessage("pt-BR")
      const handler = createNotifyHandler(harness.context)

      const result = await harness.runNext<NotifyJobData>(QUEUES.contactNotify, handler)

      expect(result).toEqual({ outcome: "notified" })
      expect(harness.notifierCalls).toEqual([
        { organizationId: harness.organizationId, messageId, locale: "pt-BR" },
      ])
      expect(await notificationRows(messageId)).toBe(1)
      expect(await jobState(messageId)).toBe("completed")

      const [job] = await harness.context.boss.findJobs<NotifyJobData>(QUEUES.contactNotify, {
        where: { data: { messageId } },
      })
      expect(await handler(job!)).toBe("already-notified")
      expect(harness.notifierCalls).toHaveLength(1)
      expect(await notificationRows(messageId)).toBe(1)
    })

    it("retries after a notifier failure without duplicating the record", async () => {
      harness.notifierCalls.length = 0
      const messageId = await harness.submitMessage()
      const handler = createNotifyHandler(harness.context)
      harness.failNextNotification()

      const first = await harness.runNext<NotifyJobData>(QUEUES.contactNotify, handler)
      expect(first?.error).toBeInstanceOf(Error)
      expect(await notificationRows(messageId)).toBe(0)
      expect(await jobState(messageId)).toBe("retry")

      const second = await harness.runNext<NotifyJobData>(QUEUES.contactNotify, handler)
      expect(second).toEqual({ outcome: "notified" })
      expect(harness.notifierCalls).toHaveLength(2)
      expect(await notificationRows(messageId)).toBe(1)
      expect(await jobState(messageId)).toBe("completed")
    })
  })

  describe("failure between the notifier and the commit (CA8)", () => {
    const harness = setupTestWorker()

    let stopFailing: () => Promise<void>

    beforeAll(async () => {
      stopFailing = await failAtCommit(harness.database.pool, "app.contact_notification")
    })

    it("rolls back the record and the completion, then records once on the next attempt", async () => {
      const messageId = await harness.submitMessage()
      const handler = createNotifyHandler(harness.context)

      const first = await harness.runNext<NotifyJobData>(QUEUES.contactNotify, handler)
      expect(first?.error).toMatchObject({ name: "Error", message: "job failed (P0001)" })
      expect(first?.error).not.toHaveProperty("cause")
      expect(first?.error).not.toHaveProperty("stack")
      const afterFailure = await harness.database.pool.query(
        "select count(*)::int as total from app.contact_notification where message_id = $1",
        [messageId]
      )
      expect(afterFailure.rows).toEqual([{ total: 0 }])
      const jobState = async () =>
        (await harness.context.boss.findJobs(QUEUES.contactNotify))[0]?.state
      expect(await jobState()).toBe("retry")
      await stopFailing()

      const second = await harness.runNext<NotifyJobData>(QUEUES.contactNotify, handler)
      expect(second).toEqual({ outcome: "notified" })
      expect(harness.notifierCalls.map((call) => call.messageId)).toEqual([messageId, messageId])
      const afterRetry = await harness.database.pool.query(
        "select count(*)::int as total from app.contact_notification where message_id = $1",
        [messageId]
      )
      expect(afterRetry.rows).toEqual([{ total: 1 }])
      expect(await jobState()).toBe("completed")
    })
  })

  describe("error stored by the queue", () => {
    const harness = setupTestWorker()

    it("keeps only the error name and safe code in the queue and the dead letter", async () => {
      harness.context.notifier = {
        notify: async () => {
          throw Object.assign(new Error("provider secret for person@example.com"), {
            code: "08006",
            detail: "select * from app.contact_message",
          })
        },
      }
      const messageId = await harness.submitMessage()
      const handler = createNotifyHandler(harness.context)
      for (let attempt = 1; attempt <= 5; attempt++) {
        await harness.runNext<NotifyJobData>(QUEUES.contactNotify, handler)
      }

      const { rows } = await harness.database.pool.query(
        `select name, output, source_output from pgboss.job
          where data->>'messageId' = $1 order by name`,
        [messageId]
      )
      const stored = { name: "Error", message: "job failed (08006)" }
      expect(rows).toEqual([
        { name: QUEUES.contactNotify, output: stored, source_output: null },
        { name: QUEUES.contactNotifyDead, output: null, source_output: stored },
      ])
      expect(JSON.stringify(rows)).not.toContain("provider secret")
    })
  })

  describe("erased message (CA8b)", () => {
    const harness = setupTestWorker()

    it("completes the job without notifying or recording", async () => {
      const messageId = await harness.submitMessage()
      await harness.database.pool.query(
        "update app.contact_message set name = null, email = null, message = null, erased_at = now() where id = $1",
        [messageId]
      )

      const result = await harness.runNext<NotifyJobData>(
        QUEUES.contactNotify,
        createNotifyHandler(harness.context)
      )

      expect(result).toEqual({ outcome: "skipped-erased" })
      expect(harness.notifierCalls).toEqual([])
      const rows = await harness.database.pool.query(
        "select count(*)::int as total from app.contact_notification where message_id = $1",
        [messageId]
      )
      expect(rows.rows).toEqual([{ total: 0 }])
      const [job] = await harness.context.boss.findJobs(QUEUES.contactNotify, {
        where: { data: { messageId } },
      })
      expect(job?.state).toBe("completed")
    })
  })

  describe("concurrent erasure after the active read (I4)", () => {
    const harness = setupTestWorker()

    it("does not record a notification when the message is erased before the record commits", async () => {
      const messageId = await harness.submitMessage()
      const { operationId } = await harness.requestErasure(messageId)
      const { eraseContactMessage } = await import("@portfolio/contact")
      const { createContactErasureUnitOfWork } = await import("@portfolio/db")
      const handler = createNotifyHandler({
        ...harness.context,
        notifier: {
          notify: async (input) => {
            harness.notifierCalls.push(input)
            await eraseContactMessage({
              unitOfWork: createContactErasureUnitOfWork(
                harness.context.db,
                harness.context.boss,
                harness.context.clock
              ),
              clock: harness.context.clock,
            })({
              organizationId: harness.organizationId,
              operationId,
              messageId,
              requestedBy: "user:example-owner",
              traceparent: null,
              traceId: null,
            })
          },
        },
      })

      const result = await harness.runNext<NotifyJobData>(QUEUES.contactNotify, handler)

      expect(result).toEqual({ outcome: "skipped-erased" })
      const rows = await harness.database.pool.query(
        "select count(*)::int as total from app.contact_notification where message_id = $1",
        [messageId]
      )
      expect(rows.rows).toEqual([{ total: 0 }])
      const message = await harness.database.pool.query(
        "select erased_at is not null as erased from app.contact_message where id = $1",
        [messageId]
      )
      expect(message.rows).toEqual([{ erased: true }])
      const [job] = await harness.context.boss.findJobs<NotifyJobData>(QUEUES.contactNotify, {
        where: { data: { messageId } },
      })
      expect(job?.state).toBe("completed")
    })
  })

  describe("lapsed claim", () => {
    const harness = setupTestWorker()

    it("rolls the record back when another attempt holds the job", async () => {
      const messageId = await harness.submitMessage()
      const handler = createNotifyHandler(harness.context)
      const [stale] = await harness.context.boss.fetch<NotifyJobData>(QUEUES.contactNotify)
      await harness.context.boss.fail(QUEUES.contactNotify, stale!, new Error("claim expired"))
      const [current] = await harness.context.boss.fetch<NotifyJobData>(QUEUES.contactNotify, {
        ignoreStartAfter: true,
      })
      expect(current?.retryCount).toBe(1)

      await expect(handler(stale!)).rejects.toMatchObject({ name: "Error", message: "job failed" })

      const rows = await harness.database.pool.query(
        "select count(*)::int as total from app.contact_notification where message_id = $1",
        [messageId]
      )
      expect(rows.rows).toEqual([{ total: 0 }])
      expect(await handler(current!)).toBe("notified")
    })
  })
})
