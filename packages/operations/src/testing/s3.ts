import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { ObjectStorageError, sendSignedS3Request, type S3StorageOptions } from "../s3.ts"

// Disposable S3-compatible MinIO container for integration tests. It only uses the explicit Docker
// context (never DOCKER_HOST), publishes a loopback port and removes everything it created.
const MINIO_IMAGE =
  "pgsty/minio:RELEASE.2026-08-04T00-00-00Z@sha256:b6bfe7239bfc83fb90d31612d9704d86039dd714f7904b3f1ad68f211e602372"

export type TestS3 = {
  endpoint: string
  bucket: string
  region: string
  accessKeyId: string
  secretAccessKey: string
  containerName: string
  cleanup: () => void
}

const docker = (args: readonly string[], timeout = 120_000) => {
  const context = process.env.PORTFOLIO_DOCKER_CONTEXT
  if (!context) throw new Error("Set PORTFOLIO_DOCKER_CONTEXT to run the S3 integration tests.")
  const env = { ...process.env }
  delete env.DOCKER_HOST
  const result = spawnSync("docker", ["--context", context, ...args], {
    encoding: "utf8",
    env,
    timeout,
    maxBuffer: 32 * 1024 * 1024,
  })
  if (result.error) throw result.error
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

// The request was cut by the readiness deadline itself, not by a slow answer inside it.
const endedByDeadline = (error: unknown, remaining: number, requestTimeoutMs: number): boolean =>
  remaining <= requestTimeoutMs && error instanceof Error && error.name === "TimeoutError"

type ReadinessSettings = {
  deadlineMs?: number
  retryMs?: number
  requestTimeoutMs?: number
}

// Waits for a real S3 operation instead of only the liveness endpoint: MinIO answers
// /minio/health/live before its storage is initialized, while bucket creation returns
// 503 XMinioServerNotInitialized until then. Only that condition is retried within a single
// bounded deadline; every other response or transport error fails immediately.
export const waitForTestS3Ready = async (
  options: S3StorageOptions,
  settings: ReadinessSettings = {}
): Promise<void> => {
  const deadlineMs = settings.deadlineMs ?? 60_000
  const retryMs = settings.retryMs ?? 200
  const requestTimeoutMs = settings.requestTimeoutMs ?? 2_000
  const deadline = Date.now() + deadlineMs
  let lastResponse = "no response"
  for (;;) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      throw new Error(
        `MinIO liveness probe timed out after ${deadlineMs}ms; last response: ${lastResponse}`
      )
    }
    let response: Response
    try {
      response = await fetch(`${options.endpoint}/minio/health/live`, {
        signal: AbortSignal.timeout(Math.min(requestTimeoutMs, remaining)),
      })
    } catch (error) {
      if (!endedByDeadline(error, remaining, requestTimeoutMs)) lastResponse = describeError(error)
      await sleep(Math.min(retryMs, Math.max(0, deadline - Date.now())))
      continue
    }
    lastResponse = `${response.status} ${response.statusText}`.trim()
    if (response.ok) break
    throw new Error(`MinIO liveness probe failed; last response: ${lastResponse}`)
  }
  const bucketOptions: S3StorageOptions = {
    endpoint: options.endpoint,
    bucket: options.bucket,
    region: options.region ?? "us-east-1",
    accessKeyId: options.accessKeyId,
    secretAccessKey: options.secretAccessKey,
    checksum: options.checksum ?? "content-md5",
  }
  for (;;) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      throw new Error(
        `MinIO S3 did not initialize within ${deadlineMs}ms; last response: ${lastResponse}`
      )
    }
    try {
      await sendSignedS3Request(bucketOptions, {
        method: "PUT",
        path: `/${bucketOptions.bucket}`,
        signal: AbortSignal.timeout(Math.min(requestTimeoutMs, Math.max(1, remaining))),
      })
      return
    } catch (error) {
      if (error instanceof ObjectStorageError) {
        lastResponse = `${error.status}${error.code ? ` ${error.code}` : ""}`
        if (error.status === 503 && error.code === "XMinioServerNotInitialized") {
          await sleep(Math.min(retryMs, Math.max(0, deadline - Date.now())))
          continue
        }
        throw error
      }
      if (!endedByDeadline(error, remaining, requestTimeoutMs)) throw error
      await sleep(Math.max(0, deadline - Date.now()))
    }
  }
}

