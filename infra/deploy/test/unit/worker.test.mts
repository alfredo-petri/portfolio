import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"

import { OrchestratorError, StateStore } from "../../state.mts"
import { WorkerOrchestrator } from "../../worker.mts"
import { fakeWorkerRuntime } from "../helpers/fakes.mts"

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const fixture = (clock?: { now: () => Date }) => {
  const directory = mkdtempSync(join(tmpdir(), "portfolio-deploy-worker-"))
  directories.push(directory)
  const store = new StateStore({ directory, ...(clock ? { clock } : {}) })
  const initialize = async (activeSlot: "a" | "b" = "a") => {
    await store.ensureService("worker", {
      activeSlot,
      activeDigest: "sha256:previous",
      activeContainerId: `worker-${activeSlot}-live`,
      otherDigest: "sha256:previous-detached",
      otherContainerId: `worker-${activeSlot === "a" ? "b" : "a"}-old`,
      generation: 3,
    })
  }
  return { store, initialize }
}

const expectStage = (stage: string) => (error: unknown) =>
  error instanceof OrchestratorError &&
  error.code === "deployment_failed" &&
  error.details["stage"] === stage

describe("worker promotion/rollback protocol (T43)", () => {
  it("waits for the new worker readiness before SIGTERM on the old and states active/draining/retired per slot", async () => {
    const f = fixture()
    await f.initialize("a")
    const fake = fakeWorkerRuntime()
    const orchestrator = new WorkerOrchestrator({
      store: f.store,
      runtime: fake.runtime,
      timing: { startupTimeoutMs: 100, drainTimeoutMs: 100 },
      pollIntervalMs: 5,
    })
    const result = await orchestrator.promote("sha256:next")
    assert.equal(result.activeSlot, "b")
    assert.equal(result.retired, true)
    assert.equal(result.generation, 4)
    assert.deepEqual(
      fake.started.map((entry) => [entry.slot, entry.digest, entry.generation]),
      [["b", "sha256:next", 4]]
    )
    const readyIndex = fake.calls.findIndex((call) => call.action === "ready")
    const signalIndex = fake.calls.findIndex((call) => call.action === "signal")
    assert.ok(readyIndex >= 0 && signalIndex >= 0 && readyIndex < signalIndex)
    assert.deepEqual(
      fake.signals.map((entry) => entry.containerId),
      ["worker-a-live"]
    )
    const state = await f.store.readService("worker")
    assert.equal(state.slots.b.state, "active")
    assert.equal(state.slots.b.digest, "sha256:next")
    assert.equal(state.slots.b.generation, 4)
    assert.equal(state.slots.a.state, "retired")
    assert.equal(state.slots.a.containerId, "worker-a-live")
  })

  it("does not signal the old worker when the new worker is not ready and discards only the new one", async () => {
    const f = fixture()
    await f.initialize("a")
    const fake = fakeWorkerRuntime({ ready: false })
    const orchestrator = new WorkerOrchestrator({
      store: f.store,
      runtime: fake.runtime,
      timing: { startupTimeoutMs: 50, drainTimeoutMs: 50 },
      pollIntervalMs: 5,
    })
    await assert.rejects(() => orchestrator.promote("sha256:next"), expectStage("readiness"))
    assert.deepEqual(fake.signals, [])
    assert.equal(fake.discarded.length, 1)
    const discarded = fake.discarded[0]
    assert.ok(discarded)
    assert.equal(discarded.slot, "b")
    const state = await f.store.readService("worker")
    assert.equal(state.slots.a.state, "active")
    assert.equal(state.slots.b.state, "retired")
  })

  it("keeps the old worker draining without a second SIGTERM after the shutdown deadline, refuses a promotion, and retires it once it exits", async () => {
    let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
    const f = fixture({ now: () => new Date(nowMs) })
    await f.initialize("a")
    const fake = fakeWorkerRuntime()
    fake.keepAlive("worker-a-live")
    const logs: Record<string, unknown>[] = []
    const orchestrator = new WorkerOrchestrator({
      store: f.store,
      runtime: fake.runtime,
      timing: { startupTimeoutMs: 100, drainTimeoutMs: 100 },
      pollIntervalMs: 5,
      onLog: (entry) => logs.push(entry),
    })
    const result = await orchestrator.promote("sha256:next")
    assert.equal(result.activeSlot, "b")
    assert.equal(result.retired, false)
    assert.deepEqual(result.drainingSlots, ["a"])
    assert.equal(fake.signals.length, 1, "old worker must receive SIGTERM exactly once")
    const state = await f.store.readService("worker")
    assert.equal(state.slots.b.state, "active")
    assert.equal(state.slots.a.state, "draining")
    assert.equal(state.slots.a.retireAttempts, 1)

    await assert.rejects(
      () => orchestrator.promote("sha256:third"),
      (error: unknown) =>
        error instanceof OrchestratorError && error.code === "promotion_blocked_by_draining"
    )

    nowMs = Date.parse("2026-12-24T12:10:00.000Z")
    let retry = await orchestrator.retire()
    assert.equal(retry.retired, false)
    assert.equal(fake.signals.length, 1, "retry must never signal the draining worker again")

    fake.release("worker-a-live")
    retry = await orchestrator.retire()
    assert.equal(retry.retired, true)
    const finalState = await f.store.readService("worker")
    assert.equal(finalState.slots.a.state, "retired")
    assert.equal(finalState.slots.b.state, "active")
    assert.ok(logs.some((entry) => entry["event"] === "deploy.worker.retire-deferred"))
  })

  it("rolls back while the previous worker is draining by starting a new container with the previous digest and never reactivating or signalling the old one", async () => {
    const f = fixture()
    await f.initialize("a")
    const fake = fakeWorkerRuntime()
    fake.keepAlive("worker-a-live")
    const orchestrator = new WorkerOrchestrator({
      store: f.store,
      runtime: fake.runtime,
      timing: { startupTimeoutMs: 100, drainTimeoutMs: 100 },
      pollIntervalMs: 5,
    })
    const promoted = await orchestrator.promote("sha256:next")
    assert.equal(promoted.drainingSlots[0], "a")
    const oldId = "worker-a-live"

    const rolled = await orchestrator.rollback()
    assert.equal(rolled.activeSlot, "a")
    assert.equal(rolled.generation, 5)
    assert.equal(rolled.digest, "sha256:previous")
    const startedDuringRollback = fake.started.at(-1)
    assert.ok(startedDuringRollback)
    assert.equal(startedDuringRollback.slot, "a")
    assert.equal(startedDuringRollback.digest, "sha256:previous")
    assert.equal(startedDuringRollback.generation, 5)
    assert.notEqual(startedDuringRollback.containerId, oldId)
    assert.equal(
      fake.signals.filter((entry) => entry.containerId === oldId).length,
      1,
      "the old draining worker is never signalled again or reactivated"
    )
    assert.deepEqual(
      fake.signals.map((entry) => entry.containerId),
      [oldId, "worker-b-g4-fake"]
    )
    // Old A is still alive and attached to the active slot history; B exited and retired.
    let state = await f.store.readService("worker")
    assert.equal(state.slots.a.state, "active")
    assert.equal(state.slots.a.containerId, startedDuringRollback.containerId)
    assert.equal(state.slots.a.generation, 5)
    assert.equal(state.slots.a.drainingProcesses?.length, 1)
    assert.equal(state.slots.a.drainingProcesses?.[0]?.containerId, oldId)
    assert.equal(state.slots.b.state, "retired")

    await assert.rejects(
      () => orchestrator.promote("sha256:third"),
      (error: unknown) =>
        error instanceof OrchestratorError && error.code === "promotion_blocked_by_draining"
    )

    fake.release(oldId)
    const retried = await orchestrator.retire()
    assert.equal(retried.retired, true)
    state = await f.store.readService("worker")
    assert.equal(state.slots.a.state, "active")
    assert.equal(state.slots.a.drainingProcesses, undefined)
    assert.equal(fake.signals.filter((entry) => entry.containerId === oldId).length, 1)
  })

  it("keeps the old state when rollback readiness fails: no signal to either worker and only the new container is discarded", async () => {
    const f = fixture()
    await f.initialize("a")
    const fake = fakeWorkerRuntime()
    fake.keepAlive("worker-a-live")
    const orchestrator = new WorkerOrchestrator({
      store: f.store,
      runtime: fake.runtime,
      timing: { startupTimeoutMs: 100, drainTimeoutMs: 100 },
      pollIntervalMs: 5,
    })
    await orchestrator.promote("sha256:next")
    fake.flags.ready = false
    await assert.rejects(() => orchestrator.rollback(), expectStage("readiness"))
    assert.equal(fake.signals.length, 1)
    assert.equal(fake.discarded.length, 1)
    const state = await f.store.readService("worker")
    assert.equal(state.slots.a.state, "draining")
    assert.equal(state.slots.b.state, "active")
  })
})
