// Runs the versioned alert evaluator as a process, with a local SMTP sink, a local HTTPS origin and
// stand-ins for the host programs. Nothing leaves the loopback interface.
import { spawn, spawnSync } from "node:child_process"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { createServer as createHttpsServer } from "node:https"
import { createServer, type AddressInfo, type Server, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

export const ALERTING = resolve(import.meta.dirname, "../../../alerting")
export const EVALUATOR = join(ALERTING, "evaluator.py")

export type ProcessResult = { status: number | null; stdout: string; stderr: string }

export const runProcess = (
  command: string,
  args: readonly string[],
  env: Record<string, string | undefined>
): Promise<ProcessResult> =>
  new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()))
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()))
    child.on("error", reject)
    child.on("close", (status) => resolveRun({ status, stdout, stderr }))
  })

const listen = (server: Server): Promise<number> =>
  new Promise((resolveListen, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolveListen((server.address() as AddressInfo).port))
  })

export type Mail = { subject: string; text: string; auth: string[] }

export type SmtpSink = {
  port: number
  connections: () => number
  mails: Mail[]
  close: () => Promise<void>
}

export type SmtpBehavior = {
  // Delay before each reply.
  delayMs?: number
  // Refuses this many connections before serving.
  failFirst?: number
  rejectAuth?: boolean
  // Aborts the connection with RST right after the 221 reply.
  resetAfterQuit?: boolean
}

export const startSmtpSink = async (behavior: SmtpBehavior = {}): Promise<SmtpSink> => {
  const mails: Mail[] = []
  const sockets = new Set<Socket>()
  let connections = 0
  const server = createServer((socket) => {
    connections += 1
    sockets.add(socket)
    socket.on("error", () => undefined)
    socket.on("close", () => sockets.delete(socket))
    if (connections <= (behavior.failFirst ?? 0)) {
      socket.end("421 try again later\r\n")
      return
    }
    const auth: string[] = []
    let buffer = ""
    let inData = false
    const reply = (text: string, then?: () => void) =>
      setTimeout(() => socket.write(`${text}\r\n`, then), behavior.delayMs ?? 0)
    reply("220 local.test ESMTP")
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8")
      for (;;) {
        const end = buffer.indexOf(inData ? "\r\n.\r\n" : "\r\n")
        if (end < 0) return
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + (inData ? 5 : 2))
        if (inData) {
          inData = false
          const [head = "", ...body] = line.split("\r\n\r\n")
          const subject = /^Subject: (.*(?:\r\n[ \t].*)*)/m.exec(head)?.[1] ?? ""
          mails.push({
            subject: subject.replace(/\r\n[ \t]/g, " "),
            text: body.join("\r\n\r\n"),
            auth: [...auth],
          })
          reply("250 queued")
        } else if (line.toUpperCase().startsWith("EHLO")) {
          reply("250-local.test\r\n250 AUTH PLAIN")
        } else if (line.startsWith("AUTH PLAIN ")) {
          auth.push(line.slice("AUTH PLAIN ".length))
          reply(behavior.rejectAuth ? `535 rejected ${auth[0]}` : "235 authenticated")
        } else if (line.toUpperCase() === "DATA") {
          inData = true
          reply("354 end with .")
        } else if (line.toUpperCase() === "QUIT") {
          reply("221 bye", () => {
            if (behavior.resetAfterQuit) socket.resetAndDestroy()
            else socket.end()
          })
        } else {
          reply("250 ok")
        }
      }
    })
  })
  return {
    port: await listen(server),
    connections: () => connections,
    mails,
    close: () => {
      for (const socket of sockets) socket.destroy()
      return new Promise((resolveClose) => server.close(() => resolveClose()))
    },
  }
}

const ORIGIN = "origin.example.test"

const createCertificate = (directory: string, name: string, days: number): void => {
  const result = spawnSync(
    "openssl",
    [
      ...["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"],
      ...["-keyout", join(directory, `${name}.key`), "-out", join(directory, `${name}.pem`)],
      ...["-days", String(days), "-subj", `/CN=${ORIGIN}`],
      ...["-addext", `subjectAltName=DNS:${ORIGIN}`],
    ],
    { encoding: "utf8" }
  )
  if (result.status !== 0) throw new Error(result.stderr)
}

