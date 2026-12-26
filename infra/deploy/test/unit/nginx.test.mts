import assert from "node:assert/strict"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"

import {
  NginxEdgeOrchestrator,
  type EdgeSlotInstance,
  type EdgeSlotRuntime,
  type NginxController,
  type NginxEdgeOptions,
  type NginxWorkerGeneration,
} from "../../nginx.mts"
import {
  DEPLOYMENT_LOCKED,
  OrchestratorError,
  ROLLBACK_SLOT_SIGNALED,
  STATE_MISSING,
  StateStore,
  type EdgeService,
  type Slot,
} from "../../state.mts"
import { fakeEdgeRuntime, fakeNginxController } from "../helpers/fakes.mts"

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const INITIAL_UPSTREAMS = `# initial active slots
upstream portfolio_web {
    server unix:/run/portfolio/web/a.sock;
}

upstream portfolio_api {
    server unix:/run/portfolio/api/a.sock;
}

upstream portfolio_rum {
    server unix:/run/portfolio/rum/a.sock;
}
`

const fixture = (clock?: { now: () => Date }) => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-deploy-nginx-"))
  directories.push(root)
  const portfolioDir = join(root, "portfolio")
  const candidateDir = join(root, "candidate")
  mkdirSync(join(portfolioDir, "snippets"), { recursive: true })
  mkdirSync(candidateDir, { recursive: true })
  const sitesEnabled = join(root, "sites-enabled")
  const sitesAvailable = join(root, "sites-available")
  mkdirSync(sitesEnabled, { recursive: true })
  mkdirSync(sitesAvailable, { recursive: true })
  const privateSite = join(sitesEnabled, "vhost.conf")
  writeFileSync(privateSite, "include /etc/nginx/sites-available/portfolio;\n")
  chmodSync(privateSite, 0o600)
  writeFileSync(join(sitesAvailable, "portfolio"), "server { listen 443; }\n", { mode: 0o640 })
  writeFileSync(join(portfolioDir, "upstreams.conf"), INITIAL_UPSTREAMS)
  writeFileSync(
    join(portfolioDir, "snippets/http-common.conf"),
    "include /etc/nginx/portfolio/upstreams.conf;\n"
  )
  writeFileSync(
    join(portfolioDir, "edge.conf"),
    "include /etc/nginx/portfolio/snippets/http-common.conf;\nserver { listen 443 ssl; }\n"
  )
  const mainConfigPath = join(root, "nginx.conf")
  writeFileSync(mainConfigPath, "events {}\nhttp {\n  include /etc/nginx/portfolio/edge.conf;\n}\n")
  const stateDirectory = join(root, "state")
  let writeHook: ((path: string) => void) | undefined
  let beforeRenameHook: ((path: string) => void) | undefined
  let afterRenameHook: ((path: string) => void) | undefined
  const store = new StateStore({
    directory: stateDirectory,
    ...(clock ? { clock } : {}),
    beforeWrite: (path) => writeHook?.(path),
    beforeRename: (path) => beforeRenameHook?.(path),
    afterRename: (path) => afterRenameHook?.(path),
  })
  const paths = {
    portfolioDir,
    portfolioVirtualDir: "/etc/nginx/portfolio",
    activeIncludeName: "upstreams.conf",
    mainConfigPath,
    candidateDir,
    candidateVirtualDir: "/etc/nginx/candidate",
    stagedDirs: [
      {
        hostDir: sitesEnabled,
        virtualDir: "/etc/nginx/sites-enabled",
        candidateVirtualDir: "/etc/nginx/candidate/sites-enabled",
      },
      {
        hostDir: sitesAvailable,
        virtualDir: "/etc/nginx/sites-available",
        candidateVirtualDir: "/etc/nginx/candidate/sites-available",
      },
    ],
  }
  const initialize = async (service: EdgeService, activeSlot: Slot = "a") => {
    await store.ensureService(service, {
      activeSlot,
      activeDigest: "sha256:previous",
      activeContainerId: `${service}-${activeSlot}-live`,
      generation: 3,
    })
  }
  return {
    root,
    portfolioDir,
    candidateDir,
    mainConfigPath,
    store,
    paths,
    initialize,
    setWriteHook: (hook: ((path: string) => void) | undefined) => {
      writeHook = hook
    },
    setBeforeRenameHook: (hook: ((path: string) => void) | undefined) => {
      beforeRenameHook = hook
    },
    setAfterRenameHook: (hook: ((path: string) => void) | undefined) => {
      afterRenameHook = hook
    },
  }
}

const buildOrchestrator = (
  f: ReturnType<typeof fixture>,
  fakeRuntime: ReturnType<typeof fakeEdgeRuntime>,
  fakeNginx: ReturnType<typeof fakeNginxController>,
  extra: Partial<
    Pick<NginxEdgeOptions, "onAlert" | "onLog" | "timing" | "pollIntervalMs" | "atomicWriteHook">
  > = {},
  hooks?: (stage: string) => void
) =>
  new NginxEdgeOrchestrator({
    store: f.store,
    paths: f.paths,
    runtime: fakeRuntime.runtime,
    controller: fakeNginx.controller,
    pollIntervalMs: 5,
    timing: {
      startupTimeoutMs: 120,
      reloadTimeoutMs: 120,
      generationTimeoutMs: 120,
      retireTimeoutMs: 120,
      alertAfterMs: 120,
    },
    ...(hooks ? { hook: hooks as NginxEdgeOptions["hook"] } : {}),
    ...extra,
  })

const expectStage = (stage: string) => (error: unknown) =>
  error instanceof OrchestratorError &&
  error.code === "deployment_failed" &&
  error.details["stage"] === stage

