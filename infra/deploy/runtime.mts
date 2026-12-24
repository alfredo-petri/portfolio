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
import { ORPHAN_SLOT_CONTAINER, OrchestratorError, type EdgeService, type Slot } from "./state.mts"
import type { WorkerExit, WorkerInstance, WorkerRuntime } from "./worker.mts"

const cleanEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env }
  delete env.DOCKER_HOST
  return env
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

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
  secrets: readonly string[]
): string => {
  const stateText = `${state?.stdout ?? ""}${state?.stderr ?? ""}`.trim() || "inspect failed"
  const logText = redactDiagnosticText(`${logs?.stdout ?? ""}${logs?.stderr ?? ""}`, secrets).trim()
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

const collectDiagnostics = async (
  context: string,
  container: string,
  secrets: readonly string[]
): Promise<string> => {
  const results: DockerResult[] = []
  for (const args of diagnosticCommands(container)) {
    results.push(await execDocker(context, args, { allowFailure: true, timeout: 10_000 }))
  }
  return formatDiagnostics(container, results, secrets)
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
  private readonly secretValues = new Map<string, readonly string[]>()
  readonly containers: string[] = []

  constructor(options: DockerWorkerRuntimeOptions) {
    if (typeof options.environmentId !== "string" || options.environmentId.trim() === "") {
      throw new Error("DockerWorkerRuntime requires a non-empty environmentId")
    }
    this.options = options
    this.healthUrl = options.healthUrl ?? "http://127.0.0.1:9464/health/ready"
    this.pollIntervalMs = options.pollIntervalMs ?? 100
  }

  private async inspect(
    container: string
  ): Promise<{ status: string; exitCode: number | null } | undefined> {
    const result = await execDocker(
      this.options.context,
      ["inspect", "--format", "{{.State.Status}}|{{.State.ExitCode}}", container],
      { allowFailure: true }
    )
    if (result.status !== 0) {
      if (/No such object|No such container/i.test(result.stderr)) return undefined
      throw new Error(`docker inspect ${container} failed: ${result.stderr}`)
    }
    const [status = "", exit = ""] = result.stdout.trim().split("|")
    const exitCode = /^-?\d+$/.test(exit) ? Number(exit) : null
    return { status, exitCode }
  }

  async start(input: {
    slot: "a" | "b"
    digest: string
    generation: number
    knownContainerIds?: readonly string[]
  }): Promise<WorkerInstance> {
    const containerName = uniqueContainerName(
      "portfolio-p3o",
      `worker-${input.slot}-g${input.generation}`
    )
    const baseSpec = this.options.runSpec({ ...input, containerName })
    const spec: DockerRunSpec = {
      ...baseSpec,
      labels: {
        ...baseSpec.labels,
        "io.portfolio.p3o.environment": this.options.environmentId,
        "io.portfolio.p3o.service": "worker",
        "io.portfolio.p3o.slot": input.slot,
        "io.portfolio.p3o.digest": input.digest,
        "io.portfolio.p3o.generation": String(input.generation),
      },
    }
    const secrets = envSecrets(spec.env)
    const known = new Set(input.knownContainerIds ?? [])
    const orphanLines = (
      await execDocker(
        this.options.context,
        [
          "ps",
          "--format",
          "{{.ID}}|{{.Names}}",
          "--filter",
          `label=io.portfolio.p3o.environment=${this.options.environmentId}`,
          "--filter",
          "label=io.portfolio.p3o.service=worker",
          "--filter",
          `label=io.portfolio.p3o.slot=${input.slot}`,
        ],
        { secrets }
      )
    ).stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    const orphans = orphanLines
      .map((line) => {
        const [id = line, name = line] = line.split("|")
        return { id, name }
      })
      .filter((entry) => !known.has(entry.id) && !known.has(entry.name))
      .map((entry) => entry.id)
    if (orphans.length > 0) {
      throw new OrchestratorError(
        ORPHAN_SLOT_CONTAINER,
        `refusing to start worker slot ${input.slot}: live container(s) already hold the slot`,
        { service: "worker", slot: input.slot, containerIds: orphans }
      )
    }
    this.secretValues.set(containerName, secrets)
    try {
      await runContainerSpec(this.options.context, containerName, spec)
    } catch (error) {
      try {
        await execDocker(this.options.context, ["rm", "-f", "-v", containerName], {
          allowFailure: true,
          secrets,
        })
      } catch {
        // keep the original start failure
      }
      this.secretValues.delete(containerName)
      throw error
    }
    this.containers.push(containerName)
    return {
      service: "worker",
      slot: input.slot,
      digest: input.digest,
      generation: input.generation,
      containerId: containerName,
    }
  }

  async waitReady(instance: WorkerInstance, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    const diagnostic = () =>
      collectDiagnostics(
        this.options.context,
        instance.containerId,
        this.secretValues.get(instance.containerId) ?? []
      )
    while (Date.now() < deadline) {
      const state = await this.inspect(instance.containerId)
      if (!state || state.status !== "running") {
        throw new Error(`worker container exited before readiness: ${await diagnostic()}`)
      }
      let probe: DockerResult
      try {
        probe = await execDocker(
          this.options.context,
          [
            "exec",
            instance.containerId,
            "node",
            "--input-type=module",
            "-e",
            `try { const r = await fetch(${JSON.stringify(this.healthUrl)}, { signal: AbortSignal.timeout(1500) }); process.exit(r.status === 200 ? 0 : 1) } catch { process.exit(1) }`,
          ],
          { allowFailure: true, timeout: probeTimeout(deadline) }
        )
      } catch {
        probe = { status: null, stdout: "", stderr: "" }
      }
      if (probe.status === 0) return true
      await sleep(this.pollIntervalMs)
    }
    throw new Error(
      `worker container did not become ready in ${timeoutMs} ms: ${await diagnostic()}`
    )
  }

  async signalTerm(instance: WorkerInstance): Promise<void> {
    const state = await this.inspect(instance.containerId)
    if (!state || state.status === "exited" || state.status === "dead") return
    const secrets = this.secretValues.get(instance.containerId) ?? []
    const result = await execDocker(
      this.options.context,
      ["kill", "--signal", "SIGTERM", instance.containerId],
      { allowFailure: true, secrets }
    )
    if (result.status === 0) return
    const after = await this.inspect(instance.containerId)
    if (!after || after.status === "exited" || after.status === "dead") return
    throw new Error(
      `docker kill --signal SIGTERM ${instance.containerId} failed (${result.status}): ${redactDiagnosticText(
        result.stderr || result.stdout,
        secrets
      )}`
    )
  }

  async waitExited(instance: WorkerInstance, timeoutMs: number): Promise<WorkerExit> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const state = await this.inspect(instance.containerId)
      if (!state || state.status === "exited" || state.status === "dead") {
        return { exited: true, code: state?.exitCode ?? null, signal: null }
      }
      if (Date.now() >= deadline) return { exited: false, code: null, signal: null }
      await sleep(this.pollIntervalMs)
    }
  }

  async isAlive(instance: WorkerInstance): Promise<boolean> {
    const state = await this.inspect(instance.containerId)
    return state?.status === "running" || state?.status === "restarting"
  }

  async discard(instance: WorkerInstance): Promise<void> {
    await execDocker(this.options.context, ["rm", "-f", "-v", instance.containerId], {
      allowFailure: true,
      secrets: this.secretValues.get(instance.containerId) ?? [],
    })
  }

  async removeContainer(containerId: string): Promise<void> {
    const secrets = this.secretValues.get(containerId) ?? []
    const result = await execDocker(this.options.context, ["rm", "-f", "-v", containerId], {
      allowFailure: true,
      secrets,
    })
    if (result.status === 0) return
    if (/No such container|No such object/i.test(result.stderr)) return
    throw new Error(
      `docker rm -f -v ${containerId} failed (${result.status}): ${redactDiagnosticText(
        result.stderr || result.stdout,
        secrets
      )}`
    )
  }

  removeAll(): void {
    for (const container of this.containers.splice(0)) {
      runDocker(this.options.context, ["rm", "-f", "-v", container], {
        allowFailure: true,
        secrets: this.secretValues.get(container) ?? [],
      })
    }
    this.secretValues.clear()
  }
}

