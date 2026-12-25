import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { startTestS3, waitForTestS3Ready } from "./s3.ts"

const withFakeDocker = async (): Promise<{
  endpoint: string
  bucketCalls: () => number
  liveCalls: () => number
  setStatus: (next: 200 | 403 | 503, failures: number) => void
  restore: () => Promise<void>
}> => {
  const directory = mkdtempSync(join(tmpdir(), "portfolio-fake-docker-"))
  const fakeDocker = join(directory, "docker")
  writeFileSync(
    fakeDocker,
    `#!/bin/sh
case "$*" in
  *" port "*) printf '127.0.0.1:%s\\n' "$FAKE_S3_PORT" ;;
  *" run "*) exit 0 ;;
  *" rm "*) exit 0 ;;
  *) echo "unexpected docker invocation: $*" >&2; exit 1 ;;
esac
`
  )
  chmodSync(fakeDocker, 0o755)
  let bucketCalls = 0
  let liveCalls = 0
  let status: 200 | 403 | 503 = 503
  let bucketFailures = 0
  const server = http.createServer((request, response) => {
    if (request.url === "/minio/health/live") {
      liveCalls += 1
      response.writeHead(200)
      response.end()
      return
    }
    if (request.method === "PUT" && request.url === "/portfolio-test-backups") {
      bucketCalls += 1
      if (status === 503 && bucketCalls <= bucketFailures) {
        response.writeHead(503, { "content-type": "application/xml" })
        response.end("<Error><Code>XMinioServerNotInitialized</Code></Error>")
        return
      }
      if (status === 403) {
        response.writeHead(403, { "content-type": "application/xml" })
        response.end("<Error><Code>AccessDenied</Code></Error>")
        return
      }
      response.writeHead(200)
      response.end()
      return
    }
    response.writeHead(404)
    response.end()
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  const previousPath = process.env.PATH
  const previousContext = process.env.PORTFOLIO_DOCKER_CONTEXT
  const previousPort = process.env.FAKE_S3_PORT
  process.env.PATH = `${directory}:${previousPath ?? ""}`
  process.env.PORTFOLIO_DOCKER_CONTEXT = "test"
  process.env.FAKE_S3_PORT = String(port)
  return {
    endpoint: `http://127.0.0.1:${port}`,
    bucketCalls: () => bucketCalls,
    liveCalls: () => liveCalls,
    restore: async () => {
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
      if (previousContext === undefined) delete process.env.PORTFOLIO_DOCKER_CONTEXT
      else process.env.PORTFOLIO_DOCKER_CONTEXT = previousContext
      if (previousPort === undefined) delete process.env.FAKE_S3_PORT
      else process.env.FAKE_S3_PORT = previousPort
      await new Promise<void>((resolve) => server.close(() => resolve()))
      rmSync(directory, { recursive: true, force: true })
    },
    setStatus: (next: 200 | 403 | 503, failures: number) => {
      status = next
      bucketFailures = failures
    },
  }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

describe("test S3 readiness", () => {
  it("waits for MinIO bucket initialization after the liveness probe succeeds", async () => {
    const fake = await withFakeDocker()
    cleanups.push(fake.restore)
    fake.setStatus(503, 2)
    const s3 = await startTestS3()
    expect(s3.bucket).toBe("portfolio-test-backups")
    expect(s3.endpoint).toBe(fake.endpoint)
    expect(fake.liveCalls()).toBeGreaterThan(0)
    expect(fake.bucketCalls()).toBe(3)
    s3.cleanup()
  })

  it("fails immediately on an S3 error other than server initialization", async () => {
    const fake = await withFakeDocker()
    cleanups.push(fake.restore)
    fake.setStatus(403, 100)
    await expect(startTestS3()).rejects.toMatchObject({ status: 403, code: "AccessDenied" })
    expect(fake.bucketCalls()).toBe(1)
  })

  it("bounds the readiness wait and reports the last response", async () => {
    const fake = await withFakeDocker()
    cleanups.push(fake.restore)
    fake.setStatus(503, 100)
    const started = Date.now()
    await expect(
      waitForTestS3Ready(
        {
          endpoint: fake.endpoint,
          bucket: "portfolio-test-backups",
          region: "us-east-1",
          accessKeyId: "testaccess",
          secretAccessKey: "testsecret",
        },
        { deadlineMs: 250, retryMs: 20, requestTimeoutMs: 100 }
      )
    ).rejects.toThrow(/within 250ms; last response: 503 XMinioServerNotInitialized/)
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(fake.bucketCalls()).toBeGreaterThan(0)
  })

  it.each([
    ["the bucket request", "PUT", "503 XMinioServerNotInitialized"],
    ["the liveness probe", "GET", "no response"],
  ])("reports the last response when the deadline ends during %s", async (_label, hang, last) => {
    let answered = 0
    const server = http.createServer((request, response) => {
      // The first answer of the hanging request is a real one; the next never arrives.
      if (request.method === hang && (hang === "GET" || answered > 0)) return
      if (request.method === "PUT") {
        answered += 1
        response.writeHead(503, { "content-type": "application/xml" })
        response.end("<Error><Code>XMinioServerNotInitialized</Code></Error>")
        return
      }
      response.end()
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    cleanups.push(async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })
    await expect(
      waitForTestS3Ready(
        {
          endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          bucket: "portfolio-test-backups",
          accessKeyId: "testaccess",
          secretAccessKey: "testsecret",
        },
        { deadlineMs: 1_000, retryMs: 10, requestTimeoutMs: 5_000 }
      )
    ).rejects.toThrow(new RegExp(`1000ms; last response: ${last}`))
  })
})