describe("edge slot failure injection (T32)", () => {
  it("never signals the old slot when readiness fails and stops only the new target", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const before = readFileSync(join(f.portfolioDir, "upstreams.conf"))
    const fakeRuntime = fakeEdgeRuntime({ ready: false })
    const fakeNginx = fakeNginxController()
    const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx)
    await assert.rejects(() => orchestrator.promote("api", "sha256:next"), expectStage("readiness"))
    assert.deepEqual(readFileSync(join(f.portfolioDir, "upstreams.conf")), before)
    assert.deepEqual(
      fakeRuntime.terminated.map((entry) => entry.slot),
      ["b"]
    )
    assert.equal(
      fakeNginx.calls.some((call) => call.startsWith("test-candidate")),
      false
    )
    assert.equal(fakeNginx.reloads, 0)
    const state = await f.store.readService("api")
    assert.equal(state.slots.a.state, "active")
    assert.equal(state.slots.b.state, "retired")
  })

  it("restores exact bytes on a rename failure without reload and without signalling the old slot", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const before = readFileSync(join(f.portfolioDir, "upstreams.conf"))
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController()
    const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx, {}, (stage) => {
      if (stage === "before-rename") throw new Error("injected rename failure")
    })
    await assert.rejects(() => orchestrator.promote("api", "sha256:next"), expectStage("rename"))
    assert.deepEqual(readFileSync(join(f.portfolioDir, "upstreams.conf")), before)
    assert.equal(fakeNginx.reloads, 0)
    assert.deepEqual(
      fakeRuntime.terminated.map((entry) => entry.slot),
      ["b"]
    )
    assert.equal((await f.store.readService("api")).slots.a.state, "active")
  })

  it("restores exact bytes and the old active slot when nginx -t active fails", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const before = readFileSync(join(f.portfolioDir, "upstreams.conf"))
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController({ testActive: false })
    const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx)
    await assert.rejects(
      () => orchestrator.promote("api", "sha256:next"),
      expectStage("active-test")
    )
    assert.deepEqual(readFileSync(join(f.portfolioDir, "upstreams.conf")), before)
    assert.equal(fakeNginx.calls.includes("reload"), false)
    assert.deepEqual(
      fakeRuntime.terminated.map((entry) => entry.slot),
      ["b"]
    )
    assert.equal((await f.store.readService("api")).slots.a.state, "active")
  })

  it("restores exact bytes and reloads the previous configuration on reload failure or slow reload", async () => {
    for (const option of [
      { reload: false, expectRestored: false },
      { firstReloadHangs: true, expectRestored: true },
    ] as const) {
      const f = fixture()
      for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
      const before = readFileSync(join(f.portfolioDir, "upstreams.conf"))
      const fakeRuntime = fakeEdgeRuntime()
      const fakeNginx = fakeNginxController(option)
      const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx)
      await assert.rejects(() => orchestrator.promote("api", "sha256:next"), expectStage("reload"))
      assert.deepEqual(readFileSync(join(f.portfolioDir, "upstreams.conf")), before)
      assert.ok(fakeNginx.calls.filter((call) => call === "reload").length >= 1)
      assert.deepEqual(
        fakeRuntime.terminated.map((entry) => entry.slot),
        option.expectRestored ? ["b"] : [],
        "only terminate the failed new target when the restored configuration is confirmed"
      )
      if (!option.expectRestored) {
        assert.equal(
          fakeRuntime.instances.has("api-b-g4-fake"),
          true,
          "unconfirmed restore must keep the possibly loaded new target alive"
        )
      }
      assert.equal((await f.store.readService("api")).slots.a.state, "active")
    }
  })

  it("restores exact bytes when the new Nginx worker generation is not observed before timeout", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const before = readFileSync(join(f.portfolioDir, "upstreams.conf"))
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController({ newWorkersAfterReload: false })
    const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx)
    await assert.rejects(
      () => orchestrator.promote("api", "sha256:next"),
      expectStage("worker-generation")
    )
    assert.deepEqual(readFileSync(join(f.portfolioDir, "upstreams.conf")), before)
    assert.ok(fakeNginx.reloads >= 1)
    assert.deepEqual(
      fakeRuntime.terminated.map((entry) => entry.slot),
      [],
      "an unconfirmed restore must keep the new target alive"
    )
    assert.equal(fakeRuntime.instances.has("api-b-g4-fake"), true)
    assert.equal((await f.store.readService("api")).slots.a.state, "active")
  })

  it("keeps the new target alive when the restore reload fails after an unobserved generation", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const before = readFileSync(join(f.portfolioDir, "upstreams.conf"))
    const fakeRuntime = fakeEdgeRuntime()
    let reloads = 0
    const controller: NginxController = {
      testCandidate: async () => ({ ok: true, output: "ok" }),
      testActive: async () => ({ ok: true, output: "ok" }),
      reload: async () => {
        reloads++
        return reloads === 1
          ? { ok: true, output: "reloaded" }
          : { ok: false, output: "restore reload failed" }
      },
      workers: async (): Promise<NginxWorkerGeneration> => ({
        masterPid: 1,
        masterIdle: true,
        workerPids: [10, 11],
      }),
    }
    const orchestrator = new NginxEdgeOrchestrator({
      store: f.store,
      paths: f.paths,
      runtime: fakeRuntime.runtime,
      controller,
      pollIntervalMs: 5,
      timing: {
        startupTimeoutMs: 120,
        reloadTimeoutMs: 120,
        generationTimeoutMs: 120,
        retireTimeoutMs: 120,
        alertAfterMs: 120,
      },
    })
    await assert.rejects(
      () => orchestrator.promote("api", "sha256:next"),
      expectStage("worker-generation")
    )
    assert.deepEqual(readFileSync(join(f.portfolioDir, "upstreams.conf")), before)
    assert.equal(reloads, 2)
    assert.deepEqual(fakeRuntime.terminated, [])
    assert.equal(fakeRuntime.instances.has("api-b-g4-fake"), true)
    const state = await f.store.readService("api")
    assert.equal(state.slots.a.state, "active")
    assert.equal(state.slots.b.state, "retired")
  })

  it("does not confirm a generation with only one new PID when two workers existed; restores and terminates only after a full new generation", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const before = readFileSync(join(f.portfolioDir, "upstreams.conf"))
    const fakeRuntime = fakeEdgeRuntime()
    let reloads = 0
    const controller: NginxController = {
      testCandidate: async () => ({ ok: true, output: "ok" }),
      testActive: async () => ({ ok: true, output: "ok" }),
      reload: async () => {
        reloads++
        return { ok: true, output: "reloaded" }
      },
      workers: async (): Promise<NginxWorkerGeneration> => ({
        masterPid: 1,
        masterIdle: true,
        workerPids: reloads === 0 ? [10, 11] : reloads === 1 ? [10, 12] : [20, 21],
      }),
    }
    const orchestrator = new NginxEdgeOrchestrator({
      store: f.store,
      paths: f.paths,
      runtime: fakeRuntime.runtime,
      controller,
      pollIntervalMs: 5,
      timing: {
        startupTimeoutMs: 120,
        reloadTimeoutMs: 120,
        generationTimeoutMs: 120,
        retireTimeoutMs: 120,
        alertAfterMs: 120,
      },
    })
    await assert.rejects(
      () => orchestrator.promote("api", "sha256:next"),
      expectStage("worker-generation")
    )
    assert.equal(reloads, 2)
    assert.deepEqual(readFileSync(join(f.portfolioDir, "upstreams.conf")), before)
    assert.deepEqual(
      fakeRuntime.terminated.map((entry) => entry.slot),
      ["b"]
    )
    assert.equal((await f.store.readService("api")).slots.a.state, "active")
  })

  it("refuses a promotion without persisted state and never invents a container ID", async () => {
    const f = fixture()
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController()
    const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx)
    await assert.rejects(
      () => orchestrator.promote("api", "sha256:next"),
      (error: unknown) => error instanceof OrchestratorError && error.code === STATE_MISSING
    )
    assert.equal(fakeRuntime.started.length, 0)
    assert.equal(fakeRuntime.terminated.length, 0)
    assert.equal(fakeNginx.reloads, 0)
    assert.deepEqual(
      readFileSync(join(f.portfolioDir, "upstreams.conf")),
      Buffer.from(INITIAL_UPSTREAMS)
    )
  })

  it("records SIGTERM and refuses rollback to a slot that already received it without sending a second signal", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const fakeRuntime = fakeEdgeRuntime({ terminateExits: false })
    const fakeNginx = fakeNginxController()
    const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx)
    const promoted = await orchestrator.promote("api", "sha256:next")
    assert.equal(promoted.retired, false)
    assert.equal(promoted.drainingSlot, "a")
    const state = await f.store.readService("api")
    assert.equal(typeof state.slots.a.terminationSentAt, "string")
    assert.deepEqual(
      fakeRuntime.terminated.map((entry) => entry.slot),
      ["a"]
    )
    await assert.rejects(
      () => orchestrator.rollback("api"),
      (error: unknown) =>
        error instanceof OrchestratorError && error.code === ROLLBACK_SLOT_SIGNALED
    )
    assert.deepEqual(
      fakeRuntime.terminated.map((entry) => entry.slot),
      ["a"],
      "rollback must not signal the healthy active slot"
    )
    const retry = await orchestrator.retire("api")
    assert.equal(retry.retired, false)
    assert.deepEqual(
      fakeRuntime.terminated.map((entry) => entry.slot),
      ["a"],
      "retry must never send a second SIGTERM to the signaled slot"
    )
  })

  it("refuses a concurrent promotion from another orchestrator while one holds the deployment lock", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController()
    const gate = Promise.withResolvers<boolean>()
    const wrapped = {
      ...fakeRuntime,
      runtime: {
        ...fakeRuntime.runtime,
        waitReady: async (instance: EdgeSlotInstance) =>
          instance.slot === "b" ? gate.promise : true,
      } satisfies EdgeSlotRuntime,
    }
    const first = buildOrchestrator(f, wrapped, fakeNginx).promote("web", "sha256:next")
    await new Promise((resolveWait) => setTimeout(resolveWait, 10))
    const second = buildOrchestrator(f, wrapped, fakeNginx)
    await assert.rejects(
      () => second.promote("api", "sha256:next"),
      (error: unknown) => error instanceof OrchestratorError && error.code === DEPLOYMENT_LOCKED
    )
    assert.equal(fakeRuntime.started.length, 1, "the locked promotion must not start another slot")
    gate.resolve(true)
    const completed = await first
    assert.equal(completed.activeSlot, "b")
    const after = buildOrchestrator(f, wrapped, fakeNginx)
    const secondRun = await after.promote("api", "sha256:next")
    assert.equal(secondRun.activeSlot, "b")
  })

  it("validates the candidate before touching active bytes and confirms old PIDs gone before SIGTERM", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const before = readFileSync(join(f.portfolioDir, "upstreams.conf"))
    let activeAtCandidateTest: Buffer | undefined
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController()
    const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx, {}, (stage) => {
      if (stage === "before-candidate-test") {
        activeAtCandidateTest = readFileSync(join(f.portfolioDir, "upstreams.conf"))
      }
    })
    await orchestrator.promote("api", "sha256:next")
    assert.deepEqual(activeAtCandidateTest, before)
  })

  it("preserves copied config modes and keeps the candidate tree private", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController()
    let observed:
      | { fileMode: number; sourceMode: number; rootMode: number; dirMode: number }
      | undefined
    const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx, {}, (stage) => {
      if (stage !== "before-candidate-test") return
      observed = {
        fileMode: statSync(join(f.paths.candidateDir, "sites-enabled", "vhost.conf")).mode & 0o777,
        sourceMode: statSync(join(f.root, "sites-enabled", "vhost.conf")).mode & 0o777,
        rootMode: statSync(f.paths.candidateDir).mode & 0o777,
        dirMode: statSync(join(f.paths.candidateDir, "sites-enabled")).mode & 0o777,
      }
    })
    await orchestrator.promote("api", "sha256:next")
    assert.ok(observed)
    assert.equal(observed.sourceMode, 0o600)
    assert.equal(observed.fileMode, 0o600, "a private sites file must keep its mode")
    assert.equal(observed.rootMode, 0o700, "the candidate directory must stay private")
    assert.equal(observed.dirMode, 0o700, "copied candidate directories must stay private")
    assert.equal(readdirSync(f.paths.candidateDir).length, 0)
  })

  it("clears only what it wrote itself in the candidate directory, and refuses one with anything else", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const fakeRuntime = fakeEdgeRuntime()
    const directory = f.paths.candidateDir
    const contents = () =>
      readdirSync(directory, { recursive: true, encoding: "utf8" })
        .sort()
        .map((name) => [name, statSync(join(directory, name)).mode])
    const promote = (hooks?: (stage: string) => void, runtime = fakeEdgeRuntime()) =>
      buildOrchestrator(f, runtime, fakeNginxController(), {}, hooks).promote("api", "sha256:next")
    const refused = (error: unknown) =>
      error instanceof OrchestratorError && error.code === "candidate_directory_refused"

    // Somebody else's directory, also when it uses the same names.
    for (const name of ["data", "nginx.conf"]) {
      mkdirSync(join(directory, name))
      writeFileSync(join(directory, name, "theirs"), "keep")
      chmodSync(directory, 0o755)
      const before = [contents(), statSync(directory).mode, await f.store.readService("api")]
      await assert.rejects(() => promote(undefined, fakeRuntime), refused)
      await buildOrchestrator(f, fakeRuntime, fakeNginxController()).recover()
      assert.deepEqual(
        [contents(), statSync(directory).mode, await f.store.readService("api")],
        before
      )
      assert.deepEqual(fakeRuntime.started, [], "refused before anything was started")
      rmSync(join(directory, name), { recursive: true })
    }

    // Something that appeared beside the files of an operation that died is not removed with them.
    let killed = false
    await assert.rejects(() =>
      promote((stage) => {
        if (stage !== "after-candidate-test" || killed) return
        killed = true
        writeFileSync(join(directory, "theirs"), "keep")
        throw new Error("injected")
      })
    )
    assert.ok(existsSync(join(directory, "nginx.conf")))
    await assert.rejects(() => promote(), refused)
    assert.equal(readFileSync(join(directory, "theirs"), "utf8"), "keep")
    rmSync(join(directory, "theirs"))
    // The rest is ours, also in another process.
    assert.equal((await promote()).retired, true)
    assert.deepEqual(readdirSync(directory), [])

    // A marker that names something outside, or that is not ours, proves nothing.
    writeFileSync(join(f.root, "outside"), "keep")
    for (const marker of ['["../outside"]', '["."]', '[""]', "[", '{"length":1}']) {
      writeFileSync(join(directory, ".portfolio-candidate"), marker)
      await assert.rejects(() => promote(), refused, marker)
      assert.ok(existsSync(join(f.root, "outside")))
    }
  })

  it("preserves the original failure and handles the failed target when candidate cleanup fails", async () => {
    for (const scenario of [
      { label: "proven", fakeOptions: {}, stage: "before-active-test", expectTerminated: true },
      {
        label: "unproven",
        fakeOptions: { reload: false },
        stage: "after-reload",
        expectTerminated: false,
      },
    ] as const) {
      const f = fixture()
      for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
      const fakeRuntime = fakeEdgeRuntime()
      const fakeNginx = fakeNginxController(scenario.fakeOptions)
      const logs: Record<string, unknown>[] = []
      const alerts: unknown[] = []
      const orchestrator = buildOrchestrator(
        f,
        fakeRuntime,
        fakeNginx,
        {
          onLog: (entry: Record<string, unknown>) => logs.push(entry),
          onAlert: (alert: unknown) => alerts.push(alert),
        },
        (hookStage) => {
          if (hookStage !== scenario.stage) return
          rmSync(f.paths.candidateDir, { recursive: true, force: true })
          writeFileSync(f.paths.candidateDir, "blocked")
          throw new Error("original injected failure")
        }
      )
      await assert.rejects(
        () => orchestrator.promote("api", "sha256:next"),
        (error: unknown) =>
          error instanceof OrchestratorError &&
          error.details["cause"] === "original injected failure"
      )
      assert.ok(
        logs.some((entry) => entry["event"] === "deploy.nginx.candidate-cleanup-failed"),
        scenario.label
      )
      if (scenario.expectTerminated) {
        assert.deepEqual(
          fakeRuntime.terminated.map((entry) => entry.slot),
          ["b"],
          "the failed target must still be stopped with proof"
        )
      } else {
        const alert = alerts.find(
          (entry): entry is { kind: string; containerId: string } =>
            typeof entry === "object" &&
            entry !== null &&
            (entry as { kind?: string }).kind === "failed-target-left-running"
        )
        assert.equal(alert?.containerId, "api-b-g4-fake", "the alert must name the target ID")
      }
    }
  })
})

