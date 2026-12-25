import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { createHmac, randomUUID } from "node:crypto"
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  linkSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { connect } from "node:net"
import http2 from "node:http2"
import https from "node:https"
import tls from "node:tls"
import { after, before, describe, it } from "node:test"

import {
  NginxEdgeOrchestrator,
  type DeployStage,
  type DeployTiming,
  type EdgeSlotInstance,
  type EdgeSlotRuntime,
  type NginxController,
  type NginxEdgeOptions,
  type NginxWorkerGeneration,
} from "../../nginx.mts"
import { DockerNginxController, DockerWorkerRuntime } from "../../runtime.mts"
import { OrchestratorError, StateStore } from "../../state.mts"
import {
  CONTACT_RATE_LIMIT_SECRET,
  EdgeFixtureRuntime,
  NODE_IMAGE,
  type NginxFixture,
  disposePostgres,
  docker,
  dockerContext,
  requestHttps,
  requestUnix,
  startNginxFixture,
  startPostgres,
  uniqueName,
  waitFor,
  workerRunSpec,
  type DisposablePostgres,
} from "../helpers/deploy-env.mts"

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const DIRECTORY_SNAPSHOT_FILES = (fixture: NginxFixture): Record<string, Buffer> => {
  const files: Record<string, Buffer> = {}
  const walk = (directory: string, prefix: string) => {
    for (const entry of readdirSync(directory)) {
      const full = join(directory, entry)
      const relative = prefix ? `${prefix}/${entry}` : entry
      const stats = statSync(full)
      if (stats.isDirectory()) walk(full, relative)
      else {
        if (relative === "upstreams.conf") continue
        if (stats.isFile()) files[relative] = readFileSync(full)
      }
    }
  }
  walk(fixture.portfolioDir, "")
  if (fixture.sitesEnabledDir) walk(fixture.sitesEnabledDir, "sites-enabled")
  if (fixture.sitesAvailableDir) walk(fixture.sitesAvailableDir, "sites-available")
  files["nginx.conf"] = readFileSync(fixture.mainConfigPath)
  return files
}

const assertSnapshotUnchanged = (
  fixture: NginxFixture,
  beforeFiles: Record<string, Buffer>
): void => {
  const afterFiles = DIRECTORY_SNAPSHOT_FILES(fixture)
  assert.deepEqual(Object.keys(afterFiles).sort(), Object.keys(beforeFiles).sort())
  for (const [name, bytes] of Object.entries(beforeFiles)) {
    assert.deepEqual(afterFiles[name], bytes, `${name} must stay byte-identical`)
  }
}

const openIdleKeepAlive = async (
  port: number
): Promise<{ socket: tls.TLSSocket; closed: Promise<string> }> => {
  const socket = tls.connect({
    host: "127.0.0.1",
    port,
    servername: "alfredopetri.dev.br",
    rejectUnauthorized: false,
  })
  await new Promise<void>((resolveConnect, rejectConnect) => {
    socket.once("error", rejectConnect)
    socket.once("secureConnect", () => resolveConnect())
  })
  let response = ""
  socket.on("data", (chunk: Buffer) => {
    response += chunk.toString("utf8")
  })
  socket.write("GET / HTTP/1.1\r\nHost: alfredopetri.dev.br\r\nConnection: keep-alive\r\n\r\n")
  await waitFor(
    () => (response.includes("web-a /") ? true : undefined),
    5_000,
    "initial keep-alive response"
  )
  const closed = new Promise<string>((resolveClosed) => {
    socket.once("end", () => resolveClosed("end"))
    socket.once("close", () => resolveClosed("close"))
    socket.once("error", () => resolveClosed("error"))
  })
  return { socket, closed }
}

const openIdleHttp2 = async (
  port: number
): Promise<{ client: http2.ClientHttp2Session; closed: Promise<string> }> => {
  const client = http2.connect(`https://127.0.0.1:${port}`, {
    servername: "alfredopetri.dev.br",
    rejectUnauthorized: false,
  })
  await new Promise<void>((resolveConnect, rejectConnect) => {
    client.once("error", rejectConnect)
    client.once("connect", () => resolveConnect())
  })
  let closedEvent: ((value: string) => void) | undefined
  const closed = new Promise<string>((resolveClosed) => {
    closedEvent = resolveClosed
  })
  client.once("goaway", () => closedEvent?.("goaway"))
  client.once("close", () => closedEvent?.("close"))
  client.once("error", () => closedEvent?.("error"))
  const request = client.request({
    ":method": "GET",
    ":path": "/",
    ":authority": "alfredopetri.dev.br",
  })
  let body = ""
  request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")))
  await new Promise<void>((resolveEnd, rejectEnd) => {
    request.once("error", rejectEnd)
    request.once("end", () => resolveEnd())
    request.end()
  })
  assert.match(body, /^web-a \/$/)
  return { client, closed }
}

const setupStates = async (
  postgres: DisposablePostgres,
  fixture: NginxFixture,
  runtime: EdgeFixtureRuntime,
  store: StateStore,
  activeWeb?: EdgeSlotInstance
): Promise<EdgeSlotInstance> => {
  const webA =
    activeWeb ??
    (await runtime.start({
      service: "web",
      slot: "a",
      digest: "sha256:previous",
      generation: 3,
    }))
  await store.ensureService("web", {
    activeSlot: "a",
    activeDigest: "sha256:previous",
    activeContainerId: webA.containerId,
    generation: 3,
    otherDigest: "sha256:older",
  })
  for (const service of ["api", "rum"] as const) {
    runtime.registerFixtureInstance({
      service,
      slot: "a",
      digest: "sha256:previous",
      generation: 3,
      containerId: `${service}-a-fixture`,
    })
    await store.ensureService(service, {
      activeSlot: "a",
      activeDigest: "sha256:previous",
      activeContainerId: `${service}-a-fixture`,
      generation: 3,
      otherDigest: "sha256:older",
    })
  }
  return webA
}

const buildEngine = async (
  postgres: DisposablePostgres,
  options: {
    contactRatePerMinute?: number
    forwardedFor?: string
    sitesEnabledTopology?: boolean
    candidateVirtualDir?: string
    storeBeforeWrite?: (path: string) => void
    retireTimeoutMs?: number
    timingOverrides?: Partial<DeployTiming>
    controllerFactory?: (real: NginxController) => NginxController
    runtimeFactory?: (real: EdgeFixtureRuntime) => EdgeSlotRuntime
    hookFactory?: (fixture: NginxFixture) => (stage: DeployStage) => Promise<void> | void
    onAlert?: (alert: unknown) => void
  } = {}
) => {
  const context = dockerContext()
  const fixture = await startNginxFixture(postgres, {
    ...(options.contactRatePerMinute !== undefined
      ? { contactRatePerMinute: options.contactRatePerMinute }
      : {}),
    ...(options.forwardedFor !== undefined ? { forwardedFor: options.forwardedFor } : {}),
    ...(options.sitesEnabledTopology ? { sitesEnabledTopology: true } : {}),
    ...(options.candidateVirtualDir ? { candidateVirtualDir: options.candidateVirtualDir } : {}),
  })
  const runtimeBase = new EdgeFixtureRuntime(context, postgres, fixture)
  const runtime = options.runtimeFactory ? options.runtimeFactory(runtimeBase) : runtimeBase
  const storeDirectory = mkdtempSync(join(tmpdir(), "portfolio-p3o-state-"))
  const store = new StateStore({
    directory: storeDirectory,
    ...(options.storeBeforeWrite ? { beforeWrite: options.storeBeforeWrite } : {}),
  })
  const realController = new DockerNginxController({ context, container: fixture.container })
  const controller = options.controllerFactory
    ? options.controllerFactory(realController)
    : realController
  const timing: DeployTiming = {
    startupTimeoutMs: 30_000,
    reloadTimeoutMs: 5_000,
    generationTimeoutMs: 5_000,
    retireTimeoutMs: options.retireTimeoutMs ?? 400,
    alertAfterMs: 400,
    terminationTimeoutMs: 20_000,
    ...options.timingOverrides,
  }
  const orchestratorOptions: NginxEdgeOptions = {
    store,
    paths: {
      portfolioDir: fixture.portfolioDir,
      portfolioVirtualDir: "/etc/nginx/portfolio",
      activeIncludeName: "upstreams.conf",
      mainConfigPath: fixture.mainConfigPath,
      candidateDir: fixture.candidateDir,
      candidateVirtualDir: fixture.candidateVirtualDir,
      ...(fixture.sitesEnabledDir && fixture.sitesAvailableDir
        ? {
            stagedDirs: [
              {
                hostDir: fixture.sitesEnabledDir,
                virtualDir: "/etc/nginx/sites-enabled",
                candidateVirtualDir: `${fixture.candidateVirtualDir}/sites-enabled`,
              },
              {
                hostDir: fixture.sitesAvailableDir,
                virtualDir: "/etc/nginx/sites-available",
                candidateVirtualDir: `${fixture.candidateVirtualDir}/sites-available`,
              },
            ],
          }
        : {}),
    },
    controller,
    runtime,
    timing,
    pollIntervalMs: 50,
    ...(options.hookFactory ? { hook: options.hookFactory(fixture) } : {}),
    ...(options.onAlert ? { onAlert: options.onAlert } : {}),
  }
  const orchestrator = new NginxEdgeOrchestrator(orchestratorOptions)
  const cleanup = async () => {
    await runtimeBase.removeAll()
    await fixture.stop()
    rmSync(storeDirectory, { recursive: true, force: true })
  }
  return {
    fixture,
    runtime,
    runtimeBase,
    store,
    controller,
    realController,
    orchestratorOptions,
    orchestrator,
    cleanup,
  }
}

const expectStage = (stage: string) => (error: unknown) =>
  error instanceof OrchestratorError &&
  error.code === "deployment_failed" &&
  error.details["stage"] === stage

class FailReloadOnceController implements NginxController {
  private readonly real: NginxController
  private failNext = true
  constructor(real: NginxController) {
    this.real = real
  }
  async testCandidate(path: string, timeoutMs?: number) {
    return this.real.testCandidate(path, timeoutMs)
  }
  async testActive(timeoutMs?: number) {
    return this.real.testActive(timeoutMs)
  }
  async reload() {
    if (this.failNext) {
      this.failNext = false
      return { ok: false, output: "injected reload failure" }
    }
    return this.real.reload()
  }
  async workers(): Promise<NginxWorkerGeneration> {
    return this.real.workers()
  }
}

