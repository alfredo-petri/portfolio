import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import https from "node:https"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, it } from "node:test"
import { pathToFileURL } from "node:url"

import { NginxEdgeOrchestrator } from "../../nginx.mts"
import {
  DockerEdgeSlotRuntime,
  DockerNginxController,
  DockerWorkerRuntime,
  sweepAbandonedEnvFiles,
} from "../../runtime.mts"
import { OrchestratorError, StateStore } from "../../state.mts"
import { WorkerOrchestrator } from "../../worker.mts"
import { startNginxFixture } from "../helpers/deploy-env.mts"
import { fakeEdgeRuntime, fakeNginxController } from "../helpers/fakes.mts"

const tempDirectories: string[] = []
const originalPath = process.env.PATH
const originalLog = process.env.FAKE_DOCKER_LOG
const originalPsIds = process.env.FAKE_DOCKER_PS_IDS
const originalMode = process.env.FAKE_DOCKER_MODE
const originalWorkers = process.env.FAKE_DOCKER_WORKERS
const originalContext = process.env.PORTFOLIO_DOCKER_CONTEXT

afterEach(() => {
  process.env.PATH = originalPath
  if (originalLog === undefined) delete process.env.FAKE_DOCKER_LOG
  else process.env.FAKE_DOCKER_LOG = originalLog
  if (originalPsIds === undefined) delete process.env.FAKE_DOCKER_PS_IDS
  else process.env.FAKE_DOCKER_PS_IDS = originalPsIds
  if (originalMode === undefined) delete process.env.FAKE_DOCKER_MODE
  else process.env.FAKE_DOCKER_MODE = originalMode
  if (originalWorkers === undefined) delete process.env.FAKE_DOCKER_WORKERS
  else process.env.FAKE_DOCKER_WORKERS = originalWorkers
  if (originalContext === undefined) delete process.env.PORTFOLIO_DOCKER_CONTEXT
  else process.env.PORTFOLIO_DOCKER_CONTEXT = originalContext
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

const setupFakeDocker = () => {
  const directory = mkdtempSync(join(tmpdir(), "portfolio-fake-docker-"))
  tempDirectories.push(directory)
  const logPath = join(directory, "argv.log")
  const dockerPath = join(directory, "docker")
  writeFileSync(
    dockerPath,
    `#!/bin/sh
LOG="$FAKE_DOCKER_LOG"
printf 'CALL:%s\\n' "$*" >> "$LOG"
case "$*" in
  *"{{json .Config.Env}}"*)
    printf '%s\\n' '["API_TOKEN=SENTINEL_TOKEN_VALUE_123456","NODE_ENV=production"]'
    exit 0;;
  *"ready-command"*)
    if [ "$3" = "inspect" ]; then echo '["true"]'; exit 0; fi;;
esac
if [ "$FAKE_DOCKER_MODE" = "readiness" ]; then
  case "$3" in
    ps) exit 0;;
    create|start) exit 0;;
    inspect)
      if [ -f "$LOG.killed" ]; then
        echo exited
        exit 0
      fi
      case "$*" in
        *status=*) echo "status=running exit=0 oom=false restarts=0";;
        *) echo running;;
      esac
      exit 0;;
    exec)
      sleep 0.2
      exit 1;;
    logs)
      sleep 0.3
      echo "readiness diagnostic SENTINEL_TOKEN_VALUE_123456" >&2
      exit 0;;
    kill) touch "$LOG.killed"; exit 0;;
    rm) exit 0;;
  esac
fi
if [ "$FAKE_DOCKER_MODE" = "slow" ]; then
  exec sleep 5
fi
if [ "$FAKE_DOCKER_MODE" = "workers" ]; then
  cat "$FAKE_DOCKER_WORKERS"
  exit 0
fi
if [ "$FAKE_DOCKER_MODE" = "createhang" ] && [ "$3" = "create" ]; then
  exec sleep 30
fi
if [ "$3" = "ps" ]; then
  if [ -n "$FAKE_DOCKER_PS_IDS" ]; then
    for id in $FAKE_DOCKER_PS_IDS; do printf '%s\\n' "$id"; done
  fi
  exit 0
fi
if [ "$FAKE_DOCKER_MODE" = "createfail" ]; then
  case "$3" in
    create) echo "Error response from daemon: No such image: portfolio-missing:sentinel" >&2; exit 1;;
    kill) echo "Error response from daemon: container is not running" >&2; exit 1;;
    inspect) echo 'created|0|0|0001-01-01T00:00:00Z'; exit 0;;
    rm) exit 0;;
  esac
fi
if [ "$FAKE_DOCKER_MODE" = "terminate" ]; then
  case "$3" in
    create|start) exit 0;;
    inspect) echo running; exit 0;;
    exec) exit 0;;
    kill) echo "Error response from daemon: sentinel SENTINEL_TOKEN_VALUE_123456" >&2; exit 1;;
  esac
fi
prev=""
for arg in "$@"; do
  if [ "$prev" = "--env-file" ]; then
    printf 'ENV_FILE:%s\\n' "$arg" >> "$LOG"
    stat -c 'ENV_MODE:%a' "$arg" >> "$LOG" 2>/dev/null || true
    cat "$arg" >&2
  fi
  prev="$arg"
done
echo "Error response from daemon: No such image: portfolio-missing:sentinel" >&2
exit 1
`
  )
  chmodSync(dockerPath, 0o755)
  process.env.PATH = `${directory}:${originalPath ?? ""}`
  process.env.FAKE_DOCKER_LOG = logPath
  return { directory, logPath }
}

const sentinels = [
  "SENTINEL_DB_PASSWORD_123456",
  "SENTINEL_AUTH_SECRET_123456",
  "SENTINEL_TOKEN_VALUE_123456",
]

const workerRunSpec = {
  image: "portfolio-missing:sentinel",
  env: {
    DATABASE_URL: `postgres://worker:${sentinels[0]}@postgres:5432/portfolio`,
    BETTER_AUTH_SECRET: sentinels[1],
    API_TOKEN: sentinels[2],
    NODE_ENV: "production",
  },
}

const edgeRunSpec = {
  image: "portfolio-missing:sentinel",
  readyCommand: ["true"],
  env: {
    DATABASE_URL: `postgres://api:${sentinels[0]}@postgres:5432/portfolio`,
    CONTACT_RATE_LIMIT_SECRET: sentinels[1],
    PRIVATE_KEY: sentinels[2],
  },
}

const assertNoSentinels = (text: string, label: string) => {
  for (const sentinel of sentinels) {
    assert.equal(text.includes(sentinel), false, `${label} leaked ${sentinel}`)
  }
}

describe("Docker runtime adapters keep secrets out of argv and redact errors (item 3)", () => {
  it("worker start passes env through a temporary 0600 env-file and redacts argv/daemon errors", async () => {
    const { logPath } = setupFakeDocker()
    const runtime = new DockerWorkerRuntime({
      environmentId: "test-env",
      context: "rootless",
      runSpec: () => workerRunSpec,
    })
    const error = await runtime.start({ slot: "b", digest: "sha256:next", generation: 4 }).then(
      () => undefined,
      (caught: unknown) => caught
    )
    assert.ok(error instanceof Error)
    const log = readFileSync(logPath, "utf8")
    assertNoSentinels(error.message, "worker error message")
    assertNoSentinels(log, "worker docker argv")
    assert.match(log, /--env-file/)
    assert.match(log, /ENV_MODE:600/)
    assert.doesNotMatch(log, /CALL:.* -e /)
    const envFileLine = /^ENV_FILE:(.+)$/m.exec(log)
    assert.ok(envFileLine)
    assert.equal(existsSync(envFileLine[1] ?? ""), false, "temporary env-file must be deleted")
  })

  it("edge start passes env through a temporary 0600 env-file and redacts argv/daemon errors", async () => {
    const { logPath } = setupFakeDocker()
    const runtime = new DockerEdgeSlotRuntime({
      environmentId: "test-env",
      context: "rootless",
      runSpec: () => edgeRunSpec,
    })
    const error = await runtime
      .start({
        service: "api",
        slot: "b",
        digest: "sha256:next",
        generation: 4,
      })
      .then(
        () => undefined,
        (caught: unknown) => caught
      )
    assert.ok(error instanceof Error)
    const log = readFileSync(logPath, "utf8")
    assertNoSentinels(error.message, "edge error message")
    assertNoSentinels(log, "edge docker argv")
    assert.match(log, /--env-file/)
    assert.match(log, /ENV_MODE:600/)
    assert.doesNotMatch(log, /CALL:.* -e /)
  })

  it("refuses to start another edge container for a slot while an orphan from the same slot is alive", async () => {
    const { logPath } = setupFakeDocker()
    process.env.FAKE_DOCKER_PS_IDS = "orphan-container-123"
    const runtime = new DockerEdgeSlotRuntime({
      environmentId: "test-env",
      context: "rootless",
      runSpec: () => edgeRunSpec,
    })
    const error = await runtime
      .start({
        service: "api",
        slot: "b",
        digest: "sha256:next",
        generation: 4,
      })
      .then(
        () => undefined,
        (caught: unknown) => caught
      )
    assert.ok(error instanceof OrchestratorError)
    assert.equal(error.code, "orphan_slot_container")
    assertNoSentinels(error.message, "orphan refusal")
    const log = readFileSync(logPath, "utf8")
    assert.match(log, /CALL:.* ps --no-trunc --format /)
    assert.doesNotMatch(log, /CALL:.* (create|start) /)
    assert.doesNotMatch(log, /ENV_FILE:/)
  })

  it("refuses an edge run spec without a readiness command before creating a container", async () => {
    for (const readyCommand of [undefined, [] as const]) {
      const { logPath } = setupFakeDocker()
      const runtime = new DockerEdgeSlotRuntime({
        environmentId: "test-env",
        context: "rootless",
        runSpec: () => {
          const { readyCommand: _ignored, ...withoutReady } = edgeRunSpec
          void _ignored
          return readyCommand === undefined
            ? { ...withoutReady }
            : { ...withoutReady, readyCommand }
        },
      })
      await assert.rejects(
        () =>
          runtime.start({
            service: "api",
            slot: "b",
            digest: "sha256:next",
            generation: 4,
          }),
        /readyCommand/
      )
      const log = existsSync(logPath) ? readFileSync(logPath, "utf8") : ""
      assert.doesNotMatch(log, /CALL:.* (create|start) /)
      assert.doesNotMatch(log, /ENV_FILE:/)
    }
  })

  it("fails terminate with redacted diagnostics when docker kill fails while the edge container stays running", async () => {
    setupFakeDocker()
    process.env.FAKE_DOCKER_MODE = "terminate"
    const runtime = new DockerEdgeSlotRuntime({
      environmentId: "test-env",
      context: "rootless",
      runSpec: () => edgeRunSpec,
    })
    const instance = await runtime.start({
      service: "api",
      slot: "b",
      digest: "sha256:next",
      generation: 4,
    })
    const error = await runtime.terminate(instance, 50).then(
      () => undefined,
      (caught: unknown) => caught
    )
    assert.ok(error instanceof Error)
    assert.match(error.message, /docker kill --signal SIGTERM/)
    assertNoSentinels(error.message, "terminate error")
  })

  it("worker and edge orchestrator errors never expose sentinel secrets in message, details or cause", async () => {
    setupFakeDocker()
    const stateDirectory = mkdtempSync(join(tmpdir(), "portfolio-runtime-state-"))
    tempDirectories.push(stateDirectory)
    const workerStore = new StateStore({ directory: join(stateDirectory, "worker") })
    await workerStore.ensureService("worker", {
      activeSlot: "a",
      activeDigest: "sha256:previous",
      activeContainerId: "worker-a-real",
      generation: 3,
    })
    const workerRuntime = new DockerWorkerRuntime({
      environmentId: "test-env",
      context: "rootless",
      runSpec: () => workerRunSpec,
    })
    const worker = new WorkerOrchestrator({
      store: workerStore,
      runtime: workerRuntime,
      timing: { startupTimeoutMs: 100, drainTimeoutMs: 100 },
      pollIntervalMs: 5,
    })
    const workerError = await worker.promote("sha256:next").then(
      () => undefined,
      (caught: unknown) => caught
    )
    assert.ok(workerError instanceof OrchestratorError)
    assertNoSentinels(
      `${workerError.message}\n${JSON.stringify(workerError.details)}\n${String(workerError.cause)}`,
      "worker orchestrator"
    )

    const edgeStore = new StateStore({ directory: join(stateDirectory, "edge") })
    for (const service of ["web", "api", "rum"] as const) {
      await edgeStore.ensureService(service, {
        activeSlot: "a",
        activeDigest: "sha256:previous",
        activeContainerId: `${service}-a-real`,
        generation: 3,
      })
    }
    const portfolioDir = join(stateDirectory, "portfolio")
    mkdirSync(portfolioDir, { recursive: true })
    writeFileSync(
      join(portfolioDir, "upstreams.conf"),
      "upstream portfolio_web { server unix:/run/portfolio/web/a.sock; }\nupstream portfolio_api { server unix:/run/portfolio/api/a.sock; }\nupstream portfolio_rum { server unix:/run/portfolio/rum/a.sock; }\n"
    )
    const edgeRuntime = new DockerEdgeSlotRuntime({
      environmentId: "test-env",
      context: "rootless",
      runSpec: () => edgeRunSpec,
    })
    const edge = new NginxEdgeOrchestrator({
      store: edgeStore,
      paths: {
        portfolioDir,
        portfolioVirtualDir: "/etc/nginx/portfolio",
        activeIncludeName: "upstreams.conf",
        mainConfigPath: join(stateDirectory, "nginx.conf"),
        candidateDir: join(stateDirectory, "candidate"),
        candidateVirtualDir: "/etc/nginx/candidate",
      },
      runtime: edgeRuntime,
      controller: {
        testCandidate: async () => ({ ok: true, output: "ok" }),
        testActive: async () => ({ ok: true, output: "ok" }),
        reload: async () => ({ ok: true, output: "ok" }),
        workers: async () => ({ masterPid: 1, masterIdle: true, workerPids: [1] }),
      },
      timing: {
        startupTimeoutMs: 100,
        reloadTimeoutMs: 100,
        generationTimeoutMs: 100,
        retireTimeoutMs: 100,
        alertAfterMs: 100,
      },
      pollIntervalMs: 5,
    })
    const edgeError = await edge.promote("api", "sha256:next").then(
      () => undefined,
      (caught: unknown) => caught
    )
    assert.ok(edgeError instanceof OrchestratorError)
    assertNoSentinels(
      `${edgeError.message}\n${JSON.stringify(edgeError.details)}\n${String(edgeError.cause)}`,
      "edge orchestrator"
    )
  })

  it("refuses to start a worker container while an orphan from the same slot is alive", async () => {
    const { logPath } = setupFakeDocker()
    process.env.FAKE_DOCKER_PS_IDS = "orphan-worker-123"
    const runtime = new DockerWorkerRuntime({
      environmentId: "test-env",
      context: "rootless",
      runSpec: () => workerRunSpec,
    })
    const error = await runtime.start({ slot: "b", digest: "sha256:next", generation: 4 }).then(
      () => undefined,
      (caught: unknown) => caught
    )
    assert.ok(error instanceof OrchestratorError)
    assert.equal(error.code, "orphan_slot_container")
    assertNoSentinels(error.message, "worker orphan refusal")
    const log = readFileSync(logPath, "utf8")
    assert.match(log, /CALL:.* ps --no-trunc --format /)
    assert.doesNotMatch(log, /CALL:.* (create|start) /)
    assert.doesNotMatch(log, /ENV_FILE:/)
  })

  it("removes a container created by a failed docker create for both worker and edge starts", async () => {
    for (const kind of ["worker", "edge"] as const) {
      const { logPath } = setupFakeDocker()
      process.env.FAKE_DOCKER_MODE = "createfail"
      const error =
        kind === "worker"
          ? await new DockerWorkerRuntime({
              environmentId: "test-env",
              context: "rootless",
              runSpec: () => workerRunSpec,
            })
              .start({ slot: "b", digest: "sha256:next", generation: 4 })
              .then(
                () => undefined,
                (caught: unknown) => caught
              )
          : await new DockerEdgeSlotRuntime({
              environmentId: "test-env",
              context: "rootless",
              runSpec: () => edgeRunSpec,
            })
              .start({ service: "api", slot: "b", digest: "sha256:next", generation: 4 })
              .then(
                () => undefined,
                (caught: unknown) => caught
              )
      assert.ok(error instanceof Error)
      assertNoSentinels(error.message, `${kind} start error`)
      const log = readFileSync(logPath, "utf8")
      const name = /CALL:.* create --name (\S+)/.exec(log)?.[1]
      assert.ok(name, log)
      assert.match(log, new RegExp(`CALL:.* rm -v ${name}`))
      if (kind === "worker") {
        assert.match(log, /--label io\.portfolio\.p3o\.service=worker/)
        assert.match(log, /--label io\.portfolio\.p3o\.slot=b/)
      }
    }
  })

  it("logs the redacted terminate failure cause through the edge orchestrator onLog", async () => {
    setupFakeDocker()
    process.env.FAKE_DOCKER_MODE = "terminate"
    const root = mkdtempSync(join(tmpdir(), "portfolio-runtime-terminate-log-"))
    tempDirectories.push(root)
    const store = new StateStore({ directory: join(root, "state") })
    const edgeRuntime = new DockerEdgeSlotRuntime({
      environmentId: "test-env",
      context: "rootless",
      runSpec: () => edgeRunSpec,
    })
    const oldApi = await edgeRuntime.start({
      service: "api",
      slot: "a",
      digest: "sha256:previous",
      generation: 3,
    })
    for (const service of ["web", "api", "rum"] as const) {
      await store.ensureService(service, {
        activeSlot: "a",
        activeDigest: "sha256:previous",
        activeContainerId: service === "api" ? oldApi.containerId : `${service}-a-real`,
        generation: 3,
      })
    }
    const portfolioDir = join(root, "portfolio")
    const candidateDir = join(root, "candidate")
    mkdirSync(portfolioDir, { recursive: true })
    mkdirSync(candidateDir, { recursive: true })
    const upstreams = `upstream portfolio_web { server unix:/run/portfolio/web/a.sock; }
upstream portfolio_api { server unix:/run/portfolio/api/a.sock; }
upstream portfolio_rum { server unix:/run/portfolio/rum/a.sock; }
`
    writeFileSync(join(portfolioDir, "upstreams.conf"), upstreams)
    const mainConfigPath = join(root, "nginx.conf")
    writeFileSync(
      mainConfigPath,
      "events {}\nhttp {\n  include /etc/nginx/portfolio/upstreams.conf;\n}\n"
    )
    const logs: Record<string, unknown>[] = []
    const fakeNginx = fakeNginxController()
    const edge = new NginxEdgeOrchestrator({
      store,
      paths: {
        portfolioDir,
        portfolioVirtualDir: "/etc/nginx/portfolio",
        activeIncludeName: "upstreams.conf",
        mainConfigPath,
        candidateDir,
        candidateVirtualDir: "/etc/nginx/candidate",
      },
      runtime: edgeRuntime,
      controller: fakeNginx.controller,
      timing: {
        startupTimeoutMs: 120,
        reloadTimeoutMs: 120,
        generationTimeoutMs: 120,
        retireTimeoutMs: 120,
        alertAfterMs: 120,
      },
      pollIntervalMs: 5,
      onLog: (entry: Record<string, unknown>) => logs.push(entry),
    })
    const result = await edge.promote("api", "sha256:next")
    assert.equal(result.retired, false)
    const failedLog = logs.find((entry) => entry["event"] === "deploy.nginx.terminate-failed")
    assert.ok(failedLog, JSON.stringify(logs))
    const logged = String(failedLog["error"])
    assert.match(logged, /\[redacted\]/)
    assertNoSentinels(logged, "terminate onLog")
  })
})

describe("Nginx commands respect the configured limits (round 4 item 6)", () => {
  const measure = async (run: () => Promise<unknown>) => {
    let ticks = 0
    const ticker = setInterval(() => ticks++, 10)
    const startedAt = Date.now()
    try {
      const error = await run().then(
        () => undefined,
        (caught: unknown) => caught
      )
      return { error, ticks, elapsed: Date.now() - startedAt }
    } finally {
      clearInterval(ticker)
    }
  }

  it("abandons a slow command at its own limit without blocking the event loop", async () => {
    setupFakeDocker()
    process.env.FAKE_DOCKER_MODE = "slow"
    const controller = new DockerNginxController({ context: "rootless", container: "nginx" })
    for (const run of [
      () => controller.reload(200),
      () => controller.testActive(200),
      () => controller.testCandidate("/etc/nginx/candidate/nginx.conf", 200),
      () => controller.workers(200),
    ]) {
      const { error, ticks, elapsed } = await measure(run)
      assert.ok(error instanceof Error)
      assert.match(error.message, /docker exec timed out after 200 ms/)
      assert.ok(elapsed < 2_000, `took ${elapsed} ms`)
      assert.ok(ticks >= 5, `the event loop only ran ${ticks} times`)
    }
  })

  it("fails a deployment at reloadTimeoutMs with the real adapter instead of its 60 s default", async () => {
    setupFakeDocker()
    process.env.FAKE_DOCKER_MODE = "slow"
    const root = mkdtempSync(join(tmpdir(), "portfolio-runtime-slow-"))
    tempDirectories.push(root)
    const store = new StateStore({ directory: join(root, "state") })
    for (const service of ["web", "api", "rum"] as const) {
      await store.ensureService(service, {
        activeSlot: "a",
        activeDigest: "sha256:previous",
        activeContainerId: `${service}-a-real`,
        generation: 3,
      })
    }
    mkdirSync(join(root, "portfolio"))
    writeFileSync(
      join(root, "portfolio", "upstreams.conf"),
      ["web", "api", "rum"]
        .map(
          (service) =>
            `upstream portfolio_${service} { server unix:/run/portfolio/${service}/a.sock; }\n`
        )
        .join("")
    )
    writeFileSync(join(root, "nginx.conf"), "")
    const { runtime, terminated } = fakeEdgeRuntime()
    const edge = new NginxEdgeOrchestrator({
      store,
      paths: {
        portfolioDir: join(root, "portfolio"),
        portfolioVirtualDir: "/etc/nginx/portfolio",
        activeIncludeName: "upstreams.conf",
        mainConfigPath: join(root, "nginx.conf"),
        candidateDir: join(root, "candidate"),
        candidateVirtualDir: "/etc/nginx/candidate",
      },
      runtime,
      controller: new DockerNginxController({ context: "rootless", container: "nginx" }),
      timing: {
        startupTimeoutMs: 200,
        reloadTimeoutMs: 200,
        generationTimeoutMs: 200,
        retireTimeoutMs: 200,
        alertAfterMs: 200,
      },
    })
    const { error, elapsed } = await measure(() => edge.promote("api", "sha256:next"))
    assert.ok(error instanceof OrchestratorError)
    assert.equal(error.details["stage"], "candidate-validation")
    assert.match(error.message, /timed out after 200 ms/)
    assert.ok(elapsed < 2_000, `took ${elapsed} ms`)
    assert.deepEqual(
      terminated.map((entry) => entry.slot),
      ["b"]
    )
  })

  it("edge readiness timeout collects redacted status and logs before the outer limit", async () => {
    setupFakeDocker()
    process.env.FAKE_DOCKER_MODE = "readiness"
    const root = mkdtempSync(join(tmpdir(), "portfolio-runtime-edge-ready-"))
    tempDirectories.push(root)
    const store = new StateStore({ directory: join(root, "state") })
    for (const service of ["web", "api", "rum"] as const) {
      await store.ensureService(service, {
        activeSlot: "a",
        activeDigest: "sha256:previous",
        activeContainerId: `${service}-a-real`,
        generation: 3,
      })
    }
    mkdirSync(join(root, "portfolio"))
    writeFileSync(
      join(root, "portfolio", "upstreams.conf"),
      ["web", "api", "rum"]
        .map(
          (service) =>
            `upstream portfolio_${service} { server unix:/run/portfolio/${service}/a.sock; }\n`
        )
        .join("")
    )
    writeFileSync(join(root, "nginx.conf"), "")
    const runtime = new DockerEdgeSlotRuntime({
      environmentId: "test-env",
      context: "rootless",
      runSpec: () => edgeRunSpec,
      pollIntervalMs: 10,
    })
    const orchestrator = new NginxEdgeOrchestrator({
      store,
      paths: {
        portfolioDir: join(root, "portfolio"),
        portfolioVirtualDir: "/etc/nginx/portfolio",
        activeIncludeName: "upstreams.conf",
        mainConfigPath: join(root, "nginx.conf"),
        candidateDir: join(root, "candidate"),
        candidateVirtualDir: "/etc/nginx/candidate",
      },
      runtime,
      controller: fakeNginxController().controller,
      pollIntervalMs: 5,
      timing: {
        startupTimeoutMs: 80,
        reloadTimeoutMs: 300,
        generationTimeoutMs: 300,
        retireTimeoutMs: 300,
        alertAfterMs: 300,
        terminationTimeoutMs: 1_000,
      },
    })
    const startedAt = Date.now()
    const error = await orchestrator.promote("api", "sha256:next").then(
      () => undefined,
      (caught: unknown) => caught
    )
    assert.ok(Date.now() - startedAt < 5_000, "the outer readiness safety timeout must not win")
    assert.ok(error instanceof OrchestratorError)
    assert.equal(error.code, "deployment_failed")
    assert.equal(error.details["stage"], "readiness")
    const text = `${error.message}\n${JSON.stringify(error.details)}\n${String(error.cause)}`
    assert.match(text, /status=running/)
    assert.match(text, /readiness diagnostic/)
    assert.match(text, /\[redacted\]/)
    assertNoSentinels(text, "edge readiness diagnostics")
  })

  it("worker readiness timeout collects redacted status and logs before the outer limit", async () => {
    setupFakeDocker()
    process.env.FAKE_DOCKER_MODE = "readiness"
    const root = mkdtempSync(join(tmpdir(), "portfolio-runtime-worker-ready-"))
    tempDirectories.push(root)
    const store = new StateStore({ directory: join(root, "state") })
    await store.ensureService("worker", {
      activeSlot: "a",
      activeDigest: "sha256:previous",
      activeContainerId: "worker-a-real",
      generation: 3,
    })
    const runtime = new DockerWorkerRuntime({
      environmentId: "test-env",
      context: "rootless",
      runSpec: () => workerRunSpec,
      pollIntervalMs: 10,
    })
    const orchestrator = new WorkerOrchestrator({
      store,
      runtime,
      timing: { startupTimeoutMs: 80, drainTimeoutMs: 80 },
      pollIntervalMs: 5,
    })
    const startedAt = Date.now()
    const error = await orchestrator.promote("sha256:next").then(
      () => undefined,
      (caught: unknown) => caught
    )
    assert.ok(Date.now() - startedAt < 5_000, "the outer readiness safety timeout must not win")
    assert.ok(error instanceof OrchestratorError)
    assert.equal(error.code, "deployment_failed")
    assert.equal(error.details["stage"], "readiness")
    const text = `${error.message}\n${JSON.stringify(error.details)}\n${String(error.cause)}`
    assert.match(text, /status=running/)
    assert.match(text, /readiness diagnostic/)
    assert.match(text, /\[redacted\]/)
    assertNoSentinels(text, "worker readiness diagnostics")
  })

  it("reads the master state exactly and never loses a worker because its master is gone", async () => {
    const { directory } = setupFakeDocker()
    process.env.FAKE_DOCKER_MODE = "workers"
    process.env.FAKE_DOCKER_WORKERS = join(directory, "workers.txt")
    const controller = new DockerNginxController({ context: "rootless", container: "nginx" })
    const observe = async (pending: string, shared: string, blocked: string) => {
      writeFileSync(
        join(directory, "workers.txt"),
        `MASTER:7
SigPnd:\t${pending}
ShdPnd:\t${shared}
SigBlk:\t${blocked}
  PID  PPID COMMAND
    7     1 nginx: master process nginx -g daemon off;
   30     7 nginx: worker process
   31     7 nginx: worker process is shutting down
   32     1 nginx: worker process
   33     7 nginx: cache manager process
   40     7 sh -c grep nginx: worker process
`
      )
      return controller.workers()
    }
    const none = "0000000000000000"
    const idle = await observe(none, none, none)
    assert.deepEqual(idle, {
      masterPid: 7,
      masterIdle: true,
      workerPids: [30, 31, 32],
      activeWorkerPids: [30, 32],
    })
    // Reading a configuration; the same with another SIGHUP waiting; signal just delivered; and the
    // handler of SIGCHLD running, when SIGHUP itself is not blocked.
    const busy: [string, string, string][] = [
      [none, none, "0000000018016a07"],
      [none, "0000000000000001", "0000000018016a07"],
      [none, "0000000000000001", none],
      ["0000000000000001", none, none],
      [none, none, "0000000000010000"],
    ]
    for (const state of busy) {
      assert.equal((await observe(...state)).masterIdle, false, state.join(" "))
    }
    writeFileSync(join(directory, "workers.txt"), "MASTER:7\n   30     7 nginx: worker process\n")
    assert.equal((await controller.workers()).masterIdle, false, "no evidence is not idleness")
  })
})

describe("Docker runtimes depend on nothing that another process kept in memory (round 6)", () => {
  // A scripted Docker whose answers come from a JSON table keyed by a fragment of the arguments.
  const scripted = (
    answers: Record<string, { out?: string; err?: string; code?: number }>,
    delayMs = 0
  ) => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-scripted-docker-"))
    tempDirectories.push(directory)
    const logPath = join(directory, "argv.log")
    writeFileSync(logPath, "")
    const cases = Object.entries(answers)
      .map(([fragment, { out = "", err = "", code = 0 }], index) => {
        writeFileSync(join(directory, `out-${index}`), out)
        writeFileSync(join(directory, `err-${index}`), err)
        return `  *'${fragment}'*) cat '${directory}/out-${index}'; cat '${directory}/err-${index}' >&2; exit ${code};;`
      })
      .join("\n")
    writeFileSync(
      join(directory, "docker"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${logPath}'\n${delayMs > 0 ? `sleep 0.${String(delayMs).padStart(3, "0")}` : ""}\ncase "$*" in\n${cases}\nesac\nexit 0\n`,
      { mode: 0o755 }
    )
    process.env.PATH = `${directory}:${originalPath ?? ""}`
    return { calls: () => readFileSync(logPath, "utf8").split("\n").filter(Boolean) }
  }
  const instance = {
    service: "api" as const,
    slot: "a" as const,
    digest: "sha256:previous",
    generation: 3,
    containerId: "api-a-other-process",
  }
  const edgeRuntime = (readyCommand: readonly string[] = ["configured-probe"]) =>
    new DockerEdgeSlotRuntime({
      environmentId: "test-env",
      context: "rootless",
      runSpec: () => ({ ...edgeRunSpec, readyCommand }),
      pollIntervalMs: 5,
    })
  const running = { "State.Status": { out: "running|0\n" } }
  const secretEnv = { "Config.Env": { out: `["API_TOKEN=${sentinels[2]}"]\n` } }

  it("probes with the command stored in the container, or the configured one when it has none", async () => {
    for (const [label, expected] of [
      ['["stored-probe","--flag"]', "stored-probe --flag"],
      ["", "configured-probe"],
    ] as const) {
      const docker = scripted({ "ready-command": { out: `${label}\n` }, ...running })
      assert.equal(await edgeRuntime().waitReady(instance, 500), true)
      assert.ok(
        docker.calls().some((call) => call.endsWith(`exec ${instance.containerId} ${expected}`))
      )
    }
  })

  it("stores the readiness command in a label and refuses one that carries a secret", async () => {
    const { logPath } = setupFakeDocker()
    process.env.FAKE_DOCKER_MODE = "terminate"
    const input = { service: "api", slot: "b", digest: "sha256:next", generation: 4 } as const
    await edgeRuntime(["probe", "--ready"]).start(input)
    assert.match(
      readFileSync(logPath, "utf8"),
      /--label io\.portfolio\.p3o\.ready-command=\["probe","--ready"\]/
    )
    writeFileSync(logPath, "")
    await assert.rejects(
      () => edgeRuntime(["probe", `--token=${sentinels[1]}`]).start(input),
      (error: unknown) => {
        assertNoSentinels(String(error), "refusal")
        return /must not carry a secret/.test(String(error))
      }
    )
    assert.equal(readFileSync(logPath, "utf8"), "", "nothing may be started")
  })

  it("distinguishes a slot that is not ready from one that could not be probed", async () => {
    const label = { "ready-command": { out: '["probe"]\n' } }
    const cases = [
      { probe: { code: 1 }, unready: true },
      { probe: { code: 127, err: "OCI runtime exec failed" }, unready: false },
      { probe: { code: 1, err: "Error response from daemon: timeout" }, unready: false },
    ]
    // Every Docker answer takes 50 ms, as a machine under load would make it.
    for (const { probe, unready } of cases) {
      scripted({ " exec ": probe, ...label, ...secretEnv, ...running }, 50)
      const error: unknown = await edgeRuntime()
        .waitReady(instance, 1_000)
        .then(
          () => undefined,
          (caught: unknown) => caught
        )
      assert.ok(error instanceof Error)
      const unobserved =
        error instanceof OrchestratorError && error.code === "slot_observation_failed"
      assert.equal(unobserved, !unready, error.message)
      assert.match(error.message, unready ? /did not become ready/ : /could not probe/)
    }
    scripted({ "State.Status": { code: 1, err: "Cannot connect to the Docker daemon" } })
    await assert.rejects(() => edgeRuntime().waitReady(instance, 1_000), /could not probe/)
    await assert.rejects(() => edgeRuntime().isAlive(instance), /docker inspect .* failed/)
    // Docker hangs: the limit is the caller's, and the slot is not blamed for it.
    setupFakeDocker()
    process.env.FAKE_DOCKER_MODE = "slow"
    const startedAt = Date.now()
    await assert.rejects(
      () => edgeRuntime().waitReady(instance, 300),
      (error: unknown) =>
        error instanceof OrchestratorError && error.code === "slot_observation_failed"
    )
    assert.ok(Date.now() - startedAt < 2_000)
    scripted({ "State.Status": { code: 1, err: "Error: No such object: x" } })
    assert.equal(await edgeRuntime().isAlive(instance), false)
  })

  // A Docker whose answers depend on what happened before, written as the body of a shell script.
  // `$log` holds the calls, and `$count` how many had the same subcommand, including this one.
  const programmed = (body: string) => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-programmed-docker-"))
    tempDirectories.push(directory)
    const logPath = join(directory, "argv.log")
    writeFileSync(logPath, "")
    writeFileSync(
      join(directory, "docker"),
      `#!/bin/sh\nshift 2\nlog='${logPath}'\nprintf '%s\\n' "$*" >> "$log"\ncount=$(grep -c "^$1 " "$log")\n${body}\n`,
      { mode: 0o755 }
    )
    process.env.PATH = `${directory}:${originalPath ?? ""}`
    return { calls: () => readFileSync(logPath, "utf8").split("\n").filter(Boolean) }
  }

  it("takes a probe that hangs for a slot that is not ready, whatever the limit", async () => {
    programmed(`case "$*" in
  exec*) exec sleep 30;;
  *ready-command*) sleep 0.05; echo '["probe"]';;
  inspect*State.Status*) sleep 0.05; echo 'running|0|0|2026-01-01T00:00:00Z';;
esac`)
    const limits = [3_000, 3_500, 5_000, 5_230, 5_260, 5_290, 6_050]
    const errors = await Promise.all(
      limits.map((limit) =>
        edgeRuntime()
          .waitReady(instance, limit)
          .then(
            () => undefined,
            (error: unknown) => error
          )
      )
    )
    errors.forEach((error, index) => {
      assert.match(
        String(error),
        /did not become ready .* the probe did not answer/,
        `${limits[index]}`
      )
      assert.equal(error instanceof OrchestratorError, false)
    })
  })

  it("does not call ready a container that keeps restarting or is paused", async () => {
    const answer = (state: string) =>
      programmed(`case "$*" in
  *ready-command*) echo '["probe"]';;
  inspect*State.Status*) echo "${state}";;
esac`)
    const recently = "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    for (const [state, cause] of [
      [`running|0|3|${recently}`, /restarted 3 time/],
      ["restarting|1|3|2026-01-01T00:00:00Z", /it is restarting/],
      ["paused|0|0|2026-01-01T00:00:00Z", /it is paused/],
    ] as const) {
      answer(state)
      await assert.rejects(() => edgeRuntime().waitReady(instance, 300), cause)
      assert.equal(await edgeRuntime().isAlive(instance), true)
    }
    // It restarted once, long ago: as stable as any other.
    answer("running|0|1|2026-01-01T00:00:00Z")
    assert.equal(await edgeRuntime().waitReady(instance, 300), true)
  })

  it("gives the slot up when another container appears in it during the start", async () => {
    const spec = { environmentId: "test-env", context: "rootless", pollIntervalMs: 5 }
    const starts = {
      edge: () => edgeRuntime().start({ ...instance, slot: "b" }),
      worker: () =>
        new DockerWorkerRuntime({ ...spec, runSpec: () => workerRunSpec }).start({
          slot: "b",
          digest: "sha256:next",
          generation: 4,
        }),
    }
    for (const [kind, start] of Object.entries(starts)) {
      for (const stops of [true, false]) {
        const docker = programmed(`case "$1" in
  ps) [ "$count" -gt 1 ] && echo '0123456789ab|late-one';;
  inspect) echo '${stops ? "exited" : "running"}|0|0|2026-01-01T00:00:00Z';;
esac
${stops ? "" : `[ "$1" = kill ] && { echo daemon error >&2; exit 1; }`}
exit 0`)
        const error: unknown = await start().then(
          () => undefined,
          (caught: unknown) => caught
        )
        assert.ok(error instanceof OrchestratorError, kind)
        assert.equal(error.code, "orphan_slot_container")
        assert.deepEqual(error.details["containerIds"], ["late-one"])
        const started = String(error.details["startedContainerId"])
        const calls = docker.calls().filter((call) => !call.startsWith("inspect"))
        assert.ok(calls.some((call) => call.startsWith(`create --name ${started} `)))
        assert.ok(calls.includes(`kill --signal SIGTERM ${started}`))
        assert.equal(calls.includes(`rm -v ${started}`), stops, "removed only once it stopped")
        assert.equal(
          calls.some((call) => call.includes("late-one")),
          false
        )
      }
    }
  })

  it("lets a container drain when its docker start gave up with it already running", async () => {
    for (const exits of [true, false]) {
      const docker = programmed(`case "$1" in
  start) echo 'timeout waiting for the daemon' >&2; exit 125;;
  kill) ${exits ? "exit 0" : "echo daemon error >&2; exit 1"};;
  inspect) [ "$count" -lt 3 ] && status=running || status=${exits ? "exited" : "running"}
    echo "$status|0|0|2026-01-01T00:00:00Z";;
esac
exit 0`)
      const worker = new DockerWorkerRuntime({
        environmentId: "test-env",
        context: "rootless",
        runSpec: () => workerRunSpec,
        pollIntervalMs: 5,
      })
      const error: unknown = await worker
        .start({ slot: "b", digest: "sha256:next", generation: 4 })
        .then(
          () => undefined,
          (caught: unknown) => caught
        )
      const calls = docker.calls()
      const name = / --name (\S+)/.exec(
        String(calls.find((call) => call.startsWith("create ")))
      )?.[1]
      assert.match(String(error), /timeout waiting for the daemon/)
      const steps = calls.filter((call) => /^(kill|rm) /.test(call))
      assert.deepEqual(
        steps,
        exits
          ? [`kill --signal SIGTERM ${name}`, `rm -v ${name}`]
          : [`kill --signal SIGTERM ${name}`]
      )
      if (exits) assert.ok(calls.findLastIndex((call) => call.startsWith("inspect ")) >= 3)
      assert.equal(String(error).includes(`container ${name} may still be running`), !exits)
    }
  })

  it("waits through a failed inspection, and never takes it for an exit", async () => {
    const worker = new DockerWorkerRuntime({
      environmentId: "test-env",
      context: "rootless",
      runSpec: () => workerRunSpec,
      pollIntervalMs: 5,
    })
    const target = { ...instance, service: "worker" as const }
    programmed(`[ "$count" -lt 3 ] && { echo daemon error >&2; exit 1; }
echo 'exited|0|0|2026-01-01T00:00:00Z'`)
    assert.deepEqual(await worker.waitExited(target, 5_000), {
      exited: true,
      code: 0,
      signal: null,
    })
    programmed("echo daemon error >&2; exit 1")
    await assert.rejects(() => worker.waitExited(target, 50), /docker inspect .* failed/)
  })

  it("keeps the redacted output of a container that it removes, and omits it when that is impossible", async () => {
    const logs = { " logs ": { out: `boot with ${sentinels[2]}\n` } }
    const diagnosticOf = async () => {
      const input = { service: "api", keep: [], recorded: [instance.containerId] } as const
      return (await edgeRuntime().removeStopped(input)).removed[0]?.diagnostic ?? ""
    }
    const docker = scripted({ ...logs, ...secretEnv, ...running })
    const redacted = await diagnosticOf()
    const calls = docker.calls()
    assert.ok(
      calls.findIndex((call) => call.includes(" logs ")) <
        calls.findIndex((call) => call.includes(" rm "))
    )
    assert.match(redacted, /boot with \[redacted\]/)
    assertNoSentinels(redacted, "diagnostic")
    scripted({ ...logs, "Config.Env": { code: 1, err: "daemon error" }, ...running })
    const omitted = await diagnosticOf()
    assert.match(omitted, /logs omitted/)
    assertNoSentinels(omitted, "diagnostic without secrets")
  })

  it("knows a stopped container by the full ID that the state recorded, and leaves nothing behind", async () => {
    const id = "0123456789ab".padEnd(64, "c")
    for (const listed of [id, id.slice(0, 12)]) {
      const docker = scripted({ " ps -a ": { out: `${listed}|portfolio-web-a-1|||\n` } })
      const cleanup = await edgeRuntime().removeStopped({
        ...{ service: "web", keep: [], recorded: [id] },
      })
      assert.deepEqual(cleanup.leftBehind, [])
      assert.deepEqual(cleanup.failures, [])
      assert.deepEqual(
        cleanup.removed.map(({ containerId }) => containerId),
        [id]
      )
      assert.equal(docker.calls().filter((call) => call.includes(" rm ")).length, 1, "only once")
      const kept = await edgeRuntime().removeStopped({ service: "web", keep: [id], recorded: [] })
      assert.deepEqual([kept.removed, kept.leftBehind], [[], []])
    }
  })

  it("does not remove a stopped container whose name only begins like the recorded one", async () => {
    const id = "ba9876543210".padEnd(64, "d")
    const docker = scripted({ " ps -a ": { out: `${id}|old-one-stray|b|test-env|web\n` } })
    const cleanup = await edgeRuntime().removeStopped({
      ...{ service: "web", keep: [], recorded: ["old-one"] },
    })
    assert.deepEqual(cleanup.leftBehind, [
      { containerId: "old-one-stray", name: "old-one-stray", slot: "b" },
    ])
    assert.equal(
      docker.calls().some((call) => call.endsWith("old-one-stray") && call.includes(" rm ")),
      false
    )
  })

  it("never forces a removal, lists by label and reports what Docker refused", async () => {
    const listing = { " ps -a ": { out: "0123456789ab|old-one\nba9876543210|active-one\n" } }
    for (const kind of ["edge", "worker"] as const) {
      const docker = scripted({
        ...listing,
        "rm -v old-one": { code: 1, err: "container is running: stop the container" },
        "rm -v absent": { code: 1, err: "Error: No such container: absent" },
      })
      const input = {
        keep: ["active-one"],
        recorded: ["old-one", "absent", "recorded-one", "active-one"],
      }
      const cleanup =
        kind === "edge"
          ? await edgeRuntime().removeStopped({ service: "api", ...input })
          : await new DockerWorkerRuntime({
              environmentId: "test-env",
              context: "rootless",
              runSpec: () => workerRunSpec,
            }).removeStopped(input)
      assert.deepEqual(
        cleanup.removed.map(({ containerId }) => containerId),
        ["recorded-one"]
      )
      assert.deepEqual(cleanup.failures, [
        { containerId: "old-one", error: "container is running: stop the container" },
      ])
      const calls = docker.calls()
      assert.equal(
        calls.some((call) => / rm .*-f/.test(call) || call.includes("rm -v active-one")),
        false
      )
      const listed = calls.find((call) => call.includes(" ps -a "))
      assert.match(String(listed), /environment=test-env/)
      assert.match(String(listed), new RegExp(`service=${kind === "edge" ? "api" : "worker"}`))
      assert.match(String(listed), /status=exited .*status=dead .*status=created/)
    }
  })
})

