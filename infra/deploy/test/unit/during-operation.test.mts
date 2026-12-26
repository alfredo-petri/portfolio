import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, it } from "node:test"

import { OrchestratorError, StateStore, type EdgeService, type Slot } from "../../state.mts"
import { WorkerOrchestrator } from "../../worker.mts"
import { fakeWorkerRuntime } from "../helpers/fakes.mts"
import {
  cloneModelFixture,
  crash,
  createModelFixture,
  type ModelFixture,
} from "../helpers/model-fixture.mts"
import type { ContainerHealth, NginxModel } from "../helpers/nginx-model.mts"

// Something that was checked and then used may have changed in between. Each operation is repeated
// once for every call that it makes to Docker, to Nginx or to the state, and a container changes
// health right before that call. At the end, either the service is served or the operation said that
// it is not, and nothing that a probe had already shown may lead to a reload or to a signal.

type Edge = ReturnType<ModelFixture["build"]>
type Outcome = { readonly unavailable?: readonly { readonly service: string }[] }
type Call = { readonly name: string; readonly id?: string | undefined }

// Calls `before` ahead of every call that the orchestrator makes to the outside.
const observed = <T extends object>(target: T, before: (call: Call) => void): T =>
  Object.fromEntries(
    Object.entries(target).map(([name, method]) => [
      name,
      async (...args: unknown[]) => {
        const [first] = args as [{ readonly containerId?: string } | undefined]
        before({ name, id: first?.containerId })
        return (method as (...input: unknown[]) => Promise<unknown>)(...args)
      },
    ])
  ) as T

const containerIn = (model: NginxModel, service: EdgeService, slot: Slot) =>
  model
    .containersOf(service)
    .find(({ containerId, alive }) => alive && containerId.startsWith(`${service}-${slot}-`))
    ?.containerId

type Scenario = {
  readonly name: string
  // The service whose containers change, which is not always the one of the operation.
  readonly service: EdgeService
  readonly prepare: (f: ModelFixture) => Promise<void>
  readonly run: (edge: Edge) => Promise<Outcome>
  // The operation is of another service. A neighbour that stopped before the operation looked at it
  // is not its business.
  readonly neighbour?: true
}

const failAfterReload = async (f: ModelFixture) => {
  let reloads = 0
  const reload = async () =>
    ++reloads === 1 ? f.model.controller.reload() : { ok: false, output: "injected" }
  const edge = f.build(
    (stage) => {
      if (stage === "after-generation") throw new Error("injected")
    },
    { runtime: f.model.runtime, controller: { ...f.model.controller, reload } }
  )
  await assert.rejects(() => edge.promote("api", "sha256:next"))
  assert.equal(f.model.routedTo("api"), "b")
}

const draining = async (f: ModelFixture) => {
  f.model.keepStreams = true
  assert.equal((await f.build().promote("api", "sha256:next")).retired, false)
  f.model.keepStreams = false
  f.model.finishStreams()
}

const SCENARIOS: readonly Scenario[] = [
  {
    name: "promote()",
    service: "api",
    prepare: async () => {},
    run: (edge) => edge.promote("api", "sha256:new"),
  },
  {
    name: "rollback() to a draining slot",
    service: "api",
    prepare: draining,
    run: (edge) => edge.rollback("api"),
  },
  {
    name: "rollback() to a retired slot",
    service: "api",
    prepare: async (f) => {
      assert.equal((await f.build().promote("api", "sha256:next")).retired, true)
    },
    run: (edge) => edge.rollback("api"),
  },
  {
    name: "retire()",
    service: "api",
    prepare: draining,
    run: (edge) => edge.retire("api"),
  },
  {
    name: "retire() that needs a new proof",
    service: "api",
    prepare: async (f) => {
      await draining(f)
      const { a } = await f.api()
      await f.store.saveSlot({ ...a, retirementBlockedAt: "2026-12-25T00:00:00.000Z" })
    },
    run: (edge) => edge.retire("api"),
  },
  {
    name: "recover() of a promotion that was undone in vain",
    service: "api",
    prepare: failAfterReload,
    run: (edge) => edge.recover(),
  },
  {
    name: "recover() of an interrupted promotion",
    service: "api",
    prepare: (f) => crash(f, { operation: "promote", stage: "after-generation" }),
    run: (edge) => edge.recover(),
  },
  {
    name: "promote() of a neighbour while the target of an undone promotion is on the air",
    service: "api",
    prepare: failAfterReload,
    run: (edge) => edge.promote("web", "sha256:new"),
    neighbour: true,
  },
  {
    name: "promote() beside a coherent neighbour",
    service: "web",
    prepare: async () => {},
    run: (edge) => edge.promote("api", "sha256:new"),
    neighbour: true,
  },
  {
    name: "rollback() beside a coherent neighbour",
    service: "web",
    prepare: draining,
    run: (edge) => edge.rollback("api"),
    neighbour: true,
  },
  {
    name: "retire() beside a coherent neighbour",
    service: "web",
    prepare: draining,
    run: (edge) => edge.retire("api"),
    neighbour: true,
  },
]

