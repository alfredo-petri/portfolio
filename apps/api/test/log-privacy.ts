import type { FastifyInstance } from "fastify"

import type { DestinationStream } from "@portfolio/telemetry"

const PRIVATE_FIELDS = ["name", "email", "message", "password"]
const PRIVATE_HEADERS = ["cookie", "authorization", "x-forwarded-for"]
// Shorter values, such as those of the validation tests, also occur in ordinary words.
const MIN_LENGTH = 6

// The part of "session=value; Path=/" and of "Bearer value" that is secret.
const secretsOf = (header: string): string[] =>
  header.split(/;\s*/).map((part) => part.replace(/^(?:Bearer |[^=]*=)/, ""))

// Collects what each request carries and looks for it in the log lines of the suite.
export const createLogAudit = (forward?: DestinationStream) => {
  const lines: string[] = []
  const secrets = new Set<string>()
  let requests = 0

  const collect = (values: unknown[]) => {
    for (const value of values) {
      if (typeof value === "string" && value.length >= MIN_LENGTH) secrets.add(value)
    }
  }

  return {
    destination: {
      write: (line: string) => {
        lines.push(line)
        forward?.write(line)
      },
    } satisfies DestinationStream,
    watch: (app: FastifyInstance) => {
      app.addHook("onRequest", async (request) => {
        requests++
        collect([request.ip, request.url.split("?")[1]])
        for (const name of PRIVATE_HEADERS) {
          collect([request.headers[name]].flat().flatMap((value) => secretsOf(value ?? "")))
        }
      })
      app.addHook("preValidation", async (request) => {
        const body = request.body
        if (typeof body !== "object" || body === null) return
        collect(PRIVATE_FIELDS.map((field) => (body as Record<string, unknown>)[field]))
      })
      app.addHook("onSend", async (_request, reply) => {
        const cookies = [reply.getHeader("set-cookie")].flat()
        collect(cookies.map((cookie) => secretsOf(String(cookie ?? ""))[0]))
      })
    },
    assertPrivate: () => {
      const text = lines.join("\n")
      const leaked =
        /"remote(?:Address|Port)"/.test(text) ||
        [...secrets].some((secret) => text.includes(JSON.stringify(secret).slice(1, -1)))
      if (leaked) throw new Error("The captured logs contain private data")
      if (requests > 0 && lines.length === 0) throw new Error("The requests left no log line")
    },
  }
}