describe("draining timeout, second alert and rollback during draining (T15/T32)", () => {
  it("keeps the old slot draining without SIGTERM when old Nginx PIDs remain, defers/retries retirement, refuses promotion and alerts only at the second limit", async () => {
    let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
    const f = fixture({ now: () => new Date(nowMs) })
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController({ keepOldWorkers: true })
    const alerts: unknown[] = []
    const orchestrator = buildOrchestrator(
      f,
      fakeRuntime,
      fakeNginx,
      { onAlert: (alert: unknown) => alerts.push(alert) },
      undefined
    )
    const result = await orchestrator.promote("api", "sha256:next")
    assert.equal(result.activeSlot, "b")
    assert.equal(result.retired, false)
    assert.equal(result.drainingSlot, "a")
    assert.equal(result.alert, false)
    assert.deepEqual(alerts, [])
    assert.equal(fakeRuntime.terminated.length, 0, "old slot must not receive SIGTERM")
    let state = await f.store.readService("api")
    assert.equal(state.slots.b.state, "active")
    assert.equal(state.slots.a.state, "draining")
    assert.equal(state.slots.a.retireAttempts, 1)
    assert.equal(state.slots.a.drainingSince, "2026-12-24T12:00:00.000Z")
    assert.equal(state.slots.a.firstDeadlineAt, "2026-12-24T12:00:00.120Z")
    assert.equal(state.slots.a.secondDeadlineAt, "2026-12-24T12:00:00.240Z")

    await assert.rejects(
      () => orchestrator.promote("api", "sha256:third"),
      (error: unknown) =>
        error instanceof OrchestratorError && error.code === "promotion_blocked_by_draining"
    )

    // Before the first deadline: still no alert.
    nowMs = Date.parse("2026-12-24T12:00:00.100Z")
    let retry = await orchestrator.retire("api")
    assert.equal(retry.retired, false)
    assert.equal(retry.alert, false)
    assert.equal(retry.retireAttempts, 2)
    assert.deepEqual(alerts, [])

    // Between the first (120 ms) and second (240 ms) limits: the first limit must not alert.
    nowMs = Date.parse("2026-12-24T12:00:00.180Z")
    retry = await orchestrator.retire("api")
    assert.equal(retry.retired, false)
    assert.equal(retry.alert, false)
    assert.equal(retry.retireAttempts, 3)
    assert.deepEqual(alerts, [])

    nowMs = Date.parse("2026-12-24T12:00:01.000Z")
    retry = await orchestrator.retire("api")
    assert.equal(retry.retired, false)
    assert.equal(retry.alert, true)
    assert.equal(retry.retireAttempts, 4)
    assert.equal(alerts.length, 1)
    assert.match(JSON.stringify(alerts[0]), /second-limit-exceeded/)
    assert.equal(fakeRuntime.terminated.length, 0)

    retry = await orchestrator.retire("api")
    assert.equal(retry.alert, false, "the alert must not repeat after the second limit")
    assert.equal(alerts.length, 1)

    // Old workers finally leave; only now the old slot receives SIGTERM once.
    fakeNginx.setWorkers([12, 13])
    retry = await orchestrator.retire("api")
    assert.equal(retry.retired, true)
    assert.equal(fakeRuntime.terminated.length, 1)
    const terminated = fakeRuntime.terminated[0]
    assert.ok(terminated)
    assert.equal(terminated.slot, "a")
    assert.equal(terminated.containerId, "api-a-live")
    state = await f.store.readService("api")
    assert.equal(state.slots.a.state, "retired")
    assert.equal(state.slots.b.state, "active")
  })

  it("rolls back during draining by reactivating the previous live slot without signalling it and receives traffic again", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const before = readFileSync(join(f.portfolioDir, "upstreams.conf"))
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController({ keepOldWorkers: true })
    const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx)
    const promoted = await orchestrator.promote("api", "sha256:next")
    assert.equal(promoted.drainingSlot, "a")
    const bBytes = readFileSync(join(f.portfolioDir, "upstreams.conf"))
    assert.notDeepEqual(bBytes, before)
    // Let the old Nginx workers of the first generation leave before rollback; the promoted
    // generation remains. The draining API process is still alive.
    fakeNginx.setWorkers([12, 13])
    fakeNginx.flags.keepOldWorkers = false
    const rolled = await orchestrator.rollback("api")
    assert.equal(rolled.activeSlot, "a")
    assert.equal(rolled.retired, true)
    assert.equal(rolled.drainingSlot, null)
    assert.equal(rolled.generation, 3)
    assert.deepEqual(
      fakeRuntime.started.map((entry) => entry.slot),
      ["b"],
      "rollback reactivates, does not start another API container"
    )
    assert.equal(
      fakeRuntime.terminated.some((entry) => entry.slot === "a"),
      false
    )
    assert.deepEqual(
      fakeRuntime.terminated.map((entry) => entry.slot),
      ["b"]
    )
    const restored = readFileSync(join(f.portfolioDir, "upstreams.conf"), "utf8")
    assert.match(
      restored,
      /upstream portfolio_api \{\n {4}server unix:\/run\/portfolio\/api\/a\.sock;/
    )
    assert.match(
      restored,
      /upstream portfolio_web \{\n {4}server unix:\/run\/portfolio\/web\/a\.sock;/
    )
    const state = await f.store.readService("api")
    assert.equal(state.slots.a.state, "active")
    assert.equal(state.slots.b.state, "retired")
    assert.equal(state.slots.a.digest, "sha256:previous")
    assert.equal(state.slots.a.generation, 3)
  })

  it("refuses rollback to a draining slot whose previous process is no longer alive", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController({ keepOldWorkers: true })
    const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx)
    await orchestrator.promote("api", "sha256:next")
    fakeRuntime.flags.alive = false
    await assert.rejects(
      () => orchestrator.rollback("api"),
      (error: unknown) =>
        error instanceof OrchestratorError && error.code === "rollback_slot_not_alive"
    )
    const state = await f.store.readService("api")
    assert.equal(state.slots.a.state, "draining")
    assert.equal(state.slots.b.state, "active")
    assert.equal(fakeRuntime.terminated.length, 0)
  })
})
describe("edge slot orchestrator (T15/T32)", () => {
  it("promotes the inactive slot through candidate nginx -t -c, atomic rename, nginx -t, reload, worker generation and SIGTERM after old PIDs are gone", async () => {
    const { store, paths, portfolioDir, initialize } = fixture()
    for (const service of ["web", "api", "rum"] as const) await initialize(service)
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController({ workerPids: [10, 11] })
    const orchestrator = new NginxEdgeOrchestrator({
      store,
      paths,
      runtime: fakeRuntime.runtime,
      controller: fakeNginx.controller,
      pollIntervalMs: 5,
      timing: {
        startupTimeoutMs: 200,
        reloadTimeoutMs: 200,
        generationTimeoutMs: 200,
        retireTimeoutMs: 200,
        alertAfterMs: 200,
      },
    })
    const result = await orchestrator.promote("api", "sha256:next")
    assert.equal(result.activeSlot, "b")
    assert.equal(result.retired, true)
    const state = await store.readService("api")
    assert.equal(state.slots.b.state, "active")
    assert.equal(state.slots.b.digest, "sha256:next")
    assert.equal(state.slots.b.generation, 4)
    assert.equal(state.slots.a.state, "retired")
    assert.equal(state.slots.a.digest, "sha256:previous")
    const active = readFileSync(join(portfolioDir, "upstreams.conf"), "utf8")
    assert.match(
      active,
      /upstream portfolio_api \{\n {4}server unix:\/run\/portfolio\/api\/b\.sock;/
    )
    assert.match(
      active,
      /upstream portfolio_web \{\n {4}server unix:\/run\/portfolio\/web\/a\.sock;/
    )
    assert.match(
      active,
      /upstream portfolio_rum \{\n {4}server unix:\/run\/portfolio\/rum\/a\.sock;/
    )
    assert.ok(
      fakeNginx.calls.includes("test-candidate:/etc/nginx/candidate/nginx.conf"),
      JSON.stringify(fakeNginx.calls)
    )
    assert.ok(
      fakeNginx.calls.indexOf("test-candidate:/etc/nginx/candidate/nginx.conf") <
        fakeNginx.calls.indexOf("test-active")
    )
    assert.ok(fakeNginx.calls.indexOf("test-active") < fakeNginx.calls.indexOf("reload"))
    assert.equal(fakeNginx.calls.filter((call) => call === "reload").length, 1)
    assert.deepEqual(
      fakeRuntime.terminated.map((instance) => [
        instance.service,
        instance.slot,
        instance.containerId,
      ]),
      [["api", "a", "api-a-live"]]
    )
    // The target candidate config was staged with rewritten absolute includes and removed after.
    assert.equal(readdirSync(paths.candidateDir).length, 0)
    // Untouched global config bytes.
    assert.equal(
      readFileSync(paths.mainConfigPath, "utf8"),
      "events {}\nhttp {\n  include /etc/nginx/portfolio/edge.conf;\n}\n"
    )
  })

  it("restores the exact previous include bytes and keeps the old slot active when candidate validation fails", async () => {
    const { store, paths, portfolioDir, initialize } = fixture()
    for (const service of ["web", "api", "rum"] as const) await initialize(service)
    const before = readFileSync(join(portfolioDir, "upstreams.conf"))
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController({ testCandidate: false })
    const orchestrator = new NginxEdgeOrchestrator({
      store,
      paths,
      runtime: fakeRuntime.runtime,
      controller: fakeNginx.controller,
      pollIntervalMs: 5,
      timing: {
        startupTimeoutMs: 200,
        reloadTimeoutMs: 200,
        generationTimeoutMs: 200,
        retireTimeoutMs: 200,
        alertAfterMs: 200,
      },
    })
    await assert.rejects(
      () => orchestrator.promote("api", "sha256:next"),
      (error: unknown) =>
        error instanceof OrchestratorError &&
        error.code === "deployment_failed" &&
        error.details["stage"] === "candidate-validation"
    )
    assert.deepEqual(readFileSync(join(portfolioDir, "upstreams.conf")), before)
    const state = await store.readService("api")
    assert.equal(state.slots.a.state, "active")
    assert.equal(state.slots.b.state, "retired")
    assert.deepEqual(
      fakeRuntime.terminated.map((instance) => instance.slot),
      ["b"],
      "only the failed new slot is stopped; the old active slot never receives SIGTERM"
    )
    assert.equal(fakeNginx.reloads, 0)
    assert.equal(
      fakeRuntime.terminated.some((instance) => instance.slot === "a"),
      false
    )
  })
})

describe("edge failures after the switch never roll back to a dead slot (item 1 matrix)", () => {
  const assertConsistent = async (
    f: ReturnType<typeof fixture>,
    service: EdgeService,
    activeSlot: Slot
  ) => {
    const state = await f.store.readService(service)
    assert.equal(state.slots[activeSlot].state, "active")
    const include = readFileSync(join(f.portfolioDir, "upstreams.conf"), "utf8")
    const pattern = new RegExp(
      `upstream portfolio_${service} \\{[\\s\\S]*?server unix:/run/portfolio/${service}/${activeSlot}\\.sock;`
    )
    assert.match(include, pattern)
    return state
  }

  it("aborts before SIGTERM and keeps the committed new slot when the commit state write fails, restoring safely to the old live slot", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const before = readFileSync(join(f.portfolioDir, "upstreams.conf"))
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController()
    // The first write only records the intent.
    let writes = 0
    f.setWriteHook((path) => {
      if (path.endsWith("api-state.json") && ++writes === 2) throw new Error("ENOSPC")
    })
    const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx)
    await assert.rejects(
      () => orchestrator.promote("api", "sha256:next"),
      expectStage("state-save")
    )
    assert.deepEqual(readFileSync(join(f.portfolioDir, "upstreams.conf")), before)
    const state = await f.store.readService("api")
    assert.equal(state.slots.a.state, "active")
    assert.equal(state.slots.b.state, "retired")
    assert.deepEqual(
      fakeRuntime.terminated.map((entry) => entry.slot),
      ["b"]
    )
    assert.ok(fakeNginx.reloads >= 2)
  })

  it("keeps the include on the new live slot when the deferred retirement save fails", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController({ keepOldWorkers: true })
    let writes = 0
    f.setWriteHook((path) => {
      if (path.endsWith("api-state.json") && ++writes === 3) throw new Error("EIO")
    })
    const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx)
    await assert.rejects(
      () => orchestrator.promote("api", "sha256:next"),
      expectStage("retire-deferred-save")
    )
    const state = await assertConsistent(f, "api", "b")
    assert.equal(state.slots.a.state, "draining")
    assert.equal(state.slots.a.terminationSentAt, undefined)
    assert.deepEqual(fakeRuntime.terminated, [])
    assert.equal(fakeRuntime.instances.has("api-b-g4-fake"), true)
  })

  it("does not send SIGTERM when the signal-marker state write fails", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController()
    let writes = 0
    f.setWriteHook((path) => {
      if (path.endsWith("api-state.json") && ++writes === 3) throw new Error("ENOSPC")
    })
    const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx)
    await assert.rejects(
      () => orchestrator.promote("api", "sha256:next"),
      expectStage("signal-state-save")
    )
    const state = await assertConsistent(f, "api", "b")
    assert.equal(state.slots.a.state, "draining")
    assert.equal(state.slots.a.terminationSentAt, undefined)
    assert.deepEqual(fakeRuntime.terminated, [])
    assert.equal(fakeRuntime.instances.has("api-b-g4-fake"), true)
  })

  it("keeps the new live slot active when the retired-state write fails after the old slot got SIGTERM", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController()
    let writes = 0
    f.setWriteHook((path) => {
      if (path.endsWith("api-state.json") && ++writes === 4) throw new Error("EIO")
    })
    const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx)
    await assert.rejects(
      () => orchestrator.promote("api", "sha256:next"),
      expectStage("retired-state-save")
    )
    const state = await assertConsistent(f, "api", "b")
    assert.equal(state.slots.a.state, "draining")
    assert.equal(typeof state.slots.a.terminationSentAt, "string")
    assert.deepEqual(
      fakeRuntime.terminated.map((entry) => entry.slot),
      ["a"]
    )
    assert.equal(fakeRuntime.instances.has("api-b-g4-fake"), true)
  })

  for (const [stage, expectRetired, expectSignal] of [
    ["before-wait-workers", false, false],
    ["after-wait-workers", false, false],
    ["before-terminate", false, false],
    ["after-terminate", true, true],
  ] as const) {
    it(`keeps the new active slot consistent when the ${stage} hook throws`, async () => {
      const f = fixture()
      for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
      const fakeRuntime = fakeEdgeRuntime()
      const fakeNginx = fakeNginxController()
      const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx, {}, (hookStage) => {
        if (hookStage === stage) throw new Error(`injected ${stage}`)
      })
      await assert.rejects(() => orchestrator.promote("api", "sha256:next"), expectStage(stage))
      const state = await assertConsistent(f, "api", "b")
      if (expectRetired) {
        assert.equal(state.slots.a.state, "retired")
      } else {
        assert.equal(state.slots.a.state, "draining")
        assert.equal(state.slots.a.terminationSentAt, undefined)
      }
      assert.deepEqual(
        fakeRuntime.terminated.map((entry) => entry.slot),
        expectSignal ? ["a"] : []
      )
      assert.equal(fakeRuntime.instances.has("api-b-g4-fake"), true)
    })
  }
})

