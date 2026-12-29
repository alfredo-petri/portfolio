// Explicit-context Docker helpers for release image and local registry tests (P3l).
import { spawn, spawnSync, type ChildProcess, type SpawnSyncReturns } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"

export const REGISTRY_IMAGE =
  "registry:3@sha256:5632e29d4a6e320ed59c1a137df0eb5180f5902d27f737f7ff0e337b5c4efa04"
export const POSTGRES_IMAGE =
  "postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5"
export const POSTGRES_TOOLS_IMAGE =
  "postgres:18-bookworm@sha256:6cac465fdb2d06f43c6ea5460c735aeab0040349dde4999a13b5f50ac48cf774"
export const TRIVY_IMAGE =
  "aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36"
export const NODE_IMAGE =
  "node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214"

export const REGISTRY_USER = "ci-registry"
export const REGISTRY_PASSWORD = "disposable-loopback-test-password"
const REGISTRY_HTPASSWD = "ci-registry:$2b$04$xCIrYX/7u58ZqLqVxYw.zekcVJJ3BgGMniItk0NsAdM03IFYBumVq"

export const ROOT = resolve(import.meta.dirname, "../../../..")

let sequence = 0
export const uniqueName = (purpose: string): string =>
  `portfolio-p3l-${purpose}-${process.pid}-${Date.now()}-${++sequence}-${randomBytes(3).toString("hex")}`

export const dockerContext = (): string => {
  const context = process.env.PORTFOLIO_DOCKER_CONTEXT?.trim()
  if (!context) {
    throw new Error(
      "Set PORTFOLIO_DOCKER_CONTEXT to a non-empty Docker context that may run release image tests."
    )
  }
  return context
}

const cleanEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  const env = { ...process.env, ...extra }
  delete env.DOCKER_HOST
  delete env.DOCKER_CONTEXT
  return env
}

export const docker = (
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; allowFailure?: boolean; timeout?: number } = {}
): SpawnSyncReturns<string> => {
  const result = spawnSync("docker", ["--context", dockerContext(), ...args], {
    encoding: "utf8",
    env: cleanEnv(options.env),
    maxBuffer: 128 * 1024 * 1024,
    timeout: options.timeout,
  })
  if (result.error) throw result.error
  if (!options.allowFailure && result.status !== 0) {
    throw new Error(
      `docker ${args.join(" ")} failed (${result.status}):\n${result.stdout}\n${result.stderr}`
    )
  }
  return result
}

// Waits for every sibling before rethrowing the first real failure. Promise.all alone rejects
// immediately and lets an after hook delete the shared sandbox/descriptor while other builds run.
export const settleAllOrThrow = async <T,>(promises: readonly Promise<T>[]): Promise<T[]> => {
  let firstFailure: { reason: unknown } | undefined
  const results = await Promise.all(
    promises.map((promise) =>
      promise.then(
        (value) => ({ ok: true as const, value }),
        (reason: unknown) => {
          if (firstFailure === undefined) firstFailure = { reason }
          return { ok: false as const }
        }
      )
    )
  )
  if (firstFailure !== undefined) throw firstFailure.reason
  return results.map((result) => (result as { ok: true; value: T }).value)
}

// The same as `docker`, for commands that may run beside others.
export const dockerAsync = (args: readonly string[]): Promise<void> =>
  new Promise((done, reject) => {
    const child = spawnDocker(args)
    let output = ""
    const collect = (chunk: Buffer) => (output += chunk.toString())
    child.stdout?.on("data", collect)
    child.stderr?.on("data", collect)
    child.once("error", reject)
    child.once("close", (status) => {
      if (status === 0) done()
      else reject(new Error(`docker ${args.join(" ")} failed (${status}):\n${output}`))
    })
  })

export const dockerJson = <T,>(
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv } = {}
): T => JSON.parse(docker(args, options).stdout) as T

export const spawnDocker = (
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; stdin?: boolean } = {}
): ChildProcess =>
  spawn("docker", ["--context", dockerContext(), ...args], {
    env: cleanEnv(options.env),
    stdio: [options.stdin ? "pipe" : "ignore", "pipe", "pipe"],
  })

export const dockerSocketPath = (): string => {
  const host = docker([
    "context",
    "inspect",
    dockerContext(),
    "--format",
    "{{.Endpoints.docker.Host}}",
  ]).stdout.trim()
  if (!host.startsWith("unix://")) throw new Error(`unsupported Docker endpoint: ${host}`)
  return host.slice("unix://".length)
}