// Follows the guide from whatever the operation left, up to a new version in service.
const finish = async (f: ModelFixture, model: NginxModel, service: EdgeService) => {
  const edge = f.build(undefined, model)
  for (let attempt = 0; ; attempt++) {
    try {
      await edge.recover()
      break
    } catch (error) {
      assert.ok(error instanceof OrchestratorError && attempt < 3, String(error))
      model.setHealth(String(error.details["containerId"]), "stopped")
    }
  }
  assert.equal((await edge.retire(service)).retired, true)
  const promoted = await edge.promote(service, "sha256:fix")
  assert.deepEqual([promoted.retired, promoted.unavailable], [true, []])
  assert.equal(model.answers(service), true)
}

describe("edge: a slot that changes during the operation", { concurrency: 8 }, () => {
  for (const scenario of SCENARIOS) {
    const cleanups: (() => void)[] = []
    after(() => cleanups.forEach((cleanup) => cleanup()))
    let origin: Promise<ModelFixture> | undefined
    for (const victim of ["a", "b"] as const) {
      // Health of the other slot during the whole operation.
      for (const remaining of ["ready", "unready", "stopped"] as const) {
        it(`${scenario.name}: slot ${victim} changes, the other one is ${remaining}`, async (t) => {
          const { service } = scenario
          const source = await (origin ??= (async () => {
            const f = await createModelFixture((cleanup) => cleanups.push(cleanup))
            await scenario.prepare(f)
            return f
          })())
          const other = victim === "a" ? "b" : "a"

          const play = async (at: number, health: ContainerHealth) => {
            const f = cloneModelFixture((cleanup) => t.after(cleanup), source, {
              timing: { startupTimeoutMs: 15 },
            })
            const { model } = f
            const existing = containerIn(model, service, other)
            if (existing) model.setHealth(existing, remaining)
            const calls: Call[] = []
            let changed: string | undefined
            const known = (id: string) => {
              const probed = calls.findLastIndex(
                (call) => call.name === "waitReady" && call.id === id
              )
              return id !== changed || probed >= at - 1
            }
            const before = (call: Call) => {
              calls.push(call)
              if (calls.length === at) {
                changed = containerIn(model, service, victim)
                if (changed) model.setHealth(changed, health)
              }
              if (call.name !== "terminate" || !call.id?.startsWith(service)) return
              const rest = containerIn(model, service, call.id.includes("-a-") ? "b" : "a")
              if (model.healthOf(call.id) !== "ready" || !rest || !known(rest)) return
              assert.equal(model.healthOf(rest), "ready", `${call.id} was the only ready slot`)
            }
            f.failSaves((path) => {
              before({ name: `save ${path.split("/").at(-1) ?? ""}` })
              return false
            })
            const answeredBefore = model.answers(service)
            const edge = f.build(undefined, {
              runtime: observed(model.runtime, before),
              controller: observed(model.controller, before),
            })
            const outcome = await scenario.run(edge).then(
              (result) => ({ result, error: undefined }),
              (error: unknown) => {
                assert.ok(error instanceof OrchestratorError, String(error))
                return { result: undefined, error }
              }
            )
            f.failSaves(undefined)
            return { f, model, calls, outcome, changed, answeredBefore }
          }

          const { calls, outcome: undisturbed } = await play(0, "ready")
          const last = undisturbed.error
            ? calls.length - 1
            : calls.findLastIndex(
                ({ name, id }) => name === "waitReady" && id?.startsWith(`${service}-`)
              )
          // A neighbour that is down from the start and has no such container cannot change.
          if (scenario.neighbour && !containerIn(source.model, service, victim)) return
          assert.ok(last > 0)
          // The operation of another service first probes a neighbour that is where the include says
          // right before its first effect.
          const effect = calls.findIndex(({ name }) =>
            ["removeStopped", "testCandidate"].includes(name)
          )
          const first = scenario.neighbour ? Math.max(effect + 1, 2) : 1
          assert.deepEqual(
            calls.slice(last).filter(({ name }) => !["waitReady", "isAlive"].includes(name)),
            [],
            "the operation does nothing after its last probe"
          )
          for (let at = first; at <= last + 1; at++) {
            for (const health of ["stopped", "unready"] as const) {
              const run = await play(at, health)
              const { f, model, outcome, changed } = run
              const label = `${health} before call ${at} (${calls[at - 1]?.name}) after ${run.calls
                .map(({ name }) => name)
                .join(",")}`
              const said =
                outcome.error !== undefined ||
                outcome.result?.unavailable?.some((entry) => entry.service === service)
              assert.ok(model.answers(service) || said, `served or reported: ${label}`)
              // A change that was probed before the reload never costs the route.
              const reload = run.calls.findLastIndex(({ name }) => name === "reload")
              const probed = run.calls.findIndex(
                ({ name, id }, index) => index >= at - 1 && name === "waitReady" && id === changed
              )
              if (run.answeredBefore && changed && probed >= 0 && probed < reload) {
                assert.deepEqual(model.violations, [], label)
              }
              if (at % 5 === 0) await finish(f, f.reopen(), service)
            }
          }
        })
      }
    }
  }
})

