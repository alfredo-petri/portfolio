import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { describe, it, type TestContext } from "node:test"

import type { EdgeSlotInstance } from "../../nginx.mts"
import { DockerEdgeSlotRuntime, DockerWorkerRuntime } from "../../runtime.mts"
import { StateStore, renderUpstreams, type EdgeService, type Slot } from "../../state.mts"
import {
  EdgeFixtureRuntime,
  containerUser,
  docker,
  dockerContext,
  requestHttps,
  startNginxFixture,
  uniqueName,
  waitFor,
  type DisposablePostgres,
  type NginxFixture,
} from "../helpers/deploy-env.mts"
import {
  SLOT_SECRET,
  slotRunSpec,
  type EdgeOperatorOutcome,
  type EdgeOperatorRequest,
} from "../helpers/edge-operator.mts"

import { edgeRuntimeContract, workerRuntimeContract } from "../helpers/edge-runtime-contract.mts"
import { workerSpec, type WorkerOperatorRequest } from "../helpers/worker-operator.mts"

const SERVICES = ["web", "api", "rum"] as const
const OPERATION_DEADLINE_MS = 120_000

const lossOf = (
  samples: readonly { readonly at: number; readonly got: string }[]
): string | undefined => {
  let since: number | undefined
  for (const { at, got } of [...samples].sort((left, right) => left.at - right.at)) {
    if (got.startsWith("web-")) since ??= at
    else if (since !== undefined && at - since > 150) return got
    else since = undefined
  }
  return undefined
}

