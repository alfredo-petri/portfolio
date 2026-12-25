import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it, type TestContext } from "node:test"

import {
  OrchestratorError,
  RECOVERY_SLOT_NOT_READY,
  activeSlotOf,
  otherSlotOf,
  parseActiveSlotFromUpstreams,
} from "../../state.mts"
import type { CrashRequest } from "../helpers/crash-child.mts"
import { crash, createModelFixture } from "../helpers/model-fixture.mts"
import type { ProbeOutcome } from "../helpers/nginx-model.mts"

// Every row starts with a real SIGKILL, then changes the health of the slots, and is taken to the
// end by one operator that only follows the guide. What is expected comes from the health alone:
// new requests reach the healthy slot, or nothing is signalled when there is none, and in both
// cases a new version ends up serving. There is no row whose expected result is a dead end.

type Row = {
  readonly crash: Pick<CrashRequest, "operation" | "stage">
  // Killed before `crash`, to give recover() something to repair.
  readonly before?: Pick<CrashRequest, "operation" | "stage">
  // The recorded active container stops between both, so that recover() adopts the other slot.
  readonly adopting?: true
  readonly active: "running" | "stopped"
  readonly other: "ready" | "unready" | "stopped"
  readonly neighbour: "running" | "stopped"
}

const POINTS: readonly (Pick<Row, "crash" | "before" | "adopting"> & {
  readonly otherStopped?: true
})[] = [
  ...[
    "after-ready",
    "before-rename",
    "after-rename",
    "after-reload",
    "after-generation",
    "before-wait-workers",
  ].map((stage) => ({ crash: { operation: "promote" as const, stage } })),
  ...[
    "before-rename",
    "after-rename",
    "after-reload",
    "after-generation",
    "before-wait-workers",
  ].map((stage) => ({ crash: { operation: "rollback" as const, stage } })),
  ...["before-terminate", "marker-saved"].map((stage) => ({
    crash: { operation: "retire" as const, stage },
  })),
  ...["after-terminate", "after-retired"].map((stage) => ({
    crash: { operation: "retire" as const, stage },
    otherStopped: true as const,
  })),
  // recover() dies while undoing an interrupted rollback and an interrupted promotion.
  ...["state-saved", "include-written", "reload-sent"].map((stage) => ({
    before: { operation: "rollback" as const, stage: "after-generation" },
    crash: { operation: "recover" as const, stage },
  })),
  ...["include-written", "reload-sent"].map((stage) => ({
    before: { operation: "promote" as const, stage: "after-generation" },
    crash: { operation: "recover" as const, stage },
  })),
  ...(["rollback", "promote"] as const).flatMap((operation) =>
    ["state-saved", "reload-sent", "containers-removed"].map((stage) => ({
      before: { operation, stage: "after-generation" },
      adopting: true as const,
      crash: { operation: "recover" as const, stage },
      otherStopped: true as const,
    }))
  ),
  ...["orphan-signalled", "containers-removed"].map((stage) => ({
    before: { operation: "promote" as const, stage: "after-generation" },
    crash: { operation: "recover" as const, stage },
    otherStopped: true as const,
  })),
]

const rows: readonly Row[] = POINTS.flatMap(({ otherStopped, ...point }) =>
  (["running", "stopped"] as const).flatMap((active) =>
    (otherStopped ? (["stopped"] as const) : (["ready", "unready", "stopped"] as const)).flatMap(
      (other) =>
        (["running", "stopped"] as const).map((neighbour) => ({
          ...point,
          active,
          other,
          neighbour,
        }))
    )
  )
)

