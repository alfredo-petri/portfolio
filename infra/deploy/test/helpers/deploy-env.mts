// Disposable Docker/network/fixture helpers for the P3o deployment integration tests.
// Every resource belongs to this test run and is removed afterwards; host systemd, Nginx,
// firewall and host networks are never touched.
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import http, { type IncomingHttpHeaders } from "node:http"
import https from "node:https"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { containerDiagnostics, runDocker, uniqueContainerName } from "../../runtime.mts"
import type { EdgeSlotInstance, EdgeSlotRuntime } from "../../nginx.mts"
import { dockerIdOf, isAmong } from "./container-reference.mts"
import {
  ORPHAN_SLOT_CONTAINER,
  OrchestratorError,
  SLOT_OBSERVATION_FAILED,
  type ContainerCleanup,
  type EdgeService,
  type Slot,
} from "../../state.mts"

export const ROOT = resolve(import.meta.dirname, "../../../..")
export const NODE_IMAGE =
  "node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214"
export const POSTGRES_IMAGE =
  "postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5"
export const NGINX_IMAGE =
  "nginx:1.28.3-alpine@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236"
export const CANONICAL_ORIGIN = "https://alfredopetri.dev.br"
export const SERVICE_VERSION = "0.5.0"
export const SERVICE_COMMIT_SHA = "0123456789abcdef0123456789abcdef01234567"
export const ORGANIZATION_ID = "0190d5a0-0000-7000-8000-00000000e001"
export const CONTACT_RATE_LIMIT_SECRET = "rate-limit-secret-with-more-than-32-characters"
export const OPERATION_HASH_SECRET = "operation-hash-secret-with-more-than-32-characters"
export const BETTER_AUTH_SECRET = "better-auth-secret-with-more-than-32-characters"

export const dockerContext = (): string => {
  const context = process.env.PORTFOLIO_DOCKER_CONTEXT
  if (!context) {
    throw new Error("Set PORTFOLIO_DOCKER_CONTEXT to run the P3o deployment integration tests.")
  }
  return context
}

export const docker = (
  args: readonly string[],
  options: { allowFailure?: boolean; timeout?: number } = {}
) => runDocker(dockerContext(), args, options)

let cachedContainerUser: string | undefined

// Test containers that write host-visible sockets/files must use the host test UID/GID in rootful
// Docker, while rootless Docker maps container root (0:0) to the host user. Using 0:0 everywhere left
// root-owned 0660 sockets unreadable by the non-root runner in rootful CI.
export const containerUser = (): string => {
  if (cachedContainerUser) return cachedContainerUser
  const options = docker(["info", "--format", "{{json .SecurityOptions}}"]).stdout
  cachedContainerUser = options.includes("rootless")
    ? "0:0"
    : `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`
  return cachedContainerUser
}

const apiSecrets = (postgres: DisposablePostgres): string[] => [
  BETTER_AUTH_SECRET,
  OPERATION_HASH_SECRET,
  CONTACT_RATE_LIMIT_SECRET,
  "github-secret",
  postgres.password,
  postgres.apiPassword,
  postgres.workerPassword,
  postgres.migrationPassword,
  postgres.backupPassword,
]

export const dockerText = (args: readonly string[], allowFailure = false): string =>
  docker(args, { allowFailure }).stdout.trim()
const withEnvFile = <T,>(
  env: Readonly<Record<string, string | undefined>>,
  run: (args: readonly string[]) => T
): T => {
  const entries = Object.entries(env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined
  )
  if (entries.length === 0) return run([])
  const directory = mkdtempSync(join(tmpdir(), "portfolio-p3o-env-"))
  try {
    const file = join(directory, "env")
    writeFileSync(file, `${entries.map(([key, value]) => `${key}=${value}`).join("\n")}\n`, {
      mode: 0o600,
    })
    chmodSync(file, 0o600)
    return run(["--env-file", file])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const apiContainerEnvironment = (
  postgres: DisposablePostgres,
  slot: Slot,
  overrides: Readonly<Record<string, string | undefined>> = {}
): Record<string, string | undefined> => ({
  NODE_DISABLE_COMPILE_CACHE: "1",
  NODE_ENV: "production",
  PORTFOLIO_RUNTIME_ENV: "production",
  DEPLOYMENT_ENVIRONMENT: "production",
  SERVICE_VERSION,
  SERVICE_COMMIT_SHA,
  PUBLIC_ORIGIN: CANONICAL_ORIGIN,
  BETTER_AUTH_URL: CANONICAL_ORIGIN,
  WEB_ORIGINS: CANONICAL_ORIGIN,
  BETTER_AUTH_SECRET,
  OPERATION_HASH_SECRET,
  CONTACT_RATE_LIMIT_SECRET,
  GITHUB_CLIENT_ID: "github-client",
  GITHUB_CLIENT_SECRET: "github-secret",
  OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9",
  API_SOCKET_PATH: `/run/portfolio/api/${slot}.sock`,
  API_REPLICAS: "1",
  SHUTDOWN_TIMEOUT_MS: "4000",
  DATABASE_URL: postgres.networkUrl("portfolio_api"),
  PORTFOLIO_ORGANIZATION_ID: ORGANIZATION_ID,
  ...overrides,
})

const runApiContainer = (options: {
  postgres: DisposablePostgres
  socketRoot: string
  slot: Slot
  containerName: string
  overrides?: Readonly<Record<string, string | undefined>>
}): void => {
  const { postgres, socketRoot, slot, containerName } = options
  const env = apiContainerEnvironment(postgres, slot, options.overrides ?? {})
  const baseArgs = [
    "run",
    "-d",
    "--name",
    containerName,
    "--network",
    postgres.network,
    "--user",
    containerUser(),
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--workdir",
    "/app",
    "--entrypoint",
    "node",
    "-v",
    `${ROOT}:/app:ro`,
    "-v",
    `${socketRoot}:/run/portfolio:rw`,
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,nodev,mode=1777,size=16m",
  ]
  withEnvFile(env, (envArgs) => {
    docker([
      ...baseArgs,
      ...envArgs,
      NODE_IMAGE,
      "--conditions=development",
      "apps/api/src/server.ts",
    ])
  })
}

export const waitFor = async <T,>(
  probe: () => T | undefined | Promise<T | undefined>,
  timeoutMs = 30_000,
  label = "condition"
): Promise<T> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await Promise.resolve()
      .then(probe)
      .catch(() => undefined)
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolveWait) => setTimeout(resolveWait, 100))
  }
}

