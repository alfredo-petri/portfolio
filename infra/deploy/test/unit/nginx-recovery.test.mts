import assert from "node:assert/strict"
import { chmodSync, readFileSync, writeFileSync } from "node:fs"
import { describe, it, type TestContext } from "node:test"

import {
  ORPHAN_SLOT_CONTAINER,
  OrchestratorError,
  RECOVERY_REQUIRED,
  RECOVERY_SLOT_NOT_READY,
  SLOT_OBSERVATION_FAILED,
  renderUpstreams,
} from "../../state.mts"
import {
  assertUninterrupted,
  crash,
  createModelFixture,
  failsAt,
  type ModelFixture,
} from "../helpers/model-fixture.mts"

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

describe("what was checked early is checked again before it is used", () => {
  // The API is on the air in slot b, while the include and the state say a.
  const apiOnTheOtherSlot = async (t: TestContext) => {
    const f = await fixture(t)
    let reloads = 0
    const reload = async () =>
      ++reloads === 1 ? f.model.controller.reload() : { ok: false, output: "injected" }
    const failing = f.build(
      (stage) => {
        if (stage === "after-generation") throw new Error("injected")
      },
      { runtime: f.model.runtime, controller: { ...f.model.controller, reload } }
    )
    await assert.rejects(() => failing.promote("api", "sha256:next"))
    assert.equal(f.model.routedTo("api"), "b")
    return f
  }

  it("does not reload when the target stopped after its readiness", async (t) => {
    for (const operation of ["promote", "rollback"] as const) {
      const f = await fixture(t)
      const [from, target] =
        operation === "promote" ? (["a", "api-b-g4"] as const) : (["b", "api-a-g3"] as const)
      if (operation === "rollback") {
        f.model.keepStreams = true
        await f.build().promote("api", "sha256:next")
        f.model.finishStreams()
      }
      const reloads = f.model.reloadCalls
      const edge = f.build((stage) => {
        if (stage === "before-reload") f.model.setHealth(target, "stopped")
      })
      await assert.rejects(
        () => (operation === "promote" ? edge.promote("api", "sha256:new") : edge.rollback("api")),
        failsAt("readiness")
      )
      assert.equal(f.model.reloadCalls, reloads)
      assert.equal(f.model.routedTo("api"), from)
      assert.deepEqual([...f.model.violations, ...f.model.signals], [])
      assert.deepEqual(f.alerts, [], "the service was never off the air")
    }
  })

  it("refuses without switching when a neighbour stops while the target starts", async (t) => {
    const f = await apiOnTheOtherSlot(t)
    const include = readFileSync(f.includePath, "utf8")
    const reloads = f.model.reloadCalls
    const edge = f.build((stage) => {
      if (stage === "after-ready") f.model.setHealth("api-a-g3", "stopped")
    })
    await assert.rejects(
      () => edge.promote("web", "sha256:new"),
      (error: unknown) =>
        error instanceof OrchestratorError &&
        error.code === RECOVERY_REQUIRED &&
        error.details["service"] === "api"
    )
    assert.equal(f.model.reloadCalls, reloads)
    assert.equal(readFileSync(f.includePath, "utf8"), include)
    assert.deepEqual([f.model.routedTo("api"), f.model.routedTo("web")], ["b", "a"])
    assert.deepEqual(f.model.containersOf("web"), [{ containerId: "web-a-g3", alive: true }])
    assert.deepEqual(f.model.violations, [])
  })

  it("recover() does not reload when the chosen slot stops after the decision", async (t) => {
    const f = await apiOnTheOtherSlot(t)
    const reloads = f.model.reloadCalls
    const edge = f.build(undefined, {
      runtime: f.model.runtime,
      controller: {
        ...f.model.controller,
        testActive: async () => {
          f.model.setHealth("api-a-g3", "stopped")
          return f.model.controller.testActive()
        },
      },
    })
    await assert.rejects(
      () => edge.recover(),
      (error: unknown) => error instanceof OrchestratorError && error.code === RECOVERY_REQUIRED
    )
    assert.equal(f.model.reloadCalls, reloads)
    assert.equal(f.model.routedTo("api"), "b")
    assert.deepEqual((await f.build().recover()).unavailable, [])
    assert.equal(f.model.routedTo("api"), "b")
    assert.deepEqual([...f.model.violations, ...f.model.signals], [])
  })

  it("retire() does not reload when a neighbour changes while the master settles", async (t) => {
    const f = await apiOnTheOtherSlot(t)
    f.model.keepStreams = true
    await f.build().promote("web", "sha256:next")
    f.model.finishStreams()
    // That promotion moved the API back to slot a; put it on the air in slot b again.
    const include = readFileSync(f.includePath, "utf8")
    writeFileSync(f.includePath, include.replace("api/a.sock", "api/b.sock"))
    f.model.replaceMaster()
    writeFileSync(f.includePath, include)
    const { a } = (await f.store.readService("web")).slots
    await f.store.saveSlot({ ...a, retirementBlockedAt: "2026-12-25T00:00:00.000Z" })
    const reloads = f.model.reloadCalls
    const edge = f.build(undefined, {
      runtime: f.model.runtime,
      controller: {
        ...f.model.controller,
        workers: async () => {
          f.model.setHealth("api-a-g3", "stopped")
          return f.model.controller.workers()
        },
      },
    })
    assert.equal((await edge.retire("web")).retired, false)
    const deferred = f.logs.findLast((entry) => entry["event"] === "deploy.nginx.retire-deferred")
    assert.deepEqual(
      [deferred?.["reason"], deferred?.["blocking_service"]],
      ["recovery_required", "api"]
    )
    assert.equal(f.model.reloadCalls, reloads)
    assert.equal(f.model.routedTo("api"), "b")
    assert.deepEqual(f.model.violations, [])
  })

  it("rollback() refuses before touching anything while a neighbour needs recover()", async (t) => {
    for (const previous of ["draining", "retired"] as const) {
      const f = await fixture(t)
      f.model.keepStreams = previous === "draining"
      await f.build().promote("web", "sha256:next")
      f.model.finishStreams()
      await crash(f, { operation: "promote", stage: "after-generation" })
      const model = f.reopen()
      model.finishStreams()
      const route = model.routedTo("web")
      // The state and the include of the API agree again, but it is on the air in slot b.
      writeFileSync(
        f.includePath,
        renderUpstreams({
          web: await f.store.readService("web"),
          api: await f.store.readService("api"),
          rum: await f.store.readService("rum"),
        })
      )
      model.setHealth("api-a-g3", "stopped")
      const web = async () => JSON.stringify(await f.store.readService("web"))
      const before = [await web(), readFileSync(f.modelFile, "utf8")]
      await assertUntouchedBy(
        f,
        () => model.signals,
        () => f.build(undefined, model).rollback("web"),
        { code: RECOVERY_REQUIRED }
      )
      assert.deepEqual([await web(), readFileSync(f.modelFile, "utf8")], before, previous)
      assert.deepEqual([model.routedTo("web"), model.routedTo("api")], [route, "b"])
    }
  })
})

