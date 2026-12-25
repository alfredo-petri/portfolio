import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { after, describe, it } from "node:test"

import {
  OrchestratorError,
  RECOVERY_SLOT_NOT_READY,
  activeSlotOf,
  otherSlotOf,
  parseActiveSlotFromUpstreams,
} from "../../state.mts"
import type { CrashRequest } from "../helpers/crash-child.mts"
import {
  cloneModelFixture,
  crash,
  createModelFixture,
  failsAt,
  type ModelFixture,
} from "../helpers/model-fixture.mts"
import type { ContainerHealth, NginxModel } from "../helpers/nginx-model.mts"

// Every point leaves something behind: a real SIGKILL in the middle of an operation, or a switch
// that failed after its reload and could not be undone. From a copy of it, for every health of both
// slots, one operator that only follows the guide takes the service to the end. What is expected
// comes from the health alone. The model measures the route at every change: a service that answered
// and stopped answering because of an operation is a violation, whatever the operation returned.

type Interruption = Pick<CrashRequest, "operation" | "stage">

type Point = {
  readonly crash?: Interruption
  // Killed before `crash`, to give recover() something to repair.
  readonly before?: Interruption
  // The recorded active container stops between both, so that recover() adopts the other slot.
  readonly adopting?: true
  // Instead of a crash: the switch and its undoing fail, and the target stays on the air while the
  // include and the state agree on the previous slot.
  readonly undoneInVain?: "promote" | "rollback"
}

const HEALTHS = [
  "ready",
  "unready",
  "restarting",
  "paused",
  "stopped",
] as const satisfies readonly ContainerHealth[]

const at = (operation: Interruption["operation"], stages: readonly string[]): Interruption[] =>
  stages.map((stage) => ({ operation, stage }))

const SWITCH = [
  "before-rename",
  "after-rename",
  "after-reload",
  "after-generation",
  "before-wait-workers",
]

const POINTS: readonly Point[] = [
  { undoneInVain: "promote" },
  { undoneInVain: "rollback" },
  ...[
    ...at("promote", ["after-ready", ...SWITCH]),
    ...at("rollback", SWITCH),
    ...at("retire", ["before-terminate", "marker-saved", "after-terminate", "after-retired"]),
  ].map((crash) => ({ crash })),
  // recover() dies while completing an interrupted rollback and an interrupted promotion.
  ...(["rollback", "promote"] as const).flatMap((operation) => {
    const before = { operation, stage: "after-generation" }
    return [
      ...at("recover", ["state-saved", "reload-sent"]).map((crash) => ({ before, crash })),
      ...at("recover", ["state-saved", "reload-sent"]).map((crash) => ({
        before,
        crash,
        adopting: true as const,
      })),
    ]
  }),
  // recover() dies while undoing a promotion that never reached the include.
  ...at("recover", ["reload-sent", "orphan-signalled", "containers-removed"]).map((crash) => ({
    before: { operation: "promote" as const, stage: "before-rename" },
    crash,
  })),
]

const nameOf = ({ before, crash, adopting, undoneInVain }: Point): string => {
  if (undoneInVain) return `${undoneInVain} undone in vain`
  const killed = `${crash?.operation}@${crash?.stage}`
  return before
    ? `${before.operation}@${before.stage}, ${adopting ? "adopting " : ""}${killed}`
    : killed
}