describe("env-files abandoned by a killed process (round 4 item 7)", () => {
  const isolateTemporaryDirectory = () => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-env-sweep-"))
    tempDirectories.push(directory)
    const previous = process.env.TMPDIR
    process.env.TMPDIR = directory
    return {
      directory,
      restore: () => {
        if (previous === undefined) delete process.env.TMPDIR
        else process.env.TMPDIR = previous
      },
    }
  }
  const envDirectories = (directory: string) =>
    readdirSync(directory).filter((entry) => entry.startsWith("portfolio-p3o-env-"))

  const startHanging = async (directory: string) => {
    const script = join(directory, "start.mts")
    const moduleUrl = pathToFileURL(join(import.meta.dirname, "../../runtime.mts")).href
    writeFileSync(
      script,
      `import { DockerWorkerRuntime } from ${JSON.stringify(moduleUrl)}
const runtime = new DockerWorkerRuntime({
  environmentId: "test-env",
  context: "rootless",
  runSpec: () => (${JSON.stringify(workerRunSpec)}),
})
await runtime.start({ slot: "b", digest: "sha256:next", generation: 4 })
`
    )
    const child = spawn(process.execPath, [script], { stdio: "ignore", detached: true })
    while (envDirectories(directory).every((entry) => !existsSync(join(directory, entry, "env")))) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    return {
      kill: async () => {
        if (child.signalCode === null && child.exitCode === null) {
          child.kill("SIGKILL")
          await once(child, "close")
        }
        // The hanging docker process outlives its parent, in the same group.
        if (child.pid) {
          try {
            process.kill(-child.pid, "SIGKILL")
          } catch {
            // already gone
          }
        }
      },
      killOwner: async () => {
        child.kill("SIGKILL")
        await once(child, "close")
      },
    }
  }

  it("removes the env-file of a process killed during docker create on the next start, but never one in use", async () => {
    setupFakeDocker()
    process.env.FAKE_DOCKER_MODE = "createhang"
    const { directory, restore } = isolateTemporaryDirectory()
    const owner = await startHanging(directory)
    try {
      const [abandoned] = envDirectories(directory)
      assert.ok(abandoned)
      assert.match(readFileSync(join(directory, abandoned, "env"), "utf8"), /SENTINEL/)
      const startAnother = async () => {
        process.env.FAKE_DOCKER_MODE = "createfail"
        await assert.rejects(() =>
          new DockerEdgeSlotRuntime({
            environmentId: "test-env",
            context: "rootless",
            runSpec: () => edgeRunSpec,
          }).start({
            service: "api",
            slot: "b",
            digest: "sha256:next",
            generation: 4,
          })
        )
      }
      await startAnother()
      assert.deepEqual(envDirectories(directory), [abandoned], "a live owner keeps its env-file")
      // Not being able to read about the owner does not make it dead.
      const read = fs.readFileSync
      fs.readFileSync = ((path: string, options: BufferEncoding) => {
        if (/^\/proc\/\d+\/stat$/.test(path)) {
          throw Object.assign(new Error("too many open files"), { code: "EMFILE" })
        }
        return read(path, options)
      }) as typeof fs.readFileSync
      syncBuiltinESMExports()
      try {
        assert.deepEqual(sweepAbandonedEnvFiles(), [])
      } finally {
        fs.readFileSync = read
        syncBuiltinESMExports()
      }
      assert.deepEqual(envDirectories(directory), [abandoned])
      await owner.killOwner()
      assert.ok(existsSync(join(directory, abandoned, "env")), "SIGKILL leaves the secrets behind")
      await startAnother()
      assert.deepEqual(envDirectories(directory), [])
    } finally {
      await owner.kill()
      restore()
    }
  })

  it("only touches private directories of its own naming whose owner is proven dead", () => {
    const { directory, restore } = isolateTemporaryDirectory()
    try {
      const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").slice(0, 8)
      const namespace = readlinkSync("/proc/self/ns/pid").replace(/\D/g, "")
      const create = (name: string, mode = 0o700) => {
        mkdirSync(join(directory, name))
        chmodSync(join(directory, name), mode)
        writeFileSync(join(directory, name, "env"), "SECRET=1\n")
        return name
      }
      const dead = create(`portfolio-p3o-env-${boot}-${namespace}-999999999-1-AAAAAA`)
      const reused = create(`portfolio-p3o-env-${boot}-${namespace}-${process.pid}-1-BBBBBB`)
      const rebooted = create(`portfolio-p3o-env-00000000-1-${process.pid}-1-CCCCCC`)
      const kept = [
        // Another PID namespace: this process cannot tell whether the owner lives.
        create(`portfolio-p3o-env-${boot}-1-999999999-1-DDDDDD`),
        create(`portfolio-p3o-env-${boot}-${namespace}-999999999-1-EEEEEE`, 0o755),
        create("portfolio-p3o-env-FFFFFF"),
        create("someone-else"),
      ]
      const outside = create("outside")
      const file = `portfolio-p3o-env-${boot}-${namespace}-999999999-1-HHHHHH`
      writeFileSync(join(directory, file), "not a directory", { mode: 0o600 })
      const link = `portfolio-p3o-env-${boot}-${namespace}-999999999-1-GGGGGG`
      symlinkSync(join(directory, outside), join(directory, link))
      const removed = sweepAbandonedEnvFiles()
      assert.deepEqual(
        removed.sort(),
        [dead, reused, rebooted].map((name) => join(directory, name)).sort()
      )
      for (const name of [...kept, outside]) {
        assert.ok(existsSync(join(directory, name, "env")), `${name} must be kept`)
      }
      assert.ok(existsSync(join(directory, link)))
      assert.ok(existsSync(join(directory, file)))
    } finally {
      restore()
    }
  })
})

