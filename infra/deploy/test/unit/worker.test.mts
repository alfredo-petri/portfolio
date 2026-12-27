import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"

import { DEPLOYMENT_LOCKED, OrchestratorError, STATE_MISSING, StateStore } from "../../state.mts"
import { WorkerOrchestrator, type WorkerAlert } from "../../worker.mts"
import { fakeWorkerRuntime } from "../helpers/fakes.mts"

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const fixture = (clock?: { now: () => Date }) => {
  const directory = mkdtempSync(join(tmpdir(), "portfolio-deploy-worker-"))
  directories.push(directory)
  let writeHook: ((path: string) => void) | undefined
  let afterRenameHook: ((path: string) => void) | undefined
  const store = new StateStore({
    directory,
    ...(clock ? { clock } : {}),
    beforeWrite: (path) => writeHook?.(path),
    afterRename: (path) => afterRenameHook?.(path),
  })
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
  return {
    store,
    initialize,
    setWriteHook: (hook: ((path: string) => void) | undefined) => {
      writeHook = hook
    },
    setAfterRenameHook: (hook: ((path: string) => void) | undefined) => {
      afterRenameHook = hook
    },
  }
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

  it("keeps the outcome when a removal fails, and later promotions leave no old container behind", async () => {
    const f = fixture()
    await f.initialize("a")
    const fake = fakeWorkerRuntime()
    let failing = true
    const requests: { keep: readonly string[]; recorded: readonly string[] }[] = []
    const logs: Record<string, unknown>[] = []
    const orchestrator = new WorkerOrchestrator({
      store: f.store,
      runtime: {
        ...fake.runtime,
        removeStopped: async (input) => {
          requests.push(input)
          if (!failing) return fake.runtime.removeStopped(input)
          return {
            removed: [],
            failures: input.recorded.map((containerId) => ({ containerId, error: "daemon error" })),
          }
        },
      },
      timing: { startupTimeoutMs: 100, drainTimeoutMs: 100 },
      pollIntervalMs: 5,
      onLog: (entry) => logs.push(entry),
    })
    assert.equal((await orchestrator.promote("sha256:next")).retired, true)
    assert.ok(
      logs.some(
        (entry) =>
          entry["event"] === "deploy.worker.container-remove-failed" &&
          entry["container_id"] === "worker-a-live"
      )
    )
    // The next promotion overwrites the record that still named worker-a-live, so it is no longer
    // proven to be ours and stays reported.
    assert.equal((await orchestrator.promote("sha256:second")).retired, true)
    failing = false
    assert.equal((await orchestrator.promote("sha256:third")).retired, true)
    const state = await f.store.readService("worker")
    assert.equal(state.slots.b.containerId, "worker-b-g6-fake")
    assert.deepEqual([...fake.removed].sort(), ["worker-a-g5-fake", "worker-b-g4-fake"])
    assert.ok(logs.some((entry) => entry["event"] === "deploy.worker.container-unproven"))
    for (const { keep, recorded } of requests) {
      assert.equal(
        recorded.some((id) => keep.includes(id)),
        false
      )
    }
  })

  it("retries by recorded ID, before the record is replaced, a container that no label lists", async () => {
    const f = fixture()
    await f.initialize("a")
    const fake = fakeWorkerRuntime()
    const attempts: string[] = []
    const orchestrator = new WorkerOrchestrator({
      store: f.store,
      runtime: {
        ...fake.runtime,
        removeStopped: async ({ recorded }) => {
          const first = !attempts.includes("worker-a-live") && recorded.includes("worker-a-live")
          attempts.push(...recorded)
          return first
            ? { removed: [], failures: [{ containerId: "worker-a-live", error: "daemon error" }] }
            : {
                removed: recorded.map((containerId) => ({ containerId, diagnostic: "" })),
                failures: [],
              }
        },
      },
      timing: { startupTimeoutMs: 100, drainTimeoutMs: 100 },
      pollIntervalMs: 5,
    })
    await orchestrator.promote("sha256:next")
    assert.equal(attempts.filter((id) => id === "worker-a-live").length, 1)
    await orchestrator.promote("sha256:second")
    assert.equal(attempts.filter((id) => id === "worker-a-live").length, 3)
  })

  it("never removes a worker that is active, draining or in the draining history", async () => {
    const f = fixture()
    await f.initialize("a")
    const fake = fakeWorkerRuntime()
    fake.keepAlive("worker-a-live")
    const keeps: (readonly string[])[] = []
    const orchestrator = new WorkerOrchestrator({
      store: f.store,
      runtime: {
        ...fake.runtime,
        removeStopped: async (input) => {
          keeps.push(input.keep)
          return fake.runtime.removeStopped(input)
        },
      },
      timing: { startupTimeoutMs: 100, drainTimeoutMs: 100 },
      pollIntervalMs: 5,
    })
    await orchestrator.promote("sha256:next")
    await orchestrator.rollback()
    const state = await f.store.readService("worker")
    assert.equal(state.slots.a.drainingProcesses?.[0]?.containerId, "worker-a-live")
    assert.deepEqual([...(keeps.at(-1) ?? [])].sort(), ["worker-a-g5-fake", "worker-a-live"])
    assert.equal(fake.removed.includes("worker-a-live"), false)
  })

  it("gracefully stops the new worker when it is not ready and never signals the old one", async () => {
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
    assert.equal(fake.signals.length, 1, "the not-ready new worker must receive graceful SIGTERM")
    assert.equal(fake.signals[0]?.slot, "b")
    assert.equal(fake.signals[0]?.containerId, "worker-b-g4-fake")
    assert.equal(
      fake.signals.some((entry) => entry.containerId === "worker-a-live"),
      false,
      "the old active worker must never be signalled"
    )
    assert.ok(fake.removed.includes("worker-b-g4-fake"))
    assert.deepEqual(
      fake.calls
        .filter((call) => call.containerId === "worker-b-g4-fake" && call.action !== "ready")
        .map((call) => call.action),
      ["alive", "signal", "wait-exit", "remove"],
      "stopUnusedNew must signal, wait for exit, and only then remove"
    )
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

  it("keeps the old state when rollback readiness fails: the old draining worker is not signalled again and only the new container is stopped gracefully", async () => {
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
    assert.equal(
      fake.signals.filter((entry) => entry.containerId === "worker-a-live").length,
      1,
      "draining worker A was signalled once during the promotion and must not receive another"
    )
    assert.equal(
      fake.signals.filter((entry) => entry.slot === "a").length,
      2,
      "old A plus new rollback A target"
    )
    const failedTargetSignal = fake.signals.at(-1)
    assert.ok(failedTargetSignal)
    assert.equal(failedTargetSignal.slot, "a")
    assert.notEqual(failedTargetSignal.containerId, "worker-a-live")
    assert.ok(fake.removed.includes(failedTargetSignal.containerId))
    const state = await f.store.readService("worker")
    assert.equal(state.slots.a.state, "draining")
    assert.equal(state.slots.b.state, "active")
  })
})

describe("worker handoff robustness and history preservation (items 2 and 5)", () => {
  it("rejects the promotion and keeps the old active worker when both post-rename fsyncs fail on the state write", async () => {
    const f = fixture()
    await f.initialize("a")
    const fake = fakeWorkerRuntime()
    let renameCalls = 0
    f.setAfterRenameHook((path) => {
      // What is saved before the start is only the intent.
      if (fake.started.length > 0 && path.endsWith("worker-state.json") && ++renameCalls <= 2) {
        throw new Error("injected directory fsync failure")
      }
    })
    const orchestrator = new WorkerOrchestrator({
      store: f.store,
      runtime: fake.runtime,
      timing: { startupTimeoutMs: 100, drainTimeoutMs: 100 },
      pollIntervalMs: 5,
    })
    await assert.rejects(() => orchestrator.promote("sha256:next"), expectStage("state-save"))
    assert.equal(
      fake.signals.some((entry) => entry.containerId === "worker-a-live"),
      false,
      "the old active worker must stay untouched when the new state did not stay on disk"
    )
    assert.deepEqual(
      fake.calls
        .filter((call) => call.containerId === "worker-b-g4-fake" && call.action !== "ready")
        .map((call) => call.action),
      ["alive", "signal", "wait-exit", "remove"],
      "the unused new worker must be stopped in graceful order"
    )
    const state = await f.store.readService("worker")
    assert.equal(state.slots.a.state, "active")
    assert.equal(state.slots.b.state, "retired")
    assert.equal(state.slots.a.containerId, "worker-a-live")
  })

  it("refuses a worker promotion without persisted state and never invents a container ID", async () => {
    const f = fixture()
    const fake = fakeWorkerRuntime()
    const orchestrator = new WorkerOrchestrator({
      store: f.store,
      runtime: fake.runtime,
      timing: { startupTimeoutMs: 100, drainTimeoutMs: 100 },
      pollIntervalMs: 5,
    })
    await assert.rejects(
      () => orchestrator.promote("sha256:next"),
      (error: unknown) => error instanceof OrchestratorError && error.code === STATE_MISSING
    )
    assert.equal(fake.started.length, 0)
    assert.equal(fake.signals.length, 0)
  })

  it("promotion and rollback with an exited/nonexistent active worker complete with one registered active worker and no SIGTERM", async () => {
    const f = fixture()
    await f.initialize("a")
    const fake = fakeWorkerRuntime()
    fake.release("worker-a-live")
    const orchestrator = new WorkerOrchestrator({
      store: f.store,
      runtime: fake.runtime,
      timing: { startupTimeoutMs: 100, drainTimeoutMs: 100 },
      pollIntervalMs: 5,
    })
    const promoted = await orchestrator.promote("sha256:next")
    assert.equal(promoted.activeSlot, "b")
    assert.equal(promoted.retired, true)
    assert.deepEqual(fake.signals, [])
    assert.equal(fake.removed.includes("worker-a-live"), true)
    const stateAfterPromotion = await f.store.readService("worker")
    assert.equal(stateAfterPromotion.slots.b.state, "active")
    assert.equal(stateAfterPromotion.slots.a.state, "retired")

    // The active worker B also disappears before rollback; rollback starts a fresh previous-digest
    // container without inventing or signalling a missing process.
    fake.release("worker-b-g4-fake")
    const rolled = await orchestrator.rollback()
    assert.equal(rolled.activeSlot, "a")
    assert.equal(rolled.generation, 5)
    assert.equal(rolled.digest, "sha256:previous")
    assert.equal(fake.signals.length, 0)
    assert.equal(fake.removed.includes("worker-b-g4-fake"), true)
    const state = await f.store.readService("worker")
    assert.equal(state.slots.a.state, "active")
    assert.equal(state.slots.a.containerId, "worker-a-g5-fake")
    assert.equal(state.slots.b.state, "retired")
    assert.equal([state.slots.a, state.slots.b].filter((slot) => slot.state === "active").length, 1)
  })

  it("stops the newly ready worker cleanly and keeps old active when state persistence fails, then retries without a second SIGTERM", async () => {
    const f = fixture()
    await f.initialize("a")
    const fake = fakeWorkerRuntime()
    let fail = true
    f.setWriteHook((path) => {
      if (fail && fake.started.length > 0 && path.endsWith("worker-state.json"))
        throw new Error("ENOSPC")
    })
    const orchestrator = new WorkerOrchestrator({
      store: f.store,
      runtime: fake.runtime,
      timing: { startupTimeoutMs: 100, drainTimeoutMs: 100 },
      pollIntervalMs: 5,
    })
    await assert.rejects(() => orchestrator.promote("sha256:next"), expectStage("state-save"))
    const newId = "worker-b-g4-fake"
    assert.equal(fake.started.length, 1)
    assert.ok(fake.removed.includes(newId))
    assert.equal(
      fake.signals.some((entry) => entry.containerId === "worker-a-live"),
      false,
      "old worker must not receive SIGTERM when state persistence failed before signalling"
    )
    const state = await f.store.readService("worker")
    assert.equal(state.slots.a.state, "active")
    assert.equal(state.slots.b.state, "retired")
    fail = false
    const retried = await orchestrator.promote("sha256:next")
    assert.equal(retried.activeSlot, "b")
    assert.equal(fake.started.length, 2, "retry after cleanup creates exactly one replacement")
    assert.equal(
      fake.signals.filter((entry) => entry.containerId === "worker-a-live").length,
      1,
      "old worker receives SIGTERM only once on the successful retry"
    )
  })

  it("never removes the new worker without a confirmed exit, and reports its ID", async () => {
    for (const cause of ["unobservable", "still draining"] as const) {
      const f = fixture()
      await f.initialize("a")
      const fake = fakeWorkerRuntime()
      const newId = "worker-b-g4-fake"
      if (cause === "still draining") fake.keepAlive(newId)
      f.setWriteHook((path) => {
        if (fake.started.length > 0 && path.endsWith("worker-state.json")) throw new Error("ENOSPC")
      })
      const alerts: WorkerAlert[] = []
      const logs: Readonly<Record<string, unknown>>[] = []
      const orchestrator = new WorkerOrchestrator({
        store: f.store,
        runtime: {
          ...fake.runtime,
          waitExited: async (instance, timeoutMs) => {
            if (cause === "unobservable") fake.flags.observable = false
            return fake.runtime.waitExited(instance, timeoutMs)
          },
        },
        timing: { startupTimeoutMs: 50, drainTimeoutMs: 50 },
        pollIntervalMs: 5,
        onAlert: (alert) => alerts.push(alert),
        onLog: (entry) => logs.push(entry),
      })
      await assert.rejects(() => orchestrator.promote("sha256:next"), expectStage("state-save"))
      assert.deepEqual(
        fake.signals.map(({ containerId }) => containerId),
        [newId]
      )
      assert.deepEqual(fake.removed, [])
      assert.deepEqual(
        alerts.map(({ kind, containerId }) => [kind, containerId]),
        [
          ["failed-target-left-running", newId],
          // Docker answers nothing about the old worker either.
          ...(cause === "unobservable" ? [["service-unavailable", "worker-a-live"]] : []),
        ]
      )
      const log = logs.find((entry) => entry["event"] === "deploy.worker.unused-left-running")
      assert.equal(log?.["container_id"], newId)
    }
  })

  it("signals the old worker only while the new one is ready, and restores the state otherwise", async () => {
    const f = fixture()
    await f.initialize("a")
    const before = await f.store.readService("worker")
    const fake = fakeWorkerRuntime()
    f.setAfterRenameHook(() => {
      if (fake.started.length === 0) return
      f.setAfterRenameHook(undefined)
      fake.release("worker-b-g4-fake")
    })
    const alerts: WorkerAlert[] = []
    const orchestrator = new WorkerOrchestrator({
      store: f.store,
      runtime: fake.runtime,
      timing: { startupTimeoutMs: 50, drainTimeoutMs: 50 },
      pollIntervalMs: 5,
      onAlert: (alert) => alerts.push(alert),
    })
    await assert.rejects(() => orchestrator.promote("sha256:next"), expectStage("readiness"))
    assert.deepEqual(fake.signals, [])
    assert.deepEqual((await f.store.readService("worker")).slots, before.slots)
    assert.deepEqual(alerts, [], "the old worker never stopped working")
    assert.deepEqual((await orchestrator.promote("sha256:next")).unavailable, [])
  })

  it("alerts when the new worker stops after the old one was signalled, also in retire()", async () => {
    for (const old of ["exits", "keeps draining"] as const) {
      const f = fixture()
      await f.initialize("a")
      const fake = fakeWorkerRuntime()
      if (old === "keeps draining") fake.keepAlive("worker-a-live")
      const alerts: WorkerAlert[] = []
      const orchestrator = new WorkerOrchestrator({
        store: f.store,
        runtime: {
          ...fake.runtime,
          signalTerm: async (instance) => {
            await fake.runtime.signalTerm(instance)
            fake.release("worker-b-g4-fake")
          },
        },
        timing: { startupTimeoutMs: 50, drainTimeoutMs: 50, alertAfterMs: 60_000 },
        pollIntervalMs: 5,
        onAlert: (alert) => alerts.push(alert),
      })
      const entry = {
        service: "worker",
        slot: "b",
        containerId: "worker-b-g4-fake",
        reason: "stopped",
      }
      const promoted = await orchestrator.promote("sha256:next")
      assert.deepEqual([promoted.alert, promoted.unavailable], [true, [entry]])
      assert.equal(promoted.retired, old === "exits")
      // An injected pause longer than the old 100 ms second limit must not raise it.
      await new Promise((resolve) => setTimeout(resolve, 150))
      const retired = await orchestrator.retire()
      assert.deepEqual([retired.alert, retired.unavailable], [true, [entry]])
      assert.deepEqual(
        alerts.map(({ kind }) => kind),
        ["service-unavailable", "service-unavailable"]
      )
      fake.release("worker-a-live")
      await orchestrator.retire()
      assert.deepEqual((await orchestrator.promote("sha256:fix")).unavailable, [])
    }
  })

  it("says that a worker which did not exit has its termination pending", async () => {
    const f = fixture()
    await f.initialize("a")
    const fake = fakeWorkerRuntime()
    fake.keepAlive("worker-a-live")
    const logs: Readonly<Record<string, unknown>>[] = []
    const orchestrator = new WorkerOrchestrator({
      store: f.store,
      runtime: fake.runtime,
      timing: { startupTimeoutMs: 50, drainTimeoutMs: 10 },
      pollIntervalMs: 5,
      onLog: (entry) => logs.push(entry),
    })
    const pending = () =>
      logs
        .splice(0)
        .filter((entry) => entry["event"] === "deploy.worker.retire-deferred")
        .map((entry) => [entry["reason"], entry["container_id"], entry["kind"]])
    await orchestrator.promote("sha256:next")
    assert.deepEqual(pending(), [["termination_pending", "worker-a-live", "slot"]])
    await orchestrator.retire()
    assert.deepEqual(pending(), [["termination_pending", "worker-a-live", "slot"]])
    // The slot is reused by the rollback, and the old process becomes part of its history.
    await orchestrator.rollback()
    pending()
    await orchestrator.retire()
    assert.deepEqual(pending(), [["termination_pending", "worker-a-live", "history"]])
  })

  it("keeps the new worker registered as active when signalling the old worker fails, without orphaning or a second signal", async () => {
    const f = fixture()
    await f.initialize("a")
    const fake = fakeWorkerRuntime({ signalFailureOnce: true })
    const orchestrator = new WorkerOrchestrator({
      store: f.store,
      runtime: fake.runtime,
      timing: { startupTimeoutMs: 100, drainTimeoutMs: 100 },
      pollIntervalMs: 5,
    })
    await assert.rejects(() => orchestrator.promote("sha256:next"), expectStage("shutdown"))
    assert.equal(fake.started.length, 1)
    assert.deepEqual(fake.removed, [], "the registered active new worker must not be removed")
    const state = await f.store.readService("worker")
    assert.equal(state.slots.b.state, "active")
    assert.equal(state.slots.a.state, "draining")
    assert.equal(typeof state.slots.a.terminationSentAt, "string")
    assert.equal(fake.signals.filter((entry) => entry.containerId === "worker-a-live").length, 1)
    await assert.rejects(
      () => orchestrator.promote("sha256:third"),
      (error: unknown) =>
        error instanceof OrchestratorError && error.code === "promotion_blocked_by_draining"
    )
    const retired = await orchestrator.retire()
    assert.equal(retired.retired, false)
    assert.equal(
      fake.signals.filter((entry) => entry.containerId === "worker-a-live").length,
      1,
      "retire/retry must not send a second SIGTERM"
    )
  })

  it("preserves still-live old processes in history after two rollbacks and refuses a new promotion", async () => {
    const f = fixture()
    await f.initialize("a")
    const fake = fakeWorkerRuntime()
    fake.keepAlive("worker-a-live")
    const orchestrator = new WorkerOrchestrator({
      store: f.store,
      runtime: fake.runtime,
      timing: { startupTimeoutMs: 100, drainTimeoutMs: 30 },
      pollIntervalMs: 5,
    })
    await orchestrator.promote("sha256:next")
    // B also stays alive while draining, so rollback 2 can target its draining slot.
    fake.keepAlive("worker-b-g4-fake")
    await orchestrator.rollback()
    let state = await f.store.readService("worker")
    assert.equal(state.slots.a.state, "active")
    assert.equal(state.slots.b.state, "draining")
    assert.equal(state.slots.a.drainingProcesses?.length, 1)
    // Rollback 2 starts D in slot b, signalling C (a active) which exits; slot a becomes retired
    // with old A still alive in drainingProcesses, and B remains draining too.
    const rolledAgain = await orchestrator.rollback()
    assert.equal(rolledAgain.activeSlot, "b")
    state = await f.store.readService("worker")
    assert.equal(state.slots.a.state, "retired")
    assert.equal(state.slots.a.drainingProcesses?.length, 1)
    assert.equal(state.slots.a.drainingProcesses?.[0]?.containerId, "worker-a-live")
    assert.equal(state.slots.b.state, "active")
    await assert.rejects(
      () => orchestrator.promote("sha256:fourth"),
      (error: unknown) =>
        error instanceof OrchestratorError && error.code === "promotion_blocked_by_draining"
    )
  })

  it("takes the deployment lock so a concurrent worker operation is refused", async () => {
    const f = fixture()
    await f.initialize("a")
    const fake = fakeWorkerRuntime()
    const gate = Promise.withResolvers<boolean>()
    const runtime = {
      ...fake.runtime,
      waitReady: async (instance: { slot: string }) =>
        instance.slot === "b" ? gate.promise : true,
    }
    const orchestrator = new WorkerOrchestrator({
      store: f.store,
      runtime,
      timing: { startupTimeoutMs: 100, drainTimeoutMs: 100 },
      pollIntervalMs: 5,
    })
    const first = orchestrator.promote("sha256:next")
    await new Promise((resolveWait) => setTimeout(resolveWait, 10))
    await assert.rejects(
      () => orchestrator.promote("sha256:third"),
      (error: unknown) => error instanceof OrchestratorError && error.code === DEPLOYMENT_LOCKED
    )
    assert.equal(fake.started.length, 1)
    gate.resolve(true)
    const completed = await first
    assert.equal(completed.activeSlot, "b")
  })
})

describe("worker killed between the marker and the signal (round 4 item 4)", () => {
  it("is released by the documented manual signal and accepts a new promotion", async () => {
    const f = fixture()
    await f.initialize("a")
    const fake = fakeWorkerRuntime()
    const logs: Readonly<Record<string, unknown>>[] = []
    const build = (runtime: typeof fake.runtime) =>
      new WorkerOrchestrator({
        store: f.store,
        runtime,
        timing: { startupTimeoutMs: 100, drainTimeoutMs: 100 },
        pollIntervalMs: 5,
        onLog: (entry) => logs.push(entry),
      })
    // The marker is saved, and the process dies before the signal leaves.
    await assert.rejects(() =>
      build({
        ...fake.runtime,
        signalTerm: async () => {
          throw new Error("killed before the signal")
        },
      }).promote("sha256:next")
    )
    const orchestrator = build(fake.runtime)
    assert.equal((await orchestrator.retire()).retired, false)
    await assert.rejects(() => orchestrator.promote("sha256:third"), /draining/)
    assert.deepEqual(fake.signals, [], "the orchestrator never repeats an uncertain signal")
    const deferred = logs.findLast((entry) => entry["event"] === "deploy.worker.retire-deferred")
    assert.equal(deferred?.["container_id"], "worker-a-live")

    // docker kill --signal SIGTERM worker-a-live
    fake.release("worker-a-live")
    assert.equal((await orchestrator.retire()).retired, true)
    assert.equal((await orchestrator.promote("sha256:third")).retired, true)
  })
})

describe("worker second-limit alert after signal failure (round 2 item 4)", () => {
  it("emits one alert at the second limit when SIGTERM fails after recording the marker", async () => {
    let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
    const f = fixture({ now: () => new Date(nowMs) })
    await f.initialize("a")
    const fake = fakeWorkerRuntime({ signalFailureOnce: true })
    const alerts: unknown[] = []
    const orchestrator = new WorkerOrchestrator({
      store: f.store,
      runtime: fake.runtime,
      timing: { startupTimeoutMs: 100, drainTimeoutMs: 100, alertAfterMs: 120 },
      pollIntervalMs: 5,
      onAlert: (alert: unknown) => alerts.push(alert),
    })
    await assert.rejects(() => orchestrator.promote("sha256:next"), expectStage("shutdown"))
    const stateAfterFailure = await f.store.readService("worker")
    assert.equal(stateAfterFailure.slots.b.state, "active")
    assert.equal(stateAfterFailure.slots.a.state, "draining")
    assert.equal(typeof stateAfterFailure.slots.a.terminationSentAt, "string")
    assert.equal(fake.signals.length, 1)
    assert.deepEqual(alerts, [])
    nowMs = Date.parse("2026-12-24T12:00:10.000Z")
    const retried = await orchestrator.retire()
    assert.equal(retried.retired, false)
    assert.equal(retried.alert, true)
    assert.equal(alerts.length, 1)
    assert.match(JSON.stringify(alerts[0]), /second-limit-exceeded/)
    assert.equal(fake.signals.length, 1, "retire must never send a second SIGTERM")
    const repeated = await orchestrator.retire()
    assert.equal(repeated.alert, false)
    assert.equal(alerts.length, 1)
    const state = await f.store.readService("worker")
    assert.equal(typeof state.slots.a.alertedAt, "string")
  })

  it("emits one second-limit alert per draining history container across repeated retire calls", async () => {
    const nowMs = Date.parse("2026-12-24T12:10:00.000Z")
    const f = fixture({ now: () => new Date(nowMs) })
    await f.initialize("a")
    const base = await f.store.readService("worker")
    const historyEntry = (containerId: string, generation: number) => ({
      containerId,
      digest: "sha256:older",
      generation,
      signaledAt: "2026-12-24T11:00:00.000Z",
      drainingSince: "2026-12-24T11:00:00.000Z",
      firstDeadlineAt: "2026-12-24T11:01:00.000Z",
      secondDeadlineAt: "2026-12-24T11:02:00.000Z",
      alertedAt: null,
      retireAttempts: 0,
    })
    await f.store.saveService({
      service: "worker",
      slots: {
        a: {
          ...base.slots.a,
          state: "active",
          digest: "sha256:next",
          generation: 4,
          containerId: "worker-a-active",
          updatedAt: "2026-12-24T11:00:00.000Z",
          retireAttempts: 0,
        },
        b: {
          ...base.slots.b,
          state: "draining",
          digest: "sha256:previous",
          generation: 3,
          containerId: "worker-b-drain",
          updatedAt: "2026-12-24T11:00:00.000Z",
          drainingSince: "2026-12-24T11:00:00.000Z",
          firstDeadlineAt: "2026-12-24T11:01:00.000Z",
          secondDeadlineAt: "2026-12-25T11:00:00.000Z",
          alertedAt: null,
          retireAttempts: 0,
          terminationSentAt: "2026-12-24T11:00:00.000Z",
          drainingProcesses: [historyEntry("worker-b-old-1", 2), historyEntry("worker-b-old-2", 1)],
        },
      },
    })
    const fake = fakeWorkerRuntime()
    const alerts: unknown[] = []
    const orchestrator = new WorkerOrchestrator({
      store: f.store,
      runtime: fake.runtime,
      timing: { startupTimeoutMs: 100, drainTimeoutMs: 100, alertAfterMs: 30_000 },
      pollIntervalMs: 5,
      onAlert: (alert: unknown) => alerts.push(alert),
    })
    const first = await orchestrator.retire()
    assert.equal(first.retired, false)
    assert.equal(first.alert, true)
    assert.equal(alerts.length, 2, "one alert per history container")
    const alertedIds = alerts.map((alert) => (alert as { containerId?: string }).containerId)
    assert.deepEqual(alertedIds.sort(), ["worker-b-old-1", "worker-b-old-2"])
    let stored = await f.store.readService("worker")
    assert.equal(stored.slots.b.drainingProcesses?.length, 2)
    assert.ok(
      stored.slots.b.drainingProcesses?.every((entry) => typeof entry.alertedAt === "string")
    )
    const second = await orchestrator.retire()
    assert.equal(second.alert, false)
    assert.equal(alerts.length, 2, "history alertedAt must prevent a repeated alert")
    const third = await orchestrator.retire()
    assert.equal(third.alert, false)
    assert.equal(alerts.length, 2)
    stored = await f.store.readService("worker")
    assert.equal(stored.slots.b.drainingProcesses?.length, 2)
  })
})

describe("a worker that no state records", () => {
  it("is announced in its slot before it is created, until the operation ends or the slot is seen empty", async () => {
    const intentOf = async (f: ReturnType<typeof fixture>) =>
      (await f.store.readService("worker")).slots.b.retirementBlockedAt
    const timing = { startupTimeoutMs: 50, drainTimeoutMs: 50 }
    const f = fixture()
    await f.initialize()
    const fake = fakeWorkerRuntime()
    let announced: string | undefined
    const start = async (input: Parameters<typeof fake.runtime.start>[0]) => {
      announced = await intentOf(f)
      return fake.runtime.start(input)
    }
    const build = (runtime: Partial<typeof fake.runtime> = {}) =>
      new WorkerOrchestrator({ store: f.store, runtime: { ...fake.runtime, ...runtime }, timing })
    const before = JSON.stringify(await f.store.readService("worker"))

    // Undone, and seen gone.
    fake.flags.ready = false
    await assert.rejects(() => build({ start }).promote("sha256:next"), expectStage("readiness"))
    assert.ok(announced)
    assert.equal(JSON.stringify(await f.store.readService("worker")), before)

    // Ready at first, and not any more right before the signal, and it does not stop.
    fake.flags.ready = true
    let probes = 0
    const stubborn = build({
      waitReady: async (instance, timeoutMs) => {
        if (++probes === 2) fake.flags.ready = false
        return fake.runtime.waitReady(instance, timeoutMs)
      },
      signalTerm: async () => {
        throw new Error("daemon error")
      },
    })
    await assert.rejects(() => stubborn.promote("sha256:next"), expectStage("readiness"))
    assert.ok(await intentOf(f), "its container is still there")
    await assert.rejects(() => build().retire(), /does not record/)
    fake.flags.ready = true
    fake.release(String(fake.started.at(-1)?.containerId))
    await build().retire()
    assert.equal(await intentOf(f), undefined)

    // Docker failed, and cannot tell what it did.
    await assert.rejects(() =>
      build({
        start: async () => {
          fake.flags.observable = false
          throw new Error("daemon error")
        },
      }).promote("sha256:next")
    )
    assert.ok(await intentOf(f))
    await assert.rejects(
      () => build().retire(),
      (error: unknown) =>
        error instanceof OrchestratorError && error.code === "slot_observation_failed"
    )
    fake.flags.observable = true
    assert.equal((await build().promote("sha256:next")).retired, true)
    assert.equal(await intentOf(f), undefined)
  })

  it("stops every operation, in either slot, before anything is started or signalled", async () => {
    for (const slot of ["a", "b"] as const) {
      const f = fixture()
      await f.initialize()
      const fake = fakeWorkerRuntime()
      const stray = { service: "worker", slot, digest: "sha256:x", generation: 9 } as const
      fake.instances.set("stray", { ...stray, containerId: "stray" })
      const worker = new WorkerOrchestrator({
        store: f.store,
        runtime: fake.runtime,
        timing: { startupTimeoutMs: 100, drainTimeoutMs: 100 },
      })
      for (const operate of [
        () => worker.promote("sha256:next"),
        () => worker.rollback("sha256:next"),
        () => worker.retire(),
      ]) {
        await assert.rejects(
          operate,
          (error: unknown) =>
            error instanceof OrchestratorError &&
            error.code === "orphan_slot_container" &&
            String(error.details["containerIds"]) === "stray"
        )
      }
      assert.deepEqual([fake.started, fake.signals], [[], []])
      fake.release("stray")
      // Before the intent is saved the stray is reported; once this operation claims the slot, it is
      // the old stopped container that the new intent proves and removes.
      assert.equal((await worker.promote("sha256:next")).retired, true)
      // The intent of this promotion claims its target slot, not the other one.
      assert.equal(fake.removed.includes("stray"), slot === "b")
    }
  })
})