// The host port that Docker chose for a container. A port chosen here first could be taken, even by
// the next choice, before Docker binds it.
const publishedPort = (container: string, privatePort: string): number => {
  const mapping = dockerText(["port", container, privatePort])
  const port = Number(/^127\.0\.0\.1:(\d+)$/.exec(mapping)?.[1])
  if (!(port >= 1 && port <= 65_535)) {
    throw new Error(
      `${container} ${privatePort} is not published on one loopback port: ${JSON.stringify(mapping)}`
    )
  }
  return port
}

export const uniqueName = (purpose: string): string =>
  `portfolio-p3o-${purpose}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`

export class DisposablePostgres {
  readonly context: string
  readonly network: string
  readonly container: string
  readonly password: string
  readonly hostAdminUrl: string
  readonly hostPort: number
  readonly migrationPassword: string
  readonly apiPassword: string
  readonly workerPassword: string
  readonly backupPassword: string
  readonly networkPostgresHost = "postgres"
  readonly orgId = ORGANIZATION_ID

  constructor(options: {
    context: string
    network: string
    container: string
    password: string
    port: number
  }) {
    this.context = options.context
    this.network = options.network
    this.container = options.container
    this.password = options.password
    this.hostPort = options.port
    this.hostAdminUrl = `postgres://postgres:${options.password}@127.0.0.1:${options.port}/portfolio`
    this.migrationPassword = "migration-" + "a".repeat(24)
    this.apiPassword = "api-" + "b".repeat(24)
    this.workerPassword = "worker-" + "c".repeat(24)
    this.backupPassword = "backup-" + "d".repeat(24)
  }

  hostUrl(role: "portfolio_api" | "portfolio_worker" | "portfolio_migration"): string {
    const password =
      role === "portfolio_api"
        ? this.apiPassword
        : role === "portfolio_worker"
          ? this.workerPassword
          : this.migrationPassword
    return `postgres://${role}:${password}@127.0.0.1:${this.hostPort}/portfolio`
  }

  networkUrl(role: "portfolio_api" | "portfolio_worker" | "portfolio_migration"): string {
    const password =
      role === "portfolio_api"
        ? this.apiPassword
        : role === "portfolio_worker"
          ? this.workerPassword
          : this.migrationPassword
    return `postgres://${role}:${password}@postgres:5432/portfolio`
  }

  psql(sql: string): string {
    return docker([
      "exec",
      this.container,
      "psql",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "postgres",
      "-d",
      "portfolio",
      "-At",
      "-c",
      sql,
    ]).stdout.trim()
  }

  dumpRateLimit(): string {
    return docker([
      "exec",
      this.container,
      "pg_dump",
      "-U",
      "postgres",
      "-d",
      "portfolio",
      "--data-only",
      "--table=app.contact_rate_limit",
    ]).stdout
  }

  provision(): void {
    const env = {
      ...process.env,
      DATABASE_ADMIN_URL: this.hostAdminUrl,
      PORTFOLIO_MIGRATION_PASSWORD: this.migrationPassword,
      PORTFOLIO_API_PASSWORD: this.apiPassword,
      PORTFOLIO_WORKER_PASSWORD: this.workerPassword,
      PORTFOLIO_BACKUP_PASSWORD: this.backupPassword,
    }
    const provision = spawnSync(
      process.execPath,
      ["--conditions=development", join(ROOT, "packages/db/src/cli/provision-roles.ts")],
      { cwd: ROOT, env, encoding: "utf8" }
    )
    if (provision.status !== 0) {
      throw new Error(`provision-roles failed: ${provision.stderr || provision.stdout}`)
    }
    const migrate = spawnSync(
      process.execPath,
      ["--conditions=development", join(ROOT, "packages/db/src/cli/migrate.ts")],
      {
        cwd: ROOT,
        env: { ...env, DATABASE_URL: this.hostUrl("portfolio_migration") },
        encoding: "utf8",
      }
    )
    if (migrate.status !== 0) {
      throw new Error(`migrate failed: ${migrate.stderr || migrate.stdout}`)
    }
    this.psql(
      `insert into app.organization (id, name) values ('${this.orgId}', 'Example organization') on conflict do nothing`
    )
  }
}

