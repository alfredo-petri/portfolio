import { beforeAll, describe, expect, it } from "vitest"

import { QUEUES } from "@portfolio/db"
import { failAtCommit } from "@portfolio/db/testing"

import { setupTestWorker, type TestWorker } from "../../test/test-worker.ts"
import { eraseContactMessage, requestContactMessageErasure } from "@portfolio/contact"
import { createContactErasureUnitOfWork, insertGrant, revokeAccessGrant } from "@portfolio/db"
import { createRequestHasher, uuidv7 } from "@portfolio/shared-kernel"
import { startWorkers } from "../worker.ts"
import { createEraseHandler, type EraseJobData } from "./erase-contact-message.ts"

const registered = async (harness: TestWorker, operationId: string) => {
  const { rows } = await harness.database.pool.query(
    "select state, state_version as version, reason from app.erasure_registry where operation_id = $1",
    [operationId]
  )
  return rows
}

describe("contact.erase worker", () => {
  describe("authorized erasure (CA12)", () => {
    const harness = setupTestWorker()

    it("erases the message, appends one event, purges the submission record and completes the job", async () => {
      const messageId = await harness.submitMessage("pt-BR")
      const { operationId } = await harness.requestErasure(messageId)
      const handler = createEraseHandler(harness.context)

      const result = await harness.runNext<EraseJobData>(QUEUES.contactErase, handler)

      expect(result).toEqual({ outcome: { outcome: "erased", operationId } })
      const message = await harness.database.pool.query(
        "select name, email, message, erased_at is not null as erased from app.contact_message where id = $1",
        [messageId]
      )
      expect(message.rows).toEqual([{ name: null, email: null, message: null, erased: true }])
      const events = await harness.database.pool.query(
        "select type, payload, operation_id from app.domain_event where subject_id = $1 and type = 'contact.message-erased'",
        [messageId]
      )
      expect(events.rows).toEqual([
        { type: "contact.message-erased", payload: { messageId }, operation_id: operationId },
      ])
      const operation = await harness.database.pool.query(
        "select status, result, completed_at is not null as completed from app.operation where id = $1",
        [operationId]
      )
      expect(operation.rows).toEqual([
        { status: "succeeded", result: { outcome: "erased" }, completed: true },
      ])
      const submission = await harness.database.pool.query(
        "select count(*)::int as total from app.operation where action = 'contact-message.submit'"
      )
      expect(submission.rows).toEqual([{ total: 0 }])
      const audit = await harness.database.pool.query(
        "select decision, reason from app.audit_entry where operation_id = $1",
        [operationId]
      )
      expect(audit.rows).toEqual([{ decision: "allowed", reason: null }])
      expect(await registered(harness, operationId)).toEqual([
        { state: "done", version: 2, reason: null },
      ])
      const [job] = await harness.context.boss.findJobs(QUEUES.contactErase)
      expect(job?.state).toBe("completed")
    })
  })

  describe("failure at commit", () => {
    const harness = setupTestWorker()
    let stopFailing: () => Promise<void>

    beforeAll(async () => {
      stopFailing = await failAtCommit(
        harness.database.pool,
        "app.domain_event",
        "new.type = 'contact.message-erased'"
      )
    })

    it("rolls back the erasure and the completion, then erases once on the next attempt", async () => {
      const messageId = await harness.submitMessage()
      const { operationId } = await harness.requestErasure(messageId)
      const handler = createEraseHandler(harness.context)
      const state = async () => {
        const { rows } = await harness.database.pool.query(
          `select m.erased_at is not null as erased, o.status,
              (select r.state from app.erasure_registry r where r.operation_id = o.id) as registered,
              (select count(*)::int from app.domain_event e
                where e.subject_id = m.id and e.type = 'contact.message-erased') as events
            from app.contact_message m, app.operation o where m.id = $1 and o.id = $2`,
          [messageId, operationId]
        )
        const [job] = await harness.context.boss.findJobs(QUEUES.contactErase)
        return { ...rows[0], job: job?.state }
      }

      const first = await harness.runNext<EraseJobData>(QUEUES.contactErase, handler)
      expect(first?.error).toMatchObject({ message: "job failed (P0001)" })
      expect(await state()).toEqual({
        erased: false,
        status: "pending",
        registered: "pending",
        events: 0,
        job: "retry",
      })

      await stopFailing()
      const second = await harness.runNext<EraseJobData>(QUEUES.contactErase, handler)
      expect(second).toEqual({ outcome: { outcome: "erased", operationId } })
      expect(await state()).toEqual({
        erased: true,
        status: "succeeded",
        registered: "done",
        events: 1,
        job: "completed",
      })
    })
  })

  describe("revoked grant (CA13)", () => {
    const harness = setupTestWorker()

    it("denies at execution time, leaves the message intact and does not retry", async () => {
      const messageId = await harness.submitMessage()
      const { operationId, grantId } = await harness.requestErasure(messageId)
      await harness.revoke(grantId)
      const handler = createEraseHandler(harness.context)

      const result = await harness.runNext<EraseJobData>(QUEUES.contactErase, handler)

      expect(result).toEqual({
        outcome: { outcome: "denied", operationId, reason: "grant_revoked" },
      })
      const message = await harness.database.pool.query(
        "select name, erased_at from app.contact_message where id = $1",
        [messageId]
      )
      expect(message.rows).toEqual([{ name: "Example Person", erased_at: null }])
      const operation = await harness.database.pool.query(
        "select status, result from app.operation where id = $1",
        [operationId]
      )
      expect(operation.rows).toEqual([{ status: "denied", result: { reason: "grant_revoked" } }])
      const audit = await harness.database.pool.query(
        "select decision, reason from app.audit_entry where operation_id = $1",
        [operationId]
      )
      expect(audit.rows).toEqual([{ decision: "denied", reason: "grant_revoked" }])
      expect(await registered(harness, operationId)).toEqual([
        { state: "denied", version: 2, reason: "denied" },
      ])
      const [job] = await harness.context.boss.findJobs(QUEUES.contactErase)
      expect(job?.state).toBe("completed")
      expect(job?.retryCount).toBe(0)
      const erasedEvents = await harness.database.pool.query(
        "select count(*)::int as total from app.domain_event where type = 'contact.message-erased'"
      )
      expect(erasedEvents.rows).toEqual([{ total: 0 }])
    })
  })

  describe("exhausted attempts (Spec 004, 8.1)", () => {
    const harness = setupTestWorker()

    it("leaves operation and registry pending, the message intact and a dead letter", async () => {
      const messageId = await harness.submitMessage()
      const { operationId } = await harness.requestErasure(messageId)
      const handler = createEraseHandler(harness.context)
      await failAtCommit(
        harness.database.pool,
        "app.domain_event",
        "new.type = 'contact.message-erased'"
      )

      for (let attempt = 1; attempt <= 3; attempt++) {
        const run = await harness.runNext<EraseJobData>(QUEUES.contactErase, handler)
        expect(run?.error).toBeDefined()
      }

      expect(await harness.runNext<EraseJobData>(QUEUES.contactErase, handler)).toBeNull()
      const [job] = await harness.context.boss.findJobs(QUEUES.contactErase)
      expect(job?.state).toBe("failed")
      const dead = await harness.context.boss.findJobs(QUEUES.contactEraseDead, {
        where: { data: { operationId } },
      })
      expect(dead).toHaveLength(1)
      const { rows } = await harness.database.pool.query(
        `select (select name from app.contact_message where id = $1) as name,
                (select status from app.operation where id = $2) as status`,
        [messageId, operationId]
      )
      expect(rows).toEqual([{ name: "Example Person", status: "pending" }])
      expect(await registered(harness, operationId)).toEqual([
        { state: "pending", version: 1, reason: null },
      ])
    })
  })

  describe("error stored by the queue", () => {
    const logs: string[] = []
    const harness = setupTestWorker({
      telemetry: {
        logLevel: "info",
        logDestination: { write: (line) => void logs.push(line) },
      },
    })

    it("keeps only the error name and code, without SQL or sender data", async () => {
      await harness.database.pool.query(`
        create function public.fail_erasure() returns trigger language plpgsql as
        $$ begin raise exception 'cannot erase % (%)', old.name, old.email; end $$;
        create trigger fail_erasure before update on app.contact_message
          for each row execute function public.fail_erasure();
      `)
      const { operationId } = await harness.requestErasure(await harness.submitMessage())
      const handler = createEraseHandler(harness.context)
      for (let attempt = 1; attempt <= 3; attempt++) {
        await harness.runNext<EraseJobData>(QUEUES.contactErase, handler)
      }

      const { rows } = await harness.database.pool.query(
        `select name, output, source_output from pgboss.job
          where data->>'operationId' = $1 order by name`,
        [operationId]
      )
      const stored = { name: "Error", message: "job failed (P0001)" }
      expect(rows).toEqual([
        { name: QUEUES.contactErase, output: stored, source_output: null },
        { name: QUEUES.contactEraseDead, output: null, source_output: stored },
      ])
      const failedLog = logs
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((entry) => entry.event === "job.failed" && entry.queue === QUEUES.contactErase)
      expect(failedLog).toMatchObject({
        event: "job.failed",
        queue: QUEUES.contactErase,
        error_name: "Error",
        error_code: "P0001",
      })
      expect(failedLog?.trace_id).toMatch(/^[0-9a-f]{32}$/)
      expect(failedLog?.span_id).toMatch(/^[0-9a-f]{16}$/)
      expect(logs.join("\n")).not.toMatch(/Example Person|person@example\.com/)
    })
  })

  describe("trace propagation (P2-OP-05)", () => {
    const harness = setupTestWorker()
    const TRACE_ID = "e5".repeat(16)
    const TRACEPARENT = `00-${TRACE_ID}-${"f6".repeat(8)}-01`

    const traceOf = async (operationId: string) => {
      const audit = await harness.database.pool.query(
        "select decision, trace_id from app.audit_entry where operation_id = $1",
        [operationId]
      )
      const events = await harness.database.pool.query<{ traceparent: string }>(
        "select traceparent from app.domain_event where operation_id = $1 and type = 'contact.message-erased'",
        [operationId]
      )
      return { audit: audit.rows, events: events.rows }
    }

    const jobTrace = (operationId: string, traceparent: string | null) =>
      harness.database.pool.query(
        "update pgboss.job set data = data || jsonb_build_object('traceparent', $2::text) where id = $1",
        [operationId, traceparent]
      )

    it("stores the job trace in the event and audit, including after a retry", async () => {
      const messageId = await harness.submitMessage()
      const { operationId } = await harness.requestErasure(messageId)
      await jobTrace(operationId, TRACEPARENT)
      const handler = createEraseHandler(harness.context)
      await harness.database.pool.query(`
        create function app.test_fail_audit() returns trigger language plpgsql as $$
        begin raise exception 'synthetic failure'; end $$;
        create trigger test_fail_audit before insert on app.audit_entry
        for each row execute function app.test_fail_audit();
      `)
      const failed = await harness.runNext<EraseJobData>(QUEUES.contactErase, handler)
      await harness.database.pool.query(
        "drop trigger test_fail_audit on app.audit_entry; drop function app.test_fail_audit();"
      )
      expect(failed?.error).toBeDefined()
      expect(await traceOf(operationId)).toEqual({ audit: [], events: [] })

      const retried = await harness.runNext<EraseJobData>(QUEUES.contactErase, handler)

      expect(retried).toEqual({ outcome: { outcome: "erased", operationId } })
      const [job] = await harness.context.boss.findJobs(QUEUES.contactErase, { id: operationId })
      expect(job?.retryCount).toBe(1)
      expect(await traceOf(operationId)).toEqual({
        audit: [{ decision: "allowed", trace_id: TRACE_ID }],
        events: [{ traceparent: TRACEPARENT }],
      })
    })

    it("stores the job trace when the execution is denied", async () => {
      const messageId = await harness.submitMessage()
      const { operationId, grantId } = await harness.requestErasure(messageId, "denied-owner")
      await jobTrace(operationId, TRACEPARENT)
      await harness.revoke(grantId)

      await harness.runNext<EraseJobData>(QUEUES.contactErase, createEraseHandler(harness.context))

      expect(await traceOf(operationId)).toEqual({
        audit: [{ decision: "denied", trace_id: TRACE_ID }],
        events: [],
      })
    })

    it.each([
      ["missing", null],
      ["malformed", "person@example.com"],
    ])("uses the worker span when the job trace is %s", async (_label, traceparent) => {
      const messageId = await harness.submitMessage()
      const { operationId } = await harness.requestErasure(messageId)
      await jobTrace(operationId, traceparent)

      await harness.runNext<EraseJobData>(QUEUES.contactErase, createEraseHandler(harness.context))

      const { audit, events } = await traceOf(operationId)
      const [entry] = audit
      expect(entry?.trace_id).toMatch(/^[0-9a-f]{32}$/)
      expect(events).toEqual([
        {
          traceparent: expect.stringMatching(new RegExp(`^00-${entry?.trace_id}-[0-9a-f]{16}-01$`)),
        },
      ])
    })
  })

  describe("same message id in two organizations (P2-OP-09)", () => {
    const harness = setupTestWorker()

    it("erases only the message of the organization that owns the job", async () => {
      const messageId = await harness.submitMessage()
      const own = harness.organizationId
      const other = await harness.database.createOrganization()
      // The other organization gets the same message id, submission record and pending erasure.
      await harness.database.pool.query(
        `insert into app.contact_message (organization_id, id, locale, name, email, message, received_at)
         select $1, id, locale, name, email, message, received_at from app.contact_message where id = $2`,
        [other, messageId]
      )
      await harness.database.pool.query(
        `insert into app.operation (organization_id, id, actor_key, action, resource_type, resource_id, idempotency_key, request_hash, status, response, created_at)
         select $1, id, actor_key, action, resource_type, resource_id, idempotency_key, request_hash, status, response, created_at
           from app.operation where resource_id = $2`,
        [other, messageId]
      )
      const ownRequest = await harness.requestErasure(messageId)
      const userId = "other-owner"
      await insertGrant(harness.fixtureDb, {
        organizationId: other,
        userId,
        role: "owner",
        locales: "all",
        grantedBy: null,
      })
      const accepted = await requestContactMessageErasure({
        unitOfWork: createContactErasureUnitOfWork(
          harness.fixtureDb,
          harness.context.boss,
          harness.context.clock
        ),
        clock: harness.context.clock,
        hasher: createRequestHasher("test-operation-hash-secret"),
      })({
        organizationId: other,
        actor: { type: "user", userId },
        idempotencyKey: uuidv7(),
        messageId,
        input: { confirm: true },
        traceparent: null,
        traceId: null,
      })
      if (accepted.kind !== "accepted") throw new Error(`Unexpected ${accepted.kind}`)
      const { operationId } = accepted.body as { operationId: string }

      const stateOf = async (organizationId: string) => {
        const { rows } = await harness.database.pool.query(
          `select
             (select name from app.contact_message where organization_id = $1 and id = $2) as name,
             (select erased_at is not null from app.contact_message
               where organization_id = $1 and id = $2) as erased,
             (select json_object_agg(action, status) from app.operation
               where organization_id = $1 and resource_id = $2) as operations,
             (select count(*)::int from app.domain_event where organization_id = $1
               and subject_id = $2 and type = 'contact.message-erased') as erased_events,
             (select count(*)::int from app.audit_entry
               where organization_id = $1 and operation_id is not null) as execution_audits`,
          [organizationId, messageId]
        )
        return rows[0]
      }
      const before = await stateOf(own)
      expect(before).toMatchObject({ name: "Example Person", erased: false })

      const jobs = await harness.context.boss.fetch<EraseJobData>(QUEUES.contactErase, {
        batchSize: 2,
      })
      const job = jobs.find((candidate) => candidate.data.organizationId === other)
      const result = await createEraseHandler(harness.context)(job!)

      expect(result).toEqual({ outcome: "erased", operationId })
      expect(await stateOf(other)).toEqual({
        name: null,
        erased: true,
        operations: { "contact-message.erase": "succeeded" },
        erased_events: 1,
        execution_audits: 1,
      })
      expect(await stateOf(own)).toEqual(before)
      const [pending] = await harness.context.boss.findJobs(QUEUES.contactErase, {
        id: ownRequest.operationId,
      })
      expect(pending?.state).toBe("active")
    })
  })

  describe("concurrent revocation (P2-OP-02)", () => {
    const harness = setupTestWorker()

    // Another session runs `lock` to pause the first transaction midway, then releases it.
    const behindLock = async (lock: string, work: () => Promise<void>) => {
      const holder = await harness.database.pool.connect()
      try {
        await holder.query("begin")
        await holder.query(lock)
        await work()
        await holder.query("commit")
      } finally {
        await holder.query("rollback").catch(() => undefined)
        holder.release()
      }
    }

    const prepare = async (userId: string) => {
      const messageId = await harness.submitMessage()
      const { operationId, grantId } = await harness.requestErasure(messageId, userId)
      const [job] = await harness.context.boss.fetch<EraseJobData>(QUEUES.contactErase)
      return {
        messageId,
        operationId,
        erase: () => createEraseHandler(harness.context)(job!),
        revoke: () =>
          revokeAccessGrant(harness.fixtureDb, {
            organizationId: harness.organizationId,
            grantId,
          }),
        state: async () => {
          const { rows } = await harness.database.pool.query(
            `select
               (select name from app.contact_message where id = $1) as name,
               (select status from app.operation where id = $2) as status,
               (select result from app.operation where id = $2) as result,
               (select json_agg(json_build_array(decision, reason)) from app.audit_entry
                 where operation_id = $2) as execution_audits,
               (select count(*)::int from app.domain_event
                 where operation_id = $2 and type = 'contact.message-erased') as erased_events,
               (select revoked_at is not null from app.access_grant where id = $3) as revoked,
               (select count(*)::int from app.audit_entry
                 where resource_id = $3 and action = 'access-grant.revoke') as revocation_audits,
               (select state::text from pgboss.job where id = $2) as job`,
            [messageId, operationId, grantId]
          )
          return rows[0]
        },
      }
    }

    it("erases when the worker locked the grant before the revocation", async () => {
      const { messageId, operationId, erase, revoke, state } = await prepare("erased-owner")
      let erasing!: Promise<unknown>
      let revoking!: Promise<unknown>

      // The worker stops at the message update: grant locked, event and audit still to be written.
      await behindLock(
        `select 1 from app.contact_message where id = '${messageId}' for update`,
        async () => {
          erasing = erase()
          await harness.database.waitForBlocked(1)
          revoking = revoke()
          await harness.database.waitForBlocked(2)
        }
      )

      expect(await Promise.all([erasing, revoking])).toEqual([
        { outcome: "erased", operationId },
        "revoked",
      ])
      expect(await state()).toEqual({
        name: null,
        status: "succeeded",
        result: { outcome: "erased" },
        execution_audits: [["allowed", null]],
        erased_events: 1,
        revoked: true,
        revocation_audits: 1,
        job: "completed",
      })
    })

    it("denies when the revocation locked the grant before the worker", async () => {
      const { operationId, erase, revoke, state } = await prepare("denied-owner")
      let erasing!: Promise<unknown>
      let revoking!: Promise<unknown>

      // The revocation stops at its audit entry: organization and grant locked, not committed.
      await behindLock("lock table app.audit_entry in share mode", async () => {
        revoking = revoke()
        await harness.database.waitForBlocked(1)
        erasing = erase()
        await harness.database.waitForBlocked(2)
      })

      expect(await Promise.all([erasing, revoking])).toEqual([
        { outcome: "denied", operationId, reason: "grant_revoked" },
        "revoked",
      ])
      expect(await state()).toEqual({
        name: "Example Person",
        status: "denied",
        result: { reason: "grant_revoked" },
        execution_audits: [["denied", "grant_revoked"]],
        erased_events: 0,
        revoked: true,
        revocation_audits: 1,
        job: "completed",
      })
    })
  })

  describe("redelivery (CA15)", () => {
    const harness = setupTestWorker()

    it("adds no event or audit when a completed erasure runs again", async () => {
      const messageId = await harness.submitMessage()
      const { operationId } = await harness.requestErasure(messageId)
      const handler = createEraseHandler(harness.context)
      const [job] = await harness.context.boss.fetch(QUEUES.contactErase)
      await handler(job as never)

      const before = await harness.database.pool.query(
        `select
           (select count(*)::int from app.domain_event where subject_id = $1) as events,
           (select count(*)::int from app.audit_entry where operation_id = $2) as audits,
           (select result from app.operation where id = $2) as result`,
        [messageId, operationId]
      )

      const redelivered = await eraseContactMessage({
        unitOfWork: createContactErasureUnitOfWork(
          harness.fixtureDb,
          harness.context.boss,
          harness.context.clock
        ),
        clock: harness.context.clock,
      })({
        organizationId: harness.organizationId,
        operationId,
        messageId,
        requestedBy: `user:example-owner`,
        traceparent: null,
        traceId: null,
      })

      expect(redelivered).toEqual({ outcome: "already-erased", operationId })
      const after = await harness.database.pool.query(
        `select
           (select count(*)::int from app.domain_event where subject_id = $1) as events,
           (select count(*)::int from app.audit_entry where operation_id = $2) as audits,
           (select result from app.operation where id = $2) as result`,
        [messageId, operationId]
      )
      expect(after.rows).toEqual(before.rows)
    })
  })

  describe("terminal operations (GA3-R6)", () => {
    const harness = setupTestWorker()

    it("keeps a denied operation terminal after a new grant and a redelivered old job", async () => {
      const messageId = await harness.submitMessage()
      const { operationId, userId, grantId } = await harness.requestErasure(messageId)
      await harness.revoke(grantId)
      const handler = createEraseHandler(harness.context)
      expect(await harness.runNext<EraseJobData>(QUEUES.contactErase, handler)).toEqual({
        outcome: { outcome: "denied", operationId, reason: "grant_revoked" },
      })
      const snapshot = async () =>
        harness.database.pool.query(
          `select
             (select status from app.operation where id = $2) as status,
             (select result from app.operation where id = $2) as result,
             (select name from app.contact_message where id = $1) as name,
             (select count(*)::int from app.audit_entry where operation_id = $2) as audits,
             (select count(*)::int from app.domain_event where subject_id = $1) as events`,
          [messageId, operationId]
        )
      const before = await snapshot()

      await harness.grantOwner(userId)
      await harness.database.pool.query(
        "update pgboss.job set state = 'created', retry_count = 0, started_on = null, completed_on = null, keep_until = now() + interval '1 day' where id = $1",
        [operationId]
      )
      const [job] = await harness.context.boss.fetch<EraseJobData>(QUEUES.contactErase, {
        ignoreStartAfter: true,
      })

      const result = await handler(job as never)

      expect(result).toEqual({ outcome: "denied", operationId, reason: "grant_revoked" })
      const after = await snapshot()
      expect(after.rows).toEqual(before.rows)
      expect(after.rows[0]).toMatchObject({
        status: "denied",
        name: "Example Person",
        audits: 1,
        events: 2,
      })
    })

    it("executes a pending operation's effect only once under concurrent attempts", async () => {
      const messageId = await harness.submitMessage()
      const { operationId } = await harness.requestErasure(messageId)
      const execute = eraseContactMessage({
        unitOfWork: createContactErasureUnitOfWork(
          harness.fixtureDb,
          harness.context.boss,
          harness.context.clock
        ),
        clock: harness.context.clock,
      })
      const command = {
        organizationId: harness.organizationId,
        operationId,
        messageId,
        requestedBy: "user:example-owner",
        traceparent: null,
        traceId: null,
      }

      const first = await Promise.all([execute(command), execute(command)])

      expect(first.map((result) => result.outcome).sort()).toEqual(["already-erased", "erased"])
      const counts = await harness.database.pool.query(
        `select
           (select count(*)::int from app.domain_event where subject_id = $1 and type = 'contact.message-erased') as events,
           (select count(*)::int from app.audit_entry where operation_id = $2) as audits,
           (select name from app.contact_message where id = $1) as name`,
        [messageId, operationId]
      )
      expect(counts.rows).toEqual([{ events: 1, audits: 1, name: null }])
    })
  })

  describe("real worker consumption", () => {
    const harness = setupTestWorker()

    it("consumes contact.erase through startWorkers", async () => {
      const messageId = await harness.submitMessage()
      const { operationId } = await harness.requestErasure(messageId)
      await startWorkers(harness.context)

      const deadline = Date.now() + 15_000
      let state: string | undefined
      while (Date.now() < deadline) {
        const [operation] = (
          await harness.database.pool.query<{ status: string }>(
            "select status from app.operation where id = $1",
            [operationId]
          )
        ).rows
        state = operation?.status
        if (state === "succeeded") break
        await new Promise((resolve) => setTimeout(resolve, 200))
      }

      expect(state).toBe("succeeded")
      const message = await harness.database.pool.query(
        "select name, erased_at is not null as erased from app.contact_message where id = $1",
        [messageId]
      )
      expect(message.rows).toEqual([{ name: null, erased: true }])
    })
  })

  describe("two pending operations on one message (RF7, CA13)", () => {
    const harness = setupTestWorker()

    it("revalidates the still pending operation after another erased the message", async () => {
      const messageId = await harness.submitMessage()
      const first = await harness.requestErasure(messageId, "first-owner")
      const second = await harness.requestErasure(messageId, "second-owner")
      await harness.revoke(second.grantId)
      const execute = eraseContactMessage({
        unitOfWork: createContactErasureUnitOfWork(
          harness.fixtureDb,
          harness.context.boss,
          harness.context.clock
        ),
        clock: harness.context.clock,
      })

      const erased = await execute({
        organizationId: harness.organizationId,
        operationId: first.operationId,
        messageId,
        requestedBy: `user:${first.userId}`,
        traceparent: null,
        traceId: null,
      })
      const denied = await execute({
        organizationId: harness.organizationId,
        operationId: second.operationId,
        messageId,
        requestedBy: `user:${second.userId}`,
        traceparent: null,
        traceId: null,
      })

      expect(erased).toEqual({ outcome: "erased", operationId: first.operationId })
      expect(denied).toEqual({
        outcome: "denied",
        operationId: second.operationId,
        reason: "grant_revoked",
      })
      const state = await harness.database.pool.query(
        `select
           (select status from app.operation where id = $1) as first_status,
           (select status from app.operation where id = $2) as second_status,
           (select result from app.operation where id = $2) as second_result,
           (select count(*)::int from app.audit_entry where operation_id = $2 and decision = 'denied') as second_audits,
           (select count(*)::int from app.domain_event where subject_id = $3 and type = 'contact.message-erased') as erased_events`,
        [first.operationId, second.operationId, messageId]
      )
      expect(state.rows).toEqual([
        {
          first_status: "succeeded",
          second_status: "denied",
          second_result: { reason: "grant_revoked" },
          second_audits: 1,
          erased_events: 1,
        },
      ])
    })
  })

  describe("closed erasure registry before the fusion (P3r)", () => {
    const harness = setupTestWorker()

    it("refuses a pending operation whose registry is already denied without erasing or reopening", async () => {
      const messageId = await harness.submitMessage()
      const { operationId } = await harness.requestErasure(messageId)
      await harness.database.pool.query(
        `update app.erasure_registry
            set state = 'denied', state_version = 2, reason = 'denied', sequence = nextval('app.erasure_registry_sequence')
          where operation_id = $1`,
        [operationId]
      )
      const handler = createEraseHandler(harness.context)

      const result = await harness.runNext<EraseJobData>(QUEUES.contactErase, handler)

      expect(result).toEqual({
        outcome: { outcome: "refused", operationId, reason: "registry_closed" },
      })
      const state = await harness.database.pool.query(
        `select
           (select name from app.contact_message where id = $1) as name,
           (select status from app.operation where id = $2) as status,
           (select state from app.erasure_registry where operation_id = $2) as registered,
           (select count(*)::int from app.domain_event where subject_id = $1 and type = 'contact.message-erased') as events,
           (select count(*)::int from app.audit_entry where operation_id = $2) as audits`,
        [messageId, operationId]
      )
      expect(state.rows).toEqual([
        { name: "Example Person", status: "pending", registered: "denied", events: 0, audits: 0 },
      ])
      const [job] = await harness.context.boss.findJobs(QUEUES.contactErase)
      expect(job?.state).toBe("completed")
    })

    it("refuses a pending operation whose registry is already done as well", async () => {
      const messageId = await harness.submitMessage()
      const { operationId } = await harness.requestErasure(messageId)
      await harness.database.pool.query(
        `update app.erasure_registry
            set state = 'done', state_version = 2, reason = null,
                sequence = nextval('app.erasure_registry_sequence')
          where operation_id = $1`,
        [operationId]
      )
      const handler = createEraseHandler(harness.context)

      const result = await harness.runNext<EraseJobData>(QUEUES.contactErase, handler)

      expect(result).toEqual({
        outcome: { outcome: "refused", operationId, reason: "registry_closed" },
      })
      const state = await harness.database.pool.query(
        `select
           (select name from app.contact_message where id = $1) as name,
           (select status from app.operation where id = $2) as status,
           (select state from app.erasure_registry where operation_id = $2) as registered,
           (select count(*)::int from app.domain_event where subject_id = $1 and type = 'contact.message-erased') as events,
           (select count(*)::int from app.audit_entry where operation_id = $2) as audits`,
        [messageId, operationId]
      )
      expect(state.rows).toEqual([
        { name: "Example Person", status: "pending", registered: "done", events: 0, audits: 0 },
      ])
    })
  })

  describe("actor identity comes from the persisted operation", () => {
    const harness = setupTestWorker()

    it("ignores a tampered requestedBy payload and refuses after the stored owner grant is revoked", async () => {
      const messageId = await harness.submitMessage()
      const stored = await harness.requestErasure(messageId, "stored-owner")
      const payloadOwner = await harness.grantOwner("payload-owner")
      await harness.revoke(stored.grantId)
      const handler = createEraseHandler(harness.context)
      const [job] = await harness.context.boss.fetch<EraseJobData>(QUEUES.contactErase)
      const tampered = {
        ...job!,
        data: { ...job!.data, requestedBy: `user:${payloadOwner.userId}` },
      }

      const result = await handler(tampered)

      expect(result).toEqual({
        outcome: "denied",
        operationId: stored.operationId,
        reason: "grant_revoked",
      })
      const message = await harness.database.pool.query(
        "select name from app.contact_message where id = $1",
        [messageId]
      )
      expect(message.rows).toEqual([{ name: "Example Person" }])
    })
  })
})