describe("shared Nginx generations and rollback safety (round 2 items 1 and 2)", () => {
  it("promotes another service while a previous service or an external reload left shutting-down workers", async () => {
    const first = fixture()
    for (const service of ["web", "api", "rum"] as const) await first.initialize(service)
    const firstRuntime = fakeEdgeRuntime()
    const firstNginx = fakeNginxController({ workerPids: [10], keepOldWorkers: true })
    const firstOrchestrator = buildOrchestrator(first, firstRuntime, firstNginx)
    const web = await firstOrchestrator.promote("web", "sha256:next")
    assert.equal(web.drainingSlot, "a")
    assert.deepEqual(firstNginx.activeWorkers, [11])
    assert.deepEqual(firstNginx.exitingWorkers, [10])
    const api = await firstOrchestrator.promote("api", "sha256:next")
    assert.equal(api.activeSlot, "b")
    assert.equal(api.generation, 4)
    const apiState = await first.store.readService("api")
    assert.equal(apiState.slots.b.state, "active")
    assert.equal(firstNginx.reloads, 2)

    const second = fixture()
    for (const service of ["web", "api", "rum"] as const) await second.initialize(service)
    const secondRuntime = fakeEdgeRuntime()
    const secondNginx = fakeNginxController({ workerPids: [10], exitingWorkerPids: [9] })
    const secondOrchestrator = buildOrchestrator(second, secondRuntime, secondNginx)
    const external = await secondOrchestrator.promote("api", "sha256:next")
    assert.equal(external.activeSlot, "b")
    const webState = await second.store.readService("web")
    assert.equal(webState.slots.a.state, "active")
  })

  it("records workers created by a failed rollback reload so retire never signals a slot still in use", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const fakeRuntime = fakeEdgeRuntime({ terminateExits: true })
    const fakeNginx = fakeNginxController({ workerPids: [10], keepOldWorkers: true })
    let afterGeneration = 0
    const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx, {}, (stage) => {
      if (stage !== "after-generation") return
      afterGeneration++
      if (afterGeneration === 2) {
        fakeNginx.flags.reload = false
        throw new Error("injected rollback failure after reload")
      }
    })
    const promoted = await orchestrator.promote("api", "sha256:next")
    assert.equal(promoted.drainingSlot, "a")
    await assert.rejects(() => orchestrator.rollback("api"), expectStage("worker-generation"))
    const stateAfterFailure = await f.store.readService("api")
    assert.equal(stateAfterFailure.slots.a.state, "draining")
    assert.equal(stateAfterFailure.slots.b.state, "active")
    assert.ok(
      stateAfterFailure.slots.a.retiringWorkerPids?.includes(12),
      `new rollback worker PID must be recorded: ${JSON.stringify(
        stateAfterFailure.slots.a.retiringWorkerPids
      )}`
    )
    // The old promotion worker exits, but the failed rollback's worker still serves slot a.
    fakeNginx.setWorkers([12], [12])
    const retired = await orchestrator.retire("api")
    assert.equal(retired.retired, false)
    assert.deepEqual(fakeRuntime.terminated, [])
    const finalState = await f.store.readService("api")
    assert.equal(finalState.slots.a.state, "draining")
    assert.equal(finalState.slots.a.terminationSentAt, undefined)
  })
})