const reach = async (
  onCleanup: (cleanup: () => void) => void,
  point: Point
): Promise<ModelFixture> => {
  const f = await createModelFixture(onCleanup)
  const first = point.undoneInVain ?? (point.before ?? point.crash)?.operation
  if (first === "retire" || first === "rollback") {
    f.model.keepStreams = true
    assert.equal((await f.build().promote("api", "sha256:next")).drainingSlot, "a")
    if (first === "retire") f.model.finishStreams()
  }
  if (point.undoneInVain) {
    let reloads = 0
    const reload = async () =>
      ++reloads === 1 ? f.model.controller.reload() : { ok: false, output: "injected" }
    const orchestrator = f.build(
      (stage) => {
        if (stage === "after-generation") throw new Error("injected")
      },
      { runtime: f.model.runtime, controller: { ...f.model.controller, reload } }
    )
    await assert.rejects(
      () =>
        point.undoneInVain === "promote"
          ? orchestrator.promote("api", "sha256:next")
          : orchestrator.rollback("api"),
      failsAt("worker-generation")
    )
    assert.equal(f.alerts.at(-1)?.kind, "failed-target-left-running")
    const recorded = activeSlotOf(await f.store.readService("api"))
    assert.equal(includeSlotOf(f), recorded)
    assert.equal(f.model.routedTo("api"), otherSlotOf(recorded))
  }
  if (point.before) await crash(f, point.before)
  if (point.adopting) {
    const { slots } = await f.store.readService("api")
    const recorded = slots.a.state === "active" ? slots.a : slots.b
    f.reopen().setHealth(String(recorded.containerId), "stopped")
  }
  if (point.crash) await crash(f, point.crash)
  return f
}

const includeSlotOf = (f: ModelFixture) =>
  parseActiveSlotFromUpstreams(readFileSync(f.includePath, "utf8"), "api")

const observe = async (f: ModelFixture, model: NginxModel) => {
  const state = await f.store.readService("api")
  const active = state.slots[activeSlotOf(state)]
  const other = state.slots[otherSlotOf(active.slot)]
  const others = model
    .containersOf("api")
    .filter(({ containerId, alive }) => alive && containerId !== active.containerId)
  assert.ok(others.length <= 1)
  return { active, other, otherId: others[0]?.containerId }
}

// A slot that is ready and was not signalled can serve now, or after rollback() or recover().
const hasReadySlot = async (f: ModelFixture, model: NginxModel): Promise<boolean> => {
  const { active, other, otherId } = await observe(f, model)
  return (
    model.healthOf(String(active.containerId)) === "ready" ||
    (!!otherId && model.healthOf(otherId) === "ready" && !other.terminationSentAt)
  )
}

// Follows the guide until recover() is done, and checks its decision against the health of the slots.
const recoverAsExpected = async (
  f: ModelFixture,
  model: NginxModel
): Promise<string | undefined> => {
  const orchestrator = f.build(undefined, model)
  const { active, other, otherId } = await observe(f, model)
  const activeId = String(active.containerId)
  const includeSlot = includeSlotOf(f)
  const signalled = other.state === "draining" && !!other.terminationSentAt
  const activeServes = model.healthOf(activeId) === "ready"
  const otherServes = !!otherId && model.healthOf(otherId) === "ready" && !signalled
  const [first, second] =
    includeSlot === active.slot
      ? [activeServes && activeId, otherServes && otherId]
      : [otherServes && otherId, activeServes && activeId]
  const expected = first || second || undefined
  // Nothing is ready, and a container that runs without being ready may be on the air.
  const uncertain =
    includeSlot !== active.slot || other.state === "retired" || !!other.retirementBlockedAt
  const refusal = !expected && !!otherId && uncertain ? otherId : undefined

  const untouched = async () =>
    [f.includePath, f.modelFile]
      .map((path) => readFileSync(path, "utf8"))
      .concat(JSON.stringify(await f.store.readService("api")))
  if (refusal) {
    const before = await untouched()
    await assert.rejects(
      () => orchestrator.recover(),
      (error: unknown) =>
        error instanceof OrchestratorError &&
        error.code === RECOVERY_SLOT_NOT_READY &&
        error.details["containerId"] === refusal
    )
    assert.deepEqual(await untouched(), before, "a refusal changes nothing")
    model.setHealth(refusal, "stopped")
  }
  const recovery = await orchestrator.recover()
  model.finishStreams()
  assert.equal(
    recovery.unavailable.some(({ service }) => service === "api"),
    expected === undefined,
    "a service is reported exactly when no slot of it is ready"
  )
  const route = model.routedTo("api")
  const { slots } = await f.store.readService("api")
  assert.equal(route && slots[route].containerId, expected, "the ready slot gets the requests")
  return expected
}

