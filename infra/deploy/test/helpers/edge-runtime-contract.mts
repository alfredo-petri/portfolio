// What NginxEdgeOrchestrator relies on in an EdgeSlotRuntime. The Docker adapter, the Nginx model
// and the in-process fixture run the same cases, so a test double cannot be more permissive than
// the adapter it stands for.
import assert from "node:assert/strict"
import { it, type TestContext } from "node:test"

import type { EdgeSlotInstance, EdgeSlotRuntime } from "../../nginx.mts"
import type { WorkerInstance, WorkerRuntime } from "../../worker.mts"
import { ORPHAN_SLOT_CONTAINER, OrchestratorError, SLOT_OBSERVATION_FAILED } from "../../state.mts"

export type RuntimeUnderTest = {
  // A runtime that did not start anything, as in a new process.
  readonly another: () => EdgeSlotRuntime
  readonly crash: (instance: EdgeSlotInstance) => void | Promise<void>
  // Whether the container still exists, running or stopped: only its removal makes this false.
  readonly exists: (instance: EdgeSlotInstance) => boolean
  readonly setUnready: (instance: EdgeSlotInstance) => void
  // Makes Docker fail to answer about containers.
  readonly breakObservation: (instance: EdgeSlotInstance) => void
}

export type WorkerRuntimeUnderTest = {
  readonly another: () => WorkerRuntime
  // The ID that Docker gives to the container, as another tool may have recorded it.
  readonly fullId: (instance: WorkerInstance) => string
  readonly exists: (instance: WorkerInstance) => boolean
  readonly breakObservation: (instance: WorkerInstance) => void
}

const isObservationFailure = (error: unknown) =>
  error instanceof OrchestratorError && error.code === SLOT_OBSERVATION_FAILED

export const edgeRuntimeContract = (
  create: (t: TestContext) => Promise<RuntimeUnderTest>
): void => {
  const setup = async (t: TestContext) => {
    const subject = await create(t)
    const start = (slot: "a" | "b", generation: number) =>
      subject.another().start({ service: "web", slot, digest: `sha256:g${generation}`, generation })
    return { ...subject, start }
  }

  it("a process that did not start the container can probe, observe, list and stop it", async (t) => {
    const { another, start } = await setup(t)
    const instance = await start("a", 1)
    assert.equal(await another().waitReady(instance, 15_000), true)
    assert.equal(await another().isAlive(instance), true)
    const listed = await another().liveInSlot({ service: "web", slot: "a" })
    assert.deepEqual(
      listed.map(({ dockerId, ...rest }) => (assert.match(dockerId ?? "", /^[0-9a-f]{64}$/), rest)),
      [instance]
    )
    const { dockerId = "" } = listed[0] ?? {}
    for (const id of [dockerId, dockerId.slice(0, 12)]) {
      assert.deepEqual(
        await another().liveInSlot({ service: "web", slot: "a", except: [id] }),
        [],
        "an ID identifies it too"
      )
    }
    assert.deepEqual(await another().liveInSlot({ service: "web", slot: "b" }), [])
    const except = [instance.containerId]
    assert.deepEqual(await another().liveInSlot({ service: "web", slot: "a", except }), [])
    assert.equal(await another().terminate(instance, 10_000), true)
    assert.equal(await another().isAlive(instance), false)
    assert.deepEqual(await another().liveInSlot({ service: "web", slot: "a" }), [])
    assert.equal(await another().terminate(instance, 10_000), true, "stopping twice is harmless")
  })

  it("refuses to start a slot that already has a running container", async (t) => {
    const { start } = await setup(t)
    await start("a", 1)
    await assert.rejects(
      () => start("a", 2),
      (error: unknown) => error instanceof OrchestratorError && error.code === ORPHAN_SLOT_CONTAINER
    )
  })

  it("never reports a stopped container as ready", async (t) => {
    const { another, crash, start } = await setup(t)
    const instance = await start("a", 1)
    assert.equal(await another().waitReady(instance, 15_000), true)
    await crash(instance)
    await assert.rejects(() => another().waitReady(instance, 1_000), /exited before readiness/)
  })

  it("tells a failed probe from one that could not run", async (t) => {
    const { another, setUnready, breakObservation, start } = await setup(t)
    const instance = await start("a", 1)
    assert.equal(await another().waitReady(instance, 15_000), true)
    setUnready(instance)
    await assert.rejects(
      () => another().waitReady(instance, 700),
      (error: unknown) => !isObservationFailure(error) && /did not become ready/.test(String(error))
    )
    breakObservation(instance)
    await assert.rejects(() => another().waitReady(instance, 700), isObservationFailure)
    await assert.rejects(() => another().isAlive(instance))
    await assert.rejects(() => another().terminate(instance, 200))
  })

  it("removes only stopped containers that are not kept, and tolerates absent ones", async (t) => {
    const { another, crash, exists, start } = await setup(t)
    const running = await start("a", 1)
    const stopped = await start("b", 2)
    await crash(stopped)
    const kept = await another().removeStopped({
      service: "web",
      keep: [stopped.containerId],
      recorded: [stopped.containerId],
    })
    assert.deepEqual(kept.removed, [])
    assert.equal(exists(stopped), true, "stopping does not remove, and a kept one stays")
    const cleanup = await another().removeStopped({
      service: "web",
      keep: [],
      recorded: [running.containerId, stopped.containerId, "portfolio-p3o-absent"],
    })
    assert.deepEqual(cleanup.leftBehind ?? [], [])
    assert.deepEqual(
      cleanup.removed.map(({ containerId }) => containerId),
      [stopped.containerId]
    )
    assert.ok(cleanup.removed[0]?.diagnostic, "what it had to say outlives it")
    assert.equal(exists(running), true, "a running container must survive")
    assert.equal(await another().isAlive(running), true)
    assert.equal(exists(stopped), false)
  })

  it("removes a stopped container recorded by its full ID once, and leaves nothing behind", async (t) => {
    const { another, crash, exists, start } = await setup(t)
    const stopped = await start("b", 2)
    const [listed] = await another().liveInSlot({ service: "web", slot: "b" })
    const { dockerId = "" } = listed ?? {}
    await crash(stopped)
    const kept = await another().removeStopped({ service: "web", keep: [dockerId], recorded: [] })
    assert.deepEqual([kept.removed, kept.leftBehind ?? []], [[], []])
    const cleanup = await another().removeStopped({
      service: "web",
      keep: [],
      recorded: [dockerId],
    })
    assert.deepEqual(cleanup.leftBehind ?? [], [])
    assert.deepEqual(cleanup.failures, [])
    assert.equal(cleanup.removed.length, 1)
    assert.equal(exists(stopped), false)
  })
}