// Real Nginx, real slot containers and one new process per operation.
const drill = async (t: TestContext, options: { readonly unlabelled?: true } = {}) => {
  const context = dockerContext()
  const environmentId = uniqueName("env")
  const nginx = await startNginxFixture(undefined)
  const stateDirectory = mkdtempSync(join(tmpdir(), "portfolio-p3o-recovery-"))
  const store = new StateStore({ directory: stateDirectory })
  t.after(async () => {
    const left = docker(
      ["ps", "-aq", "--filter", `label=io.portfolio.p3o.environment=${environmentId}`],
      { allowFailure: true }
    )
    for (const id of left.stdout.split(/\s+/).filter(Boolean)) {
      docker(["rm", "-f", "-v", id], { allowFailure: true })
    }
    await nginx.stop()
    rmSync(stateDirectory, { recursive: true, force: true })
  })
  // The initial containers come from a runtime that is never used again. Without labels they stand
  // for containers that the orchestrator did not create.
  const spec = slotRunSpec(nginx.runDir, containerUser())
  const installer = new DockerEdgeSlotRuntime({ context, environmentId, runSpec: spec })
  const installUnlabelled = (service: EdgeService): EdgeSlotInstance => {
    const input = { service, slot: "a" as const, digest: "sha256:previous", generation: 3 }
    const { image, command = [], env = {} } = spec(input)
    const containerId = uniqueName(`unlabelled-${service}`)
    docker([
      ...["run", "-d", "--name", containerId, "--network", "none", "--user", containerUser()],
      ...["-v", `${nginx.runDir}:/run/portfolio`, "--entrypoint", "node"],
      ...Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
      ...[image, ...command],
    ])
    t.after(() => docker(["rm", "-f", "-v", containerId], { allowFailure: true }))
    return { ...input, containerId }
  }
  for (const service of SERVICES) {
    const instance = options.unlabelled
      ? installUnlabelled(service)
      : await installer.start({ service, slot: "a", digest: "sha256:previous", generation: 3 })
    assert.equal(await installer.waitReady(instance, 15_000), true)
    await store.ensureService(service, {
      activeSlot: "a",
      activeDigest: "sha256:previous",
      activeContainerId: instance.containerId,
      generation: 3,
    })
  }
  const includePath = join(nginx.portfolioDir, "upstreams.conf")
  writeFileSync(
    includePath,
    renderUpstreams({
      web: await store.readService("web"),
      api: await store.readService("api"),
      rum: await store.readService("rum"),
    })
  )
  const operate = async (
    request: Pick<
      EdgeOperatorRequest,
      "operation" | "service" | "digest" | "killAt" | "failAt" | "failReloads" | "stopAt"
    >,
    // `mayEnd`: the operation may end before it reaches killAt.
    options: { readonly path?: string; readonly mayEnd?: true } = {}
  ): Promise<EdgeOperatorOutcome> => {
    const child = spawn(
      process.execPath,
      [
        join(import.meta.dirname, "../helpers/edge-operator.mts"),
        JSON.stringify({
          ...request,
          context,
          environmentId,
          nginxContainer: nginx.container,
          stateDirectory,
          runDir: nginx.runDir,
          user: containerUser(),
          paths: {
            portfolioDir: nginx.portfolioDir,
            portfolioVirtualDir: "/etc/nginx/portfolio",
            activeIncludeName: "upstreams.conf",
            mainConfigPath: nginx.mainConfigPath,
            candidateDir: nginx.candidateDir,
            candidateVirtualDir: nginx.candidateVirtualDir,
          },
        } satisfies EdgeOperatorRequest),
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          ...(options.path ? { PATH: `${options.path}${delimiter}${process.env.PATH ?? ""}` } : {}),
        },
      }
    )
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    // No operation takes this long, not even with every slot failing its probes.
    let hung = false
    const deadline = setTimeout(() => {
      hung = true
      child.kill("SIGKILL")
    }, OPERATION_DEADLINE_MS)
    const signal = await new Promise((resolve) =>
      child.once("close", (_code, killed) => resolve(killed))
    )
    clearTimeout(deadline)
    assert.equal(hung, false, `${JSON.stringify(request)} hung: ${stderr}`)
    assert.equal(stdout.includes(SLOT_SECRET) || stderr.includes(SLOT_SECRET), false)
    if (request.killAt && !(options.mayEnd && signal === null)) {
      assert.equal(signal, "SIGKILL", stderr || stdout)
      return { logs: [], alerts: [] }
    }
    assert.equal(signal, null, stderr)
    return JSON.parse(stdout) as EdgeOperatorOutcome
  }
  const containers = (service: EdgeService): { name: string; state: string }[] =>
    docker([
      "ps",
      "-a",
      "--format",
      "{{.Names}}|{{.State}}",
      "--filter",
      `label=io.portfolio.p3o.environment=${environmentId}`,
      "--filter",
      `label=io.portfolio.p3o.service=${service}`,
    ])
      .stdout.split("\n")
      .filter(Boolean)
      .map((line) => {
        const [name = "", state = ""] = line.split("|")
        return { name, state }
      })
  const flag = (service: EdgeService, slot: Slot, name: string) =>
    join(nginx.runDir, `${service}-${slot}.${name}`)
  // Measures the web route without pause from before the action until after it, and fails if it ever
  // goes from answering to not answering. It answers once every request of 150 ms did: while a route
  // comes back, the workers of both Nginx generations accept connections for a moment.
  const guarded = async <T,>(action: () => Promise<T>): Promise<T> => {
    const samples: { readonly at: number; readonly got: string }[] = []
    let sampling = true
    const samplers = Array.from({ length: 3 }, async () => {
      while (sampling) {
        const at = performance.now()
        const got = await requestHttps({
          port: nginx.httpsPort,
          path: "/",
          timeoutMs: 1_000,
        }).then(
          ({ status, body }) => (status === 200 ? body : `status ${status}`),
          (error: unknown) => `failed: ${String(error)}`
        )
        samples.push({ at, got })
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    })
    try {
      await new Promise((resolve) => setTimeout(resolve, 200))
      const result = await action()
      await new Promise((resolve) => setTimeout(resolve, 400))
      return result
    } finally {
      sampling = false
      await Promise.all(samplers)
      assert.equal(lossOf(samples), undefined, "the route stopped answering")
    }
  }
  return {
    store,
    guarded,
    operate,
    containers,
    includePath,
    recordedId: async (service: EdgeService, slot: Slot) => {
      const id = (await store.readService(service)).slots[slot].containerId
      assert.ok(id)
      return id
    },
    crash: (id: string) => docker(["kill", "--signal", "SIGKILL", id]),
    stop: (id: string) => docker(["stop", id]),
    pause: (id: string) => docker(["pause", id]),
    // Exits again right after every start, under a restart policy.
    crashLoop: async (service: EdgeService, slot: Slot, id: string) => {
      docker(["update", "--restart", "always", id])
      writeFileSync(flag(service, slot, "crash"), "")
      await waitFor(
        () =>
          Number(docker(["inspect", "--format", "{{.RestartCount}}", id]).stdout) > 1
            ? true
            : undefined,
        20_000,
        "restart loop"
      )
    },
    setUnready: (service: EdgeService, slot: Slot) =>
      writeFileSync(flag(service, slot, "unready"), ""),
    // Later containers of the slot behave normally again.
    setReady: (service: EdgeService, slot: Slot) => {
      for (const name of ["unready", "crash"]) rmSync(flag(service, slot, name), { force: true })
    },
    route: async () => {
      const response = await requestHttps({ port: nginx.httpsPort, path: "/" })
      return response.status === 200 ? response.body : `status ${response.status}`
    },
    // The end every drill must reach: a new version serves and nothing else is left behind.
    finish: async (service: EdgeService, digest: string) => {
      const promoted = await operate({ operation: "promote", service, digest })
      assert.equal(promoted.result?.["retired"], true, JSON.stringify(promoted))
      const state = await store.readService(service)
      const active = state.slots.a.state === "active" ? state.slots.a : state.slots.b
      assert.equal(active.digest, digest)
      assert.deepEqual(
        containers(service).map(({ name, state: status }) => [name, status]),
        [[active.containerId, "running"]],
        "only the active container may remain"
      )
      if (service === "web") {
        const response = await requestHttps({ port: nginx.httpsPort, path: "/" })
        assert.equal(response.body, `web-${active.slot} ${digest}`)
      }
    },
  }
}

