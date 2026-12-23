import { existsSync, lstatSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { setupTestDatabase } from "@portfolio/db/testing/vitest"

import {
  ORGANIZATION_ID,
  SERVICE_VERSION,
  call,
  isReady,
  setupApiProcesses,
  submitMessage,
  waitFor,
} from "./api-process.ts"

describe("API process on a Unix socket in production (T07, T27)", () => {
  const directory = mkdtempSync(join(tmpdir(), "api-process-"))
  const socketPath = join(directory, "a.sock")
  const database = setupTestDatabase()
  const processes = setupApiProcesses(database)

  beforeAll(async () => {
    await database.createOrganization(ORGANIZATION_ID)
  })

  afterAll(() => rmSync(directory, { recursive: true, force: true }))

  it("serves the proxied client on a 0660 socket and removes it on SIGTERM", async () => {
    const api = processes.launchOnSocket(socketPath)
    await waitFor(() => isReady(api.address))

    expect(lstatSync(socketPath).mode & 0o777).toBe(0o660)
    expect(await call(api.address, "/health/live")).toEqual({
      status: 200,
      body: { status: "ok", version: SERVICE_VERSION },
    })
    const headers = { "x-forwarded-for": "192.0.2.10" }
    expect((await submitMessage(api.address, "Socket Person", headers)).status).toBe(202)
    const counted = await database.pool.query("select hits from app.contact_rate_limit")
    expect(counted.rows).toEqual([{ hits: 1 }])

    api.signal("SIGTERM")
    expect(await api.exited).toEqual({ code: 0, signal: null })
    expect(existsSync(socketPath)).toBe(false)
  })

  it("starts again after a kill, but never takes the socket of a running process", async () => {
    const killed = processes.launchOnSocket(socketPath)
    await waitFor(() => isReady(killed.address))
    killed.signal("SIGKILL")
    await killed.exited
    expect(lstatSync(socketPath).isSocket()).toBe(true)

    const restarted = processes.launchOnSocket(socketPath)
    await waitFor(() => isReady(restarted.address))

    const second = processes.launchOnSocket(socketPath)
    expect(await second.exited).toEqual({ code: 1, signal: null })
    expect(second.stderr()).toContain("API_SOCKET_PATH is in use by another process")
    expect(await isReady(restarted.address)).toBe(true)
  })
})