const runToTheEnd = async (f: ModelFixture, model: NginxModel) => {
  const signalled = model.signals.length
  const expected = await recoverAsExpected(f, model)
  const orchestrator = f.build(undefined, model)
  const route = model.routedTo("api")
  let retired = await orchestrator.retire("api")
  if (!retired.retired) {
    const deferred = f.logs.findLast((entry) => entry["event"] === "deploy.nginx.retire-deferred")
    assert.equal(deferred?.["reason"], "termination_pending")
    model.signal(String(deferred["container_id"]))
    retired = await orchestrator.retire("api")
  }
  assert.equal(retired.retired, true)
  if (expected) assert.equal(model.signals.slice(signalled).includes(expected), false)
  assert.equal(model.routedTo("api"), route, "retiring changes no route")

  assert.equal((await orchestrator.promote("api", "sha256:fix")).retired, true)
  const { active } = await observe(f, model)
  assert.equal(active.digest, "sha256:fix")
  assert.equal(model.routedTo("api"), active.slot)
  assert.deepEqual(model.containersOf("api"), [{ containerId: active.containerId, alive: true }])
}

// What an operator may try before thinking of recover(). Refusing is fine; harm is not.
const ATTEMPTS = {
  "no other operation": async () => {},
  "retire()": (edge) => edge.retire("api"),
  "rollback()": (edge) => edge.rollback("api"),
  "promote()": (edge) => edge.promote("api", "sha256:hurry"),
  "promote() of a neighbour": (edge) => edge.promote("web", "sha256:web"),
} satisfies Record<string, (edge: ReturnType<ModelFixture["build"]>) => Promise<unknown>>

describe(
  "crash matrix: every row ends in service, and nothing takes a service off the air",
  { concurrency: 8 },
  () => {
    POINTS.forEach((point, index) => {
      describe(nameOf(point), { concurrency: 8 }, () => {
        const cleanups: (() => void)[] = []
        after(() => cleanups.forEach((cleanup) => cleanup()))
        let origin: Promise<ModelFixture> | undefined
        for (const active of HEALTHS) {
          for (const other of HEALTHS) {
            it(`active ${active}, other ${other}`, async (t) => {
              const source = await (origin ??= reach((cleanup) => cleanups.push(cleanup), point))
              const { otherId } = await observe(source, source.reopen())
              if (!otherId && other !== "stopped") return
              const neighbour = (index + HEALTHS.indexOf(active) + HEALTHS.indexOf(other)) % 2 === 0
              // Each attempt meets every health, and each point meets every attempt.
              const row = index + HEALTHS.indexOf(active) * HEALTHS.length + HEALTHS.indexOf(other)
              const attempts = Object.entries(ATTEMPTS).filter(
                (_attempt, position) =>
                  point.undoneInVain ||
                  position === 0 ||
                  position === 1 + (row % (Object.keys(ATTEMPTS).length - 1))
              )
              for (const [name, attempt] of attempts) {
                const f = cloneModelFixture((cleanup) => t.after(cleanup), source, {
                  timing: { startupTimeoutMs: 20 },
                })
                const { model } = f
                const slots = await observe(f, model)
                model.setHealth(String(slots.active.containerId), active)
                if (slots.otherId) model.setHealth(slots.otherId, other)
                if (neighbour) model.setHealth("rum-a-g3", "stopped")
                const hadReadySlot = await hasReadySlot(f, model)
                await attempt(f.build(undefined, model)).catch((error: unknown) => {
                  assert.ok(error instanceof OrchestratorError, String(error))
                })
                if (hadReadySlot) {
                  assert.ok(await hasReadySlot(f, model), `${name} stopped the only ready slot`)
                }
                await runToTheEnd(f, model)
                assert.deepEqual(model.violations, [], `after ${name}`)

                // The neighbour was never touched, not even its stopped container.
                assert.deepEqual(model.containersOf("rum"), [
                  { containerId: "rum-a-g3", alive: !neighbour },
                ])
                assert.equal(
                  (await f.build(undefined, model).promote("rum", "sha256:r")).retired,
                  true
                )
                assert.equal(model.routedTo("rum"), "b")
              }
            })
          }
        }
      })
    })
  }
)
