import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { request } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { CONTACT_RATE_LIMIT } from "../config.ts"
import { setupTestApp } from "../../test/test-app.ts"

const directory = mkdtempSync(join(tmpdir(), "api-socket-"))
const socketPath = join(directory, "a.sock")

const post = (forwardedFor: string): Promise<number> =>
  new Promise((resolve, reject) => {
    const outgoing = request(
      {
        socketPath,
        method: "POST",
        path: "/v1/contact-messages",
        headers: {
          "content-type": "application/json",
          "idempotency-key": randomUUID(),
          "x-forwarded-for": forwardedFor,
        },
      },
      (response) => {
        response.resume()
        response.on("end", () => resolve(response.statusCode ?? 0))
      }
    )
    outgoing.on("error", reject)
    outgoing.end(
      JSON.stringify({
        name: "Example Person",
        email: "person@example.com",
        message: "Hello, I would like to talk about a project.",
        locale: "en",
      })
    )
  })

const postTimes = async (times: number, forwardedFor: (index: number) => string) => {
  const statuses: number[] = []
  for (let index = 0; index < times; index++) statuses.push(await post(forwardedFor(index)))
  return statuses
}

describe("client address behind the Unix socket", () => {
  const listen = { kind: "socket", path: socketPath } as const
  const harness = setupTestApp({}, { contactRateLimit: CONTACT_RATE_LIMIT, listen })

  beforeAll(async () => {
    await harness.app.listen({ path: listen.path })
  })

  afterAll(() => rmSync(directory, { recursive: true, force: true }))

  it("limits each forwarded client separately", async () => {
    expect(await postTimes(6, () => "192.0.2.10")).toEqual([202, 202, 202, 202, 202, 429])
    expect(await post("192.0.2.20")).toBe(202)
  })

  it("ignores forged addresses placed before the one added by the proxy", async () => {
    expect(await postTimes(6, (index) => `198.51.100.${index}, 192.0.2.30`)).toEqual([
      202, 202, 202, 202, 202, 429,
    ])
  })
})

describe("client address from a TCP peer that is not the local proxy", () => {
  const harness = setupTestApp({}, { contactRateLimit: CONTACT_RATE_LIMIT })

  it("counts the peer and ignores X-Forwarded-For", async () => {
    const statuses: number[] = []
    for (let index = 0; index < 6; index++) {
      const response = await harness.app.inject({
        method: "POST",
        url: "/v1/contact-messages",
        remoteAddress: "203.0.113.7",
        headers: { "idempotency-key": randomUUID(), "x-forwarded-for": `198.51.100.${index}` },
        payload: {
          name: "Example Person",
          email: "person@example.com",
          message: "Hello, I would like to talk about a project.",
          locale: "en",
        },
      })
      statuses.push(response.statusCode)
    }
    expect(statuses).toEqual([202, 202, 202, 202, 202, 429])
  })
})
