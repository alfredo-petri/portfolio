const at = <T,>(values: readonly T[], index: number): T => {
  const value = values.at(index)
  if (value === undefined) throw new Error(`missing item ${index}`)
  return value
}

import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"

import {
  sendUnixDatagram,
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

const start = async (options: { maxBytes?: number; keep?: number } = {}) => {
  const dir = tempDir()
  const sanitizer = await startSanitizer({
    socketPath: join(dir, "error.sock"),
    outputPath: join(dir, "error.log"),
    auditPath: join(dir, "audit.jsonl"),
    ...options,
  })
  sanitizers.push(sanitizer)
  return sanitizer
}

const readAudit = (path: string): Array<Record<string, unknown>> =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : []

afterEach(async () => {
  for (const sanitizer of sanitizers.splice(0)) await sanitizer.stop()
  for (const place of places.splice(0)) rmSync(place, { recursive: true, force: true })
})

describe("error_log sanitizer (T40, A3/DP-01)", () => {
  it("persists operational signals without client, request, URL, query, host, referrer, cookies, headers or IP", async () => {
    const sanitizer = await start()
    const raw =
      "<131>Dec 23 14:00:00 test-hostname portfolio: 2026/12/23 14:00:00 [error] 12#0: *7 upstream prematurely closed connection while reading response header from upstream, " +
      'client: 203.0.113.9, server: alfredopetri.dev.br, request: "GET /v1/fail?secret=QUERY_SENTINEL&email=secret%40example.com HTTP/1.1", ' +
      'host: "alfredopetri.dev.br", referrer: "https://ref.example/REF_SENTINEL", cookie: "session=COOKIE_SENTINEL", ' +
      'authorization: "Bearer AUTH_SENTINEL", x-forwarded-for: "XFF_SENTINEL", x-api-key: "APIKEY_SENTINEL", ' +
      'upstream: "http://192.0.2.7:8080/UPSTREAM_SENTINEL", upstream_status: 502'
    sendUnixDatagram(sanitizer.socketPath, raw)

    const output = await waitFor(
      () => {
        if (!existsSync(sanitizer.outputPath)) return undefined
        const text = readFileSync(sanitizer.outputPath, "utf8")
        return text.includes("upstream prematurely closed") ? text : undefined
      },
      { message: "sanitized message" }
    )
    for (const forbidden of [
      "test-hostname",
      "203.0.113.9",
      "127.0.0.1",
      "192.0.2.7",
      "alfredopetri.dev.br",
      "QUERY_SENTINEL",
      "secret%40example.com",
      "REF_SENTINEL",
      "COOKIE_SENTINEL",
      "AUTH_SENTINEL",
      "XFF_SENTINEL",
      "APIKEY_SENTINEL",
      "UPSTREAM_SENTINEL",
      "/v1/fail",
      "secret=",
      "cookie",
      "authorization",
      "x-api-key",
      "x-forwarded-for",
    ]) {
      assert.equal(output.includes(forbidden), false, `${forbidden} leaked in ${output}`)
    }
    assert.match(output, /upstream prematurely closed/)
    assert.match(output, /upstream_status/)
    assert.match(output, /\[error\]/)
    assert.equal(output.trim().split("\n").length, 1)

    const audit = await waitFor(
      () => {
        const entries = readAudit(sanitizer.auditPath)
        return entries.length === 1 ? entries : undefined
      },
      { message: "sanitization audit record" }
    )
    assert.equal(at(audit, 0).outcome, "persisted")
    assert.equal(at(audit, 0).severity, "err")
    assert.ok(Array.isArray(at(audit, 0).fields))
    assert.ok((at(audit, 0).fields as string[]).includes("client"))
    assert.ok((at(audit, 0).fields as string[]).includes("request"))
    const auditText = readFileSync(sanitizer.auditPath, "utf8")
    for (const sentinel of ["QUERY_SENTINEL", "COOKIE_SENTINEL", "203.0.113.9", "test-hostname"]) {
      assert.equal(auditText.includes(sentinel), false, `${sentinel} leaked into audit`)
    }
  })

  it("scrubs free-text URLs, queries and addresses outside structured fields", async () => {
    const sanitizer = await start()
    const raw =
      '<131>Dec 23 14:00:01 test-hostname portfolio: 2026/12/23 14:00:01 [error] 12#0: *8 open() "/var/www/secret?token=FREE_QUERY&cookie=FREE_COOKIE" failed (2: No such file or directory) for 198.51.100.23 and https://internal.example/path?x=FREE_URL'
    sendUnixDatagram(sanitizer.socketPath, raw)
    const output = await waitFor(
      () => {
        if (!existsSync(sanitizer.outputPath)) return undefined
        const text = readFileSync(sanitizer.outputPath, "utf8")
        return text.includes("open()") ? text : undefined
      },
      { message: "free-text sanitized message" }
    )
    for (const forbidden of [
      "FREE_QUERY",
      "FREE_COOKIE",
      "FREE_URL",
      "198.51.100.23",
      "internal.example",
      "token=",
    ]) {
      assert.equal(output.includes(forbidden), false, `${forbidden} leaked in ${output}`)
    }
  })

  it("discards malformed datagrams and records the drop in the audit without content", async () => {
    const sanitizer = await start()
    sendUnixDatagram(sanitizer.socketPath, "NOT_SYSLOG_RAW_SENTINEL <script>")
    const audit = await waitFor(
      () => {
        const entries = readAudit(sanitizer.auditPath)
        return entries.length === 1 ? entries : undefined
      },
      { message: "drop audit record" }
    )
    assert.equal(at(audit, 0).outcome, "dropped")
    assert.equal(existsSync(sanitizer.outputPath), false)
    assert.equal(
      readFileSync(sanitizer.auditPath, "utf8").includes("NOT_SYSLOG_RAW_SENTINEL"),
      false
    )
  })

  it("rotates the local destination within the configured size and file count", async () => {
    const sanitizer = await start({ maxBytes: 180, keep: 3 })
    for (let index = 1; index <= 14; index++) {
      const marker = `ROTATE_MARKER_${String(index).padStart(2, "0")}`
      sendUnixDatagram(
        sanitizer.socketPath,
        `<131>Dec 23 14:00:00 host portfolio: 2026/12/23 14:00:00 [error] 1#0: *1 test error ${marker}`
      )
    }
    await waitFor(
      () => {
        const entries = readAudit(sanitizer.auditPath)
        return entries.length === 14 ? entries : undefined
      },
      { message: "all rotated messages" }
    )
    const lastPlace = at(places, -1)
    const files = readdirSync(lastPlace)
      .filter((name) => name.startsWith("error.log"))
      .sort()
    assert.ok(files.length <= 3, `expected at most 3 files, found ${files.join(", ")}`)
    const combined = files.map((name) => readFileSync(join(lastPlace, name), "utf8")).join("\n")
    assert.match(combined, /ROTATE_MARKER_14/)
    assert.equal(combined.includes("ROTATE_MARKER_01"), false)
  })
})
