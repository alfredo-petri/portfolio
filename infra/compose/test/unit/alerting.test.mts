import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer as createHttpServer } from "node:http"
import { createServer as createNetServer } from "node:net"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, it } from "node:test"

import { ALERT_RULES } from "../../../alerting/rules.mjs"

const ALERTS_SCRIPT = resolve(import.meta.dirname, "../../../alerting/alerts.mjs")
const HEARTBEAT_SCRIPT = resolve(import.meta.dirname, "../../../alerting/heartbeat.mjs")

const must = <T,>(value: T | undefined | null, message = "missing item"): T => {
  if (value === undefined || value === null) throw new Error(message)
  return value
}

type SpawnResult = { status: number | null; stdout: string; stderr: string }

const run = (script: string, env: Record<string, string | undefined>): Promise<SpawnResult> =>
  new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [script], {
      env: { PATH: process.env.PATH, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()))
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()))
    child.on("error", reject)
    child.on("close", (status) => resolveRun({ status, stdout, stderr }))
  })

type SmtpSink = {
  port: number
  connections: () => number
  messages: { from: string; to: string; data: string; auth: string[] }[]
  close: () => Promise<void>
}

const startSmtpSink = (options: { rejectAuth?: boolean } = {}): Promise<SmtpSink> =>
  new Promise((resolveSink, reject) => {
    const messages: SmtpSink["messages"] = []
    let connections = 0
    const server = createNetServer((socket) => {
      socket.on("error", () => undefined)
      connections += 1
      let buffer = ""
      let inData = false
      let data = ""
      const auth: string[] = []
      let current = { from: "", to: "" }
      socket.write("220 local.test ESMTP\r\n")
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8")
        for (;;) {
          if (inData) {
            const end = buffer.indexOf("\r\n.\r\n")
            if (end < 0) break
            data += buffer.slice(0, end)
            buffer = buffer.slice(end + 5)
            inData = false
            messages.push({ ...current, data, auth: [...auth] })
            data = ""
            socket.write("250 queued\r\n")
            continue
          }
          const index = buffer.indexOf("\r\n")
          if (index < 0) break
          const line = buffer.slice(0, index)
          buffer = buffer.slice(index + 2)
          if (line.startsWith("EHLO") || line.startsWith("HELO")) {
            socket.write("250-local.test\r\n250 AUTH PLAIN LOGIN\r\n")
          } else if (line.startsWith("AUTH PLAIN ")) {
            const token = line.slice("AUTH PLAIN ".length)
            auth.push(token)
            if (options.rejectAuth) socket.write("535 authentication rejected\r\n")
            else socket.write("235 authenticated\r\n")
          } else if (line.startsWith("MAIL FROM:")) {
            current = { from: line.slice("MAIL FROM:".length).replace(/[<>]/g, ""), to: "" }
            socket.write("250 ok\r\n")
          } else if (line.startsWith("RCPT TO:")) {
            current.to = line.slice("RCPT TO:".length).replace(/[<>]/g, "")
            socket.write("250 ok\r\n")
          } else if (line === "DATA") {
            inData = true
            socket.write("354 end with .\r\n")
          } else if (line === "QUIT") {
            socket.write("221 bye\r\n")
            socket.end()
          } else {
            socket.write("250 ok\r\n")
          }
        }
      })
    })
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      assert.ok(address && typeof address === "object")
      resolveSink({
        port: address.port,
        connections: () => connections,
        messages,
        close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
      })
    })
  })

const alertsEnv = (port: number): Record<string, string> => ({
  ALERTS_RECIPIENT: "owner@example.test",
  ALERTS_SMTP_HOST: "127.0.0.1",
  ALERTS_SMTP_PORT: String(port),
  ALERTS_SMTP_TLS: "none",
  ALERTS_SMTP_FROM: "portfolio@example.test",
  ALERTS_CODES: "availability,backup-failed,rum-limits",
})

describe("alert configuration validation (D-036, T18)", () => {
  it("fails first: refuses a configuration without recipient before connecting to SMTP", async () => {
    const sink = await startSmtpSink()
    try {
      const env = alertsEnv(sink.port)
      delete env.ALERTS_RECIPIENT
      const result = await run(ALERTS_SCRIPT, env)
      assert.equal(result.status, 1)
      assert.match(result.stderr, /ALERTS_RECIPIENT|recipient/i)
      assert.equal(sink.connections(), 0, "nothing may connect to SMTP without a recipient")
      assert.equal(sink.messages.length, 0)
    } finally {
      await sink.close()
    }
  })
})

