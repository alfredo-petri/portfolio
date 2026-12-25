// Runs exactly one edge operation with the real Docker adapters and exits, as an operator command
// would. Every step of a recovery drill therefore starts without anything the previous process kept
// in memory. The outcome is printed as one JSON line; `killAt` ends the process with SIGKILL.
import { NginxEdgeOrchestrator, type NginxPaths } from "../../nginx.mts"
import {
  DockerEdgeSlotRuntime,
  DockerNginxController,
  runDocker,
  type DockerEdgeSlotRunSpec,
} from "../../runtime.mts"
import { OrchestratorError, StateStore, type EdgeService, type Slot } from "../../state.mts"
import { NODE_IMAGE } from "./deploy-env.mts"

export const SLOT_SECRET = "SENTINEL_SLOT_TOKEN_123456"

export type EdgeOperatorRequest = {
  readonly operation: "promote" | "rollback" | "retire" | "recover"
  readonly service: EdgeService
  readonly digest?: string
  // A hook stage or, for the effects of recover(), "state-saved", "include-written" or "reload-sent".
  readonly killAt?: string
  readonly failAt?: string
  // Stops a container with SIGKILL at a stage: the given one, or the last that this process started.
  readonly stopAt?: { readonly stage: string; readonly containerId?: string }
  // Reload calls of this process, from 1, that Nginx refuses.
  readonly failReloads?: readonly number[]
  readonly context: string
  readonly environmentId: string
  readonly nginxContainer: string
  readonly stateDirectory: string
  readonly runDir: string
  readonly user: string
  readonly paths: NginxPaths
}

export type EdgeOperatorOutcome = {
  readonly result?: Record<string, unknown>
  readonly error?: {
    readonly code: string
    readonly message: string
    readonly details: Readonly<Record<string, unknown>>
  }
  readonly logs: readonly Readonly<Record<string, unknown>>[]
  readonly alerts: readonly Readonly<Record<string, unknown>>[]
}

// A small slot server on the real socket path. In the shared run directory, `<service>-<slot>.unready`
// makes it answer 503 while it keeps running, and `<service>-<slot>.crash` makes it exit, also when
// it starts again.
const server = `
const http = require("node:http"), fs = require("node:fs")
const { SLOT_SERVICE: service, SLOT_NAME: slot, SLOT_DIGEST: digest } = process.env
const socket = "/run/portfolio/" + service + "/" + slot + ".sock"
fs.rmSync(socket, { force: true })
console.log("slot started with " + process.env.API_TOKEN)
const flag = (name) => fs.existsSync("/run/portfolio/" + service + "-" + slot + "." + name)
const crash = () => flag("crash") && process.exit(1)
crash()
setInterval(crash, 20)
const app = http.createServer((request, response) => {
  response.writeHead(flag("unready") ? 503 : 200)
  response.end(service + "-" + slot + " " + digest)
})
app.listen(socket, () => fs.chmodSync(socket, 0o666))
process.on("SIGTERM", () => process.exit(0))
`

const probe = `
require("node:http")
  .get({ socketPath: process.argv[1], path: "/ready", timeout: 1500 }, (response) =>
    process.exit(response.statusCode === 200 ? 0 : 1))
  .on("error", () => process.exit(1))
`

export const slotRunSpec =
  (runDir: string, user: string) =>
  (input: {
    readonly service: EdgeService
    readonly slot: Slot
    readonly digest: string
  }): DockerEdgeSlotRunSpec => ({
    image: NODE_IMAGE,
    entrypoint: "node",
    command: ["-e", server],
    network: "none",
    user,
    mounts: [{ source: runDir, target: "/run/portfolio" }],
    env: {
      SLOT_SERVICE: input.service,
      SLOT_NAME: input.slot,
      SLOT_DIGEST: input.digest,
      API_TOKEN: SLOT_SECRET,
    },
    readyCommand: ["node", "-e", probe, `/run/portfolio/${input.service}/${input.slot}.sock`],
  })

if (process.argv[1] === import.meta.filename) {
  const request = JSON.parse(process.argv[2] ?? "{}") as EdgeOperatorRequest
  const logs: Readonly<Record<string, unknown>>[] = []
  const alerts: Readonly<Record<string, unknown>>[] = []
  const controller = new DockerNginxController({
    context: request.context,
    container: request.nginxContainer,
  })
  const reach = (stage: string) => {
    if (stage === request.killAt) process.kill(process.pid, "SIGKILL")
  }
  const reload = controller.reload.bind(controller)
  let reloads = 0
  controller.reload = async (timeoutMs) => {
    if (request.failReloads?.includes(++reloads)) {
      return { ok: false, output: "injected reload failure" }
    }
    const result = await reload(timeoutMs)
    reach("reload-sent")
    return result
  }
  const runtime = new DockerEdgeSlotRuntime({
    context: request.context,
    environmentId: request.environmentId,
    runSpec: slotRunSpec(request.runDir, request.user),
  })
  const orchestrator = new NginxEdgeOrchestrator({
    store: new StateStore({
      directory: request.stateDirectory,
      afterRename: () => reach("state-saved"),
    }),
    controller,
    runtime,
    atomicWriteHook: (phase) => {
      if (phase === "after-rename") reach("include-written")
    },
    paths: request.paths,
    pollIntervalMs: 50,
    timing: {
      startupTimeoutMs: 4_000,
      reloadTimeoutMs: 5_000,
      generationTimeoutMs: 5_000,
      retireTimeoutMs: 5_000,
      alertAfterMs: 1_000,
      terminationTimeoutMs: 5_000,
    },
    hook: (stage) => {
      reach(stage)
      if (stage === request.stopAt?.stage) {
        const id = request.stopAt.containerId ?? runtime.containers.at(-1) ?? ""
        runDocker(request.context, ["kill", "--signal", "SIGKILL", id])
      }
      if (stage === request.failAt) throw new Error(`injected ${stage}`)
    },
    onLog: (entry) => logs.push(entry),
    onAlert: (alert) => alerts.push(alert),
  })
  const run = (): Promise<unknown> => {
    if (request.operation === "recover") return orchestrator.recover()
    if (request.operation === "retire") return orchestrator.retire(request.service)
    if (request.operation === "rollback") return orchestrator.rollback(request.service)
    return orchestrator.promote(request.service, request.digest ?? "sha256:next")
  }
  const outcome = await run().then(
    (result) => ({ result }),
    (error: unknown) => ({
      error:
        error instanceof OrchestratorError
          ? { code: error.code, message: error.message, details: error.details }
          : { code: "unexpected", message: String(error), details: {} },
    })
  )
  process.stdout.write(`${JSON.stringify({ ...outcome, logs, alerts })}\n`)
}