export const startPostgres = async (): Promise<DisposablePostgres> => {
  const context = dockerContext()
  const network = uniqueName("net")
  docker(["network", "create", network])
  const password = "pg-" + Math.random().toString(16).slice(2).repeat(4)
  const container = uniqueName("pg")
  let started = false
  try {
    let lastError: unknown
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        withEnvFile(
          {
            POSTGRES_PASSWORD: password,
            POSTGRES_DB: "portfolio",
          },
          (envArgs) => {
            docker([
              "run",
              "-d",
              "--name",
              container,
              "--network",
              network,
              "--network-alias",
              "postgres",
              ...envArgs,
              "-p",
              "127.0.0.1::5432",
              POSTGRES_IMAGE,
            ])
          }
        )
        started = true
        break
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        docker(["rm", "-f", "-v", container], { allowFailure: true })
        if (!message.includes("address already in use")) throw error
        lastError = error
        // Rootless Docker picks a port without seeing host listeners; retry only a taken port.
        await new Promise((resolveWait) => setTimeout(resolveWait, 100))
      }
    }
    if (!started) throw lastError ?? new Error("could not start disposable PostgreSQL")
    await waitFor(
      () => {
        const ready = docker(
          ["exec", container, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", "portfolio"],
          { allowFailure: true }
        )
        if (ready.status !== 0) return undefined
        const query = docker(
          ["exec", container, "psql", "-U", "postgres", "-d", "portfolio", "-At", "-c", "select 1"],
          { allowFailure: true }
        )
        return query.status === 0 && query.stdout.trim() === "1" ? true : undefined
      },
      60_000,
      "postgres readiness"
    )
    const portText = dockerText(["port", container, "5432/tcp"])
    const hostPort = Number(portText.slice(portText.lastIndexOf(":") + 1))
    return new DisposablePostgres({ context, network, container, password, port: hostPort })
  } catch (error) {
    docker(["rm", "-f", "-v", container], { allowFailure: true })
    docker(["network", "rm", network], { allowFailure: true })
    throw error
  }
}

export const disposePostgres = (postgres: DisposablePostgres | undefined): void => {
  if (!postgres) return
  const volumes = dockerText(
    [
      "inspect",
      "--format",
      '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}',
      postgres.container,
    ],
    true
  )
    .split(/\s+/)
    .filter(Boolean)
  docker(["rm", "-f", "-v", postgres.container], { allowFailure: true })
  docker(["network", "rm", postgres.network], { allowFailure: true })
  for (const volume of volumes) {
    const check = docker(["volume", "inspect", volume], { allowFailure: true })
    if (check.status === 0) {
      throw new Error(`PostgreSQL anonymous volume ${volume} was left behind`)
    }
  }
}

export type HttpResult = {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly body: string
}

