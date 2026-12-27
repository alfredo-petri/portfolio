import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it, type TestContext } from "node:test"

import { productionCompose } from "../../../compose/test/helpers/compose.mts"
import { composeServiceOf, runSpecFromCompose, type ComposeModel } from "../../compose-spec.mts"
import { DockerEdgeSlotRuntime, DockerWorkerRuntime, type DockerRunSpec } from "../../runtime.mts"
import { SERVICES, type EdgeService, type Service } from "../../state.mts"
import { NODE_IMAGE, docker, dockerContext, uniqueName, waitFor } from "../helpers/deploy-env.mts"

type Inspected = {
  readonly Config: Readonly<Record<string, unknown>>
  readonly HostConfig: Readonly<Record<string, unknown>>
  readonly NetworkSettings: { readonly Networks: Readonly<Record<string, unknown>> }
  readonly Mounts: readonly { Source: string; Destination: string; RW: boolean }[]
}

const inspect = (container: string): Inspected =>
  (JSON.parse(docker(["inspect", container]).stdout) as [Inspected])[0]

const differences = (
  left: Readonly<Record<string, unknown>>,
  right: Readonly<Record<string, unknown>>
): Readonly<Record<string, readonly [unknown, unknown]>> => {
  // Docker reports an absent option as null, false, "", [], {} or not at all, depending on the client.
  const plain = (value: unknown): string => {
    const empty =
      value === undefined ||
      value === null ||
      value === false ||
      value === "" ||
      (typeof value === "object" && Object.keys(value).length === 0)
    return empty ? "" : JSON.stringify(value)
  }
  return Object.fromEntries(
    [...new Set([...Object.keys(left), ...Object.keys(right)])]
      .filter((key) => plain(left[key]) !== plain(right[key]))
      .map((key) => [key, [left[key], right[key]] as const])
  )
}

const cleanUp = (t: TestContext, environmentId: string) =>
  t.after(() => {
    const filter = `label=io.portfolio.p3o.environment=${environmentId}`
    const left = docker(["ps", "-aq", "--filter", filter], { allowFailure: true }).stdout
    for (const id of left.split(/\s+/).filter(Boolean)) {
      docker(["rm", "-f", "-v", id], { allowFailure: true })
    }
  })

// The production services with disposable networks, directories and a process that does nothing.
const disposableModel = (t: TestContext) => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-compose-parity-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { services, networks } = structuredClone(productionCompose()) as unknown as {
    services: Record<string, Record<string, unknown>>
    networks: Record<string, { name: string }>
  }
  const names: Record<string, { name: string; external: true }> = {}
  const chosen: Record<string, Record<string, unknown>> = {}
  for (const service of SERVICES) {
    const name = service === "worker" ? "worker" : `${service}-a`
    const entry = services[name] as Record<string, unknown>
    delete entry.depends_on
    entry.image = NODE_IMAGE
    entry.entrypoint = ["node"]
    entry.command = ["-e", "setInterval(() => {}, 1000)"]
    for (const mount of (entry.volumes ?? []) as { source: string }[]) {
      mount.source = join(root, mount.source)
      mkdirSync(mount.source, { recursive: true })
    }
    for (const network of Object.keys((entry.networks as object | undefined) ?? {})) {
      assert.ok(networks[network])
      names[network] ??= { name: uniqueName(network), external: true }
    }
    chosen[name] = entry
  }
  for (const { name } of Object.values(names)) {
    docker(["network", "create", "--internal", name])
    t.after(() => docker(["network", "rm", name], { allowFailure: true }))
  }
  return { root, model: { services: chosen, networks: names } satisfies ComposeModel }
}

describe("parity with the production Compose file", { timeout: 300_000 }, () => {
  it("creates the same container as Compose for every slot service", async (t) => {
    // Cleanups run in this order: the containers go before the networks and the directories.
    const project = uniqueName("parity").toLowerCase()
    t.after(() =>
      docker(["compose", "--project-name", project, "down", "--timeout", "1"], {
        allowFailure: true,
      })
    )
    const environmentId = uniqueName("env")
    cleanUp(t, environmentId)
    const { root, model } = disposableModel(t)
    const file = join(root, "compose.json")
    writeFileSync(file, JSON.stringify(model))
    const compose = ["compose", "--project-name", project, "-f", file]
    docker([...compose, "up", "-d"])

    const context = dockerContext()
    const runSpec = (service: Service) => () => runSpecFromCompose(model, service, "a")
    for (const service of SERVICES) {
      const input = { slot: "a", digest: "sha256:0", generation: 1 } as const
      const { containerId } =
        service === "worker"
          ? await new DockerWorkerRuntime({
              context,
              environmentId,
              runSpec: runSpec(service),
            }).start(input)
          : await new DockerEdgeSlotRuntime({
              context,
              environmentId,
              runSpec: ({ service: edge }) => runSpec(edge)(),
            }).start({ service, ...input })
      const name = composeServiceOf(model, service, "a")
      const theirs = inspect(docker([...compose, "ps", "-aq", name]).stdout.trim())
      const ours = inspect(containerId)

      // A bind mount is reported in Binds or in Mounts, depending on whether a missing source is
      // created, which the orchestrator never does.
      const host = Object.entries(differences(theirs.HostConfig, ours.HostConfig))
      assert.deepEqual(
        host.filter(([key]) => key !== "Binds" && key !== "Mounts"),
        [],
        name
      )
      // Docker lists them in any order.
      const mounts = (container: Inspected) =>
        container.Mounts.map(({ Source, Destination, RW }) => ({ Source, Destination, RW })).sort(
          (left, right) => left.Destination.localeCompare(right.Destination)
        )
      assert.deepEqual(mounts(ours), mounts(theirs), name)
      assert.deepEqual(
        Object.keys(ours.NetworkSettings.Networks).sort(),
        Object.keys(theirs.NetworkSettings.Networks).sort(),
        name
      )
      const sorted = ({ Config }: Inspected) => ({
        ...Config,
        Env: [...(Config.Env as string[])].sort(),
      })
      // The orchestrator identifies its containers by label and probes them itself. Compose also
      // names the image in a way of its own, and the host name is the container ID.
      assert.deepEqual(
        Object.keys(differences(sorted(theirs), sorted(ours)))
          .filter((key) => !["AttachStdout", "AttachStderr"].includes(key))
          .sort(),
        ["Healthcheck", "Hostname", "Labels"],
        name
      )
    }
  })
})