describe("second-limit alerts after termination failures (round 2 item 4)", () => {
  it("alerts once at the second limit when terminating a draining slot fails after recording SIGTERM", async () => {
    let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
    const f = fixture({ now: () => new Date(nowMs) })
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const fakeRuntime = fakeEdgeRuntime({ terminateExits: false })
    const fakeNginx = fakeNginxController()
    const alerts: unknown[] = []
    const orchestrator = buildOrchestrator(
      f,
      fakeRuntime,
      fakeNginx,
      { onAlert: (alert: unknown) => alerts.push(alert) },
      undefined
    )
    const promoted = await orchestrator.promote("api", "sha256:next")
    assert.equal(promoted.retired, false)
    assert.equal(promoted.alert, false)
    const afterFailure = await f.store.readService("api")
    assert.equal(typeof afterFailure.slots.a.terminationSentAt, "string")
    assert.deepEqual(alerts, [])
    nowMs = Date.parse("2026-12-24T12:00:10.000Z")
    const retried = await orchestrator.retire("api")
    assert.equal(retried.retired, false)
    assert.equal(retried.alert, true)
    assert.equal(alerts.length, 1)
    assert.match(JSON.stringify(alerts[0]), /second-limit-exceeded/)
    const repeated = await orchestrator.retire("api")
    assert.equal(repeated.alert, false)
    assert.equal(alerts.length, 1)
    const state = await f.store.readService("api")
    assert.equal(typeof state.slots.a.alertedAt, "string")
  })

  it("alerts once at the second limit when the process crashed between persisting terminationSentAt and signalling", async () => {
    let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
    const f = fixture({ now: () => new Date(nowMs) })
    await f.initialize("api")
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController()
    const alerts: unknown[] = []
    const orchestrator = buildOrchestrator(
      f,
      fakeRuntime,
      fakeNginx,
      { onAlert: (alert: unknown) => alerts.push(alert) },
      undefined
    )
    const state = await f.store.readService("api")
    await f.store.saveService({
      service: "api",
      slots: {
        a: {
          ...state.slots.a,
          state: "draining",
          updatedAt: "2026-12-24T11:59:00.000Z",
          drainingSince: "2026-12-24T11:59:00.000Z",
          firstDeadlineAt: "2026-12-24T11:59:01.000Z",
          secondDeadlineAt: "2026-12-24T11:59:02.000Z",
          alertedAt: null,
          retireAttempts: 0,
          retiringWorkerPids: [10],
          terminationSentAt: "2026-12-24T11:59:00.000Z",
        },
        b: {
          ...state.slots.b,
          state: "active",
          digest: "sha256:next",
          generation: 4,
          containerId: "api-b-live",
          updatedAt: "2026-12-24T11:59:00.000Z",
        },
      },
    })
    writeFileSync(
      join(f.portfolioDir, "upstreams.conf"),
      readFileSync(join(f.portfolioDir, "upstreams.conf"), "utf8").replace(
        "unix:/run/portfolio/api/a.sock",
        "unix:/run/portfolio/api/b.sock"
      )
    )
    fakeNginx.setWorkers([12, 13])
    nowMs = Date.parse("2026-12-24T12:00:10.000Z")
    const retried = await orchestrator.retire("api")
    assert.equal(retried.retired, false)
    assert.equal(retried.alert, true)
    assert.equal(alerts.length, 1)
    assert.match(JSON.stringify(alerts[0]), /second-limit-exceeded/)
    assert.deepEqual(fakeRuntime.terminated, [], "must never send a second SIGTERM")
    const repeated = await orchestrator.retire("api")
    assert.equal(repeated.alert, false)
    assert.equal(alerts.length, 1)
  })
})