export type Container = {
  id: string
  service: string
  status: string
  exit_code: number
  restarts: number
  health: string | null
}

const SERVICES = [
  ...["postgres", "worker", "api-a", "api-b", "web-a", "web-b", "rum-a", "rum-b"],
  ...["signoz-alert-rules", "signoz-clickhouse", "signoz-keeper", "signoz-metadata-db"],
  ...["signoz-otel-collector", "signoz-ui", "signoz-ui-forwarder"],
]

// Seconds that a success counts for.
const JOB_VALIDITY: Record<string, number> = {
  backup: 30 * 3_600,
  "backup-verify": 30 * 3_600,
  "erasure-export": 3_600,
}

export type HostState = {
  containers: Record<string, Container>
  units: Record<string, string>
  disk: number
  // Usage of the filesystems besides the root, by mount point.
  otherDisks: Record<string, number>
  memoryUsed: number
  // Busy share of the CPU between two evaluations, in percent.
  cpu: number
  certificateDays: 90 | 10
  // Status answered by the origin per route.
  routes: Record<string, number>
}

// A host with every signal healthy, whose state each test changes. Time only moves with `advance`.
export class FakeHost {
  readonly directory = mkdtempSync(join(tmpdir(), "portfolio-alerting-"))
  readonly evidence = join(this.directory, "evidence")
  readonly observation = join(this.directory, "observation")
  readonly origins = join(this.directory, "origins")
  private readonly servers: Server[] = []
  private readonly ports: Record<number, number> = {}
  private cpuTotal = 1_000_000
  private cpuBusy = 0
  now = Date.now() / 1000
  // Output of the last healthcheck, which `docker inspect` prints without escaping.
  healthOutput = ""
  // The Docker command stops answering.
  dockerFails = false
  // Context that the operator chose in portfolio.env.
  context = "default"
  // Observes the containers of a real Compose project instead of the ones in the state.
  dockerProject?: { context: string; project: string }
  sink!: SmtpSink
  state: HostState = {
    containers: Object.fromEntries([
      ...SERVICES.map((service): [string, Container] => [
        service,
        {
          id: `id-${service}`,
          service,
          status: "running",
          exit_code: 0,
          restarts: 0,
          health: service === "signoz-ui-forwarder" ? null : "healthy",
        },
      ]),
      ...["signoz-retention", "signoz-schema-migrator"].map((service): [string, Container] => [
        service,
        { id: `id-${service}`, service, status: "exited", exit_code: 0, restarts: 0, health: null },
      ]),
    ]),
    units: {
      "portfolio.service": "active",
      "portfolio-firewall.service": "active",
      "portfolio-telemetry.service": "active",
      "certbot.service": "inactive",
    },
    disk: 40,
    otherDisks: {},
    memoryUsed: 50,
    cpu: 10,
    certificateDays: 90,
    routes: { "/": 200, "/v1/": 404 },
  }

  static async start(behavior: SmtpBehavior = {}): Promise<FakeHost> {
    const host = new FakeHost()
    host.sink = await startSmtpSink(behavior)
    for (const name of ["bin", "evidence", "memory", "observation", "origins", "proc", "state"]) {
      mkdirSync(join(host.directory, name))
    }
    for (const days of [90, 10]) {
      createCertificate(host.directory, String(days), days)
      const server = createHttpsServer(
        {
          key: readFileSync(join(host.directory, `${days}.key`)),
          cert: readFileSync(join(host.directory, `${days}.pem`)),
        },
        (request, response) => {
          response.writeHead(host.state.routes[request.url ?? ""] ?? 500)
          response.end()
        }
      )
      host.servers.push(server)
      host.ports[days] = await listen(server)
    }
    writeFileSync(
      join(host.directory, "ca.pem"),
      ["90.pem", "10.pem"].map((name) => readFileSync(join(host.directory, name), "utf8")).join("")
    )
    host.recordJobs()
    return host
  }