export const pullPinned = (image: string): void => {
  const inspected = docker(["image", "inspect", image], { allowFailure: true })
  if (inspected.status === 0) return
  // Only the download of the pinned image is retried, never the test that needs it.
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const pulled = docker(["pull", image], { allowFailure: true, timeout: 300_000 })
    if (pulled.status === 0) return
    if (attempt === 4)
      throw new Error(`docker pull ${image} failed after 4 attempts:\n${pulled.stderr}`)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 5000)
  }
}

export type Registry = {
  address: string
  port: number
  authHeader: string
  dockerConfigDir: string
  dockerEnv: NodeJS.ProcessEnv
  stop: () => void
}

const parsePublishedPort = (container: string, privatePort: string): number => {
  const mapping = docker(["port", container, privatePort]).stdout.trim()
  const port = mapping.slice(mapping.lastIndexOf(":") + 1)
  if (!/^\d+$/.test(port)) throw new Error(`invalid published port mapping: ${mapping}`)
  return Number(port)
}

export type FatalProbeError = Error & { readonly portfolioFatalProbe: true }

// A probe failure that must stop waitFor immediately instead of being retried until the timeout.
export const fatalProbeError = (message: string): FatalProbeError =>
  Object.assign(new Error(message), { portfolioFatalProbe: true as const })

export const waitFor = async <T,>(
  probe: () => T | undefined | Promise<T | undefined>,
  timeoutMs = 15_000,
  label = "condition"
): Promise<T> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await Promise.resolve()
      .then(probe)
      .catch((error: unknown) => {
        if (
          error instanceof Error &&
          (error as Partial<FatalProbeError>).portfolioFatalProbe === true
        ) {
          throw error
        }
        return undefined
      })
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolveWait) => setTimeout(resolveWait, 100))
  }
}

export const startRegistry = async (): Promise<Registry> => {
  pullPinned(REGISTRY_IMAGE)
  const work = mkdtempSync(join(tmpdir(), "portfolio-registry-"))
  const authDir = join(work, "auth")
  mkdirSync(authDir, { recursive: true })
  writeFileSync(join(authDir, "htpasswd"), `${REGISTRY_HTPASSWD}\n`)
  const dockerConfigDir = join(work, "docker-config")
  mkdirSync(dockerConfigDir, { recursive: true })
  // Keep the explicit rootless context definition while using an isolated credential file.
  const sourceDockerConfig = process.env.DOCKER_CONFIG || join(homedir(), ".docker")
  if (existsSync(join(sourceDockerConfig, "contexts"))) {
    cpSync(join(sourceDockerConfig, "contexts"), join(dockerConfigDir, "contexts"), {
      recursive: true,
    })
  }
  const container = uniqueName("registry")
  docker([
    "run",
    "-d",
    "--rm",
    "--name",
    container,
    "-p",
    "127.0.0.1::5000",
    "-e",
    "REGISTRY_AUTH=htpasswd",
    "-e",
    "REGISTRY_AUTH_HTPASSWD_REALM=portfolio-ci",
    "-e",
    "REGISTRY_AUTH_HTPASSWD_PATH=/auth/htpasswd",
    "-v",
    `${authDir}:/auth:ro`,
    REGISTRY_IMAGE,
  ])
  try {
    const port = parsePublishedPort(container, "5000/tcp")
    const address = `127.0.0.1:${port}`
    const authHeader = `Basic ${Buffer.from(`${REGISTRY_USER}:${REGISTRY_PASSWORD}`).toString("base64")}`
    await waitFor(
      async () => {
        const response = await fetch(`http://${address}/v2/`, {
          headers: { Authorization: authHeader },
        })
        return response.status === 200 ? true : undefined
      },
      20_000,
      "local registry"
    )
    const anonymous = await fetch(`http://${address}/v2/`)
    if (anonymous.status !== 401) {
      throw new Error(
        `local registry must require the disposable credential (got ${anonymous.status})`
      )
    }
    writeFileSync(
      join(dockerConfigDir, "config.json"),
      JSON.stringify({
        auths: {
          [address]: {
            auth: Buffer.from(`${REGISTRY_USER}:${REGISTRY_PASSWORD}`).toString("base64"),
          },
        },
      })
    )
    const dockerEnv = { DOCKER_CONFIG: dockerConfigDir }
    return {
      address,
      port,
      authHeader,
      dockerConfigDir,
      dockerEnv,
      stop: () => {
        docker(["rm", "-f", container], { allowFailure: true })
        rmSync(work, { recursive: true, force: true })
      },
    }
  } catch (error) {
    docker(["rm", "-f", container], { allowFailure: true })
    rmSync(work, { recursive: true, force: true })
    throw error
  }
}

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex")

