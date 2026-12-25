// The production Compose file as a disposable project: real images and the repository files in place
// of /opt/portfolio, with an implicit TLS mail server in place of the relay.
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import {
  type ComposeService,
  FIXTURE_ENV,
  productionCompose,
  type RenderedCompose,
  ROOT,
} from "./compose.mts"
import {
  compose,
  docker,
  dockerContext,
  removeDirectory,
  sandbox,
  uniqueName,
  writeComposeFixture,
} from "./fixture.mts"

const NODE_IMAGE =
  "node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214"

const SIGNOZ_IMAGES = {
  SIGNOZ_COLLECTOR_IMAGE:
    "signoz/signoz-otel-collector@sha256:c18e4cbb4f34dfef01523ca0f796c2d4967bc86c9dfde61da62c1b48b9f4eb88",
  SIGNOZ_UI_IMAGE:
    "signoz/signoz@sha256:d07c7c4192faa404a0638cfd1709d6063bd278f8292e91357c8d03637906b3ce",
  SIGNOZ_KEEPER_IMAGE:
    "clickhouse/clickhouse-keeper@sha256:525b8b0f93ccb371131c46f22a066ea43d33d74aba314203e8044609945d8524",
  SIGNOZ_CLICKHOUSE_IMAGE:
    "clickhouse/clickhouse-server@sha256:cacf32d6884291dc2ff5e0156a97f46fc53ff7c929a7906d114e268a929dfd3a",
}

export const CREDENTIALS = {
  SIGNOZ_CLICKHOUSE_USER: "signoz-test-client",
  SIGNOZ_CLICKHOUSE_PASSWORD: "synthetic-clickhouse-password",
  SIGNOZ_METADATA_USER: "signoz-test-meta",
  SIGNOZ_METADATA_PASSWORD: "synthetic-metadata-password",
  SIGNOZ_ADMIN_EMAIL: "admin@example.test",
  SIGNOZ_ADMIN_PASSWORD: "Synthetic-admin-password-1",
}

const RELAY = "smtp-relay"

// Prints one JSON line per accepted message.
const RELAY_SCRIPT = `
import { readFileSync } from "node:fs"
import tls from "node:tls"
const options = { key: readFileSync("/relay/relay.key"), cert: readFileSync("/relay/relay.pem") }
tls.createServer(options, (socket) => {
  let buffer = "", inData = false, authenticated = false
  socket.on("error", () => undefined)
  socket.write("220 relay ESMTP\\r\\n")
  socket.on("data", (chunk) => {
    buffer += chunk
    for (;;) {
      const end = buffer.indexOf(inData ? "\\r\\n.\\r\\n" : "\\r\\n")
      if (end < 0) return
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + (inData ? 5 : 2))
      if (inData) {
        inData = false
        const subject = /^Subject: (.*)$/m.exec(line)?.[1].trim()
        console.log(JSON.stringify({ subject, authenticated }))
        socket.write("250 queued\\r\\n")
      } else if (line.startsWith("EHLO")) socket.write("250-relay\\r\\n250 AUTH PLAIN\\r\\n")
      else if (line.startsWith("AUTH PLAIN ")) {
        const [, user, password] = Buffer.from(line.slice(11), "base64").toString().split("\\0")
        authenticated = user === "relay-user" && password === "relay-password"
        socket.write(authenticated ? "235 ok\\r\\n" : "535 no\\r\\n")
      } else if (line === "DATA") { inData = true; socket.write("354 go\\r\\n") }
      else if (line === "QUIT") socket.end("221 bye\\r\\n")
      else socket.write("250 ok\\r\\n")
    }
  })
}).listen(465)
`

// Subnets of the disposable networks, all free in this Docker: the ones of production may belong to
// another stack of the same machine, or to production itself.
const freeSubnets = (count: number): string[] => {
  const ids = docker(["network", "ls", "--quiet"]).stdout.split("\n").filter(Boolean)
  // A network may disappear between the two commands.
  const inspected = docker(
    ["network", "inspect", "--format", "{{range .IPAM.Config}}{{.Subnet}} {{end}}", ...ids],
    { allowFailure: true }
  ).stdout
  const used = inspected.split(/\s+/).filter(Boolean)
  const free = new Set<string>()
  while (free.size < count) {
    const prefix = `10.${64 + Math.floor(Math.random() * 64)}.${Math.floor(Math.random() * 256)}`
    // Docker gives /16 or smaller networks out of 10.0.0.0/8, so the first two octets decide.
    if (!used.some((subnet) => subnet.startsWith(`${prefix.split(".", 2).join(".")}.`))) {
      free.add(`${prefix}.0/24`)
    }
  }
  return [...free]
}

