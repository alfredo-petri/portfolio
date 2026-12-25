import { spawnSync } from "node:child_process"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import http, { type IncomingHttpHeaders, type Server } from "node:http"
import https from "node:https"
import net from "node:net"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { randomBytes } from "node:crypto"

import { startSanitizer, type StartedSanitizer } from "./sanitizer.mts"

export const REFERENCE_NGINX_IMAGE =
  "nginx:1.28.3-alpine@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236"
export const resolveNginxImage = (env: NodeJS.ProcessEnv = process.env): string => {
  const override = env.PORTFOLIO_NGINX_IMAGE?.trim()
  if (!override) return REFERENCE_NGINX_IMAGE
  if (!/^nginx:[^@\s]+@sha256:[0-9a-f]{64}$/.test(override)) {
    throw new Error("PORTFOLIO_NGINX_IMAGE must pin nginx by an @sha256 digest")
  }
  return override
}
export const NGINX_IMAGE = resolveNginxImage()
let containerSequence = 0
export const newContainerName = (): string =>
  `${CONTAINER_PREFIX}-${process.pid}-${Date.now()}-${++containerSequence}-${randomBytes(4).toString("hex")}`
export const CONTAINER_PREFIX = "portfolio-nginx-p3n"

const here = fileURLToPath(new URL("..", import.meta.url))
const nginxSource = resolve(here, "..")

export interface CapturedRequest {
  readonly method: string
  readonly url: string
  readonly headers: IncomingHttpHeaders
  readonly body: string
  readonly httpVersion: string
}

export interface FakeUpstream {
  readonly path: string
  readonly requests: CapturedRequest[]
  close(): Promise<void>
}

export type UpstreamHandler = (request: CapturedRequest, response: http.ServerResponse) => void

export const startFakeUpstream = async (
  socketPath: string,
  handler: UpstreamHandler
): Promise<FakeUpstream> => {
  const requests: CapturedRequest[] = []
  const server: Server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      const captured: CapturedRequest = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
        httpVersion: req.httpVersion,
      }
      requests.push(captured)
      handler(captured, res)
    })
    req.on("error", () => res.destroy())
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(socketPath, () => resolve())
  })
  chmodSync(socketPath, 0o666)
  return {
    path: socketPath,
    requests,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      rmSync(socketPath, { force: true })
    },
  }
}

export const defaultApiHandler = (
  request: CapturedRequest,
  response: http.ServerResponse
): void => {
  if (request.url.startsWith("/v1/trigger-error")) {
    response.socket?.destroy()
    return
  }
  if (request.url.startsWith("/v1/slow")) {
    setTimeout(() => {
      if (response.writableEnded || response.destroyed) return
      response.writeHead(200, { "content-type": "text/plain" })
      response.end("slow")
    }, 3_000)
    return
  }
  if (request.url.startsWith("/health/ready")) {
    response.writeHead(200, { "content-type": "application/json" })
    response.end('{"status":"ready"}')
    return
  }
  if (request.url.startsWith("/auth/")) {
    response.writeHead(200, {
      "content-type": "text/plain",
      "set-cookie": "session=local-session; Secure; HttpOnly; SameSite=Lax; Path=/",
    })
    response.end("auth")
    return
  }
  const tooLarge = Buffer.byteLength(request.body) > 16 * 1024
  if (request.url.startsWith("/v1/admin/")) {
    if (tooLarge) {
      response.writeHead(413, {
        "content-type": "application/json",
        "cache-control": "no-store",
      })
      response.end('{"error":{"code":"payload_too_large"}}')
      return
    }
    response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
    response.end('{"erasure":"ok"}')
    return
  }
  if (request.url.startsWith("/v1/contact-messages")) {
    if (tooLarge) {
      response.writeHead(413, { "content-type": "application/json" })
      response.end('{"error":{"code":"payload_too_large"}}')
      return
    }
    response.writeHead(200, { "content-type": "application/json" })
    response.end('{"submission":"ok"}')
    return
  }
  response.writeHead(200, { "content-type": "text/plain" })
  response.end("api")
}

export const defaultWebHandler = (
  request: CapturedRequest,
  response: http.ServerResponse
): void => {
  response.writeHead(200, { "content-type": "text/html" })
  response.end(`web ${request.url}`)
}