  // Jobs that succeed again before each evaluation, because no evidence stays valid for long.
  private readonly regular = new Set<string>()
  recordJobs(): void {
    for (const job of Object.keys(JOB_VALIDITY)) this.recordJob(job, {})
  }

  // An outcome with changes stays as it is; without them the job keeps succeeding.
  recordJob(job: string, changes: Record<string, unknown>): void {
    const finished = Number(changes.finished_at ?? this.now - 30)
    const evidence = {
      started_at: this.now - 60,
      finished_at: finished,
      succeeded: true,
      codes: [],
      valid_until: finished + (JOB_VALIDITY[job] ?? 0),
      ...changes,
    }
    this.writeEvidence(job, JSON.stringify(evidence))
    if (Object.keys(changes).length === 0) this.regular.add(job)
  }

  writeEvidence(job: string, content: string | undefined): void {
    this.regular.delete(job)
    const path = join(this.evidence, `${job}.json`)
    if (content === undefined) rmSync(path, { force: true, recursive: true })
    else writeFileSync(path, content)
  }

  program(name: string, body: string): void {
    const path = join(this.directory, "bin", name)
    writeFileSync(path, `#!/bin/sh\n${body}\n`)
    chmodSync(path, 0o755)
  }

  private writeHostPrograms(): void {
    const { containers, units, disk, otherDisks, memoryUsed } = this.state
    const shown = Object.entries(units).map(
      ([name, active]) => `Id=${name}\nLoadState=loaded\nActiveState=${active}\nResult=success\n`
    )
    writeFileSync(join(this.directory, "units"), shown.join("\n"))
    this.program("systemctl", `cat ${join(this.directory, "units")}`)
    const disks = Object.entries({ "/": disk, ...otherDisks }).map(
      ([target, percent]) => `${percent} ${target}`
    )
    this.program(
      "df",
      `printf 'Use%% Mounted on\\n'; printf ' %s%% %s\\n' ${disks.join(" ")}; echo '   - /dev'`
    )
    writeFileSync(
      join(this.directory, "proc/meminfo"),
      `MemTotal: 1000 kB\nMemFree: 1 kB\nMemAvailable: ${1000 - memoryUsed * 10} kB\n`
    )
    if (this.dockerProject) return
    // Like Docker, a container without a healthcheck has no Health.
    const inspected = Object.values(containers).map((container) =>
      JSON.stringify({
        id: container.id,
        service: container.service,
        restarts: container.restarts,
        state: {
          Status: container.status,
          ExitCode: container.exit_code,
          ...(container.health
            ? { Health: { Status: container.health, Log: [{ Output: this.healthOutput }] } }
            : {}),
        },
      })
    )
    writeFileSync(join(this.directory, "containers"), `${inspected.join("\n")}\n`)
    this.program(
      "docker",
      `${this.dockerFails ? "exit 1\n" : ""}case "$*" in "--context ${this.context} "*) ;; *) exit 1;; esac
case "$*" in *" ps "*) echo id;; *) cat ${join(this.directory, "containers")};; esac`
    )
  }

  advance(seconds: number): void {
    this.now += seconds
    this.cpuTotal += seconds * 100
    this.cpuBusy += seconds * this.state.cpu
  }

  private environment(extra: Record<string, string | undefined>) {
    return {
      PATH: `${join(this.directory, "bin")}:${process.env.PATH}`,
      PYTHONDONTWRITEBYTECODE: "1",
      SSL_CERT_FILE: join(this.directory, "ca.pem"),
      ALERTS_RECIPIENT: "owner@example.test",
      ALERTS_SMTP_HOST: "127.0.0.1",
      ALERTS_SMTP_PORT: String(this.sink.port),
      ALERTS_SMTP_TLS: "none",
      ALERTS_SMTP_FROM: "portfolio@example.test",
      ...extra,
    }
  }

