// Runs one worker operation with the real Docker adapter and exits, like edge-operator.mts.
// `killAt: "removal"` ends the process with SIGKILL when it is about to remove the retired worker.
import { DockerWorkerRuntime, runDocker, type DockerRunSpec } from "../../runtime.mts"
import { StateStore } from "../../state.mts"
import { WorkerOrchestrator } from "../../worker.mts"
import { NODE_IMAGE } from "./deploy-env.mts"

export type WorkerOperatorRequest = {
  readonly digest: string
  readonly killAt?: "removal"
  // Stops the new worker with SIGKILL right after the old one was signalled.
  readonly stopNewAfterSignal?: true
  readonly context: string
  readonly environmentId: string
  readonly stateDirectory: string
}

export const workerSpec = (): DockerRunSpec => ({
  image: NODE_IMAGE,
  entrypoint: "node",
  command: [
    "-e",
    'require("node:http").createServer((_, r) => r.end("ok")).listen(9464, "127.0.0.1"); process.on("SIGTERM", () => process.exit(0))',
  ],
  network: "none",
})

if (process.argv[1] === import.meta.filename) {
  const request = JSON.parse(process.argv[2] ?? "{}") as WorkerOperatorRequest
  const { context, environmentId } = request
  const runtime = new DockerWorkerRuntime({ context, environmentId, runSpec: workerSpec })
  const store = new StateStore({ directory: request.stateDirectory })
  const { slots } = await store.readService("worker")
  const old = slots.a.state === "active" ? slots.a.containerId : slots.b.containerId
  const removeStopped = runtime.removeStopped.bind(runtime)
  runtime.removeStopped = async (input) => {
    if (request.killAt && old && input.recorded.includes(old)) process.kill(process.pid, "SIGKILL")
    return removeStopped(input)
  }
  const signalTerm = runtime.signalTerm.bind(runtime)
  runtime.signalTerm = async (instance) => {
    await signalTerm(instance)
    if (request.stopNewAfterSignal) {
      runDocker(context, ["kill", "--signal", "SIGKILL", runtime.containers.at(-1) ?? ""])
    }
  }
  const result = await new WorkerOrchestrator({
    store,
    runtime,
    timing: { startupTimeoutMs: 15_000, drainTimeoutMs: 10_000 },
  }).promote(request.digest)
  process.stdout.write(`${JSON.stringify(result)}\n`)
}