describe("ports of the disposable Nginx of the integration tests", () => {
  // Answers `docker port` with what the test says that Docker published, and records every call.
  const publishing = (ports: { http?: string; https?: string }, run = "exit 0") => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-fake-docker-"))
    tempDirectories.push(directory)
    const log = join(directory, "calls")
    if (ports.http !== undefined) writeFileSync(join(directory, "80"), ports.http)
    if (ports.https !== undefined) writeFileSync(join(directory, "443"), ports.https)
    writeFileSync(
      join(directory, "docker"),
      `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$3" in
  run) ${run};;
  port) exec cat '${directory}'/"\${5%/tcp}";;
esac
`
    )
    chmodSync(join(directory, "docker"), 0o755)
    process.env.PATH = `${directory}:${originalPath ?? ""}`
    process.env.PORTFOLIO_DOCKER_CONTEXT = "fixture-context"
    return () => {
      const calls = readFileSync(log, "utf8").trim().split("\n")
      const started = calls[0] ?? ""
      return {
        started,
        others: calls.slice(1),
        name: / run .*--name (\S+)/.exec(started)?.[1] ?? "",
        root: dirname(/-v (\S+):\/etc\/nginx\/nginx\.conf:ro/.exec(started)?.[1] ?? ""),
      }
    }
  }

  // Stands for the Nginx behind the published port.
  const withHttps = async (work: (port: number, requests: () => number) => Promise<void>) => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-fake-nginx-"))
    tempDirectories.push(directory)
    const [key, cert] = [join(directory, "key.pem"), join(directory, "cert.pem")]
    const made = spawnSync(
      "openssl",
      [
        ...["req", "-x509", "-nodes", "-newkey", "rsa:2048", "-days", "2"],
        ...["-subj", "/CN=alfredopetri.dev.br", "-keyout", key, "-out", cert],
      ],
      { encoding: "utf8" }
    )
    assert.equal(made.status, 0, made.stderr)
    let requests = 0
    const server = https.createServer(
      { key: readFileSync(key), cert: readFileSync(cert) },
      (_request, response) => {
        requests += 1
        response.end("ok")
      }
    )
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    try {
      const address = server.address()
      assert.ok(typeof address === "object" && address)
      await work(address.port, () => requests)
    } finally {
      server.closeAllConnections()
      server.close()
      await once(server, "close")
    }
  }

  it("come from Docker in the run that publishes them, and are read before the readiness", async () => {
    await withHttps(async (httpsPort, requests) => {
      const httpPort = httpsPort === 40_123 ? 40_124 : 40_123
      const calls = publishing({
        http: `127.0.0.1:${httpPort}\n`,
        https: `127.0.0.1:${httpsPort}\n`,
      })
      const fixture = await startNginxFixture(undefined)
      const { started, name, root } = calls()
      try {
        assert.deepEqual([fixture.httpPort, fixture.httpsPort], [httpPort, httpsPort])
        assert.deepEqual(
          [...started.matchAll(/ -p (\S+)/g)].map(([, port]) => port),
          ["127.0.0.1::80", "127.0.0.1::443"]
        )
        assert.equal(fixture.container, name)
        assert.ok(requests() > 0)
        assert.equal(existsSync(root), true)
      } finally {
        await fixture.stop()
      }
      assert.deepEqual(calls().others, [
        `--context fixture-context port ${name} 80/tcp`,
        `--context fixture-context port ${name} 443/tcp`,
        `--context fixture-context rm -f ${name}`,
      ])
      assert.equal(existsSync(root), false)
    })
  })

  it("are refused unless each is one valid port of its own on loopback, and only its container is removed", async () => {
    await withHttps(async (httpsPort, requests) => {
      const good = `127.0.0.1:${httpsPort}`
      const other = `127.0.0.1:${httpsPort === 40_123 ? 40_124 : 40_123}`
      const refuse = async (
        name: string,
        pattern: RegExp,
        ...published: Parameters<typeof publishing>
      ): Promise<string[]> => {
        const calls = publishing(...published)
        await assert.rejects(startNginxFixture(undefined), pattern, name)
        const { others, name: container, root } = calls()
        assert.match(container, /^portfolio-p3o-nginx-/, name)
        assert.equal(others.at(-1), `--context fixture-context rm -f ${container}`, name)
        assert.equal(others.filter((call) => / (?:run|rm) /.test(call)).length, 1, name)
        assert.match(root, /portfolio-p3o-nginx-/, name)
        assert.equal(existsSync(root), false, name)
        return others
      }
      for (const [name, mapping] of [
        ["nothing", ""],
        ["every interface", `0.0.0.0:${httpsPort}`],
        ["IPv6", `[::1]:${httpsPort}`],
        ["two mappings", `${good}\n${other}`],
        ["two families", `${good}\n[::]:${httpsPort}`],
        ["port zero", "127.0.0.1:0"],
        ["port out of range", "127.0.0.1:65536"],
        ["not a port", "127.0.0.1:https"],
      ] as const) {
        const pattern = /is not published on one loopback port/
        await refuse(`https: ${name}`, pattern, { http: other, https: mapping })
        await refuse(`http: ${name}`, pattern, { http: mapping, https: good })
      }
      await refuse("same port", /share the host port/, { http: good, https: good })
      await refuse("no answer", /docker port .* failed/, { http: other })
      const bind = "Bind for 127.0.0.1:40123 failed: port is already allocated"
      const failedRun = await refuse(
        "failed run",
        /port is already allocated/,
        { http: other, https: good },
        `echo '${bind}' >&2; exit 125`
      )
      assert.equal(failedRun.length, 1)
      assert.equal(requests(), 0)
    })
  })
})
