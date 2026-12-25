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
// exit code is part of its contract (see EXIT).
import { readFileSync, writeSync } from "node:fs"
import { basename, join } from "node:path"
import { parseArgs } from "node:util"

import { recordInitialState } from "./bootstrap.mts"
import type { ComposeModel } from "./compose-spec.mts"
import { ConfigurationError, readConfig, type DeployConfig } from "./config.mts"
import { observeHealth } from "./health.mts"
import { HostNginxController } from "./host-nginx.mts"
import { NginxEdgeOrchestrator, type EdgeSlotInstance } from "./nginx.mts"
import {
  composeSecrets,
  loadComposeModel,
  redact,
  releaseMetadataOf,
  releaseSpec,
  repositoryOf,
  workerHealthUrl,
  type ReleaseMetadata,
} from "./release.mts"
import { DockerEdgeSlotRuntime, DockerWorkerRuntime, execDocker, slotFilters } from "./runtime.mts"
import {
  DEPLOYMENT_LOCKED,
  OrchestratorError,
  SERVICES,
  StateStore,
  isService,
  type Service,
  type Slot,
  type SlotRecord,
} from "./state.mts"
import { overdueIn, readStatus } from "./status.mts"
import { WorkerOrchestrator, type WorkerInstance } from "./worker.mts"

export const EXIT = {
  // Done, and every service that the operation could affect answers.
  ok: 0,
  // The operation failed or was refused. The error says whether something changed.
  failed: 1,
  // Wrong arguments or configuration. Nothing was done.
  usage: 2,
  // The operation ended, but a service is down, an alert was raised, a slot drains past its second
  // limit or a container that nothing uses is still running.
  attention: 3,
  // Another operation holds the deployment lock. Nothing was done.
  locked: 75,
} as const
type Outcome = keyof typeof EXIT

const DEFAULT_CONFIG = "/etc/portfolio/deploy.json"
export const COMMANDS = ["status", "init", "promote", "rollback", "retire", "recover"] as const

type Request = { readonly config: string } & (
  | { readonly command: "status" | "init" | "recover" }
  | { readonly command: "retire"; readonly service?: Service }
  | { readonly command: "rollback"; readonly service: Service }
  | { readonly command: "promote"; readonly service: Service; readonly digest: string }
)

class UsageError extends Error {}

export const parseRequest = (args: readonly string[]): Request => {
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
    return { command, config }
  }
  if (service === undefined && command === "retire") return { command, config }
  if (service === undefined || !isService(service)) {
    throw new UsageError(`${command} needs one of the services ${SERVICES.join(", ")}`)
  }
  if (command !== "promote") return { command, service, config }
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new UsageError("promote needs the full digest of the image: sha256:<64 hex digits>")
  }
  return { command, service, digest, config }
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
  // Throws when the Compose file could not be rendered.
  readonly model: () => ComposeModel
  readonly healthUrl: string | undefined
  readonly onLog: Report
  readonly onAlert: Report
}