export const defaultRumHandler = (
  _request: CapturedRequest,
  response: http.ServerResponse
): void => {
  response.writeHead(200, {
    "content-type": "application/json",
    "set-cookie": "rum=must-not-reach-browser; HttpOnly",
  })
  response.end("{}")
}

export const defaultExternalHandler = (
  request: CapturedRequest,
  response: http.ServerResponse
): void => {
  response.writeHead(200, {
    "content-type": "text/html",
    "set-cookie": "external=must-not-reach-browser; HttpOnly",
    "strict-transport-security": "max-age=60; includeSubDomains; preload",
  })
  response.end(`external ${request.url}`)
}

const cleanDockerEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env }
  delete env.DOCKER_HOST
  return env
}

const runDocker = (args: readonly string[], allowFailure = false) => {
  const context = process.env.PORTFOLIO_DOCKER_CONTEXT
  if (!context) {
    throw new Error(
      "Set PORTFOLIO_DOCKER_CONTEXT to the Docker context that may run the test Nginx container."
    )
  }
  const result = spawnSync("docker", ["--context", context, ...args], {
    encoding: "utf8",
    env: cleanDockerEnv(),
    maxBuffer: 64 * 1024 * 1024,
  })
  if (!allowFailure && (result.error || result.status !== 0)) {
    throw new Error(
      `docker ${args.join(" ")} failed (${result.status}): ${result.stderr || result.error?.message}`
    )
  }
  return result
}

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      server.close(() => {
        if (address && typeof address === "object") resolve(address.port)
        else reject(new Error("no port"))
      })
    })
  })

export interface HttpResponse {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly body: string
  readonly bodyBytes: Buffer
}

export const request = ({
  port,
  protocol = "https",
  hostHeader = "alfredopetri.dev.br",
  path = "/",
  method = "GET",
  headers = {},
  body,
  localAddress,
  servername = "alfredopetri.dev.br",
}: {
  port: number
  protocol?: "http" | "https"
  hostHeader?: string
  path?: string
  method?: string
  headers?: Record<string, string>
  body?: Buffer | string
  localAddress?: string
  servername?: string
}): Promise<HttpResponse> =>
  new Promise((resolve, reject) => {
    const payload =
      body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(body)
    const requestHeaders: Record<string, string | number> = {
      Host: hostHeader,
      ...headers,
    }
    if (payload !== undefined && requestHeaders["Content-Length"] === undefined) {
      requestHeaders["Content-Length"] = payload.length
    }
    const options: https.RequestOptions = {
      host: "127.0.0.1",
      port,
      path,
      method,
      headers: requestHeaders,
      localAddress,
    }
    if (protocol === "https") {
      Object.assign(options, { servername, rejectUnauthorized: false })
    }
    const transport = protocol === "https" ? https : http
    const req = transport.request(options, (res) => {
      const chunks: Buffer[] = []
      res.on("data", (chunk: Buffer) => chunks.push(chunk))
      res.on("end", () => {
        const bodyBytes = Buffer.concat(chunks)
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: bodyBytes.toString("utf8"),
          bodyBytes,
        })
      })
    })
    req.on("error", reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })

export const requestUnix = (socketPath: string, path: string): Promise<HttpResponse> =>
  new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path, method: "GET" }, (res) => {
      const chunks: Buffer[] = []
      res.on("data", (chunk: Buffer) => chunks.push(chunk))
      res.on("end", () => {
        const bodyBytes = Buffer.concat(chunks)
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: bodyBytes.toString("utf8"),
          bodyBytes,
        })
      })
    })
    req.on("error", reject)
    req.end()
  })

export const filesContaining = (dir: string, needle: string): string[] => {
  if (!existsSync(dir)) return []
  const found: string[] = []
  const walk = (current: string) => {
    for (const entry of readdirSync(current)) {
      const full = join(current, entry)
      const stats = statSync(full)
      if (stats.isDirectory()) walk(full)
      else if (stats.isFile()) {
        try {
          if (readFileSync(full, "utf8").includes(needle)) found.push(relative(dir, full))
        } catch {
          // Ignore pseudo files and sockets while searching temporary mounts.
        }
      }
    }
  }
  walk(dir)
  return found
}