describe("atomic include writes and coherent state commit failures (round 2 items 5 and 7)", () => {
  it("keeps the active include bytes and cleans temporary files when the write fails before rename", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const before = readFileSync(join(f.portfolioDir, "upstreams.conf"))
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController()
    const orchestrator = buildOrchestrator(
      f,
      fakeRuntime,
      fakeNginx,
      {
        atomicWriteHook: (phase) => {
          if (phase === "before-rename") throw new Error("injected include rename failure")
        },
      },
      undefined
    )
    await assert.rejects(() => orchestrator.promote("api", "sha256:next"), expectStage("rename"))
    assert.deepEqual(readFileSync(join(f.portfolioDir, "upstreams.conf")), before)
    assert.deepEqual(
      readdirSync(f.portfolioDir).filter((entry) => entry.endsWith(".tmp")),
      []
    )
    assert.equal(fakeNginx.reloads, 0)
    const state = await f.store.readService("api")
    assert.equal(state.slots.a.state, "active")
    assert.equal(state.slots.b.state, "retired")
  })

  it("restores the include and keeps the old slot active when state save fails after the state rename", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const before = readFileSync(join(f.portfolioDir, "upstreams.conf"))
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController()
    let afterRenameCalls = 0
    f.setAfterRenameHook((path) => {
      if (path.endsWith("api-state.json") && ++afterRenameCalls === 2) {
        throw new Error("injected directory fsync failure")
      }
    })
    const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx)
    await assert.rejects(
      () => orchestrator.promote("api", "sha256:next"),
      expectStage("state-save")
    )
    assert.deepEqual(readFileSync(join(f.portfolioDir, "upstreams.conf")), before)
    const state = await f.store.readService("api")
    assert.equal(state.slots.a.state, "active")
    assert.equal(state.slots.b.state, "retired")
    assert.deepEqual(
      fakeRuntime.terminated.map((entry) => entry.slot),
      ["b"]
    )
    assert.equal(
      fakeRuntime.terminated.some((entry) => entry.slot === "a"),
      false
    )
    const retired = await orchestrator.retire("api")
    assert.equal(retired.retired, true)
    assert.equal(
      fakeRuntime.terminated.some((entry) => entry.slot === "a"),
      false
    )
  })

  it("rejects the commit and restores the include when both post-rename fsyncs fail on the state write", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const before = readFileSync(join(f.portfolioDir, "upstreams.conf"))
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController()
    let renameCalls = 0
    f.setAfterRenameHook((path) => {
      // The first write only records the intent.
      if (path.endsWith("api-state.json") && [2, 3].includes(++renameCalls)) {
        throw new Error("injected directory fsync failure")
      }
    })
    const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx)
    await assert.rejects(
      () => orchestrator.promote("api", "sha256:next"),
      expectStage("state-save")
    )
    assert.deepEqual(readFileSync(join(f.portfolioDir, "upstreams.conf")), before)
    const state = await f.store.readService("api")
    assert.equal(state.slots.a.state, "active")
    assert.equal(state.slots.b.state, "retired")
    assert.deepEqual(
      fakeRuntime.terminated.map((entry) => entry.slot),
      ["b"]
    )
    assert.equal(
      fakeRuntime.instances.has("api-b-g4-fake"),
      false,
      "the failed target must be cleaned after the restored configuration is confirmed"
    )
  })
})

