import assert from "node:assert/strict"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"

import { NginxEdgeOrchestrator } from "../../nginx.mts"
import { DockerEdgeSlotRuntime, DockerWorkerRuntime } from "../../runtime.mts"
import { OrchestratorError, StateStore } from "../../state.mts"
import { WorkerOrchestrator } from "../../worker.mts"
import { fakeNginxController } from "../helpers/fakes.mts"

const tempDirectories: string[] = []
const originalPath = process.env.PATH
const originalLog = process.env.FAKE_DOCKER_LOG
const originalPsIds = process.env.FAKE_DOCKER_PS_IDS
const originalMode = process.env.FAKE_DOCKER_MODE

afterEach(() => {
  process.env.PATH = originalPath
  if (originalLog === undefined) delete process.env.FAKE_DOCKER_LOG
  else process.env.FAKE_DOCKER_LOG = originalLog
  if (originalPsIds === undefined) delete process.env.FAKE_DOCKER_PS_IDS
  else process.env.FAKE_DOCKER_PS_IDS = originalPsIds
  if (originalMode === undefined) delete process.env.FAKE_DOCKER_MODE
  else process.env.FAKE_DOCKER_MODE = originalMode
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
if [ "$3" = "ps" ]; then
  if [ -n "$FAKE_DOCKER_PS_IDS" ]; then
    for id in $FAKE_DOCKER_PS_IDS; do printf '%s\\n' "$id"; done
  fi
  exit 0
fi
if [ "$FAKE_DOCKER_MODE" = "runfail" ]; then
  case "$3" in
    run) echo "Error response from daemon: No such image: portfolio-missing:sentinel" >&2; exit 1;;
    rm) exit 0;;
  esac
fi
if [ "$FAKE_DOCKER_MODE" = "terminate" ]; then
  case "$3" in
    run) exit 0;;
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
    assert.match(log, /CALL:.* ps -q /)
    assert.doesNotMatch(log, /CALL:run /)
    assert.doesNotMatch(log, /ENV_FILE:/)
  })

  it("fails terminate with redacted diagnostics when docker kill fails while the edge container stays running", async () => {
    setupFakeDocker()
    process.env.FAKE_DOCKER_MODE = "terminate"
    const runtime = new DockerEdgeSlotRuntime({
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
        workers: async () => ({ masterPid: 1, workerPids: [1] }),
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
    assert.match(log, /CALL:.* ps -q /)
    assert.doesNotMatch(log, /CALL:run /)
    assert.doesNotMatch(log, /ENV_FILE:/)
  })

  it("removes a container created by a failed docker run for both worker and edge starts", async () => {
    for (const kind of ["worker", "edge"] as const) {
      const { logPath } = setupFakeDocker()
      process.env.FAKE_DOCKER_MODE = "runfail"
      const runtime =
        kind === "worker"
          ? new DockerWorkerRuntime({ context: "rootless", runSpec: () => workerRunSpec })
          : new DockerEdgeSlotRuntime({ context: "rootless", runSpec: () => edgeRunSpec })
      const error =
        kind === "worker"
          ? await runtime.start({ slot: "b", digest: "sha256:next", generation: 4 }).then(
              () => undefined,
              (caught: unknown) => caught
            )
          : await (runtime as DockerEdgeSlotRuntime)
              .start({ service: "api", slot: "b", digest: "sha256:next", generation: 4 })
              .then(
                () => undefined,
                (caught: unknown) => caught
              )
      assert.ok(error instanceof Error)
      assertNoSentinels(error.message, `${kind} start error`)
      const log = readFileSync(logPath, "utf8")
      const name = /CALL:.* run -d --name (\S+)/.exec(log)?.[1]
      assert.ok(name, log)
      assert.match(log, new RegExp(`CALL:.* rm -f -v ${name}`))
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
