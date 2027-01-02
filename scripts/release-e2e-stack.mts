// Disposable release-stack harness for the Playwright E2E suite (Spec 004, T17/T20/T33, Q6(i)).
// It runs the exact images produced by the release images job behind the versioned Nginx test
// container: web Node, API, worker, PostgreSQL, RUM gateway and a test OTLP collector. Only
// containers, networks and directories created here are touched and they are removed on stop.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import https from "node:https"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import type { ReleaseDescriptor } from "./release-descriptor.mts"
import type { ReleaseService } from "./release-manifest.mts"
import {
  docker,
  fatalProbeError,
  NODE_IMAGE,
  POSTGRES_IMAGE,
  socketRequestScript,
  uniqueName,
  waitFor,
} from "../infra/docker/test/helpers/containers.mts"
import { stateOf } from "../infra/docker/test/helpers/web-answer.mts"
import { NGINX_IMAGE } from "../infra/nginx/test/helpers/nginx.mts"
import { startSanitizer, type StartedSanitizer } from "../infra/nginx/test/helpers/sanitizer.mts"

export const ROOT = resolve(import.meta.dirname, "..")
export const CANONICAL = "https://alfredopetri.dev.br"
export const ORG_ID = "0190d5a0-0000-7000-8000-00000000e001"

export const PAGE_ORIGINS = {
  production: CANONICAL,
  preview: "https://preview.example.test",
  isolated: "https://isolated.example.test",
  development: "https://alfredopetri.dev.br",
} as const

export type ReleaseMode = keyof typeof PAGE_ORIGINS

export type ImageState = {
  descriptor: ReleaseDescriptor
  // The local ID of each one. The job of the image with test content has only the ones that it uses.
  images: Partial<Record<ReleaseService, string>>
  // What the registry calls the release images, which Docker found for those IDs.
  digests?: Partial<Record<ReleaseService, string>>
}

export const readImageState = (path = process.env.PORTFOLIO_RELEASE_IMAGE_STATE): ImageState => {
  if (!path) {
    throw new Error("PORTFOLIO_RELEASE_IMAGE_STATE is required to run release E2E")
  }
  return JSON.parse(readFileSync(path, "utf8")) as ImageState
}

const containerUser = (): string => {
  const options = docker(["info", "--format", "{{json .SecurityOptions}}"]).stdout
  return options.includes("rootless")
    ? "0:0"
    : `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`
}

const freePort = (): Promise<number> =>
  new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close(() => resolvePort(port))
    })
  })