describe("a service that is down at the end is reported, whatever the operation did", () => {
  it("promote() and retire() say so for any health of the previous slot", async (t) => {
    for (const previous of ["ready", "unready", "stopped"] as const) {
      const f = await fixture(t)
      const edge = f.build((stage) => {
        if (stage !== "before-wait-workers") return
        f.model.setHealth("api-b-g4", "stopped")
        f.model.setHealth("api-a-g3", previous)
      })
      const entry = { service: "api", slot: "b", containerId: "api-b-g4", reason: "stopped" }
      const promoted = await edge.promote("api", "sha256:next")
      assert.deepEqual([promoted.alert, promoted.unavailable], [true, [entry]], previous)
      assert.equal(promoted.retired, previous !== "ready")
      const alerts = f.alerts.splice(0)
      assert.deepEqual(
        alerts.map(({ kind }) => kind),
        ["service-unavailable"]
      )
      const retired = await f.build().retire("api")
      assert.deepEqual([retired.alert, retired.unavailable], [true, [entry]])
      assert.equal(f.alerts[0]?.kind, "service-unavailable")

      // The documented way out.
      const recovered = await f.build().recover()
      assert.equal(recovered.unavailable.length, previous === "ready" ? 0 : 1)
      assert.equal((await f.build().retire("api")).retired, true)
      assert.deepEqual((await f.build().promote("api", "sha256:fix")).unavailable, [])
      assert.equal(f.model.answers("api"), true)
    }
  })

  it("keeps the ready target of a failed switch when the previous slot stops meanwhile", async (t) => {
    const f = await fixture(t)
    const edge = f.build((stage) => {
      if (stage !== "after-candidate-test") return
      f.model.setHealth("api-a-g3", "stopped")
      throw new Error("injected")
    })
    await assert.rejects(() => edge.promote("api", "sha256:next"))
    assert.deepEqual(f.model.signals, [])
    const alert = f.alerts.find(({ kind }) => kind === "failed-target-left-running")
    assert.equal(alert && "reason" in alert && alert.reason, "previous_slot_not_ready")
    assert.deepEqual((await f.build().recover()).unavailable, [])
    assert.equal(f.model.routedTo("api"), "b")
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
      // Without a record or an intent, the old stopped container is not ours to remove.
      assert.ok(model.containersOf("api").some(({ containerId }) => containerId === "api-a-g3"))
      assert.ok(f.logs.some((entry) => entry["event"] === "deploy.nginx.container-unproven"))
      model.forgetContainer("api-a-g3")
      assert.deepEqual(
        model.containersOf("api").filter(({ alive }) => alive),
        [{ containerId: b.containerId, alive: true }]
      )
      assert.deepEqual(model.violations, [])
    }
  })
})