const MIGRATION_PASSWORD = "synthetic-migration-password"
const API_PASSWORD = "synthetic-api-password"
const WORKER_PASSWORD = "synthetic-worker-password"
const ADMIN_PASSWORD = "synthetic-postgres-password"
const secret = (label: string) => `synthetic-${label}-${"x".repeat(32)}`
const databaseUrl = (role: string, password: string) =>
  `postgres://${role}:${password}@postgres:5432/portfolio`

// Replaces the env files of the host, which are never read here.
const productEnvironment = (name: string): Record<string, string> => {
  if (/^api-/.test(name)) {
    return {
      DATABASE_URL: databaseUrl("portfolio_api", API_PASSWORD),
      PORTFOLIO_ORGANIZATION_ID: "0190d5a0-0000-7000-8000-00000000e001",
      OPERATION_HASH_SECRET: secret("operation"),
      BETTER_AUTH_SECRET: secret("auth"),
      CONTACT_RATE_LIMIT_SECRET: secret("rate-limit"),
      GITHUB_CLIENT_ID: "github-client",
      GITHUB_CLIENT_SECRET: "github-secret",
    }
  }
  if (name === "worker") {
    return {
      DATABASE_URL: databaseUrl("portfolio_worker", WORKER_PASSWORD),
      PORTFOLIO_ORGANIZATION_ID: "0190d5a0-0000-7000-8000-00000000e001",
    }
  }
  if (name === "migration") {
    return { DATABASE_URL: databaseUrl("portfolio_migration", MIGRATION_PASSWORD) }
  }
  return {}
}

export type StackOptions = {
  services?: (name: string) => boolean
  // Local image tags of the release services, by variable.
  images?: Record<string, string>
  environment?: Record<string, Record<string, string>>
  change?: (services: Record<string, ComposeService>) => void
}

export class ProductionStack {
  readonly directory = sandbox("production-stack")
  readonly project = uniqueName("stack")
  readonly prefix = uniqueName("stacknet")
  private readonly options: StackOptions
  private readonly rendered: RenderedCompose
  private file = ""

  constructor(options: StackOptions = {}) {
    this.options = options
    this.rendered = productionCompose(
      {},
      {
        ...SIGNOZ_IMAGES,
        ...CREDENTIALS,
        PORTFOLIO_NET_PREFIX: this.prefix,
        PORTFOLIO_POSTGRES_ADMIN_PASSWORD: ADMIN_PASSWORD,
        ALERTS_RECIPIENT: "owner@example.test",
        ALERTS_SMTP_HOST: RELAY,
        ALERTS_SMTP_PORT: "465",
        ALERTS_SMTP_FROM: "alerts@example.test",
        ALERTS_SMTP_USERNAME: "relay-user",
        ALERTS_SMTP_PASSWORD: "relay-password",
      }
    )
    const networks = Object.values(this.rendered.networks ?? {}) as { ipam?: unknown }[]
    const subnets = freeSubnets(networks.length)
    for (const [index, network] of networks.entries()) {
      network.ipam = { config: [{ subnet: subnets[index] }] }
    }
    const relay = join(this.directory, "relay")
    mkdirSync(relay)
    writeFileSync(join(relay, "relay.mjs"), RELAY_SCRIPT)
    const certificate = spawnSync(
      "openssl",
      [
        ...["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"],
        ...["-keyout", join(relay, "relay.key"), "-out", join(relay, "relay.pem"), "-days", "2"],
        ...["-subj", `/CN=${RELAY}`, "-addext", `subjectAltName=DNS:${RELAY}`],
      ],
      { encoding: "utf8" }
    )
    if (certificate.status !== 0) throw new Error(certificate.stderr)
    chmodSync(join(relay, "relay.key"), 0o644)
    this.configure()
  }

  // Writes the Compose file again; `change` breaks or repairs the services of the next start.
  configure(change?: (services: Record<string, ComposeService>) => void): void {
    const { images = {}, environment = {} } = this.options
    const include = this.options.services ?? (() => true)
    const relay = join(this.directory, "relay")
    const services: Record<string, ComposeService> = {}
    for (const [name, original] of Object.entries(this.rendered.services)) {
      if (original.profiles && name !== "migration") continue
      if (!include(name)) continue
      const service = structuredClone(original)
      const local = Object.entries(images).find(
        ([variable]) => service.image === FIXTURE_ENV[variable]
      )
      if (local) service.image = local[1]
      service.environment = {
        ...service.environment,
        ...productEnvironment(name),
        ...environment[name],
      }
      service.volumes = ((service.volumes ?? []) as { source: string }[]).map((mount) => ({
        ...mount,
        source: this.hostPath(mount.source),
      }))
      services[name] = service
    }
    const ui = services["signoz-ui"]
    if (ui) {
      ui.environment = {
        ...ui.environment,
        SSL_CERT_FILE: "/relay/relay.pem",
        // Production keeps the defaults of SigNoz, which look 2 minutes back and wait 1 minute.
        SIGNOZ_RULER_EVAL__DELAY: "0s",
        SIGNOZ_ALERTMANAGER_SIGNOZ_ROUTE_GROUP__WAIT: "5s",
      }
      ;(ui.volumes as unknown[]).push({
        type: "bind",
        source: relay,
        target: "/relay",
        read_only: true,
      })
      services[RELAY] = {
        image: NODE_IMAGE,
        command: ["node", "/relay/relay.mjs"],
        volumes: [{ type: "bind", source: relay, target: "/relay", read_only: true }],
        networks: { "net-egress-alerts": {} },
      }
    }
    change?.(services)
    this.file = writeComposeFixture(this.directory, {
      name: this.project,
      services,
      ...(this.rendered.networks ? { networks: this.rendered.networks } : {}),
      volumes: Object.fromEntries(Object.keys(this.rendered.volumes ?? {}).map((key) => [key, {}])),
    })
  }