const run = async (t: TestContext, row: Row) => {
  const f = await createModelFixture((cleanup) => t.after(cleanup))
  if (row.crash.operation === "retire" || (row.before ?? row.crash).operation === "rollback") {
    f.model.keepStreams = true
    assert.equal((await f.build().promote("api", "sha256:next")).drainingSlot, "a")
    if (row.crash.operation === "retire") f.model.finishStreams()
  }
  if (row.before) await crash(f, row.before)
  if (row.adopting) {
    const { slots } = await f.store.readService("api")
    const recorded = slots.a.state === "active" ? slots.a : slots.b
    f.reopen().stopContainer(String(recorded.containerId))
  }
  await crash(f, row.crash)

  const model = f.reopen()
  const orchestrator = f.build(undefined, model)
  const state = async () => f.store.readService("api")
  const before = await state()
  const activeSlot = activeSlotOf(before)
  const activeId = before.slots[activeSlot].containerId
  assert.ok(activeId)
  const otherContainers = model
    .containersOf("api")
    .filter(({ containerId, alive }) => alive && containerId !== activeId)
  assert.ok(otherContainers.length <= 1)
  const otherId = otherContainers[0]?.containerId
  assert.equal(otherId === undefined, row.other === "stopped" && otherContainers.length === 0)
  if (otherId) {
    if (row.other === "stopped") model.stopContainer(otherId)
    else model.setProbe(otherId, row.other satisfies ProbeOutcome)
  }
  if (row.active === "stopped") model.stopContainer(activeId)
  if (row.neighbour === "stopped") model.stopContainer("rum-a-g3")
  const signalsBefore = [...model.signals]

  // Expected from the health of the slots, before anything runs.
  const otherRecord = before.slots[otherSlotOf(activeSlot)]
  const uncertainSignal = otherRecord.state === "draining" && !!otherRecord.terminationSentAt
  const serving = parseActiveSlotFromUpstreams(readFileSync(f.includePath, "utf8"), "api")
  const diverged = serving !== activeSlot
  const otherCanServe =
    row.other !== "stopped" &&
    !uncertainSignal &&
    // Traffic already goes there, or it is the previous version waiting to retire.
    (diverged ? row.other === "ready" : otherRecord.state === "draining")
  const expected =
    row.active === "running" ? activeId : otherCanServe && otherId ? otherId : undefined
  const expectRefusal = row.active === "stopped" && diverged && row.other === "unready"

  // recover(), and the documented answer to its only refusal.
  let refused = false
  let recovery: Awaited<ReturnType<typeof orchestrator.recover>> | undefined
  while (!recovery) {
    const untouched = [readFileSync(f.includePath, "utf8"), JSON.stringify(await state())]
    try {
      recovery = await orchestrator.recover()
    } catch (error) {
      assert.ok(error instanceof OrchestratorError && error.code === RECOVERY_SLOT_NOT_READY)
      assert.equal(refused, false, "stopping the refused container must be enough")
      refused = true
      assert.deepEqual(model.signals, signalsBefore, "a refusal signals nothing")
      assert.deepEqual(
        [readFileSync(f.includePath, "utf8"), JSON.stringify(await state())],
        untouched,
        "a refusal changes nothing"
      )
      assert.equal(error.details["containerId"], otherId)
      model.stopContainer(String(error.details["containerId"]))
    }
  }
  assert.equal(refused, expectRefusal)
  model.finishStreams()

  // A service without a running slot is reported. Its draining slot is one rollback() away.
  const unavailable = recovery.unavailable.map(({ service }) => service)
  assert.equal(unavailable.includes("rum"), row.neighbour === "stopped")
  if (unavailable.includes("api")) {
    const { slots } = await state()
    const draining = slots[otherSlotOf(activeSlotOf(await state()))]
    if (draining.state === "draining" && !draining.terminationSentAt && draining.containerId) {
      const running = model
        .containersOf("api")
        .some(({ containerId, alive }) => alive && containerId === draining.containerId)
      if (running) {
        const held = await orchestrator.retire("api")
        assert.equal(held.retired, false, "retire() must not stop the only running slot")
        await orchestrator.rollback("api")
      }
    }
  }
  const route = model.routedTo("api")
  const routed = route && (await state()).slots[route].containerId
  assert.equal(routed, expected, "new requests must reach the healthy slot, and only it")
  if (expected) assert.equal(model.signals.includes(expected), false)

  let retired = await orchestrator.retire("api")
  if (!retired.retired) {
    const deferred = f.logs.findLast((entry) => entry["event"] === "deploy.nginx.retire-deferred")
    assert.equal(deferred?.["reason"], "termination_pending")
    assert.ok(uncertainSignal)
    model.signal(String(deferred["container_id"]))
    retired = await orchestrator.retire("api")
  }
  assert.equal(retired.retired, true)
  if (expected) assert.equal(model.signals.includes(expected), false)
  assert.equal(model.routedTo("api"), route, "retiring changes no route")

  assert.equal((await orchestrator.promote("api", "sha256:fix")).retired, true)
  const final = await state()
  const active = final.slots[activeSlotOf(final)]
  assert.equal(active.digest, "sha256:fix")
  assert.equal(model.routedTo("api"), active.slot)
  assert.deepEqual(model.containersOf("api"), [{ containerId: active.containerId, alive: true }])
  assert.deepEqual(model.violations, [])

  // The neighbour was never touched, not even its stopped container, and is promoted like any other.
  assert.deepEqual(model.containersOf("rum"), [
    { containerId: "rum-a-g3", alive: row.neighbour === "running" },
  ])
  assert.equal(
    model.signals.some((id) => id.startsWith("rum") || id.startsWith("web")),
    false
  )
  assert.equal((await orchestrator.promote("rum", "sha256:rum")).retired, true)
  assert.equal(model.routedTo("rum"), "b")
  assert.deepEqual(
    model.containersOf("rum").map(({ alive }) => alive),
    [true]
  )
}

describe("crash matrix: every row ends in service", { concurrency: 8 }, () => {
  for (const row of rows) {
    const point = row.before
      ? `${row.before.operation}@${row.before.stage}, ${row.adopting ? "adopting " : ""}${row.crash.operation}@${row.crash.stage}`
      : `${row.crash.operation}@${row.crash.stage}`
    it(`${point}: active ${row.active}, other ${row.other}, neighbour ${row.neighbour}`, (t) =>
      run(t, row))
  }
})
