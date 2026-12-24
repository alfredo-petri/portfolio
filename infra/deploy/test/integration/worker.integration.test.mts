import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, it } from "node:test"

import { DockerWorkerRuntime, uniqueContainerName } from "../../runtime.mts"
import { OrchestratorError, StateStore } from "../../state.mts"
import { WorkerOrchestrator, type WorkerInstance, type WorkerRuntime } from "../../worker.mts"
import {
  disposePostgres,
  docker,
  dockerContext,
  requestUnix,
  startApiContainer,
  startPostgres,
  waitFor,
  workerRunSpec,
  type DisposablePostgres,
} from "../helpers/deploy-env.mts"

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const createWorkerRuntime = (postgres: DisposablePostgres) => {
  let badNextStart = false
  let badFlag = false
  const raw = new DockerWorkerRuntime({
    environmentId: "integration",
    context: dockerContext(),
    runSpec: (input) => {
      const spec = workerRunSpec({
        postgres,
        containerName: input.containerName,
        slot: input.slot,
        digest: input.digest,
        generation: input.generation,
        ...(badFlag
          ? { databaseUrl: "postgres://portfolio_worker:wrong-password@postgres:5432/portfolio" }
          : {}),
      })
      return spec
    },
    healthUrl: "http://127.0.0.1:9464/health/ready",
    pollIntervalMs: 100,
  })
  const signals: WorkerInstance[] = []
  const signalTimes = new Map<string, number>()
  const readies: { containerId: string; ok: boolean; at: number }[] = []
  const runtime: WorkerRuntime = {
    start: async (input) => {
      const bad = badNextStart
      badNextStart = false
      badFlag = bad
      try {
        return await raw.start(input)
      } finally {
        badFlag = false
      }
    },
    waitReady: async (instance, timeoutMs) => {
      const ok = await raw.waitReady(instance, timeoutMs)
      readies.push({ containerId: instance.containerId, ok, at: Date.now() })
      return ok
    },
    signalTerm: async (instance) => {
      signals.push(instance)
      signalTimes.set(instance.containerId, Date.now())
      await raw.signalTerm(instance)
    },
    waitExited: async (instance, timeoutMs) => raw.waitExited(instance, timeoutMs),
    isAlive: async (instance) => raw.isAlive(instance),
    discard: async (instance) => raw.discard(instance),
    removeContainer: async (containerId) => raw.removeContainer(containerId),
  }
  return {
    runtime,
    raw,
    signals,
    signalTimes,
    readies,
    failNextStart: () => {
      badNextStart = true
    },
    cleanup: () => raw.removeAll(),
  }
}

const setupWorkerState = async (store: StateStore, workerA: WorkerInstance): Promise<void> => {
  await store.ensureService("worker", {
    activeSlot: "a",
    activeDigest: "sha256:previous",
    activeContainerId: workerA.containerId,
    generation: 3,
    otherDigest: "sha256:older",
  })
}

const holdTable = async (postgres: DisposablePostgres, table: string) => {
  const child: ChildProcess = spawn(
    "docker",
    [
      "--context",
      dockerContext(),
      "exec",
      "-i",
      postgres.container,
      "psql",
      "-U",
      "postgres",
      "-d",
      "portfolio",
      "-At",
    ],
    { stdio: ["pipe", "pipe", "pipe"] }
  )
  let output = ""
  child.stdout?.setEncoding("utf8")
  child.stdout?.on("data", (chunk: string) => {
    output += chunk
  })
  if (!child.stdin) throw new Error("psql stdin unavailable")
  child.stdin.write(`begin;\nlock table ${table} in access exclusive mode;\nselect 'LOCKED';\n`)
  await waitFor(() => (output.includes("LOCKED") ? true : undefined), 5_000, `lock ${table}`)
  let released = false
  return {
    release: async () => {
      if (released) return
      released = true
      const exited = new Promise<void>((resolveExit) => {
        child.once("exit", () => resolveExit())
      })
      if (!child.stdin?.destroyed) child.stdin?.end("commit;\n\\q\n")
      await Promise.race([exited, sleep(5_000)])
      if (child.exitCode === null) child.kill("SIGKILL")
    },
    kill: () => {
      released = true
      child.kill("SIGKILL")
    },
  }
}

