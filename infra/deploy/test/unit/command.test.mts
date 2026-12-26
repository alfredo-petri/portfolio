import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it, type TestContext } from "node:test"

import { COMMANDS, EXIT, perform, type Installation, type Request } from "../../command.mts"
import { observeHealth, type SlotHealth } from "../../health.mts"
import { inspectInstallation } from "../../inspection.mts"
import { lendToChildren, runProcess, runProcessSync } from "../../process.mts"
import type { SlotOccupant } from "../../runtime.mts"
import { StateStore, type Service, type Slot, type SlotRecord } from "../../state.mts"
import { createModelFixture, type ModelFixture } from "../helpers/model-fixture.mts"

const REQUESTS: { readonly [C in Request["command"]]: Extract<Request, { command: C }> } = {
  status: { command: "status" },
  init: { command: "init" },
  promote: { command: "promote", service: "api", digest: "sha256:next" },
  rollback: { command: "rollback", service: "api" },
  retire: { command: "retire" },
  recover: { command: "recover" },
}

type World = {
  readonly f: ModelFixture
  workerHealth: SlotHealth
  workerOccupants: Record<Slot, SlotOccupant[]>
  nginx: "running" | "gone" | "idle"
  dockerAnswers: boolean
  inspectionFails: boolean
}

// An installation where every operation says that all went well, whatever the truth is: only the final
// check, which is the real one, may notice.
const prepare = async (t: TestContext) => {
  const f = await createModelFixture((cleanup) => t.after(cleanup))
  await f.store.ensureService("worker", {
    activeSlot: "a",
    activeDigest: "sha256:previous",
    activeContainerId: "worker-a-g3",
    generation: 3,
  })
  const world: World = {
    f,
    workerHealth: "ready",
    workerOccupants: { a: [{ id: "f00d", name: "worker-a-g3" }], b: [] },
    nginx: "running",
    dockerAnswers: true,
    inspectionFails: false,
  }
  const good = { retired: true, alert: false, unavailable: [] }
  const claim = async () => good as never
  const installation: Installation = {
    store: f.store,
    edge: { promote: claim, rollback: claim, retire: claim, recover: claim },
    worker: { promote: claim, rollback: claim, retire: claim },
    recordInitialState: async () => ({ created: [], kept: [] }),
    inspect: async () => {
      if (world.inspectionFails) throw new Error("no disk")
      return inspectInstallation({
        store: f.store,
        includePath: f.includePath,
        workers: async () => {
          if (world.nginx === "gone") throw new Error("the PID file names nothing")
          const seen = await f.model.controller.workers()
          return world.nginx === "idle" ? { ...seen, activeWorkerPids: [] } : seen
        },
        observe: async (service, record) => {
          const { slot, generation, digest, containerId } = record
          if (service === "worker") return { health: world.workerHealth, cause: "said by the test" }
          const instance = { service, slot, generation }
          return observeHealth(
            f.model.runtime,
            { ...instance, digest: digest ?? "", containerId: containerId ?? "" },
            20
          )
        },
        occupants: async (service, slot) => {
          if (!world.dockerAnswers) throw new Error("docker ps failed")
          if (service === "worker") return world.workerOccupants[slot]
          const live = await f.model.runtime.liveInSlot({ service, slot })
          return live.map(({ containerId }) => ({ id: containerId, name: containerId }))
        },
      })
    },
  }
  return { world, installation }
}

const change = async (
  { store }: ModelFixture,
  service: Service,
  slot: Slot,
  fields: Partial<SlotRecord>
) => {
  const record = (await store.readService(service)).slots[slot]
  await store.saveSlot({ ...record, ...fields })
}
const LONG_AGO = "2026-01-01T00:00:00.000Z"
const draining: Partial<SlotRecord> = {
  state: "draining",
  ...{ digest: "sha256:old", containerId: "old", drainingSince: LONG_AGO },
  retiringWorkerPids: [7],
}

// Everything that makes an installation down or unproven, and how the check must name it.
const CONDITIONS: Readonly<
  Record<string, { readonly names: RegExp; readonly apply: (world: World) => unknown }>