const assemble = ({ config, model, healthUrl, onLog, onAlert }: Context) => {
  const { dockerContext: context, environmentId, nginx, timing } = config
  const store = new StateStore({ directory: config.stateDirectory })
  const metadata = new Map<string, ReleaseMetadata>()
  const prepare = async (service: Service, slot: Slot, digest: string): Promise<void> => {
    const image = `${repositoryOf(model(), service, slot)}@${digest}`
    metadata.set(digest, await releaseMetadataOf(context, image))
  }

  const edgeRuntime = new DockerEdgeSlotRuntime({
    context,
    environmentId,
    runSpec: (input) => releaseSpec(model(), input, metadata.get(input.digest)),
  })
  const startEdge = edgeRuntime.start.bind(edgeRuntime)
  edgeRuntime.start = async (input) => {
    await prepare(input.service, input.slot, input.digest)
    return startEdge(input)
  }
  const workerRuntime = new DockerWorkerRuntime({
    context,
    environmentId,
    runSpec: ({ slot, digest }) =>
      releaseSpec(model(), { service: "worker", slot, digest }, metadata.get(digest)),
    ...(healthUrl ? { healthUrl } : {}),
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
  const candidateVirtualDir = nginx.candidateVirtualDir || nginx.candidateDir
  const edge = new NginxEdgeOrchestrator({
    store,
    runtime: edgeRuntime,
    controller: new HostNginxController({
      binary: nginx.binary,
      configPath: nginx.configPath,
      pidFile: nginx.pidFile,
      ...(nginx.cgroup ? { cgroup: nginx.cgroup } : {}),
      command: nginx.command,
    }),
    paths: {
      portfolioDir: nginx.portfolioDir,
      portfolioVirtualDir: nginx.portfolioVirtualDir || nginx.portfolioDir,
      activeIncludeName: nginx.includeName,
      mainConfigPath: nginx.configFile || nginx.configPath,
      candidateDir: nginx.candidateDir,
      candidateVirtualDir,
      stagedDirs: nginx.stagedDirs.map((directory) => ({
        hostDir: directory,
        virtualDir: directory,
        candidateVirtualDir: join(candidateVirtualDir, basename(directory)),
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
  return { store, edge, worker, observe }
}

const withLock = async <T,>(
  store: StateStore,
  purpose: string,
  run: () => Promise<T>
): Promise<T> => {
  const release = await store.acquireLock(purpose)
  try {
    return await run()
  } finally {
    await release()
  }
}

type Ending = { readonly outcome: Outcome; readonly result: unknown }

const needsAttention = (result: {
  readonly alert: boolean
  readonly unavailable: readonly unknown[]
  readonly orphans?: readonly { readonly terminated: boolean }[]
}): boolean =>
  result.alert ||
  result.unavailable.length > 0 ||
  (result.orphans ?? []).some(({ terminated }) => !terminated)

const endingOf = (result: Parameters<typeof needsAttention>[0]): Ending => ({
  outcome: needsAttention(result) ? "attention" : "ok",
  result,
})

// The owner that the lock file describes, for the operator who was refused.
const lockOwner = (directory: string): unknown => {
  try {
    const { pid, purpose, at } = JSON.parse(
      readFileSync(join(directory, ".deploy.lock"), "utf8")
    ) as Record<string, unknown>
    return { pid, purpose, at }
  } catch {
    return undefined
  }
}

const failureOf = (error: unknown, directory: string): Ending => {
  const known = error instanceof OrchestratorError ? error : undefined
  const locked = known?.code === DEPLOYMENT_LOCKED
  return {
    outcome: locked ? "locked" : "failed",
    result: {
      code: known?.code ?? "unexpected",
      message: error instanceof Error ? error.message : String(error),
      details: { ...known?.details, ...(locked ? { owner: lockOwner(directory) } : {}) },
    },
  }
}

const execute = async (request: Request, context: Context): Promise<Ending> => {
  const { config, model } = context
  const { store, edge, worker, observe } = assemble(context)
  const includePath = join(config.nginx.portfolioDir, config.nginx.includeName)
  const attempt = (run: () => Promise<Ending>): Promise<Ending> =>
    run().catch((error: unknown) => failureOf(error, store.directory))

  switch (request.command) {
    case "promote":
      return attempt(async () => {
        const { service, digest } = request
        return endingOf(
          service === "worker" ? await worker.promote(digest) : await edge.promote(service, digest)
        )
      })
    case "rollback":
      return attempt(async () => {
        const { service } = request
        return endingOf(
          service === "worker" ? await worker.rollback() : await edge.rollback(service)
        )
      })
    case "recover":
      return attempt(async () => endingOf(await edge.recover()))
    case "retire": {
      // A service in trouble must not keep the others from being retired.
      const endings: (Ending & { readonly service: Service })[] = []
      for (const entry of request.service ? [request.service] : SERVICES) {
        const ending = await attempt(async () => {
          const result = entry === "worker" ? await worker.retire() : await edge.retire(entry)
          const overdue = overdueIn(await store.readService(entry), store.clock.now())
          const outcome = overdue.length > 0 || needsAttention(result) ? "attention" : "ok"
          return { outcome, result: { ...result, overdue } }
        })
        endings.push({ service: entry, ...ending })
      }
      const order: readonly Outcome[] = ["failed", "attention", "locked", "ok"]
      return {
        outcome:
          order.find((outcome) => endings.some((entry) => entry.outcome === outcome)) ?? "ok",
        result: endings,
      }
    }
    case "init":
      return attempt(async () => ({
        outcome: "ok",
        result: await withLock(store, "init", () =>
          recordInitialState({
            store,
            includePath,
            context: config.dockerContext,
            environmentId: config.environmentId,
            projectName: config.compose.projectName,
            model: model(),
            observe: (container) => observe(container.service, container),
          })
        ),
      }))
    case "status":
      return attempt(async () => {
        const services = await withLock(store, "status", () =>
          readStatus({
            store,
            includePath,
            observe: async (entry, record) => (await observe(entry, record)).health,
            occupants: (entry, slot) =>
              execDocker(config.dockerContext, [
                ...["ps", "--format", "{{.Names}}"],
                ...slotFilters(config.environmentId, entry, slot),
              ]).then(
                ({ stdout }) => stdout.split(/\s+/).filter(Boolean),
                () => undefined
              ),
          })
        )
        const healthy = services.every(({ problems }) => problems.length === 0)
        return { outcome: healthy ? "ok" : "attention", result: services }
      })
  }
}

const main = async (args: readonly string[]): Promise<number> => {
  let secrets: readonly string[] = []
  const report = (type: "log" | "alert") => (entry: Readonly<Record<string, unknown>>) =>
    write(2, { at: new Date().toISOString(), type, ...entry }, secrets)
  const finish = (ending: Ending, request?: Request): number => {
    const { outcome, result } = ending
    write(
      1,
      {
        ...(request ? { command: request.command } : {}),
        ...(request && "service" in request ? { service: request.service } : {}),
        outcome,
        [outcome === "ok" || outcome === "attention" || Array.isArray(result) ? "result" : "error"]:
          result,
      },
      secrets
    )
    return EXIT[outcome]
  }
  const crash = (error: unknown) => {
    // Without this, Node would print the error as it is.
    finish(failureOf(error, ""))
    process.exit(EXIT.failed)
  }
  process.on("uncaughtException", crash)
  process.on("unhandledRejection", crash)

  let request: Request
  let config: DeployConfig
  try {
    request = parseRequest(args)
    config = readConfig(request.config)
  } catch (error) {
    if (!(error instanceof UsageError || error instanceof ConfigurationError)) throw error
    return finish({ outcome: "usage", result: { code: "usage", message: error.message } })
  }

  // An operation has a deadline for each step and leaves the slots coherent when it ends or fails, so
  // it goes on without the terminal. Only SIGKILL stops it, and `recover` and `retire` repair that.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () =>
      report("log")({ event: "deploy.cli.signal-ignored", signal, command: request.command })
    )
  }

  const compose = await loadComposeModel(config).then(
    (model) => ({ model, error: undefined }),
    (error: unknown) => ({ model: undefined, error })
  )
  if (compose.model) secrets = composeSecrets(compose.model)
  else {
    const message = compose.error instanceof Error ? compose.error.message : String(compose.error)
    if (["init", "promote", "rollback"].includes(request.command)) {
      return finish({ outcome: "usage", result: { code: "compose_unavailable", message } }, request)
    }
    // The containers carry their own probe, so a repair must not depend on the file.
    report("log")({ event: "deploy.cli.compose-unavailable", error: message })
  }
  const model = (): ComposeModel => {
    if (!compose.model) throw compose.error
    return compose.model
  }
  try {
    const ending = await execute(request, {
      config,
      model,
      healthUrl: compose.model && workerHealthUrl(compose.model),
      onLog: report("log"),
      onAlert: report("alert"),
    })
    return finish(ending, request)
  } catch (error) {
    if (!(error instanceof ConfigurationError)) throw error
    return finish({ outcome: "usage", result: { code: "usage", message: error.message } }, request)
  }
}

// Only an import skips it. Comparing paths, or a Node without this property, would end in a silent 0.
if (import.meta.main !== false) process.exit(await main(process.argv.slice(2)))