const submitContact = async (socketPath: string, ip: string): Promise<string> => {
  const response = await requestUnix(socketPath, "/v1/contact-messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": randomUUID(),
      "X-Forwarded-For": ip,
    },
    body: JSON.stringify({
      name: "Example Person",
      email: "person@example.com",
      message: "Hello, I would like to talk about a project.",
      locale: "en",
    }),
  })
  assert.equal(
    response.status,
    202,
    `contact submission failed: ${response.status} ${response.body}`
  )
  return (JSON.parse(response.body) as { id: string }).id
}

const notificationCounts = (
  postgres: DisposablePostgres,
  ids: readonly string[]
): Promise<string> => {
  const list = ids.map((id) => `'${id}'`).join(",")
  return Promise.resolve(
    postgres.psql(
      `select count(*)::int || ':' || count(distinct message_id)::int from app.contact_notification where message_id in (${list})`
    )
  )
}

const waitNotifications = async (
  postgres: DisposablePostgres,
  ids: readonly string[]
): Promise<void> => {
  let last = ""
  try {
    await waitFor(
      async () => {
        last = await notificationCounts(postgres, ids)
        return last === `${ids.length}:${ids.length}` ? true : undefined
      },
      20_000,
      "all contact notifications exactly once"
    )
  } catch (error) {
    const states = postgres.psql(
      "select name || ':' || state::text || ':' || count(*)::int from pgboss.job group by name, state order by 1"
    )
    const list = ids.map((id) => `'${id}'`).join(",")
    const rows = postgres.psql(
      `select message_id || ':' || count(*)::int from app.contact_notification where message_id in (${list}) group by message_id`
    )
    const missing = postgres.psql(
      `select id from unnest(array[${list}]::uuid[]) id where not exists (select 1 from app.contact_notification n where n.message_id = id)`
    )
    const createdJobs = postgres.psql(
      "select coalesce(id::text,'?') || ':' || coalesce(start_after::text,'?') || ':' || coalesce(created_on::text,'?') || ':' || coalesce(expire_seconds::text,'?') || ':' || coalesce(retry_count::text,'?') || ':' || coalesce(data::text,'?') from pgboss.job where state::text = 'created'"
    )
    const queues = postgres.psql(
      "select coalesce(name::text,'?') || ':' || coalesce(policy::text,'?') || ':' || coalesce(paused_on::text,'?') from pgboss.queue"
    )
    throw new Error(
      `${error instanceof Error ? error.message : String(error)} last=${last} jobs=${states} notifications=${rows} missing=${missing} createdJobs=${createdJobs} queues=${queues}`,
      { cause: error }
    )
  }
}

const uniqueIp = (index: number): string => `198.51.100.${(index % 200) + 1}`

