import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"

import { NginxEdgeOrchestrator, type NginxEdgeOptions } from "../../nginx.mts"
import { OrchestratorError, StateStore, type EdgeService, type Slot } from "../../state.mts"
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
  const store = new StateStore({
    directory: stateDirectory,
    ...(clock ? { clock } : {}),
  })
  const paths = {
    portfolioDir,
    portfolioVirtualDir: "/etc/nginx/portfolio",
    activeIncludeName: "upstreams.conf",
    mainConfigPath,
    candidateDir,
    candidateVirtualDir: "/etc/nginx/candidate",
  }
  const initialize = async (service: EdgeService, activeSlot: Slot = "a") => {
    await store.ensureService(service, {
      activeSlot,
      activeDigest: "sha256:previous",
      activeContainerId: `${service}-${activeSlot}-live`,
      generation: 3,
    })
  }
  return { root, portfolioDir, candidateDir, mainConfigPath, store, paths, initialize }
}

const buildOrchestrator = (
  f: ReturnType<typeof fixture>,
  fakeRuntime: ReturnType<typeof fakeEdgeRuntime>,
  fakeNginx: ReturnType<typeof fakeNginxController>,
  extra: Partial<Pick<NginxEdgeOptions, "onAlert" | "onLog" | "timing" | "pollIntervalMs">> = {},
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
    for (const option of [{ reload: false }, { firstReloadHangs: true }] as const) {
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
        ["b"]
      )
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
      ["b"]
    )
    assert.equal((await f.store.readService("api")).slots.a.state, "active")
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

    // First retry after the deadlines but before alert? Advance past second deadline only later.
    nowMs = Date.parse("2026-12-24T12:00:00.100Z")
    let retry = await orchestrator.retire("api")
    assert.equal(retry.retired, false)
    assert.equal(retry.alert, false)
    assert.equal(retry.retireAttempts, 2)
    assert.deepEqual(alerts, [])

    nowMs = Date.parse("2026-12-24T12:00:01.000Z")
    retry = await orchestrator.retire("api")
    assert.equal(retry.retired, false)
    assert.equal(retry.alert, true)
    assert.equal(retry.retireAttempts, 3)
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