> = {
  "Nginx is gone": { names: /"nginx_unobservable"/, apply: (w) => (w.nginx = "gone") },
  "Nginx has no worker": { names: /"nginx_without_workers"/, apply: (w) => (w.nginx = "idle") },
  "an active slot stopped": {
    names: /"service":"rum","code":"active_slot_stopped"/,
    apply: ({ f }) => f.model.setHealth("rum-a-g3", "stopped"),
  },
  "an active slot is not ready": {
    names: /"service":"web","code":"active_slot_not_ready"/,
    apply: ({ f }) => f.model.setHealth("web-a-g3", "unready"),
  },
  "an active slot cannot be probed": {
    names: /"service":"api","code":"active_slot_unobservable"/,
    apply: ({ f }) => f.model.unobservable.add("api-a-g3"),
  },
  "the worker stopped": {
    names: /"service":"worker","code":"active_slot_stopped"/,
    apply: (w) => (w.workerHealth = "stopped"),
  },
  "a retired slot has a container": {
    names: /"service":"web","code":"orphan_slot_container","containerId":"stray"/,
    apply: ({ f }) =>
      f.model.addContainer({
        ...{ service: "web", slot: "b", digest: "sha256:x", generation: 9, containerId: "stray" },
      }),
  },
  "a second worker runs in the active slot": {
    names: /"service":"worker","code":"orphan_slot_container","containerId":"second"/,
    apply: (w) => w.workerOccupants.a.push({ id: "beef", name: "second" }),
  },
  "an operation on the worker did not end": {
    names: /"service":"worker","code":"operation_unfinished"/,
    apply: ({ f }) => change(f, "worker", "b", { retirementBlockedAt: LONG_AGO }),
  },
  "a worker was created and may still be started": {
    names: /"orphan_slot_container","containerId":"unstarted","cause":"it was created/,
    apply: (w) => w.workerOccupants.b.push({ id: "beef", name: "unstarted", created: true }),
  },
  "one of our stopped containers is unrecorded": {
    names:
      /"service":"worker","code":"orphan_slot_container","containerId":"stopped","cause":"it is stopped"/,
    apply: (w) => {
      w.workerOccupants.b.push({ id: "beef", name: "stopped", stopped: true, managed: true })
    },
  },
  "Docker cannot list the slots": {
    names: /"slot_unobservable"/,
    apply: (w) => (w.dockerAnswers = false),
  },
  "the include names the other slot": {
    names: /"service":"api","code":"include_diverges_from_state"/,
    apply: ({ f }) =>
      writeFileSync(
        f.includePath,
        readFileSync(f.includePath, "utf8").replace("api/a.sock", "api/b.sock")
      ),
  },
  "the include is missing": {
    names: /"include_without_slot"/,
    apply: ({ f }) => rmSync(f.includePath),
  },
  "a rollback was undone without proof": {
    names: /"service":"api","code":"loaded_include_unproven","containerId":"old"/,
    apply: ({ f }) => change(f, "api", "b", { ...draining, retirementBlockedAt: LONG_AGO }),
  },
  "the first include was never proven": {
    names: /"service":"web","code":"loaded_include_unproven"/,
    apply: ({ f }) => change(f, "web", "b", { retirementBlockedAt: LONG_AGO }),
  },
  "a draining slot lists no Nginx worker": {
    names: /"loaded_include_unproven"/,
    apply: ({ f }) => change(f, "rum", "b", { ...draining, retiringWorkerPids: [] }),
  },
  "a slot drains past the second limit": {
    names: /"service":"web","code":"second_limit_exceeded","containerId":"old"/,
    apply: ({ f }) => change(f, "web", "b", { ...draining, secondDeadlineAt: LONG_AGO }),
  },
  "an old worker process drains past the second limit": {
    names: /"service":"worker","code":"second_limit_exceeded","containerId":"older"/,
    apply: ({ f }) =>
      change(f, "worker", "a", {
        drainingProcesses: [
          {
            ...{ containerId: "older", digest: null, generation: 1, signaledAt: LONG_AGO },
            ...{ drainingSince: LONG_AGO, secondDeadlineAt: LONG_AGO, retireAttempts: 1 },
          },
        ],
      }),
  },
  "a state is missing": {
    names: /"service":"rum","code":"state_missing"/,
    apply: ({ f }) => rmSync(join(f.stateDirectory, "rum-state.json")),
  },
  "a state is corrupt": {
    names: /"service":"worker","code":"state_corrupt"/,
    apply: ({ f }) => writeFileSync(join(f.stateDirectory, "worker-state.json"), "{"),
  },
  "the check itself fails": {
    names: /"inspection_failed"/,
    apply: (w) => (w.inspectionFails = true),
  },
}