describe("the failed target stays while nothing else serves", () => {
  it("also when another container appeared in its slot", async (t) => {
    const f = await fixture(t)
    const late = { service: "api", slot: "b", digest: "sha256:late", generation: 4 } as const
    const edge = f.build((stage) => {
      if (stage !== "after-ready") return
      f.model.addContainer({ ...late, containerId: "api-b-late" })
      f.model.setHealth("api-a-g3", "stopped")
    })
    await assert.rejects(
      () => edge.promote("api", "sha256:next"),
      (error: unknown) => error instanceof OrchestratorError && error.code === ORPHAN_SLOT_CONTAINER
    )
    assert.deepEqual(f.model.signals, [])
    const alert = f.alerts.find(({ kind }) => kind === "failed-target-left-running")
    assert.equal(alert && "reason" in alert && alert.reason, "previous_slot_not_ready")

    // The documented way out: the operator keeps the older of the two, and recover() adopts it.
    await assert.rejects(() => f.build().recover(), /more than one container runs in/)
    f.model.setHealth("api-b-late", "stopped")
    assert.deepEqual((await f.build().recover()).unavailable, [])
    assert.equal(f.model.routedTo("api"), "b")
  })
})

describe("a neighbour is reported when an operation costs it the air", () => {
  // The API is on the air in slot b, while the include and the state say a, which is ready too.
  const apiOnTheOtherSlot = async (t: TestContext) => {
    const f = await fixture(t)
    let reloads = 0
    const reload = async () =>
      ++reloads === 1 ? f.model.controller.reload() : { ok: false, output: "injected" }
    const failing = f.build(
      (stage) => {
        if (stage === "after-generation") throw new Error("injected")
      },
      { runtime: f.model.runtime, controller: { ...f.model.controller, reload } }
    )
    await assert.rejects(() => failing.promote("api", "sha256:next"))
    assert.equal(f.model.routedTo("api"), "b")
    f.alerts.splice(0)
    return f
  }
  const outages = (f: ModelFixture) =>
    f.alerts.flatMap((alert) =>
      alert.kind === "service-unavailable"
        ? [`${alert.service}/${alert.slot} ${alert.containerId} ${alert.reason}`]
        : []
    )

  it("alerts when the failed switch had already moved it to a slot that stopped", async (t) => {
    const f = await apiOnTheOtherSlot(t)
    const edge = f.build((stage) => {
      if (stage !== "after-generation") return
      f.model.setHealth("api-a-g3", "stopped")
      throw new Error("injected")
    })
    await assert.rejects(() => edge.promote("web", "sha256:new"), failsAt("worker-generation"))
    assert.equal(f.model.routedTo("web"), "a")
    assert.deepEqual(outages(f), ["api/a api-a-g3 stopped"])
    assert.deepEqual((await f.build().recover()).unavailable, [])
    assert.equal(f.model.routedTo("api"), "b")
  })

  it("does not reload to undo a switch that never reloaded when that would take it off the air", async (t) => {
    const f = await apiOnTheOtherSlot(t)
    const reloads = f.model.reloadCalls
    const edge = f.build((stage) => {
      if (stage !== "before-reload") return
      // A worker replaced by the master may have loaded the target, so the include alone is no proof.
      f.model.crashWorkers()
      f.model.setHealth("api-a-g3", "stopped")
      throw new Error("injected")
    })
    await assert.rejects(() => edge.promote("web", "sha256:new"), failsAt("reload"))
    assert.equal(f.model.reloadCalls, reloads)
    assert.deepEqual([f.model.routedTo("api"), f.model.routedTo("web")], ["b", "a"])
    assert.deepEqual([...f.model.violations, ...f.model.signals], [])
    const alert = f.alerts.find(({ kind }) => kind === "failed-target-left-running")
    assert.equal(alert && "reason" in alert && alert.reason, "recovery_required")
    assert.deepEqual((await f.build().recover()).unavailable, [])
    assert.deepEqual([f.model.routedTo("api"), f.model.routedTo("web")], ["b", "a"])
  })

  it("reports a coherent neighbour that goes down during any operation, and only then", async (t) => {
    const operations = {
      promote: (edge: ReturnType<ModelFixture["build"]>) => edge.promote("api", "sha256:new"),
      rollback: (edge: ReturnType<ModelFixture["build"]>) => edge.rollback("api"),
      retire: (edge: ReturnType<ModelFixture["build"]>) => edge.retire("api"),
    }
    for (const [name, operate] of Object.entries(operations)) {
      for (const when of ["during", "before"] as const) {
        const f = await fixture(t)
        if (name !== "promote") {
          f.model.keepStreams = true
          await f.build().promote("api", "sha256:next")
          f.model.finishStreams()
          f.model.keepStreams = false
        }
        if (when === "before") f.model.setHealth("web-a-g3", "stopped")
        const edge = f.build((stage) => {
          if (stage === (name === "retire" ? "before-terminate" : "before-wait-workers")) {
            f.model.setHealth("web-a-g3", "stopped")
          }
        })
        const result = await operate(edge)
        const entry = { service: "web", slot: "a", containerId: "web-a-g3", reason: "stopped" }
        const expected = when === "during" ? [entry] : []
        assert.deepEqual([result.unavailable, result.alert], [expected, when === "during"], name)
        assert.equal(outages(f).length, expected.length)
      }
    }
  })

  it("alerts for it when the operation itself fails", async (t) => {
    const f = await fixture(t)
    const edge = f.build((stage) => {
      if (stage !== "after-generation") return
      f.model.setHealth("rum-a-g3", "unready")
      throw new Error("injected")
    })
    await assert.rejects(() => edge.promote("api", "sha256:next"))
    assert.deepEqual(outages(f), ["rum/a rum-a-g3 not_ready"])
  })
})