class SlowReloadOnceController implements NginxController {
  private readonly real: NginxController
  private delayed = false
  firstDone: Promise<void> = Promise.resolve()
  constructor(real: NginxController) {
    this.real = real
  }
  async testCandidate(path: string, timeoutMs?: number) {
    return this.real.testCandidate(path, timeoutMs)
  }
  async testActive(timeoutMs?: number) {
    return this.real.testActive(timeoutMs)
  }
  async reload() {
    if (!this.delayed) {
      this.delayed = true
      this.firstDone = (async () => {
        await sleep(3_000)
        await this.real.reload()
      })()
      await this.firstDone
      return { ok: true, output: "slow reload" }
    }
    return this.real.reload()
  }
  async workers(): Promise<NginxWorkerGeneration> {
    return this.real.workers()
  }
}

class StaleWorkersController implements NginxController {
  private readonly real: NginxController
  private stale: NginxWorkerGeneration | undefined
  private reloads = 0
  constructor(real: NginxController) {
    this.real = real
  }
  async testCandidate(path: string, timeoutMs?: number) {
    return this.real.testCandidate(path, timeoutMs)
  }
  async testActive(timeoutMs?: number) {
    return this.real.testActive(timeoutMs)
  }
  async reload() {
    this.reloads++
    return this.real.reload()
  }
  async workers(): Promise<NginxWorkerGeneration> {
    if (this.reloads <= 1) {
      this.stale ??= await this.real.workers()
      return this.stale
    }
    // After the restore reload, generation observation works again so the orchestrator can prove
    // the previous configuration is loaded before the failed target is cleaned up.
    return this.real.workers()
  }
}

const requestWithAgent = (
  agent: https.Agent,
  options: {
    port: number
    path: string
    method: string
    headers: Record<string, string>
    body: string
    localAddress?: string
  }
): Promise<{ status: number; body: string }> =>
  new Promise((resolveRequest, reject) => {
    const payload = Buffer.from(options.body)
    const req = https.request(
      {
        host: "127.0.0.1",
        port: options.port,
        path: options.path,
        method: options.method,
        headers: {
          Host: "alfredopetri.dev.br",
          ...options.headers,
          "Content-Length": payload.length,
        },
        agent,
        ...(options.localAddress ? { localAddress: options.localAddress } : {}),
        servername: "alfredopetri.dev.br",
        rejectUnauthorized: false,
      },
      (response) => {
        let body = ""
        response.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")))
        response.on("end", () => resolveRequest({ status: response.statusCode ?? 0, body }))
      }
    )
    req.on("error", reject)
    req.end(payload)
  })

const startContinuousTraffic = (port: number) => {
  let stop = false
  const errors: string[] = []
  const seen = new Set<string>()
  const workers = Array.from({ length: 4 }, async () => {
    while (!stop) {
      try {
        const response = await requestHttps({
          port,
          path: "/",
          headers: { Connection: "close" },
        })
        if (response.status !== 200) errors.push(`status ${response.status}`)
        else {
          const match = /^(web-[ab]) \/$/.exec(response.body)
          const slotName = match?.[1]
          if (!slotName) errors.push(`body ${response.body.slice(0, 40)}`)
          else seen.add(slotName)
        }
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error))
      }
      await sleep(15)
    }
  })
  return {
    stop: async () => {
      stop = true
      await Promise.all(workers)
    },
    errors,
    seen,
  }
}

const nginxContainerIp = (fixture: NginxFixture): string => {
  const output = docker([
    "inspect",
    "--format",
    "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}",
    fixture.container,
  ]).stdout.trim()
  const ip = output.split(/\s+/).find(Boolean)
  if (!ip) throw new Error("Nginx fixture container has no bridge IP")
  return ip
}

const startAuxClient = (network: string, coordDir?: string) => {
  const name = uniqueName("client")
  docker([
    "run",
    "-d",
    "--name",
    name,
    "--network",
    network,
    ...(coordDir ? ["-v", `${coordDir}:/coord:rw`] : []),
    "--entrypoint",
    "sleep",
    NODE_IMAGE,
    "120",
  ])
  const ip = docker([
    "inspect",
    "--format",
    "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}",
    name,
  ])
    .stdout.trim()
    .split(/\s+/)
    .find(Boolean)
  if (!ip) throw new Error(`client container ${name} has no IP`)
  return {
    name,
    ip,
    stop: () => {
      docker(["rm", "-f", "-v", name], { allowFailure: true })
    },
  }
}

const contactBody = JSON.stringify({
  name: "Example Person",
  email: "person@example.com",
  message: "Hello, I would like to talk about a project.",
  locale: "en",
})

// Prepared in advance: the client is already running when the test creates goFile, and leaves its
// result in resultFile, so nothing in the measured window depends on starting a process.
const clientRequestScript = (
  nginxIp: string,
  count: number,
  files: { readonly ready: string; readonly go: string; readonly result: string }
): string => `
import https from "node:https";
import { randomUUID } from "node:crypto";
import { existsSync, renameSync, writeFileSync } from "node:fs";
const payload = ${JSON.stringify(contactBody)};
const one = () => new Promise((resolve) => {
  const startedAt = Date.now();
  const req = https.request({
    host: ${JSON.stringify(nginxIp)},
    port: 443,
    path: "/v1/contact-messages",
    method: "POST",
    servername: "alfredopetri.dev.br",
    rejectUnauthorized: false,
    headers: {
      Host: "alfredopetri.dev.br",
      "Content-Type": "application/json",
      "Idempotency-Key": randomUUID(),
      "Content-Length": Buffer.byteLength(payload),
    },
  }, (response) => {
    let body = "";
    response.on("data", (chunk) => (body += chunk.toString("utf8")));
    response.on("end", () => resolve({ status: response.statusCode ?? 0, body, startedAt, finishedAt: Date.now() }));
  });
  req.on("error", (error) => resolve({ status: 0, body: String(error), startedAt, finishedAt: Date.now() }));
  req.end(payload);
});
writeFileSync(${JSON.stringify(files.ready)}, "1");
while (!existsSync(${JSON.stringify(files.go)})) await new Promise((resolve) => setTimeout(resolve, 2));
const results = await Promise.all(Array.from({ length: ${count} }, () => one()));
const startedAt = Math.min(...results.map((entry) => entry.startedAt));
const finishedAt = Math.max(...results.map((entry) => entry.finishedAt));
writeFileSync(${JSON.stringify(`${files.result}.tmp`)}, JSON.stringify({ startedAt, finishedAt, results }));
renameSync(${JSON.stringify(`${files.result}.tmp`)}, ${JSON.stringify(files.result)});
`

// One psql session kept open, so a query costs a round trip instead of a docker exec.
const openPsqlSession = async (
  postgres: DisposablePostgres
): Promise<{ query(sql: string): Promise<string>; close(): Promise<void> }> => {
  const child = spawn(
    "docker",
    [
      "--context",
      dockerContext(),
      "exec",
      "-i",
      postgres.container,
      "psql",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "postgres",
      "-d",
      "portfolio",
      "-qAt",
    ],
    { stdio: ["pipe", "pipe", "pipe"] }
  )
  let output = ""
  let queries = 0
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (output += chunk))
  child.stderr.resume()
  const exited = new Promise<void>((resolveExit) => child.once("close", () => resolveExit()))
  const query = async (sql: string): Promise<string> => {
    const marker = `query-${++queries}-done`
    output = ""
    child.stdin.write(`${sql};\n\\echo ${marker}\n`)
    await waitForFast(() => output.includes(marker), 20_000, sql)
    return output.slice(0, output.indexOf(marker)).trim()
  }
  await query("select 1")
  return {
    query,
    close: async () => {
      if (!child.stdin.destroyed) child.stdin.end("\\q\n")
      await Promise.race([exited, sleep(5_000)])
      if (child.exitCode === null) child.kill("SIGKILL")
    },
  }
}

const waitForFast = async (
  probe: () => boolean | Promise<boolean>,
  timeoutMs: number,
  label: string
): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(2)
  }
}