export const startTestS3 = async (): Promise<TestS3> => {
  const context = process.env.PORTFOLIO_DOCKER_CONTEXT
  if (!context) throw new Error("PORTFOLIO_DOCKER_CONTEXT is required for the S3 test bucket.")
  const bucket = "portfolio-test-backups"
  const accessKeyId = `testaccess${process.pid}`
  const secretAccessKey = `testsecret${process.pid}x`
  const name = `portfolio-p3q-minio-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  let run = docker([
    "run",
    "-d",
    "--rm",
    "--name",
    name,
    "-p",
    "127.0.0.1::9000",
    "-e",
    `MINIO_ROOT_USER=${accessKeyId}`,
    "-e",
    `MINIO_ROOT_PASSWORD=${secretAccessKey}`,
    MINIO_IMAGE,
    "server",
    "/data",
    "--address",
    ":9000",
    "--console-address",
    ":9001",
  ])
  for (
    let attempt = 1;
    run.status !== 0 && run.stderr.includes("address already in use") && attempt < 5;
    attempt += 1
  ) {
    docker(["rm", "-f", name], 30_000)
    run = docker([
      "run",
      "-d",
      "--rm",
      "--name",
      name,
      "-p",
      "127.0.0.1::9000",
      "-e",
      `MINIO_ROOT_USER=${accessKeyId}`,
      "-e",
      `MINIO_ROOT_PASSWORD=${secretAccessKey}`,
      MINIO_IMAGE,
      "server",
      "/data",
      "--address",
      ":9000",
      "--console-address",
      ":9001",
    ])
  }
  if (run.status !== 0) {
    throw new Error(`MinIO startup failed: ${run.stderr}`)
  }
  const cleanup = () => {
    docker(["rm", "-f", "-v", name], 60_000)
  }
  try {
    const portResult = docker(["port", name, "9000/tcp"], 30_000)
    assert.equal(portResult.status, 0, portResult.stderr)
    const mapping = portResult.stdout.trim().split("\n")[0] ?? ""
    const port = Number(mapping.slice(mapping.lastIndexOf(":") + 1))
    assert.ok(Number.isInteger(port) && port > 0, `invalid published port: ${mapping}`)
    const endpoint = `http://127.0.0.1:${port}`
    const options = {
      endpoint,
      bucket,
      region: "us-east-1",
      accessKeyId,
      secretAccessKey,
      checksum: "content-md5" as const,
    }
    await waitForTestS3Ready(options)
    return {
      endpoint,
      bucket,
      region: "us-east-1",
      accessKeyId,
      secretAccessKey,
      containerName: name,
      cleanup,
    }
  } catch (error) {
    cleanup()
    throw error
  }
}

export const createTestBucket = async (s3: TestS3, bucket: string): Promise<TestS3> => {
  await sendSignedS3Request(
    {
      endpoint: s3.endpoint,
      bucket,
      region: s3.region,
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
      checksum: "content-md5",
    },
    { method: "PUT", path: `/${bucket}` }
  )
  return { ...s3, bucket }
}

export const listContainerVolumes = (container: string): string[] => {
  const result = docker(
    [
      "inspect",
      "--format",
      '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}',
      container,
    ],
    30_000
  )
  if (result.status !== 0) throw new Error(`docker inspect failed: ${result.stderr}`)
  return result.stdout
    .split(/\s+/)
    .map((value) => value.trim())
    .filter(Boolean)
    .sort()
}

export const listTestDockerVolumes = (): string[] => {
  const result = docker(["volume", "ls", "-q", "--format", "{{.Name}}"], 30_000)
  if (result.status !== 0) throw new Error(`docker volume ls failed: ${result.stderr}`)
  return result.stdout
    .split("\n")
    .map((value) => value.trim())
    .filter(Boolean)
    .sort()
}