// Real worker containers and one new process per promotion.
const workerDrill = async (t: TestContext) => {
  const context = dockerContext()
  const environmentId = uniqueName("env")
  const stateDirectory = mkdtempSync(join(tmpdir(), "portfolio-p3o-worker-"))
  const installer = new DockerWorkerRuntime({ context, environmentId, runSpec: workerSpec })
  const filter = ["--filter", `label=io.portfolio.p3o.environment=${environmentId}`]
  const left = () =>
    docker(["ps", "-a", "--format", "{{.Names}}|{{.State}}", ...filter])
      .stdout.split("\n")
      .filter(Boolean)
  t.after(() => {
    for (const entry of left()) docker(["rm", "-f", "-v", entry.split("|")[0] ?? ""])
    rmSync(stateDirectory, { recursive: true, force: true })
  })
  const first = await installer.start({ slot: "a", digest: "sha256:0", generation: 1 })
  const store = new StateStore({ directory: stateDirectory })
  await store.ensureService("worker", {
    activeSlot: "a",
    activeDigest: "sha256:0",
    activeContainerId: first.containerId,
    generation: 1,
  })
  const promote = async (
    digest: string,
    options: { killAt?: "removal"; stopNewAfterSignal?: true; path?: string } = {}
  ) => {
    const request: WorkerOperatorRequest = {
      digest,
      context,
      environmentId,
      stateDirectory,
      ...(options.killAt ? { killAt: options.killAt } : {}),
      ...(options.stopNewAfterSignal ? { stopNewAfterSignal: true } : {}),
    }
    const child = spawn(
      process.execPath,
      [join(import.meta.dirname, "../helpers/worker-operator.mts"), JSON.stringify(request)],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          PATH: [options.path, process.env.PATH].filter(Boolean).join(delimiter),
        },
      }
    )
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    const exit = await new Promise((resolve) =>
      child.once("close", (code, signal) => resolve(signal ?? code))
    )
    return { exit, stdout, stderr }
  }
  return { store, left, promote }
}

// A Docker CLI that answers everything except the commands with the given fragment.
const failingDocker = (t: TestContext, fragment: string): string =>
  shimmedDocker(
    t,
    () =>
      `case "$*" in *'${fragment}'*) echo "Error response from daemon: injected" >&2; exit 1;; esac`
  )

