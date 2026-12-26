import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"

import { NginxEdgeOrchestrator, type EdgeSlotInstance } from "../../nginx.mts"
import { DockerEdgeSlotRuntime, DockerWorkerRuntime } from "../../runtime.mts"
import {
  ORPHAN_SLOT_CONTAINER,
  OrchestratorError,
  StateStore,
  renderUpstreams,
} from "../../state.mts"
import { NODE_IMAGE, docker, dockerContext, waitFor } from "../helpers/deploy-env.mts"
import { fakeNginxController } from "../helpers/fakes.mts"

const sleepContainer = () => ({
  image: NODE_IMAGE,
  entrypoint: "node",
  command: ["-e", "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)"],
  network: "none",
})

describe(
  "deployment environment isolation on one Docker daemon (P3o class 2)",
  { timeout: 120_000 },
  () => {
    it("lists, refuses and terminates only the containers of its own environment for edge slots and recover", async () => {
      const context = dockerContext()
      const runtimeA = new DockerEdgeSlotRuntime({
        environmentId: "stack-a",
        context,
        runSpec: () => ({ ...sleepContainer(), readyCommand: ["true"] }),
      })
      const runtimeB = new DockerEdgeSlotRuntime({
        environmentId: "stack-b",
        context,
        runSpec: () => ({ ...sleepContainer(), readyCommand: ["true"] }),
      })
      const root = mkdtempSync(join(tmpdir(), "portfolio-p3o-env-"))
      try {
        const activeA = await Promise.all(
          (["web", "api", "rum"] as const).map((service) =>
            runtimeA.start({ service, slot: "a", digest: "sha256:old", generation: 3 })
          )
        )
        const orphanA = await runtimeA.start({
          service: "api",
          slot: "b",
          digest: "sha256:next",
          generation: 4,
        })
        const orphanB = await runtimeB.start({
          service: "api",
          slot: "b",
          digest: "sha256:next",
          generation: 4,
        })
        const activeB = await runtimeB.start({
          service: "api",
          slot: "a",
          digest: "sha256:old",
          generation: 3,
        })
        await waitFor(
          async () =>
            (await Promise.all([runtimeA.isAlive(orphanA), runtimeB.isAlive(orphanB)])).every(
              Boolean
            )
              ? true
              : undefined,
          10_000,
          "environment containers running"
        )
        assert.equal(
          docker([
            "inspect",
            "--format",
            '{{index .Config.Labels "io.portfolio.p3o.environment"}}',
            orphanA.containerId,
          ]).stdout.trim(),
          "stack-a"
        )
        assert.equal(
          docker([
            "inspect",
            "--format",
            '{{index .Config.Labels "io.portfolio.p3o.environment"}}',
            orphanB.containerId,
          ]).stdout.trim(),
          "stack-b"
        )
        assert.deepEqual(
          (await runtimeA.liveInSlot({ service: "api", slot: "b" })).map(
            (entry) => entry.containerId
          ),
          [orphanA.containerId]
        )
        assert.deepEqual(
          (await runtimeB.liveInSlot({ service: "api", slot: "b" })).map(
            (entry) => entry.containerId
          ),
          [orphanB.containerId]
        )
        await assert.rejects(
          () =>
            runtimeA.start({
              service: "api",
              slot: "b",
              digest: "sha256:other",
              generation: 5,
            }),
          (error: unknown) => {
            if (!(error instanceof OrchestratorError) || error.code !== ORPHAN_SLOT_CONTAINER)
              return false
            const ids = error.details["containerIds"] as string[] | undefined
            return (
              Array.isArray(ids) &&
              ids.length === 1 &&
              docker([
                "inspect",
                "--format",
                '{{index .Config.Labels "io.portfolio.p3o.environment"}}',
                ids[0] ?? "",
              ]).stdout.trim() === "stack-a"
            )
          }
        )

        const store = new StateStore({ directory: join(root, "state") })
        for (const instance of activeA) {
          await store.ensureService(instance.service, {
            activeSlot: "a",
            activeDigest: "sha256:old",
            activeContainerId: instance.containerId,
            generation: 3,
          })
        }
        const portfolioDir = join(root, "portfolio")
        mkdirSync(portfolioDir, { recursive: true })
        const includePath = join(portfolioDir, "upstreams.conf")
        writeFileSync(
          includePath,
          renderUpstreams({
            web: await store.readService("web"),
            api: await store.readService("api"),
            rum: await store.readService("rum"),
          })
        )
        const mainConfigPath = join(root, "nginx.conf")
        writeFileSync(mainConfigPath, "http { include /etc/nginx/portfolio/upstreams.conf; }\n")
        const orchestrator = new NginxEdgeOrchestrator({
          store,
          paths: {
            portfolioDir,
            portfolioVirtualDir: "/etc/nginx/portfolio",
            activeIncludeName: "upstreams.conf",
            mainConfigPath,
            candidateDir: join(root, "candidate"),
            candidateVirtualDir: "/etc/nginx/candidate",
          },
          controller: fakeNginxController().controller,
          runtime: runtimeA,
          pollIntervalMs: 10,
          timing: {
            startupTimeoutMs: 1_000,
            reloadTimeoutMs: 1_000,
            generationTimeoutMs: 1_000,
            retireTimeoutMs: 1_000,
            alertAfterMs: 1_000,
            terminationTimeoutMs: 5_000,
          },
        })
        // The intent that guards the slot proves the orphan of this environment is ours; the other
        // environment's containers are never seen.
        const api = await store.readService("api")
        await store.saveSlot({ ...api.slots.b, retirementBlockedAt: "2026-12-26T00:00:00.000Z" })
        const recovered = await orchestrator.recover()
        assert.deepEqual(
          recovered.orphans.map((entry: EdgeSlotInstance & { terminated: boolean }) => [
            entry.containerId,
            entry.terminated,
          ]),
          [[orphanA.containerId, true]]
        )
        assert.equal(await runtimeA.isAlive(orphanA), false)
        assert.equal(
          await runtimeB.isAlive(activeB),
          true,
          "the other environment's active container stays"
        )
        assert.equal(
          await runtimeB.isAlive(orphanB),
          true,
          "the other environment's container stays"
        )
      } finally {
        runtimeA.removeAll()
        runtimeB.removeAll()
        rmSync(root, { recursive: true, force: true })
      }
    })

    it("filters worker labels and orphan checks by the environment too", async () => {
      const context = dockerContext()
      const runtimeA = new DockerWorkerRuntime({
        environmentId: "worker-stack-a",
        context,
        runSpec: () => sleepContainer(),
      })
      const runtimeB = new DockerWorkerRuntime({
        environmentId: "worker-stack-b",
        context,
        runSpec: () => sleepContainer(),
      })
      try {
        const workerA = await runtimeA.start({ slot: "b", digest: "sha256:old", generation: 3 })
        const workerB = await runtimeB.start({ slot: "b", digest: "sha256:old", generation: 3 })
        assert.equal(
          docker([
            "inspect",
            "--format",
            '{{index .Config.Labels "io.portfolio.p3o.environment"}}',
            workerA.containerId,
          ]).stdout.trim(),
          "worker-stack-a"
        )
        assert.equal(
          docker([
            "inspect",
            "--format",
            '{{index .Config.Labels "io.portfolio.p3o.environment"}}',
            workerB.containerId,
          ]).stdout.trim(),
          "worker-stack-b"
        )
        await assert.rejects(
          () => runtimeA.start({ slot: "b", digest: "sha256:other", generation: 4 }),
          (error: unknown) => {
            if (!(error instanceof OrchestratorError) || error.code !== ORPHAN_SLOT_CONTAINER)
              return false
            const ids = error.details["containerIds"] as string[] | undefined
            return (
              Array.isArray(ids) &&
              ids.length === 1 &&
              docker([
                "inspect",
                "--format",
                '{{index .Config.Labels "io.portfolio.p3o.environment"}}',
                ids[0] ?? "",
              ]).stdout.trim() === "worker-stack-a"
            )
          }
        )
      } finally {
        runtimeA.removeAll()
        runtimeB.removeAll()
      }
    })
  }
)
