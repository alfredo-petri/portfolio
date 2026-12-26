// Real Docker adapters for the deployment orchestrator (Spec 004, 8.4; T15/T32/T43).
// They never touch host systemd, host Nginx, host firewall or host networks: each command uses the
// explicit disposable Docker context passed by the caller.
import { randomBytes } from "node:crypto"
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { isSameContainer, referenceTo, type KnownContainer } from "./container-identity.mts"
import type {
  CommandResult,
  EdgeSlotInstance,
  EdgeSlotRuntime,
  NginxController,
  NginxWorkerGeneration,
} from "./nginx.mts"
import { runProcess, runProcessSync, type ProcessResult } from "./process.mts"
import {
  ORPHAN_SLOT_CONTAINER,
  OrchestratorError,
  SLOT_OBSERVATION_FAILED,
  type ContainerCleanup,
  type EdgeService,
  type Service,
  type Slot,
} from "./state.mts"
import type { WorkerExit, WorkerInstance, WorkerRuntime } from "./worker.mts"

const cleanEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env }
  delete env.DOCKER_HOST
  return env
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const redactDiagnosticText = (text: string, secrets: readonly string[]): string => {
  let output = text
  for (const secret of secrets) {
    if (secret.length >= 6) output = output.split(secret).join("[redacted]")
  }
  output = output.replace(/postgres(?:ql)?:\/\/[^@\s"']+@/gi, "postgres://[redacted]@")
  output = output.replace(
    /\b([A-Z0-9_]*(?:SECRET|PASSWORD|TOKEN|PRIVATE_KEY|DATABASE_URL)=)[^\s"']+/g,
    "$1[redacted]"
  )
  return output.slice(-4000)
}

const diagnosticCommands = (container: string): readonly (readonly string[])[] => [
  [
    "inspect",
    "--format",
    "status={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} restarts={{.RestartCount}}",
    container,
  ],
  ["logs", "--tail", "40", container],
]

const formatDiagnostics = (
  container: string,
  [state, logs]: readonly DockerResult[],
  secrets: readonly string[] | undefined
): string => {
  const stateText = `${state?.stdout ?? ""}${state?.stderr ?? ""}`.trim() || "inspect failed"
  const logText = secrets
    ? redactDiagnosticText(`${logs?.stdout ?? ""}${logs?.stderr ?? ""}`, secrets).trim()
    : "logs omitted: the container secrets could not be read to redact them"
  return `container=${container} ${stateText}${logText ? `\n${logText}` : ""}`
}

export const containerDiagnostics = (
  context: string,
  container: string,
  secrets: readonly string[] = []
): string =>
  formatDiagnostics(
    container,
    diagnosticCommands(container).map((args) =>
      runDocker(context, args, { allowFailure: true, timeout: 10_000 })
    ),
    secrets
  )

// The container itself is the only source of its secrets, so any process can redact its output.
const containerSecrets = async (
  context: string,
  container: string
): Promise<readonly string[] | undefined> => {
  try {
    const result = await execDocker(
      context,
      ["inspect", "--format", "{{json .Config.Env}}", container],
      { timeout: 10_000 }
    )
    const entries = (JSON.parse(result.stdout) as string[] | null) ?? []
    return envSecrets(
      Object.fromEntries(
        entries.map((entry) => {
          const separator = entry.indexOf("=")
          return [entry.slice(0, separator), entry.slice(separator + 1)]
        })
      )
    )
  } catch {
    return undefined
  }
}

const collectDiagnostics = async (context: string, container: string): Promise<string> => {
  try {
    const secrets = await containerSecrets(context, container)
    const results: DockerResult[] = []
    for (const args of diagnosticCommands(container)) {
      results.push(await execDocker(context, args, { allowFailure: true, timeout: 10_000 }))
    }
    return formatDiagnostics(container, results, secrets)
  } catch (error) {
    return `container=${container} diagnostics unavailable: ${errorText(error)}`
  }
}

export const uniqueContainerName = (prefix: string, purpose: string): string =>
  `${prefix}-${purpose}-${process.pid}-${Date.now()}-${randomBytes(3).toString("hex")}`

type DockerResult = ProcessResult

type DockerCommandOptions = {
  readonly allowFailure?: boolean
  readonly timeout?: number
  readonly secrets?: readonly string[]
}

const checkedResult = (
  args: readonly string[],
  result: DockerResult,
  options: DockerCommandOptions
): DockerResult => {
  if (options.allowFailure || result.status === 0) return result
  const secrets = options.secrets ?? []
  throw new Error(
    `docker ${redactDiagnosticText(args.join(" "), secrets)} failed (${result.status}): ${redactDiagnosticText(
      result.stderr || result.stdout,
      secrets
    )}`
  )
}

// Blocks the event loop: only for final cleanup and test setup. Deployment commands use
// execDocker, so their deadlines and timers keep running.
export const runDocker = (
  context: string,
  args: readonly string[],
  options: DockerCommandOptions = {}
): DockerResult => {
  const result = runProcessSync("docker", ["--context", context, ...args], {
    env: cleanEnv(),
    timeoutMs: options.timeout ?? 60_000,
  })
  if (result.error) {
    throw new Error(redactDiagnosticText(result.error.message, options.secrets ?? []))
  }
  return checkedResult(
    args,
    { status: result.status, stdout: result.stdout, stderr: result.stderr },
    options
  )
}

export const execDocker = async (
  context: string,
  args: readonly string[],
  options: DockerCommandOptions = {}
): Promise<DockerResult> => {
  const result = await runProcess("docker", ["--context", context, ...args], {
    env: cleanEnv(),
    timeoutMs: options.timeout ?? 60_000,
    label: `docker ${args[0] ?? ""}`,
  }).catch((error: unknown) => {
    throw new Error(redactDiagnosticText(errorText(error), options.secrets ?? []))
  })
  return checkedResult(args, result, options)
}

export type DockerNginxControllerOptions = {
  readonly context: string
  readonly container: string
  readonly pidFile?: string
}

export class DockerNginxController implements NginxController {
  private readonly options: DockerNginxControllerOptions
  private readonly pidFile: string

  constructor(options: DockerNginxControllerOptions) {
    this.options = options
    this.pidFile = options.pidFile ?? "/tmp/nginx.pid"
  }

  private async exec(args: readonly string[], timeoutMs?: number): Promise<CommandResult> {
    const result = await execDocker(
      this.options.context,
      ["exec", this.options.container, ...args],
      { allowFailure: true, ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}) }
    )
    return {
      ok: result.status === 0,
      output: `${result.stdout}${result.stderr}`.trim(),
    }
  }

  async testCandidate(configPath: string, timeoutMs?: number): Promise<CommandResult> {
    return this.exec(["nginx", "-t", "-c", configPath], timeoutMs)
  }

  async testActive(timeoutMs?: number): Promise<CommandResult> {
    return this.exec(["nginx", "-t"], timeoutMs)
  }

  async reload(timeoutMs?: number): Promise<CommandResult> {
    return this.exec(["nginx", "-s", "reload"], timeoutMs)
  }

  async workers(timeoutMs?: number): Promise<NginxWorkerGeneration> {
    // The master state is read before the process list: every worker forked by a configuration
    // cycle that had finished by then is already in the list.
    const script = `master=$(cat ${this.pidFile}) || exit 1; echo "MASTER:$master"; grep -E '^(SigPnd|ShdPnd|SigBlk):' /proc/$master/status || exit 1; ps -eo pid,ppid,args`
    const result = await this.exec(["sh", "-c", script], timeoutMs)
    if (!result.ok) throw new Error(`cannot inspect Nginx workers: ${result.output}`)
    const masterMatch = /^MASTER:(\d+)$/m.exec(result.output)
    if (!masterMatch) throw new Error("cannot read Nginx master PID from pid file")
    const masterPid = Number(masterMatch[1])
    const workerPids: number[] = []
    const activeWorkerPids: number[] = []
    for (const line of result.output.split("\n")) {
      // Workers are matched by title, not by parent: a killed or replaced master leaves workers
      // behind that still serve the configuration they loaded.
      const match = /^\s*(\d+)\s+(\d+)\s+nginx: worker process(.*)$/.exec(line)
      if (!match) continue
      const pid = Number(match[1])
      workerPids.push(pid)
      if (!match[3]?.includes("shutting down")) activeWorkerPids.push(pid)
    }
    return { masterPid, masterIdle: masterIsIdle(result.output), workerPids, activeWorkerPids }
  }
}

// The Nginx master keeps its signals blocked while it runs and unblocks them only inside
// sigsuspend(), after acting on everything it had received. An empty blocked mask without a pending
// signal therefore proves that each SIGHUP sent before this reading was fully applied (or rejected),
// including the fork of its workers. A slow or late reload shows a blocked mask or a pending SIGHUP.
export const masterIsIdle = (status: string): boolean =>
  ["SigPnd", "ShdPnd", "SigBlk"].every((field) => new RegExp(`^${field}:\\s*0+$`, "m").test(status))

export type DockerFileMount = {
  readonly source: string
  readonly target: string
  readonly readOnly?: boolean
}

export type DockerRunSpec = {
  readonly image: string
  readonly entrypoint?: string
  readonly command?: readonly string[]
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly mounts?: readonly DockerFileMount[]
  readonly tmpfs?: readonly string[]
  // More than one is accepted by Docker 25 or later.
  readonly network?: string | readonly string[]
  // For example "unless-stopped". A SIGTERM sent through Docker also ends the restarts.
  readonly restart?: string
  readonly cpus?: number
  // Bytes, or a number with a unit that Docker accepts.
  readonly memory?: string
  readonly logging?: {
    readonly driver: string
    readonly options: Readonly<Record<string, string>>
  }
  readonly stopTimeoutSeconds?: number
  readonly workdir?: string
  readonly user?: string
  readonly init?: boolean
  readonly readOnly?: boolean
  readonly capDrop?: readonly string[]
  readonly securityOpt?: readonly string[]
  readonly labels?: Readonly<Record<string, string>>
}

const probeTimeout = (deadline: number): number =>
  Math.max(1, Math.min(5_000, deadline - Date.now()))

const sensitiveEnvKey = /(?:SECRET|PASSWORD|TOKEN|PRIVATE_KEY|DATABASE_URL|API_KEY)/i

const envSecrets = (env: Readonly<Record<string, string | undefined>> | undefined): string[] =>
  Object.entries(env ?? {}).flatMap(([key, value]) =>
    value !== undefined && sensitiveEnvKey.test(key) && value.length >= 6 ? [value] : []
  )

export const dockerCreateArgs = (
  containerName: string,
  spec: DockerRunSpec,
  envFile: string | undefined
): string[] => {
  const args = ["create", "--name", containerName]
  if (spec.init) args.push("--init")
  if (spec.readOnly) args.push("--read-only")
  if (spec.user) args.push("--user", spec.user)
  if (spec.workdir) args.push("--workdir", spec.workdir)
  for (const network of [spec.network ?? []].flat()) args.push("--network", network)
  if (spec.restart) args.push("--restart", spec.restart)
  if (spec.cpus !== undefined) args.push("--cpus", String(spec.cpus))
  if (spec.memory) args.push("--memory", spec.memory)
  if (spec.logging) {
    args.push("--log-driver", spec.logging.driver)
    for (const [key, value] of Object.entries(spec.logging.options)) {
      args.push("--log-opt", `${key}=${value}`)
    }
  }
  if (spec.stopTimeoutSeconds !== undefined) {
    args.push("--stop-timeout", String(spec.stopTimeoutSeconds))
  }
  if (spec.entrypoint) args.push("--entrypoint", spec.entrypoint)
  for (const cap of spec.capDrop ?? []) args.push("--cap-drop", cap)
  for (const option of spec.securityOpt ?? []) args.push("--security-opt", option)
  for (const mount of spec.mounts ?? []) {
    // Unlike -v, it fails when the source is missing instead of creating an empty directory.
    const { source, target, readOnly } = mount
    args.push(
      "--mount",
      `type=bind,source=${source},target=${target}${readOnly ? ",readonly" : ""}`
    )
  }
  for (const tmpfs of spec.tmpfs ?? []) args.push("--tmpfs", tmpfs)
  if (envFile) args.push("--env-file", envFile)
  for (const [key, value] of Object.entries(spec.labels ?? {})) {
    args.push("--label", `${key}=${value}`)
  }
  args.push(spec.image)
  if (spec.command && spec.command.length > 0) args.push(...spec.command)
  return args
}

// Undefined only when there is no such process. Failing to read about one proves nothing.
const processStartTime = (pid: string): string | undefined => {
  let raw: string
  try {
    raw = readFileSync(`/proc/${pid}/stat`, "utf8")
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined
    throw error
  }
  return raw.slice(raw.lastIndexOf(")") + 2).split(" ")[19]
}

const processNamespace = (): { readonly boot: string; readonly pid: string } => ({
  boot: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").slice(0, 8),
  pid: readlinkSync("/proc/self/ns/pid").replace(/\D/g, ""),
})

const ENV_DIRECTORY = /^portfolio-p3o-env-([0-9a-f]{8})-(\d+)-(\d+)-(\d+)-[A-Za-z0-9]{6}$/

// The directory name identifies its owner process, so a later start can tell an abandoned env-file
// from one that another process is still handing to `docker create`.
const createEnvDirectory = (): string => {
  const { boot, pid } = processNamespace()
  const start = processStartTime(String(process.pid)) ?? "0"
  return mkdtempSync(join(tmpdir(), `portfolio-p3o-env-${boot}-${pid}-${process.pid}-${start}-`))
}

// Removes env-files left by a process killed during `docker create`. Only private directories of this
// user whose owner is proven dead are touched; anything undecidable stays.
export const sweepAbandonedEnvFiles = (): string[] => {
  const current = processNamespace()
  const removed: string[] = []
  for (const entry of readdirSync(tmpdir())) {
    const match = ENV_DIRECTORY.exec(entry)
    if (!match) continue
    const [, boot, namespace, pid = "", start] = match
    const path = join(tmpdir(), entry)
    try {
      const abandoned =
        boot !== current.boot || (namespace === current.pid && processStartTime(pid) !== start)
      if (!abandoned) continue
      const stats = lstatSync(path)
      if (!stats.isDirectory() || stats.uid !== process.getuid?.() || stats.mode & 0o077) continue
      rmSync(path, { recursive: true, force: true })
      removed.push(path)
    } catch {
      // Another start may be sweeping the same directory, or nothing is known about the owner; the
      // next one tries again.
    }
  }
  return removed
}

const createContainer = async (
  context: string,
  containerName: string,
  spec: DockerRunSpec
): Promise<void> => {
  sweepAbandonedEnvFiles()
  const entries = Object.entries(spec.env ?? {}).filter(
    (entry): entry is [string, string] => entry[1] !== undefined
  )
  const secrets = envSecrets(spec.env)
  if (entries.length === 0) {
    await execDocker(context, dockerCreateArgs(containerName, spec, undefined), { secrets })
    return
  }
  for (const [key, value] of entries) {
    if (value.includes("\n") || value.includes("\r")) {
      throw new Error(`environment value for ${key} must not contain a newline`)
    }
  }
  const directory = createEnvDirectory()
  try {
    const envFile = join(directory, "env")
    writeFileSync(envFile, `${entries.map(([key, value]) => `${key}=${value}`).join("\n")}\n`, {
      mode: 0o600,
    })
    chmodSync(envFile, 0o600)
    await execDocker(context, dockerCreateArgs(containerName, spec, envFile), { secrets })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

type ContainerState = {
  readonly status: string
  readonly exitCode: number | null
  readonly restartCount: number
  readonly startedAt: number
}

// Undefined only when Docker answers that the container does not exist. Any other failure throws:
// not being able to look is never evidence that a container stopped.
const inspectContainer = async (
  context: string,
  container: string,
  timeout = 60_000
): Promise<ContainerState | undefined> => {
  const result = await execDocker(
    context,
    [
      "inspect",
      "--format",
      "{{.State.Status}}|{{.State.ExitCode}}|{{.RestartCount}}|{{.State.StartedAt}}",
      container,
    ],
    { allowFailure: true, timeout }
  )
  if (result.status !== 0) {
    if (/No such object|No such container/i.test(result.stderr)) return undefined
    throw new Error(`docker inspect ${container} failed: ${result.stderr.trim()}`)
  }
  const [status = "", exit = "", restarts = "", started = ""] = result.stdout.trim().split("|")
  return {
    status,
    exitCode: /^-?\d+$/.test(exit) ? Number(exit) : null,
    restartCount: Number(restarts) || 0,
    startedAt: Date.parse(started) || 0,
  }
}

const STOPPED_STATES = ["exited", "dead", "created"] as const

// Paused and restarting containers are not stopped: they hold the slot and may come back.
const isStopped = (state: ContainerState | undefined): boolean =>
  !state || (STOPPED_STATES as readonly string[]).includes(state.status)

const LABEL = "io.portfolio.p3o"
export const READY_COMMAND_LABEL = `${LABEL}.ready-command`

export const slotLabels = (
  environmentId: string,
  input: { service: Service; slot: Slot; digest: string; generation: number }
): Record<string, string> => ({
  [`${LABEL}.environment`]: environmentId,
  [`${LABEL}.service`]: input.service,
  [`${LABEL}.slot`]: input.slot,
  [`${LABEL}.digest`]: input.digest,
  [`${LABEL}.generation`]: String(input.generation),
})

export const slotFilters = (environmentId: string, service: Service, slot?: Slot): string[] =>
  [
    `label=${LABEL}.environment=${environmentId}`,
    `label=${LABEL}.service=${service}`,
    ...(slot ? [`label=${LABEL}.slot=${slot}`] : []),
  ].flatMap((filter) => ["--filter", filter])

const requireEnvironmentId = (environmentId: string): void => {
  if (typeof environmentId !== "string" || environmentId.trim() === "") {
    throw new Error("the Docker slot runtime requires a non-empty environmentId")
  }
}

// True when the probe itself could not run, as opposed to running and reporting an unready slot.
const probeDidNotRun = (result: DockerResult): boolean =>
  result.status === null ||
  [125, 126, 127].includes(result.status) ||
  /Error response from daemon|Cannot connect to the Docker daemon|error during connect/i.test(
    result.stderr
  )

// Docker itself takes a container that has run for this long as recovered from its restarts.
const STABLE_UPTIME_MS = 10_000

const waitContainerReady = async (options: {
  readonly context: string
  readonly container: string
  readonly kind: "edge" | "worker"
  readonly command: (timeoutMs: number) => Promise<readonly string[]>
  readonly timeoutMs: number
  readonly pollIntervalMs: number
}): Promise<boolean> => {
  const { context, container, kind, timeoutMs } = options
  const deadline = Date.now() + timeoutMs
  // What fails with less time than this failed because the window was ending, and proves nothing.
  const conclusiveMs = Math.min(1_000, timeoutMs / 2)
  let notReady: string | undefined
  let obstacle: string | undefined
  const observe = async (): Promise<"ready" | "stopped" | "pending"> => {
    const state = await inspectContainer(context, container, probeTimeout(deadline))
    if (!state || isStopped(state)) return "stopped"
    if (state.status !== "running") {
      notReady = `it is ${state.status}`
      return "pending"
    }
    const command = await options.command(probeTimeout(deadline))
    const limit = probeTimeout(deadline)
    let probe: DockerResult
    try {
      probe = await execDocker(context, ["exec", container, ...command], {
        allowFailure: true,
        timeout: limit,
      })
    } catch (error) {
      if (!/timed out/.test(errorText(error))) throw error
      if (limit >= conclusiveMs) notReady = "the probe did not answer"
      return "pending"
    }
    if (probeDidNotRun(probe)) throw new Error(`the probe did not run (${probe.status})`)
    if (probe.status !== 0) {
      notReady = `the probe failed (${probe.status})`
      return "pending"
    }
    const after = await inspectContainer(context, container, probeTimeout(deadline))
    if (!after || isStopped(after)) return "stopped"
    if (after.restartCount > 0 && Date.now() - after.startedAt < STABLE_UPTIME_MS) {
      notReady = `it restarted ${after.restartCount} time(s) and has not been stable yet`
      return "pending"
    }
    return "ready"
  }
  while (Date.now() < deadline) {
    const conclusive = deadline - Date.now() >= conclusiveMs
    let outcome: "ready" | "stopped" | "pending" = "pending"
    try {
      outcome = await observe()
    } catch (error) {
      if (error instanceof OrchestratorError) throw error
      if (conclusive) obstacle = errorText(error)
    }
    if (outcome === "ready") return true
    if (outcome === "stopped") {
      throw new Error(
        `${kind} container exited before readiness: ${await collectDiagnostics(context, container)}`
      )
    }
    await sleep(options.pollIntervalMs)
  }
  if (notReady === undefined) {
    throw new OrchestratorError(
      SLOT_OBSERVATION_FAILED,
      `could not probe the ${kind} container ${container}: ${obstacle ?? "no probe finished"}`,
      { containerId: container }
    )
  }
  throw new Error(
    `${kind} container did not become ready in ${timeoutMs} ms, ${notReady}: ${await collectDiagnostics(context, container)}`
  )
}

// Without -f Docker itself refuses to remove a container that is not stopped, whatever was observed
// before. Labels only list what is there: what is removed is what `recorded` names, which may predate
// the labels, or what the intent of its slot claims.
const removeStoppedContainers = async (
  context: string,
  environmentId: string,
  filters: readonly string[],
  input: {
    readonly keep: readonly string[]
    readonly recorded: readonly string[]
    readonly intentSlots?: readonly string[]
  }
): Promise<ContainerCleanup> => {
  const removed: { containerId: string; diagnostic: string }[] = []
  const failures: { containerId: string | null; error: string }[] = []
  const leftBehind: { containerId: string; name: string; slot?: string }[] = []
  const among = (references: Iterable<string>, container: KnownContainer) =>
    [...references].find((recorded) => isSameContainer(recorded, container))
  const targets = new Set(input.recorded.filter((id) => !input.keep.includes(id)))
  try {
    const format = ["{{.ID}}", "{{.Names}}"]
      .concat(["slot", "environment", "service"].map((label) => `{{.Label "${LABEL}.${label}"}}`))
      .join("|")
    const listed = await execDocker(context, [
      "ps",
      "-a",
      "--no-trunc",
      "--format",
      format,
      ...filters,
      ...STOPPED_STATES.flatMap((status) => ["--filter", `status=${status}`]),
    ])
    for (const line of listed.stdout.split(/\r?\n/).filter(Boolean)) {
      const [id = "", name = id, slot = "", environment = "", labeled = ""] = line.split("|")
      const target = among(targets, { id, name })
      if (among(input.keep, { id, name }) !== undefined) {
        if (target !== undefined) targets.delete(target)
        continue
      }
      if (target !== undefined) continue
      const intended =
        environment === environmentId &&
        labeled !== "" &&
        input.intentSlots?.includes(slot) === true
      const containerId = referenceTo({ id, name })
      if (intended) targets.add(containerId)
      else leftBehind.push({ containerId, name, ...(slot ? { slot } : {}) })
    }
  } catch (error) {
    failures.push({ containerId: null, error: errorText(error) })
  }
  for (const containerId of targets) {
    try {
      const diagnostic = await collectDiagnostics(context, containerId)
      const result = await execDocker(context, ["rm", "-v", containerId], { allowFailure: true })
      if (result.status === 0) removed.push({ containerId, diagnostic })
      else if (!/No such container|No such object/i.test(result.stderr)) {
        failures.push({ containerId, error: redactDiagnosticText(result.stderr.trim(), []) })
      }
    } catch (error) {
      failures.push({ containerId, error: errorText(error) })
    }
  }
  return { removed, failures, leftBehind }
}

const signalContainer = async (context: string, container: string): Promise<void> => {
  const result = await execDocker(context, ["kill", "--signal", "SIGTERM", container], {
    allowFailure: true,
  })
  if (result.status === 0 || isStopped(await inspectContainer(context, container))) return
  const secrets = await containerSecrets(context, container)
  throw new Error(
    `docker kill --signal SIGTERM ${container} failed (${result.status}): ${
      secrets
        ? redactDiagnosticText(result.stderr || result.stdout, secrets)
        : "output omitted: the container secrets could not be read to redact it"
    }`
  )
}

// Waits until the container is seen stopped. A failed observation in between is not an answer; if
// the last one failed too, the caller must not take the container for stopped.
const waitStopped = async (
  context: string,
  container: string,
  timeoutMs: number,
  pollIntervalMs: number
): Promise<{ readonly stopped: boolean; readonly exitCode: number | null }> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let failed: unknown
    try {
      const state = await inspectContainer(context, container)
      if (isStopped(state)) return { stopped: true, exitCode: state?.exitCode ?? null }
    } catch (error) {
      failed = error
    }
    if (Date.now() >= deadline) {
      if (failed) throw failed
      return { stopped: false, exitCode: null }
    }
    await sleep(pollIntervalMs)
  }
}

export type SlotOccupant = {
  readonly id: string
  readonly name: string
  // Created and never started.
  readonly created?: boolean
  readonly digest?: string
  readonly generation?: number
  // Carries this deployment environment's slot labels, so the orchestrator made it.
  readonly managed?: boolean
  readonly slot?: string
  // It has ended; only reported when our own labels make it ours to account for.
  readonly stopped?: boolean
}

export type SlotLookup = {
  readonly context: string
  readonly environmentId: string
  // Also counts the containers that Compose started for the slots.
  readonly projectName?: string
}

// The only answer to who is in a slot, for the operations and for the final check: every container
// that has not ended, whoever started it. One that was only created counts, because the client that
// is about to start it may have outlived its operation. The single worker service of Compose stands
// for the first slot until it has two.
export const occupantsOf = async (
  { context, environmentId, projectName }: SlotLookup,
  service: Service,
  slot: Slot
): Promise<readonly SlotOccupant[]> => {
  const names = [`${service}-${slot}`, ...(service === "worker" && slot === "a" ? ["worker"] : [])]
  const compose = "com.docker.compose"
  const searches = [
    slotFilters(environmentId, service, slot),
    ...(projectName
      ? names.map((name) => [
          ...["--filter", `label=${compose}.project=${projectName}`],
          ...["--filter", `label=${compose}.service=${name}`],
        ])
      : []),
  ]
  const format = ["{{.ID}}", "{{.Names}}", "{{.State}}"]
    .concat(
      ["digest", "generation", "slot", "environment", "service"].map(
        (label) => `{{.Label "${LABEL}.${label}"}}`
      )
    )
    .join("|")
  const states = ["created", "running", "paused", "restarting", "exited", "dead"]
  const found = await Promise.all(
    searches.map((filters) =>
      execDocker(context, [
        ...["ps", "--no-trunc", "--format", format, ...filters],
        ...states.flatMap((state) => ["--filter", `status=${state}`]),
      ])
    )
  )
  const lines = new Set(found.flatMap(({ stdout }) => stdout.split(/\r?\n/).filter(Boolean)))
  return [...lines].map((line) => {
    const [
      id = "",
      name = id,
      state,
      digest = "",
      generation = "",
      slot = "",
      environment = "",
      labeled = "",
    ] = line.split("|")
    return {
      id,
      name,
      created: state === "created",
      digest,
      generation: Number(generation),
      ...(slot ? { slot } : {}),
      managed: environment === environmentId && labeled === service,
      ...(state === "exited" || state === "dead" ? { stopped: true } : {}),
    }
  })
}

// Takes back a container that this start created. A worker may already have claimed jobs, so it gets
// SIGTERM and time to drain, and is only removed once Docker sees it stopped. False when it stays.
const withdraw = async (
  context: string,
  container: string,
  pollIntervalMs: number
): Promise<boolean> => {
  try {
    await signalContainer(context, container)
    await waitStopped(context, container, 15_000, pollIntervalMs)
    const removal = await execDocker(context, ["rm", "-v", container], { allowFailure: true })
    return removal.status === 0 || /No such container|No such object/i.test(removal.stderr)
  } catch {
    return false
  }
}

// The client that Docker answers late may outlive this process, and the lock does not wait for it.
// So the container is created first, which takes neither the socket nor the queue, and is started by
// name in a second command: an operation that finds it can remove it, and then nothing starts it any
// more. Either command may fail, or give up at its limit, with its effect already there.
const startContainer = async (
  context: string,
  containerName: string,
  spec: DockerRunSpec,
  pollIntervalMs: number
): Promise<void> => {
  try {
    await createContainer(context, containerName, spec)
    await execDocker(context, ["start", containerName], { secrets: envSecrets(spec.env) })
  } catch (error) {
    if (await withdraw(context, containerName, pollIntervalMs)) throw error
    throw new Error(`${errorText(error)}; container ${containerName} may still be running`, {
      cause: error,
    })
  }
}

// The slot is listed again after the start. Two processes on one socket or queue are never kept: the
// new one, which nothing uses yet, gives way. One that was only created meanwhile takes nothing: the
// operation that could start it is dead.
const startAlone = async (options: {
  readonly lookup: SlotLookup
  readonly containerName: string
  readonly spec: DockerRunSpec
  readonly service: Service
  readonly slot: Slot
  readonly known: readonly string[]
  readonly pollIntervalMs: number
  readonly onStart: () => void
}): Promise<void> => {
  const { containerName, service, slot } = options
  const { context } = options.lookup
  const known = [containerName, ...options.known]
  const refuseOccupied = async (details: Record<string, unknown> = {}): Promise<void> => {
    const others = (await occupantsOf(options.lookup, service, slot)).filter(
      (entry) =>
        entry.stopped !== true &&
        !known.some((recorded) => isSameContainer(recorded, entry)) &&
        !(entry.created && details.startedContainerId)
    )
    if (others.length === 0) return
    throw new OrchestratorError(
      ORPHAN_SLOT_CONTAINER,
      `refusing to start ${service} slot ${slot}: live container(s) already hold the slot`,
      { service, slot, containerIds: others.map(({ name }) => name), ...details }
    )
  }
  await refuseOccupied()
  options.onStart()
  await startContainer(context, containerName, options.spec, options.pollIntervalMs)
  try {
    await refuseOccupied({ startedContainerId: containerName })
  } catch (error) {
    // Without a confirmed exit it stays, and the refusal above names it.
    await withdraw(context, containerName, options.pollIntervalMs)
    throw error
  }
}

const removeCreated = (context: string, containers: string[]): void => {
  for (const container of containers.splice(0)) {
    runDocker(context, ["rm", "-f", "-v", container], { allowFailure: true })
  }
}

// The port comes from the environment of the container that it runs in: the Compose file may have
// changed since that worker started, or be unreadable now.
const WORKER_PROBE = `try {
  const url = "http://127.0.0.1:" + (process.env.WORKER_HEALTH_PORT || "9464") + "/health/ready"
  const { status } = await fetch(url, { signal: AbortSignal.timeout(1500) })
  process.exit(status === 200 ? 0 : 1)
} catch { process.exit(1) }`

export type DockerWorkerRuntimeOptions = {
  readonly context: string
  // Stable identity of this deployment environment. Every label and filter carries it so two
  // stacks sharing one Docker daemon never list, refuse or terminate each other's containers.
  readonly environmentId: string
  readonly runSpec: (input: {
    readonly slot: "a" | "b"
    readonly digest: string
    readonly generation: number
    readonly containerName: string
  }) => DockerRunSpec
  readonly projectName?: string
  readonly pollIntervalMs?: number
}

export class DockerWorkerRuntime implements WorkerRuntime {
  private readonly options: DockerWorkerRuntimeOptions
  private readonly pollIntervalMs: number
  // Only for removeAll(): no operation depends on what this process started.
  readonly containers: string[] = []

  constructor(options: DockerWorkerRuntimeOptions) {
    requireEnvironmentId(options.environmentId)
    this.options = options
    this.pollIntervalMs = options.pollIntervalMs ?? 100
  }

  async start(input: {
    slot: "a" | "b"
    digest: string
    generation: number
    knownContainerIds?: readonly string[]
  }): Promise<WorkerInstance> {
    const { environmentId } = this.options
    const { slot, digest, generation } = input
    const containerName = uniqueContainerName("portfolio-p3o", `worker-${slot}-g${generation}`)
    const baseSpec = this.options.runSpec({ ...input, containerName })
    await startAlone({
      lookup: this.options,
      containerName,
      service: "worker",
      slot,
      known: input.knownContainerIds ?? [],
      pollIntervalMs: this.pollIntervalMs,
      onStart: () => this.containers.push(containerName),
      spec: {
        ...baseSpec,
        labels: {
          ...baseSpec.labels,
          ...slotLabels(environmentId, { service: "worker", slot, digest, generation }),
        },
      },
    })
    return {
      service: "worker",
      slot,
      digest,
      generation,
      containerId: containerName,
    }
  }

  async waitReady(instance: WorkerInstance, timeoutMs: number): Promise<boolean> {
    return waitContainerReady({
      context: this.options.context,
      container: instance.containerId,
      kind: "worker",
      command: async () => ["node", "--input-type=module", "-e", WORKER_PROBE],
      timeoutMs,
      pollIntervalMs: this.pollIntervalMs,
    })
  }

  async liveInSlot(input: { slot: Slot; except?: readonly string[] }): Promise<string[]> {
    return (await occupantsOf(this.options, "worker", input.slot))
      .filter(
        (entry) =>
          entry.stopped !== true &&
          !input.except?.some((recorded) => isSameContainer(recorded, entry))
      )
      .map(referenceTo)
  }

  async signalTerm(instance: WorkerInstance): Promise<void> {
    if (isStopped(await inspectContainer(this.options.context, instance.containerId))) return
    await signalContainer(this.options.context, instance.containerId)
  }

  async waitExited(instance: WorkerInstance, timeoutMs: number): Promise<WorkerExit> {
    const { stopped, exitCode } = await waitStopped(
      this.options.context,
      instance.containerId,
      timeoutMs,
      this.pollIntervalMs
    )
    return { exited: stopped, code: exitCode, signal: null }
  }

  async isAlive(instance: WorkerInstance): Promise<boolean> {
    return !isStopped(await inspectContainer(this.options.context, instance.containerId))
  }

  async removeStopped(input: {
    keep: readonly string[]
    recorded: readonly string[]
    intentSlots?: readonly Slot[]
  }): Promise<ContainerCleanup> {
    return removeStoppedContainers(
      this.options.context,
      this.options.environmentId,
      slotFilters(this.options.environmentId, "worker"),
      input
    )
  }

  removeAll(): void {
    removeCreated(this.options.context, this.containers)
  }
}

export type DockerEdgeSlotRunSpec = DockerRunSpec & {
  // Runs inside the container and exits with 0 when the slot is ready. It is stored in a label, so
  // it must not carry secrets.
  readonly readyCommand?: readonly string[]
}

export type DockerEdgeSlotRuntimeOptions = {
  readonly context: string
  // Stable identity of this deployment environment. Every label and filter carries it so two
  // stacks sharing one Docker daemon never list, refuse or terminate each other's containers.
  readonly environmentId: string
  readonly runSpec: (input: {
    readonly service: EdgeService
    readonly slot: Slot
    readonly digest: string
    readonly generation: number
    readonly containerName: string
  }) => DockerEdgeSlotRunSpec
  readonly projectName?: string
  readonly pollIntervalMs?: number
}

const isCommand = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string")

export class DockerEdgeSlotRuntime implements EdgeSlotRuntime {
  private readonly options: DockerEdgeSlotRuntimeOptions
  private readonly pollIntervalMs: number
  // Only for removeAll(): no operation depends on what this process started.
  readonly containers: string[] = []

  constructor(options: DockerEdgeSlotRuntimeOptions) {
    requireEnvironmentId(options.environmentId)
    this.options = options
    this.pollIntervalMs = options.pollIntervalMs ?? 100
  }

  async start(input: {
    service: EdgeService
    slot: Slot
    digest: string
    generation: number
  }): Promise<EdgeSlotInstance> {
    const { environmentId } = this.options
    const { service, slot } = input
    const containerName = uniqueContainerName(
      "portfolio-p3o",
      `${service}-${slot}-g${input.generation}`
    )
    const { readyCommand, ...baseSpec } = this.options.runSpec({ ...input, containerName })
    if (!isCommand(readyCommand)) {
      throw new Error(`DockerEdgeSlotRuntime requires a readyCommand for ${service} slot ${slot}`)
    }
    if (envSecrets(baseSpec.env).some((secret) => readyCommand.join("\n").includes(secret))) {
      throw new Error(`the readyCommand for ${service} slot ${slot} must not carry a secret`)
    }
    await startAlone({
      lookup: this.options,
      containerName,
      service,
      slot,
      known: [],
      pollIntervalMs: this.pollIntervalMs,
      onStart: () => this.containers.push(containerName),
      spec: {
        ...baseSpec,
        labels: {
          ...baseSpec.labels,
          ...slotLabels(environmentId, input),
          [READY_COMMAND_LABEL]: JSON.stringify(readyCommand),
        },
      },
    })
    return { ...input, containerId: containerName, managed: true }
  }

  // The label written when the container was created is immutable and available to any process. A
  // container created without it falls back to the configured probe for the same slot and digest.
  private async readyCommandOf(
    instance: EdgeSlotInstance,
    timeout: number
  ): Promise<readonly string[]> {
    const format = `{{index .Config.Labels "${READY_COMMAND_LABEL}"}}`
    const result = await execDocker(
      this.options.context,
      ["inspect", "--format", format, instance.containerId],
      { timeout }
    )
    const label = result.stdout.trim()
    const command: unknown = label
      ? JSON.parse(label)
      : this.options.runSpec({ ...instance, containerName: instance.containerId }).readyCommand
    if (isCommand(command)) return command
    throw new OrchestratorError(
      SLOT_OBSERVATION_FAILED,
      `edge container ${instance.containerId} has no readiness command to run`,
      { containerId: instance.containerId }
    )
  }

  async waitReady(instance: EdgeSlotInstance, timeoutMs: number): Promise<boolean> {
    return waitContainerReady({
      context: this.options.context,
      container: instance.containerId,
      kind: "edge",
      command: (timeout) => this.readyCommandOf(instance, timeout),
      timeoutMs,
      pollIntervalMs: this.pollIntervalMs,
    })
  }

  async liveInSlot(input: {
    service: EdgeService
    slot: Slot
    except?: readonly string[]
  }): Promise<EdgeSlotInstance[]> {
    const { service, slot, except = [] } = input
    return (await occupantsOf(this.options, service, slot))
      .filter(
        (entry) =>
          entry.stopped !== true && !except.some((recorded) => isSameContainer(recorded, entry))
      )
      .map(({ id, name, digest = "", generation = 0, managed }) => ({
        ...{
          service,
          slot,
          digest,
          generation,
          containerId: referenceTo({ id, name }),
          dockerId: id,
          ...(managed !== undefined ? { managed } : {}),
        },
      }))
  }

  async isAlive(instance: EdgeSlotInstance): Promise<boolean> {
    return !isStopped(await inspectContainer(this.options.context, instance.containerId))
  }

  async removeStopped(input: {
    service: EdgeService
    keep: readonly string[]
    recorded: readonly string[]
    intentSlots?: readonly Slot[]
  }): Promise<ContainerCleanup> {
    return removeStoppedContainers(
      this.options.context,
      this.options.environmentId,
      slotFilters(this.options.environmentId, input.service),
      input
    )
  }

  async terminate(instance: EdgeSlotInstance, timeoutMs: number): Promise<boolean> {
    const { context } = this.options
    if (isStopped(await inspectContainer(context, instance.containerId))) return true
    // Docker resumes a paused container to deliver it, and cancels a pending restart.
    await signalContainer(context, instance.containerId)
    return (await waitStopped(context, instance.containerId, timeoutMs, this.pollIntervalMs))
      .stopped
  }

  removeAll(): void {
    removeCreated(this.options.context, this.containers)
  }
}
