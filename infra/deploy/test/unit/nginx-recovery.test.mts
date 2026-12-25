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
  model.setHealth("api-b-g4", "stopped")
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
  it("refuses while Docker cannot tell whether a slot that the decision needs is ready", async (t) => {
    const { f, model, orchestrator } = await interruptedRollback(t)
    const refuses = (containerId: string) =>
      assertUntouchedBy(
        f,
        () => model.signals,
        () => orchestrator.recover(),
        { code: SLOT_OBSERVATION_FAILED, containerId }
      )
    // The include names slot a, so it comes first; slot b only matters while a is not ready.
    model.unobservable.add("api-a-g3")
    await refuses("api-a-g3")
    model.unobservable.clear()
    model.unobservable.add("api-b-g4")
    model.setHealth("api-a-g3", "unready")
    await refuses("api-b-g4")
    model.setHealth("api-a-g3", "ready")
    assert.deepEqual(
      (await orchestrator.recover()).adopted.map(({ containerId }) => containerId),
      ["api-a-g3"]
    )
  })

  it("changes nothing when the containers of a slot cannot be listed", async (t) => {
    const f = await fixture(t)
    await crash(f, { operation: "promote", stage: "after-generation" })
    const model = f.reopen()
    model.listingFails = true
    const orchestrator = f.build(undefined, model)
    await assertUntouchedBy(
      f,
      () => model.signals,
      () => orchestrator.recover(),
      { code: SLOT_OBSERVATION_FAILED }
    )
    model.listingFails = false
    assert.deepEqual((await orchestrator.recover()).unavailable, [])
    assert.deepEqual(model.violations, [])
  })

  it("leaves the operator a way out when the probe never runs in a container that Docker reports", async (t) => {
    const f = await fixture(t)
    await crash(f, { operation: "promote", stage: "after-generation" })
    const model = f.reopen()
    model.setHealth("api-b-g4", "unavailable")
    const orchestrator = f.build(undefined, model)
    await assertUntouchedBy(
      f,
      () => model.signals,
      () => orchestrator.recover(),
      { code: SLOT_OBSERVATION_FAILED, containerId: "api-b-g4" }
    )
    // docker stop api-b-g4
    model.setHealth("api-b-g4", "stopped")
    assert.deepEqual((await orchestrator.recover()).unavailable, [])
    assert.equal(model.routedTo("api"), "a")
  })

  it("tells a probe that failed from a probe that could not run", async (t) => {
    const { f, model, orchestrator } = await interruptedRollback(t)
    model.setHealth("api-a-g3", "unavailable")
    await assertUntouchedBy(
      f,
      () => model.signals,
      () => orchestrator.recover(),
      {
        code: SLOT_OBSERVATION_FAILED,
        containerId: "api-a-g3",
      }
    )
    model.setHealth("api-a-g3", "unready")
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
    model.setHealth("api-a-g3", "stopped")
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

describe("recovery tells the operator what it could not repair", () => {
  it("alerts, and does not log a success, when no slot of a service is ready", async (t) => {
    for (const health of ["stopped", "unready", "restarting", "paused", "unavailable"] as const) {
      const f = await fixture(t)
      f.model.setHealth("rum-a-g3", health)
      const reason = { stopped: "stopped", unavailable: "unobservable" }[String(health)]
      const { unavailable } = await f.build().recover()
      const entry = {
        service: "rum",
        slot: "a",
        containerId: "rum-a-g3",
        reason: reason ?? "not_ready",
      }
      assert.deepEqual(unavailable, [entry])
      assert.deepEqual(
        f.alerts.map(({ observedAt, ...alert }) => [typeof observedAt, alert]),
        [["string", { ...entry, kind: "service-unavailable" }]]
      )
      const events = f.logs.map((log) => log["event"])
      assert.ok(events.includes("deploy.nginx.recovery-incomplete"))
      assert.equal(events.includes("deploy.nginx.recovered"), false)
    }
    const healthy = await fixture(t)
    assert.deepEqual((await healthy.build().recover()).unavailable, [])
    assert.deepEqual(healthy.alerts, [])
    assert.ok(healthy.logs.some((log) => log["event"] === "deploy.nginx.recovered"))
  })

  it("logs the output of the crashed container that it replaces before removing it", async (t) => {
    const { f, model, orchestrator } = await interruptedRollback(t)
    await orchestrator.recover()
    const log = f.logs.find((entry) => entry["event"] === "deploy.nginx.container-removed")
    assert.deepEqual(
      [log?.["container_id"], log?.["diagnostic"]],
      ["api-b-g4", "output of api-b-g4"]
    )
    assert.deepEqual(model.containersOf("api"), [{ containerId: "api-a-g3", alive: true }])
  })

  it("keeps the other running container when the chosen slot stops during the recovery itself", async (t) => {
    const f = await fixture(t)
    await crash(f, { operation: "promote", stage: "before-rename" })
    const model = f.reopen()
    const orchestrator = f.build(undefined, {
      runtime: model.runtime,
      controller: {
        ...model.controller,
        reload: async () => {
          model.setHealth("api-a-g3", "stopped")
          return model.controller.reload()
        },
      },
    })
    const interrupted = await orchestrator.recover()
    assert.deepEqual(
      interrupted.unavailable.map(({ containerId, reason }) => [containerId, reason]),
      [["api-a-g3", "stopped"]]
    )
    assert.deepEqual(
      interrupted.orphans.map(({ containerId, terminated }) => [containerId, terminated]),
      [["api-b-g4", false]]
    )
    assert.deepEqual(model.signals, [])
    assert.deepEqual((await f.build(undefined, model).recover()).unavailable, [])
    assert.equal(model.routedTo("api"), "b")
  })

  it("names the service whose repair a retirement waits for", async (t) => {
    const f = await fixture(t)
    f.model.keepStreams = true
    await f.build().promote("web", "sha256:next")
    await f.store.saveSlot({
      ...(await f.store.readService("web")).slots.a,
      retirementBlockedAt: "2026-12-24T12:00:00.000Z",
    })
    await crash(f, { operation: "promote", stage: "after-generation" })
    const model = f.reopen()
    model.finishStreams()
    const orchestrator = f.build(undefined, model)
    assert.equal((await orchestrator.retire("web")).retired, false)
    const deferred = f.logs.findLast((entry) => entry["event"] === "deploy.nginx.retire-deferred")
    assert.deepEqual(
      [deferred?.["reason"], deferred?.["service"], deferred?.["blocking_service"]],
      ["recovery_required", "web", "api"]
    )
    await orchestrator.recover()
    assert.equal((await orchestrator.retire("web")).retired, true)
    assert.deepEqual(model.violations, [])
  })
})

describe("a failed switch is not undone towards a slot that is not ready", () => {
  for (const operation of ["promote", "rollback"] as const) {
    it(`${operation}: leaves the ready target on the air and lets recover() complete the switch`, async (t) => {
      for (const target of ["ready", "unavailable"] as const) {
        const f = await fixture(t)
        const [from, to] =
          operation === "promote" ? ["api-a-g3", "api-b-g4"] : ["api-b-g4", "api-a-g3"]
        if (operation === "rollback") {
          f.model.keepStreams = true
          await f.build().promote("api", "sha256:next")
          f.model.finishStreams()
        }
        const orchestrator = f.build((stage) => {
          if (stage !== "after-generation") return
          f.model.setHealth(from, "unready")
          f.model.setHealth(to, target)
          throw new Error("injected")
        })
        await assert.rejects(
          () =>
            operation === "promote"
              ? orchestrator.promote("api", "sha256:next")
              : orchestrator.rollback("api"),
          failsAt("worker-generation")
        )
        const alert = f.alerts.at(-1)
        assert.equal(alert?.kind, "failed-target-left-running")
        assert.equal("reason" in alert && alert.reason, "previous_slot_not_ready")
        assert.equal(f.model.answers("api"), true)
        assert.deepEqual(f.model.signals, [])

        f.model.setHealth(to, "ready")
        const recovered = await f.build().recover()
        assert.deepEqual(recovered.unavailable, [])
        assert.deepEqual(
          recovered.adopted.map(({ containerId }) => containerId),
          [to]
        )
        f.model.finishStreams()
        assert.equal((await f.build().retire("api")).retired, true)
        assert.deepEqual(f.model.violations, [])
      }
    })
  }

  it("rollback() refuses a previous slot that runs without being ready, before touching anything", async (t) => {
    for (const health of ["unready", "restarting", "paused"] as const) {
      const f = await fixture(t)
      f.model.keepStreams = true
      await f.build().promote("api", "sha256:next")
      f.model.setHealth("api-a-g3", health)
      const reloads = f.model.reloadCalls
      await assertUntouchedBy(
        f,
        () => f.model.signals,
        () => f.build().rollback("api"),
        { code: "rollback_slot_not_ready", containerId: "api-a-g3" }
      )
      assert.equal(f.model.reloadCalls, reloads)
    }
  })
})

describe("a promotion never shares its slot nor its proof", () => {
  it("gives way to a container that appears in the slot while the new one becomes ready", async (t) => {
    const f = await fixture(t)
    const late = { service: "api", slot: "b", digest: "sha256:late", generation: 4 } as const
    const orchestrator = f.build((stage) => {
      if (stage === "after-ready") f.model.addContainer({ ...late, containerId: "api-b-late" })
    })
    await assert.rejects(
      () => orchestrator.promote("api", "sha256:next"),
      (error: unknown) =>
        error instanceof OrchestratorError &&
        error.code === ORPHAN_SLOT_CONTAINER &&
        String(error.details["containerIds"]) === "api-b-late"
    )
    assert.equal(f.model.reloadCalls, 0)
    assert.deepEqual(f.model.signals, ["api-b-g4"])
    assert.equal(f.model.routedTo("api"), "a")
  })

  it("does not take the workers of another master for the generation that it reloaded", async (t) => {
    const f = await fixture(t)
    let replaced = false
    const orchestrator = f.build(undefined, {
      runtime: f.model.runtime,
      controller: {
        ...f.model.controller,
        reload: async () => {
          const result = await f.model.controller.reload()
          if (!replaced) f.model.replaceMaster()
          replaced = true
          return result
        },
      },
    })
    await assert.rejects(
      () => orchestrator.promote("api", "sha256:next"),
      failsAt("worker-generation")
    )
    assert.equal(f.model.routedTo("api"), "a")
    assert.deepEqual(f.model.signals, ["api-b-g4"])
    assert.deepEqual(f.model.violations, [])
  })
})

describe("the previous version is not stopped while the new one is down", () => {
  it("defers the retirement inside the promotion itself, and rollback() takes the traffic back", async (t) => {
    const f = await fixture(t)
    const orchestrator = f.build((stage) => {
      if (stage === "before-wait-workers") f.model.setHealth("api-b-g4", "stopped")
    })
    const promoted = await orchestrator.promote("api", "sha256:next")
    assert.deepEqual([promoted.retired, promoted.drainingSlot], [false, "a"])
    assert.deepEqual(f.model.signals, [])
    const deferred = f.logs.findLast((entry) => entry["event"] === "deploy.nginx.retire-deferred")
    assert.equal(deferred?.["reason"], "active_slot_not_ready")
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
      const log = f.logs.find((entry) => entry["event"] === "deploy.nginx.container-removed")
      assert.equal(log?.["diagnostic"], "output of api-b-g4", stage)
    }
  })

  it("keeps an unready target's cause in the error after removing it", async (t) => {
    const f = await fixture(t)
    const orchestrator = f.build((stage) => {
      if (stage === "before-start") f.model.nextHealth = "unready"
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
