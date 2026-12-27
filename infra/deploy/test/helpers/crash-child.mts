// Runs one edge operation against the file-backed Nginx model and kills this process with SIGKILL
// at the requested stage, as a power loss or an OOM kill would.
import { NginxEdgeOrchestrator, type NginxPaths } from "../../nginx.mts"
import { StateStore } from "../../state.mts"
import { START } from "./model-fixture.mts"
import { NginxModel } from "./nginx-model.mts"
import { VirtualTime } from "./virtual-time.mts"

// Besides the hook stages, `recover` may die after each of its own effects:
//   state-saved, include-written, reload-sent, orphan-signalled, containers-removed.
export type CrashRequest = {
  readonly operation: "promote" | "rollback" | "recover" | "retire"
  readonly stage: string
  readonly stateDirectory: string
  readonly modelFile: string
  readonly includePath: string
  readonly paths: NginxPaths
  readonly failAt?: string
}

const request = JSON.parse(process.argv[2] ?? "{}") as CrashRequest
const die = () => process.kill(process.pid, "SIGKILL")
const time = new VirtualTime()
const model = new NginxModel({ includePath: request.includePath, time, file: request.modelFile })
model.keepStreams =
  request.stage !== "marker-saved" &&
  request.operation !== "retire" &&
  request.operation !== "recover"
let reloads = 0
const orchestrator = new NginxEdgeOrchestrator({
  time,
  store: new StateStore({
    directory: request.stateDirectory,
    clock: { now: () => new Date(START + time.now()) },
    afterRename: () => {
      if (request.stage === "state-saved") die()
    },
  }),
  atomicWriteHook: (phase) => {
    if (request.stage === "include-written" && phase === "after-rename") die()
  },
  paths: request.paths,
  controller: {
    ...model.controller,
    reload: async () => {
      const result = await model.controller.reload()
      if (++reloads === 2 && request.stage === "restore-reload") die()
      if (request.stage === "reload-sent") die()
      return result
    },
  },
  runtime: {
    ...model.runtime,
    terminate: async (instance, timeoutMs) => {
      if (request.stage === "marker-saved") die()
      const terminated = await model.runtime.terminate(instance, timeoutMs)
      if (request.stage === "orphan-signalled") die()
      return terminated
    },
    removeStopped: async (input) => {
      const cleanup = await model.runtime.removeStopped(input)
      if (request.stage === "containers-removed" && cleanup.removed.length > 0) die()
      return cleanup
    },
  },
  pollIntervalMs: 2,
  timing: {
    startupTimeoutMs: 500,
    reloadTimeoutMs: 500,
    generationTimeoutMs: 500,
    retireTimeoutMs: 20,
    alertAfterMs: 500,
  },
  hook: (stage) => {
    if (stage === request.stage) die()
    if (stage === request.failAt) throw new Error(`injected ${stage}`)
  },
})
if (request.operation === "recover") await orchestrator.recover()
else if (request.operation === "promote") await orchestrator.promote("api", "sha256:next")
else if (request.operation === "retire") await orchestrator.retire("api")
else await orchestrator.rollback("api")