  private hostPath(source: string): string {
    if (source.startsWith("/opt/portfolio/")) return source.replace("/opt/portfolio", ROOT)
    if (!source.startsWith("/run/")) return source
    const path = join(this.directory, source)
    if (source.endsWith("/loaded")) {
      mkdirSync(join(path, ".."), { recursive: true })
      if (!existsSync(path)) writeFileSync(path, "")
    } else {
      // systemd-tmpfiles gives each directory to its service; the test cannot change owners.
      mkdirSync(path, { recursive: true })
      chmodSync(path, 0o777)
    }
    return path
  }

  compose(args: readonly string[], options: { allowFailure?: boolean; timeout?: number } = {}) {
    return compose(this.file, this.project, args, { timeout: 660_000, ...options })
  }

  // Arguments for a `docker` child process that runs beside the test.
  composeArguments(args: readonly string[]): string[] {
    return [
      ...["--context", dockerContext(), "compose", "--project-name", this.project],
      ...["-f", this.file, ...args],
    ]
  }

  container(service: string): string {
    return this.compose(["ps", "--all", "--quiet", service]).stdout.trim()
  }

  state(service: string): string {
    const id = this.container(service)
    if (!id) return "missing"
    const format =
      "{{.State.Status}} {{.State.ExitCode}}{{if .State.Health}} {{.State.Health.Status}}{{end}}"
    return docker(["inspect", "--format", format, id]).stdout.trim()
  }

  logs(service: string): string {
    const { stdout, stderr } = this.compose(["logs", "--no-log-prefix", service])
    return stdout + stderr
  }

  mails(): { subject: string; authenticated: boolean }[] {
    return this.logs(RELAY)
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as { subject: string; authenticated: boolean })
  }

  sql(query: string): string {
    return docker([
      ...["exec", this.container("signoz-clickhouse"), "clickhouse-client"],
      ...["--user", CREDENTIALS.SIGNOZ_CLICKHOUSE_USER],
      ...["--password", CREDENTIALS.SIGNOZ_CLICKHOUSE_PASSWORD, "--query", query],
    ]).stdout.trim()
  }

  // Runs a script in a container that only shares one network with the stack.
  runScript(network: string, script: string): string {
    const path = join(this.directory, "script.mjs")
    writeFileSync(path, script)
    return docker([
      ...["run", "--rm", "--network", `${this.prefix}-${network}`],
      ...["--volume", `${path}:/script.mjs:ro`, NODE_IMAGE, "node", "/script.mjs"],
    ]).stdout
  }

  // The deploy steps that precede the first start: roles, migrations and queues.
  prepareDatabase(): void {
    this.compose(["up", "--detach", "--wait", "postgres"])
    this.compose([
      ...["run", "--rm", "--no-deps"],
      ...["--env", `DATABASE_ADMIN_URL=${databaseUrl("postgres", ADMIN_PASSWORD)}`],
      ...["--env", `PORTFOLIO_MIGRATION_PASSWORD=${MIGRATION_PASSWORD}`],
      ...["--env", `PORTFOLIO_API_PASSWORD=${API_PASSWORD}`],
      ...["--env", `PORTFOLIO_WORKER_PASSWORD=${WORKER_PASSWORD}`],
      ...["--env", "PORTFOLIO_BACKUP_PASSWORD=synthetic-backup-password"],
      ...["migration", "node_modules/@portfolio/db/dist/cli/provision-roles.js"],
    ])
    this.compose(["run", "--rm", "--no-deps", "migration"])
  }

  remove(): void {
    this.compose(["--profile", "*", "down", "--volumes", "--remove-orphans", "--timeout", "5"], {
      allowFailure: true,
    })
    removeDirectory(this.directory)
  }
}