type Descriptor = {
  mediaType: string
  digest: string
  size?: number
}

export const readLayoutBlob = (layout: string, digest: string): Buffer => {
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`invalid digest ${digest}`)
  return readFileSync(join(layout, "blobs", "sha256", digest.slice(7)))
}

const registryFetch = async (
  registry: Registry,
  path: string,
  init: RequestInit = {},
  allowStatuses: readonly number[] = []
): Promise<Response> => {
  const headers = new Headers(init.headers)
  headers.set("Authorization", registry.authHeader)
  const response = await fetch(`http://${registry.address}${path}`, { ...init, headers })
  if (!response.ok && !allowStatuses.includes(response.status)) {
    throw new Error(
      `registry ${init.method ?? "GET"} ${path} returned ${response.status}: ${await response.text()}`
    )
  }
  return response
}

export const registryManifest = async (
  registry: Registry,
  repository: string,
  reference: string
): Promise<{ status: number; digest?: string; mediaType?: string; bytes: Buffer }> => {
  const response = await registryFetch(
    registry,
    `/v2/${repository}/manifests/${encodeURIComponent(reference)}`,
    {
      headers: {
        Accept:
          "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json",
      },
    },
    [404]
  )
  const bytes = Buffer.from(await response.arrayBuffer())
  return {
    status: response.status,
    ...(response.headers.get("docker-content-digest")
      ? { digest: response.headers.get("docker-content-digest") ?? undefined }
      : {}),
    ...(response.headers.get("content-type")
      ? { mediaType: response.headers.get("content-type") ?? undefined }
      : {}),
    bytes,
  }
}

export const registryBlob = async (
  registry: Registry,
  repository: string,
  digest: string
): Promise<Buffer> => {
  const response = await registryFetch(registry, `/v2/${repository}/blobs/${digest}`)
  return Buffer.from(await response.arrayBuffer())
}

