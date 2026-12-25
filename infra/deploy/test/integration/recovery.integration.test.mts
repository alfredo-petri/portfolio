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

import { edgeRuntimeContract } from "../helpers/edge-runtime-contract.mts"
import { workerSpec, type WorkerOperatorRequest } from "../helpers/worker-operator.mts"

const SERVICES = ["web", "api", "rum"] as const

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
    request: Pick<EdgeOperatorRequest, "operation" | "service" | "digest" | "killAt" | "failAt">,
    options: { readonly path?: string } = {}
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
    const signal = await new Promise((resolve) =>
      child.once("close", (_code, killed) => resolve(killed))
    )
    assert.equal(stdout.includes(SLOT_SECRET) || stderr.includes(SLOT_SECRET), false)
    if (request.killAt) {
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
  return {
    store,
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
    setUnready: (service: EdgeService, slot: Slot) =>
      writeFileSync(join(nginx.runDir, `${service}-${slot}.unready`), ""),
    setReady: (service: EdgeService, slot: Slot) =>
      rmSync(join(nginx.runDir, `${service}-${slot}.unready`)),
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

// A Docker CLI that answers everything except the commands with the given fragment.
const failingDocker = (t: TestContext, fragment: string): string => {
  const directory = mkdtempSync(join(tmpdir(), "portfolio-p3o-shim-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const real = (process.env.PATH ?? "")
    .split(delimiter)
    .map((entry) => join(entry, "docker"))
    .find((path) => existsSync(path))
  writeFileSync(
    join(directory, "docker"),
    `#!/bin/sh
case "$*" in *'${fragment}'*) echo "Error response from daemon: injected" >&2; exit 1;; esac
exec ${real} "$@"
`,
    { mode: 0o755 }
  )
  return directory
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

describe("recovery in new processes with real slot containers", { timeout: 600_000 }, () => {
  it("adopts the ready slot of an interrupted rollback whose active container stopped", async (t) => {
    const d = await drill(t)
    const { a } = await interruptedRollback(d)
    const recovered = await d.operate({ operation: "recover", service: "web" })
    assert.equal(recovered.error, undefined, JSON.stringify(recovered))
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
    assert.ok(held.logs.some((entry) => entry["reason"] === "active_slot_not_alive"))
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
    assert.equal(await d.route(), "web-a sha256:previous")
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
          entry["event"] === "deploy.nginx.failed-target-stopped" &&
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

describe("the Docker edge runtime honours the edge runtime contract", { timeout: 300_000 }, () => {
  edgeRuntimeContract(
    async (t) => {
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
    },
    { readiness: true }
  )
})

describe("the in-process fixture honours the edge runtime contract", () => {
  edgeRuntimeContract(
    async (t) => {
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
        exists: (instance) => runtime.isServing(instance),
      }
    },
    { readiness: false }
  )
})

describe("worker containers left behind", { timeout: 120_000 }, () => {
  it("are removed by later promotions after a kill or a failed removal", async (t) => {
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
    const promote = async (digest: string, options: { killAt?: "removal"; path?: string } = {}) => {
      const request: WorkerOperatorRequest = {
        digest,
        context,
        environmentId,
        stateDirectory,
        ...(options.killAt ? { killAt: options.killAt } : {}),
      }
      const child = spawn(
        process.execPath,
        [join(import.meta.dirname, "../helpers/worker-operator.mts"), JSON.stringify(request)],
        {
          stdio: ["ignore", "ignore", "inherit"],
          env: {
            ...process.env,
            PATH: [options.path, process.env.PATH].filter(Boolean).join(delimiter),
          },
        }
      )
      return new Promise((resolve) =>
        child.once("close", (code, signal) => resolve(signal ?? code))
      )
    }
    assert.equal(await promote("sha256:1", { killAt: "removal" }), "SIGKILL")
    assert.equal(left().length, 2)
    assert.equal(await promote("sha256:2", { path: failingRemovals(t) }), 0)
    assert.equal(left().length, 3)
    assert.equal(await promote("sha256:3"), 0)
    const { slots } = await store.readService("worker")
    assert.deepEqual(left(), [`${slots.b.containerId}|running`])
  })
})
