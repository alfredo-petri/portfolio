// Operator CLI of the slot orchestrator:
//
//   node infra/deploy/cli.mts [--config <file>] <command>
//
//   status                      what is recorded, what is loaded and what answers now
//   init                        records the containers in service, on the first installation only
//   promote <service> <digest>  starts the digest in the other slot and moves the service to it
//   rollback <service>          moves the service back to its previous slot or digest
//   retire [<service>]          finishes the retirement of draining slots; safe to repeat
//   recover                     repairs the edge after an operation that died or failed
//
// It prints one JSON line with the result to stdout, and logs and alerts as JSON lines to stderr. The
// exit code is part of its contract (see EXIT in command.mts).
import { writeSync } from "node:fs"
import { basename, join } from "node:path"
import { parseArgs } from "node:util"

import { recordInitialState } from "./bootstrap.mts"
import {
  COMMANDS,
  EXIT,
  HeldStateStore,
  failureOf,
  perform,
  type Ending,
  type Installation,
  type Request,
} from "./command.mts"
import type { ComposeModel } from "./compose-spec.mts"
import { ConfigurationError, readConfig, type DeployConfig } from "./config.mts"
import { observeHealth } from "./health.mts"
import { HostNginxController } from "./host-nginx.mts"
import {
  createCandidateDirectory,
  removeCandidateDirectory,
  sweepCandidateDirectories,
  type CandidateDirectory,
} from "./candidate.mts"
import { inspectInstallation } from "./inspection.mts"
import { NginxEdgeOrchestrator, type EdgeSlotInstance } from "./nginx.mts"
import {
  assertReleaseContainer,
  composeSecrets,
  envFileSecrets,
  loadComposeModel,
  redact,
  releaseMetadataOf,
  releaseSpec,
  repositoryOf,
  type ReleaseMetadata,
} from "./release.mts"
import { DockerEdgeSlotRuntime, DockerWorkerRuntime, occupantsOf } from "./runtime.mts"
import {
  SERVICES,
  StateStore,
  isService,
  type Service,
  type Slot,
  type SlotRecord,
} from "./state.mts"
import { WorkerOrchestrator, type WorkerInstance } from "./worker.mts"

const DEFAULT_CONFIG = "/etc/portfolio/deploy.json"
class UsageError extends Error {}

type Call = { readonly request: Request; readonly config: string }

export const parseCall = (args: readonly string[]): Call => {
  let parsed: { values: { config?: string }; positionals: string[] }
  try {
    parsed = parseArgs({
      args: [...args],
      options: { config: { type: "string" } },
      allowPositionals: true,
    })
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error))
  }
  const [name = "", service, digest = "", ...rest] = parsed.positionals
  const config = parsed.values.config ?? DEFAULT_CONFIG
  const command = COMMANDS.find((entry) => entry === name)
  if (!command) throw new UsageError(`expected one of the commands ${COMMANDS.join(", ")}`)
  const takes = { promote: 2, rollback: 1, retire: 1, recover: 0, init: 0, status: 0 }[command]
  if (rest.length > 0 || parsed.positionals.length - 1 > takes) {
    throw new UsageError(
      command === "recover"
        ? "recover takes no service: it repairs the whole edge. For the worker, use retire and promote"
        : `too many arguments for ${command}`
    )
  }
  if (command === "status" || command === "init" || command === "recover") {
    return { request: { command }, config }
  }
  if (service === undefined && command === "retire") return { request: { command }, config }
  if (service === undefined || !isService(service)) {
    throw new UsageError(`${command} needs one of the services ${SERVICES.join(", ")}`)
  }
  if (command !== "promote") return { request: { command, service }, config }
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new UsageError("promote needs the full digest of the image: sha256:<64 hex digits>")
  }
  return { request: { command, service, digest }, config }
}

// Losing the terminal or the reader of a pipe must not stop an operation halfway, so nothing that
// is written here may throw.
const write = (descriptor: 1 | 2, entry: object, secrets: readonly string[]): void => {
  const line = Buffer.from(`${JSON.stringify(redact(entry, secrets))}\n`)
  for (let written = 0, attempts = 0; written < line.length && attempts < 1_000; ) {
    try {
      written += writeSync(descriptor, line, written)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") return
      attempts++
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
    }
  }
}

type Report = (entry: Readonly<Record<string, unknown>>) => void