describe("recover() says whether something is down, also when it fails", () => {
  const outages = (f: ModelFixture) =>
    f.alerts.filter(({ kind }) => kind === "service-unavailable").map(({ service }) => service)
  const refusing = (f: ModelFixture) => ({
    runtime: f.model.runtime,
    controller: {
      ...f.model.controller,
      testActive: async () => ({ ok: false, output: "injected" }),
    },
  })

  it("returns alert like the other operations", async (t) => {
    const f = await fixture(t)
    assert.equal((await f.build().recover()).alert, false)
    f.model.setHealth("web-a-g3", "stopped")
    const recovered = await f.build().recover()
    assert.deepEqual([recovered.alert, recovered.unavailable.length], [true, 1])
  })

  it("alerts when it fails with a service down, and is silent about the ones that serve", async (t) => {
    const f = await fixture(t)
    f.model.setHealth("web-a-g3", "stopped")
    await assert.rejects(() => f.build(undefined, refusing(f)).recover(), failsAt("active-test"))
    assert.deepEqual(outages(f), ["web"])
  })

  it("alerts when the slot that the include names is down, although the recorded one is ready", async (t) => {
    const f = await fixture(t)
    await crash(f, { operation: "promote", stage: "after-generation" })
    const model = f.reopen()
    model.setHealth("api-b-g4", "stopped")
    const controller = refusing(f).controller
    const edge = f.build(undefined, { runtime: model.runtime, controller })
    await assert.rejects(() => edge.recover(), failsAt("active-test"))
    assert.equal(model.answers("api"), false)
    assert.deepEqual(outages(f), ["api"])
  })

  it("does not alert for a service that it had already brought back when it failed", async (t) => {
    const f = await fixture(t)
    await crash(f, { operation: "promote", stage: "before-reload" })
    const model = f.reopen()
    model.setHealth("api-a-g3", "stopped")
    f.failSaves((path) => path.endsWith("api-state.json") && model.routedTo("api") === "b")
    await assert.rejects(() => f.build(undefined, model).recover(), /ENOSPC/)
    assert.equal(model.routedTo("api"), "b")
    assert.deepEqual(outages(f), [])
  })

  it("alerts when it could not prove the slot that it chose for a service that was down", async (t) => {
    for (const failure of ["active-test", "recover-generation"] as const) {
      const f = await fixture(t)
      await crash(f, { operation: "promote", stage: "before-reload" })
      const model = f.reopen()
      model.setHealth("api-a-g3", "stopped")
      const controller =
        failure === "active-test"
          ? refusing(f).controller
          : { ...model.controller, reload: async () => ({ ok: false, output: "injected" }) }
      const edge = f.build(undefined, { runtime: model.runtime, controller })
      await assert.rejects(() => edge.recover(), failsAt(failure))
      assert.equal(model.answers("api"), false)
      assert.deepEqual(outages(f), ["api"], failure)
      assert.deepEqual((await f.build(undefined, model).recover()).unavailable, [])
      assert.equal(model.routedTo("api"), "b")
    }
  })
})

