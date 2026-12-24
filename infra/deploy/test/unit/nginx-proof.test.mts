import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"

import {
  NginxEdgeOrchestrator,
  type DeployStage,
  type DeployTiming,
  type NginxAlert,
} from "../../nginx.mts"
import {
  OrchestratorError,
  RECOVERY_SLOT_NOT_ALIVE,
  STATE_CORRUPT,
  StateStore,
  renderUpstreams,
} from "../../state.mts"
import type { CrashRequest } from "../helpers/crash-child.mts"
import { NginxModel, type NginxModelOptions } from "../helpers/nginx-model.mts"

const SERVICES = ["web", "api", "rum"] as const
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const fixture = async (
  modelOptions: Omit<NginxModelOptions, "includePath" | "file"> = {},
  timing: Partial<DeployTiming> = {},
  pollIntervalMs = 2
) => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-deploy-proof-"))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const portfolioDir = join(root, "portfolio")
  mkdirSync(portfolioDir, { recursive: true })
  const includePath = join(portfolioDir, "upstreams.conf")
  const stateDirectory = join(root, "state")
  let failSave: ((path: string) => boolean) | undefined
  const store = new StateStore({
    directory: stateDirectory,
    beforeWrite: (path) => {
      if (failSave?.(path)) throw new Error("ENOSPC")
    },
  })
  const containers = []
  for (const service of SERVICES) {
    const containerId = `${service}-a-g3`
    await store.ensureService(service, {
      activeSlot: "a",
      activeDigest: "sha256:previous",
      activeContainerId: containerId,
      generation: 3,
    })
    containers.push({
      service,
      slot: "a" as const,
      digest: "sha256:previous",
      generation: 3,
      containerId,
    })
  }
  writeFileSync(
    includePath,
    renderUpstreams({
      web: await store.readService("web"),
      api: await store.readService("api"),
      rum: await store.readService("rum"),
    })
  )
  writeFileSync(join(root, "nginx.conf"), "http { include /etc/nginx/portfolio/upstreams.conf; }\n")
  const paths = {
    portfolioDir,
    portfolioVirtualDir: "/etc/nginx/portfolio",
    activeIncludeName: "upstreams.conf",
    mainConfigPath: join(root, "nginx.conf"),
    candidateDir: join(root, "candidate"),
    candidateVirtualDir: "/etc/nginx/candidate",
  }
  const modelFile = join(root, "model.json")
  const model = new NginxModel({ ...modelOptions, includePath, file: modelFile })
  cleanups.push(() => model.dispose())
  for (const container of containers) model.addContainer(container)
  const alerts: NginxAlert[] = []
  const logs: Readonly<Record<string, unknown>>[] = []
  const build = (
    hook?: (stage: DeployStage) => Promise<void> | void,
    target: Pick<NginxModel, "controller" | "runtime"> = model
  ) =>
    new NginxEdgeOrchestrator({
      store,
      paths,
      controller: target.controller,
      runtime: target.runtime,
      pollIntervalMs,
      timing: {
        startupTimeoutMs: 200,
        reloadTimeoutMs: 40,
        generationTimeoutMs: 40,
        retireTimeoutMs: 40,
        alertAfterMs: 40,
        ...timing,
      },
      ...(hook ? { hook } : {}),
      onAlert: (alert) => alerts.push(alert),
      onLog: (entry) => logs.push(entry),
    })
  // Samples where new API requests go for the whole test: undefined would be a 502.
  const routes: (string | undefined)[] = []
  const sampler = setInterval(() => routes.push(model.routedTo("api")), 1)
  cleanups.push(() => clearInterval(sampler))
  return {
    root,
    store,
    paths,
    model,
    modelFile,
    includePath,
    stateDirectory,
    alerts,
    logs,
    build,
    routes,
    failSaves: (when: ((path: string) => boolean) | undefined) => {
      failSave = when
    },
    api: async () => (await store.readService("api")).slots,
    reopen: () => new NginxModel({ includePath, file: modelFile }),
  }
}