// A Docker CLI that runs the given shell commands before the real one, which `real` names.
const shimmedDocker = (
  t: TestContext,
  before: (real: string, directory: string) => string
): string => {
  const directory = mkdtempSync(join(tmpdir(), "portfolio-p3o-shim-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const real = (process.env.PATH ?? "")
    .split(delimiter)
    .map((entry) => join(entry, "docker"))
    .find((path) => existsSync(path))
  assert.ok(real)
  writeFileSync(
    join(directory, "docker"),
    `#!/bin/sh\n${before(real, directory)}\nexec ${real} "$@"\n`,
    { mode: 0o755 }
  )
  return directory
}

// The client of a `docker run` whose operation dies first, and whose container only appears while
// the next operation starts its own.
const outlivingRun = (t: TestContext) => {
  const shared = mkdtempSync(join(tmpdir(), "portfolio-p3o-outliving-"))
  t.after(() => rmSync(shared, { recursive: true, force: true }))
  // Like a client that had already read its env-file, it does not depend on the original.
  const first = shimmedDocker(
    t,
    (real) => `if [ "$3" = run ]; then
  previous=
  for argument in "$@"; do
    if [ "$previous" = --env-file ]; then cp "$argument" ${shared}/env; argument=${shared}/env; fi
    set -- "$@" "$argument"; shift
    previous=$argument
  done
  kill -9 $PPID
  exec >/dev/null 2>&1
  while [ ! -e ${shared}/go ]; do sleep 0.05; done
  ${real} "$@"
  : > ${shared}/created
  exit
fi`
  )
  const second = shimmedDocker(
    t,
    (real) => `if [ "$3" = run ]; then
  ${real} "$@" || exit
  : > ${shared}/go
  while [ ! -e ${shared}/created ]; do sleep 0.05; done
  exit
fi`
  )
  return { first, second }
}

const failingRemovals = (t: TestContext): string => failingDocker(t, " rm ")

const retired = (outcome: EdgeOperatorOutcome) =>
  assert.equal(outcome.result?.["retired"], true, JSON.stringify(outcome))

// An interrupted rollback of web: b is recorded as active and stopped, traffic already points to a.
const interruptedRollback = async (d: Awaited<ReturnType<typeof drill>>) => {
  await d.operate({ operation: "promote", service: "web", killAt: "before-wait-workers" })
  const [a, b] = [await d.recordedId("web", "a"), await d.recordedId("web", "b")]
  await d.operate({ operation: "rollback", service: "web", killAt: "after-rename" })
  d.crash(b)
  return { a, b }
}

// What is on the air is not what the state says, or not what the include says: a switch that failed
// after its reload and could not be undone, or one that was killed before saving the state.
describe("recovery never takes a ready slot off the air", { timeout: 900_000 }, () => {
  for (const operation of ["promote", "rollback"] as const) {
    const [onAir, broken] = operation === "promote" ? (["b", "a"] as const) : (["a", "b"] as const)
    const prepare = async (t: TestContext) => {
      const d = await drill(t)
      if (operation === "rollback") {
        await d.operate({ operation: "promote", service: "web", killAt: "before-wait-workers" })
      }
      return { d, recorded: await d.recordedId("web", broken) }
    }

    it(`${operation}: keeps the target that a failed switch left on the air when the recorded slot stops`, async (t) => {
      const { d, recorded } = await prepare(t)
      const failed = await d.operate({
        operation,
        service: "web",
        failAt: "after-generation",
        failReloads: [2],
      })
      assert.equal(failed.error?.details["stage"], "worker-generation")
      assert.match(JSON.stringify(failed.alerts), /failed-target-left-running/)
      assert.match(await d.route(), new RegExp(`^web-${onAir} `))
      d.crash(recorded)
      await d.guarded(() => d.operate({ operation: "retire", service: "web" }))
      const recovered = await d.guarded(() => d.operate({ operation: "recover", service: "web" }))
      assert.deepEqual(recovered.result?.["unavailable"], [], JSON.stringify(recovered))
      assert.match(await d.route(), new RegExp(`^web-${onAir} `))
      await d.guarded(async () => {
        retired(await d.operate({ operation: "retire", service: "web" }))
        await d.finish("web", "sha256:after")
      })
    })

    for (const health of ["restarting", "paused", "unready"] as const) {
      it(`${operation}: keeps the target of an interrupted switch when the recorded slot is ${health}`, async (t) => {
        const { d, recorded } = await prepare(t)
        if (health === "restarting") await d.crashLoop("web", broken, recorded)
        else if (health === "paused") d.pause(recorded)
        else d.setUnready("web", broken)
        await d.operate({ operation, service: "web", killAt: "after-generation" })
        assert.match(await d.route(), new RegExp(`^web-${onAir} `))
        const recovered = await d.guarded(() => d.operate({ operation: "recover", service: "web" }))
        assert.deepEqual(recovered.result?.["unavailable"], [], JSON.stringify(recovered))
        await d.guarded(async () => {
          retired(await d.operate({ operation: "retire", service: "web" }))
          d.setReady("web", broken)
          await d.finish("web", "sha256:after")
        })
      })
    }
  }
})

describe("recovery in new processes with real slot containers", { timeout: 600_000 }, () => {
  it("adopts the ready slot of an interrupted rollback whose active container stopped", async (t) => {
    const d = await drill(t)
    const { a } = await interruptedRollback(d)
    const crashed = await d.recordedId("web", "b")
    const recovered = await d.operate({ operation: "recover", service: "web" })
    assert.equal(recovered.error, undefined, JSON.stringify(recovered))
    const removed = recovered.logs.find((entry) => entry["container_id"] === crashed)
    assert.equal(removed?.["event"], "deploy.nginx.container-removed")
    assert.match(String(removed?.["diagnostic"]), /exited.*slot started with \[redacted\]/s)
    assert.equal(await d.route(), "web-a sha256:previous")
    assert.equal((await d.store.readService("web")).slots.a.state, "active")
    assert.deepEqual(d.containers("web"), [{ name: a, state: "running" }])
    retired(await d.operate({ operation: "retire", service: "web" }))
    await d.finish("web", "sha256:after")
  })

  it("adopts, and later removes, an initial container that carries no label", async (t) => {
    const d = await drill(t, { unlabelled: true })
    const { a } = await interruptedRollback(d)
    const recovered = await d.operate({ operation: "recover", service: "web" })
    assert.equal(recovered.error, undefined, JSON.stringify(recovered))
    assert.equal(await d.route(), "web-a sha256:previous")
    await d.finish("web", "sha256:after")
    assert.notEqual(docker(["inspect", a], { allowFailure: true }).status, 0)
  })

  it("adopts the target of an interrupted promotion from its labels when the active container stopped", async (t) => {
    const d = await drill(t)
    await d.operate({
      operation: "promote",
      service: "web",
      digest: "sha256:new",
      killAt: "after-reload",
    })
    d.crash(await d.recordedId("web", "a"))
    const recovered = await d.operate({ operation: "recover", service: "web" })
    assert.equal(recovered.error, undefined, JSON.stringify(recovered))
    assert.equal(await d.route(), "web-b sha256:new")
    const { b } = (await d.store.readService("web")).slots
    assert.deepEqual([b.state, b.digest, b.generation], ["active", "sha256:new", 4])
    await d.finish("web", "sha256:after")
  })

  it("refuses an unready slot, or one that Docker cannot probe, and a new version is the way out", async (t) => {
    const d = await drill(t)
    const { a } = await interruptedRollback(d)
    const before = JSON.stringify(await d.store.readService("web"))

    // Docker answers inspections but fails to run anything inside the container.
    const unobserved = await d.operate(
      { operation: "recover", service: "web" },
      { path: failingDocker(t, ` exec ${a} `) }
    )
    assert.equal(unobserved.error?.code, "slot_observation_failed", JSON.stringify(unobserved))
    assert.equal(unobserved.error.details["containerId"], a)

    d.setUnready("web", "a")
    const refused = await d.operate({ operation: "recover", service: "web" })
    assert.equal(refused.error?.code, "recovery_slot_not_ready", JSON.stringify(refused))
    assert.equal(refused.error.details["containerId"], a)
    assert.match(refused.error.message, /slot started with \[redacted\]/)
    assert.equal(JSON.stringify(await d.store.readService("web")), before)
    assert.ok(d.containers("web").some(({ name, state }) => name === a && state === "running"))

    d.stop(a)
    d.setReady("web", "a")
    const recovered = await d.operate({ operation: "recover", service: "web" })
    assert.deepEqual(
      (recovered.result?.["unavailable"] as { service: string }[]).map(({ service }) => service),
      ["web"]
    )
    assert.deepEqual(
      recovered.alerts.map(({ kind, service }) => [kind, service]),
      [["service-unavailable", "web"]]
    )
    retired(await d.operate({ operation: "retire", service: "web" }))
    await d.finish("web", "sha256:fix")
  })

  it("keeps the previous version when the new one stops before retirement, and rollback() restores it", async (t) => {
    const d = await drill(t)
    await d.operate({ operation: "promote", service: "web", killAt: "before-wait-workers" })
    const a = await d.recordedId("web", "a")
    d.crash(await d.recordedId("web", "b"))
    const held = await d.operate({ operation: "retire", service: "web" })
    assert.equal(held.result?.["retired"], false, JSON.stringify(held))
    assert.ok(held.logs.some((entry) => entry["reason"] === "active_slot_not_ready"))
    const rolled = await d.operate({ operation: "rollback", service: "web" })
    assert.equal(rolled.result?.["activeSlot"], "a", JSON.stringify(rolled))
    assert.equal(await d.route(), "web-a sha256:previous")
    assert.deepEqual(d.containers("web"), [{ name: a, state: "running" }])
    await d.finish("web", "sha256:after")
  })

  it("recovers from a promotion killed before the switch whose active container had already stopped", async (t) => {
    const d = await drill(t)
    d.crash(await d.recordedId("web", "a"))
    await d.operate({ operation: "promote", service: "web", killAt: "before-rename" })
    const blocked = await d.operate({ operation: "promote", service: "web" })
    assert.equal(blocked.error?.code, "orphan_slot_container")
    const recovered = await d.operate({ operation: "recover", service: "web" })
    assert.equal(recovered.error, undefined, JSON.stringify(recovered))
    await d.finish("web", "sha256:fix")
  })

  it("repairs a diverged service while a coherent neighbour is stopped, and then promotes the neighbour", async (t) => {
    const d = await drill(t)
    const rum = await d.recordedId("rum", "a")
    await d.operate({ operation: "promote", service: "web", killAt: "after-rename" })
    d.crash(rum)
    const recovered = await d.operate({ operation: "recover", service: "web" })
    assert.equal(recovered.error, undefined, JSON.stringify(recovered))
    assert.equal(
      await d.route(),
      "web-b sha256:next",
      "the include decides between two ready slots"
    )
    retired(await d.operate({ operation: "retire", service: "web" }))
    assert.deepEqual(d.containers("rum"), [{ name: rum, state: "exited" }])
    await d.finish("rum", "sha256:rum-fix")
    await d.finish("web", "sha256:web-fix")
  })

  it("leaves no container of a failed target, nor its secrets, and keeps the diagnostic", async (t) => {
    const d = await drill(t)
    d.setUnready("web", "b")
    const unready = await d.operate({ operation: "promote", service: "web" })
    assert.equal(unready.error?.details["stage"], "readiness")
    assert.match(unready.error.message, /status=running .*slot started with \[redacted\]/s)
    d.setReady("web", "b")
    const failed = await d.operate({
      operation: "promote",
      service: "web",
      failAt: "after-generation",
    })
    assert.equal(failed.error?.details["stage"], "worker-generation")
    assert.ok(
      failed.logs.some(
        (entry) =>
          entry["event"] === "deploy.nginx.container-removed" &&
          /slot started with \[redacted\]/.test(String(entry["diagnostic"]))
      )
    )
    assert.deepEqual(d.containers("web"), [
      { name: await d.recordedId("web", "a"), state: "running" },
    ])
    assert.equal(await d.route(), "web-a sha256:previous")
  })

  it("removes, two promotions later, the container that a kill or a Docker failure left behind", async (t) => {
    const d = await drill(t)
    await d.operate({
      operation: "promote",
      service: "web",
      digest: "sha256:1",
      killAt: "after-retired",
    })
    assert.equal(d.containers("web").length, 2)
    const second = await d.operate(
      { operation: "promote", service: "web", digest: "sha256:2" },
      { path: failingRemovals(t) }
    )
    assert.equal(second.result?.["retired"], true, JSON.stringify(second))
    assert.equal(d.containers("web").length, 3)
    await d.finish("web", "sha256:3")
  })
})

describe("a slot that stops during the operation", { timeout: 300_000 }, () => {
  it("never gets the traffic when it stops before the reload", async (t) => {
    const d = await drill(t)
    const a = await d.recordedId("web", "a")
    const failed = await d.guarded(() =>
      d.operate({ operation: "promote", service: "web", stopAt: { stage: "before-reload" } })
    )
    assert.equal(failed.error?.details["stage"], "readiness", JSON.stringify(failed))
    assert.deepEqual(failed.alerts, [])
    assert.equal(await d.route(), "web-a sha256:previous")
    assert.deepEqual(d.containers("web"), [{ name: a, state: "running" }])
    await d.guarded(() => d.finish("web", "sha256:after"))
  })

  it("is reported when it stops after the switch, for any health of the previous slot", async (t) => {
    const d = await drill(t)
    for (const previous of ["ready", "unready", "stopped"] as const) {
      const { slots } = await d.store.readService("web")
      const old = slots.a.state === "active" ? slots.a : slots.b
      if (previous === "unready") d.setUnready("web", old.slot)
      if (previous === "stopped") d.crash(String(old.containerId))
      const promoted = await d.operate({
        operation: "promote",
        service: "web",
        stopAt: { stage: "before-wait-workers" },
      })
      const label = `${previous}: ${JSON.stringify(promoted)}`
      assert.deepEqual(
        promoted.alerts.map(({ kind, service, reason }) => [kind, service, reason]),
        [["service-unavailable", "web", "stopped"]],
        label
      )
      assert.equal(promoted.result?.["alert"], true, label)
      assert.equal((promoted.result["unavailable"] as unknown[]).length, 1, label)
      assert.equal(promoted.result["retired"], previous !== "ready", label)
      const retired = await d.operate({ operation: "retire", service: "web" })
      assert.equal(retired.result?.["alert"], true, JSON.stringify(retired))

      const recovered = await d.operate({ operation: "recover", service: "web" })
      assert.equal(
        (recovered.result?.["unavailable"] as unknown[]).length,
        previous === "ready" ? 0 : 1
      )
      d.setReady("web", old.slot)
      await d.finish("web", `sha256:after-${previous}`)
    }
  })

  it("stops the promotion of a neighbour whose reload would take the service away", async (t) => {
    const d = await drill(t)
    await d.operate({
      operation: "promote",
      service: "web",
      failAt: "after-generation",
      failReloads: [2],
    })
    assert.equal(await d.route(), "web-b sha256:next")
    const containerId = await d.recordedId("web", "a")
    await d.guarded(async () => {
      const refused = await d.operate({
        operation: "promote",
        service: "rum",
        stopAt: { stage: "after-ready", containerId },
      })
      assert.equal(refused.error?.code, "recovery_required", JSON.stringify(refused))
      assert.equal(refused.error.details["service"], "web")
      const recovered = await d.operate({ operation: "recover", service: "web" })
      assert.deepEqual(recovered.result?.["unavailable"], [], JSON.stringify(recovered))
    })
    assert.equal(await d.route(), "web-b sha256:next")
  })

  it("is reported by the worker when it stops while the old one drains", async (t) => {
    const w = await workerDrill(t)
    const { exit, stdout, stderr } = await w.promote("sha256:1", { stopNewAfterSignal: true })
    assert.equal(exit, 0, stderr)
    const result = JSON.parse(stdout) as Record<string, unknown>
    assert.equal(result["alert"], true, stdout)
    assert.equal((result["unavailable"] as unknown[]).length, 1, stdout)
    assert.equal((await w.promote("sha256:2")).exit, 0)
  })
})

// Kills, failures and slot healths drawn from a seed. Operations die at a drawn stage and not at a
// drawn time, so a seed always tells the same story, which is what a failure prints. The route is
// measured during every operation; what happens between them is the accident, not ours.
//   PORTFOLIO_DEPLOY_CHAOS_ROUNDS=60 PORTFOLIO_DEPLOY_CHAOS_SEED=7 pnpm test:deploy
const CHAOS_STAGES = {
  promote: ["before-start", "after-ready", "after-candidate-test"],
  rollback: ["before-candidate-test"],
  retire: ["before-terminate", "state-saved", "after-terminate", "after-retired"],
  recover: ["state-saved", "include-written", "reload-sent"],
} as const
const SWITCH_STAGES = [
  "before-rename",
  "include-written",
  "after-active-test",
  "reload-sent",
  "after-generation",
  "before-wait-workers",
  "before-terminate",
  "after-terminate",
] as const

const playChaos = async (t: TestContext, seed: number, rounds: number): Promise<string[]> => {
  const randomFrom = (state: number) => () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32
  }
  const d = await drill(t)
  const service = "web" as const
  // Container names carry the time and the process; the slot and the generation do not.
  const short = (name: string) => /-(web-[ab]-g\d+)-/.exec(name)?.[1] ?? name
  const stories: string[] = []
  for (let round = 1; round <= rounds; round++) {
    const random = randomFrom(seed + round)
    const pick = <T,>(values: readonly T[]): T => values[Math.floor(random() * values.length)] as T
    const story: string[] = []
    const harmed = new Set<string>()
    type Request = Parameters<typeof d.operate>[0]
    const during = async (request: Request) => {
      const { operation, killAt } = request
      const what = `${operation}(${request.service})${killAt ? ` killed at ${killAt}` : ""}`
      const outcome = await d
        .guarded(() => d.operate(request, { mayEnd: true }))
        .catch((error: unknown) => {
          story.push(`${what}: failed`)
          throw error
        })
      story.push(`${what}: ${outcome.error?.code ?? (outcome.result ? "done" : "killed")}`)
      return outcome
    }
    const killed = (request: Request): Request => {
      const { operation } = request
      const switches = operation === "promote" || operation === "rollback"
      const stages = [...CHAOS_STAGES[operation], ...(switches ? SWITCH_STAGES : [])]
      return { ...request, killAt: pick(stages) }
    }
    const accident = async () => {
      const health = pick(["none", "crash", "pause", "unready", "restarting"] as const)
      const live = d
        .containers(service)
        .filter(({ name, state }) => state !== "exited" && !harmed.has(name))
        .map(({ name }) => name)
        .sort((left, right) => short(left).localeCompare(short(right)))
      if (health === "none" || live.length === 0) return
      const name = pick(live)
      const slot: Slot = short(name).startsWith("web-a") ? "a" : "b"
      harmed.add(name)
      story.push(`${health} ${short(name)}`)
      if (health === "crash") d.crash(name)
      else if (health === "pause") d.pause(name)
      else if (health === "unready") d.setUnready(service, slot)
      else await d.crashLoop(service, slot, name)
    }
    try {
      const operation = pick(["promote", "rollback"] as const)
      if (operation === "rollback") {
        await during({ operation: "promote", service, killAt: "before-wait-workers" })
      }
      if (random() < 0.5) await accident()
      await during(
        random() < 0.3
          ? { operation, service, failAt: "after-generation", failReloads: [2] }
          : killed({ operation, service })
      )
      await accident()
      for (let attempt = 0; attempt < 2; attempt++) {
        if (random() < 0.5) continue
        const request = pick([
          { operation: "retire", service },
          { operation: "rollback", service },
          { operation: "recover", service },
          { operation: "promote", service: "rum" },
        ] as const)
        await during(random() < 0.5 ? killed(request) : request)
      }

      // From here on, only what the guide says.
      for (let attempt = 1; ; attempt++) {
        const { error } = await during({ operation: "recover", service })
        if (!error) break
        assert.ok(attempt < 5, JSON.stringify(error))
        const { containerId } = error.details
        assert.match(error.code, /^(recovery_slot_not_ready|slot_observation_failed)$/)
        d.stop(String(containerId))
        story.push(`docker stop ${short(String(containerId))}`)
      }
      for (let attempt = 1; ; attempt++) {
        const { result, logs } = await during({ operation: "retire", service })
        if (result?.["retired"] === true) break
        assert.ok(attempt < 5, JSON.stringify(logs))
        const pending = logs.find((entry) => entry["reason"] === "termination_pending")
        if (pending) docker(["kill", "--signal", "SIGTERM", String(pending["container_id"])])
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
      d.setReady(service, "a")
      d.setReady(service, "b")
      await d.guarded(() => d.finish(service, `sha256:round-${round}`))
    } catch (error) {
      throw new Error(`round ${round} of seed ${seed}:\n${story.join("\n")}`, { cause: error })
    }
    stories.push(`round ${round}: ${story.join("; ")}`)
  }
  return stories
}

const chaosRounds = Number(process.env["PORTFOLIO_DEPLOY_CHAOS_ROUNDS"] ?? 2)
describe(
  "chaos: no operation takes the route away, and every round ends in service",
  { timeout: 300_000 * (chaosRounds + 1) },
  () => {
    const seed = Number(process.env["PORTFOLIO_DEPLOY_CHAOS_SEED"] ?? 20_261_225)

    it(`${chaosRounds} rounds from seed ${seed}, and the same story again`, async (t) => {
      const stories = await playChaos(t, seed, chaosRounds)
      if (chaosRounds > 2) for (const story of stories) t.diagnostic(story)
      assert.deepEqual(await playChaos(t, seed, 2), stories.slice(0, 2))
    })
  }
)

describe("a docker run that outlives its operation", { timeout: 300_000 }, () => {
  it("makes the next edge promotion give the slot up, and recover() clears it", async (t) => {
    const d = await drill(t)
    const { first, second } = outlivingRun(t)
    await d.operate({ operation: "promote", service: "web", killAt: "startup" }, { path: first })
    assert.equal(d.containers("web").length, 1, "nothing was created yet")
    await d.guarded(async () => {
      const refused = await d.operate({ operation: "promote", service: "web" }, { path: second })
      assert.equal(refused.error?.code, "orphan_slot_container", JSON.stringify(refused))
      const a = await d.recordedId("web", "a")
      const others = d.containers("web").filter(({ name }) => name !== a)
      assert.equal(others.length, 1, "the new one is gone")
      assert.deepEqual(refused.error.details["containerIds"], [others[0]?.name])
      const recovered = await d.operate({ operation: "recover", service: "web" })
      assert.deepEqual(recovered.result?.["unavailable"], [], JSON.stringify(recovered))
      assert.deepEqual(d.containers("web"), [{ name: a, state: "running" }])
      await d.finish("web", "sha256:after")
    })
  })

  it("makes the next worker promotion give the slot up", async (t) => {
    const w = await workerDrill(t)
    const { first, second } = outlivingRun(t)
    assert.equal((await w.promote("sha256:1", { path: first })).exit, "SIGKILL")
    assert.equal(w.left().length, 1)
    const refused = await w.promote("sha256:2", { path: second })
    assert.match(refused.stderr, /orphan_slot_container/)
    const { slots } = await w.store.readService("worker")
    assert.equal(slots.a.state, "active")
    const orphan = w.left().find((line) => !line.startsWith(String(slots.a.containerId)))
    assert.equal(w.left().length, 2, "the new one is gone")
    docker(["stop", String(orphan).split("|")[0] ?? ""])
    assert.equal((await w.promote("sha256:3")).exit, 0)
  })
})

describe("the Docker edge runtime honours the edge runtime contract", { timeout: 300_000 }, () => {
  edgeRuntimeContract(async (t) => {
    const runDir = mkdtempSync(join(tmpdir(), "portfolio-p3o-contract-"))
    chmodSync(runDir, 0o777)
    mkdirSync(join(runDir, "web"))
    chmodSync(join(runDir, "web"), 0o777)
    const environmentId = uniqueName("env")
    const started: DockerEdgeSlotRuntime[] = []
    const path = process.env.PATH
    t.after(() => {
      // The removal needs the real Docker CLI again.
      process.env.PATH = path
      for (const runtime of started) runtime.removeAll()
      rmSync(runDir, { recursive: true, force: true })
    })
    return {
      another: () => {
        const runtime = new DockerEdgeSlotRuntime({
          context: dockerContext(),
          environmentId,
          runSpec: slotRunSpec(runDir, containerUser()),
        })
        started.push(runtime)
        return runtime
      },
      crash: async ({ containerId }) => {
        docker(["kill", "--signal", "SIGKILL", containerId])
        await waitFor(
          () =>
            docker(["inspect", "--format", "{{.State.Status}}", containerId]).stdout.trim() ===
            "exited"
              ? true
              : undefined,
          10_000,
          "stopped container"
        )
      },
      exists: ({ containerId }) =>
        docker(["inspect", containerId], { allowFailure: true }).status === 0,
      setUnready: ({ service, slot }) =>
        writeFileSync(join(runDir, `${service}-${slot}.unready`), ""),
      breakObservation: () => {
        const shim = join(runDir, "bin")
        mkdirSync(shim)
        writeFileSync(
          join(shim, "docker"),
          '#!/bin/sh\necho "Cannot connect to the Docker daemon" >&2\nexit 1\n',
          { mode: 0o755 }
        )
        process.env.PATH = `${shim}${delimiter}${path ?? ""}`
      },
    }
  })
})

describe("the in-process fixture honours the edge runtime contract", () => {
  edgeRuntimeContract(async (t) => {
    const runDir = mkdtempSync(join(tmpdir(), "portfolio-p3o-contract-"))
    mkdirSync(join(runDir, "web"))
    // Web slots of the fixture need neither PostgreSQL nor Nginx.
    const runtime = new EdgeFixtureRuntime(
      dockerContext(),
      {} as DisposablePostgres,
      { runDir } as NginxFixture
    )
    t.after(async () => {
      await runtime.removeAll()
      rmSync(runDir, { recursive: true, force: true })
    })
    return {
      another: () => runtime,
      crash: async (instance) => {
        await runtime.terminate(instance, 1_000)
      },
      exists: (instance) => runtime.exists(instance),
      setUnready: (instance) => runtime.setFault(instance, "unready"),
      breakObservation: (instance) => runtime.setFault(instance, "unobservable"),
    }
  })
})

describe(
  "the Docker worker runtime honours the worker runtime contract",
  { timeout: 300_000 },
  () => {
    workerRuntimeContract(async (t) => {
      const environmentId = uniqueName("env")
      const started: DockerWorkerRuntime[] = []
      const path = process.env.PATH
      t.after(() => {
        process.env.PATH = path
        for (const runtime of started) runtime.removeAll()
      })
      return {
        another: () => {
          const runtime = new DockerWorkerRuntime({
            context: dockerContext(),
            environmentId,
            runSpec: workerSpec,
          })
          started.push(runtime)
          return runtime
        },
        fullId: ({ containerId }) =>
          docker(["inspect", "--format", "{{.Id}}", containerId]).stdout.trim(),
        exists: ({ containerId }) =>
          docker(["inspect", containerId], { allowFailure: true }).status === 0,
        breakObservation: () => {
          process.env.PATH = `${failingDocker(t, "")}${delimiter}${path ?? ""}`
        },
      }
    })
  }
)

describe("worker containers left behind", { timeout: 120_000 }, () => {
  it("are removed by later promotions after a kill or a failed removal", async (t) => {
    const { store, left, promote } = await workerDrill(t)
    assert.equal((await promote("sha256:1", { killAt: "removal" })).exit, "SIGKILL")
    assert.equal(left().length, 2)
    assert.equal((await promote("sha256:2", { path: failingRemovals(t) })).exit, 0)
    assert.equal(left().length, 3)
    assert.equal((await promote("sha256:3")).exit, 0)
    const { slots } = await store.readService("worker")
    assert.deepEqual(left(), [`${slots.b.containerId}|running`])
  })
})