describe("worker: a container that stops during the operation", () => {
  const OPERATIONS = {
    promote: (worker: WorkerOrchestrator) => worker.promote("sha256:new"),
    rollback: (worker: WorkerOrchestrator) => worker.rollback("sha256:new"),
    retire: (worker: WorkerOrchestrator) => worker.retire(),
  }
  for (const [name, operation] of Object.entries(OPERATIONS)) {
    for (const victim of ["a", "b"] as const) {
      it(`${name}: worker ${victim} stops before each call`, async (t) => {
        const play = async (at: number) => {
          const directory = mkdtempSync(join(tmpdir(), "portfolio-worker-during-"))
          t.after(() => rmSync(directory, { recursive: true, force: true }))
          const calls: Call[] = []
          const fake = fakeWorkerRuntime()
          const dead = new Set<string>()
          const running = () =>
            ["worker-a-live", ...fake.started.map(({ containerId }) => containerId)].filter(
              (id) => !dead.has(id) && !fake.signals.some(({ containerId }) => containerId === id)
            )
          let recording = false
          const before = (call: Call) => {
            if (!recording) return
            calls.push(call)
            if (calls.length === at) {
              const id = running().find((entry) => entry.startsWith(`worker-${victim}-`))
              if (id) {
                fake.release(id)
                dead.add(id)
              }
            }
            if (call.name !== "signalTerm" || call.id !== "worker-a-live") return
            const probed = calls.findLastIndex((entry) => entry.name === "waitReady")
            assert.ok(
              probed >= at - 1 && at > 0 ? running().some((id) => id !== call.id) : true,
              "the old worker was signalled after a probe had shown the new one down"
            )
          }
          const store = new StateStore({
            directory,
            beforeWrite: () => before({ name: "save" }),
          })
          await store.ensureService("worker", {
            activeSlot: "a",
            activeDigest: "sha256:previous",
            activeContainerId: "worker-a-live",
            generation: 3,
          })
          const alerts: string[] = []
          const worker = new WorkerOrchestrator({
            store,
            runtime: observed(fake.runtime, before),
            timing: { startupTimeoutMs: 20, drainTimeoutMs: 20 },
            pollIntervalMs: 2,
            onAlert: ({ kind }) => alerts.push(kind),
          })
          if (name === "retire") {
            fake.keepAlive("worker-a-live")
            assert.equal((await worker.promote("sha256:next")).retired, false)
          }
          // On a slow disk the preparation itself may reach the second limit.
          alerts.splice(0)
          recording = true
          const outcome = await operation(worker).then(
            (result) => ({ result, error: undefined }),
            (error: unknown) => ({ result: undefined, error })
          )
          return { calls, outcome, running, alerts }
        }
        const { calls } = await play(0)
        assert.equal(calls.at(-1)?.name, "waitReady", "the operation ends with a probe")
        for (let at = 1; at <= calls.length; at++) {
          const { outcome, running, alerts } = await play(at)
          const label = `before call ${at} (${calls[at - 1]?.name})`
          const reported = outcome.result?.unavailable.length === 1
          assert.ok(running().length > 0 || outcome.error !== undefined || reported, label)
          assert.equal(alerts.includes("service-unavailable"), reported || running().length === 0)
          if (outcome.result) assert.equal(outcome.result.alert, alerts.length > 0, label)
        }
      })
    }
  }
})
