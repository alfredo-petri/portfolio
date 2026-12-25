import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it, type TestContext } from "node:test"

import {
  ORPHAN_SLOT_CONTAINER,
  OrchestratorError,
  RECOVERY_SLOT_NOT_READY,
  SLOT_OBSERVATION_FAILED,
} from "../../state.mts"
import { crash, createModelFixture, failsAt, type ModelFixture } from "../helpers/model-fixture.mts"

const fixture = (t: TestContext) => createModelFixture((cleanup) => t.after(cleanup))

// A rollback killed after the switch, whose recorded active container (b) then stopped.
const interruptedRollback = async (t: TestContext) => {
  const f = await fixture(t)
  f.model.keepStreams = true
  await f.build().promote("api", "sha256:next")
  await crash(f, { operation: "rollback", stage: "after-rename" })
  const model = f.reopen()
  model.stopContainer("api-b-g4")
  return { f, model, orchestrator: f.build(undefined, model) }
}

const assertUntouchedBy = async (
  f: ModelFixture,
  signals: () => readonly string[],
  run: () => Promise<unknown>,
  expected: { readonly code: string; readonly reason?: string; readonly containerId?: string }
) => {
  const read = async () => [
    readFileSync(f.includePath, "utf8"),
    JSON.stringify(await f.store.readService("api")),
    signals().join(),
  ]
  const before = await read()
  await assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof OrchestratorError)
    assert.equal(error.code, expected.code, error.message)
    if (expected.reason) assert.equal(error.details["reason"], expected.reason)
    if (expected.containerId) assert.equal(error.details["containerId"], expected.containerId)
    return true
  })
  assert.deepEqual(await read(), before, "a refusal changes nothing")
}

describe("recover() decides only from what it could observe", () => {
  it("refuses while Docker cannot tell whether the recorded active container runs", async (t) => {
    const { f, model, orchestrator } = await interruptedRollback(t)
    model.unobservable.add("api-b-g4")
    await assertUntouchedBy(
      f,
      () => model.signals,
      () => orchestrator.recover(),
      {
        code: SLOT_OBSERVATION_FAILED,
        containerId: "api-b-g4",
      }
    )
    model.unobservable.clear()
    assert.deepEqual(
      (await orchestrator.recover()).adopted.map(({ containerId }) => containerId),
      ["api-a-g3"]
    )
  })

  it("tells a probe that failed from a probe that could not run", async (t) => {
    const { f, model, orchestrator } = await interruptedRollback(t)
    model.setProbe("api-a-g3", "unavailable")
    await assertUntouchedBy(
      f,
      () => model.signals,
      () => orchestrator.recover(),
      {
        code: SLOT_OBSERVATION_FAILED,
        containerId: "api-a-g3",
      }
    )
    model.setProbe("api-a-g3", "unready")
    await assertUntouchedBy(
      f,
      () => model.signals,
      () => orchestrator.recover(),
      {
        code: RECOVERY_SLOT_NOT_READY,
        reason: "probe_failed",
        containerId: "api-a-g3",
      }
    )
  })

  it("does not adopt a slot that may have been signalled or that nothing identifies", async (t) => {
    for (const reason of ["signalled", "unidentified"] as const) {
      const { f, model, orchestrator } = await interruptedRollback(t)
      const { a } = (await f.store.readService("api")).slots
      await f.store.saveSlot(
        reason === "signalled"
          ? { ...a, terminationSentAt: "2026-12-24T12:00:00.000Z" }
          : { ...a, digest: null }
      )
      await assertUntouchedBy(
        f,
        () => model.signals,
        () => orchestrator.recover(),
        {
          code: RECOVERY_SLOT_NOT_READY,
          reason,
          containerId: "api-a-g3",
        }
      )
    }
  })

  it("refuses to choose between two running containers of the same slot", async (t) => {
    const f = await fixture(t)
    await crash(f, { operation: "promote", stage: "after-rename" })
    const model = f.reopen()
    model.stopContainer("api-a-g3")
    model.addContainer({
      service: "api",
      slot: "b",
      digest: "sha256:other",
      generation: 9,
      containerId: "api-b-g9",
    })
    const orchestrator = f.build(undefined, model)
    await assertUntouchedBy(
      f,
      () => model.signals,
      () => orchestrator.recover(),
      {
        code: ORPHAN_SLOT_CONTAINER,
      }
    )
  })

  it("rollback() and retire() do not take a failed observation for a stopped container", async (t) => {
    const f = await fixture(t)
    f.model.keepStreams = true
    const orchestrator = f.build()
    await orchestrator.promote("api", "sha256:next")
    f.model.finishStreams()
    f.model.unobservable.add("api-a-g3")
    await assertUntouchedBy(
      f,
      () => f.model.signals,
      () => orchestrator.rollback("api"),
      {
        code: SLOT_OBSERVATION_FAILED,
      }
    )
    f.model.unobservable.clear()
    f.model.unobservable.add("api-b-g4")
    assert.equal((await orchestrator.retire("api")).retired, false)
    const deferred = f.logs.findLast((entry) => entry["event"] === "deploy.nginx.retire-deferred")
    assert.equal(deferred?.["reason"], "slot_unobservable")
    assert.deepEqual(f.model.signals, [])
    f.model.unobservable.clear()
    assert.equal((await orchestrator.retire("api")).retired, true)
  })
})