export type DockerEdgeSlotRunSpec = DockerRunSpec & {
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

export class DockerEdgeSlotRuntime implements EdgeSlotRuntime {
  private readonly options: DockerEdgeSlotRuntimeOptions
  private readonly pollIntervalMs: number
  private readonly readyCommands = new Map<string, readonly string[]>()
  private readonly secretValues = new Map<string, readonly string[]>()
  readonly containers: string[] = []

  constructor(options: DockerEdgeSlotRuntimeOptions) {
    if (typeof options.environmentId !== "string" || options.environmentId.trim() === "") {
      throw new Error("DockerEdgeSlotRuntime requires a non-empty environmentId")
    }
    this.options = options
    this.pollIntervalMs = options.pollIntervalMs ?? 100
  }

  private async inspect(container: string): Promise<string | undefined> {
    const result = await execDocker(
      this.options.context,
      ["inspect", "--format", "{{.State.Status}}", container],
      { allowFailure: true }
    )
    if (result.status !== 0) {
      if (/No such object|No such container/i.test(result.stderr)) return undefined
      throw new Error(`docker inspect ${container} failed: ${result.stderr}`)
    }
    return result.stdout.trim()
  }

  async start(input: {
    service: EdgeService
    slot: Slot
    digest: string
    generation: number
  }): Promise<EdgeSlotInstance> {
    const containerName = uniqueContainerName(
      "portfolio-p3o",
      `${input.service}-${input.slot}-g${input.generation}`
    )
    const baseSpec = this.options.runSpec({ ...input, containerName })
    if (!baseSpec.readyCommand || baseSpec.readyCommand.length === 0) {
      throw new Error(
        `DockerEdgeSlotRuntime requires a readyCommand for ${input.service} slot ${input.slot}`
      )
    }
    const spec: DockerEdgeSlotRunSpec = {
      ...baseSpec,
      labels: {
        ...baseSpec.labels,
        "io.portfolio.p3o.environment": this.options.environmentId,
        "io.portfolio.p3o.service": input.service,
        "io.portfolio.p3o.slot": input.slot,
        "io.portfolio.p3o.digest": input.digest,
        "io.portfolio.p3o.generation": String(input.generation),
      },
    }
    const secrets = envSecrets(spec.env)
    const orphans = (
      await execDocker(
        this.options.context,
        [
          "ps",
          "-q",
          "--filter",
          `label=io.portfolio.p3o.environment=${this.options.environmentId}`,
          "--filter",
          `label=io.portfolio.p3o.service=${input.service}`,
          "--filter",
          `label=io.portfolio.p3o.slot=${input.slot}`,
        ],
        { secrets }
      )
    ).stdout
      .split(/\s+/)
      .filter(Boolean)
    if (orphans.length > 0) {
      throw new OrchestratorError(
        ORPHAN_SLOT_CONTAINER,
        `refusing to start ${input.service} slot ${input.slot}: live container(s) already hold the slot`,
        { service: input.service, slot: input.slot, containerIds: orphans }
      )
    }
    this.secretValues.set(containerName, secrets)
    try {
      await runContainerSpec(this.options.context, containerName, spec)
    } catch (error) {
      try {
        await execDocker(this.options.context, ["rm", "-f", "-v", containerName], {
          allowFailure: true,
          secrets,
        })
      } catch {
        // keep the original start failure
      }
      this.secretValues.delete(containerName)
      this.readyCommands.delete(containerName)
      throw error
    }
    this.containers.push(containerName)
    if (spec.readyCommand) this.readyCommands.set(containerName, spec.readyCommand)
    return { ...input, containerId: containerName }
  }

  async waitReady(instance: EdgeSlotInstance, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    const command = this.readyCommands.get(instance.containerId)
    const diagnostic = () =>
      collectDiagnostics(
        this.options.context,
        instance.containerId,
        this.secretValues.get(instance.containerId) ?? []
      )
    while (Date.now() < deadline) {
      const status = await this.inspect(instance.containerId)
      if (status !== "running") {
        throw new Error(`edge container exited before readiness: ${await diagnostic()}`)
      }
      if (!command || command.length === 0) {
        throw new Error(
          `edge container ${instance.containerId} has no readiness command: ${await diagnostic()}`
        )
      }
      let probe: DockerResult
      try {
        probe = await execDocker(this.options.context, ["exec", instance.containerId, ...command], {
          allowFailure: true,
          timeout: probeTimeout(deadline),
          secrets: this.secretValues.get(instance.containerId) ?? [],
        })
      } catch {
        probe = { status: null, stdout: "", stderr: "" }
      }
      if (probe.status === 0) {
        const stillRunning = await this.inspect(instance.containerId)
        if (stillRunning === "running") return true
        throw new Error(`edge container exited after readiness probe: ${await diagnostic()}`)
      }
      await sleep(this.pollIntervalMs)
    }
    throw new Error(`edge container did not become ready in ${timeoutMs} ms: ${await diagnostic()}`)
  }

  async liveInSlot(input: { service: EdgeService; slot: Slot }): Promise<EdgeSlotInstance[]> {
    const listed = await execDocker(this.options.context, [
      "ps",
      "--format",
      '{{.Names}}|{{.Label "io.portfolio.p3o.digest"}}|{{.Label "io.portfolio.p3o.generation"}}',
      "--filter",
      `label=io.portfolio.p3o.environment=${this.options.environmentId}`,
      "--filter",
      `label=io.portfolio.p3o.service=${input.service}`,
      "--filter",
      `label=io.portfolio.p3o.slot=${input.slot}`,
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
    const status = await this.inspect(instance.containerId)
    return status === "running" || status === "restarting"
  }

  async removeContainer(containerId: string): Promise<void> {
    const secrets = this.secretValues.get(containerId) ?? []
    const result = await execDocker(this.options.context, ["rm", "-f", "-v", containerId], {
      allowFailure: true,
      secrets,
    })
    if (result.status === 0) return
    if (/No such container|No such object/i.test(result.stderr)) return
    throw new Error(
      `docker rm -f -v ${containerId} failed (${result.status}): ${redactDiagnosticText(
        result.stderr || result.stdout,
        secrets
      )}`
    )
  }

  async terminate(instance: EdgeSlotInstance, timeoutMs: number): Promise<boolean> {
    const initial = await this.inspect(instance.containerId)
    if (!initial || initial === "exited" || initial === "dead") return true
    const secrets = this.secretValues.get(instance.containerId) ?? []
    if (initial === "running") {
      const killed = await execDocker(
        this.options.context,
        ["kill", "--signal", "SIGTERM", instance.containerId],
        { allowFailure: true, secrets }
      )
      if (killed.status !== 0) {
        const after = await this.inspect(instance.containerId)
        if (after && after !== "exited" && after !== "dead") {
          throw new Error(
            `docker kill --signal SIGTERM ${instance.containerId} failed (${killed.status}): ${redactDiagnosticText(
              killed.stderr || killed.stdout,
              secrets
            )}`
          )
        }
      }
    }
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const status = await this.inspect(instance.containerId)
      if (!status || status === "exited" || status === "dead") return true
      if (Date.now() >= deadline) return false
      await sleep(this.pollIntervalMs)
    }
  }

  removeAll(): void {
    for (const container of this.containers.splice(0)) {
      runDocker(this.options.context, ["rm", "-f", "-v", container], {
        allowFailure: true,
        secrets: this.secretValues.get(container) ?? [],
      })
    }
    this.readyCommands.clear()
    this.secretValues.clear()
  }
}