describe("an unrecorded container is only touched with proof that it is ours", () => {
  it("recover() on behalf of init() removes no container outside the state, alive or stopped, and reports stopped ones", async (t) => {
    for (const alive of [false, true]) {
      const f = await fixture(t)
      const stray = { service: "api", slot: "b", digest: "sha256:x", generation: 9 } as const
      const model = f.reopen()
      model.addContainer({ ...stray, containerId: "stray" })
      if (!alive) model.setHealth("stray", "stopped")
      // No state names it and no intent guards its slot.
      const orchestrator = f.build(undefined, model)
      if (alive) {
        await assertUntouchedBy(
          f,
          () => model.signals,
          () => orchestrator.recover({ touchUnrecorded: false }),
          { code: ORPHAN_SLOT_CONTAINER }
        )
      } else {
        const recovered = await orchestrator.recover({ touchUnrecorded: false })
        assert.deepEqual(
          recovered.orphans.map(({ containerId, terminated }) => [containerId, terminated]),
          [["stray", false]]
        )
        assert.equal(recovered.alert, true)
        assert.ok(model.containersOf("api").some(({ containerId }) => containerId === "stray"))
      }
    }
  })

  it("recover() removes a stopped container only when the intent of its dead operation guards the slot", async (t) => {
    const f = await fixture(t)
    const stray = { service: "api", slot: "b", digest: "sha256:x", generation: 9 } as const
    f.model.addContainer({ ...stray, containerId: "stray" })
    f.model.setHealth("stray", "stopped")
    const edge = f.build()
    // Without a guard it stays and is reported.
    const unproven = await edge.recover()
    assert.deepEqual(
      unproven.orphans.map(({ containerId, terminated }) => [containerId, terminated]),
      [["stray", false]]
    )
    assert.ok(f.model.containersOf("api").some(({ containerId }) => containerId === "stray"))
    // The intent recorded before creating it proves it is ours.
    const { b } = (await f.store.readService("api")).slots
    await f.store.saveSlot({ ...b, retirementBlockedAt: "2026-01-01T00:00:00.000Z" })
    const proven = await f.build().recover()
    assert.equal(proven.alert, false)
    assert.deepEqual(f.model.containersOf("api"), [{ containerId: "api-a-g3", alive: true }])
  })
})