describe("the previous version is not stopped while the new one is down", () => {
  it("defers the retirement inside the promotion itself, and rollback() takes the traffic back", async (t) => {
    const f = await fixture(t)
    const orchestrator = f.build((stage) => {
      if (stage === "before-wait-workers") f.model.stopContainer("api-b-g4")
    })
    const promoted = await orchestrator.promote("api", "sha256:next")
    assert.deepEqual([promoted.retired, promoted.drainingSlot], [false, "a"])
    assert.deepEqual(f.model.signals, [])
    const deferred = f.logs.findLast((entry) => entry["event"] === "deploy.nginx.retire-deferred")
    assert.equal(deferred?.["reason"], "active_slot_not_alive")
    assert.equal((await orchestrator.rollback("api")).retired, true)
    assert.equal(f.model.routedTo("api"), "a")
    assert.deepEqual(f.model.signals, [])
    assert.deepEqual(f.model.containersOf("api"), [{ containerId: "api-a-g3", alive: true }])
  })
})

describe("stopped containers do not stay behind", () => {
  it("removes the target of a failed promotion at any stage and keeps its diagnostic", async (t) => {
    for (const stage of ["after-ready", "before-active-test", "after-generation"] as const) {
      const f = await fixture(t)
      const orchestrator = f.build((current) => {
        if (current === stage) throw new Error("injected")
      })
      await assert.rejects(() => orchestrator.promote("api", "sha256:next"))
      assert.deepEqual(f.model.containersOf("api"), [{ containerId: "api-a-g3", alive: true }])
      const log = f.logs.find((entry) => entry["event"] === "deploy.nginx.failed-target-stopped")
      assert.equal(log?.["diagnostic"], "container=api-b-g4", stage)
    }
  })

  it("keeps an unready target's cause in the error after removing it", async (t) => {
    const f = await fixture(t)
    const orchestrator = f.build((stage) => {
      if (stage === "before-start") f.model.nextProbe = "unready"
    })
    await assert.rejects(
      () => orchestrator.promote("api", "sha256:next"),
      (error: unknown) => failsAt("readiness")(error) && /did not become ready/.test(String(error))
    )
    assert.deepEqual(f.model.containersOf("api"), [{ containerId: "api-a-g3", alive: true }])
  })

  it("retries by recorded ID, before the record is replaced, a container that no label lists", async (t) => {
    const f = await fixture(t)
    const attempts: string[] = []
    const orchestrator = f.build(undefined, {
      controller: f.model.controller,
      runtime: {
        ...f.model.runtime,
        removeStopped: async ({ recorded }) => {
          attempts.push(...recorded)
          return { removed: [], failures: [] }
        },
      },
    })
    await orchestrator.promote("api", "sha256:next")
    const once = attempts.filter((id) => id === "api-a-g3").length
    await orchestrator.promote("api", "sha256:second")
    assert.equal(attempts.filter((id) => id === "api-a-g3").length, once + 1)
  })

  it("removes in later promotions what a crash or a failed removal left, whatever the state still names", async (t) => {
    for (const cause of ["crash", "failure"] as const) {
      const f = await fixture(t)
      let model = f.model
      if (cause === "crash") {
        f.model.keepStreams = true
        await f.build().promote("api", "sha256:next")
        f.model.finishStreams()
        await crash(f, { operation: "retire", stage: "after-retired" })
        model = f.reopen()
      } else {
        model.removalFails = true
        await f.build().promote("api", "sha256:next")
        assert.ok(
          f.logs.some(
            (entry) =>
              entry["event"] === "deploy.nginx.container-remove-failed" &&
              entry["container_id"] === "api-a-g3"
          )
        )
      }
      // The first promotion after it overwrites the record of slot a while removals still fail.
      model.removalFails = true
      const orchestrator = f.build(undefined, model)
      assert.equal((await orchestrator.promote("api", "sha256:second")).retired, true)
      assert.equal(model.containersOf("api").length, 3, cause)
      model.removalFails = false
      await orchestrator.promote("api", "sha256:third")
      const { b } = await f.api()
      assert.deepEqual(model.containersOf("api"), [{ containerId: b.containerId, alive: true }])
      assert.deepEqual(model.violations, [])
    }
  })
})