describe("every command ends in the same final check", { concurrency: 8 }, () => {
  it("covers every command of the CLI", () => {
    assert.deepEqual([...COMMANDS].sort(), Object.keys(REQUESTS).sort())
  })

  for (const command of COMMANDS) {
    it(`${command}: 0 when all is well, also while a slot drains in time`, async (t) => {
      const { world, installation } = await prepare(t)
      const healthy = await perform(REQUESTS[command], installation)
      assert.deepEqual([healthy.outcome, healthy.problems], ["ok", []])
      await change(world.f, "web", "b", {
        ...draining,
        secondDeadlineAt: "2999-01-01T00:00:00.000Z",
      })
      // The slot and an older worker process still run while they drain, and both are recorded.
      world.f.model.addContainer({
        ...{ service: "web", slot: "b", digest: "sha256:old", generation: 2, containerId: "old" },
      })
      world.workerOccupants.a.push({ id: "beef", name: "older" })
      const process = { digest: null, generation: 1, signaledAt: LONG_AGO, retireAttempts: 0 }
      await change(world.f, "worker", "a", {
        drainingProcesses: [{ ...process, containerId: "older", drainingSince: LONG_AGO }],
      })
      const ending = await perform(REQUESTS[command], installation)
      assert.deepEqual([ending.outcome, ending.problems], ["ok", []])
    })

    for (const [name, { names, apply }] of Object.entries(CONDITIONS)) {
      it(`${command}: not 0 when ${name}`, async (t) => {
        const { world, installation } = await prepare(t)
        await apply(world)
        const ending = await perform(REQUESTS[command], installation)
        assert.equal(EXIT[ending.outcome], 3)
        assert.match(JSON.stringify(ending.problems), names)
      })
    }
  }

  it("status says that a service serves only when that is proven", async (t) => {
    const serving = async (apply?: (world: World) => unknown) => {
      const { world, installation } = await prepare(t)
      await apply?.(world)
      const { result } = await perform(REQUESTS.status, installation)
      return (result as { service: string; serving: boolean }[])
        .filter((entry) => entry.serving)
        .map(({ service }) => service)
    }
    assert.deepEqual(await serving(), ["web", "api", "rum", "worker"])
    assert.deepEqual(await serving(CONDITIONS["Nginx is gone"]?.apply), ["worker"])
    assert.deepEqual(await serving(CONDITIONS["a rollback was undone without proof"]?.apply), [
      ...["web", "rum", "worker"],
    ])
    assert.deepEqual(await serving(CONDITIONS["a slot drains past the second limit"]?.apply), [
      ...["web", "api", "rum", "worker"],
    ])
  })
})