describe("coherent retire and rollback proof gates (round 3 items 1, 4, 5 and 6)", () => {
  it("refuses retire with STATE_CORRUPT without signalling when include points the slot already serving after a crash before state save", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController({ keepOldWorkers: true })
    const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx)
    const promoted = await orchestrator.promote("api", "sha256:next")
    assert.equal(promoted.drainingSlot, "a")
    // Simulate the rollback process dying after the include rename (and after Nginx loaded slot a):
    // include points a, while state still says b active and a draining with only old PIDs.
    writeFileSync(
      join(f.portfolioDir, "upstreams.conf"),
      readFileSync(join(f.portfolioDir, "upstreams.conf"), "utf8").replace(
        "unix:/run/portfolio/api/b.sock",
        "unix:/run/portfolio/api/a.sock"
      )
    )
    fakeNginx.setWorkers([12, 13])
    const beforeTerminated = fakeRuntime.terminated.length
    await assert.rejects(
      () => orchestrator.retire("api"),
      (error: unknown) => error instanceof OrchestratorError && error.code === "state_corrupt"
    )
    assert.equal(fakeRuntime.terminated.length, beforeTerminated)
    assert.equal(
      fakeRuntime.terminated.some((entry) => entry.slot === "a"),
      false
    )
    assert.match(readFileSync(join(f.portfolioDir, "upstreams.conf"), "utf8"), /api\/a\.sock/)
  })

  it("refuses to promote when a crashed promotion left the include on the new live slot while state says the old active slot", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    // Simulate state still at a active while include was already renamed to b before the crash.
    const state = await f.store.readService("api")
    writeFileSync(
      join(f.portfolioDir, "upstreams.conf"),
      readFileSync(join(f.portfolioDir, "upstreams.conf"), "utf8").replace(
        "unix:/run/portfolio/api/a.sock",
        "unix:/run/portfolio/api/b.sock"
      )
    )
    assert.equal(state.slots.a.state, "active")
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController()
    const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx)
    await assert.rejects(
      () => orchestrator.promote("api", "sha256:third"),
      (error: unknown) => error instanceof OrchestratorError && error.code === "state_corrupt"
    )
    assert.deepEqual(fakeRuntime.started, [])
    assert.equal(fakeRuntime.terminated.length, 0)
    assert.equal(fakeNginx.reloads, 0)
  })

  it("keeps retirement blocked until workers can be observed and records new suspect PIDs before any SIGTERM", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const state = await f.store.readService("api")
    await f.store.saveService({
      service: "api",
      slots: {
        a: {
          ...state.slots.a,
          state: "draining",
          digest: "sha256:previous",
          generation: 3,
          containerId: "api-a-live",
          updatedAt: "2026-12-24T11:00:00.000Z",
          drainingSince: "2026-12-24T11:00:00.000Z",
          firstDeadlineAt: "2026-12-24T11:00:10.000Z",
          secondDeadlineAt: "2026-12-24T11:00:20.000Z",
          alertedAt: null,
          retireAttempts: 0,
          retiringWorkerPids: [10],
          retirementBlockedAt: "2026-12-24T11:00:00.000Z",
        },
        b: {
          ...state.slots.b,
          state: "active",
          digest: "sha256:next",
          generation: 4,
          containerId: "api-b-live",
          updatedAt: "2026-12-24T11:00:00.000Z",
          retireAttempts: 0,
        },
      },
    })
    writeFileSync(
      join(f.portfolioDir, "upstreams.conf"),
      readFileSync(join(f.portfolioDir, "upstreams.conf"), "utf8").replace(
        "unix:/run/portfolio/api/a.sock",
        "unix:/run/portfolio/api/b.sock"
      )
    )
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController({ keepOldWorkers: true })
    const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx)
    fakeNginx.flags.workersObserved = false
    const blocked = await orchestrator.retire("api")
    assert.equal(blocked.retired, false)
    assert.equal(fakeRuntime.terminated.length, 0)
    let stored = await f.store.readService("api")
    assert.equal(stored.slots.a.retirementBlockedAt, "2026-12-24T11:00:00.000Z")

    fakeNginx.flags.workersObserved = true
    fakeNginx.setWorkers([10, 12])
    const proof = await orchestrator.retire("api")
    assert.equal(proof.retired, false)
    assert.equal(fakeRuntime.terminated.length, 0)
    stored = await f.store.readService("api")
    assert.equal(stored.slots.a.retirementBlockedAt, undefined)
    assert.deepEqual(stored.slots.a.retiringWorkerPids, [10, 12])

    fakeNginx.setWorkers([12])
    const waiting = await orchestrator.retire("api")
    assert.equal(waiting.retired, false)
    assert.equal(fakeRuntime.terminated.length, 0)

    fakeNginx.setWorkers([])
    const done = await orchestrator.retire("api")
    assert.equal(done.retired, true)
    assert.deepEqual(
      fakeRuntime.terminated.map((entry) => entry.slot),
      ["a"]
    )
  })

  it("keeps the rollback retirement guard when the failed rollback cannot save exposed PIDs or observe workers", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController({ keepOldWorkers: true })
    let failSaves = false
    f.setWriteHook((path) => {
      if (failSaves && path.endsWith("api-state.json")) throw new Error("ENOSPC")
    })
    let rollbackReloads = 0
    const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx, {}, (stage) => {
      if (stage === "after-reload") {
        rollbackReloads++
        if (rollbackReloads === 2) {
          failSaves = true
          fakeNginx.flags.workersObserved = false
          throw new Error("injected rollback failure after reload")
        }
      }
    })
    const promoted = await orchestrator.promote("api", "sha256:next")
    assert.equal(promoted.drainingSlot, "a")
    fakeNginx.setWorkers([12, 13])
    await assert.rejects(() => orchestrator.rollback("api"), expectStage("reload"))
    let stored = await f.store.readService("api")
    assert.equal(stored.slots.a.state, "draining")
    assert.equal(typeof stored.slots.a.retirementBlockedAt, "string")
    assert.equal(
      fakeRuntime.terminated.some((entry) => entry.slot === "a"),
      false
    )

    failSaves = false
    fakeNginx.flags.workersObserved = true
    fakeNginx.setWorkers([14, 15])
    const proof = await orchestrator.retire("api")
    assert.equal(proof.retired, false)
    assert.equal(
      fakeRuntime.terminated.some((entry) => entry.slot === "a"),
      false
    )
    stored = await f.store.readService("api")
    assert.equal(stored.slots.a.retirementBlockedAt, undefined)
    assert.ok(stored.slots.a.retiringWorkerPids?.includes(14))
    fakeNginx.setWorkers([])
    const done = await orchestrator.retire("api")
    assert.equal(done.retired, true)
    assert.deepEqual(
      fakeRuntime.terminated.map((entry) => entry.slot),
      ["a"]
    )
  })

  it("waits for Nginx workers that loaded the failed new target to disappear before terminating it", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const fakeRuntime = fakeEdgeRuntime()
    const fakeNginx = fakeNginxController({ keepOldWorkers: true })
    let writes = 0
    f.setWriteHook((path) => {
      // The first one only records the intent.
      if (path.endsWith("api-state.json") && ++writes > 1) throw new Error("ENOSPC")
    })
    const orchestrator = buildOrchestrator(f, fakeRuntime, fakeNginx)
    await assert.rejects(
      () => orchestrator.promote("api", "sha256:next"),
      expectStage("state-save")
    )
    assert.deepEqual(fakeRuntime.terminated, [], "no SIGTERM while old target workers still exist")
    assert.equal(fakeRuntime.instances.has("api-b-g4-fake"), true)
    const state = await f.store.readService("api")
    assert.equal(state.slots.a.state, "active")
    assert.equal(state.slots.b.state, "retired")
  })

  it("logs the redacted terminate error cause through onLog", async () => {
    const f = fixture()
    for (const service of ["web", "api", "rum"] as const) await f.initialize(service)
    const fakeRuntime = fakeEdgeRuntime()
    const logs: Record<string, unknown>[] = []
    const failingRuntime = {
      ...fakeRuntime.runtime,
      terminate: async () => {
        throw new Error("docker kill failed: injected redacted cause")
      },
    }
    const fakeNginx = fakeNginxController()
    const orchestratorWithFailing = new NginxEdgeOrchestrator({
      store: f.store,
      paths: f.paths,
      runtime: failingRuntime,
      controller: fakeNginx.controller,
      pollIntervalMs: 5,
      timing: {
        startupTimeoutMs: 120,
        reloadTimeoutMs: 120,
        generationTimeoutMs: 120,
        retireTimeoutMs: 120,
        alertAfterMs: 120,
      },
      onLog: (entry: Record<string, unknown>) => logs.push(entry),
    })
    const result = await orchestratorWithFailing.promote("api", "sha256:next")
    assert.equal(result.retired, false)
    const failedLog = logs.find((entry) => entry["event"] === "deploy.nginx.terminate-failed")
    assert.ok(failedLog, JSON.stringify(logs))
    assert.match(String(failedLog["error"]), /injected redacted cause/)
  })
})