/**
 * Nginx unlinks a temporary file as soon as it opens it, so listing the directory proves nothing;
 * creating the file still changes the directory mtime.
 */
export const directoryStamp = (dir: string): bigint => statSync(dir, { bigint: true }).mtimeNs

export interface NginxCluster {
  readonly root: string
  readonly containerName: string
  readonly confDir: string
  readonly candidateDir: string
  readonly runDir: string
  readonly logDir: string
  readonly bodyDir: string
  readonly proxyDir: string
  readonly globalErrorLogPath: string
  readonly sanitizedPath: string
  readonly auditPath: string
  readonly httpPort: number
  readonly httpsPort: number
  readonly sanitizer: StartedSanitizer | undefined
  readonly requests: {
    readonly web: CapturedRequest[]
    readonly api: CapturedRequest[]
    readonly rum: CapturedRequest[]
    readonly external: CapturedRequest[]
  }
  nginxConfigTest(): string
  nginxConfigTestResult(): { readonly status: number; readonly output: string }
  nginxReload(): void
  nginxDumpConfiguration(): string
  stopSanitizer(): Promise<void>
  stop(): Promise<void>
}

export const startCluster = async ({
  config = "edge",
  overrides = {},
  withSanitizer = true,
  includeOtherSite = false,
  rumEnabled = true,
  useProductionExternalTarget = false,
  caFile,
  globalErrorLog = false,
  switchableVhost = false,
  hostInstance,
  handlers = {},
}: {
  config?: "edge" | "contingency" | "interim"
  overrides?: Record<string, string>
  withSanitizer?: boolean
  includeOtherSite?: boolean
  rumEnabled?: boolean
  useProductionExternalTarget?: boolean
  caFile?: string
  globalErrorLog?: boolean
  switchableVhost?: boolean
  hostInstance?: {
    gzip?: boolean
    portfolio?: boolean
  }
  handlers?: {
    web?: UpstreamHandler
    api?: UpstreamHandler
    rum?: UpstreamHandler
    external?: UpstreamHandler
  }
}): Promise<NginxCluster> => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-nginx-"))
  chmodSync(root, 0o755)
  const confDir = join(root, "conf")
  const candidateDir = join(root, "candidate")
  mkdirSync(candidateDir, { recursive: true })
  chmodSync(candidateDir, 0o777)
  cpSync(nginxSource, confDir, {
    recursive: true,
    filter: (source) => !source.includes(resolve(nginxSource, "test")),
  })
  for (const [path, content] of Object.entries(overrides)) {
    writeFileSync(join(confDir, path), content)
  }
  if (!overrides["external-target.conf"] && !useProductionExternalTarget) {
    writeFileSync(
      join(confDir, "external-target.conf"),
      `resolver 127.0.0.53 valid=300s ipv6=off;
set $portfolio_external_host "portfolio-gules-omega-42.vercel.app";
set $portfolio_external_base "http://unix:/run/portfolio/external.sock:";
`
    )
  }
  if (switchableVhost) {
    writeFileSync(join(confDir, "active.conf"), readFileSync(join(confDir, "edge.conf")))
  }
  if (includeOtherSite) {
    writeFileSync(
      join(confDir, "test-other-site.conf"),
      `server {
  listen 443 ssl;
  server_name other.example;
  ssl_certificate /etc/letsencrypt/live/alfredopetri.dev.br/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/alfredopetri.dev.br/privkey.pem;
  access_log off;
  location / { return 200 "other-site"; }
  location = /large.html {
    default_type text/html;
    return 200 '<html><body>${"other-site".repeat(200)}</body></html>';
  }
  location = /data.json {
    default_type application/json;
    add_header Cache-Control "public, max-age=60" always;
    add_header X-Other-Site "fixture" always;
    return 200 '${JSON.stringify({ data: "x".repeat(1500) })}';
  }
}
`
    )
  }

  const runDir = join(root, "run")
  const logDir = join(runDir, "log")
  const bodyDir = join(root, "body")
  const proxyDir = join(root, "proxy")
  const certDir = join(root, "cert")
  const acmeDir = join(root, "acme")
  const sanitizedDir = join(root, "sanitized")
  for (const dir of [
    runDir,
    join(runDir, "web"),
    join(runDir, "api"),
    join(runDir, "rum"),
    logDir,
    bodyDir,
    proxyDir,
    certDir,
    acmeDir,
    sanitizedDir,
  ]) {
    mkdirSync(dir, { recursive: true })
  }
  for (const dir of [
    root,
    runDir,
    join(runDir, "web"),
    join(runDir, "api"),
    join(runDir, "rum"),
    logDir,
    certDir,
    acmeDir,
    sanitizedDir,
  ]) {
    chmodSync(dir, 0o755)
  }
  chmodSync(bodyDir, 0o777)
  chmodSync(proxyDir, 0o777)
  mkdirSync(join(acmeDir, ".well-known", "acme-challenge"), { recursive: true })
  writeFileSync(join(acmeDir, ".well-known", "acme-challenge", "token-test"), "acme-token")
  chmodSync(join(acmeDir, ".well-known"), 0o755)
  chmodSync(join(acmeDir, ".well-known", "acme-challenge"), 0o755)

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
  if (openssl.status !== 0) {
    throw new Error(`openssl failed: ${openssl.stderr || openssl.error?.message}`)
  }

  const web = await startFakeUpstream(
    join(runDir, "web", "a.sock"),
    handlers.web ?? defaultWebHandler
  )
  const api = await startFakeUpstream(
    join(runDir, "api", "a.sock"),
    handlers.api ?? defaultApiHandler
  )
  const rum = rumEnabled
    ? await startFakeUpstream(join(runDir, "rum", "a.sock"), handlers.rum ?? defaultRumHandler)
    : {
        path: join(runDir, "rum", "a.sock"),
        requests: [] as CapturedRequest[],
        close: async () => {},
      }
  const external = await startFakeUpstream(
    join(runDir, "external.sock"),
    handlers.external ?? defaultExternalHandler
  )
  const sanitizedPath = join(sanitizedDir, "error.log")
  const auditPath = join(sanitizedDir, "audit.jsonl")

  let sanitizer: StartedSanitizer | undefined
  if (withSanitizer) {
    sanitizer = await startSanitizer({
      socketPath: join(logDir, "nginx-error.sock"),
      outputPath: sanitizedPath,
      auditPath,
      flushIntervalMs: 50,
    })
    // Production grants the Nginx worker group through the ACL (socket mode 0660); the disposable
    // container maps the worker to another host UID, so the test opens only this Unix socket.
    chmodSync(sanitizer.socketPath, 0o666)
  }

  const mainConfigPath = join(root, "nginx.conf")
  const vhostInclude = `include /etc/nginx/portfolio/${switchableVhost ? "active.conf" : config === "edge" ? "edge.conf" : `${config}/${config}.conf`};`
  const otherSiteInclude = includeOtherSite
    ? "include /etc/nginx/portfolio/test-other-site.conf;"
    : ""
  const mainConfig = hostInstance
    ? readFileSync(new URL("../fixtures/ubuntu-nginx.conf", import.meta.url), "utf8")
        .replace("__GZIP_ON__", hostInstance.gzip ? "gzip on;" : "")
        .replace("__PORTFOLIO_INCLUDE__", hostInstance.portfolio === false ? "" : vhostInclude)
        .replace("__OTHER_SITE_INCLUDE__", otherSiteInclude)
    : `worker_processes 1;
pid /tmp/nginx.pid;
error_log ${globalErrorLog ? "/run/portfolio/log/global-error.log info" : "/dev/stderr warn"};
events { worker_connections 1024; }
http {
  include /etc/nginx/mime.types;
  default_type application/octet-stream;
  client_body_temp_path /var/lib/nginx/body;
  proxy_temp_path /var/lib/nginx/proxy;
  access_log off;
  ${vhostInclude}
  ${otherSiteInclude}
}
`
  writeFileSync(mainConfigPath, mainConfig)

  const allocatePorts = async (): Promise<[number, number]> => {
    const http = await freePort()
    let https = await freePort()
    while (https === http) https = await freePort()
    return [http, https]
  }
  let [httpPort, httpsPort] = await allocatePorts()
  const containerName = newContainerName()
  const dockerArgsFor = () => [
    "run",
    "-d",
    "--rm",
    "--name",
    containerName,
    "-p",
    `127.0.0.1:${httpPort}:80`,
    "-p",
    `127.0.0.1:${httpsPort}:443`,
    "-v",
    `${mainConfigPath}:/etc/nginx/nginx.conf:ro`,
    "-v",
    `${confDir}:/etc/nginx/portfolio:ro`,
    "-v",
    `${candidateDir}:/etc/nginx/candidate:rw`,
    "-v",
    `${runDir}:/run/portfolio:rw`,
    "-v",
    `${certDir}:/etc/letsencrypt/live/alfredopetri.dev.br:ro`,
    "-v",
    `${acmeDir}:/var/www/html:ro`,
    "-v",
    `${bodyDir}:/var/lib/nginx/body`,
    "-v",
    `${proxyDir}:/var/lib/nginx/proxy`,
    ...(caFile ? ["-v", `${caFile}:/etc/ssl/certs/ca-certificates.crt:ro`] : []),
    NGINX_IMAGE,
  ]
  let started = false
  const cleanup = async () => {
    if (started) {
      runDocker(["rm", "-f", containerName], true)
      started = false
      // Rootless Docker can release the container name just after rm returns.
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline) {
        const list = runDocker(
          ["ps", "-a", "--filter", `name=^/${containerName}$`, "--format", "{{.ID}}"],
          true
        )
        if (list.stdout.trim() === "") break
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }
    if (sanitizer) await sanitizer.stop()
    await Promise.allSettled([web.close(), api.close(), rum.close(), external.close()])
    rmSync(root, { recursive: true, force: true })
  }

  try {
    let result: ReturnType<typeof runDocker> | undefined
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt > 0) [httpPort, httpsPort] = await allocatePorts()
      result = runDocker(dockerArgsFor(), true)
      if (result.status === 0) break
      if (
        !/port is already allocated|address already in use/i.test(
          `${result.stderr}${result.stdout}`
        )
      ) {
        break
      }
    }
    if (!result || result.status !== 0) {
      throw new Error(
        `Nginx container did not start: ${result?.stderr || result?.stdout || result?.error?.message}`
      )
    }
    started = true
    const deadline = Date.now() + 15_000
    let ready = false
    let lastError = "no response"
    while (Date.now() < deadline) {
      try {
        const response = await request({
          port: httpsPort,
          path: "/health/live",
          hostHeader: "alfredopetri.dev.br",
        })
        if (response.status < 600) {
          ready = true
          break
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    if (!ready) {
      const logs = runDocker(["logs", containerName], true)
      throw new Error(`Nginx container was not ready: ${lastError}\n${logs.stderr}${logs.stdout}`)
    }
  } catch (error) {
    await cleanup()
    throw error
  }

  return {
    root,
    containerName,
    confDir,
    candidateDir,
    runDir,
    logDir,
    bodyDir,
    proxyDir,
    globalErrorLogPath: join(logDir, "global-error.log"),
    sanitizedPath,
    auditPath,
    httpPort,
    httpsPort,
    sanitizer,
    requests: {
      web: web.requests,
      api: api.requests,
      rum: rum.requests,
      external: external.requests,
    },
    nginxConfigTest: () => {
      const exec = runDocker(["exec", containerName, "nginx", "-t"])
      return `${exec.stdout}${exec.stderr}`
    },
    nginxConfigTestResult: () => {
      const exec = runDocker(["exec", containerName, "nginx", "-t"], true)
      return { status: exec.status ?? 1, output: `${exec.stdout}${exec.stderr}` }
    },
    nginxReload: () => {
      runDocker(["exec", containerName, "nginx", "-s", "reload"])
    },
    nginxDumpConfiguration: () => {
      const exec = runDocker(["exec", containerName, "nginx", "-T"])
      return `${exec.stdout}${exec.stderr}`
    },
    stopSanitizer: async () => {
      if (sanitizer) {
        await sanitizer.stop()
        rmSync(sanitizer.socketPath, { force: true })
        sanitizer = undefined
      }
    },
    stop: cleanup,
  }
}