const envArgs = (env: Record<string, string>): string[] =>
  Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`])

const httpsRequest = ({
  port,
  path,
  method = "GET",
  headers = {},
  body,
}: {
  port: number
  path: string
  method?: string
  headers?: Record<string, string>
  body?: Buffer | string
}): Promise<{
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}> =>
  new Promise((resolveRequest, reject) => {
    const payload =
      body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(body)
    const requestHeaders: Record<string, string | number> = {
      Host: "alfredopetri.dev.br",
      ...headers,
    }
    if (payload !== undefined && requestHeaders["Content-Length"] === undefined) {
      requestHeaders["Content-Length"] = payload.length
    }
    const req = https.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: requestHeaders,
        rejectUnauthorized: false,
        servername: "alfredopetri.dev.br",
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk: Buffer) => chunks.push(chunk))
        res.on("end", () =>
          resolveRequest({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        )
      }
    )
    req.on("error", reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })

const containerLogs = (name: string): string => {
  const result = docker(["logs", name], { allowFailure: true })
  return `${result.stdout}${result.stderr}`
}

export const readNetworkSnapshot = (): string => {
  const parts: string[] = []
  for (const file of ["/proc/net/route", "/proc/net/ipv6_route"]) {
    try {
      parts.push(readFileSync(file, "utf8"))
    } catch {
      // Socket-less or restricted hosts still expose the interface list.
    }
  }
  try {
    parts.push(readdirSync("/sys/class/net").sort().join(","))
  } catch {
    // Fall back to the route snapshot alone when sysfs is unavailable.
  }
  return parts.join("\n")
}

export const waitForQuietState = async ({
  snapshot = readNetworkSnapshot,
  quietMs = 500,
  timeoutMs = 15_000,
  pollMs = 100,
  now = Date.now,
  sleep = (ms: number) => new Promise((resolveWait) => setTimeout(resolveWait, ms)),
}: {
  snapshot?: () => string
  quietMs?: number
  timeoutMs?: number
  pollMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
} = {}): Promise<void> => {
  let previous = snapshot()
  const startedAt = now()
  let stableSince = startedAt
  for (;;) {
    if (now() - startedAt > timeoutMs) {
      throw new Error("timed out waiting for stable host network after container swap")
    }
    await sleep(pollMs)
    const current = snapshot()
    if (current !== previous) {
      previous = current
      stableSince = now()
    } else if (now() - stableSince >= quietMs) {
      return
    }
  }
}

export type CollectorRequest = {
  method: string
  url: string
  headers: Record<string, unknown>
  body: string
}

export const collectorSubstitutionMetricCount = (
  requests: readonly CollectorRequest[],
  mode: ReleaseMode
): number => {
  let total = 0
  for (const entry of requests.filter((candidate) => candidate.url === "/v1/metrics")) {
    try {
      const payload = JSON.parse(entry.body) as {
        resourceMetrics?: {
          resource?: { attributes?: { key: string; value?: { stringValue?: string } }[] }
          scopeMetrics?: {
            metrics?: {
              name?: string
              sum?: { dataPoints?: { asInt?: string; asDouble?: number }[] }
            }[]
          }[]
        }[]
      }
      for (const resourceEntry of payload.resourceMetrics ?? []) {
        const environment = resourceEntry.resource?.attributes?.find(
          (attr) => attr.key === "deployment.environment"
        )?.value?.stringValue
        if (environment !== (mode === "production" ? "production" : mode)) continue
        for (const scope of resourceEntry.scopeMetrics ?? []) {
          for (const metric of scope.metrics ?? []) {
            if (metric.name !== "portfolio.rum.deployment_environment_replaced") continue
            for (const point of metric.sum?.dataPoints ?? []) {
              const value = Number(point.asInt ?? point.asDouble ?? 0)
              if (Number.isFinite(value)) total = Math.max(total, value)
            }
          }
        }
      }
    } catch {
      // Ignore partial or unrelated collector captures.
    }
  }
  return total
}

export const collectorHasSubstitutionMetric = (
  requests: readonly CollectorRequest[],
  mode: ReleaseMode
): boolean => collectorSubstitutionMetricCount(requests, mode) > 0

export const waitForSubstitutionMetric = async (
  requests: () => readonly CollectorRequest[],
  mode: ReleaseMode,
  timeoutMs = 10_000
): Promise<true> =>
  waitFor(
    () => (collectorHasSubstitutionMetric(requests(), mode) ? true : undefined),
    timeoutMs,
    "RUM deployment.environment substitution metric"
  )

// Only the status: the body of an answer is not for a log (Spec 005, CA-48).
export const assertContactAccepted = ({ status }: { status: number; body: Buffer }): void =>
  assert.ok(status === 202, `contact: status ${status} instead of 202`)

export class ReleaseStack {
  readonly state: ImageState
  readonly root: string
  readonly runDir: string
  readonly confDir: string
  readonly certDir: string
  readonly bodyDir: string
  readonly proxyDir: string
  readonly captureDir: string
  readonly acmeDir: string
  readonly sanitizedDir: string
  readonly network: string
  readonly containerUser: string
  readonly apiUrl: string
  readonly workerUrl: string
  readonly migrationUrl: string
  readonly postgresAdminUrl: string
  readonly pgPassword: string
  readonly migrationPassword: string
  readonly apiPassword: string
  readonly workerPassword: string
  readonly secrets: Record<string, string>
  httpPort = 0
  httpsPort = 0
  mode: ReleaseMode = "production"
  currentWeb = ""
  currentGateway = ""
  nginxName = ""
  sanitizer: StartedSanitizer | undefined
  readonly containers: string[] = []
  stopped = false
  private stopPromise: Promise<void> | undefined
  private readonly abort = new AbortController()

  constructor(state: ImageState, root: string, containerUserValue: string) {
    this.state = state
    this.root = root
    this.runDir = join(root, "run")
    this.confDir = join(root, "conf")
    this.certDir = join(root, "cert")
    this.bodyDir = join(root, "body")
    this.proxyDir = join(root, "proxy")
    this.captureDir = join(root, "capture")
    this.acmeDir = join(root, "acme")
    this.sanitizedDir = join(root, "sanitized")
    this.network = uniqueName("e2e-net")
    this.containerUser = containerUserValue
    this.pgPassword = randomBytes(16).toString("hex")
    this.migrationPassword = randomBytes(16).toString("hex")
    this.apiPassword = randomBytes(16).toString("hex")
    this.workerPassword = randomBytes(16).toString("hex")
    this.postgresAdminUrl = `postgres://postgres:${this.pgPassword}@postgres:5432/portfolio`
    this.migrationUrl = `postgres://portfolio_migration:${this.migrationPassword}@postgres:5432/portfolio`
    this.apiUrl = `postgres://portfolio_api:${this.apiPassword}@postgres:5432/portfolio`
    this.workerUrl = `postgres://portfolio_worker:${this.workerPassword}@postgres:5432/portfolio`
    this.secrets = {
      OPERATION_HASH_SECRET: `operation-${"x".repeat(40)}`,
      BETTER_AUTH_SECRET: `auth-${"y".repeat(40)}`,
      CONTACT_RATE_LIMIT_SECRET: `rate-${"z".repeat(40)}`,
    }
  }

  private assertActive(): void {
    if (this.stopped) throw new Error("release stack stopped")
  }

  private track(name: string): string {
    this.containers.push(name)
    return name
  }

  private removeContainer(name: string): void {
    docker(["rm", "-f", name], { allowFailure: true })
    const index = this.containers.indexOf(name)
    if (index >= 0) this.containers.splice(index, 1)
  }

  prepareDirectories(): void {
    mkdirSync(this.root, { recursive: true })
    chmodSync(this.root, 0o755)
    cpSync(join(ROOT, "infra/nginx"), this.confDir, {
      recursive: true,
      filter: (source) => !source.startsWith(join(ROOT, "infra/nginx/test")),
    })
    // The test base URL uses 127.0.0.1; add it to the apex server_name without touching the
    // www redirect nor the shared apex block.
    const edgePath = join(this.confDir, "edge.conf")
    const edge = readFileSync(edgePath, "utf8")
      .replaceAll(
        "server_name alfredopetri.dev.br www.alfredopetri.dev.br;",
        "server_name alfredopetri.dev.br www.alfredopetri.dev.br 127.0.0.1;"
      )
      .replaceAll("server_name alfredopetri.dev.br;", "server_name alfredopetri.dev.br 127.0.0.1;")
    writeFileSync(edgePath, edge)
    for (const directory of [
      this.runDir,
      join(this.runDir, "web"),
      join(this.runDir, "api"),
      join(this.runDir, "rum"),
      join(this.runDir, "log"),
      this.bodyDir,
      this.proxyDir,
      this.certDir,
      this.captureDir,
      this.acmeDir,
      this.sanitizedDir,
    ]) {
      mkdirSync(directory, { recursive: true })
      chmodSync(directory, 0o777)
    }
    mkdirSync(join(this.acmeDir, ".well-known", "acme-challenge"), { recursive: true })
    writeFileSync(join(this.acmeDir, ".well-known", "acme-challenge", "token-test"), "acme-token")
    const openssl = spawnSync(
      "openssl",
      [
        "req",
        "-x509",
        "-nodes",
        "-newkey",
        "rsa:2048",
        "-keyout",
        join(this.certDir, "privkey.pem"),
        "-out",
        join(this.certDir, "fullchain.pem"),
        "-days",
        "2",
        "-subj",
        "/CN=alfredopetri.dev.br",
      ],
      { encoding: "utf8" }
    )
    assert.equal(openssl.status, 0, openssl.stderr)
  }

  async startCollector(): Promise<void> {
    this.image("web") // assert state loaded
    const script = `
import http from "node:http"
import fs from "node:fs"
let sequence = 0
const server = http.createServer((request, response) => {
  const chunks = []
  request.on("data", (chunk) => chunks.push(chunk))
  request.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8")
    const name = String(++sequence).padStart(5, "0")
    fs.writeFileSync(
      "/capture/" + name + ".json",
      JSON.stringify({ method: request.method, url: request.url, headers: request.headers, body })
    )
    response.writeHead(200, { "content-type": "application/json" })
    response.end("{}")
  })
})
server.listen(4318, "0.0.0.0", () => console.log("COLLECTOR_READY"))
`
    const name = this.track(uniqueName("e2e-collector"))
    docker([
      "run",
      "-d",
      "--name",
      name,
      "--network",
      this.network,
      "--network-alias",
      "collector",
      "--user",
      this.containerUser,
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--tmpfs",
      "/tmp:rw,mode=1777",
      "-v",
      `${this.captureDir}:/capture:rw`,
      "--entrypoint",
      "node",
      NODE_IMAGE,
      "--input-type=module",
      "-e",
      script,
    ])
    await waitFor(
      () =>
        docker(["logs", name], { allowFailure: true }).stdout.includes("COLLECTOR_READY")
          ? true
          : undefined,
      15_000,
      "collector"
    )
  }

  async startPostgres(): Promise<void> {
    const name = this.track(uniqueName("e2e-pg"))
    docker([
      "run",
      "-d",
      "--name",
      name,
      "--network",
      this.network,
      "--network-alias",
      "postgres",
      "-e",
      `POSTGRES_PASSWORD=${this.pgPassword}`,
      "-e",
      "POSTGRES_DB=portfolio",
      POSTGRES_IMAGE,
    ])
    await waitFor(
      () => {
        const ready = docker(["exec", name, "pg_isready", "-U", "postgres", "-h", "127.0.0.1"], {
          allowFailure: true,
        })
        return ready.status === 0 ? true : undefined
      },
      30_000,
      "postgres"
    )
  }

  psql(sql: string): string {
    return docker([
      "exec",
      this.postgresName(),
      "psql",
      "-U",
      "postgres",
      "-d",
      "portfolio",
      "-tAc",
      sql,
    ]).stdout.trim()
  }

  private postgresName(): string {
    const found = this.containers.find((name) => name.includes("e2e-pg"))
    if (!found) throw new Error("postgres is not running")
    return found
  }

  runOnce(entry: string, env: Record<string, string>, args: string[] = []): string {
    const command = [
      "run",
      "--rm",
      "--network",
      this.network,
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      ...envArgs(env),
      "--entrypoint",
      "node",
      this.image("api"),
      entry,
      ...args,
    ]
    return docker(command).stdout
  }

  async provisionAndMigrate(): Promise<void> {
    this.runOnce("node_modules/@portfolio/db/dist/cli/provision-roles.js", {
      DATABASE_ADMIN_URL: this.postgresAdminUrl,
      PORTFOLIO_MIGRATION_PASSWORD: this.migrationPassword,
      PORTFOLIO_API_PASSWORD: this.apiPassword,
      PORTFOLIO_WORKER_PASSWORD: this.workerPassword,
      PORTFOLIO_BACKUP_PASSWORD: randomBytes(16).toString("hex"),
    })
    const migrated = this.runOnce("node_modules/@portfolio/db/dist/cli/migrate.js", {
      DATABASE_URL: this.migrationUrl,
    })
    assert.equal(migrated, "Migrations applied.\n")
    const bootstrap = this.runOnce(
      "node_modules/@portfolio/db/dist/cli/bootstrap-owner.js",
      { DATABASE_URL: this.migrationUrl, PORTFOLIO_ORGANIZATION_ID: ORG_ID },
      [
        "--email",
        "owner@example.com",
        "--name",
        "Example Owner",
        "--organization-name",
        "Example Organization",
      ]
    )
    assert.match(bootstrap, /owner grant created/)
  }

  async startApi(): Promise<void> {
    const name = this.track(uniqueName("e2e-api"))
    const descriptor = this.state.descriptor
    const env: Record<string, string> = {
      PORTFOLIO_RUNTIME_ENV: "production",
      NODE_ENV: "production",
      DEPLOYMENT_ENVIRONMENT: descriptor.deploymentEnvironment,
      SERVICE_VERSION: descriptor.version,
      SERVICE_COMMIT_SHA: descriptor.commit,
      PUBLIC_ORIGIN: descriptor.publicOrigin,
      BETTER_AUTH_URL: descriptor.publicOrigin,
      WEB_ORIGINS: descriptor.publicOrigin,
      DATABASE_URL: this.apiUrl,
      PORTFOLIO_ORGANIZATION_ID: ORG_ID,
      API_SOCKET_PATH: "/run/portfolio/api/a.sock",
      API_REPLICAS: "1",
      SHUTDOWN_TIMEOUT_MS: "4000",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318",
      GITHUB_CLIENT_ID: "github-client",
      GITHUB_CLIENT_SECRET: "github-secret",
      ...this.secrets,
    }
    docker([
      "run",
      "-d",
      "--name",
      name,
      "--network",
      this.network,
      "--user",
      this.containerUser,
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--tmpfs",
      "/tmp:rw,mode=1777",
      "-v",
      `${this.runDir}:/run/portfolio:rw`,
      ...envArgs(env),
      this.image("api"),
    ])
    await waitFor(
      () => {
        const running = docker(["inspect", "-f", "{{.State.Running}}", name]).stdout.trim()
        if (running !== "true") {
          throw fatalProbeError(`API exited early: ${containerLogs(name)}`)
        }
        const reply = docker(
          [
            "exec",
            name,
            "node",
            "--input-type=module",
            "-e",
            socketRequestScript({ socket: "/run/portfolio/api/a.sock", path: "/health/ready" }),
          ],
          { allowFailure: true }
        )
        return reply.status === 0 && JSON.parse(reply.stdout).status === 200 ? true : undefined
      },
      25_000,
      "API readiness"
    )
  }

  async startWorker(): Promise<void> {
    const name = this.track(uniqueName("e2e-worker"))
    const descriptor = this.state.descriptor
    const env: Record<string, string> = {
      PORTFOLIO_RUNTIME_ENV: "production",
      NODE_ENV: "production",
      DEPLOYMENT_ENVIRONMENT: descriptor.deploymentEnvironment,
      SERVICE_VERSION: descriptor.version,
      SERVICE_COMMIT_SHA: descriptor.commit,
      DATABASE_URL: this.workerUrl,
      WORKER_BACKGROUND: "true",
      WORKER_CONCURRENCY: "2",
      WORKER_HEALTH_HOST: "127.0.0.1",
      WORKER_HEALTH_PORT: "9464",
      SHUTDOWN_TIMEOUT_MS: "13000",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318",
    }
    docker([
      "run",
      "-d",
      "--name",
      name,
      "--network",
      this.network,
      "--user",
      this.containerUser,
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--tmpfs",
      "/tmp:rw,mode=1777",
      ...envArgs(env),
      this.image("worker"),
    ])
    await waitFor(
      () => {
        const running = docker(["inspect", "-f", "{{.State.Running}}", name]).stdout.trim()
        if (running !== "true") {
          throw fatalProbeError(`Worker exited early: ${containerLogs(name)}`)
        }
        const reply = docker(
          [
            "exec",
            name,
            "node",
            "--input-type=module",
            "-e",
            "const r = await fetch('http://127.0.0.1:9464/health/ready'); process.stdout.write(String(r.status));",
          ],
          { allowFailure: true }
        )
        return reply.status === 0 && reply.stdout.trim() === "200" ? true : undefined
      },
      25_000,
      "worker readiness"
    )
  }

  image(service: ReleaseService): string {
    const image = this.state.images[service]
    if (!image) throw new Error(`missing image for ${service}`)
    return image
  }

  startWeb(mode: ReleaseMode): string {
    if (this.currentWeb) this.stopService(this.currentWeb, join(this.runDir, "web", "a.sock"))
    const name = this.track(uniqueName(`e2e-web-${mode}`))
    const descriptor = this.state.descriptor
    const env: Record<string, string> = {
      PORTFOLIO_RUNTIME_ENV: mode,
      NODE_ENV: "production",
      DEPLOYMENT_ENVIRONMENT: descriptor.deploymentEnvironment,
      SERVICE_VERSION: descriptor.version,
      SERVICE_COMMIT_SHA: descriptor.commit,
      PUBLIC_ORIGIN: descriptor.publicOrigin,
      WEB_SOCKET_PATH: "/run/portfolio/web/a.sock",
      SHUTDOWN_TIMEOUT_MS: "4000",
    }
    docker([
      "run",
      "-d",
      "--name",
      name,
      "--network",
      "none",
      "--user",
      this.containerUser,
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--tmpfs",
      "/tmp:rw,mode=1777",
      "-v",
      `${this.runDir}:/run/portfolio:rw`,
      ...envArgs(env),
      this.image("web"),
    ])
    this.currentWeb = name
    return name
  }

  startGateway(mode: ReleaseMode): string {
    if (this.currentGateway)
      this.stopService(this.currentGateway, join(this.runDir, "rum", "a.sock"))
    const name = this.track(uniqueName(`e2e-rum-${mode}`))
    const descriptor = this.state.descriptor
    const webOrigins =
      mode === "preview" || mode === "isolated"
        ? `${descriptor.publicOrigin},${PAGE_ORIGINS[mode]}`
        : descriptor.publicOrigin
    const env: Record<string, string> = {
      PORTFOLIO_RUNTIME_ENV: mode,
      NODE_ENV: "production",
      DEPLOYMENT_ENVIRONMENT: descriptor.deploymentEnvironment,
      SERVICE_VERSION: descriptor.version,
      SERVICE_COMMIT_SHA: descriptor.commit,
      WEB_ORIGINS: webOrigins,
      RUM_GATEWAY_SOCKET_PATH: "/run/portfolio/rum/a.sock",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318",
      RUM_SAMPLE_RATIO: "1",
      TRACE_SAMPLE_RATIO: "1",
      SHUTDOWN_TIMEOUT_MS: "4000",
    }
    docker([
      "run",
      "-d",
      "--name",
      name,
      "--network",
      this.network,
      "--user",
      this.containerUser,
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--tmpfs",
      "/tmp:rw,mode=1777",
      "-v",
      `${this.runDir}:/run/portfolio:rw`,
      ...envArgs(env),
      this.image("rum-gateway"),
    ])
    this.currentGateway = name
    return name
  }

  async waitServiceReady(name: string, socket: string): Promise<void> {
    await waitFor(
      () => {
        const running = docker(["inspect", "-f", "{{.State.Running}}", name]).stdout.trim()
        if (running !== "true") {
          // What it wrote may have a page or a text of one, so only how it ended is told (CA-48).
          const { state, code } = stateOf(name, docker)
          throw fatalProbeError(`${name}: ${state} before it was ready, with code ${code}`)
        }
        const reply = docker(
          [
            "exec",
            name,
            "node",
            "--input-type=module",
            "-e",
            socketRequestScript({ socket, path: "/health/ready" }),
          ],
          { allowFailure: true }
        )
        if (reply.status !== 0) return undefined
        try {
          return JSON.parse(reply.stdout).status === 200 ? true : undefined
        } catch {
          return undefined
        }
      },
      25_000,
      `${name} readiness`
    )
  }

  stopService(name: string, socketPath: string): void {
    if (!name) return
    docker(["kill", "-s", "SIGTERM", name], { allowFailure: true })
    const deadline = Date.now() + 15_000
    for (;;) {
      const running = docker(["inspect", "-f", "{{.State.Running}}", name], { allowFailure: true })
      if (running.status !== 0 || running.stdout.trim() !== "true") break
      if (Date.now() > deadline) {
        docker(["kill", "-s", "SIGKILL", name], { allowFailure: true })
        break
      }
      spawnSync("sleep", ["0.1"])
    }
    this.removeContainer(name)
    try {
      rmSync(socketPath, { force: true })
    } catch {
      // Socket already removed by the service.
    }
  }

  async startNginx(): Promise<void> {
    const mainConfigPath = join(this.root, "nginx.conf")
    writeFileSync(
      mainConfigPath,
      `user root;
worker_processes 1;
pid /tmp/nginx.pid;
error_log /dev/stderr warn;
events { worker_connections 1024; }
http {
  include /etc/nginx/mime.types;
  default_type application/octet-stream;
  client_body_temp_path /var/lib/nginx/body;
  proxy_temp_path /var/lib/nginx/proxy;
  access_log off;
  include /etc/nginx/portfolio/edge.conf;
}
`
    )
    this.sanitizer = await startSanitizer({
      socketPath: join(this.runDir, "log", "nginx-error.sock"),
      outputPath: join(this.sanitizedDir, "error.log"),
      auditPath: join(this.sanitizedDir, "audit.jsonl"),
      flushIntervalMs: 50,
      signal: this.abort.signal,
    })
    chmodSync(this.sanitizer.socketPath, 0o666)
    let previousHttpPort = this.httpPort
    let previousHttpsPort = this.httpsPort
    for (let attempt = 1; ; attempt += 1) {
      let httpPort = await freePort()
      while (httpPort === previousHttpPort) httpPort = await freePort()
      let httpsPort = await freePort()
      while (httpsPort === httpPort || httpsPort === previousHttpsPort) httpsPort = await freePort()
      const name = this.track(uniqueName("e2e-nginx"))
      try {
        docker([
          "run",
          "-d",
          "--rm",
          "--name",
          name,
          "-p",
          `127.0.0.1:${httpPort}:80`,
          "-p",
          `127.0.0.1:${httpsPort}:443`,
          "-v",
          `${mainConfigPath}:/etc/nginx/nginx.conf:ro`,
          "-v",
          `${this.confDir}:/etc/nginx/portfolio:ro`,
          "-v",
          `${this.runDir}:/run/portfolio:rw`,
          "-v",
          `${this.certDir}:/etc/letsencrypt/live/alfredopetri.dev.br:ro`,
          "-v",
          `${this.acmeDir}:/var/www/html:ro`,
          "-v",
          `${this.bodyDir}:/var/lib/nginx/body`,
          "-v",
          `${this.proxyDir}:/var/lib/nginx/proxy`,
          NGINX_IMAGE,
        ])
      } catch (error) {
        this.removeContainer(name)
        previousHttpPort = httpPort
        previousHttpsPort = httpsPort
        const message = error instanceof Error ? error.message : String(error)
        if (attempt < 2 && /address already in use|port is already allocated/i.test(message))
          continue
        throw error
      }
      this.httpPort = httpPort
      this.httpsPort = httpsPort
      this.nginxName = name
      break
    }
    await waitFor(
      async () => {
        const reply = await httpsRequest({ port: this.httpsPort, path: "/" }).catch(() => undefined)
        return reply && reply.status < 600 ? true : undefined
      },
      15_000,
      "Nginx readiness"
    )
  }

  updateOriginMap(mode: ReleaseMode): void {
    const source = readFileSync(join(ROOT, "infra/nginx/snippets/http-common.conf"), "utf8")
    const extra =
      mode === "preview" || mode === "isolated" ? `    "${PAGE_ORIGINS[mode]}" 0;\n` : ""
    const map = `map $http_origin $portfolio_rum_origin_rejected {
    default 1;
    "" 0;
    "https://alfredopetri.dev.br" 0;
${extra}}`
    const updated = source.replace(
      /map \$http_origin \$portfolio_rum_origin_rejected \{[\s\S]*?\n\}/,
      map
    )
    assert.match(updated, /map \$http_origin \$portfolio_rum_origin_rejected/)
    writeFileSync(join(this.confDir, "snippets/http-common.conf"), updated)
    this.nginxCommand("nginx -t")
    this.nginxCommand("nginx -s reload")
  }

  nginxCommand(command: string): void {
    docker(["exec", this.nginxName, "sh", "-c", command])
  }

  async waitNginxServing(): Promise<void> {
    await waitFor(
      async () => {
        const reply = await httpsRequest({ port: this.httpsPort, path: "/" }).catch(() => undefined)
        return reply && reply.status === 200 ? true : undefined
      },
      10_000,
      "Nginx serving"
    )
  }

  // The image with test content only starts isolated, so the stack may begin in that mode.
  async start(mode: ReleaseMode = "production"): Promise<void> {
    this.assertActive()
    this.prepareDirectories()
    assert.ok(this.containerUser)
    docker(["network", "create", this.network])
    this.assertActive()
    await this.startCollector()
    this.assertActive()
    await this.startPostgres()
    this.assertActive()
    await this.provisionAndMigrate()
    this.assertActive()
    await this.startApi()
    this.assertActive()
    await this.startWorker()
    this.assertActive()
    this.startWeb(mode)
    await this.waitServiceReady(this.currentWeb, "/run/portfolio/web/a.sock")
    this.assertActive()
    this.startGateway(mode)
    await this.waitServiceReady(this.currentGateway, "/run/portfolio/rum/a.sock")
    this.assertActive()
    await this.startNginx()
    this.assertActive()
    if (mode !== "production") {
      this.updateOriginMap(mode)
      await this.waitNginxServing()
      this.assertActive()
    }
    await waitForQuietState()
    this.assertActive()
    this.mode = mode
  }

  async setMode(mode: ReleaseMode): Promise<void> {
    this.assertActive()
    this.mode = mode
    this.stopService(this.currentWeb, join(this.runDir, "web", "a.sock"))
    this.currentWeb = ""
    this.assertActive()
    this.startWeb(mode)
    await this.waitServiceReady(this.currentWeb, "/run/portfolio/web/a.sock")
    this.assertActive()
    this.startGateway(mode)
    await this.waitServiceReady(this.currentGateway, "/run/portfolio/rum/a.sock")
    this.assertActive()
    this.updateOriginMap(mode)
    await this.waitNginxServing()
    this.assertActive()
    await waitForQuietState()
    this.assertActive()
  }

  collectorRequests(): CollectorRequest[] {
    if (!existsSync(this.captureDir)) return []
    return readdirSync(this.captureDir)
      .filter((name) => name.endsWith(".json"))
      .sort()
      .flatMap((name) => {
        try {
          return [JSON.parse(readFileSync(join(this.captureDir, name), "utf8")) as CollectorRequest]
        } catch {
          return []
        }
      })
  }

  clearCollector(): void {
    if (!existsSync(this.captureDir)) return
    for (const name of readdirSync(this.captureDir)) {
      if (name.endsWith(".json")) rmSync(join(this.captureDir, name), { force: true })
    }
  }

  async stopGatewayAndAssertMetric(mode: ReleaseMode): Promise<void> {
    const name = this.currentGateway
    this.currentGateway = ""
    if (name) this.stopService(name, join(this.runDir, "rum", "a.sock"))
    await waitForSubstitutionMetric(() => this.collectorRequests(), mode, 10_000)
    assert.equal(
      collectorSubstitutionMetricCount(this.collectorRequests(), mode),
      2,
      `expected two deployment.environment replacements in ${mode}`
    )
  }

  async verifyContactFlow(): Promise<void> {
    const messageName = `E2E Contact Person ${Date.now()}`
    const idempotencyKey = crypto.randomUUID()
    const response = await httpsRequest({
      port: this.httpsPort,
      method: "POST",
      path: "/v1/contact-messages",
      headers: {
        "Content-Type": "application/json",
        Origin: CANONICAL,
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({
        name: messageName,
        email: "e2e-contact@example.com",
        message: "Release image E2E contact flow through the real API and worker.",
        locale: "en",
      }),
    })
    assertContactAccepted(response)
    await waitFor(
      () =>
        this.psql(
          `select count(*) from app.contact_notification n join app.contact_message m on m.id = n.message_id where m.name = '${messageName}'`
        ) === "1"
          ? true
          : undefined,
      25_000,
      "contact notification by worker"
    )
    assert.equal(
      this.psql("select count(*) from app.contact_message where name = '" + messageName + "'"),
      "1"
    )
    await waitFor(
      () =>
        Number(
          this.psql(
            "select count(*) from pgboss.job where name = 'contact.notify' and state = 'completed'"
          )
        ) >= 1
          ? true
          : undefined,
      10_000,
      "contact.notify job completed"
    )
  }

  async fetchReferenceHtml(): Promise<Record<string, { status: number; bodyBase64: string }>> {
    const reference: Record<string, { status: number; bodyBase64: string }> = {}
    for (const path of ["/", "/pt-br", "/missing-page"]) {
      const response = await httpsRequest({ port: this.httpsPort, path })
      reference[path] = {
        status: response.status,
        bodyBase64: response.body.toString("base64"),
      }
    }
    return reference
  }

  stop(): Promise<void> {
    this.stopped = true
    this.abort.abort()
    if (this.stopPromise) return this.stopPromise
    this.stopPromise = (async () => {
      try {
        for (const name of [...this.containers].reverse()) {
          try {
            docker(["rm", "-f", name], { allowFailure: true })
          } catch {
            // Keep removing the remaining containers, the network and the root directory.
          }
        }
        this.containers.length = 0
        if (this.network) {
          try {
            docker(["network", "rm", this.network], { allowFailure: true })
          } catch {
            // The root directory cleanup below still runs.
          }
        }
      } finally {
        try {
          if (this.sanitizer) {
            const sanitizer = this.sanitizer
            this.sanitizer = undefined
            try {
              await sanitizer.stop()
            } catch {
              // Keep removing the root directory even if the sanitizer already stopped.
            }
          }
        } finally {
          rmSync(this.root, { recursive: true, force: true })
        }
      }
    })()
    return this.stopPromise
  }
}

export const createReleaseStack = async (
  onCreate?: (stack: ReleaseStack) => void,
  mode: ReleaseMode = "production"
): Promise<ReleaseStack> => {
  const state = readImageState()
  const root = mkdtempSync(join(tmpdir(), "portfolio-release-e2e-"))
  const stack = new ReleaseStack(state, root, containerUser())
  try {
    onCreate?.(stack)
    await stack.start(mode)
    return stack
  } catch (error) {
    await stack.stop()
    throw error
  }
}

export { docker, httpsRequest, uniqueName, waitFor }