const assertUninterrupted = (f: Awaited<ReturnType<typeof fixture>>) => {
  assert.deepEqual(f.model.violations, [], "no slot may be signalled while a worker can use it")
  assert.ok(f.routes.length > 0)
  assert.equal(f.routes.includes(undefined), false, "every sampled request must reach a live slot")
}

const failsAt = (stage: string) => (error: unknown) =>
  error instanceof OrchestratorError && error.details["stage"] === stage

describe("a reload applied after its deadline never leads to SIGTERM in a slot in use (round 4 item 1)", () => {
  it("promotion: keeps the failed target running, alerts with its container ID and lets recover() stop it with proof", async () => {
    const f = await fixture({ cycleMs: (cycle) => (cycle === 1 ? 400 : 0) })
    f.model.keepStreams = true
    const orchestrator = f.build()
    await assert.rejects(
      () => orchestrator.promote("api", "sha256:next"),
      failsAt("worker-generation")
    )
    assert.deepEqual(f.model.signals, [])
    const alert = f.alerts.find((entry) => entry.kind === "failed-target-left-running")
    assert.ok(alert)
    assert.equal(alert.containerId, "api-b-g4")
    const log = f.logs.find((entry) => entry["event"] === "deploy.nginx.restore-unconfirmed")
    assert.equal(log?.["container_id"], "api-b-g4")

    // The late cycle now creates workers on the failed target, then the pending restore replaces
    // them, but one still finishes a stream on it.
    await delay(450)
    assert.equal(f.model.routedTo("api"), "a")
    assert.ok(f.model.usersOf("api", "b").length > 0, "the late generation did load the target")
    const early = await orchestrator.recover()
    assert.deepEqual(
      early.orphans.map(({ containerId, terminated }) => [containerId, terminated]),
      [["api-b-g4", false]]
    )
    assert.deepEqual(f.model.signals, [])

    f.model.keepStreams = false
    f.model.finishStreams()
    const recovered = await orchestrator.recover()
    assert.deepEqual(
      recovered.orphans.map(({ containerId, terminated }) => [containerId, terminated]),
      [["api-b-g4", true]]
    )
    const next = await orchestrator.promote("api", "sha256:other")
    assert.equal(next.retired, true)
    assertUninterrupted(f)
  })

  it("promotion: does not take the late generation for the restored one while the second reload is pending", async () => {
    const f = await fixture(
      { cycleMs: (cycle) => [150, 250][cycle - 1] ?? 0 },
      { reloadTimeoutMs: 1_000, retireTimeoutMs: 2_000 }
    )
    f.model.keepStreams = true
    const promotion = f.build().promote("api", "sha256:next")
    const rejected = assert.rejects(promotion, failsAt("worker-generation"))
    await delay(800)
    assert.equal(f.model.routedTo("api"), "a", "the restored include is in force")
    assert.ok(f.model.usersOf("api", "b").length > 0)
    assert.deepEqual(f.model.signals, [])
    f.model.finishStreams()
    await rejected
    assert.deepEqual(f.model.signals, ["api-b-g4"])
    assert.deepEqual(f.alerts, [])
    assertUninterrupted(f)
  })

  it("promotion: does not trust the late generation when the master rejects the restore reload", async () => {
    let rejecting = true
    const f = await fixture(
      {
        cycleMs: (cycle) => (cycle === 1 ? 150 : 0),
        cycleApplies: (cycle) => !(rejecting && cycle > 1),
      },
      { reloadTimeoutMs: 300 }
    )
    const orchestrator = f.build()
    await assert.rejects(
      () => orchestrator.promote("api", "sha256:next"),
      failsAt("worker-generation")
    )
    assert.equal(f.model.routedTo("api"), "b", "the late generation is still the one in force")
    assert.deepEqual(f.model.signals, [])
    assert.equal(f.alerts.length, 1)
    await assert.rejects(() => orchestrator.recover(), failsAt("recover-generation"))
    assert.deepEqual(f.model.signals, [])
    rejecting = false
    assert.equal((await orchestrator.recover()).orphans[0]?.terminated, true)
    assertUninterrupted(f)
  })

  it("promotion: does not trust a worker recreated after a crash while the restore reload is running", async () => {
    const f = await fixture(
      { cycleMs: (cycle) => (cycle === 2 ? 200 : 0) },
      { reloadTimeoutMs: 1_000, retireTimeoutMs: 1_000 }
    )
    f.model.keepStreams = true
    const promotion = f
      .build((stage) => {
        if (stage === "after-generation") throw new Error("injected")
      })
      .promote("api", "sha256:next")
    const rejected = assert.rejects(promotion, failsAt("worker-generation"))
    while (f.model.reloadCalls < 2) await delay(1)
    f.model.finishStreams()
    f.model.crashWorkers()
    f.model.leavingLooksActive = true
    await delay(350)
    assert.equal(f.model.routedTo("api"), "a")
    assert.deepEqual(f.model.signals, [])
    f.model.leavingLooksActive = false
    await delay(150)
    assert.ok(f.model.usersOf("api", "b").length > 0, "the recreated workers finish a stream on b")
    assert.deepEqual(f.model.signals, [])
    f.model.finishStreams()
    await rejected
    assert.deepEqual(f.model.signals, ["api-b-g4"])
    assertUninterrupted(f)
  })

  it("rollback and retire: registers the late generation even when the second reload is pending", async () => {
    const f = await fixture(
      { cycleMs: (cycle) => [0, 150, 250][cycle - 1] ?? 0 },
      { reloadTimeoutMs: 1_000 }
    )
    f.model.keepStreams = true
    const orchestrator = f.build()
    await orchestrator.promote("api", "sha256:next")
    f.model.finishStreams()
    await assert.rejects(() => orchestrator.rollback("api"), failsAt("worker-generation"))
    assert.equal((await orchestrator.retire("api")).retired, false)
    assert.ok(f.model.usersOf("api", "a").length > 0)
    assert.deepEqual(f.model.signals, [])
    f.model.finishStreams()
    assert.equal((await orchestrator.retire("api")).retired, true)
    assert.deepEqual(f.model.signals, ["api-a-g3"])
    assertUninterrupted(f)
  })

  it("rollback and retire: keeps the slot blocked while the late generation may use it and retires it only with proof", async () => {
    const f = await fixture({ cycleMs: (cycle) => (cycle === 2 ? 400 : 0) })
    f.model.keepStreams = true
    const orchestrator = f.build()
    assert.equal((await orchestrator.promote("api", "sha256:next")).drainingSlot, "a")
    f.model.finishStreams()
    await assert.rejects(() => orchestrator.rollback("api"), failsAt("worker-generation"))
    assert.equal(typeof (await f.api()).a.retirementBlockedAt, "string")
    assert.equal(f.alerts.filter((entry) => entry.kind === "failed-target-left-running").length, 1)
    for (let attempt = 0; attempt < 6; attempt++) {
      assert.equal((await orchestrator.retire("api")).retired, false)
    }
    assert.deepEqual(f.model.signals, [])
    await delay(200)
    assert.ok(f.model.usersOf("api", "a").length > 0, "the late generation did load the slot")
    assert.equal((await orchestrator.retire("api")).retired, false)
    assert.deepEqual(f.model.signals, [])

    f.model.keepStreams = false
    f.model.finishStreams()
    assert.equal((await orchestrator.retire("api")).retired, true)
    assert.deepEqual(f.model.signals, ["api-a-g3"])
    assert.equal((await orchestrator.promote("api", "sha256:other")).activeSlot, "a")
    assertUninterrupted(f)
  })

  it("rollback: keeps the block when the restore reload also fails, even with the exposed workers recorded", async () => {
    let failing = true
    const f = await fixture({ reloadResult: (call) => !(failing && call >= 3) })
    let generations = 0
    const orchestrator = f.build((stage) => {
      if (stage === "after-generation" && ++generations === 2) throw new Error("injected")
    })
    f.model.keepStreams = true
    await orchestrator.promote("api", "sha256:next")
    f.model.keepStreams = false
    f.model.finishStreams()
    await assert.rejects(() => orchestrator.rollback("api"), failsAt("worker-generation"))
    const { a } = await f.api()
    assert.equal(typeof a.retirementBlockedAt, "string")
    assert.ok(f.model.usersOf("api", "a").every((pid) => a.retiringWorkerPids?.includes(pid)))
    // The recorded workers crash and the master replaces them with the configuration in force,
    // which still routes to slot a: their absence proves nothing.
    f.model.crashWorkers()
    assert.equal((await orchestrator.retire("api")).retired, false)
    assert.deepEqual(f.model.signals, [])
    failing = false
    assert.equal((await orchestrator.retire("api")).retired, true)
    assertUninterrupted(f)
  })

  it("a second failed rollback does not take an unregistered suspect for an innocent worker", async () => {
    let failing = false
    const f = await fixture({ reloadResult: () => !failing })
    let generations = 0
    let saves = 0
    const orchestrator = f.build((stage) => {
      if (stage !== "after-generation" || ++generations === 1) return
      if (generations === 2) {
        failing = true
        f.failSaves((path) => path.endsWith("api-state.json") && ++saves > 0)
      }
      throw new Error("injected")
    })
    f.model.keepStreams = true
    await orchestrator.promote("api", "sha256:next")
    f.model.finishStreams()
    await assert.rejects(() => orchestrator.rollback("api"), failsAt("worker-generation"))
    assert.ok(saves > 0, "the exposed workers could not be recorded")
    const suspects = f.model.usersOf("api", "a")
    assert.ok(suspects.length > 0)
    assert.ok(!(await f.api()).a.retiringWorkerPids?.some((pid) => suspects.includes(pid)))

    failing = false
    f.failSaves(undefined)
    await assert.rejects(() => orchestrator.rollback("api"), failsAt("worker-generation"))
    const recorded = (await f.api()).a.retiringWorkerPids ?? []
    assert.ok(
      suspects.every((pid) => recorded.includes(pid)),
      `suspects ${suspects.join(",")} must be recorded: ${recorded.join(",")}`
    )
    assert.equal((await orchestrator.retire("api")).retired, false)
    assert.deepEqual(f.model.signals, [])
    f.model.finishStreams()
    assert.equal((await orchestrator.retire("api")).retired, true)
    assertUninterrupted(f)
  })

  it("successful promotion: does not take the workers of an older pending reload for the new generation", async () => {
    const f = await fixture(
      { cycleMs: (cycle) => (cycle === 1 ? 120 : 0) },
      { reloadTimeoutMs: 1_000, generationTimeoutMs: 1_000 }
    )
    f.model.keepStreams = true
    // Certbot, for example, reloads right before the promotion: its cycle has read slot a and only
    // creates its workers after the include changed.
    const promotion = f
      .build((stage) => {
        if (stage === "before-rename") f.model.hangup()
      })
      .promote("api", "sha256:next")
    const promoted = await promotion
    assert.equal(promoted.activeSlot, "b")
    assert.equal(f.model.routedTo("api"), "b")
    assert.equal(promoted.retired, false)
    const { a } = await f.api()
    const users = f.model.usersOf("api", "a")
    assert.equal(users.length, 4, "two original workers and two from the older reload")
    assert.ok(users.every((pid) => a.retiringWorkerPids?.includes(pid)))
    assertUninterrupted(f)
  })

  it("successful promotion: is not misled by workers of another reload that still look active", async () => {
    const f = await fixture({}, { reloadTimeoutMs: 1_000, generationTimeoutMs: 300 }, 40)
    f.model.keepStreams = true
    const orchestrator = f.build((stage) => {
      if (stage !== "before-reload") return
      f.model.hangup()
      f.model.leavingLooksActive = true
      setTimeout(() => (f.model.leavingLooksActive = false), 20)
    })
    assert.equal((await orchestrator.promote("api", "sha256:next")).activeSlot, "b")
    assertUninterrupted(f)
  })

  it("failure before the reload: proves the target was never loaded, or restores it when another reload loaded it", async () => {
    for (const externalReload of [false, true]) {
      const f = await fixture()
      f.model.keepStreams = true
      const orchestrator = f.build((stage) => {
        if (stage !== "after-rename") return
        if (externalReload) f.model.hangup()
        throw new Error("injected")
      })
      await assert.rejects(() => orchestrator.promote("api", "sha256:next"), failsAt("rename"))
      assert.equal(f.model.routedTo("api"), "a")
      if (externalReload) {
        assert.ok(f.model.usersOf("api", "b").length > 0)
        assert.deepEqual(f.model.signals, [])
        f.model.keepStreams = false
        f.model.finishStreams()
        assert.equal((await orchestrator.recover()).orphans[0]?.terminated, true)
      } else {
        assert.equal(f.model.reloadCalls, 0)
        assert.deepEqual(f.model.signals, ["api-b-g4"])
      }
      assertUninterrupted(f)
    }
  })

  it("does not switch nor signal while the master never becomes idle", async () => {
    const f = await fixture({ cycleMs: () => 1_000 })
    f.model.hangup()
    await assert.rejects(
      () => f.build().promote("api", "sha256:next"),
      failsAt("worker-generation")
    )
    assert.deepEqual(f.model.signals, [])
    assert.match(readFileSync(f.includePath, "utf8"), /api\/a\.sock/)
    assertUninterrupted(f)
  })
})