describe("a live container that no state records in a retired slot", () => {
  const stray = { service: "api", slot: "b", digest: "sha256:x", generation: 9 } as const

  // The names are those of the containers of the state, with something after them.
  for (const name of ["api-a-g3-stray", "api-a-g30"]) {
    it(`is not ended because its name begins like a recorded one: ${name}`, async (t) => {
      const f = await fixture(t)
      f.model.addContainer({ ...stray, containerId: name })
      for (let round = 0; round < 2; round++) {
        const recovered = await f.build().recover()
        assert.deepEqual(
          recovered.orphans.map(({ containerId, terminated, reason }) => [
            ...[containerId, terminated, reason],
          ]),
          [[name, false, "not_recorded"]]
        )
        assert.equal(recovered.alert, true)
      }
      assert.deepEqual(f.model.signals, [])
      await assert.rejects(() => f.build().promote("api", "sha256:4"), {
        code: ORPHAN_SLOT_CONTAINER,
      })
      // The way out of the guide: stop, remove, recover and only then promote.
      f.model.setHealth(name, "stopped")
      f.model.forgetContainer(name)
      assert.equal((await f.build().recover()).alert, false)
      assert.equal((await f.build().promote("api", "sha256:4")).retired, true)
      assertUninterrupted(f)
    })
  }

  it("is only called not_recorded when nothing else keeps it, so that ending it is safe", async (t) => {
    const f = await fixture(t)
    f.model.addContainer({ ...stray, containerId: "stray" })
    f.model.keepStreams = true
    const reasonOf = async () => (await f.build().recover()).orphans[0]?.reason
    assert.equal(await reasonOf(), "old_worker_pids_alive")
    f.model.keepStreams = false
    f.model.finishStreams()
    assert.equal(await reasonOf(), "not_recorded")
    const { b } = (await f.store.readService("api")).slots
    await f.store.saveSlot({ ...b, retirementBlockedAt: "2026-01-01T00:00:00.000Z" })
    const { runtime, controller } = f.model
    const terminate = async () => false
    const refusing = f.build(undefined, { controller, runtime: { ...runtime, terminate } })
    assert.equal((await refusing.recover()).orphans[0]?.reason, "termination_failed")
    assert.equal((await f.build().recover()).orphans[0]?.terminated, true)
  })
})

describe("an include that cannot be read", () => {
  it("is not an absent one: recover() decides nothing without it", async (t) => {
    const f = await fixture(t)
    f.model.keepStreams = true
    await f.build().promote("api", "sha256:4")
    f.model.setHealth("api-b-g4", "stopped")
    const before = JSON.stringify(await f.api())
    assert.equal(JSON.parse(before).a.state, "draining")
    chmodSync(f.paths.portfolioDir, 0)
    try {
      await assert.rejects(() => f.build().recover(), { code: "EACCES" })
    } finally {
      chmodSync(f.paths.portfolioDir, 0o700)
    }
    assert.equal(JSON.stringify(await f.api()), before)
    assert.equal((await f.build().recover()).adopted[0]?.containerId, "api-a-g3")
  })
})