// Pushes an OCI layout to the disposable loopback registry preserving the exact manifest bytes
// and digest; no external credentials or external registry are involved.
export const pushOciLayout = async (
  layout: string,
  rootDigest: string,
  registry: Registry,
  repository: string,
  tag: string
): Promise<void> => {
  const uploadedBlobs = new Set<string>()
  const pushedManifests = new Set<string>()

  const putBlob = async (digest: string, bytes: Buffer): Promise<void> => {
    if (uploadedBlobs.has(digest)) return
    const head = await registryFetch(
      registry,
      `/v2/${repository}/blobs/${digest}`,
      { method: "HEAD" },
      [404]
    )
    if (head.status === 200) {
      uploadedBlobs.add(digest)
      return
    }
    const start = await registryFetch(registry, `/v2/${repository}/blobs/uploads/`, {
      method: "POST",
    })
    const location = start.headers.get("location")
    if (!location) throw new Error("registry did not return an upload location")
    const uploadUrl = new URL(location, `http://${registry.address}`)
    uploadUrl.searchParams.set("digest", digest)
    const response = await fetch(uploadUrl, {
      method: "PUT",
      headers: {
        Authorization: registry.authHeader,
        "Content-Type": "application/octet-stream",
      },
      body: new Uint8Array(bytes),
    })
    if (!response.ok) {
      throw new Error(`registry blob upload ${digest} returned ${response.status}`)
    }
    uploadedBlobs.add(digest)
  }

  const putManifest = async (
    reference: string,
    mediaType: string,
    bytes: Buffer,
    expectedDigest: string
  ): Promise<void> => {
    const response = await registryFetch(
      registry,
      `/v2/${repository}/manifests/${encodeURIComponent(reference)}`,
      { method: "PUT", headers: { "Content-Type": mediaType }, body: new Uint8Array(bytes) }
    )
    const returned = response.headers.get("docker-content-digest")
    if (returned && returned !== expectedDigest) {
      throw new Error(`registry manifest digest ${returned} differs from ${expectedDigest}`)
    }
    pushedManifests.add(expectedDigest)
  }

  const pushDescriptor = async (descriptor: Descriptor): Promise<void> => {
    const bytes = readLayoutBlob(layout, descriptor.digest)
    if (bytes.length !== (descriptor.size ?? bytes.length)) {
      throw new Error(`OCI blob ${descriptor.digest} size diverges`)
    }
    if (sha256(bytes) !== descriptor.digest.slice(7)) {
      throw new Error(`OCI blob ${descriptor.digest} content diverges`)
    }
    const mediaType = descriptor.mediaType.toLowerCase()
    if (mediaType.includes("index") || mediaType.includes("manifest")) {
      if (pushedManifests.has(descriptor.digest)) return
      const manifest = JSON.parse(bytes.toString("utf8")) as {
        manifests?: Descriptor[]
        config?: Descriptor
        layers?: Descriptor[]
      }
      if (Array.isArray(manifest.manifests)) {
        for (const child of manifest.manifests) await pushDescriptor(child)
      } else {
        if (!manifest.config) throw new Error("OCI manifest has no config")
        await putBlob(manifest.config.digest, readLayoutBlob(layout, manifest.config.digest))
        for (const layer of manifest.layers ?? []) {
          await putBlob(layer.digest, readLayoutBlob(layout, layer.digest))
        }
      }
      await putManifest(descriptor.digest, descriptor.mediaType, bytes, descriptor.digest)
      return
    }
    await putBlob(descriptor.digest, bytes)
  }

  const rootBytes = readLayoutBlob(layout, rootDigest)
  const index = JSON.parse(rootBytes.toString("utf8")) as {
    mediaType?: string
    manifests?: Descriptor[]
  }
  if (!Array.isArray(index.manifests)) {
    throw new Error("root OCI digest is not an image index")
  }
  for (const child of index.manifests) await pushDescriptor(child)
  await putManifest(
    tag,
    index.mediaType ?? "application/vnd.oci.image.index.v1+json",
    rootBytes,
    rootDigest
  )
  if (sha256(rootBytes) !== rootDigest.slice(7)) {
    throw new Error("root OCI digest does not match its content")
  }
}

export const extractOciArchive = (archive: string, target: string): void => {
  mkdirSync(target, { recursive: true })
  const result = spawnSync("tar", ["-xf", archive, "-C", target], { encoding: "utf8" })
  if (result.status !== 0) throw new Error(`could not extract OCI archive: ${result.stderr}`)
}

export const blobInventory = (layout: string): string[] => {
  const directory = join(layout, "blobs", "sha256")
  if (!existsSync(directory)) return []
  return readdirSync(directory).sort()
}

export const walkFiles = (root: string): string[] => {
  const files: string[] = []
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) visit(path)
      else files.push(relative(root, path))
    }
  }
  visit(root)
  return files.sort()
}

export const socketRequestScript = ({
  socket,
  method = "GET",
  path,
  headers = {},
  bodyBase64 = "",
}: {
  socket: string
  method?: string
  path: string
  headers?: Record<string, string>
  bodyBase64?: string
}): string => `
import http from "node:http"
const body = Buffer.from(${JSON.stringify(bodyBase64)}, "base64")
const headers = { ...${JSON.stringify(headers)} }
if (body.length > 0 && !("content-length" in headers)) headers["content-length"] = String(body.length)
const req = http.request(
  {
    socketPath: ${JSON.stringify(socket)},
    path: ${JSON.stringify(path)},
    method: ${JSON.stringify(method)},
    headers,
    agent: false,
  },
  (res) => {
    const chunks = []
    res.on("data", (chunk) => chunks.push(chunk))
    res.on("end", () => {
      const buffer = Buffer.concat(chunks)
      process.stdout.write(JSON.stringify({
        status: res.statusCode,
        headers: res.headers,
        bodyBase64: buffer.toString("base64"),
      }))
    })
  }
)
req.on("error", (error) => { console.error(error.message); process.exit(1) })
req.end(body.length > 0 ? body : undefined)
`

export const unixRequestScript = (method: string, path: string, bodyBase64 = ""): string =>
  socketRequestScript({
    socket: "/run/portfolio/web/a.sock",
    method,
    path,
    bodyBase64,
  })