describe("recovery after a killed operation (round 4 items 3, 4 and 5)", () => {
  const crash = (
    f: Awaited<ReturnType<typeof fixture>>,
    request: Pick<CrashRequest, "operation" | "stage" | "failAt">
  ) => {
    const child = spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, "../helpers/crash-child.mts"),
        JSON.stringify({
          ...request,
          stateDirectory: f.stateDirectory,
          modelFile: f.modelFile,
          includePath: f.includePath,
          paths: f.paths,
        } satisfies CrashRequest),
      ],
      { encoding: "utf8" }
    )
    assert.equal(child.signal, "SIGKILL", `${request.stage}: ${child.stderr}`)
  }

  // The documented procedure: recover, retire until nothing drains, promote again.
  const follow = async (f: Awaited<ReturnType<typeof fixture>>, label: string) => {
    const model = f.reopen()
    const orchestrator = f.build(undefined, model)
    model.keepStreams = true
    await orchestrator.recover()
    assert.notEqual(model.routedTo("api"), undefined, `${label}: traffic after recover`)
    model.keepStreams = false
    model.finishStreams()
    const recovered = await orchestrator.recover()
    assert.ok(
      recovered.orphans.every((entry) => entry.terminated),
      `${label}: ${JSON.stringify(recovered)}`
    )
    const retired = await orchestrator.retire("api")
    assert.equal(retired.retired, true, `${label}: retire`)
    const state = await f.store.readService("api")
    const states = [state.slots.a.state, state.slots.b.state].sort()
    assert.deepEqual(states, ["active", "retired"], label)
    const next = await orchestrator.promote("api", "sha256:after-crash")
    assert.equal(next.retired, true, `${label}: next promotion`)
    assert.equal(model.routedTo("api"), next.activeSlot, label)
    assert.deepEqual(model.violations, [], label)
  }

  const SWITCH_STAGES = [
    "after-ready",
    "before-candidate-test",
    "before-rename",
    "after-rename",
    "before-reload",
    "after-reload",
    "after-generation",
    "before-wait-workers",
    "after-wait-workers",
  ] as const

  for (const stage of SWITCH_STAGES) {
    it(`promotion killed at ${stage} ends in retired and accepts a new promotion`, async () => {
      const f = await fixture()
      crash(f, { operation: "promote", stage })
      await follow(f, stage)
    })
  }

  for (const stage of SWITCH_STAGES.filter((entry) => entry !== "after-ready")) {
    it(`rollback killed at ${stage} ends in retired and accepts a new promotion`, async () => {
      const f = await fixture()
      f.model.keepStreams = true
      await f.build().promote("api", "sha256:next")
      crash(f, { operation: "rollback", stage })
      await follow(f, stage)
    })
  }

  it("a restore or a recovery killed halfway can be recovered again", async () => {
    const restore = await fixture()
    crash(restore, { operation: "promote", stage: "restore-reload", failAt: "after-generation" })
    await follow(restore, "restore")

    const recovery = await fixture()
    recovery.model.keepStreams = true
    await recovery.build().promote("api", "sha256:next")
    crash(recovery, { operation: "rollback", stage: "after-reload" })
    // Kills recover() right after it rewrote the include, before any proof.
    const model = recovery.reopen()
    const interrupted = recovery.build(undefined, model)
    const reload = model.controller.reload
    Object.assign(model.controller, { reload: () => Promise.reject(new Error("killed")) })
    await assert.rejects(() => interrupted.recover())
    Object.assign(model.controller, { reload })
    assert.equal(typeof (await recovery.api()).a.retirementBlockedAt, "string")
    assert.deepEqual(model.signals, [])
    await follow(recovery, "recovery")
  })

  it("refuses to route to a recorded slot whose container is not running and names it", async () => {
    const f = await fixture()
    crash(f, { operation: "promote", stage: "after-rename" })
    const model = f.reopen()
    const orchestrator = f.build(undefined, {
      controller: model.controller,
      runtime: { ...model.runtime, isAlive: async () => false },
    })
    const before = readFileSync(f.includePath)
    await assert.rejects(
      () => orchestrator.recover(),
      (error: unknown) =>
        error instanceof OrchestratorError &&
        error.code === RECOVERY_SLOT_NOT_ALIVE &&
        error.details["containerId"] === "api-a-g3"
    )
    assert.deepEqual(readFileSync(f.includePath), before)
    assert.deepEqual(model.signals, [])
  })

  it("rebuilds a missing or unreadable include from the state", async () => {
    for (const damage of [
      (path: string) => rmSync(path),
      (path: string) => writeFileSync(path, "garbage"),
    ]) {
      const f = await fixture()
      const expected = readFileSync(f.includePath, "utf8")
      damage(f.includePath)
      assert.equal((await f.build().recover()).includeRestored, true)
      assert.equal(readFileSync(f.includePath, "utf8"), expected)
      assertUninterrupted(f)
    }
  })

  it("a process killed between the marker and the signal is released by the documented manual signal", async () => {
    const f = await fixture()
    crash(f, { operation: "promote", stage: "marker-saved" })
    const model = f.reopen()
    const orchestrator = f.build(undefined, model)
    const { a } = await f.api()
    assert.equal(a.state, "draining")
    assert.equal(typeof a.terminationSentAt, "string")
    assert.equal((await orchestrator.retire("api")).retired, false)
    await assert.rejects(() => orchestrator.promote("api", "sha256:third"), /draining/)
    await assert.rejects(() => orchestrator.rollback("api"), /SIGTERM was already sent/)
    assert.deepEqual(model.signals, [], "the orchestrator never repeats an uncertain signal")
    const deferred = f.logs.findLast((entry) => entry["event"] === "deploy.nginx.retire-deferred")
    assert.equal(deferred?.["container_id"], "api-a-g3", "the log names the container to signal")

    // docker kill --signal SIGTERM api-a-g3
    model.signal("api-a-g3")
    assert.equal((await orchestrator.retire("api")).retired, true)
    assert.equal((await orchestrator.promote("api", "sha256:third")).retired, true)
    assert.deepEqual(model.violations, [])
  })

  it("retire() still refuses STATE_CORRUPT and points nowhere else than recover()", async () => {
    const f = await fixture()
    f.model.keepStreams = true
    await f.build().promote("api", "sha256:next")
    crash(f, { operation: "rollback", stage: "after-reload" })
    const model = f.reopen()
    await assert.rejects(
      () => f.build(undefined, model).retire("api"),
      (error: unknown) => error instanceof OrchestratorError && error.code === STATE_CORRUPT
    )
    assert.deepEqual(model.signals, [])
  })

  it("alerts when the failed target survives its SIGTERM and lets recover() try again", async () => {
    const f = await fixture()
    let exits = false
    const orchestrator = f.build(
      (stage) => {
        if (stage === "before-rename") throw new Error("injected")
      },
      {
        controller: f.model.controller,
        runtime: {
          ...f.model.runtime,
          terminate: async (instance, timeoutMs) => {
            if (!exits) throw new Error("docker kill failed")
            return f.model.runtime.terminate(instance, timeoutMs)
          },
        },
      }
    )
    await assert.rejects(() => orchestrator.promote("api", "sha256:next"), failsAt("rename"))
    const [alert] = f.alerts
    assert.ok(alert?.kind === "failed-target-left-running")
    assert.deepEqual([alert.containerId, alert.reason], ["api-b-g4", "termination_failed"])
    assert.equal((await orchestrator.recover()).orphans[0]?.terminated, false)
    exits = true
    assert.equal((await orchestrator.recover()).orphans[0]?.terminated, true)
    assertUninterrupted(f)
  })

  it("recover() renews a retirement whose recorded PID now belongs to a worker in service", async () => {
    const f = await fixture()
    f.model.keepStreams = true
    const orchestrator = f.build()
    await orchestrator.promote("api", "sha256:next")
    f.model.keepStreams = false
    f.model.finishStreams()
    const { a } = await f.api()
    const { workerPids } = await f.model.controller.workers()
    // As after a restart of the Nginx container, whose PIDs start over.
    await f.store.saveSlot({ ...a, retiringWorkerPids: workerPids })
    assert.equal((await orchestrator.retire("api")).retired, false)
    await orchestrator.recover()
    assert.equal((await orchestrator.retire("api")).retired, true)
    assertUninterrupted(f)
  })

  it("blocks the retirement before it rewrites an include that was switched by hand", async () => {
    let failing = false
    const f = await fixture({ reloadResult: () => !failing })
    f.model.keepStreams = true
    const orchestrator = f.build()
    await orchestrator.promote("api", "sha256:next")
    f.model.keepStreams = false
    f.model.finishStreams()
    writeFileSync(
      f.includePath,
      readFileSync(f.includePath, "utf8").replace("api/b.sock", "api/a.sock")
    )
    f.model.hangup()
    failing = true
    await assert.rejects(() => orchestrator.recover(), failsAt("recover-generation"))
    assert.equal(f.model.routedTo("api"), "a")
    assert.equal((await orchestrator.retire("api")).retired, false)
    assert.deepEqual(f.model.signals, [])
    failing = false
    assert.equal((await orchestrator.retire("api")).retired, true)
    assertUninterrupted(f)
  })

  it("asks for a proof when a draining record has no worker PIDs instead of waiting forever", async () => {
    const f = await fixture()
    f.model.keepStreams = true
    const orchestrator = f.build()
    await orchestrator.promote("api", "sha256:next")
    const { a } = await f.api()
    await f.store.saveSlot({ ...a, retiringWorkerPids: [] })
    assert.equal((await orchestrator.retire("api")).retired, false)
    assert.deepEqual(f.model.signals, [])
    f.model.finishStreams()
    assert.equal((await orchestrator.retire("api")).retired, true)
    assertUninterrupted(f)
  })
})