describe("recover() on behalf of init()", () => {
  it("stops nothing and changes nothing when a container appeared that nobody authorized it to end", async (t) => {
    for (const recorded of ["ready", "stopped"] as const) {
      const f = await fixture(t)
      f.model.setHealth("api-a-g3", recorded)
      const stray = { service: "api", slot: "b", digest: "sha256:x", generation: 9 } as const
      f.model.addContainer({ ...stray, containerId: "stray" })
      const reloads = f.model.reloadCalls
      await assertUntouchedBy(
        f,
        () => f.model.signals,
        () => f.build().recover({ touchUnrecorded: false }),
        { code: ORPHAN_SLOT_CONTAINER }
      )
      assert.equal(f.model.reloadCalls, reloads)
      f.model.setHealth("api-a-g3", "ready")
      if (recorded === "stopped") {
        // Without proof of its origin the stray is reported, not stopped.
        const unproven = await f.build().recover()
        assert.deepEqual(
          unproven.orphans.map(({ containerId, terminated }) => [containerId, terminated]),
          [["stray", false]]
        )
        assert.equal(unproven.alert, true)
      }
      const { b } = (await f.store.readService("api")).slots
      await f.store.saveSlot({ ...b, retirementBlockedAt: "2026-01-01T00:00:00.000Z" })
      assert.equal((await f.build().recover()).orphans[0]?.terminated, true)
    }
  })
})