export const requestHttps = ({
  port,
  path = "/",
  method = "GET",
  headers = {},
  body,
  localAddress,
  host = "alfredopetri.dev.br",
  timeoutMs,
}: {
  port: number
  path?: string
  method?: string
  headers?: Record<string, string>
  body?: Buffer | string
  localAddress?: string
  host?: string
  timeoutMs?: number
}): Promise<HttpResult> =>
  new Promise((resolveRequest, reject) => {
    const payload =
      body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(body)
    const requestHeaders: Record<string, string | number> = {
      Host: host,
      Connection: "close",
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
        ...(localAddress ? { localAddress } : {}),
        ...(timeoutMs !== undefined ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
        servername: host,
        rejectUnauthorized: false,
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
        response.on("end", () =>
          resolveRequest({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          })
        )
      }
    )
    req.on("error", reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })

export const requestUnix = (
  socketPath: string,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<HttpResult> =>
  new Promise((resolveRequest, reject) => {
    const payload = options.body === undefined ? undefined : Buffer.from(options.body)
    const headers: Record<string, string | number> = {
      host: "localhost",
      ...(options.headers ?? {}),
    }
    if (payload !== undefined && headers["Content-Length"] === undefined) {
      headers["Content-Length"] = payload.length
    }
    const req = http.request(
      {
        socketPath,
        path,
        method: options.method ?? "GET",
        headers,
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
        response.on("end", () =>
          resolveRequest({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          })
        )
      }
    )
    req.on("error", reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })

const copyConfigTree = (source: string, destination: string): void => {
  cpSync(source, destination, {
    recursive: true,
    filter: (path) => {
      const relativePath = path.slice(source.length)
      if (relativePath.startsWith("/test")) return false
      if (path.endsWith(".mts") || path.endsWith(".mjs") || path.endsWith(".py")) return false
      return true
    },
  })
}

export interface NginxFixture {
  readonly root: string
  readonly portfolioDir: string
  readonly candidateDir: string
  readonly candidateVirtualDir: string
  readonly runDir: string
  readonly mainConfigPath: string
  readonly certDir: string
  readonly acmeDir: string
  readonly bodyDir: string
  readonly proxyDir: string
  readonly externalTargetPath: string
  readonly otherSitePath: string
  readonly sitesEnabledDir?: string
  readonly sitesAvailableDir?: string
  httpPort: number
  httpsPort: number
  container: string
  stop(): Promise<void>
}

const INITIAL_UPSTREAMS = `# initial active slots (fixture)
upstream portfolio_web {
    server unix:/run/portfolio/web/a.sock;
}

upstream portfolio_api {
    server unix:/run/portfolio/api/a.sock;
}

upstream portfolio_rum {
    server unix:/run/portfolio/rum/a.sock;
}
`

export const startNginxFixture = async (
  _postgres: DisposablePostgres | undefined,
  options: {
    contactRatePerMinute?: number
    forwardedFor?: string
    sitesEnabledTopology?: boolean
    candidateVirtualDir?: string
  } = {}
): Promise<NginxFixture> => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-p3o-nginx-"))
  chmodSync(root, 0o755)
  const portfolioDir = join(root, "portfolio")
  const candidateDir = join(root, "candidate")
  const candidateVirtualDir = options.candidateVirtualDir ?? "/etc/nginx/candidate"
  const runDir = join(root, "run")
  const certDir = join(root, "cert")
  const acmeDir = join(root, "acme")
  const bodyDir = join(root, "body")
  const proxyDir = join(root, "proxy")
  copyConfigTree(resolve(ROOT, "infra/nginx"), portfolioDir)
  // Slow-stream and failure drills can outlast the production 5 s web read timeout on a busy CI
  // runner; widen only the disposable fixture copy, never the versioned infra/nginx files.
  const webProxyPath = join(portfolioDir, "snippets/web-proxy.conf")
  const webProxy = readFileSync(webProxyPath, "utf8")
  const widened = webProxy.replace("proxy_read_timeout 5s;", "proxy_read_timeout 60s;")
  if (widened === webProxy) throw new Error("fixture web proxy snippet did not have its timeout")
  writeFileSync(webProxyPath, widened)
  mkdirSync(candidateDir, { recursive: true })
  for (const directory of [
    runDir,
    join(runDir, "web"),
    join(runDir, "api"),
    join(runDir, "rum"),
    join(runDir, "log"),
    certDir,
    acmeDir,
    bodyDir,
    proxyDir,
  ]) {
    mkdirSync(directory, { recursive: true })
    chmodSync(directory, 0o777)
  }
  mkdirSync(join(acmeDir, ".well-known", "acme-challenge"), { recursive: true })
  writeFileSync(join(acmeDir, ".well-known", "acme-challenge", "token-test"), "acme-token")
  const externalTargetPath = join(portfolioDir, "external-target.conf")
  writeFileSync(
    externalTargetPath,
    `resolver 127.0.0.53 valid=300s ipv6=off;
set $portfolio_external_host "portfolio-gules-omega-42.vercel.app";
set $portfolio_external_base "http://unix:/run/portfolio/external.sock:";
`
  )
  const upstreamsPath = join(portfolioDir, "upstreams.conf")
  writeFileSync(upstreamsPath, INITIAL_UPSTREAMS)
  const otherSitePath = join(portfolioDir, "other-site.conf")
  writeFileSync(
    otherSitePath,
    `server {
  listen 443 ssl;
  server_name other.example;
  ssl_certificate /etc/letsencrypt/live/alfredopetri.dev.br/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/alfredopetri.dev.br/privkey.pem;
  access_log off;
  location / { return 200 "other-site"; }
}
`
  )
  const commonPath = join(portfolioDir, "snippets/http-common.conf")
  if (options.contactRatePerMinute !== undefined) {
    const common = readFileSync(commonPath, "utf8")
    const replaced = common.replace(
      "limit_req_zone $portfolio_client_key zone=portfolio_contact:10m rate=12r/m;",
      `limit_req_zone $portfolio_client_key zone=portfolio_contact:10m rate=${options.contactRatePerMinute}r/m;`
    )
    if (replaced === common) throw new Error("contact rate snippet did not have the expected zone")
    writeFileSync(commonPath, replaced)
    const apexPath = join(portfolioDir, "snippets/apex-common.conf")
    const apex = readFileSync(apexPath, "utf8")
    const replacedApex = apex.replace(
      "limit_req zone=portfolio_contact burst=5 nodelay;",
      "limit_req zone=portfolio_contact burst=1000 nodelay;"
    )
    if (replacedApex === apex)
      throw new Error("contact burst snippet did not have the expected rule")
    writeFileSync(apexPath, replacedApex)
  }
  if (options.forwardedFor !== undefined) {
    const localProxyPath = join(portfolioDir, "snippets/local-proxy.conf")
    const localProxy = readFileSync(localProxyPath, "utf8")
    const replaced = localProxy.replace(
      "proxy_set_header X-Forwarded-For $remote_addr;",
      `proxy_set_header X-Forwarded-For ${options.forwardedFor};`
    )
    if (replaced === localProxy) throw new Error("local proxy snippet did not have X-Forwarded-For")
    writeFileSync(localProxyPath, replaced)
  }
  const openssl = spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-nodes",
      "-newkey",
      "rsa:2048",
      "-keyout",
      join(certDir, "privkey.pem"),
      "-out",
      join(certDir, "fullchain.pem"),
      "-days",
      "2",
      "-subj",
      "/CN=alfredopetri.dev.br",
    ],
    { encoding: "utf8" }
  )
  if (openssl.status !== 0)
    throw new Error(`openssl failed: ${openssl.stderr || openssl.error?.message}`)

  let sitesEnabledDir: string | undefined
  let sitesAvailableDir: string | undefined
  if (options.sitesEnabledTopology) {
    sitesEnabledDir = join(root, "sites-enabled")
    sitesAvailableDir = join(root, "sites-available")
    mkdirSync(sitesEnabledDir, { recursive: true })
    mkdirSync(sitesAvailableDir, { recursive: true })
    chmodSync(sitesEnabledDir, 0o755)
    chmodSync(sitesAvailableDir, 0o755)
    writeFileSync(
      join(sitesAvailableDir, "alfredopetri.dev.br"),
      readFileSync(join(portfolioDir, "edge.conf"))
    )
    symlinkSync(
      "../sites-available/alfredopetri.dev.br",
      join(sitesEnabledDir, "alfredopetri.dev.br")
    )
  }
  const mainConfigPath = join(root, "nginx.conf")
  // The fixture Nginx runs as root inside its container: rootless maps container root to the host
  // user, while rootful root has DAC_OVERRIDE to connect to the host-owned 0660 API socket.
  const vhostInclude = options.sitesEnabledTopology
    ? "include /etc/nginx/sites-enabled/*;"
    : "include /etc/nginx/portfolio/edge.conf;"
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
  ${vhostInclude}
  include /etc/nginx/portfolio/other-site.conf;
}
`
  )
  const container = uniqueContainerName("portfolio-p3o", "nginx")
  const fixture: NginxFixture = {
    root,
    portfolioDir,
    candidateDir,
    candidateVirtualDir,
    runDir,
    mainConfigPath,
    certDir,
    acmeDir,
    bodyDir,
    proxyDir,
    externalTargetPath,
    otherSitePath,
    ...(sitesEnabledDir ? { sitesEnabledDir } : {}),
    ...(sitesAvailableDir ? { sitesAvailableDir } : {}),
    // Known only after Docker publishes them, below.
    httpPort: 0,
    httpsPort: 0,
    container,
    stop: async () => {
      docker(["rm", "-f", container], { allowFailure: true })
      rmSync(root, { recursive: true, force: true })
    },
  }
  try {
    docker([
      "run",
      "-d",
      "--rm",
      "--name",
      container,
      "-p",
      "127.0.0.1::80",
      "-p",
      "127.0.0.1::443",
      "-v",
      `${mainConfigPath}:/etc/nginx/nginx.conf:ro`,
      "-v",
      `${portfolioDir}:/etc/nginx/portfolio:rw`,
      "-v",
      `${candidateDir}:${candidateVirtualDir}:rw`,
      "-v",
      `${runDir}:/run/portfolio:rw`,
      "-v",
      `${certDir}:/etc/letsencrypt/live/alfredopetri.dev.br:ro`,
      "-v",
      `${acmeDir}:/var/www/html:rw`,
      ...(sitesEnabledDir
        ? [
            "-v",
            `${sitesEnabledDir}:/etc/nginx/sites-enabled:rw`,
            "-v",
            `${sitesAvailableDir}:/etc/nginx/sites-available:rw`,
          ]
        : []),
      "-v",
      `${bodyDir}:/var/lib/nginx/body:rw`,
      "-v",
      `${proxyDir}:/var/lib/nginx/proxy:rw`,
      NGINX_IMAGE,
    ])
    fixture.httpPort = publishedPort(container, "80/tcp")
    fixture.httpsPort = publishedPort(container, "443/tcp")
    if (fixture.httpPort === fixture.httpsPort) {
      throw new Error(`${container} 80/tcp and 443/tcp share the host port ${fixture.httpPort}`)
    }
    await waitFor(
      async () => {
        try {
          const response = await requestHttps({ port: fixture.httpsPort, path: "/health/live" })
          return response.status > 0 ? true : undefined
        } catch {
          return undefined
        }
      },
      30_000,
      "Nginx fixture readiness"
    )
    return fixture
  } catch (error) {
    await fixture.stop()
    throw error
  }
  // postgres is mounted through the caller's network; no host mutation happens here.
}

export type FakeUpstream = {
  readonly slot: Slot
  readonly socketPath: string
  requests: number
  close(): Promise<void>
}

export class EdgeFixtureRuntime implements EdgeSlotRuntime {
  private readonly context: string
  private readonly postgres: DisposablePostgres
  private readonly nginx: NginxFixture
  private readonly instances = new Map<string, EdgeSlotInstance>()
  private readonly fakes = new Map<string, FakeUpstream>()
  private readonly containers = new Set<string>()
  private readonly servers = new Map<string, { server: http.Server; socketPath: string }>()
  private readonly staticFixtures = new Set<string>()
  readonly terminateCalls: EdgeSlotInstance[] = []
  readonly startCalls: EdgeSlotInstance[] = []
  slowGate: { onStarted: () => void; release: Promise<void> } | undefined

  constructor(context: string, postgres: DisposablePostgres, nginx: NginxFixture) {
    this.context = context
    this.postgres = postgres
    this.nginx = nginx
  }

  // Synthetic active records used by tests that do not need the real service socket; they are
  // treated as live and ready until terminated or removed, like fixture containers of the other services.
  registerFixtureInstance(instance: EdgeSlotInstance): void {
    this.instances.set(instance.containerId, instance)
    this.staticFixtures.add(instance.containerId)
  }

  private makeContainerName(service: EdgeService, slot: Slot, generation: number): string {
    return uniqueContainerName("portfolio-p3o", `${service}-${slot}-g${generation}`)
  }

  async start(input: {
    service: EdgeService
    slot: Slot
    digest: string
    generation: number
  }): Promise<EdgeSlotInstance> {
    const { service, slot, digest, generation } = input
    const liveIds = (await this.liveInSlot({ service, slot })).map((entry) => entry.containerId)
    if (liveIds.length > 0) {
      throw new OrchestratorError(
        ORPHAN_SLOT_CONTAINER,
        `refusing to start ${service} slot ${slot}: live container(s) already hold the slot`,
        { service, slot, containerIds: liveIds }
      )
    }
    if (service === "api") {
      const container = this.makeContainerName(service, slot, generation)
      runApiContainer({
        postgres: this.postgres,
        socketRoot: this.nginx.runDir,
        slot,
        containerName: container,
      })
      this.containers.add(container)
      const instance: EdgeSlotInstance = {
        service,
        slot,
        digest,
        generation,
        containerId: container,
      }
      this.instances.set(container, instance)
      this.startCalls.push(instance)
      return instance
    }

    const socketPath = join(this.nginx.runDir, service, `${slot}.sock`)
    if (existsSync(socketPath)) unlinkSync(socketPath)
    const requestsRef = { count: 0 }
    const server = http.createServer((request, response) => {
      requestsRef.count++
      if (service === "web" && request.url === "/slow") {
        this.slowGate?.onStarted()
        const release = this.slowGate?.release ?? Promise.resolve()
        void release.then(() => {
          if (response.writableEnded || response.destroyed) return
          response.writeHead(200, { "content-type": "text/html" })
          response.end(`web-${slot} /slow`)
        })
        return
      }
      if (service === "rum") {
        response.writeHead(200, { "content-type": "application/json" })
        response.end("{}")
        return
      }
      response.writeHead(200, { "content-type": "text/html" })
      response.end(`web-${slot} ${request.url ?? "/"}`)
    })
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen)
      server.listen(socketPath, () => resolveListen())
    })
    chmodSync(socketPath, 0o666)
    const instance: EdgeSlotInstance = {
      service,
      slot,
      digest,
      generation,
      containerId: `${service}-${slot}-g${generation}-fixture`,
    }
    this.servers.set(instance.containerId, { server, socketPath })
    this.fakes.set(instance.containerId, {
      slot,
      socketPath,
      get requests() {
        return requestsRef.count
      },
      close: async () => {
        server.closeAllConnections()
        await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
        if (existsSync(socketPath)) unlinkSync(socketPath)
      },
    })
    this.instances.set(instance.containerId, instance)
    this.startCalls.push(instance)
    return instance
  }

  // What the Docker adapter reports about a container, in this process: "unready" fails the probe,
  // and "unobservable" stands for a daemon that does not answer.
  private readonly faults = new Map<string, "unready" | "unobservable">()

  setFault(instance: EdgeSlotInstance, fault: "unready" | "unobservable"): void {
    this.faults.set(instance.containerId, fault)
  }

  async waitReady(instance: EdgeSlotInstance, timeoutMs: number): Promise<boolean> {
    const fault = this.faults.get(instance.containerId)
    if (fault === "unobservable") {
      throw new OrchestratorError(SLOT_OBSERVATION_FAILED, "could not probe the fixture container")
    }
    if (fault === "unready") throw new Error("edge container did not become ready")
    if (this.staticFixtures.has(instance.containerId)) return true
    if (instance.service !== "api") {
      if (!(await this.isAlive(instance))) {
        throw new Error("edge container exited before readiness")
      }
      const local = this.servers.get(instance.containerId)
      return !local || (await requestUnix(local.socketPath, "/")).status === 200
    }
    const deadline = Date.now() + timeoutMs
    const socketPath = join(this.nginx.runDir, "api", `${instance.slot}.sock`)
    let lastError = "socket not ready"
    while (Date.now() < deadline) {
      const state = docker(["inspect", "--format", "{{.State.Status}}", instance.containerId], {
        allowFailure: true,
      })
      if (state.status !== 0 || state.stdout.trim() !== "running") {
        throw new Error(
          `API container exited before readiness (${lastError}): ${containerDiagnostics(
            this.context,
            instance.containerId,
            apiSecrets(this.postgres)
          )}`
        )
      }
      try {
        const response = await requestUnix(socketPath, "/health/ready")
        if (response.status === 200) {
          const stillRunning = docker(
            ["inspect", "--format", "{{.State.Status}}", instance.containerId],
            { allowFailure: true }
          )
          if (stillRunning.status === 0 && stillRunning.stdout.trim() === "running") return true
          throw new Error(
            `API container exited after readiness probe: ${containerDiagnostics(
              this.context,
              instance.containerId,
              apiSecrets(this.postgres)
            )}`
          )
        }
        lastError = `health/ready returned ${response.status}`
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 100))
    }
    throw new Error(
      `API container did not become ready in ${timeoutMs} ms (${lastError}): ${containerDiagnostics(
        this.context,
        instance.containerId,
        apiSecrets(this.postgres)
      )}`
    )
  }

  async liveInSlot(input: {
    service: EdgeService
    slot: Slot
    except?: readonly string[]
  }): Promise<EdgeSlotInstance[]> {
    const live: EdgeSlotInstance[] = []
    for (const existing of this.instances.values()) {
      if (existing.service !== input.service || existing.slot !== input.slot) continue
      if (isAmong(input.except, existing.containerId)) continue
      if (await this.isAlive(existing)) {
        live.push({ ...existing, dockerId: dockerIdOf(existing.containerId) })
      }
    }
    return live
  }

  async isAlive(instance: EdgeSlotInstance): Promise<boolean> {
    if (this.faults.get(instance.containerId) === "unobservable") {
      throw new Error("docker inspect failed: daemon error")
    }
    if (this.staticFixtures.has(instance.containerId)) return true
    const local = this.servers.get(instance.containerId)
    if (local) return local.server.listening
    const result = docker(["inspect", "--format", "{{.State.Status}}", instance.containerId], {
      allowFailure: true,
    })
    if (result.status !== 0) {
      if (/No such object|No such container/i.test(result.stderr)) return false
      throw new Error(`docker inspect failed: ${result.stderr.trim()}`)
    }
    return !["exited", "dead", "created"].includes(result.stdout.trim())
  }

  // Whether the container still exists, running or not, as `docker inspect` would tell.
  exists(instance: EdgeSlotInstance): boolean {
    return this.instances.has(instance.containerId)
  }

  async removeStopped(input: {
    service: EdgeService
    keep: readonly string[]
    recorded: readonly string[]
    intentSlots?: readonly Slot[]
  }): Promise<ContainerCleanup> {
    const removed: { containerId: string; diagnostic: string }[] = []
    const failures: { containerId: string; error: string }[] = []
    const leftBehind: { containerId: string; name: string; slot: Slot }[] = []
    for (const instance of [...this.instances.values()]) {
      const { containerId, service, slot } = instance
      if (service !== input.service || isAmong(input.keep, containerId)) continue
      const recorded = isAmong(input.recorded, containerId)
      if (await this.isAlive(instance)) {
        if (recorded) failures.push({ containerId, error: "is running" })
        continue
      }
      if (!recorded && !input.intentSlots?.includes(slot)) {
        leftBehind.push({ containerId, name: containerId, slot })
        continue
      }
      if (this.containers.has(containerId)) {
        const result = docker(["rm", "-v", containerId], { allowFailure: true })
        if (result.status !== 0 && !/No such container/i.test(result.stderr)) {
          failures.push({ containerId, error: result.stderr.trim() })
          continue
        }
        this.containers.delete(containerId)
      }
      this.servers.delete(containerId)
      this.fakes.delete(containerId)
      this.instances.delete(containerId)
      removed.push({ containerId, diagnostic: `output of ${containerId}` })
    }
    return { removed, failures, leftBehind }
  }

  async terminate(instance: EdgeSlotInstance, timeoutMs: number): Promise<boolean> {
    this.terminateCalls.push(instance)
    // A stopped one keeps existing until removeStopped(), like a container.
    if (this.staticFixtures.delete(instance.containerId)) return true
    const local = this.fakes.get(instance.containerId)
    if (local) {
      if (await this.isAlive(instance)) await local.close()
      return true
    }
    const state = docker(["inspect", "--format", "{{.State.Status}}", instance.containerId], {
      allowFailure: true,
    })
    if (state.status === 0 && state.stdout.trim() === "running") {
      docker(["kill", "--signal", "SIGTERM", instance.containerId], { allowFailure: true })
    }
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const current = docker(["inspect", "--format", "{{.State.Status}}", instance.containerId], {
        allowFailure: true,
      })
      if (current.status !== 0 || current.stdout.trim() !== "running") return true
      if (Date.now() >= deadline) return false
      await new Promise((resolveWait) => setTimeout(resolveWait, 100))
    }
  }

  async removeAll(): Promise<void> {
    for (const fake of this.fakes.values()) await fake.close().catch(() => undefined)
    this.fakes.clear()
    this.servers.clear()
    for (const container of this.containers) {
      docker(["rm", "-f", "-v", container], { allowFailure: true })
    }
    this.containers.clear()
    this.staticFixtures.clear()
    this.instances.clear()
  }
}

export const startApiContainer = async (
  postgres: DisposablePostgres,
  options: {
    socketRoot?: string
    slot?: "a" | "b"
    envOverrides?: Readonly<Record<string, string | undefined>>
  } = {}
): Promise<{
  container: string
  socketPath: string
  stop(): void
}> => {
  const slot = options.slot ?? "a"
  const socketRoot = options.socketRoot ?? mkdtempSync(join(tmpdir(), "portfolio-p3o-api-"))
  mkdirSync(join(socketRoot, "api"), { recursive: true })
  chmodSync(join(socketRoot, "api"), 0o777)
  const container = uniqueContainerName("portfolio-p3o", `api-${slot}`)
  const socketPath = join(socketRoot, "api", `${slot}.sock`)
  runApiContainer({
    postgres,
    socketRoot,
    slot,
    containerName: container,
    ...(options.envOverrides ? { overrides: options.envOverrides } : {}),
  })
  try {
    const deadline = Date.now() + 45_000
    let lastError = "socket not ready"
    for (;;) {
      const state = docker(["inspect", "--format", "{{.State.Running}}", container], {
        allowFailure: true,
      })
      if (state.status !== 0 || state.stdout.trim() !== "true") {
        throw new Error(
          `API container exited before readiness (${lastError}): ${containerDiagnostics(
            dockerContext(),
            container,
            apiSecrets(postgres)
          )}`
        )
      }
      try {
        const response = await requestUnix(socketPath, "/health/ready")
        if (response.status === 200) break
        lastError = `health/ready returned ${response.status}`
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `API container did not become ready in 45000 ms (${lastError}): ${containerDiagnostics(
            dockerContext(),
            container,
            apiSecrets(postgres)
          )}`
        )
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 100))
    }
  } catch (error) {
    const diagnostic = containerDiagnostics(dockerContext(), container, apiSecrets(postgres))
    docker(["rm", "-f", "-v", container], { allowFailure: true })
    rmSync(socketRoot, { recursive: true, force: true })
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(
      message.includes("status=")
        ? message
        : `API container readiness failed: ${message}\n${diagnostic}`,
      { cause: error }
    )
  }
  return {
    container,
    socketPath,
    stop: () => {
      docker(["rm", "-f", "-v", container], { allowFailure: true })
      if (!options.socketRoot) rmSync(socketRoot, { recursive: true, force: true })
    },
  }
}

export const workerRunSpec = (input: {
  readonly postgres: DisposablePostgres
  readonly containerName: string
  readonly slot: Slot
  readonly digest: string
  readonly generation: number
  readonly databaseUrl?: string
}): {
  image: string
  entrypoint?: string
  command?: readonly string[]
  env?: Readonly<Record<string, string | undefined>>
  mounts?: readonly { source: string; target: string; readOnly?: boolean }[]
  tmpfs?: readonly string[]
  network?: string
  workdir?: string
  user?: string
  init?: boolean
  readOnly?: boolean
  capDrop?: readonly string[]
  securityOpt?: readonly string[]
  labels?: Readonly<Record<string, string>>
} => ({
  image: NODE_IMAGE,
  entrypoint: "node",
  command: ["--conditions=development", "apps/worker/src/main.ts"],
  workdir: "/app",
  user: containerUser(),
  init: false,
  readOnly: true,
  capDrop: ["ALL"],
  securityOpt: ["no-new-privileges"],
  network: input.postgres.network,
  mounts: [{ source: ROOT, target: "/app", readOnly: true }],
  tmpfs: ["/tmp"],
  env: {
    NODE_DISABLE_COMPILE_CACHE: "1",
    NODE_ENV: "production",
    PORTFOLIO_RUNTIME_ENV: "production",
    DEPLOYMENT_ENVIRONMENT: "production",
    SERVICE_VERSION: SERVICE_VERSION,
    SERVICE_COMMIT_SHA: SERVICE_COMMIT_SHA,
    DATABASE_URL: input.databaseUrl ?? input.postgres.networkUrl("portfolio_worker"),
    WORKER_BACKGROUND: "true",
    WORKER_CONCURRENCY: "1",
    WORKER_HEALTH_PORT: "9464",
    WORKER_HEALTH_HOST: "127.0.0.1",
    SHUTDOWN_TIMEOUT_MS: "13000",
    TRACE_SAMPLE_RATIO: "1",
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9",
  },
  labels: {
    "io.portfolio.p3o.slot": input.slot,
    "io.portfolio.p3o.generation": String(input.generation),
    "io.portfolio.p3o.digest": input.digest,
  },
})