export const workerRuntimeContract = (
  create: (t: TestContext) => Promise<WorkerRuntimeUnderTest>
): void => {
  const setup = async (t: TestContext) => {
    const subject = await create(t)
    const start = (slot: "a" | "b", generation: number, knownContainerIds: string[] = []) =>
      subject
        .another()
        .start({ slot, digest: `sha256:g${generation}`, generation, knownContainerIds })
    return { ...subject, start }
  }

  it("a process that did not start the worker can probe, signal, await and remove it", async (t) => {
    const { another, exists, fullId, start } = await setup(t)
    const instance = await start("a", 1)
    assert.equal(await another().waitReady(instance, 15_000), true)
    assert.equal(await another().isAlive(instance), true)
    assert.equal((await another().waitExited(instance, 0)).exited, false)
    assert.deepEqual(await another().liveInSlot({ slot: "a" }), [instance.containerId])
    assert.deepEqual(await another().liveInSlot({ slot: "b" }), [])
    for (const id of [instance.containerId, fullId(instance)]) {
      assert.deepEqual(await another().liveInSlot({ slot: "a", except: [id] }), [])
    }
    await another().signalTerm(instance)
    assert.equal((await another().waitExited(instance, 10_000)).exited, true)
    assert.equal(await another().isAlive(instance), false)
    await another().signalTerm(instance)
    await assert.rejects(() => another().waitReady(instance, 1_000), /exited before readiness/)
    const { containerId } = instance
    await another().removeStopped({ keep: [containerId], recorded: [containerId] })
    assert.equal(exists(instance), true)
    const cleanup = await another().removeStopped({ keep: [], recorded: [containerId] })
    assert.deepEqual(
      cleanup.removed.map((entry) => entry.containerId),
      [containerId]
    )
    assert.equal(exists(instance), false)
  })

  it("starts beside a known draining worker and refuses an unknown one", async (t) => {
    const { start, fullId } = await setup(t)
    const first = await start("a", 1)
    await assert.rejects(
      () => start("a", 2),
      (error: unknown) => error instanceof OrchestratorError && error.code === ORPHAN_SLOT_CONTAINER
    )
    const second = await start("a", 3, [first.containerId])
    await start("a", 4, [fullId(first), fullId(second)])
  })

  it("never takes a failed observation for a stopped worker", async (t) => {
    const { another, breakObservation, start } = await setup(t)
    const instance = await start("a", 1)
    breakObservation(instance)
    await assert.rejects(() => another().waitReady(instance, 700), isObservationFailure)
    await assert.rejects(() => another().isAlive(instance))
    await assert.rejects(() => another().signalTerm(instance))
    await assert.rejects(() => another().waitExited(instance, 100))
  })
}
