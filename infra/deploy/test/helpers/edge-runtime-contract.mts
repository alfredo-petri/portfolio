// What NginxEdgeOrchestrator relies on in an EdgeSlotRuntime. The Docker adapter, the Nginx model
// and the in-process fixture run the same cases, so a test double cannot be more permissive than
// the adapter it stands for.
import assert from "node:assert/strict"
import { it, type TestContext } from "node:test"

import type { EdgeSlotInstance, EdgeSlotRuntime } from "../../nginx.mts"
import { ORPHAN_SLOT_CONTAINER, OrchestratorError, SLOT_OBSERVATION_FAILED } from "../../state.mts"

export type RuntimeUnderTest = {
  // A runtime that did not start anything, as in a new process.
  readonly another: () => EdgeSlotRuntime
  readonly crash: (instance: EdgeSlotInstance) => void | Promise<void>
  readonly exists: (instance: EdgeSlotInstance) => boolean
  readonly setUnready?: (instance: EdgeSlotInstance) => void
  // Makes Docker fail to answer about containers.
  readonly breakObservation?: (instance: EdgeSlotInstance) => void
}

const isObservationFailure = (error: unknown) =>
  error instanceof OrchestratorError && error.code === SLOT_OBSERVATION_FAILED

export const edgeRuntimeContract = (
  create: (t: TestContext) => Promise<RuntimeUnderTest>,
  // False only for a double whose tests never depend on a running slot being unready.
  options: { readonly readiness: boolean }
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
    assert.deepEqual(await another().liveInSlot({ service: "web", slot: "a" }), [instance])
    assert.deepEqual(await another().liveInSlot({ service: "web", slot: "b" }), [])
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

  const readinessCase = async (t: TestContext) => {
    const { another, setUnready, breakObservation, start } = await setup(t)
    assert.ok(setUnready && breakObservation)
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
  }
  if (options.readiness) it("tells a failed probe from one that could not run", readinessCase)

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
    const cleanup = await another().removeStopped({
      service: "web",
      keep: [],
      recorded: [running.containerId, "portfolio-p3o-absent"],
    })
    assert.equal(cleanup.removed.includes(running.containerId), false)
    assert.equal(exists(running), true, "a running container must survive")
    assert.equal(await another().isAlive(running), true)
    assert.equal(exists(stopped), false)
  })
}