describe("alert rules catalog (Spec 004, 10.1, T18)", () => {
  it("defines every required alert category without a fixed address", () => {
    const codes = new Set(ALERT_RULES.map((rule) => rule.code))
    assert.equal(codes.size, ALERT_RULES.length, "codes must be unique")
    const text = ALERT_RULES.map(
      (rule) => `${rule.code} ${rule.signal} ${rule.summary} ${rule.condition}`
    ).join("\n")
    for (const category of [
      /availability/i,
      /5xx/i,
      /latency/i,
      /queue/i,
      /backup/i,
      /disk/i,
      /cpu/i,
      /ram|memory/i,
      /restart/i,
      /certificate/i,
      /rum/i,
    ]) {
      assert.match(text, category, `alert catalog must cover ${category}`)
    }
    assert.match(text, /stack-degraded|production stack/i)
    assert.match(text, /erasure/i)
    assert.ok(codes.has("availability"))
    const rulesSource = readFileSync(
      resolve(import.meta.dirname, "../../../alerting/rules.mjs"),
      "utf8"
    )
    assert.doesNotMatch(rulesSource, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/)
  })
})

describe("alert email delivery and SMTP configuration (D-036, T18)", () => {
  it("delivers configured alert codes to the configured recipient through a real SMTP dialogue", async () => {
    const sink = await startSmtpSink()
    try {
      const result = await run(ALERTS_SCRIPT, {
        ...alertsEnv(sink.port),
        ALERTS_SMTP_USERNAME: "synthetic-user",
        ALERTS_SMTP_PASSWORD: "synthetic-password-sentinel",
      })
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, /alert delivered: codes=availability,backup-failed,rum-limits/)
      assert.equal(sink.messages.length, 1)
      const message = must(sink.messages[0])
      assert.equal(message.from, "portfolio@example.test")
      assert.equal(message.to, "owner@example.test")
      assert.match(
        message.data,
        /Subject: \[portfolio\] \[critical\] availability,backup-failed,rum-limits/
      )
      for (const code of ["availability", "backup-failed", "rum-limits"]) {
        assert.match(message.data, new RegExp(`code: ${code}`))
      }
      assert.ok(message.auth.length > 0, "AUTH PLAIN must be used when credentials are configured")
      assert.equal(
        Buffer.from(must(message.auth[0]), "base64").toString("utf8"),
        "\u0000synthetic-user\u0000synthetic-password-sentinel"
      )
      assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /synthetic-password-sentinel/)
    } finally {
      await sink.close()
    }
  })

  it("validates every SMTP field and alert code before connecting", async () => {
    const sink = await startSmtpSink()
    try {
      const base = alertsEnv(sink.port)
      const cases: Array<[Record<string, string>, RegExp]> = [
        [{ ...base, ALERTS_SMTP_HOST: "" }, /ALERTS_SMTP_HOST/],
        [{ ...base, ALERTS_SMTP_PORT: "70000" }, /ALERTS_SMTP_PORT/],
        [{ ...base, ALERTS_SMTP_TLS: "ssl" }, /ALERTS_SMTP_TLS/],
        [{ ...base, ALERTS_SMTP_FROM: "not-an-email" }, /ALERTS_SMTP_FROM/],
        [{ ...base, ALERTS_RECIPIENT: "a@b.test\r\nBcc:evil@example.test" }, /ALERTS_RECIPIENT/],
        [{ ...base, ALERTS_SMTP_USERNAME: "user" }, /USERNAME and ALERTS_SMTP_PASSWORD/],
        [{ ...base, ALERTS_SMTP_PASSWORD: "only-password" }, /USERNAME and ALERTS_SMTP_PASSWORD/],
        [{ ...base, ALERTS_CODES: "unknown-code" }, /ALERTS_CODES/],
      ]
      for (const [env, message] of cases) {
        const result = await run(ALERTS_SCRIPT, env)
        assert.equal(result.status, 1, `expected failure for ${Object.keys(env).join(",")}`)
        assert.match(result.stderr, message)
      }
      assert.equal(sink.connections(), 0, "invalid configuration must not open SMTP connections")
    } finally {
      await sink.close()
    }
  })

  it("rejects SMTP authentication without leaking the password in the error", async () => {
    const sink = await startSmtpSink({ rejectAuth: true })
    try {
      const result = await run(ALERTS_SCRIPT, {
        ...alertsEnv(sink.port),
        ALERTS_SMTP_USERNAME: "synthetic-user",
        ALERTS_SMTP_PASSWORD: "synthetic-password-sentinel",
      })
      assert.equal(result.status, 1)
      assert.match(result.stderr, /SMTP authentication rejected/)
      assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /synthetic-password-sentinel/)
      assert.equal(sink.messages.length, 0)
    } finally {
      await sink.close()
    }
  })
})