type Context = {
  readonly config: DeployConfig
  readonly command: Request["command"]
  // Throws when the Compose file could not be rendered.
  readonly model: () => ComposeModel
  readonly onLog: Report
  readonly onAlert: Report
}

const assemble = ({ config, command, model, onLog, onAlert }: Context): Installation => {
  const { dockerContext: context, environmentId, nginx, timing } = config
  const store = new HeldStateStore({ directory: config.stateDirectory })
  const metadata = new Map<string, ReleaseMetadata>()
  const prepare = async (service: Service, slot: Slot, digest: string): Promise<void> => {
    const image = `${repositoryOf(model(), service, slot)}@${digest}`
    metadata.set(digest, await releaseMetadataOf(context, image))
  }

  const slots = { context, environmentId, projectName: config.compose.projectName }
  const edgeRuntime = new DockerEdgeSlotRuntime({
    ...slots,
    runSpec: (input) => releaseSpec(model(), input, metadata.get(input.digest)),
  })
  const startEdge = edgeRuntime.start.bind(edgeRuntime)
  edgeRuntime.start = async (input) => {
    await prepare(input.service, input.slot, input.digest)
    return startEdge(input)
  }
  const workerRuntime = new DockerWorkerRuntime({
    ...slots,
    runSpec: ({ slot, digest }) =>
      releaseSpec(model(), { service: "worker", slot, digest }, metadata.get(digest)),
  })
  const startWorker = workerRuntime.start.bind(workerRuntime)
  workerRuntime.start = async (input) => {
    await prepare("worker", input.slot, input.digest)
    return startWorker(input)
  }

  const stagedNames = nginx.stagedDirs.map((directory) => basename(directory))
  if (new Set(stagedNames).size !== stagedNames.length) {
    throw new ConfigurationError("nginx.stagedDirs must not repeat a directory name")
  }
  let candidate: CandidateDirectory | undefined
  const candidateDir = (): string => {
    if (!candidate) throw new Error("the candidate directory was not prepared by the operation")
    return candidate.path
  }
  // Inside the Nginx view: the base says where it sees the state directory, or the same path here.
  const candidateVirtualDir = (): string =>
    join(nginx.candidateVirtualDir || config.stateDirectory, basename(candidateDir()))
  const controller = new HostNginxController({
    binary: nginx.binary,
    configPath: nginx.configPath,
    pidFile: nginx.pidFile,
    ...(nginx.cgroup ? { cgroup: nginx.cgroup } : {}),
    command: nginx.command,
  })
  const edge = new NginxEdgeOrchestrator({
    store,
    runtime: edgeRuntime,
    admit: (instance) => assertReleaseContainer(context, instance),
    controller,
    paths: {
      portfolioDir: nginx.portfolioDir,
      portfolioVirtualDir: nginx.portfolioVirtualDir || nginx.portfolioDir,
      activeIncludeName: nginx.includeName,
      mainConfigPath: nginx.configFile || nginx.configPath,
      get candidateDir() {
        return candidateDir()
      },
      get candidateVirtualDir() {
        return candidateVirtualDir()
      },
      stagedDirs: nginx.stagedDirs.map((directory) => ({
        hostDir: directory,
        virtualDir: directory,
        get candidateVirtualDir() {
          return join(candidateVirtualDir(), basename(directory))
        },
      })),
    },
    timing,
    onLog,
    onAlert,
  })
  const worker = new WorkerOrchestrator({
    store,
    runtime: workerRuntime,
    timing: {
      startupTimeoutMs: timing.startupTimeoutMs,
      drainTimeoutMs: timing.workerDrainTimeoutMs,
      alertAfterMs: timing.alertAfterMs,
    },
    onLog,
    onAlert,
  })
  const observe = (
    service: Service,
    record: Pick<SlotRecord, "slot" | "generation"> & {
      readonly digest: string | null
      readonly containerId: string | null
    }
  ) => {
    const { slot, generation, digest, containerId } = record
    const instance = { slot, generation, digest: digest ?? "", containerId: containerId ?? "" }
    return service === "worker"
      ? observeHealth<WorkerInstance>(
          workerRuntime,
          { ...instance, service },
          timing.startupTimeoutMs
        )
      : observeHealth<EdgeSlotInstance>(
          edgeRuntime,
          { ...instance, service },
          timing.startupTimeoutMs
        )
  }
  const includePath = join(nginx.portfolioDir, nginx.includeName)
  const workers = () => controller.workers(timing.reloadTimeoutMs)
  return {
    store: new StateStore({
      directory: config.stateDirectory,
      lateCommandTimeoutMs: timing.lateCommandTimeoutMs,
    }),
    edge,
    worker,
    recordInitialState: async () => {
      const recorded = await recordInitialState({
        ...{ ...slots, store, includePath, workers, model: model() },
        observe: (container) => observe(container.service, container),
      })
      onLog({ event: "deploy.cli.initial-state-recorded", ...recorded })
      return recorded
    },
    start: async () => {
      if (command === "status") return
      const { removed, kept } = sweepCandidateDirectories(config.stateDirectory)
      for (const path of removed) onLog({ event: "deploy.cli.candidate-removed", path })
      for (const path of kept) onLog({ event: "deploy.cli.candidate-kept", path })
      candidate = createCandidateDirectory(config.stateDirectory)
    },
    end: async () => {
      if (!candidate) return
      const own = candidate
      candidate = undefined
      if (!removeCandidateDirectory(own)) {
        onLog({ event: "deploy.cli.candidate-kept", path: own.path })
      }
    },
    inspect: () =>
      inspectInstallation({
        ...{ store, includePath, workers, observe },
        occupants: (service, slot) => occupantsOf(slots, service, slot),
      }),
  }
}

