import Fastify, { type FastifyInstance } from "fastify"
import { describe, expect, it } from "vitest"

import { createLogAudit } from "./log-privacy.ts"

const request = {
  method: "POST",
  url: "/people?token=synthetic-query",
  remoteAddress: "203.0.113.7",
  headers: {
    cookie: "session=synthetic-cookie",
    authorization: "Bearer synthetic-token",
    "x-forwarded-for": "198.51.100.9",
  },
  payload: { name: "Zelda Unique", email: "zelda@example.com", message: 'A "quoted"\nmessage' },
} as const

const auditedRequest = async (log: (audit: ReturnType<typeof createLogAudit>) => void) => {
  const audit = createLogAudit()
  const app: FastifyInstance = Fastify()
  app.post("/people", async (_request, reply) => {
    log(audit)
    return reply.header("set-cookie", "session=issued-cookie; Path=/").send({})
  })
  audit.watch(app)
  await app.inject(request)
  return audit
}

describe("log audit of the API suites (CA19, P2-OP-08)", () => {
  it.each([
    request.payload.name,
    request.payload.email,
    request.payload.message,
    request.remoteAddress,
    "token=synthetic-query",
    "synthetic-cookie",
    "synthetic-token",
    "198.51.100.9",
    "issued-cookie",
  ])("finds %j in a captured line", async (leaked) => {
    const audit = await auditedRequest(({ destination }) =>
      destination.write(JSON.stringify({ event: "http.request", detail: `got ${leaked}` }))
    )
    expect(() => audit.assertPrivate()).toThrow("private data")
  })

  it.each(["remoteAddress", "remotePort"])("finds the field %s", async (field) => {
    const audit = await auditedRequest(({ destination }) =>
      destination.write(JSON.stringify({ [field]: "x" }))
    )
    expect(() => audit.assertPrivate()).toThrow("private data")
  })

  it("accepts clean lines and refuses requests that logged nothing", async () => {
    const clean = await auditedRequest(({ destination }) =>
      destination.write(JSON.stringify({ event: "http.request", status_code: 200 }))
    )
    expect(() => clean.assertPrivate()).not.toThrow()
    const silent = await auditedRequest(() => {})
    expect(() => silent.assertPrivate()).toThrow("no log line")
  })
})