describe("the outcome of a command", () => {
  const failing = () => Promise.reject(new Error("injected"))

  it("keeps the failure first, and still says what else is wrong", async (t) => {
    const { world, installation } = await prepare(t)
    world.workerHealth = "stopped"
    const edge = { ...installation.edge, promote: failing }
    const ending = await perform(REQUESTS.promote, { ...installation, edge })
    assert.deepEqual([ending.outcome, ending.error?.code], ["failed", "unexpected"])
    assert.equal(ending.problems?.[0]?.code, "active_slot_stopped")
  })

  it("is not 0 after an alert, even when all is well again", async (t) => {
    const { installation } = await prepare(t)
    const alerting = async () => ({ alert: true }) as never
    const edge = { ...installation.edge, recover: alerting }
    for (const command of ["recover", "init"] as const) {
      const ending = await perform(REQUESTS[command], { ...installation, edge })
      assert.equal(ending.outcome, "attention", command)
    }
  })

  it("retire: names the failure at the top and goes on with the other services", async (t) => {
    const { installation } = await prepare(t)
    const retired: string[] = []
    const edge = {
      ...installation.edge,
      retire: async (service: string) => {
        if (service === "api") throw new Error("injected")
        retired.push(service)
        return { alert: false } as never
      },
    }
    for (const request of [REQUESTS.retire, { command: "retire", service: "api" }] as const) {
      const ending = await perform(request, { ...installation, edge })
      assert.equal(ending.outcome, "failed")
      assert.equal(ending.error?.code, "unexpected")
      assert.equal(ending.error?.details.service, "api")
    }
    assert.deepEqual(retired, ["web", "rum"])
  })

  it("holds the lock until the final check ends, and touches nothing without it", async (t) => {
    const { world, installation } = await prepare(t)
    const other = new StateStore({ directory: world.f.stateDirectory })
    const inspect = async () => {
      await assert.rejects(() => other.acquireLock("other"), /already running/)
      return installation.inspect()
    }
    assert.equal((await perform(REQUESTS.retire, { ...installation, inspect })).outcome, "ok")

    const release = await other.acquireLock("other")
    for (const command of COMMANDS) {
      const untouched = {
        ...installation,
        inspect: failing,
        edge: { promote: failing, rollback: failing, retire: failing, recover: failing },
      }
      const ending = await perform(REQUESTS[command], untouched)
      assert.deepEqual([ending.outcome, ending.problems], ["locked", undefined], command)
      assert.deepEqual(ending.error?.code, "deployment_locked")
      assert.equal((ending.error?.details.owner as { purpose: string }).purpose, "other")
    }
    await release()
  })
})

describe("processes that an operation starts", () => {
  it("come from one place", () => {
    const directory = join(import.meta.dirname, "../..")
    const users = readdirSync(directory)
      .filter((name) => name.endsWith(".mts"))
      .filter((name) => readFileSync(join(directory, name), "utf8").includes("child_process"))
    assert.deepEqual(users, ["process.mts"])
  })

  it("lead a session of their own, so no signal to our group reaches them", async () => {
    const script = 'read -r _ _ _ parent group session _ < /proc/$$/stat; echo "$$ $group $session"'
    const options = { env: process.env, timeoutMs: 5_000, label: "sh" }
    for (const { stdout } of [
      await runProcess("sh", ["-c", script], options),
      runProcessSync("sh", ["-c", script], options),
    ]) {
      const [pid, group, session] = stdout.trim().split(" ")
      assert.deepEqual([group, session], [pid, pid])
    }
  })

  it("end their whole session at the limit, so no grandchild keeps the lock of the commands", async () => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-process-"))
    const lock = join(directory, ".deploy.children.flock")
    const descriptor = openSync(lock, "w")
    const unlock = lendToChildren(descriptor)
    const holder = spawn("sh", ["-c", "sleep 30 & wait"], { detached: true, stdio: "ignore" })
    try {
      const flock = () => runProcessSync("flock", ["-n", lock, "true"], { timeoutMs: 5_000 })
      unlock()
      closeSync(descriptor)
      await assert.rejects(
        () =>
          runProcess("sh", ["-c", "sh -c 'sleep 30 & wait' & wait"], {
            env: process.env,
            timeoutMs: 300,
            label: "nginx -t",
          }),
        /^Error: nginx -t timed out after 300 ms$/
      )
      assert.equal(flock().status, 0, "the timed command took every descendant with it")
      assert.equal(holder.exitCode, null)
      assert.equal(holder.signalCode, null)
      assert.doesNotThrow(() => process.kill(-(holder.pid ?? 0), 0), "the other group is alive")
    } finally {
      unlock()
      try {
        closeSync(descriptor)
      } catch {
        // Already closed.
      }
      if (holder.pid) {
        try {
          process.kill(-holder.pid, "SIGKILL")
        } catch {
          // Gone.
        }
      }
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("are abandoned at their limit, and a missing command is an error", async () => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-process-"))
    const options = { env: process.env, timeoutMs: 100, label: "docker run" }
    await assert.rejects(
      () => runProcess("sh", ["-c", "sleep 5 & sleep 5"], options),
      /^Error: docker run timed out after 100 ms$/
    )
    await assert.rejects(() => runProcess(join(directory, "absent"), [], options), /ENOENT/)
    rmSync(directory, { recursive: true })
  })
})