describe("slot containers under the restart policy of production", { timeout: 300_000 }, () => {
  const restarts = (id: string) =>
    Number(docker(["inspect", "--format", "{{.RestartCount}}", id]).stdout)
  const statusOf = (id: string) =>
    docker(["inspect", "--format", "{{.State.Status}}", id]).stdout.trim()
  const quiet = () => new Promise((resolve) => setTimeout(resolve, 3_000))
  const spec = (script: string): DockerRunSpec => ({
    image: NODE_IMAGE,
    entrypoint: "node",
    command: ["-e", script],
    network: "none",
    restart: "unless-stopped",
  })
  const SERVING = `require("node:http").createServer((_, r) => r.end("ok")).listen(9464, "127.0.0.1")`
  const subjects = (t: TestContext, script: string) => {
    const options = { context: dockerContext(), environmentId: uniqueName("env") }
    cleanUp(t, options.environmentId)
    const readyCommand = [
      "node",
      "-e",
      `fetch("http://127.0.0.1:9464").catch(() => process.exit(1))`,
    ]
    const edge = () =>
      new DockerEdgeSlotRuntime({ ...options, runSpec: () => ({ ...spec(script), readyCommand }) })
    const worker = () => new DockerWorkerRuntime({ ...options, runSpec: () => spec(script) })
    const input = { slot: "a", digest: "sha256:0", generation: 1 } as const
    const start = (service: EdgeService = "web") => edge().start({ service, ...input })
    return { edge, worker, input, start }
  }

  it("a stopped slot stays stopped, whatever its exit code", async (t) => {
    for (const exit of [0, 1]) {
      const s = subjects(t, `${SERVING}; process.on("SIGTERM", () => process.exit(${exit}))`)
      const slot = await s.start()
      assert.equal(await s.edge().waitReady(slot, 15_000), true)
      assert.equal(await s.edge().terminate(slot, 10_000), true)
      const worker = await s.worker().start(s.input)
      assert.equal(await s.worker().waitReady(worker, 15_000), true)
      await s.worker().signalTerm(worker)
      assert.deepEqual(await s.worker().waitExited(worker, 10_000), {
        exited: true,
        code: exit,
        signal: null,
      })
      await quiet()
      assert.deepEqual(
        [slot, worker].map(({ containerId }) => statusOf(containerId)),
        ["exited", "exited"]
      )
    }
  })

  it("comes back by itself after a crash, and is ready again only once it is stable", async (t) => {
    const s = subjects(
      t,
      SERVING.replace("(_, r) =>", "(q, r) => q.url === '/crash' ? process.exit(1) :")
    )
    const slot = await s.start()
    assert.equal(await s.edge().waitReady(slot, 15_000), true)
    docker(["exec", slot.containerId, "node", "-e", `fetch("http://127.0.0.1:9464/crash")`], {
      allowFailure: true,
    })
    await waitFor(() => (restarts(slot.containerId) === 1 ? true : undefined), 10_000, "restart")
    assert.equal(await s.edge().isAlive(slot), true)
    await assert.rejects(
      () => s.edge().waitReady(slot, 2_000),
      /restarted 1 time.*not been stable/s
    )
    assert.equal(await s.edge().waitReady(slot, 15_000), true)
    assert.equal(restarts(slot.containerId), 1)
  })

  it("a crash loop is alive but never ready, blocks its slot and ends with one signal", async (t) => {
    const s = subjects(t, `setTimeout(() => process.exit(1), 50)`)
    const slot = await s.start()
    const worker = await s.worker().start(s.input)
    for (const { containerId } of [slot, worker]) {
      await waitFor(() => (restarts(containerId) > 2 ? true : undefined), 20_000, "restart loop")
    }
    await assert.rejects(() => s.edge().waitReady(slot, 2_000), /did not become ready.*restart/s)
    await assert.rejects(() => s.worker().waitReady(worker, 2_000), /did not become ready/)
    assert.deepEqual([await s.edge().isAlive(slot), await s.worker().isAlive(worker)], [true, true])
    assert.equal((await s.edge().liveInSlot({ service: "web", slot: "a" })).length, 1)
    await assert.rejects(() => s.start(), /already hold the slot/)
    await s.edge().removeStopped({ service: "web", keep: [], recorded: [slot.containerId] })
    assert.ok(restarts(slot.containerId) > 0, "a restarting container is not removed")

    assert.equal(await s.edge().terminate(slot, 10_000), true)
    await s.worker().signalTerm(worker)
    assert.equal((await s.worker().waitExited(worker, 10_000)).exited, true)
    await quiet()
    assert.deepEqual(
      [statusOf(slot.containerId), statusOf(worker.containerId)],
      ["exited", "exited"]
    )
    const removed = await s
      .edge()
      .removeStopped({ service: "web", keep: [], recorded: [slot.containerId] })
    assert.deepEqual(removed.failures, [])
    assert.equal(removed.removed.length, 1)
  })
})