describe("an operation says that it began before it starts anything", () => {
  const intentOf = async (f: ModelFixture) => (await f.api()).b.retirementBlockedAt
  const refuses = (run: () => Promise<unknown>, code: string, containerIds?: readonly string[]) =>
    assert.rejects(run, (error: unknown) => {
      assert.ok(error instanceof OrchestratorError)
      assert.equal(error.code, code, error.message)
      assert.deepEqual(error.details["containerIds"], containerIds)
      return true
    })

  it("and nothing but recover() goes on from there, even with no container left to see", async (t) => {
    const f = await fixture(t)
    await crash(f, { operation: "promote", stage: "before-start" })
    const model = f.reopen()
    assert.equal(model.containersOf("api").length, 1, "it died before it started anything")
    assert.ok(await intentOf(f))
    const edge = f.build(undefined, model)
    await refuses(() => edge.promote("api", "sha256:new"), RECOVERY_REQUIRED)
    await refuses(() => edge.rollback("api", "sha256:new"), RECOVERY_REQUIRED)
    assert.equal(model.containersOf("api").length, 1)
    await edge.recover()
    assert.equal(await intentOf(f), undefined)
    assert.equal((await edge.promote("api", "sha256:new")).retired, true)
  })

  it("and keeps saying so after an undoing without proof whose target somebody stopped", async (t) => {
    const f = await fixture(t)
    let reloads = 0
    const reload = async () =>
      ++reloads === 1 ? f.model.controller.reload() : { ok: false, output: "injected" }
    const failing = f.build(
      (stage) => {
        if (stage === "after-generation") throw new Error("injected")
      },
      { runtime: f.model.runtime, controller: { ...f.model.controller, reload } }
    )
    await assert.rejects(() => failing.promote("api", "sha256:next"), failsAt("worker-generation"))
    f.model.setHealth("api-b-g4", "stopped")
    assert.equal(f.model.answers("api"), false)
    assert.ok(await intentOf(f))
    await refuses(() => f.build().promote("api", "sha256:new"), RECOVERY_REQUIRED)
    assert.deepEqual((await f.build().recover()).unavailable, [])
    assert.equal(f.model.routedTo("api"), "a")
    assert.equal(await intentOf(f), undefined)
  })

  it("and takes it back when it undid everything with proof, and only then", async (t) => {
    for (const stage of [
      "before-start",
      "after-ready",
      "after-rename",
      "after-generation",
    ] as const) {
      const f = await fixture(t)
      const before = JSON.stringify(await f.api())
      const edge = f.build((current) => {
        if (current === stage) throw new Error("injected")
      })
      await assert.rejects(() => edge.promote("api", "sha256:next"))
      assert.equal(JSON.stringify(await f.api()), before, stage)
    }
    // Docker cannot tell whether anything is left.
    const f = await fixture(t)
    const edge = f.build((stage) => {
      if (stage !== "before-start") return
      f.model.listingFails = true
      throw new Error("injected")
    })
    await assert.rejects(() => edge.promote("api", "sha256:next"))
    assert.ok(await intentOf(f))
    assert.ok(f.logs.some((entry) => entry["event"] === "deploy.nginx.intent-kept"))
  })

  it("and keeps it when the target died before the undoing failed, or never left the slot", async (t) => {
    for (const cause of ["target died", "start failed halfway"] as const) {
      const f = await fixture(t)
      let reloads = 0
      const edge = f.build(
        (stage) => {
          if (stage !== "after-generation") return
          f.model.setHealth("api-b-g4", "stopped")
          throw new Error("injected")
        },
        {
          controller: {
            ...f.model.controller,
            reload: async () =>
              ++reloads === 1 ? f.model.controller.reload() : { ok: false, output: "injected" },
          },
          runtime: {
            ...f.model.runtime,
            start: async (input) => {
              const started = await f.model.runtime.start(input)
              if (cause === "start failed halfway") throw new Error("it may still be running")
              return started
            },
          },
        }
      )
      await assert.rejects(() => edge.promote("api", "sha256:next"))
      assert.ok(await intentOf(f), cause)
      assert.deepEqual((await f.build().recover()).unavailable, [])
      assert.deepEqual(f.model.containersOf("api"), [{ containerId: "api-a-g3", alive: true }])
      assert.equal(await intentOf(f), undefined)
    }
  })

  it("every operation refuses a container that the active or the draining slot does not record", async (t) => {
    for (const slot of ["a", "b"] as const) {
      const f = await fixture(t)
      f.model.keepStreams = true
      await f.build().promote("api", "sha256:next")
      f.model.finishStreams()
      const stray = { service: "api", slot, digest: "sha256:x", generation: 9 } as const
      f.model.addContainer({ ...stray, containerId: "stray" })
      const before = [readFileSync(f.modelFile, "utf8"), JSON.stringify(await f.api())]
      const edge = f.build()
      for (const operate of [
        () => edge.retire("api"),
        () => edge.rollback("api"),
        () => edge.recover(),
      ]) {
        await refuses(operate, ORPHAN_SLOT_CONTAINER, ["stray"])
      }
      assert.deepEqual([readFileSync(f.modelFile, "utf8"), JSON.stringify(await f.api())], before)
      assert.equal(
        f.logs.some((entry) => entry["event"] === "deploy.nginx.recovered"),
        false
      )
      // A neighbour does not change with a reload, and is not held back.
      assert.equal((await edge.promote("web", "sha256:web")).activeSlot, "b")
      f.model.forgetContainer("stray")
      f.model.finishStreams()
      assert.equal((await edge.retire("api")).retired, true)
    }
  })

  it("recover() does not claim success while a container that nothing records is left", async (t) => {
    for (const when of ["kept", "late"] as const) {
      const f = await fixture(t)
      if (when === "kept") await crash(f, { operation: "promote", stage: "before-rename" })
      const model = f.reopen()
      model.keepStreams = when === "kept"
      const stray = { service: "api", slot: "a", digest: "sha256:x", generation: 9 } as const
      const edge = f.build(undefined, {
        runtime: model.runtime,
        controller: {
          ...model.controller,
          reload: async () => {
            if (when === "late") model.addContainer({ ...stray, containerId: "stray" })
            return model.controller.reload()
          },
        },
      })
      const recovered = await edge.recover()
      const left = when === "kept" ? "api-b-g4" : "stray"
      assert.deepEqual(
        recovered.orphans.map(({ containerId, terminated }) => [containerId, terminated]),
        [[left, false]]
      )
      assert.equal(recovered.alert, true)
      const { b } = await f.api()
      assert.equal(!!b.retirementBlockedAt, when === "kept", "the slot is not empty yet")
      assert.deepEqual(
        f.alerts.map((alert) => [alert.kind, "containerId" in alert && alert.containerId]),
        [["failed-target-left-running", left]]
      )
      const events = f.logs.map((entry) => entry["event"])
      assert.ok(events.includes("deploy.nginx.recovery-incomplete"))
      assert.equal(events.includes("deploy.nginx.recovered"), false)
    }
  })
})
