// Real Docker adapters for the deployment orchestrator (Spec 004, 8.4; T15/T32/T43).
// They never touch host systemd, host Nginx, host firewall or host networks: each command uses the
// explicit disposable Docker context passed by the caller.
import { spawn, spawnSync } from "node:child_process"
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

import type {
  CommandResult,
  EdgeSlotInstance,
  EdgeSlotRuntime,
  NginxController,
  NginxWorkerGeneration,
} from "./nginx.mts"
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

type DockerResult = {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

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
  const result = spawnSync("docker", ["--context", context, ...args], {
    encoding: "utf8",
    env: cleanEnv(),
    timeout: options.timeout ?? 60_000,
    maxBuffer: 64 * 1024 * 1024,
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

export const execDocker = (
  context: string,
  args: readonly string[],
  options: DockerCommandOptions = {}
): Promise<DockerResult> =>
  new Promise((resolve, reject) => {
    const timeout = options.timeout ?? 60_000
    const child = spawn("docker", ["--context", context, ...args], {
      env: cleanEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      // A grandchild may keep the pipes open after the CLI dies; do not wait for it.
      child.stdout.destroy()
      child.stderr.destroy()
      reject(new Error(`docker ${args[0] ?? ""} timed out after ${timeout} ms`))
    }, timeout)
    child.once("error", (error) => {
      clearTimeout(timer)
      reject(new Error(redactDiagnosticText(error.message, options.secrets ?? [])))
    })
    child.once("close", (status) => {
      clearTimeout(timer)
      try {
        resolve(checkedResult(args, { status, stdout, stderr }, options))
      } catch (error) {
        reject(error)
      }
    })
  })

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
const masterIsIdle = (status: string): boolean =>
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
  readonly network?: string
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

const dockerRunArgs = (
  containerName: string,
  spec: DockerRunSpec,
  envFile: string | undefined
): string[] => {
  const args = ["run", "-d", "--name", containerName]
  if (spec.init) args.push("--init")
  if (spec.readOnly) args.push("--read-only")
  if (spec.user) args.push("--user", spec.user)
  if (spec.workdir) args.push("--workdir", spec.workdir)
  if (spec.network) args.push("--network", spec.network)
  if (spec.entrypoint) args.push("--entrypoint", spec.entrypoint)
  for (const cap of spec.capDrop ?? []) args.push("--cap-drop", cap)
  for (const option of spec.securityOpt ?? []) args.push("--security-opt", option)
  for (const mount of spec.mounts ?? []) {
    args.push("-v", `${mount.source}:${mount.target}${mount.readOnly ? ":ro" : ""}`)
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

const processStartTime = (pid: string): string | undefined => {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8")
    return raw.slice(raw.lastIndexOf(")") + 2).split(" ")[19]
  } catch {
    return undefined
  }
}

const processNamespace = (): { readonly boot: string; readonly pid: string } => ({
  boot: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").slice(0, 8),
  pid: readlinkSync("/proc/self/ns/pid").replace(/\D/g, ""),
})

const ENV_DIRECTORY = /^portfolio-p3o-env-([0-9a-f]{8})-(\d+)-(\d+)-(\d+)-[A-Za-z0-9]{6}$/

// The directory name identifies its owner process, so a later start can tell an abandoned env-file
// from one that another process is still handing to `docker run`.
const createEnvDirectory = (): string => {
  const { boot, pid } = processNamespace()
  const start = processStartTime(String(process.pid)) ?? "0"
  return mkdtempSync(join(tmpdir(), `portfolio-p3o-env-${boot}-${pid}-${process.pid}-${start}-`))
}

// Removes env-files left by a process killed during `docker run`. Only private directories of this
// user whose owner is proven dead are touched; anything undecidable stays.
export const sweepAbandonedEnvFiles = (): string[] => {
  const current = processNamespace()
  const removed: string[] = []
  for (const entry of readdirSync(tmpdir())) {
    const match = ENV_DIRECTORY.exec(entry)
    if (!match) continue
    const [, boot, namespace, pid = "", start] = match
    const abandoned =
      boot !== current.boot || (namespace === current.pid && processStartTime(pid) !== start)
    if (!abandoned) continue
    const path = join(tmpdir(), entry)
    try {
      const stats = lstatSync(path)
      if (!stats.isDirectory() || stats.uid !== process.getuid?.() || stats.mode & 0o077) continue
      rmSync(path, { recursive: true, force: true })
      removed.push(path)
    } catch {
      // Another start may be sweeping the same directory; the next one tries again.
    }
  }
  return removed
}

const runContainerSpec = async (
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
    await execDocker(context, dockerRunArgs(containerName, spec, undefined), { secrets })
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
    await execDocker(context, dockerRunArgs(containerName, spec, envFile), { secrets })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

type ContainerState = { readonly status: string; readonly exitCode: number | null }

// Undefined only when Docker answers that the container does not exist. Any other failure throws:
// not being able to look is never evidence that a container stopped.
const inspectContainer = async (
  context: string,
  container: string,
  timeout = 60_000
): Promise<ContainerState | undefined> => {
  const result = await execDocker(
    context,
    ["inspect", "--format", "{{.State.Status}}|{{.State.ExitCode}}", container],
    { allowFailure: true, timeout }
  )
  if (result.status !== 0) {
    if (/No such object|No such container/i.test(result.stderr)) return undefined
    throw new Error(`docker inspect ${container} failed: ${result.stderr.trim()}`)
  }
  const [status = "", exit = ""] = result.stdout.trim().split("|")
  return { status, exitCode: /^-?\d+$/.test(exit) ? Number(exit) : null }
}

const STOPPED_STATES = ["exited", "dead", "created"] as const

const isStopped = (state: ContainerState | undefined): boolean =>
  !state || (STOPPED_STATES as readonly string[]).includes(state.status)

const LABEL = "io.portfolio.p3o"
const READY_COMMAND_LABEL = `${LABEL}.ready-command`

const slotLabels = (
  environmentId: string,
  input: { service: Service; slot: Slot; digest: string; generation: number }
): Record<string, string> => ({
  [`${LABEL}.environment`]: environmentId,
  [`${LABEL}.service`]: input.service,
  [`${LABEL}.slot`]: input.slot,
  [`${LABEL}.digest`]: input.digest,
  [`${LABEL}.generation`]: String(input.generation),
})

const slotFilters = (environmentId: string, service: Service, slot?: Slot): string[] =>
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

const startContainer = async (
  context: string,
  containerName: string,
  spec: DockerRunSpec
): Promise<void> => {
  try {
    await runContainerSpec(context, containerName, spec)
  } catch (error) {
    try {
      await execDocker(context, ["rm", "-f", "-v", containerName], { allowFailure: true })
    } catch {
      // keep the original start failure
    }
    throw error
  }
}

// True when the probe itself could not run, as opposed to running and reporting an unready slot.
const probeDidNotRun = (result: DockerResult): boolean =>
  result.status === null ||
  [125, 126, 127].includes(result.status) ||
  /Error response from daemon|Cannot connect to the Docker daemon|error during connect/i.test(
    result.stderr
  )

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
  const diagnostic = () => collectDiagnostics(context, container)
  let reportedUnready = false
  let timedOut = false
  let obstacle: string | undefined
  while (Date.now() < deadline) {
    let state: ContainerState | undefined
    let probe: DockerResult | undefined
    try {
      state = await inspectContainer(context, container, probeTimeout(deadline))
      if (!isStopped(state)) {
        const command = await options.command(probeTimeout(deadline))
        probe = await execDocker(context, ["exec", container, ...command], {
          allowFailure: true,
          timeout: probeTimeout(deadline),
        }).catch((error: unknown) => {
          if (/timed out/.test(errorText(error))) timedOut = true
          else obstacle = errorText(error)
          return undefined
        })
        if (probe?.status === 0) {
          state = await inspectContainer(context, container, probeTimeout(deadline))
        }
      }
    } catch (error) {
      if (error instanceof OrchestratorError) throw error
      obstacle = errorText(error)
      await sleep(options.pollIntervalMs)
      continue
    }
    if (isStopped(state)) {
      throw new Error(`${kind} container exited before readiness: ${await diagnostic()}`)
    }
    if (probe?.status === 0) return true
    if (probe) {
      if (probeDidNotRun(probe)) obstacle = `probe did not run (${probe.status})`
      else reportedUnready = true
    }
    await sleep(options.pollIntervalMs)
  }
  // A running container that never answers in time is not ready, unless Docker itself also failed.
  if (!reportedUnready && (obstacle !== undefined || !timedOut)) {
    throw new OrchestratorError(
      SLOT_OBSERVATION_FAILED,
      `could not probe the ${kind} container ${container}: ${obstacle ?? "no probe finished"}`,
      { containerId: container }
    )
  }
  throw new Error(
    `${kind} container did not become ready in ${timeoutMs} ms: ${await diagnostic()}`
  )
}

// Without -f Docker itself refuses to remove a container that is not stopped, whatever was observed
// before. Labels are the durable list of what is left to remove; `recorded` adds the retired IDs of
// the state, which may predate the labels.
const removeStoppedContainers = async (
  context: string,
  filters: readonly string[],
  input: { readonly keep: readonly string[]; readonly recorded: readonly string[] }
): Promise<ContainerCleanup> => {
  const removed: string[] = []
  const failures: { containerId: string | null; error: string }[] = []
  const kept = (id: string, name: string) =>
    input.keep.some((entry) => entry === name || entry.startsWith(id))
  const targets = new Set(input.recorded.filter((id) => !input.keep.includes(id)))
  try {
    const listed = await execDocker(context, [
      "ps",
      "-a",
      "--format",
      "{{.ID}}|{{.Names}}",
      ...filters,
      ...STOPPED_STATES.flatMap((status) => ["--filter", `status=${status}`]),
    ])
    for (const line of listed.stdout.split(/\r?\n/).filter(Boolean)) {
      const [id = "", name = id] = line.split("|")
      if (!kept(id, name)) targets.add(name)
    }
  } catch (error) {
    failures.push({ containerId: null, error: errorText(error) })
  }
  for (const containerId of targets) {
    try {
      const result = await execDocker(context, ["rm", "-v", containerId], { allowFailure: true })
      if (result.status === 0) removed.push(containerId)
      else if (!/No such container|No such object/i.test(result.stderr)) {
        failures.push({ containerId, error: redactDiagnosticText(result.stderr.trim(), []) })
      }
    } catch (error) {
      failures.push({ containerId, error: errorText(error) })
    }
  }
  return { removed, failures }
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

const removeCreated = (context: string, containers: string[]): void => {
  for (const container of containers.splice(0)) {
    runDocker(context, ["rm", "-f", "-v", container], { allowFailure: true })
  }
}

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
  readonly healthUrl?: string
  readonly pollIntervalMs?: number
}

export class DockerWorkerRuntime implements WorkerRuntime {
  private readonly options: DockerWorkerRuntimeOptions
  private readonly healthUrl: string
  private readonly pollIntervalMs: number
  // Only for removeAll(): no operation depends on what this process started.
  readonly containers: string[] = []

  constructor(options: DockerWorkerRuntimeOptions) {
    requireEnvironmentId(options.environmentId)
    this.options = options
    this.healthUrl = options.healthUrl ?? "http://127.0.0.1:9464/health/ready"
    this.pollIntervalMs = options.pollIntervalMs ?? 100
  }

  async start(input: {
    slot: "a" | "b"
    digest: string
    generation: number
    knownContainerIds?: readonly string[]
  }): Promise<WorkerInstance> {
    const { context, environmentId } = this.options
    const { slot, digest, generation } = input
    const containerName = uniqueContainerName("portfolio-p3o", `worker-${slot}-g${generation}`)
    const baseSpec = this.options.runSpec({ ...input, containerName })
    const known = new Set(input.knownContainerIds ?? [])
    const listed = await execDocker(context, [
      "ps",
      "--format",
      "{{.ID}}|{{.Names}}",
      ...slotFilters(environmentId, "worker", slot),
    ])
    const orphans = listed.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [id = line, name = line] = line.split("|")
        return { id, name }
      })
      .filter((entry) => !known.has(entry.id) && !known.has(entry.name))
      .map((entry) => entry.id)
    if (orphans.length > 0) {
      throw new OrchestratorError(
        ORPHAN_SLOT_CONTAINER,
        `refusing to start worker slot ${slot}: live container(s) already hold the slot`,
        { service: "worker", slot, containerIds: orphans }
      )
    }
    await startContainer(context, containerName, {
      ...baseSpec,
      labels: {
        ...baseSpec.labels,
        ...slotLabels(environmentId, { service: "worker", slot, digest, generation }),
      },
    })
    this.containers.push(containerName)
    return { service: "worker", slot, digest, generation, containerId: containerName }
  }

  async waitReady(instance: WorkerInstance, timeoutMs: number): Promise<boolean> {
    const probe = `try { const r = await fetch(${JSON.stringify(this.healthUrl)}, { signal: AbortSignal.timeout(1500) }); process.exit(r.status === 200 ? 0 : 1) } catch { process.exit(1) }`
    return waitContainerReady({
      context: this.options.context,
      container: instance.containerId,
      kind: "worker",
      command: async () => ["node", "--input-type=module", "-e", probe],
      timeoutMs,
      pollIntervalMs: this.pollIntervalMs,
    })
  }

  async signalTerm(instance: WorkerInstance): Promise<void> {
    if (isStopped(await inspectContainer(this.options.context, instance.containerId))) return
    await signalContainer(this.options.context, instance.containerId)
  }

  async waitExited(instance: WorkerInstance, timeoutMs: number): Promise<WorkerExit> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const state = await inspectContainer(this.options.context, instance.containerId)
      if (isStopped(state)) return { exited: true, code: state?.exitCode ?? null, signal: null }
      if (Date.now() >= deadline) return { exited: false, code: null, signal: null }
      await sleep(this.pollIntervalMs)
    }
  }

  async isAlive(instance: WorkerInstance): Promise<boolean> {
    return !isStopped(await inspectContainer(this.options.context, instance.containerId))
  }

  async discard(instance: WorkerInstance): Promise<void> {
    await execDocker(this.options.context, ["rm", "-f", "-v", instance.containerId], {
      allowFailure: true,
    })
  }

  async removeStopped(input: {
    keep: readonly string[]
    recorded: readonly string[]
  }): Promise<ContainerCleanup> {
    return removeStoppedContainers(
      this.options.context,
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
    const { context, environmentId } = this.options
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
    const listed = await execDocker(context, [
      "ps",
      "-q",
      ...slotFilters(environmentId, service, slot),
    ])
    const orphans = listed.stdout.split(/\s+/).filter(Boolean)
    if (orphans.length > 0) {
      throw new OrchestratorError(
        ORPHAN_SLOT_CONTAINER,
        `refusing to start ${service} slot ${slot}: live container(s) already hold the slot`,
        { service, slot, containerIds: orphans }
      )
    }
    await startContainer(context, containerName, {
      ...baseSpec,
      labels: {
        ...baseSpec.labels,
        ...slotLabels(environmentId, input),
        [READY_COMMAND_LABEL]: JSON.stringify(readyCommand),
      },
    })
    this.containers.push(containerName)
    return { ...input, containerId: containerName }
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

  async liveInSlot(input: { service: EdgeService; slot: Slot }): Promise<EdgeSlotInstance[]> {
    const listed = await execDocker(this.options.context, [
      "ps",
      "--format",
      `{{.Names}}|{{.Label "${LABEL}.digest"}}|{{.Label "${LABEL}.generation"}}`,
      ...slotFilters(this.options.environmentId, input.service, input.slot),
    ])
    return listed.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [containerId = "", digest = "", generation = ""] = line.split("|")
        return { ...input, digest, generation: Number(generation), containerId }
      })
  }

  async isAlive(instance: EdgeSlotInstance): Promise<boolean> {
    return !isStopped(await inspectContainer(this.options.context, instance.containerId))
  }

  async diagnose(instance: EdgeSlotInstance): Promise<string> {
    return collectDiagnostics(this.options.context, instance.containerId)
  }

  async removeStopped(input: {
    service: EdgeService
    keep: readonly string[]
    recorded: readonly string[]
  }): Promise<ContainerCleanup> {
    return removeStoppedContainers(
      this.options.context,
      slotFilters(this.options.environmentId, input.service),
      input
    )
  }

  async terminate(instance: EdgeSlotInstance, timeoutMs: number): Promise<boolean> {
    const { context } = this.options
    const initial = await inspectContainer(context, instance.containerId)
    if (isStopped(initial)) return true
    if (initial?.status === "running") await signalContainer(context, instance.containerId)
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (isStopped(await inspectContainer(context, instance.containerId))) return true
      if (Date.now() >= deadline) return false
      await sleep(this.pollIntervalMs)
    }
  }

  removeAll(): void {
    removeCreated(this.options.context, this.containers)
  }
}