describe(
  "worker promotion/rollback with real containers and PostgreSQL (P3o T43)",
  { timeout: 300_000 },
  () => {
    let postgres: DisposablePostgres
    before(async () => {
      postgres = await startPostgres()
      postgres.provision()
    })
    after(() => {
      disposePostgres(postgres)
    })

    it("waits for the new worker readiness before SIGTERM, drains the old worker's claimed job with repeated signals, retires within 13 s, and keeps continuous job flow lossless and duplicate-free", async () => {
      const api = await startApiContainer(postgres)
      const recorder = createWorkerRuntime(postgres)
      const stateDirectory = mkdtempSync(join(tmpdir(), "portfolio-p3o-worker-state-"))
      const store = new StateStore({ directory: stateDirectory })
      const orchestrator = new WorkerOrchestrator({
        store,
        runtime: recorder.runtime,
        timing: { startupTimeoutMs: 30_000, drainTimeoutMs: 20_000 },
        pollIntervalMs: 100,
      })
      let lock: Awaited<ReturnType<typeof holdTable>> | undefined
      try {
        const workerA = await recorder.runtime.start({
          slot: "a",
          digest: "sha256:previous",
          generation: 3,
        })
        assert.equal(await recorder.runtime.waitReady(workerA, 40_000), true)
        await setupWorkerState(store, workerA)

        lock = await holdTable(postgres, "app.contact_notification")
        const blockedMessageId = await submitContact(api.socketPath, "198.51.100.201")
        await waitFor(
          () =>
            postgres.psql(
              `select state::text from pgboss.job where name = 'contact.notify' and data->>'messageId' = '${blockedMessageId}'`
            ) === "active"
              ? true
              : undefined,
          10_000,
          "old worker claimed notify job"
        )

        const messageIds: string[] = [blockedMessageId]
        const submitter = (async () => {
          for (let index = 0; index < 4; index++) {
            messageIds.push(await submitContact(api.socketPath, uniqueIp(index + 1)))
            await sleep(80)
          }
        })()

        const promoted = orchestrator.promote("sha256:next")
        await waitFor(
          () => (recorder.signals.length === 1 ? true : undefined),
          30_000,
          "old worker SIGTERM only after new worker became ready"
        )
        const signalInstance = recorder.signals[0]
        assert.ok(signalInstance)
        assert.equal(signalInstance.containerId, workerA.containerId)
        const newInstance = recorder.raw.containers.find(
          (container) => container !== workerA.containerId
        )
        assert.ok(newInstance, "new worker container must exist")
        const readyEntry = recorder.readies.find((entry) => entry.containerId === newInstance)
        assert.ok(readyEntry)
        assert.equal(readyEntry.ok, true, "new worker must report ready before SIGTERM on old")
        const signalTime = recorder.signalTimes.get(workerA.containerId)
        assert.ok(signalTime !== undefined)
        assert.ok(
          readyEntry.at <= signalTime,
          "old worker SIGTERM must happen after the new worker reports ready"
        )

        // Repeated signals sent directly to the old worker must not interrupt its drain.
        docker(["kill", "--signal", "SIGTERM", workerA.containerId])
        await sleep(80)
        docker(["kill", "--signal", "SIGINT", workerA.containerId])
        await sleep(80)
        assert.equal(
          docker(["inspect", "-f", "{{.State.Running}}", workerA.containerId]).stdout.trim(),
          "true"
        )

        await lock.release()
        const result = await promoted
        assert.equal(result.activeSlot, "b")
        assert.equal(result.retired, true)
        assert.equal(result.digest, "sha256:next")
        assert.equal(result.generation, 4)
        assert.equal(recorder.signals.length, 1, "the orchestrator signals the old worker once")
        const signalAt = recorder.signalTimes.get(workerA.containerId)
        assert.ok(signalAt !== undefined)
        const exitedAt = Date.now()
        assert.ok(exitedAt - signalAt < 13_000, `old worker drained in ${exitedAt - signalAt} ms`)
        assert.notEqual(
          docker(["inspect", "--format", "{{.State.Status}}", workerA.containerId], {
            allowFailure: true,
          }).status,
          0,
          "the retired old worker container must be removed after the retired state"
        )

        await submitter
        const bState = JSON.parse(
          docker(["inspect", "--format", "{{json .State}}", newInstance]).stdout
        ) as { Running: boolean; ExitCode: number; OOMKilled: boolean }
        if (!bState.Running) {
          const logs = docker(["logs", newInstance], { allowFailure: true })
          throw new Error(
            `new worker exited early: ${JSON.stringify(bState)} ${logs.stderr}${logs.stdout}`
          )
        }
        try {
          await waitNotifications(postgres, messageIds)
        } catch (error) {
          const stateNow = docker(["inspect", "--format", "{{json .State}}", newInstance], {
            allowFailure: true,
          })
          const logs = docker(["logs", newInstance], { allowFailure: true })
          throw new Error(
            `${error instanceof Error ? error.message : String(error)} state=${stateNow.stdout}${stateNow.stderr} logs=${logs.stdout}${logs.stderr}`,
            { cause: error }
          )
        }
        const stateAfter = await store.readService("worker")
        assert.equal(stateAfter.slots.a.state, "retired")
        assert.equal(stateAfter.slots.b.state, "active")
        assert.equal(stateAfter.slots.b.containerId, newInstance)
      } finally {
        await lock?.release()
        await recorder.cleanup()
        api.stop()
        rmSync(stateDirectory, { recursive: true, force: true })
      }
    })

    it("rolls back while the old worker is draining by starting a new container with the previous digest and distinct ID/generation, never reactivating or signalling the old one again, with continuous job flow", async () => {
      const api = await startApiContainer(postgres)
      const recorder = createWorkerRuntime(postgres)
      const stateDirectory = mkdtempSync(join(tmpdir(), "portfolio-p3o-worker-rollback-"))
      const store = new StateStore({ directory: stateDirectory })
      const orchestrator = new WorkerOrchestrator({
        store,
        runtime: recorder.runtime,
        timing: { startupTimeoutMs: 30_000, drainTimeoutMs: 800 },
        pollIntervalMs: 100,
      })
      let lock: Awaited<ReturnType<typeof holdTable>> | undefined
      try {
        const workerA = await recorder.runtime.start({
          slot: "a",
          digest: "sha256:previous",
          generation: 3,
        })
        assert.equal(await recorder.runtime.waitReady(workerA, 40_000), true)
        await setupWorkerState(store, workerA)

        lock = await holdTable(postgres, "app.contact_notification")
        const messageIds: string[] = [await submitContact(api.socketPath, "198.51.100.202")]
        await waitFor(
          () =>
            postgres.psql(
              `select state::text from pgboss.job where name = 'contact.notify' and data->>'messageId' = '${messageIds[0]}'`
            ) === "active"
              ? true
              : undefined,
          10_000,
          "old worker claimed notify job before deadline"
        )

        const submitter = (async () => {
          for (let index = 0; index < 3; index++) {
            messageIds.push(await submitContact(api.socketPath, uniqueIp(index + 20)))
            await sleep(80)
          }
        })()

        const promoted = orchestrator.promote("sha256:next")
        await waitFor(
          () => (recorder.signals.length === 1 ? true : undefined),
          30_000,
          "old worker signaled during promotion"
        )
        const promotionResult = await promoted
        assert.equal(promotionResult.retired, false)
        assert.deepEqual(promotionResult.drainingSlots, ["a"])
        assert.equal(recorder.signals.length, 1)
        const stateDraining = await store.readService("worker")
        assert.equal(stateDraining.slots.a.state, "draining")
        assert.equal(stateDraining.slots.b.state, "active")
        const workerBId = stateDraining.slots.b.containerId
        assert.ok(workerBId)
        assert.notEqual(workerBId, workerA.containerId)
        await assert.rejects(
          () => orchestrator.promote("sha256:third"),
          (error: unknown) =>
            error instanceof OrchestratorError && error.code === "promotion_blocked_by_draining"
        )

        const rollback = orchestrator.rollback()
        await waitFor(
          () => (recorder.signals.length === 2 ? true : undefined),
          30_000,
          "rollback signals current active worker B after new C ready"
        )
        const signaledInstances = [...recorder.signals]
        assert.equal(signaledInstances[0]?.containerId, workerA.containerId)
        assert.equal(signaledInstances[1]?.containerId, workerBId)
        await lock.release()
        const rolled = await rollback
        assert.equal(rolled.activeSlot, "a")
        assert.equal(rolled.digest, "sha256:previous")
        assert.equal(rolled.generation, 5)
        const stateAfterRollback = await store.readService("worker")
        const newC = stateAfterRollback.slots.a
        assert.equal(newC.state, "active")
        assert.equal(newC.digest, "sha256:previous")
        assert.equal(newC.generation, 5)
        assert.notEqual(newC.containerId, workerA.containerId)
        assert.notEqual(newC.containerId, workerBId)

        // Old A stays in the draining history and is never signalled again; B is not A either.
        assert.equal(
          recorder.signals.filter((entry) => entry.containerId === workerA.containerId).length,
          1
        )
        assert.equal(recorder.signals.filter((entry) => entry.containerId === workerBId).length, 1)

        // Wait for both old processes to finish their drains (or be removed already when the
        // rollback's wait observed the exit).
        await waitFor(
          () => {
            const oldA = docker(["inspect", "--format", "{{.State.Status}}", workerA.containerId], {
              allowFailure: true,
            })
            const oldB = docker(["inspect", "--format", "{{.State.Status}}", workerBId], {
              allowFailure: true,
            })
            const finished = (result: { status: number | null; stdout: string }) =>
              result.status !== 0 || result.stdout.trim() === "exited"
            return finished(oldA) && finished(oldB) ? true : undefined
          },
          20_000,
          "old workers exit"
        )
        const oldWorkersExitedAt = Date.now()
        const signalAt = recorder.signalTimes.get(workerA.containerId)
        assert.ok(signalAt !== undefined)
        assert.ok(
          oldWorkersExitedAt - signalAt < 13_000,
          `worker A exit after SIGTERM took ${oldWorkersExitedAt - signalAt} ms`
        )
        const retired = await orchestrator.retire()
        assert.equal(retired.retired, true)
        assert.deepEqual(retired.drainingSlots, [])
        for (const oldId of [workerA.containerId, workerBId]) {
          assert.notEqual(
            docker(["inspect", "--format", "{{.State.Status}}", oldId], { allowFailure: true })
              .status,
            0,
            "retired old worker container must be removed"
          )
        }
        const finalState = await store.readService("worker")
        assert.equal(finalState.slots.a.state, "active")
        assert.equal(finalState.slots.a.containerId, newC.containerId)
        assert.equal(finalState.slots.a.drainingProcesses, undefined)
        assert.equal(finalState.slots.b.state, "retired")

        await submitter
        await waitNotifications(postgres, messageIds)
      } finally {
        await lock?.release()
        await recorder.cleanup()
        api.stop()
        rmSync(stateDirectory, { recursive: true, force: true })
      }
    })

    it("refuses to signal the old worker when the new worker readiness fails and keeps processing jobs on the old active worker", async () => {
      const api = await startApiContainer(postgres)
      const recorder = createWorkerRuntime(postgres)
      const stateDirectory = mkdtempSync(join(tmpdir(), "portfolio-p3o-worker-ready-fail-"))
      const store = new StateStore({ directory: stateDirectory })
      const orchestrator = new WorkerOrchestrator({
        store,
        runtime: recorder.runtime,
        timing: { startupTimeoutMs: 8_000, drainTimeoutMs: 20_000 },
        pollIntervalMs: 100,
      })
      try {
        const workerA = await recorder.runtime.start({
          slot: "a",
          digest: "sha256:previous",
          generation: 3,
        })
        assert.equal(await recorder.runtime.waitReady(workerA, 40_000), true)
        await setupWorkerState(store, workerA)

        recorder.failNextStart()
        const beforeContainers = new Set(recorder.raw.containers)
        await assert.rejects(
          () => orchestrator.promote("sha256:next"),
          (error: unknown) => {
            assert.ok(error instanceof OrchestratorError)
            assert.equal(error.code, "deployment_failed")
            assert.equal(error.details["stage"], "readiness")
            const text = error.message
            assert.match(text, /container=portfolio-p3o-.*status=.*exit=/)
            assert.equal(
              text.includes("wrong-password"),
              false,
              "diagnostics must not leak secrets"
            )
            assert.equal(text.includes(postgres.workerPassword), false)
            return true
          }
        )
        assert.equal(recorder.signals.length, 0, "no SIGTERM after failed readiness")
        const created = recorder.raw.containers.filter(
          (container) => !beforeContainers.has(container)
        )
        assert.equal(created.length, 1)
        const failedContainer = created[0]
        assert.ok(failedContainer)
        assert.equal(
          docker(["inspect", "--format", "{{.State.Status}}", failedContainer], {
            allowFailure: true,
          }).status !== 0,
          true,
          "failed new worker container must be discarded"
        )
        const state = await store.readService("worker")
        assert.equal(state.slots.a.state, "active")
        assert.equal(state.slots.b.state, "retired")

        const messageId = await submitContact(api.socketPath, "198.51.100.203")
        await waitNotifications(postgres, [messageId])
        const oldInspect = JSON.parse(
          docker(["inspect", "--format", "{{json .State}}", workerA.containerId]).stdout
        ) as { Running: boolean }
        assert.equal(oldInspect.Running, true)
      } finally {
        await recorder.cleanup()
        api.stop()
        rmSync(stateDirectory, { recursive: true, force: true })
      }
    })

    it("promotes and rolls back with an exited active worker, leaving exactly one registered active worker and no SIGTERM", async () => {
      const api = await startApiContainer(postgres)
      const recorder = createWorkerRuntime(postgres)
      const stateDirectory = mkdtempSync(join(tmpdir(), "portfolio-p3o-worker-exited-"))
      const store = new StateStore({ directory: stateDirectory })
      const orchestrator = new WorkerOrchestrator({
        store,
        runtime: recorder.runtime,
        timing: { startupTimeoutMs: 30_000, drainTimeoutMs: 20_000 },
        pollIntervalMs: 100,
      })
      try {
        const workerA = await recorder.runtime.start({
          slot: "a",
          digest: "sha256:previous",
          generation: 3,
        })
        assert.equal(await recorder.runtime.waitReady(workerA, 40_000), true)
        await setupWorkerState(store, workerA)
        docker(["kill", "--signal", "SIGKILL", workerA.containerId])
        await waitFor(
          () =>
            docker(["inspect", "--format", "{{.State.Status}}", workerA.containerId], {
              allowFailure: true,
            }).stdout.trim() === "exited"
              ? true
              : undefined,
          10_000,
          "old worker exited"
        )
        const promoted = await orchestrator.promote("sha256:next")
        assert.equal(promoted.activeSlot, "b")
        assert.equal(promoted.retired, true)
        assert.equal(recorder.signals.length, 0, "no SIGTERM to an exited old worker")
        const stateAfterPromotion = await store.readService("worker")
        assert.equal(stateAfterPromotion.slots.b.state, "active")
        assert.equal(stateAfterPromotion.slots.a.state, "retired")
        const workerBId = stateAfterPromotion.slots.b.containerId
        assert.ok(workerBId)
        const runningAfterPromotion = recorder.raw.containers.filter(
          (container) =>
            docker(["inspect", "--format", "{{.State.Running}}", container], {
              allowFailure: true,
            }).stdout.trim() === "true"
        )
        assert.deepEqual(runningAfterPromotion, [workerBId])

        docker(["kill", "--signal", "SIGKILL", workerBId])
        await waitFor(
          () =>
            docker(["inspect", "--format", "{{.State.Status}}", workerBId], {
              allowFailure: true,
            }).stdout.trim() === "exited"
              ? true
              : undefined,
          10_000,
          "active worker B exited"
        )
        const rolled = await orchestrator.rollback()
        assert.equal(rolled.activeSlot, "a")
        assert.equal(rolled.retired, true)
        assert.equal(rolled.digest, "sha256:previous")
        assert.equal(rolled.generation, 5)
        assert.equal(recorder.signals.length, 0, "no SIGTERM to an exited active worker")
        const finalState = await store.readService("worker")
        assert.equal(finalState.slots.a.state, "active")
        assert.equal(finalState.slots.b.state, "retired")
        const runningAfterRollback = recorder.raw.containers.filter(
          (container) =>
            docker(["inspect", "--format", "{{.State.Running}}", container], {
              allowFailure: true,
            }).stdout.trim() === "true"
        )
        assert.deepEqual(runningAfterRollback, [finalState.slots.a.containerId])
        assert.notEqual(
          docker(["inspect", "--format", "{{.State.Status}}", workerA.containerId], {
            allowFailure: true,
          }).status,
          0,
          "old exited container should be removed"
        )
      } finally {
        await recorder.cleanup()
        api.stop()
        rmSync(stateDirectory, { recursive: true, force: true })
      }
    })

    it("fails API readiness with redacted diagnostics and cleans its container and temporary directory", async () => {
      const parent = mkdtempSync(join(tmpdir(), "portfolio-p3o-api-fail-"))
      const socketRoot = join(parent, "sockets")
      let error: unknown
      try {
        error = await startApiContainer(postgres, {
          socketRoot,
          envOverrides: { API_SOCKET_PATH: "/tmp/not-allowed.sock" },
        }).then(
          () => undefined,
          (caught: unknown) => caught
        )
        assert.ok(error instanceof Error)
        const message = error.message
        assert.match(message, /container=portfolio-p3o-.*status=exited exit=1/)
        assert.match(message, /logs=|API_SOCKET_PATH/)
        for (const secret of [
          "better-auth-secret-with-more-than-32-characters",
          "operation-hash-secret-with-more-than-32-characters",
          "rate-limit-secret-with-more-than-32-characters",
          "github-secret",
          postgres.apiPassword,
        ]) {
          assert.equal(message.includes(secret), false, `diagnostics leaked ${secret}`)
        }
        const container = /container=(\S+)/.exec(message)?.[1]
        assert.ok(container)
        assert.notEqual(
          docker(["inspect", "--format", "{{.State.Status}}", container], {
            allowFailure: true,
          }).status,
          0,
          "failed API container must be removed"
        )
        assert.equal(existsSync(socketRoot), false, "temporary socket directory must be removed")
      } finally {
        rmSync(parent, { recursive: true, force: true })
      }
    })

    it("refuses a worker promotion while an orphan container already holds the target slot", async () => {
      const recorder = createWorkerRuntime(postgres)
      const stateDirectory = mkdtempSync(join(tmpdir(), "portfolio-p3o-worker-orphan-"))
      const store = new StateStore({ directory: stateDirectory })
      const orchestrator = new WorkerOrchestrator({
        store,
        runtime: recorder.runtime,
        timing: { startupTimeoutMs: 5_000, drainTimeoutMs: 5_000 },
        pollIntervalMs: 100,
      })
      try {
        const workerA = await recorder.runtime.start({
          slot: "a",
          digest: "sha256:previous",
          generation: 3,
        })
        await setupWorkerState(store, workerA)
        const orphan = await recorder.raw.start({
          slot: "b",
          digest: "sha256:orphan",
          generation: 4,
        })
        const containersBefore = [...recorder.raw.containers]
        await assert.rejects(
          () => orchestrator.promote("sha256:next"),
          (error: unknown) =>
            error instanceof OrchestratorError && error.code === "orphan_slot_container"
        )
        assert.deepEqual(recorder.raw.containers, containersBefore, "no second target is created")
        assert.equal(recorder.signals.length, 0)
        assert.equal(await recorder.raw.isAlive(orphan), true)
        const state = await store.readService("worker")
        assert.equal(state.slots.a.state, "active")
        assert.equal(state.slots.b.state, "retired")
      } finally {
        await recorder.cleanup()
        rmSync(stateDirectory, { recursive: true, force: true })
      }
    })

    it("removes the container when docker run fails after creating it", async () => {
      const testLabel = uniqueContainerName("test", "runfail")
      const runtime = new DockerWorkerRuntime({
        environmentId: "integration",
        context: dockerContext(),
        runSpec: (input) => {
          const base = workerRunSpec({
            postgres,
            containerName: input.containerName,
            slot: input.slot,
            digest: input.digest,
            generation: input.generation,
          })
          return {
            ...base,
            labels: {
              ...base.labels,
              "io.portfolio.p3o.test": testLabel,
            },
            entrypoint: "/definitely-missing-worker-entrypoint",
          }
        },
        pollIntervalMs: 100,
      })
      const filterArgs = ["ps", "-aq", "--filter", `label=io.portfolio.p3o.test=${testLabel}`]
      const filterBefore = docker(filterArgs).stdout.trim()
      assert.equal(filterBefore, "")
      const error = await runtime.start({ slot: "b", digest: "sha256:next", generation: 4 }).then(
        () => undefined,
        (caught: unknown) => caught
      )
      assert.ok(error instanceof Error)
      assert.equal(error.message.includes(postgres.workerPassword), false)
      const filterAfter = docker(filterArgs).stdout.trim()
      assert.equal(filterAfter, "", "failed start must not leave a container with secrets")
    })
  }
)
