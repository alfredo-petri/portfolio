// Real Docker adapters for the deployment orchestrator (Spec 004, 8.4; T15/T32/T43).
// They never touch host systemd, host Nginx, host firewall or host networks: each command uses the
// explicit disposable Docker context passed by the caller.
import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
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

export const containerDiagnostics = (
  context: string,
  container: string,
  secrets: readonly string[] = []
): string => {
  const state = runDocker(
    context,
    [
      "inspect",
      "--format",
      "status={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} restarts={{.RestartCount}}",
      container,
    ],
    { allowFailure: true, timeout: 10_000 }
  )
  const logs = runDocker(context, ["logs", "--tail", "40", container], {
    allowFailure: true,
    timeout: 10_000,
  })
  const stateText = `${state.stdout}${state.stderr}`.trim() || "inspect failed"
  const logText = redactDiagnosticText(`${logs.stdout}${logs.stderr}`, secrets).trim()
  return `container=${container} ${stateText}${logText ? `\n${logText}` : ""}`
}

export const uniqueContainerName = (prefix: string, purpose: string): string =>
  `${prefix}-${purpose}-${process.pid}-${Date.now()}-${randomBytes(3).toString("hex")}`

export const runDocker = (
  context: string,
  args: readonly string[],
  options: { allowFailure?: boolean; timeout?: number; secrets?: readonly string[] } = {}
): { status: number | null; stdout: string; stderr: string } => {
  const secrets = options.secrets ?? []
  const result = spawnSync("docker", ["--context", context, ...args], {
    encoding: "utf8",
    env: cleanEnv(),
    timeout: options.timeout ?? 60_000,
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error) throw new Error(redactDiagnosticText(result.error.message, secrets))
  if (!options.allowFailure && result.status !== 0) {
    throw new Error(
      `docker ${redactDiagnosticText(args.join(" "), secrets)} failed (${result.status}): ${redactDiagnosticText(
        result.stderr || result.stdout,
        secrets
      )}`
    )
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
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

  private exec(args: readonly string[]): CommandResult {
    const result = runDocker(this.options.context, ["exec", this.options.container, ...args], {
      allowFailure: true,
    })
    return {
      ok: result.status === 0,
      output: `${result.stdout}${result.stderr}`.trim(),
    }
  }

  async testCandidate(configPath: string): Promise<CommandResult> {
    return this.exec(["nginx", "-t", "-c", configPath])
  }

  async testActive(): Promise<CommandResult> {
    return this.exec(["nginx", "-t"])
  }

  async reload(): Promise<CommandResult> {
    return this.exec(["nginx", "-s", "reload"])
  }

  async workers(): Promise<NginxWorkerGeneration> {
    const script = `master=$(cat ${this.pidFile}); echo "MASTER:$master"; ps -eo pid,ppid,args`
    const result = this.exec(["sh", "-c", script])
    if (!result.ok) throw new Error(`cannot inspect Nginx workers: ${result.output}`)
    const masterMatch = /^MASTER:(\d+)$/m.exec(result.output)
    if (!masterMatch) throw new Error("cannot read Nginx master PID from pid file")
    const masterPid = Number(masterMatch[1])
    const workerPids: number[] = []
    const activeWorkerPids: number[] = []
    for (const line of result.output.split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line)
      if (!match) continue
      const pid = Number(match[1])
      const ppid = Number(match[2])
      const command = match[3]
      if (
        pid === masterPid ||
        ppid !== masterPid ||
        !command.includes("nginx") ||
        command.includes("master process")
      ) {
        continue
      }
      workerPids.push(pid)
      if (!command.includes("shutting down")) activeWorkerPids.push(pid)
    }
    return { masterPid, workerPids, activeWorkerPids }
  }
}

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

const runContainerSpec = (context: string, containerName: string, spec: DockerRunSpec): void => {
  const entries = Object.entries(spec.env ?? {}).filter(
    (entry): entry is [string, string] => entry[1] !== undefined
  )
  const secrets = envSecrets(spec.env)
  if (entries.length === 0) {
    runDocker(context, dockerRunArgs(containerName, spec, undefined), { secrets })
    return
  }
  for (const [key, value] of entries) {
    if (value.includes("\n") || value.includes("\r")) {
      throw new Error(`environment value for ${key} must not contain a newline`)
    }
  }
  const directory = mkdtempSync(join(tmpdir(), "portfolio-p3o-env-"))
  try {
    const envFile = join(directory, "env")
    writeFileSync(envFile, `${entries.map(([key, value]) => `${key}=${value}`).join("\n")}\n`, {
      mode: 0o600,
    })
    chmodSync(envFile, 0o600)
    runDocker(context, dockerRunArgs(containerName, spec, envFile), { secrets })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

export type DockerWorkerRuntimeOptions = {
  readonly context: string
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
    this.options = options
    this.healthUrl = options.healthUrl ?? "http://127.0.0.1:9464/health/ready"
    this.pollIntervalMs = options.pollIntervalMs ?? 100
  }

  private inspect(container: string): { status: string; exitCode: number | null } | undefined {
    const result = runDocker(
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
        "io.portfolio.p3o.service": "worker",
        "io.portfolio.p3o.slot": input.slot,
        "io.portfolio.p3o.digest": input.digest,
        "io.portfolio.p3o.generation": String(input.generation),
      },
    }
    const secrets = envSecrets(spec.env)
    const known = new Set(input.knownContainerIds ?? [])
    const orphanLines = runDocker(
      this.options.context,
      [
        "ps",
        "--format",
        "{{.ID}}|{{.Names}}",
        "--filter",
        "label=io.portfolio.p3o.service=worker",
        "--filter",
        `label=io.portfolio.p3o.slot=${input.slot}`,
      ],
      { secrets }
    )
      .stdout.split(/\r?\n/)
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
      runContainerSpec(this.options.context, containerName, spec)
    } catch (error) {
      try {
        runDocker(this.options.context, ["rm", "-f", "-v", containerName], {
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
      containerDiagnostics(
        this.options.context,
        instance.containerId,
        this.secretValues.get(instance.containerId) ?? []
      )
    while (Date.now() < deadline) {
      const state = this.inspect(instance.containerId)
      if (!state || state.status !== "running") {
        throw new Error(`worker container exited before readiness: ${diagnostic()}`)
      }
      const probe = runDocker(
        this.options.context,
        [
          "exec",
          instance.containerId,
          "node",
          "--input-type=module",
          "-e",
          `try { const r = await fetch(${JSON.stringify(this.healthUrl)}, { signal: AbortSignal.timeout(1500) }); process.exit(r.status === 200 ? 0 : 1) } catch { process.exit(1) }`,
        ],
        { allowFailure: true, timeout: 5_000 }
      )
      if (probe.status === 0) return true
      await sleep(this.pollIntervalMs)
    }
    throw new Error(`worker container did not become ready in ${timeoutMs} ms: ${diagnostic()}`)
  }

  async signalTerm(instance: WorkerInstance): Promise<void> {
    const state = this.inspect(instance.containerId)
    if (!state || state.status === "exited" || state.status === "dead") return
    const secrets = this.secretValues.get(instance.containerId) ?? []
    const result = runDocker(
      this.options.context,
      ["kill", "--signal", "SIGTERM", instance.containerId],
      { allowFailure: true, secrets }
    )
    if (result.status === 0) return
    const after = this.inspect(instance.containerId)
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
      const state = this.inspect(instance.containerId)
      if (!state || state.status === "exited" || state.status === "dead") {
        return { exited: true, code: state?.exitCode ?? null, signal: null }
      }
      if (Date.now() >= deadline) return { exited: false, code: null, signal: null }
      await sleep(this.pollIntervalMs)
    }
  }

  async isAlive(instance: WorkerInstance): Promise<boolean> {
    const state = this.inspect(instance.containerId)
    return state?.status === "running" || state?.status === "restarting"
  }

  async discard(instance: WorkerInstance): Promise<void> {
    runDocker(this.options.context, ["rm", "-f", "-v", instance.containerId], {
      allowFailure: true,
      secrets: this.secretValues.get(instance.containerId) ?? [],
    })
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
    this.options = options
    this.pollIntervalMs = options.pollIntervalMs ?? 100
  }

  private inspect(container: string): string | undefined {
    const result = runDocker(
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
    const spec: DockerEdgeSlotRunSpec = {
      ...baseSpec,
      labels: {
        ...baseSpec.labels,
        "io.portfolio.p3o.service": input.service,
        "io.portfolio.p3o.slot": input.slot,
        "io.portfolio.p3o.digest": input.digest,
        "io.portfolio.p3o.generation": String(input.generation),
      },
    }
    const secrets = envSecrets(spec.env)
    const orphans = runDocker(
      this.options.context,
      [
        "ps",
        "-q",
        "--filter",
        `label=io.portfolio.p3o.service=${input.service}`,
        "--filter",
        `label=io.portfolio.p3o.slot=${input.slot}`,
      ],
      { secrets }
    )
      .stdout.split(/\s+/)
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
      runContainerSpec(this.options.context, containerName, spec)
    } catch (error) {
      try {
        runDocker(this.options.context, ["rm", "-f", "-v", containerName], {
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
      containerDiagnostics(
        this.options.context,
        instance.containerId,
        this.secretValues.get(instance.containerId) ?? []
      )
    while (Date.now() < deadline) {
      const status = this.inspect(instance.containerId)
      if (status !== "running") {
        throw new Error(`edge container exited before readiness: ${diagnostic()}`)
      }
      if (!command) return true
      const probe = runDocker(this.options.context, ["exec", instance.containerId, ...command], {
        allowFailure: true,
        timeout: 5_000,
        secrets: this.secretValues.get(instance.containerId) ?? [],
      })
      if (probe.status === 0) {
        const stillRunning = this.inspect(instance.containerId)
        if (stillRunning === "running") return true
        throw new Error(`edge container exited after readiness probe: ${diagnostic()}`)
      }
      await sleep(this.pollIntervalMs)
    }
    throw new Error(`edge container did not become ready in ${timeoutMs} ms: ${diagnostic()}`)
  }

  async isAlive(instance: EdgeSlotInstance): Promise<boolean> {
    const status = this.inspect(instance.containerId)
    return status === "running" || status === "restarting"
  }

  async terminate(instance: EdgeSlotInstance, timeoutMs: number): Promise<boolean> {
    const initial = this.inspect(instance.containerId)
    if (!initial || initial === "exited" || initial === "dead") return true
    const secrets = this.secretValues.get(instance.containerId) ?? []
    if (initial === "running") {
      const killed = runDocker(
        this.options.context,
        ["kill", "--signal", "SIGTERM", instance.containerId],
        { allowFailure: true, secrets }
      )
      if (killed.status !== 0) {
        const after = this.inspect(instance.containerId)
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
      const status = this.inspect(instance.containerId)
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