const runDockerAsync = (
  args: readonly string[]
): Promise<{ status: number | null; stdout: string; stderr: string }> =>
  new Promise((resolveRun, rejectRun) => {
    const child = spawn("docker", ["--context", dockerContext(), ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    child.once("error", rejectRun)
    child.once("close", (status) => resolveRun({ status, stdout, stderr }))
  })

const snapshotOtherSite = async (fixture: NginxFixture): Promise<void> => {
  const other = await requestHttps({
    port: fixture.httpsPort,
    path: "/",
    host: "other.example",
  })
  assert.equal(other.status, 200)
  assert.equal(other.body, "other-site")
}

describe("edge slot promotion/rollback with real Nginx (P3o T15/T32)", { timeout: 300_000 }, () => {
  let postgres: DisposablePostgres
  before(async () => {
    postgres = await startPostgres()
    postgres.provision()
  })
  after(() => {
    disposePostgres(postgres)
  })

  it("promotes under continuous traffic, closes idle keep-alive and HTTP/2 idle connections with GOAWAY, finishes the slow stream on the old slot and only signals the old slot after old worker PIDs are gone", async () => {
    const engine = await buildEngine(postgres, { retireTimeoutMs: 700 })
    const { fixture, runtimeBase, store, orchestrator, controller, cleanup } = engine
    try {
      const webA = await setupStates(postgres, fixture, runtimeBase, store)
      let markSlowStarted: (() => void) | undefined
      const slowStarted = new Promise<void>((resolveSlow) => {
        markSlowStarted = resolveSlow
      })
      let releaseSlow: (() => void) | undefined
      const slowRelease = new Promise<void>((resolveSlow) => {
        releaseSlow = resolveSlow
      })
      runtimeBase.slowGate = {
        onStarted: () => markSlowStarted?.(),
        release: slowRelease,
      }
      const slowRequest = requestHttps({ port: fixture.httpsPort, path: "/slow" })
      await slowStarted
      const keepAlive = await openIdleKeepAlive(fixture.httpsPort)
      const h2 = await openIdleHttp2(fixture.httpsPort)

      let stopTraffic = false
      const trafficErrors: string[] = []
      const seen = new Set<string>()
      const trafficWorkers = Array.from({ length: 4 }, async () => {
        while (!stopTraffic) {
          try {
            const response = await requestHttps({
              port: fixture.httpsPort,
              path: "/",
              headers: { Connection: "close" },
            })
            if (response.status !== 200) trafficErrors.push(`status ${response.status}`)
            else {
              const match = /^(web-[ab]) \/$/.exec(response.body)
              const slotName = match?.[1]
              if (!slotName) trafficErrors.push(`body ${response.body.slice(0, 40)}`)
              else seen.add(slotName)
            }
          } catch (error) {
            trafficErrors.push(error instanceof Error ? error.message : String(error))
          }
          await sleep(15)
        }
      })

      try {
        const promoted = await orchestrator.promote("web", "sha256:next")
        assert.equal(promoted.activeSlot, "b")
        assert.equal(promoted.retired, false)
        assert.equal(promoted.drainingSlot, "a")
        assert.equal(promoted.alert, false)
        assert.deepEqual(
          runtimeBase.terminateCalls,
          [],
          "the old slot must not receive SIGTERM while its Nginx worker PIDs remain"
        )
        assert.equal(await runtimeBase.isAlive(webA), true)

        const probe = await requestHttps({
          port: fixture.httpsPort,
          path: "/",
          headers: { Connection: "close" },
        })
        assert.equal(probe.status, 200)
        assert.equal(probe.body, "web-b /")

        const closedKeepAlive = await Promise.race([
          keepAlive.closed,
          sleep(4_000).then(() => "timeout"),
        ])
        assert.notEqual(
          closedKeepAlive,
          "timeout",
          `${closedKeepAlive}: the old Nginx worker must close idle HTTP/1.1 keep-alive`
        )
        const closedH2 = await Promise.race([h2.closed, sleep(4_000).then(() => "timeout")])
        assert.ok(
          closedH2 === "goaway" || closedH2 === "close",
          `HTTP/2 idle connection was not closed by GOAWAY/close: ${closedH2}`
        )

        await assert.rejects(
          () => orchestrator.promote("web", "sha256:third"),
          (error: unknown) =>
            error instanceof OrchestratorError && error.code === "promotion_blocked_by_draining"
        )

        // The slow request started on slot a is still in flight on the old worker.
        let slowSettled = false
        void slowRequest.then(
          () => {
            slowSettled = true
          },
          () => {
            slowSettled = true
          }
        )
        await sleep(50)
        assert.equal(slowSettled, false)
        releaseSlow?.()
        const slow = await slowRequest
        assert.equal(slow.status, 200)
        assert.equal(slow.body, "web-a /slow")

        const draining = await store.readService("web")
        const recordedOldPids = draining.slots.a.retiringWorkerPids ?? []
        assert.ok(recordedOldPids.length > 0, "draining state must persist old worker PIDs")
        await waitFor(
          async () => {
            const current = await controller.workers()
            return current.workerPids.every((pid) => !recordedOldPids.includes(pid))
              ? true
              : undefined
          },
          5_000,
          `old Nginx worker PIDs ${recordedOldPids.join(",")} gone`
        )
        const retired = await orchestrator.retire("web")
        assert.equal(retired.retired, true)
        assert.equal(retired.alert, false)
        assert.deepEqual(
          runtimeBase.terminateCalls.map((entry: EdgeSlotInstance) => entry.containerId),
          [webA.containerId]
        )
        assert.equal(await runtimeBase.isAlive(webA), false)
        const finalState = await store.readService("web")
        assert.equal(finalState.slots.a.state, "retired")
        assert.equal(finalState.slots.b.state, "active")
        assert.equal(readdirSync(fixture.candidateDir).length, 0)

        stopTraffic = true
        await Promise.all(trafficWorkers)
        assert.deepEqual(trafficErrors.slice(0, 8), [])
        assert.ok(
          seen.has("web-a"),
          "continuous traffic must have reached the old slot before the switch"
        )
        assert.ok(seen.has("web-b"), "continuous traffic must reach the new slot without 502")
      } finally {
        stopTraffic = true
        releaseSlow?.()
        keepAlive.socket.destroy()
        h2.client.destroy()
        await Promise.allSettled(trafficWorkers)
        await slowRequest.catch(() => undefined)
      }
    } finally {
      await cleanup()
    }
  })

  it("rolls back during draining by reactivating the live previous slot and routing new requests to it without signalling that slot", async () => {
    const engine = await buildEngine(postgres, { retireTimeoutMs: 1_500 })
    const { fixture, runtimeBase, store, orchestrator, cleanup } = engine
    let markSlowStarted: (() => void) | undefined
    const slowStarted = new Promise<void>((resolveSlow) => {
      markSlowStarted = resolveSlow
    })
    let releaseSlow: (() => void) | undefined
    const slowRelease = new Promise<void>((resolveSlow) => {
      releaseSlow = resolveSlow
    })
    try {
      const webA = await setupStates(postgres, fixture, runtimeBase, store)
      runtimeBase.slowGate = {
        onStarted: () => markSlowStarted?.(),
        release: slowRelease,
      }
      const slowRequest = requestHttps({ port: fixture.httpsPort, path: "/slow" })
      await slowStarted

      const promoted = await orchestrator.promote("web", "sha256:next")
      assert.equal(promoted.activeSlot, "b")
      assert.equal(promoted.retired, false)
      assert.equal(promoted.drainingSlot, "a")
      assert.equal(runtimeBase.terminateCalls.length, 0)
      assert.equal(await runtimeBase.isAlive(webA), true)

      const beforeRollback = requestHttps({
        port: fixture.httpsPort,
        path: "/",
        headers: { Connection: "close" },
      })
      assert.equal((await beforeRollback).body, "web-b /")

      const rollbackPromise = orchestrator.rollback("web")
      await waitFor(
        async () => {
          const response = await requestHttps({
            port: fixture.httpsPort,
            path: "/",
            headers: { Connection: "close" },
          })
          return response.status === 200 && response.body === "web-a /" ? true : undefined
        },
        10_000,
        "rollback traffic on slot a"
      )
      assert.equal(await runtimeBase.isAlive(webA), true)
      assert.equal(runtimeBase.terminateCalls.length, 0)

      releaseSlow?.()
      const slow = await slowRequest
      assert.equal(slow.status, 200)
      assert.equal(slow.body, "web-a /slow")
      const rolled = await rollbackPromise
      assert.equal(rolled.activeSlot, "a")
      assert.equal(rolled.mode, "rollback")
      // B may have retired immediately or still be draining while its workers finish; it must
      // never be the slot a process.
      assert.equal(
        runtimeBase.terminateCalls.some((entry) => entry.containerId === webA.containerId),
        false
      )
      const state = await store.readService("web")
      assert.equal(state.slots.a.state, "active")
      assert.equal(state.slots.a.containerId, webA.containerId)
      assert.equal(state.slots.a.digest, "sha256:previous")
      if (!rolled.retired) {
        releaseSlow?.()
        const retired = await orchestrator.retire("web")
        assert.equal(retired.retired, true)
      }
      const finalState = await store.readService("web")
      assert.equal(finalState.slots.a.state, "active")
      assert.equal(finalState.slots.b.state, "retired")
      const after = await requestHttps({
        port: fixture.httpsPort,
        path: "/",
        headers: { Connection: "close" },
      })
      assert.equal(after.body, "web-a /")
    } finally {
      releaseSlow?.()
      await cleanup()
    }
  })

  it("cleans an orphan socket only in its own slot after a crash, proving abandonment with ECONNREFUSED", async () => {
    const context = dockerContext()
    const fixture = await startNginxFixture(postgres)
    const runtime = new EdgeFixtureRuntime(context, postgres, fixture)
    try {
      const a1 = await runtime.start({
        service: "api",
        slot: "a",
        digest: "sha256:previous",
        generation: 3,
      })
      assert.equal(await runtime.waitReady(a1, 30_000), true)
      const socketA = join(fixture.runDir, "api", "a.sock")
      const owned = statSync(socketA)
      assert.equal(owned.uid, process.getuid?.() ?? 0, "socket must belong to the host test user")
      assert.equal(owned.mode & 0o777, 0o660)
      const b1 = await runtime.start({
        service: "api",
        slot: "b",
        digest: "sha256:next",
        generation: 4,
      })
      assert.equal(await runtime.waitReady(b1, 30_000), true)
      const socketB = join(fixture.runDir, "api", "b.sock")
      const stampA1 = statSync(socketA, { bigint: true }).ctimeNs
      const inodeB1 = statSync(socketB, { bigint: true }).ino
      assert.equal(statSync(socketB).isSocket(), true)

      docker(["kill", "--signal", "SIGKILL", a1.containerId])
      await waitFor(
        () =>
          docker(["inspect", "--format", "{{.State.Status}}", a1.containerId], {
            allowFailure: true,
          }).stdout.trim() === "exited"
            ? true
            : undefined,
        10_000,
        "killed API container"
      )
      assert.equal(existsSync(socketA), true)
      assert.equal(statSync(socketA).isSocket(), true)
      const refused = await new Promise<string>((resolveError) => {
        const probe = connect(socketA)
        probe.once("connect", () => {
          probe.destroy()
          resolveError("connected")
        })
        probe.once("error", (error: NodeJS.ErrnoException) => resolveError(error.code ?? "error"))
      })
      assert.equal(refused, "ECONNREFUSED")

      const a2 = await runtime.start({
        service: "api",
        slot: "a",
        digest: "sha256:previous",
        generation: 5,
      })
      assert.equal(await runtime.waitReady(a2, 30_000), true)
      const stampA2 = statSync(socketA, { bigint: true }).ctimeNs
      assert.notEqual(stampA2, stampA1, "the orphan socket in slot a must be replaced")
      const stateB = statSync(socketB, { bigint: true }).ino
      assert.equal(stateB, inodeB1, "slot b socket must not be touched")
      const readyA = await requestUnix(join(fixture.runDir, "api", "a.sock"), "/health/ready")
      assert.equal(readyA.status, 200)
      const readyB = await requestUnix(join(fixture.runDir, "api", "b.sock"), "/health/ready")
      assert.equal(readyB.status, 200)
    } finally {
      await runtime.removeAll()
      await fixture.stop()
    }
  })

  it("restores exact include bytes and the previously loaded configuration on a real failure at every promotion stage without signalling the old slot, keeping global nginx.conf, certificates and other vhosts intact", async () => {
    const scenarios: {
      label: string
      stage: string
      options: Parameters<typeof buildEngine>[1]
    }[] = [
      {
        label: "readiness",
        stage: "readiness",
        options: {
          runtimeFactory: (real) => {
            let failed = false
            return {
              start: (input) => real.start(input),
              waitReady: async (instance, timeoutMs) => {
                if (instance.slot === "b" && !failed) {
                  failed = true
                  return false
                }
                return real.waitReady(instance, timeoutMs)
              },
              isAlive: (instance) => real.isAlive(instance),
              liveInSlot: (input) => real.liveInSlot(input),
              terminate: (instance, timeoutMs) => real.terminate(instance, timeoutMs),
              removeStopped: (input) => real.removeStopped(input),
            }
          },
        },
      },
      {
        label: "candidate nginx -t -c",
        stage: "candidate-validation",
        options: {
          hookFactory: (fixture) => (stage) => {
            if (stage === "before-candidate-test") {
              writeFileSync(join(fixture.candidateDir, "nginx.conf"), "broken syntax;\n")
            }
          },
        },
      },
      {
        label: "rename",
        stage: "rename",
        options: {
          hookFactory: () => (stage) => {
            if (stage === "before-rename") throw new Error("injected rename failure")
          },
        },
      },
      {
        label: "active nginx -t",
        stage: "active-test",
        options: {
          hookFactory: (fixture) => (stage) => {
            if (stage === "before-active-test") {
              writeFileSync(join(fixture.portfolioDir, "upstreams.conf"), "broken active;\n")
            }
          },
        },
      },
      {
        label: "reload failure",
        stage: "reload",
        options: { controllerFactory: (real) => new FailReloadOnceController(real) },
      },
      {
        label: "slow reload timeout",
        stage: "reload",
        options: {
          controllerFactory: (real) => new SlowReloadOnceController(real),
          timingOverrides: { reloadTimeoutMs: 1_500 },
        },
      },
      {
        label: "new worker generation not observable",
        stage: "worker-generation",
        options: {
          controllerFactory: (real) => new StaleWorkersController(real),
          timingOverrides: { generationTimeoutMs: 250 },
        },
      },
    ]

    for (const scenario of scenarios) {
      const engine = await buildEngine(postgres, {
        ...scenario.options,
        retireTimeoutMs: 400,
      })
      const { fixture, runtimeBase, store, orchestrator, cleanup } = engine
      const traffic = startContinuousTraffic(fixture.httpsPort)
      try {
        const webA = await setupStates(postgres, fixture, runtimeBase, store)
        const upstreamsPath = join(fixture.portfolioDir, "upstreams.conf")
        const beforeBytes = readFileSync(upstreamsPath)
        const beforeSnapshot = DIRECTORY_SNAPSHOT_FILES(fixture)
        await assert.rejects(
          () => orchestrator.promote("web", "sha256:next"),
          expectStage(scenario.stage),
          `${scenario.label}: promotion must fail at ${scenario.stage}`
        )
        if (engine.controller instanceof SlowReloadOnceController) {
          await engine.controller.firstDone
        }
        assert.deepEqual(
          readFileSync(upstreamsPath),
          beforeBytes,
          `${scenario.label}: active include must be restored byte-exactly`
        )
        assertSnapshotUnchanged(fixture, beforeSnapshot)
        assert.equal(
          readdirSync(fixture.candidateDir).length,
          0,
          `${scenario.label}: candidate tree must be cleaned`
        )
        await waitFor(
          async () => {
            const response = await requestHttps({
              port: fixture.httpsPort,
              path: "/",
              headers: { Connection: "close" },
            })
            return response.status === 200 && response.body === "web-a /" ? true : undefined
          },
          10_000,
          `${scenario.label}: loaded configuration must still use the previous active slot`
        )
        await snapshotOtherSite(fixture)
        assert.equal(
          engine.runtimeBase.terminateCalls.some((entry) => entry.containerId === webA.containerId),
          false,
          `${scenario.label}: old active slot must never receive SIGTERM`
        )
        assert.deepEqual(
          engine.runtimeBase.terminateCalls.map((entry) => entry.slot),
          ["b"],
          `${scenario.label}: only the failed new target is cleaned up`
        )
        const state = await store.readService("web")
        assert.equal(state.slots.a.state, "active")
        assert.equal(state.slots.b.state, "retired")
        const configTest = await engine.realController.testActive()
        assert.equal(
          configTest.ok,
          true,
          `${scenario.label}: restored active config must pass nginx -t`
        )
        void webA
      } finally {
        await traffic.stop()
        await cleanup()
      }
      assert.deepEqual(
        traffic.errors.slice(0, 8),
        [],
        `${scenario.label}: continuous traffic must have no 502/error during/after failures`
      )
      assert.ok(traffic.seen.has("web-a"))
    }
  })

  it("keeps the contact rate limit in PostgreSQL with HMAC keys across two API slot generations (6th submission refused, other client accepted, readiness unaffected, no IP in the database or dump)", async () => {
    const engine = await buildEngine(postgres, {
      contactRatePerMinute: 10_000,
      forwardedFor: "198.51.100.77",
      retireTimeoutMs: 2_000,
    })
    const { fixture, runtimeBase, store, orchestrator, cleanup } = engine
    postgres.psql("truncate table app.contact_rate_limit")
    postgres.psql("delete from app.contact_message")
    const workerRuntime = new DockerWorkerRuntime({
      environmentId: uniqueName("env"),
      context: dockerContext(),
      runSpec: (input) =>
        workerRunSpec({
          postgres,
          containerName: input.containerName,
          slot: input.slot,
          digest: input.digest,
          generation: input.generation,
        }),
      healthUrl: "http://127.0.0.1:9464/health/ready",
      pollIntervalMs: 100,
    })
    try {
      const apiA = await runtimeBase.start({
        service: "api",
        slot: "a",
        digest: "sha256:previous",
        generation: 3,
      })
      assert.equal(await runtimeBase.waitReady(apiA, 45_000), true)
      const apiSocket = join(fixture.runDir, "api", "a.sock")
      const apiSocketStats = statSync(apiSocket)
      assert.equal(
        apiSocketStats.uid,
        process.getuid?.() ?? 0,
        "API socket must be owned by the host test user in both Docker modes"
      )
      assert.equal(apiSocketStats.mode & 0o777, 0o660)
      const workerS = await workerRuntime.start({
        slot: "b",
        digest: "sha256:previous",
        generation: 4,
      })
      assert.equal(await workerRuntime.waitReady(workerS, 30_000), true)
      for (const service of ["web", "rum"] as const) {
        await store.ensureService(service, {
          activeSlot: "a",
          activeDigest: "sha256:previous",
          activeContainerId: `${service}-a-fixture`,
          generation: 3,
          otherDigest: "sha256:older",
        })
      }
      await store.ensureService("api", {
        activeSlot: "a",
        activeDigest: "sha256:previous",
        activeContainerId: apiA.containerId,
        generation: 3,
        otherDigest: "sha256:older",
      })

      const clientIp = "198.51.100.77"
      const otherIp = "192.0.2.89"
      const oldAgent = new https.Agent({ keepAlive: true, maxSockets: 1 })
      const newAgent = new https.Agent({ keepAlive: true, maxSockets: 1 })
      const submit = (agent: https.Agent) =>
        requestWithAgent(agent, {
          port: fixture.httpsPort,
          path: "/v1/contact-messages",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": randomUUID(),
          },
          body: JSON.stringify({
            name: "Example Person",
            email: "person@example.com",
            message: "Hello, I would like to talk about a project.",
            locale: "en",
          }),
        })
      try {
        // First three submissions share the old connection and the active API a slot.
        for (let index = 0; index < 3; index++) {
          const response = await submit(oldAgent)
          assert.equal(response.status, 202, `initial submission ${index + 1} must be accepted`)
        }
        const promoted = await orchestrator.promote("api", "sha256:next")
        assert.equal(promoted.activeSlot, "b")
        assert.equal(promoted.retired, true)
        assert.equal(promoted.mode, "promotion")
        assert.equal(
          runtimeBase.terminateCalls.some((entry) => entry.containerId === apiA.containerId),
          true
        )
        assert.equal(
          await workerRuntime.isAlive(workerS),
          true,
          "the worker must not go down during the edge slot switch"
        )
        const pgState = JSON.parse(
          docker(["inspect", "--format", "{{json .State}}", postgres.container]).stdout
        ) as { Running: boolean }
        assert.equal(pgState.Running, true, "PostgreSQL must stay running during the swap")

        // New connection and new API slot b: two more accepted, then the shared store refuses 6th.
        for (let index = 0; index < 2; index++) {
          const response = await submit(newAgent)
          assert.equal(response.status, 202, `submission ${index + 4} must be accepted`)
        }
        const sixth = await submit(newAgent)
        assert.equal(sixth.status, 429)
        assert.deepEqual(JSON.parse(sixth.body), { error: { code: "rate_limited" } })

        // The edge rate zone was raised in the fixture, so the 429 came from the shared API store.
        const expectedKey = createHmac("sha256", CONTACT_RATE_LIMIT_SECRET)
          .update(clientIp)
          .digest("hex")
        const row = postgres.psql(
          `select client_key || ':' || hits from app.contact_rate_limit where client_key = '${expectedKey}'`
        )
        assert.match(row, new RegExp(`^${expectedKey}:6$`))

        // A different client reaches the active API socket directly with its own forwarded address
        // and is accepted while the limited client is refused.
        const other = await requestUnix(
          join(fixture.runDir, "api", "b.sock"),
          "/v1/contact-messages",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": randomUUID(),
              "X-Forwarded-For": otherIp,
            },
            body: JSON.stringify({
              name: "Other Person",
              email: "other@example.com",
              message: "Hello, I would like to talk about a project.",
              locale: "en",
            }),
          }
        )
        assert.equal(other.status, 202)
        const otherKey = createHmac("sha256", CONTACT_RATE_LIMIT_SECRET)
          .update(otherIp)
          .digest("hex")
        const otherRow = postgres.psql(
          `select client_key || ':' || hits from app.contact_rate_limit where client_key = '${otherKey}'`
        )
        assert.match(otherRow, new RegExp(`^${otherKey}:1$`))
        const accepted = postgres.psql("select count(*)::int from app.contact_message")
        assert.equal(Number(accepted), 6)

        const ready = await requestUnix(join(fixture.runDir, "api", "b.sock"), "/health/ready")
        assert.equal(ready.status, 200)
        const dump = postgres.dumpRateLimit()
        assert.equal(dump.includes(clientIp), false, "pg_dump must not contain the client IP")
        assert.equal(dump.includes(otherIp), false, "pg_dump must not contain the other client IP")
        const allRows = postgres.psql("select contact_rate_limit::text from app.contact_rate_limit")
        assert.equal(allRows.includes(clientIp), false)
        assert.equal(allRows.includes(otherIp), false)
        const persistence = postgres.psql(
          "select relpersistence::text from pg_class where relname = 'contact_rate_limit'"
        )
        assert.equal(persistence, "u", "the contact rate-limit table must stay UNLOGGED")
      } finally {
        oldAgent.destroy()
        newAgent.destroy()
      }
    } finally {
      workerRuntime.removeAll()
      await cleanup()
    }
  })

  it("keeps the new slot active and never terminates the loaded slot when retirement fails after the switch under continuous traffic", async () => {
    const engine = await buildEngine(postgres, {
      retireTimeoutMs: 400,
      hookFactory: () => (stage) => {
        if (stage === "after-terminate") throw new Error("injected after-terminate failure")
      },
    })
    const { fixture, runtimeBase, store, orchestrator, cleanup } = engine
    const traffic = startContinuousTraffic(fixture.httpsPort)
    try {
      await setupStates(postgres, fixture, runtimeBase, store)
      await assert.rejects(
        () => orchestrator.promote("web", "sha256:next"),
        expectStage("after-terminate")
      )
      const state = await store.readService("web")
      assert.equal(state.slots.b.state, "active")
      assert.equal(state.slots.a.state, "retired")
      assert.match(
        readFileSync(join(fixture.portfolioDir, "upstreams.conf"), "utf8"),
        /upstream portfolio_web \{\n {4}server unix:\/run\/portfolio\/web\/b\.sock;/
      )
      assert.deepEqual(
        runtimeBase.terminateCalls.map((entry) => entry.slot),
        ["a"],
        "only the old already-drained slot receives SIGTERM; the loaded new slot stays alive"
      )
      const webB = runtimeBase.startCalls.find(
        (entry) => entry.service === "web" && entry.slot === "b"
      )
      assert.ok(webB)
      assert.equal(
        runtimeBase.terminateCalls.some((entry) => entry.containerId === webB.containerId),
        false
      )
      await waitFor(
        async () => {
          const response = await requestHttps({
            port: fixture.httpsPort,
            path: "/",
            headers: { Connection: "close" },
          })
          return response.status === 200 && response.body === "web-b /" ? true : undefined
        },
        10_000,
        "committed new slot serving traffic"
      )
    } finally {
      await traffic.stop()
      await cleanup()
    }
    assert.deepEqual(traffic.errors.slice(0, 8), [])
    assert.ok(traffic.seen.has("web-b"))
  })

  it("validates the candidate include when the vhost lives in sites-enabled/sites-available", async () => {
    const engine = await buildEngine(postgres, {
      retireTimeoutMs: 400,
      sitesEnabledTopology: true,
      hookFactory: (fixture) => (stage) => {
        if (stage === "before-candidate-test") {
          writeFileSync(join(fixture.candidateDir, "upstreams.conf"), "broken candidate;\n")
        }
      },
    })
    const { fixture, runtimeBase, store, orchestrator, cleanup } = engine
    const traffic = startContinuousTraffic(fixture.httpsPort)
    try {
      await setupStates(postgres, fixture, runtimeBase, store)
      const upstreamsPath = join(fixture.portfolioDir, "upstreams.conf")
      const before = readFileSync(upstreamsPath)
      const snapshot = DIRECTORY_SNAPSHOT_FILES(fixture)
      await assert.rejects(
        () => orchestrator.promote("web", "sha256:next"),
        expectStage("candidate-validation"),
        "candidate validation must use the candidate upstream include, not the live one"
      )
      assert.deepEqual(readFileSync(upstreamsPath), before)
      assertSnapshotUnchanged(fixture, snapshot)
      assert.deepEqual(
        runtimeBase.terminateCalls.map((entry) => entry.slot),
        ["b"]
      )
      const state = await store.readService("web")
      assert.equal(state.slots.a.state, "active")
      assert.equal(state.slots.b.state, "retired")
      assert.equal(readdirSync(fixture.candidateDir).length, 0)
    } finally {
      await traffic.stop()
      await cleanup()
    }
    assert.deepEqual(traffic.errors.slice(0, 8), [])
    assert.ok(traffic.seen.has("web-a"))
  })

  it("reproduces the §3.1 edge burst with the real API/store, accepts another client through Nginx, keeps internal readiness 200 and stores only HMAC keys", async () => {
    const engine = await buildEngine(postgres, { retireTimeoutMs: 400 })
    const { fixture, runtimeBase, store, cleanup } = engine
    postgres.psql("truncate table app.contact_rate_limit")
    const messagesBefore = Number(postgres.psql("select count(*)::int from app.contact_message"))
    let client1: ReturnType<typeof startAuxClient> | undefined
    let client2: ReturnType<typeof startAuxClient> | undefined
    let holder: Awaited<ReturnType<typeof openPsqlSession>> | undefined
    let observer: Awaited<ReturnType<typeof openPsqlSession>> | undefined
    const coordDir = mkdtempSync(join(tmpdir(), "portfolio-p3o-burst-"))
    chmodSync(coordDir, 0o777)
    try {
      const apiA = await runtimeBase.start({
        service: "api",
        slot: "a",
        digest: "sha256:previous",
        generation: 3,
      })
      assert.equal(await runtimeBase.waitReady(apiA, 45_000), true)
      for (const service of ["web", "rum"] as const) {
        await store.ensureService(service, {
          activeSlot: "a",
          activeDigest: "sha256:previous",
          activeContainerId: `${service}-a-fixture`,
          generation: 3,
          otherDigest: "sha256:older",
        })
      }
      await store.ensureService("api", {
        activeSlot: "a",
        activeDigest: "sha256:previous",
        activeContainerId: apiA.containerId,
        generation: 3,
        otherDigest: "sha256:older",
      })
      const network = docker([
        "inspect",
        "--format",
        "{{.HostConfig.NetworkMode}}",
        fixture.container,
      ]).stdout.trim()
      const nginxIp = nginxContainerIp(fixture)
      client1 = startAuxClient(network, coordDir)
      client2 = startAuxClient(network, coordDir)
      const client1Key = createHmac("sha256", CONTACT_RATE_LIMIT_SECRET)
        .update(client1.ip)
        .digest("hex")
      postgres.psql(
        `insert into app.contact_rate_limit (client_key, hits, expires_at)
         values ('${client1Key}', 0, now() + interval '10 minutes')
         on conflict (client_key) do update set hits = 0, expires_at = excluded.expires_at`
      )
      const burstCount = 12
      const prepare = (client: string, name: string, count: number) => {
        const files = {
          ready: `/coord/${name}-ready`,
          go: `/coord/${name}-go`,
          result: `/coord/${name}-result`,
        }
        const exec = runDockerAsync([
          "exec",
          client,
          "node",
          "--input-type=module",
          "-e",
          clientRequestScript(nginxIp, count, files),
        ])
        const local = (kind: string) => join(coordDir, `${name}-${kind}`)
        return {
          exec,
          ready: () => existsSync(local("ready")),
          go: () => writeFileSync(local("go"), "1"),
          settled: () => existsSync(local("result")),
          result: () => JSON.parse(readFileSync(local("result"), "utf8")) as unknown,
        }
      }
      // Everything slow happens before the row is locked: the store and the edge give up after two
      // seconds, and the requests wait for the whole time the row is held.
      const burstClient = prepare(client1.name, "burst", burstCount)
      const otherClient = prepare(client2.name, "other", 1)
      holder = await openPsqlSession(postgres)
      observer = await openPsqlSession(postgres)
      await waitForFast(
        () => burstClient.ready() && otherClient.ready(),
        60_000,
        "clients ready to send"
      )
      const waitingOnLock = async (): Promise<number> =>
        Number(
          await observer?.query(
            "select count(*)::int from pg_stat_activity where wait_event_type = 'Lock'"
          )
        )
      await holder.query("begin")
      await holder.query(
        `select 1 from app.contact_rate_limit where client_key = '${client1Key}' for update`
      )
      burstClient.go()
      await waitForFast(
        async () => (await waitingOnLock()) > 0,
        10_000,
        "burst requests pending on the rate-limit row"
      )
      const readinessAt = Date.now()
      const readiness = await requestUnix(join(fixture.runDir, "api", "a.sock"), "/health/ready")
      assert.equal(readiness.status, 200, "internal API readiness stays 200 during the burst")
      assert.equal(
        burstClient.settled(),
        false,
        "readiness must be checked while the burst is still active"
      )
      otherClient.go()
      await waitForFast(otherClient.settled, 10_000, "the other client's answer")
      assert.equal(
        burstClient.settled(),
        false,
        "another client must send while the burst is still active"
      )
      assert.ok(
        (await waitingOnLock()) > 0,
        "burst requests must still be pending when the other client finishes"
      )
      await holder.query("commit")
      const other = await otherClient.exec
      assert.equal(other.status, 0, other.stderr)
      const otherParsed = otherClient.result() as {
        startedAt: number
        finishedAt: number
        results: { status: number; body: string; startedAt: number; finishedAt: number }[]
      }
      const otherResponse = otherParsed.results
      assert.equal(otherResponse[0]?.status, 202, "another client is accepted through Nginx")
      assert.deepEqual(JSON.parse(otherResponse[0]?.body ?? "{}"), {
        id: (JSON.parse(otherResponse[0]?.body ?? "{}") as { id?: string }).id,
        status: "received",
      })
      const burst = await burstClient.exec
      assert.equal(burst.status, 0, burst.stderr)
      const burstParsed = burstClient.result() as {
        startedAt: number
        finishedAt: number
        results: { status: number; startedAt: number; finishedAt: number }[]
      }
      const statuses = burstParsed.results.map((entry) => entry.status)
      assert.equal(burstParsed.results.length, burstCount, "all twelve requests must be launched")
      const launchSpread =
        Math.max(...burstParsed.results.map((entry) => entry.startedAt)) -
        Math.min(...burstParsed.results.map((entry) => entry.startedAt))
      assert.ok(
        launchSpread < 1_000,
        `burst requests must start simultaneously (spread ${launchSpread} ms)`
      )
      assert.ok(
        burstParsed.startedAt <= readinessAt && readinessAt <= burstParsed.finishedAt,
        `readiness at ${readinessAt} must fall inside burst ${burstParsed.startedAt}-${burstParsed.finishedAt}`
      )
      const otherEntry = otherResponse[0]
      assert.ok(otherEntry)
      assert.ok(
        burstParsed.startedAt <= otherEntry.startedAt &&
          otherEntry.finishedAt <= burstParsed.finishedAt,
        `other client ${otherEntry.startedAt}-${otherEntry.finishedAt} must overlap burst ${burstParsed.startedAt}-${burstParsed.finishedAt}`
      )
      assert.equal(
        statuses.filter((status) => status === 202).length,
        5,
        `the shared API store must accept exactly five submissions: ${statuses.join(",")}`
      )
      assert.ok(statuses.filter((status) => status === 429).length >= 1)

      const client2Key = createHmac("sha256", CONTACT_RATE_LIMIT_SECRET)
        .update(client2.ip)
        .digest("hex")
      const rows = postgres.psql(
        "select client_key || ':' || hits from app.contact_rate_limit order by client_key"
      )
      const parsedRows = Object.fromEntries(
        rows
          .split("\n")
          .filter(Boolean)
          .map((line) => line.split(":") as [string, string])
      )
      assert.ok(Number(parsedRows[client1Key]) >= 5, `rows=${rows}`)
      assert.ok(Number(parsedRows[client1Key]) <= 6, `rows=${rows}`)
      assert.equal(Number(parsedRows[client2Key]), 1)
      const messagesAfter = Number(postgres.psql("select count(*)::int from app.contact_message"))
      assert.equal(messagesAfter - messagesBefore, 6)
      const dump = postgres.dumpRateLimit()
      assert.equal(dump.includes(client1.ip), false)
      assert.equal(dump.includes(client2.ip), false)
      assert.equal(dump.includes("Example Person"), false)
    } finally {
      await holder?.close()
      await observer?.close()
      client1?.stop()
      client2?.stop()
      await cleanup()
      rmSync(coordDir, { recursive: true, force: true })
    }
  })

  it("promotes another service while slow-stream Nginx workers are shutting down and cleans an injected failure target", async () => {
    const engine = await buildEngine(postgres, { retireTimeoutMs: 400 })
    const { fixture, runtimeBase, store, orchestrator, cleanup } = engine
    let markSlowStarted: (() => void) | undefined
    const slowStarted = new Promise<void>((resolveSlow) => {
      markSlowStarted = resolveSlow
    })
    let releaseSlow: (() => void) | undefined
    const slowRelease = new Promise<void>((resolveSlow) => {
      releaseSlow = resolveSlow
    })
    try {
      const webA = await setupStates(postgres, fixture, runtimeBase, store)
      runtimeBase.slowGate = {
        onStarted: () => markSlowStarted?.(),
        release: slowRelease,
      }
      const slowRequest = requestHttps({ port: fixture.httpsPort, path: "/slow" })
      await slowStarted
      const webPromoted = await orchestrator.promote("web", "sha256:next")
      assert.equal(webPromoted.activeSlot, "b")
      assert.equal(webPromoted.retired, false)
      const apiPromoted = await orchestrator.promote("api", "sha256:next")
      assert.equal(apiPromoted.activeSlot, "b")
      const apiState = await store.readService("api")
      assert.equal(apiState.slots.b.state, "active")
      assert.equal(apiState.slots.a.state, "draining")
      releaseSlow?.()
      const slow = await slowRequest
      assert.equal(slow.status, 200)
      assert.equal(slow.body, "web-a /slow")
      assert.equal(await runtimeBase.isAlive(webA), true)
    } finally {
      releaseSlow?.()
      await cleanup()
    }

    let generationCalls = 0
    const failing = await buildEngine(postgres, {
      retireTimeoutMs: 400,
      hookFactory: () => (stage) => {
        if (stage === "after-generation" && ++generationCalls === 2) {
          throw new Error("injected API failure after reload")
        }
      },
    })
    const failedRuntime = failing.runtimeBase
    let markFailedSlowStarted: (() => void) | undefined
    const failedSlowStarted = new Promise<void>((resolveSlow) => {
      markFailedSlowStarted = resolveSlow
    })
    let releaseFailedSlow: (() => void) | undefined
    const failedSlowRelease = new Promise<void>((resolveSlow) => {
      releaseFailedSlow = resolveSlow
    })
    try {
      await setupStates(postgres, failing.fixture, failedRuntime, failing.store)
      failedRuntime.slowGate = {
        onStarted: () => markFailedSlowStarted?.(),
        release: failedSlowRelease,
      }
      const slowRequest = requestHttps({ port: failing.fixture.httpsPort, path: "/slow" })
      await failedSlowStarted
      await failing.orchestrator.promote("web", "sha256:next")
      await assert.rejects(
        () => failing.orchestrator.promote("api", "sha256:next"),
        expectStage("worker-generation")
      )
      const failedApi = failedRuntime.startCalls.find(
        (entry) => entry.service === "api" && entry.slot === "b"
      )
      assert.ok(failedApi)
      assert.equal(await failedRuntime.isAlive(failedApi), false, "failed target must be cleaned")
      assert.equal(
        failedRuntime.terminateCalls.some((entry) => entry.containerId === failedApi.containerId),
        true
      )
      const apiState = await failing.store.readService("api")
      assert.equal(apiState.slots.a.state, "active")
      assert.equal(apiState.slots.b.state, "retired")
      releaseFailedSlow?.()
      const slow = await slowRequest
      assert.equal(slow.status, 200)
    } finally {
      releaseFailedSlow?.()
      await failing.cleanup()
    }
  })

  it("promotes after an external reload left unregistered shutting-down workers", async () => {
    const engine = await buildEngine(postgres, { retireTimeoutMs: 400 })
    const { fixture, runtimeBase, realController, store, orchestrator, cleanup } = engine
    let markSlowStarted: (() => void) | undefined
    const slowStarted = new Promise<void>((resolveSlow) => {
      markSlowStarted = resolveSlow
    })
    let releaseSlow: (() => void) | undefined
    const slowRelease = new Promise<void>((resolveSlow) => {
      releaseSlow = resolveSlow
    })
    try {
      await setupStates(postgres, fixture, runtimeBase, store)
      runtimeBase.slowGate = {
        onStarted: () => markSlowStarted?.(),
        release: slowRelease,
      }
      const slowRequest = requestHttps({ port: fixture.httpsPort, path: "/slow" })
      await slowStarted
      const external = await realController.reload()
      assert.equal(external.ok, true, external.output)
      await waitFor(
        async () => {
          const current = await realController.workers()
          return current.workerPids.length >= 2 &&
            (current.activeWorkerPids?.length ?? current.workerPids.length) === 1
            ? true
            : undefined
        },
        5_000,
        "external reload leaves one shutting-down and one active worker"
      )
      const promoted = await orchestrator.promote("api", "sha256:next")
      assert.equal(promoted.activeSlot, "b")
      const state = await store.readService("api")
      assert.equal(state.slots.b.state, "active")
      releaseSlow?.()
      const slow = await slowRequest
      assert.equal(slow.status, 200)
    } finally {
      releaseSlow?.()
      await cleanup()
    }
  })

  it("keeps a draining slot alive when a failed rollback reloaded it and the restore reload failed under a slow stream", async () => {
    let reloadCalls = 0
    let reloadBroken = true
    let afterGeneration = 0
    const engine = await buildEngine(postgres, {
      retireTimeoutMs: 400,
      controllerFactory: (real) => ({
        testCandidate: (path, timeoutMs) => real.testCandidate(path, timeoutMs),
        testActive: (timeoutMs) => real.testActive(timeoutMs),
        reload: async () => {
          reloadCalls++
          if (reloadBroken && reloadCalls >= 3) {
            return { ok: false, output: "injected restore reload failure" }
          }
          return real.reload()
        },
        workers: (timeoutMs) => real.workers(timeoutMs),
      }),
      hookFactory: () => (stage) => {
        if (stage === "after-generation" && ++afterGeneration === 2) {
          throw new Error("injected rollback failure after reload")
        }
      },
    })
    const { fixture, runtimeBase, controller, store, orchestrator, cleanup } = engine
    let markSlowStarted: (() => void) | undefined
    const slowStarted = new Promise<void>((resolveSlow) => {
      markSlowStarted = resolveSlow
    })
    let releaseSlow: (() => void) | undefined
    const slowRelease = new Promise<void>((resolveSlow) => {
      releaseSlow = resolveSlow
    })
    try {
      const webA = await setupStates(postgres, fixture, runtimeBase, store)
      runtimeBase.slowGate = {
        onStarted: () => markSlowStarted?.(),
        release: slowRelease,
      }
      const slowRequest = requestHttps({ port: fixture.httpsPort, path: "/slow" })
      await slowStarted
      const promoted = await orchestrator.promote("web", "sha256:next")
      assert.equal(promoted.drainingSlot, "a")
      const beforePids = (await controller.workers()).workerPids
      await assert.rejects(() => orchestrator.rollback("web"), expectStage("worker-generation"))
      const stateAfterFailure = await store.readService("web")
      assert.equal(stateAfterFailure.slots.a.state, "draining")
      assert.ok(
        (stateAfterFailure.slots.a.retiringWorkerPids?.length ?? 0) >= 1,
        "retiring PIDs must be recorded"
      )
      releaseSlow?.()
      const slow = await slowRequest
      assert.equal(slow.status, 200)
      assert.equal(slow.body, "web-a /slow")
      // Wait until workers that predate the failed rollback reload are gone while the worker that
      // loaded slot a remains active.
      await waitFor(
        async () => {
          const current = await controller.workers()
          const active = current.activeWorkerPids ?? current.workerPids
          return current.workerPids.every((pid) => !beforePids.includes(pid)) &&
            active.some((pid) => !beforePids.includes(pid))
            ? true
            : undefined
        },
        5_000,
        "workers from before the failed rollback exit while the new slot-a worker remains"
      )
      const retire = await orchestrator.retire("web")
      assert.equal(retire.retired, false)
      assert.equal(
        runtimeBase.terminateCalls.some((entry) => entry.containerId === webA.containerId),
        false,
        "retire must not signal the slot while a worker loaded by the failed rollback exists"
      )
      const response = await requestHttps({
        port: fixture.httpsPort,
        path: "/",
        headers: { Connection: "close" },
      })
      assert.equal(response.status, 200)
      assert.equal(response.body, "web-a /")
      assert.equal(await runtimeBase.isAlive(webA), true)

      // Once Nginx accepts reloads again, retire() proves the loaded include by itself.
      reloadBroken = false
      const unblocked = await orchestrator.retire("web")
      assert.equal(unblocked.retired, true)
      const after = await requestHttps({ port: fixture.httpsPort, path: "/" })
      assert.equal(after.body, "web-b /")
    } finally {
      releaseSlow?.()
      await cleanup()
    }
  })

  it("refuses a repeated promotion while an orphan target from the failed promotion still holds the slot", async () => {
    let afterGeneration = 0
    let reloadCalls = 0
    const engine = await buildEngine(postgres, {
      retireTimeoutMs: 400,
      controllerFactory: (real) => ({
        testCandidate: (path, timeoutMs) => real.testCandidate(path, timeoutMs),
        testActive: (timeoutMs) => real.testActive(timeoutMs),
        reload: async () => {
          reloadCalls++
          if (reloadCalls === 2) {
            return { ok: false, output: "injected restore reload failure" }
          }
          return real.reload()
        },
        workers: (timeoutMs) => real.workers(timeoutMs),
      }),
      hookFactory: () => (stage) => {
        if (stage === "after-generation" && ++afterGeneration === 1) {
          throw new Error("injected failure after reload")
        }
      },
    })
    const { fixture, runtimeBase, store, orchestrator, cleanup } = engine
    try {
      await setupStates(postgres, fixture, runtimeBase, store)
      await assert.rejects(
        () => orchestrator.promote("api", "sha256:next"),
        expectStage("worker-generation")
      )
      const orphan = runtimeBase.startCalls.find(
        (entry) => entry.service === "api" && entry.slot === "b"
      )
      assert.ok(orphan)
      assert.equal(await runtimeBase.isAlive(orphan), true, "failed target stays alive as orphan")
      const stateBefore = await store.readService("api")
      const startsBefore = runtimeBase.startCalls.length
      await assert.rejects(
        () => orchestrator.promote("api", "sha256:second"),
        (error: unknown) =>
          error instanceof OrchestratorError && error.code === "orphan_slot_container"
      )
      assert.equal(runtimeBase.startCalls.length, startsBefore, "no second target may be started")
      const stateAfter = await store.readService("api")
      assert.deepEqual(stateAfter, stateBefore)
      assert.equal(await runtimeBase.isAlive(orphan), true)
      assert.equal(stateAfter.slots.b.containerId, null)

      const recovered = await orchestrator.recover()
      assert.deepEqual(
        recovered.orphans.map(({ containerId, terminated }) => [containerId, terminated]),
        [[orphan.containerId, true]]
      )
      assert.equal(await runtimeBase.isAlive(orphan), false)
      const promoted = await orchestrator.promote("api", "sha256:second")
      assert.equal(promoted.activeSlot, "b")
    } finally {
      await cleanup()
    }
  })

  it("validates a candidate tree mounted under a portfolio-prefixed path without chained path rewrites", async () => {
    const engine = await buildEngine(postgres, {
      retireTimeoutMs: 400,
      sitesEnabledTopology: true,
      candidateVirtualDir: "/etc/nginx/portfolio-candidate",
      hookFactory: (fixture) => (stage) => {
        if (stage === "before-candidate-test") {
          writeFileSync(join(fixture.candidateDir, "upstreams.conf"), "broken candidate;\n")
        }
      },
    })
    const { fixture, runtimeBase, store, orchestrator, cleanup } = engine
    try {
      await setupStates(postgres, fixture, runtimeBase, store)
      const upstreamsPath = join(fixture.portfolioDir, "upstreams.conf")
      const before = readFileSync(upstreamsPath)
      await assert.rejects(
        () => orchestrator.promote("web", "sha256:next"),
        expectStage("candidate-validation")
      )
      assert.deepEqual(readFileSync(upstreamsPath), before)
      const state = await store.readService("web")
      assert.equal(state.slots.a.state, "active")
      assert.equal(state.slots.b.state, "retired")
      assert.equal(readdirSync(fixture.candidateDir).length, 0)
    } finally {
      await cleanup()
    }
  })

  it("refuses retire without SIGTERM and keeps serving 200 when a rollback process dies after the include rename or after the reload", async () => {
    for (const killAt of ["after-rename", "after-reload"] as const) {
      const engine = await buildEngine(postgres, { retireTimeoutMs: 300 })
      const { fixture, runtimeBase, controller, store, orchestrator, cleanup } = engine
      let markSlowStarted: (() => void) | undefined
      const slowStarted = new Promise<void>((resolveSlow) => {
        markSlowStarted = resolveSlow
      })
      let releaseSlow: (() => void) | undefined
      const slowRelease = new Promise<void>((resolveSlow) => {
        releaseSlow = resolveSlow
      })
      const scriptDirectory = mkdtempSync(join(tmpdir(), "portfolio-p3o-crash-"))
      let child: ReturnType<typeof spawn> | undefined
      try {
        const webA = await setupStates(postgres, fixture, runtimeBase, store)
        runtimeBase.slowGate = {
          onStarted: () => markSlowStarted?.(),
          release: slowRelease,
        }
        const slowRequest = requestHttps({ port: fixture.httpsPort, path: "/slow" })
        await slowStarted
        const promoted = await orchestrator.promote("web", "sha256:next")
        assert.equal(promoted.activeSlot, "b")
        assert.equal(promoted.drainingSlot, "a")
        releaseSlow?.()
        assert.equal((await slowRequest).status, 200)
        const beforeRollback = await controller.workers()
        const script = join(scriptDirectory, "crash-rollback.mts")
        const nginxUrl = pathToFileURL(join(import.meta.dirname, "../../nginx.mts")).href
        const stateUrl = pathToFileURL(join(import.meta.dirname, "../../state.mts")).href
        const runtimeUrl = pathToFileURL(join(import.meta.dirname, "../../runtime.mts")).href
        writeFileSync(
          script,
          `import { NginxEdgeOrchestrator } from ${JSON.stringify(nginxUrl)}
import { StateStore } from ${JSON.stringify(stateUrl)}
import { DockerNginxController } from ${JSON.stringify(runtimeUrl)}
const config = JSON.parse(process.argv[2])
const store = new StateStore({ directory: config.stateDirectory })
const controller = new DockerNginxController({
  context: config.context,
  container: config.container,
})
const runtime = {
  start: async () => { throw new Error("unexpected start") },
  waitReady: async () => true,
  isAlive: async () => true,
  liveInSlot: async () => [],
  terminate: async () => { throw new Error("unexpected terminate") },
}
const orchestrator = new NginxEdgeOrchestrator({
  store,
  controller,
  runtime,
  paths: config.paths,
  pollIntervalMs: 50,
  timing: {
    startupTimeoutMs: 5000,
    reloadTimeoutMs: 5000,
    generationTimeoutMs: 5000,
    retireTimeoutMs: 1000,
    alertAfterMs: 1000,
    terminationTimeoutMs: 10000,
  },
  hook: async (stage) => {
    if (stage === config.killAt) process.kill(process.pid, "SIGKILL")
  },
})
await orchestrator.rollback("web")
`
        )
        child = spawn(
          process.execPath,
          [
            script,
            JSON.stringify({
              stateDirectory: store.directory,
              context: dockerContext(),
              container: fixture.container,
              paths: {
                portfolioDir: fixture.portfolioDir,
                portfolioVirtualDir: "/etc/nginx/portfolio",
                activeIncludeName: "upstreams.conf",
                mainConfigPath: fixture.mainConfigPath,
                candidateDir: fixture.candidateDir,
                candidateVirtualDir: fixture.candidateVirtualDir,
              },
              killAt,
            }),
          ],
          { stdio: ["ignore", "ignore", "pipe"] }
        )
        let stderr = ""
        child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
        const [code, signal] = await once(child, "close")
        assert.equal(code, null, stderr)
        assert.equal(signal, "SIGKILL")
        assert.equal(existsSync(join(store.directory, ".deploy.lock")), true)
        if (killAt === "after-reload") {
          await waitFor(
            async () => {
              const current = await controller.workers()
              const active = current.activeWorkerPids ?? current.workerPids
              return active.some((pid) => !beforeRollback.workerPids.includes(pid))
                ? true
                : undefined
            },
            5_000,
            "rollback reload workers are serving slot a"
          )
        }
        await assert.rejects(
          () => orchestrator.retire("web"),
          (error: unknown) => error instanceof OrchestratorError && error.code === "state_corrupt"
        )
        assert.equal(
          runtimeBase.terminateCalls.some((entry) => entry.containerId === webA.containerId),
          false,
          "retire must never signal the slot the include points to"
        )
        const response = await requestHttps({
          port: fixture.httpsPort,
          path: "/",
          headers: { Connection: "close" },
        })
        assert.equal(response.status, 200)
        assert.equal(await runtimeBase.isAlive(webA), true)

        const recovered = await orchestrator.recover()
        assert.deepEqual(recovered, {
          includeRestored: false,
          adopted: [webA],
          orphans: [],
          unavailable: [],
          alert: false,
        })
        const routed = await requestHttps({ port: fixture.httpsPort, path: "/" })
        assert.equal(routed.body, "web-a /", "the interrupted rollback is completed")
        const webB = runtimeBase.startCalls.find(
          (entry) => entry.service === "web" && entry.slot === "b"
        )
        assert.ok(webB)
        assert.equal(await runtimeBase.isAlive(webB), true, "recover() leaves it to retire()")
        assert.equal((await orchestrator.retire("web")).retired, true)
        const next = await orchestrator.promote("web", "sha256:after-crash")
        assert.equal(next.activeSlot, "b")
        assert.equal(next.retired, true)
      } finally {
        if (child && child.exitCode === null) child.kill("SIGKILL")
        releaseSlow?.()
        await cleanup()
        rmSync(scriptDirectory, { recursive: true, force: true })
      }
    }
  })

  for (const mode of ["promotion", "rollback"] as const) {
    it(`${mode}: never signals a slot loaded by a SIGHUP applied after its deadline while the restore one was pending`, async () => {
      // The master blocks opening a FIFO right after it read the include, as a slow configuration
      // would, until the test lets it go on.
      const lateCall = mode === "promotion" ? 1 : 2
      let reloads = 0
      const gate = { directory: "", container: "" }
      const gatePath = (name: string) => join(gate.directory, name)
      const blockNextCycle = (name: string) => {
        assert.equal(spawnSync("mkfifo", [gatePath(name)]).status, 0)
        linkSync(gatePath(name), gatePath("gate.next"))
        renameSync(gatePath("gate.next"), gatePath("gate.conf"))
      }
      const unblockLaterCycles = () => {
        writeFileSync(gatePath("gate.next"), "")
        renameSync(gatePath("gate.next"), gatePath("gate.conf"))
      }
      const finishCycle = (name: string) =>
        closeSync(openSync(gatePath(name), constants.O_WRONLY | constants.O_NONBLOCK))
      const sendLateReload = async (real: NginxController) => {
        blockNextCycle("first.fifo")
        docker(["exec", gate.container, "sh", "-c", "kill -HUP $(cat /tmp/nginx.pid)"])
        await waitFor(
          async () => ((await real.workers()).masterIdle ? undefined : true),
          5_000,
          "master reading the switched include"
        )
        await sleep(200)
        unblockLaterCycles()
      }
      const alerts: unknown[] = []
      const engine = await buildEngine(postgres, {
        retireTimeoutMs: 1_000,
        timingOverrides: { reloadTimeoutMs: 3_000, generationTimeoutMs: 200 },
        onAlert: (alert) => alerts.push(alert),
        controllerFactory: (real) => ({
          testCandidate: (path, timeoutMs) => real.testCandidate(path, timeoutMs),
          testActive: (timeoutMs) => real.testActive(timeoutMs),
          reload: async (timeoutMs) => {
            if (++reloads !== lateCall) return real.reload(timeoutMs)
            await sendLateReload(real)
            return { ok: true, output: "SIGHUP sent" }
          },
          workers: (timeoutMs) => real.workers(timeoutMs),
        }),
      })
      const { fixture, runtimeBase, realController, store, orchestrator, cleanup } = engine
      gate.directory = fixture.portfolioDir
      gate.container = fixture.container
      writeFileSync(join(fixture.portfolioDir, "gate.conf"), "")
      writeFileSync(
        fixture.otherSitePath,
        `${readFileSync(fixture.otherSitePath, "utf8")}include /etc/nginx/portfolio/gate.conf;\n`
      )
      const drainingStream = Promise.withResolvers<undefined>()
      const lateStreams = Promise.withResolvers<undefined>()
      let traffic: ReturnType<typeof startContinuousTraffic> | undefined
      try {
        const webA = await setupStates(postgres, fixture, runtimeBase, store)
        traffic = startContinuousTraffic(fixture.httpsPort)
        // A normal generation with real Nginx takes longer than 200 ms to observe.
        const patient = new NginxEdgeOrchestrator({
          ...engine.orchestratorOptions,
          timing: { ...engine.orchestratorOptions.timing, generationTimeoutMs: 5_000 },
        })
        let draining: Promise<{ status: number; body: string }> | undefined
        if (mode === "rollback") {
          const started = Promise.withResolvers<undefined>()
          runtimeBase.slowGate = {
            onStarted: () => started.resolve(undefined),
            release: drainingStream.promise,
          }
          draining = requestHttps({ port: fixture.httpsPort, path: "/slow" })
          await started.promise
          const promoted = await patient.promote("web", "sha256:next")
          assert.equal(promoted.drainingSlot, "a")
        }
        const earlier = (await realController.workers()).workerPids
        const target = mode === "promotion" ? "b" : "a"
        const operation =
          mode === "promotion"
            ? orchestrator.promote("web", "sha256:next")
            : orchestrator.rollback("web")
        const rejected = assert.rejects(operation, expectStage("worker-generation"))
        await waitFor(() => (reloads > lateCall ? true : undefined), 20_000, "restore reload")
        assert.equal((await realController.workers()).masterIdle, false, "both SIGHUPs unapplied")

        // The late generation comes into force while the restore reload is still being read.
        blockNextCycle("second.fifo")
        finishCycle("first.fifo")
        // The previous workers still accept connections for a moment after the new ones appear.
        await waitFor(
          async () => {
            const { activeWorkerPids = [] } = await realController.workers()
            return activeWorkerPids.length > 0 &&
              !activeWorkerPids.some((pid) => earlier.includes(pid))
              ? true
              : undefined
          },
          5_000,
          "only the late generation in force"
        )
        runtimeBase.slowGate = { onStarted: () => undefined, release: lateStreams.promise }
        const slow = Array.from({ length: 8 }, () =>
          requestHttps({ port: fixture.httpsPort, path: "/slow" })
        )
        await sleep(800)
        unblockLaterCycles()
        finishCycle("second.fifo")
        await rejected
        const slot = mode === "promotion" ? runtimeBase.startCalls.at(-1) : webA
        assert.ok(slot)
        assert.equal(slot.slot, target)
        if (mode === "rollback") {
          // Only the workers of the late generation still use the slot.
          drainingStream.resolve(undefined)
          assert.equal((await draining)?.status, 200)
          await waitFor(
            async () =>
              (await realController.workers()).workerPids.some((pid) => earlier.includes(pid))
                ? undefined
                : true,
            10_000,
            "workers from before the rollback gone"
          )
          assert.equal((await patient.retire("web")).retired, false)
        }
        assert.equal(
          runtimeBase.terminateCalls.length,
          0,
          "no SIGTERM while a worker uses the slot"
        )
        assert.equal(await runtimeBase.isAlive(slot), true)

        lateStreams.resolve(undefined)
        const finished = await Promise.all(slow)
        assert.deepEqual(
          finished.map((entry) => [entry.status, entry.body]),
          finished.map(() => [200, `web-${target} /slow`]),
          "the late generation must have served the slot"
        )
        if (mode === "promotion") {
          assert.match(JSON.stringify(alerts), new RegExp(slot.containerId))
          const recovered = await patient.recover()
          assert.equal(recovered.orphans[0]?.terminated, true)
        } else {
          await waitFor(
            async () => ((await patient.retire("web")).retired ? true : undefined),
            20_000,
            "retirement after the streams"
          )
        }
        assert.deepEqual(
          runtimeBase.terminateCalls.map((entry) => entry.containerId),
          [slot.containerId]
        )
        const next = await patient.promote("web", "sha256:after")
        assert.equal(next.activeSlot, target)
        await traffic.stop()
        assert.deepEqual(traffic.errors.slice(0, 8), [], "traffic must stay at 200")
      } finally {
        drainingStream.resolve(undefined)
        lateStreams.resolve(undefined)
        await traffic?.stop()
        await cleanup()
      }
    })
  }

  it("does not signal the failed new target while an Nginx worker serving a slow stream on it still lives", async () => {
    let failWebSave = false
    let markSlowStarted: (() => void) | undefined
    const slowStarted = new Promise<void>((resolveSlow) => {
      markSlowStarted = resolveSlow
    })
    let releaseSlow: (() => void) | undefined
    const slowRelease = new Promise<void>((resolveSlow) => {
      releaseSlow = resolveSlow
    })
    let slowPromise: Promise<{ status: number; body: string }> | undefined
    let slowSettled = false
    const runtimeHolder: { runtime?: EdgeFixtureRuntime } = {}
    const engine = await buildEngine(postgres, {
      retireTimeoutMs: 4_000,
      storeBeforeWrite: (path) => {
        if (failWebSave && path.endsWith("web-state.json")) throw new Error("ENOSPC")
      },
      hookFactory: (fixture) => async (stage) => {
        if (stage !== "after-generation") return
        failWebSave = true
        if (!runtimeHolder.runtime) throw new Error("runtime fixture is not ready")
        runtimeHolder.runtime.slowGate = {
          onStarted: () => markSlowStarted?.(),
          release: slowRelease,
        }
        const routeDeadline = Date.now() + 8_000
        for (;;) {
          const probe = await requestHttps({
            port: fixture.httpsPort,
            path: "/",
            headers: { Connection: "close" },
          })
          if (probe.status === 200 && probe.body.startsWith("web-b ")) break
          if (Date.now() >= routeDeadline) {
            throw new Error(`new connections did not reach web-b: ${probe.status} ${probe.body}`)
          }
          await sleep(50)
        }
        slowPromise = requestHttps({ port: fixture.httpsPort, path: "/slow" })
        void slowPromise.then(() => {
          slowSettled = true
        })
        await slowStarted
      },
    })
    runtimeHolder.runtime = engine.runtimeBase
    const { fixture, runtimeBase, orchestrator, cleanup } = engine
    try {
      await setupStates(postgres, fixture, runtimeBase, engine.store)
      const promotePromise = orchestrator.promote("web", "sha256:next")
      const upstreamsPath = join(fixture.portfolioDir, "upstreams.conf")
      await waitFor(
        () => {
          const content = readFileSync(upstreamsPath, "utf8")
          return /upstream portfolio_web \{\n\s*server unix:\/run\/portfolio\/web\/a\.sock;/.test(
            content
          )
            ? true
            : undefined
        },
        10_000,
        "failed promotion restores include to web slot a"
      )
      await sleep(150)
      const webB = runtimeBase.startCalls.find(
        (entry) => entry.service === "web" && entry.slot === "b"
      )
      assert.ok(webB)
      assert.equal(slowSettled, false, "the slow stream to the failed target is still pending")
      assert.equal(await runtimeBase.isAlive(webB), true, "the failed target must stay alive")
      assert.equal(
        runtimeBase.terminateCalls.some((entry) => entry.containerId === webB.containerId),
        false,
        "no SIGTERM while a worker that loaded the target still lives"
      )
      releaseSlow?.()
      await assert.rejects(promotePromise, expectStage("state-save"))
      const slow = await slowPromise
      assert.ok(slow)
      assert.equal(slow.status, 200)
      assert.equal(slow.body, "web-b /slow")
      assert.equal(
        runtimeBase.terminateCalls.some((entry) => entry.containerId === webB.containerId),
        true,
        "the failed target is cleaned only after those worker PIDs are gone"
      )
    } finally {
      releaseSlow?.()
      await cleanup()
    }
  })
})