  async observe(): Promise<ProcessResult> {
    this.writeHostPrograms()
    const { context, project } = this.dockerProject ?? {
      context: this.context,
      project: "portfolio",
    }
    const environment = join(this.directory, "portfolio.env")
    writeFileSync(
      environment,
      `PORTFOLIO_POSTGRES_ADMIN_PASSWORD=x\nPORTFOLIO_DOCKER_CONTEXT="${context}"\n`
    )
    const result = await runProcess(
      "python3",
      [
        ...[EVALUATOR, "--observation", this.observation, "observe", "--origins", this.origins],
        ...["--environment", environment, "--project", project],
      ],
      this.environment({ HOME: process.env.HOME })
    )
    // The observation carries the real clock; the evaluation below runs on the clock of the test.
    const path = join(this.observation, "host.json")
    const observation = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
    writeFileSync(path, JSON.stringify({ ...observation, observed_at: this.now }))
    return result
  }

  evaluate(extra: Record<string, string | undefined> = {}): Promise<ProcessResult> {
    for (const job of [...this.regular]) this.recordJob(job, {})
    const idle = this.cpuTotal - this.cpuBusy
    writeFileSync(
      join(this.directory, "proc/stat"),
      `cpu ${this.cpuBusy} 0 0 ${idle} 0 0 0 0 0 0\n`
    )
    return runProcess(
      "python3",
      [
        ...[EVALUATOR, "--evidence", this.evidence, "--observation", this.observation, "evaluate"],
        ...["--memory", join(this.directory, "memory")],
        ...["--state", join(this.directory, "state"), "--proc", join(this.directory, "proc")],
        ...["--origin", `https://${ORIGIN}`],
        ...["--address", `127.0.0.1:${this.ports[this.state.certificateDays]}`],
        ...["--now", String(this.now)],
      ],
      this.environment(extra)
    )
  }

  // One run of portfolio-alerting.service per minute.
  async run(minutes: number): Promise<ProcessResult> {
    let result: ProcessResult = { status: 0, stdout: "", stderr: "" }
    for (let minute = 0; minute < minutes; minute += 1) {
      this.advance(60)
      await this.observe()
      result = await this.evaluate()
    }
    return result
  }

  touchEvaluator(ageSeconds: number): void {
    const path = join(this.observation, "evaluator.ok")
    writeFileSync(path, "", { flag: "a" })
    const instant = this.now - ageSeconds
    utimesSync(path, instant, instant)
  }

  async close(): Promise<void> {
    await this.sink.close()
    for (const server of this.servers) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
    rmSync(this.directory, { recursive: true, force: true })
  }
}

// Severity of each problem of a code, by name.
export type Minute = Record<string, "warning" | "critical">
export type SimulatedMail = { minute: number; state: string; severity: string; last: boolean }

const SIMULATION = `
import json, sys
import evaluator as e
code, start, minutes = json.load(sys.stdin)
state = e.usable_state({}, start)
mails = []
for minute, problems in enumerate(minutes):
    now = start + minute * 60
    findings = e.Findings()
    for name, severity in problems.items():
        findings.add(code, name, critical=severity == "critical")
    due = e.within_limit(e.transitions(findings, state["alerts"], now), state["mails"], now)
    e.mark_sent(state, due, now)
    # The next run reads the state from its file.
    state = e.usable_state(json.loads(json.dumps(state)), now)
    mails += [{"minute": minute, **{k: item[k] for k in ("state", "severity", "last")}} for item in due]
print(json.dumps(mails))
`

// The decisions of the evaluator about one code, a minute at a time from midnight UTC, without a
// process per minute.
export const simulateMails = (
  code: string,
  minutes: readonly Minute[],
  startMinute = 0
): SimulatedMail[] => {
  const start = Date.UTC(2026, 11, 25) / 1000 + startMinute * 60
  const result = spawnSync("python3", ["-c", SIMULATION], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, PYTHONPATH: ALERTING, PYTHONDONTWRITEBYTECODE: "1" },
    input: JSON.stringify([code, start, minutes]),
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.status !== 0) throw new Error(result.stderr)
  return JSON.parse(result.stdout) as SimulatedMail[]
}
