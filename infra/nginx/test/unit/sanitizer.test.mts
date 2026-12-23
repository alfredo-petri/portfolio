import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"

import {
  sendUnixDatagram,
  sendUnixDatagramBytes,
  sendUnixDatagrams,
  startSanitizer,
  waitFor,
  type StartedSanitizer,
} from "../helpers/sanitizer.mts"

const places: string[] = []
const sanitizers: StartedSanitizer[] = []

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "portfolio-sanitizer-"))
  places.push(dir)
  return dir
}

const start = async (
  options: {
    maxBytes?: number
    keep?: number
    maxTotalBytes?: number
    flushIntervalMs?: number
  } = {}
) => {
  const dir = tempDir()
  const sanitizer = await startSanitizer({
    socketPath: join(dir, "error.sock"),
    outputPath: join(dir, "error.log"),
    auditPath: join(dir, "audit.jsonl"),
    flushIntervalMs: 50,
    ...options,
  })
  sanitizers.push(sanitizer)
  return { dir, sanitizer }
}

const readAudit = (dir: string): Array<Record<string, unknown>> =>
  readdirSync(dir)
    .filter((name) => name.startsWith("audit.jsonl"))
    .flatMap((name) =>
      readFileSync(join(dir, name), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    )

const auditCount = (entries: readonly Record<string, unknown>[]): number =>
  entries.reduce((sum, entry) => {
    const outcome = entry.outcome
    if (outcome && typeof outcome === "object") {
      return (
        sum +
        Object.values(outcome as Record<string, number>).reduce((inner, value) => inner + value, 0)
      )
    }
    return sum + 1
  }, 0)

const text = (dir: string): string =>
  readdirSync(dir)
    .filter((name) => name.startsWith("error.log") || name.startsWith("audit.jsonl"))
    .map((name) => readFileSync(join(dir, name), "utf8"))
    .join("\n")

afterEach(async () => {
  for (const sanitizer of sanitizers.splice(0)) await sanitizer.stop()
  for (const place of places.splice(0)) rmSync(place, { recursive: true, force: true })
})

const raw = (message: string, level = "error", priority = 131) =>
  `<${priority}>Dec 23 14:00:00 host portfolio: 2026/12/23 14:00:00 [${level}] 12#0: *7 ${message}, client: 203.0.113.9, server: alfredopetri.dev.br, request: "GET /v1/fail?secret=QUERY_SENTINEL HTTP/1.1", referrer: "https://ref.example/REF_SENTINEL", cookie: "session=COOKIE_SENTINEL"`

describe("error_log sanitizer (T40, A3/DP-01)", () => {
  it("persists only closed known Nginx messages without client context or sentinels", async () => {
    const { dir, sanitizer } = await start()
    const above = raw(
      "upstream prematurely closed connection while reading response header from upstream"
    )
    const timeout = raw(
      "upstream timed out (110: Connection timed out) while reading response header from upstream"
    )
    const connect = raw(
      "connect() to unix:/run/portfolio/api/a.sock failed (2: No such file or directory) while connecting to upstream"
    )
    const critical = raw(
      "upstream sent too big header while reading response header from upstream",
      "crit",
      186
    )
    for (const message of [above, timeout, connect, critical]) {
      sendUnixDatagram(sanitizer.socketPath, message)
    }
    await waitFor(
      () => (readAudit(dir).length > 0 && auditCount(readAudit(dir)) >= 4 ? true : undefined),
      { timeoutMs: 2_000, message: "sanitized audit" }
    )
    const output = readFileSync(sanitizer.outputPath, "utf8")
    for (const forbidden of [
      "203.0.113.9",
      "QUERY_SENTINEL",
      "COOKIE_SENTINEL",
      "REF_SENTINEL",
      "alfredopetri.dev.br",
      "cookie",
      "referrer",
      "unix:/run/portfolio/api/a.sock",
      "Connection timed out",
    ]) {
      assert.equal(output.includes(forbidden), false, `${forbidden} leaked in ${output}`)
    }
    assert.match(output, /upstream prematurely closed connection/)
    assert.match(output, /upstream timed out number=110/)
    assert.match(output, /connect to upstream failed number=2/)
    assert.match(output, /upstream sent too big header/)
    assert.match(output, /\[crit\]/)
    const audit = text(dir)
    assert.match(audit, /"persisted"/)
    assert.equal(audit.includes("QUERY_SENTINEL"), false)
  })

  it("turns unknown messages into a generic category and malformed datagrams into dropped counts", async () => {
    const { dir, sanitizer } = await start()
    sendUnixDatagram(
      sanitizer.socketPath,
      raw('unknown custom message with "raw quote" and victim@example.com')
    )
    sendUnixDatagramBytes(sanitizer.socketPath, Buffer.from("NOT_SYSLOG_RAW_SENTINEL <script>"))
    sendUnixDatagramBytes(
      sanitizer.socketPath,
      Buffer.from([0x3c, 0x31, 0x33, 0x31, 0x3e, 0xff, 0xfe, 0x00])
    )
    await waitFor(() => (auditCount(readAudit(dir)) >= 3 ? true : undefined), {
      timeoutMs: 2_000,
      message: "dropped audit records",
    })
    const combined = text(dir)
    for (const forbidden of [
      "NOT_SYSLOG_RAW_SENTINEL",
      "victim@example.com",
      "raw quote",
      "unknown custom message",
    ]) {
      assert.equal(combined.includes(forbidden), false, `${forbidden} leaked`)
    }
    assert.match(readFileSync(sanitizer.outputPath, "utf8"), /nginx error category=generic/)
    const entries = readAudit(dir)
    const dropReasons = entries.flatMap((entry) =>
      entry.drop_reason && typeof entry.drop_reason === "object"
        ? Object.keys(entry.drop_reason as Record<string, number>)
        : []
    )
    assert.ok(dropReasons.includes("invalid_syslog"))
  })

  it("rotates log and audit under a shared configurable total cap and aggregates bursts", async () => {
    const { dir, sanitizer } = await start({ maxBytes: 180, keep: 3, maxTotalBytes: 1_200 })
    const messages: Buffer[] = []
    for (let index = 1; index <= 20; index++) {
      messages.push(
        Buffer.from(
          raw(
            `upstream prematurely closed connection while reading response header from upstream`,
            "error",
            131
          ).replace("Dec 23 14:00:00 host", `Dec 23 14:00:00 host`)
        )
      )
    }
    sendUnixDatagrams(sanitizer.socketPath, messages)
    await waitFor(() => (auditCount(readAudit(dir)) >= 20 ? true : undefined), {
      timeoutMs: 2_000,
      message: "rotated messages",
    })
    const files = readdirSync(dir).filter(
      (name) => name.startsWith("error.log") || name.startsWith("audit.jsonl")
    )
    const total = files.reduce((sum, name) => sum + statSync(join(dir, name)).size, 0)
    assert.ok(total <= 1_200, `total ${total} exceeds cap 1200: ${files.join(", ")}`)
    assert.ok(files.length <= 6)
    assert.ok(
      readAudit(dir).length <= 4,
      "burst audit should be aggregated, not one line per event"
    )
  })

  it("keeps running after a dropped datagram and exits on SIGTERM", async () => {
    const { sanitizer } = await start()
    sendUnixDatagramBytes(sanitizer.socketPath, Buffer.from("malformed"))
    sendUnixDatagram(sanitizer.socketPath, raw("no live upstreams"))
    await waitFor(
      () => {
        if (!existsSync(sanitizer.outputPath)) return undefined
        return readFileSync(sanitizer.outputPath, "utf8").includes("no live upstreams")
          ? true
          : undefined
      },
      { timeoutMs: 1_000, message: "still active after malformed datagram" }
    )
    assert.equal(await sanitizer.stop(), 0)
  })
})
