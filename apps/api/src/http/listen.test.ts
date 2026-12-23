import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import Fastify, { type FastifyInstance } from "fastify"
import { afterEach, describe, expect, it } from "vitest"

import { listenOn } from "./listen.ts"

const apps: FastifyInstance[] = []

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()))
})

describe("listenOn a TCP port", () => {
  it("listens on the configured address", async () => {
    const app = Fastify()
    apps.push(app)
    await listenOn(app, { kind: "tcp", host: "127.0.0.1", port: 0 })
    expect(app.addresses()).toMatchObject([{ address: "127.0.0.1", family: "IPv4" }])
  })
})

describe("listenOn a Unix socket", () => {
  it("uses the shared Unix socket rule with API_SOCKET_PATH", async () => {
    const directory = mkdtempSync(join(tmpdir(), "listen-api-"))
    const path = join(directory, "a.sock")
    const app = Fastify()
    apps.push(app)
    try {
      writeFileSync(path, "content")
      await expect(listenOn(app, { kind: "socket", path })).rejects.toThrow(
        "API_SOCKET_PATH is not a socket"
      )
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