// The sealed release manifest does not exist yet, so nothing ties the digest to an approved release.
const UNVERIFIED_RELEASE = {
  code: "release_manifest_not_verified",
  message:
    "the digest was not checked against a sealed release manifest; compare it by hand with the approved release",
}

const main = async (args: readonly string[]): Promise<number> => {
  let secrets: readonly string[] = []
  const report = (type: "log" | "alert") => (entry: Readonly<Record<string, unknown>>) =>
    write(2, { at: new Date().toISOString(), type, ...entry }, secrets)
  const finish = (ending: Ending, request?: Request): number => {
    write(
      1,
      {
        ...request,
        ...ending,
        ...(request?.command === "promote" ? { warnings: [UNVERIFIED_RELEASE] } : {}),
      },
      secrets
    )
    return EXIT[ending.outcome]
  }
  const misuse = (code: string, message: string, request?: Request): number =>
    finish({ outcome: "usage", error: { code, message, details: {} } }, request)
  const crash = (error: unknown) => {
    // Without this, Node would print the error as it is.
    finish({ outcome: "failed", error: failureOf(error) })
    process.exit(EXIT.failed)
  }
  process.on("uncaughtException", crash)
  process.on("unhandledRejection", crash)

  let request: Request
  let config: DeployConfig
  try {
    const call = parseCall(args)
    request = call.request
    config = readConfig(call.config)
  } catch (error) {
    if (!(error instanceof UsageError || error instanceof ConfigurationError)) throw error
    return misuse("usage", error.message)
  }

  // An operation has a deadline for each step and leaves the slots coherent when it ends or fails, so
  // it goes on without the terminal. Only SIGKILL stops it, and `recover` and `retire` repair that.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const) {
    process.on(signal, () =>
      report("log")({ event: "deploy.cli.signal-ignored", signal, command: request.command })
    )
  }

  secrets = envFileSecrets(config)
  const compose = await loadComposeModel(config).then(
    (model) => ({ model, error: undefined }),
    (error: unknown) => ({ model: undefined, error })
  )
  if (compose.model) secrets = composeSecrets(compose.model, secrets)
  else {
    const message = compose.error instanceof Error ? compose.error.message : String(compose.error)
    if (["init", "promote", "rollback"].includes(request.command)) {
      return misuse("compose_unavailable", message, request)
    }
    // The containers carry their own probe, so a repair must not depend on the file.
    report("log")({ event: "deploy.cli.compose-unavailable", error: message })
  }
  const model = (): ComposeModel => {
    if (!compose.model) throw compose.error
    return compose.model
  }
  let installation: Installation
  try {
    installation = assemble({
      config,
      command: request.command,
      model,
      onLog: report("log"),
      onAlert: report("alert"),
    })
  } catch (error) {
    if (!(error instanceof ConfigurationError)) throw error
    return misuse("usage", error.message, request)
  }
  return finish(await perform(request, installation), request)
}

// Only an import skips it. Comparing paths, or a Node without this property, would end in a silent 0.
if (import.meta.main !== false) process.exit(await main(process.argv.slice(2)))