describe("external heartbeat job (D-037, T18)", () => {
  const startHttpSink = (
    status = 200
  ): Promise<{
    port: number
    requests: { method: string; url: string; headers: Record<string, string> }[]
    close: () => Promise<void>
  }> =>
    new Promise((resolveSink, reject) => {
      const requests: { method: string; url: string; headers: Record<string, string> }[] = []
      const server = createHttpServer((request, response) => {
        requests.push({
          method: request.method ?? "",
          url: request.url ?? "",
          headers: Object.fromEntries(
            Object.entries(request.headers).map(([key, value]) => [key, String(value)])
          ),
        })
        response.writeHead(status)
        response.end("ok")
      })
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        assert.ok(address && typeof address === "object")
        resolveSink({
          port: address.port,
          requests,
          close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
        })
      })
    })

  const startTcpSink = (): Promise<{ port: number; close: () => Promise<void> }> =>
    new Promise((resolveSink, reject) => {
      const sockets = new Set<import("node:net").Socket>()
      const server = createNetServer((socket) => {
        socket.on("error", () => undefined)
        sockets.add(socket)
        socket.on("close", () => sockets.delete(socket))
      })
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        assert.ok(address && typeof address === "object")
        resolveSink({
          port: address.port,
          close: () => {
            for (const socket of sockets) socket.destroy()
            return new Promise<void>((resolveClose) => server.close(() => resolveClose()))
          },
        })
      })
    })

  it("validates the provider URL as a secret and never echoes it", async () => {
    const secretUrl = "https://heartbeat.example.test/ping/secret-token-sentinel"
    const missing = await run(HEARTBEAT_SCRIPT, {
      HEARTBEAT_URL: "",
      DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/portfolio",
    })
    assert.equal(missing.status, 1)
    assert.match(missing.stderr, /HEARTBEAT_URL is required/)
    const insecure = await run(HEARTBEAT_SCRIPT, {
      HEARTBEAT_URL: secretUrl.replace("https:", "http:"),
      DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/portfolio",
    })
    assert.equal(insecure.status, 1)
    assert.match(insecure.stderr, /HEARTBEAT_URL must use HTTPS unless it targets loopback/)
    assert.doesNotMatch(`${insecure.stdout}\n${insecure.stderr}`, /secret-token-sentinel/)
    const bad = await run(HEARTBEAT_SCRIPT, {
      HEARTBEAT_URL: "not a url secret-token-sentinel",
      DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/portfolio",
    })
    assert.equal(bad.status, 1)
    assert.doesNotMatch(`${bad.stdout}\n${bad.stderr}`, /secret-token-sentinel/)
    const invalidProvider = await run(HEARTBEAT_SCRIPT, {
      HEARTBEAT_PROVIDER: "Bad Provider",
      HEARTBEAT_URL: secretUrl,
      DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/portfolio",
    })
    assert.equal(invalidProvider.status, 1)
    assert.doesNotMatch(
      `${invalidProvider.stdout}\n${invalidProvider.stderr}`,
      /secret-token-sentinel/
    )
  })

  it("does not ping when the PostgreSQL condition is unreachable", async () => {
    const http = await startHttpSink()
    // Reserve a port and close it so the PostgreSQL TCP condition cannot be met.
    const closed = await startTcpSink()
    const closedPort = closed.port
    await closed.close()
    try {
      const secret = "secret-token-sentinel"
      const result = await run(HEARTBEAT_SCRIPT, {
        HEARTBEAT_PROVIDER: "healthchecks",
        HEARTBEAT_URL: `http://127.0.0.1:${http.port}/ping/${secret}`,
        DATABASE_URL: `postgres://user:database-password-sentinel@127.0.0.1:${closedPort}/portfolio`,
      })
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, /heartbeat skipped: database unreachable/)
      assert.equal(http.requests.length, 0)
      assert.doesNotMatch(
        `${result.stdout}\n${result.stderr}`,
        new RegExp(`${secret}|database-password-sentinel`)
      )
      assert.doesNotMatch(http.requests.map((request) => request.url).join(" "), new RegExp(secret))
    } finally {
      await http.close()
    }
  })

  it("pings the test endpoint only when the condition holds and never leaks the URL", async () => {
    const http = await startHttpSink()
    const database = await startTcpSink()
    try {
      const secret = "secret-token-sentinel"
      const url = `http://127.0.0.1:${http.port}/ping/${secret}`
      const result = await run(HEARTBEAT_SCRIPT, {
        HEARTBEAT_PROVIDER: "healthchecks",
        HEARTBEAT_URL: url,
        DATABASE_URL: `postgres://user:database-password-sentinel@127.0.0.1:${database.port}/portfolio`,
      })
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, /heartbeat ping sent: provider=healthchecks/)
      assert.equal(http.requests.length, 1)
      const request = must(http.requests[0])
      assert.equal(request.method, "GET")
      assert.equal(request.url, `/ping/${secret}`)
      assert.doesNotMatch(
        `${result.stdout}\n${result.stderr}`,
        new RegExp(`${secret}|database-password-sentinel`)
      )
    } finally {
      await http.close()
      await database.close()
    }
  })

  it("fails safely when the heartbeat provider rejects the ping without exposing the URL", async () => {
    const http = await startHttpSink(503)
    const database = await startTcpSink()
    try {
      const secret = "secret-token-sentinel"
      const result = await run(HEARTBEAT_SCRIPT, {
        HEARTBEAT_URL: `http://127.0.0.1:${http.port}/ping/${secret}`,
        DATABASE_URL: `postgres://user:database-password-sentinel@127.0.0.1:${database.port}/portfolio`,
      })
      assert.equal(result.status, 1)
      assert.match(result.stderr, /heartbeat rejected \(status 503\)/)
      assert.doesNotMatch(
        `${result.stdout}\n${result.stderr}`,
        new RegExp(`${secret}|database-password-sentinel`)
      )
    } finally {
      await http.close()
      await database.close()
    }
  })
})
describe("host env examples for alerts, heartbeat and SigNoz (P3s)", () => {
  it("documents every required variable without a fixed recipient or real secret", () => {
    const alerts = readFileSync(
      resolve(import.meta.dirname, "../../../env/alerts.env.example"),
      "utf8"
    )
    for (const name of [
      "ALERTS_RECIPIENT",
      "ALERTS_SMTP_HOST",
      "ALERTS_SMTP_PORT",
      "ALERTS_SMTP_TLS",
      "ALERTS_SMTP_FROM",
      "ALERTS_SMTP_USERNAME",
      "ALERTS_SMTP_PASSWORD",
      "ALERTS_SMTP_TIMEOUT_MS",
      "ALERTS_SUBJECT_PREFIX",
      "ALERTS_CODES",
    ]) {
      assert.match(alerts, new RegExp(`^${name}=`, "m"), `alerts.env.example must document ${name}`)
    }
    assert.match(alerts, /ALERTS_RECIPIENT=owner@example\.test/)
    const heartbeat = readFileSync(
      resolve(import.meta.dirname, "../../../env/heartbeat.env.example"),
      "utf8"
    )
    for (const name of [
      "HEARTBEAT_PROVIDER",
      "HEARTBEAT_URL",
      "HEARTBEAT_INTERVAL_SECONDS",
      "DATABASE_URL",
    ]) {
      assert.match(
        heartbeat,
        new RegExp(`^${name}=`, "m"),
        `heartbeat.env.example must document ${name}`
      )
    }
    assert.match(heartbeat, /HEARTBEAT_URL=https:\/\/heartbeat\.example\.test\//)
    const signoz = readFileSync(
      resolve(import.meta.dirname, "../../../env/signoz.env.example"),
      "utf8"
    )
    for (const name of [
      "SIGNOZ_METADATA_USER",
      "SIGNOZ_METADATA_PASSWORD",
      "SIGNOZ_METADATA_DB",
      "SIGNOZ_CLICKHOUSE_USER",
      "SIGNOZ_CLICKHOUSE_PASSWORD",
      "SIGNOZ_CLICKHOUSE_DB",
      "SIGNOZ_RETENTION_TRACES_DAYS",
      "SIGNOZ_RETENTION_METRICS_DAYS",
      "SIGNOZ_RETENTION_LOGS_DAYS",
    ]) {
      assert.match(signoz, new RegExp(`^${name}=`, "m"), `signoz.env.example must document ${name}`)
    }
  })
})
