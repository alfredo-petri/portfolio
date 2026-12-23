import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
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
  const dir = mkdtempSync(join(tmpdir(), "portfolio-sanitizer-review-"))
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
    ...options,
  })
  sanitizers.push(sanitizer)
  return { dir, sanitizer }
}

const readAuditAll = (dir: string): Array<Record<string, unknown>> =>
  readdirSync(dir)
    .filter((name) => name.startsWith("audit.jsonl"))
    .flatMap((name) =>
      readFileSync(join(dir, name), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    )

const auditTotal = (entries: readonly Record<string, unknown>[]): number =>
  entries.reduce((sum, entry) => {
    if (typeof entry.count === "number") return sum + entry.count
    if (entry.outcome && typeof entry.outcome === "object") {
      return (
        sum +
        Object.values(entry.outcome as Record<string, number>).reduce(
          (inner, value) => inner + value,
          0
        )
      )
    }
    return sum + 1
  }, 0)

const allText = (dir: string): string =>
  readdirSync(dir)
    .filter((name) => name.startsWith("error.log") || name.startsWith("audit.jsonl"))
    .map((name) => readFileSync(join(dir, name), "utf8"))
    .join("\n")

afterEach(async () => {
  for (const sanitizer of sanitizers.splice(0)) await sanitizer.stop()
  for (const place of places.splice(0)) rmSync(place, { recursive: true, force: true })
})

const raw = (message: string) =>
  `<131>Dec 23 14:00:00 host portfolio: 2026/12/23 14:00:00 [error] 1#0: *1 ${message}`

describe("sanitizer review blocks B2/B3", () => {
  it("B2: pathological backslashes and a cut quote in 2,048 bytes finish fast and never leak", async () => {
    const { dir, sanitizer } = await start({ flushIntervalMs: 50 })
    const sentinel = "PATHOLOGICAL_SENTINEL"
    const payload = Buffer.from(
      raw(
        `, request: "GET /?email=${sentinel}@example.com,${sentinel}_NAME HTTP/1.1` +
          "\\".repeat(2048)
      ),
      "utf8"
    )
    const started = Date.now()
    sendUnixDatagramBytes(sanitizer.socketPath, payload)
    await waitFor(
      () => {
        if (!existsSync(sanitizer.outputPath)) return undefined
        return readFileSync(sanitizer.outputPath, "utf8").includes("error") ? true : undefined
      },
      { timeoutMs: 100, message: "B2 pathological processed under 100 ms" }
    )
    assert.ok(Date.now() - started < 2_000)
    assert.equal(allText(dir).includes(sentinel), false)
  })

  it("B2: raw quotes and commas in request/referrer/host/upstream never persist e-mail, name or sentinel", async () => {
    const { dir, sanitizer } = await start({ flushIntervalMs: 50 })
    const sentinels = [
      "QUERY_EMAIL@example.com",
      "QUERY_NAME",
      "REF_EMAIL@example.com",
      "REF_NAME",
      "HOST_NAME",
      "UPSTREAM_SENTINEL",
      "RAW_QUOTE_SENTINEL",
    ]
    const messages = [
      raw(
        `upstream prematurely closed connection while reading response header from upstream, client: 203.0.113.9, request: "GET /?q="a,b@example.com,QUERY_NAME" HTTP/1.1", ` +
          `referrer: "https://ref@example.com,REF_NAME", host: "HOST_NAME", upstream: "UPSTREAM_SENTINEL"`
      ),
      raw(
        'upstream prematurely closed connection while reading response header from upstream, client: 203.0.113.9, request: "GET /?q=a,QUERY_EMAIL@example.com,QUERY_NAME HTTP/1.1", ' +
          'referrer: "https://ref@example.com,REF_NAME", host: "HOST_NAME", upstream: "UPSTREAM_SENTINEL"'
      ),
      raw(
        'upstream prematurely closed connection while reading response header from upstream, client: 203.0.113.9, request: "GET /?q=RAW_QUOTE_SENTINEL\\" HTTP/1.1", ' +
          'referrer: "https://ref@example.com,REF_NAME", host: "HOST_NAME", upstream: "UPSTREAM_SENTINEL"'
      ),
      raw(
        'open() "/var/www/secret?q=' +
          "a,b@example.com,QUERY_NAME,RAW_QUOTE_SENTINEL".repeat(128) +
          '" failed (2: No such file or directory)'
      ),
      raw(
        "client intended to send too large body: 123456 bytes" +
          ' , request: "' +
          '\\"'.repeat(1024)
      ),
    ]
    for (const message of messages) sendUnixDatagram(sanitizer.socketPath, message)
    await waitFor(
      () => {
        const entries = readAuditAll(dir)
        return auditTotal(entries) >= messages.length ? entries : undefined
      },
      { timeoutMs: 2_000, message: "B2 audit entries" }
    )
    const combined = allText(dir)
    for (const sentinel of sentinels) {
      assert.equal(
        combined.includes(sentinel),
        false,
        `${sentinel} leaked: ${combined.slice(0, 300)}`
      )
    }
    for (const forbidden of ["@example.com", "REF_NAME", "HOST_NAME", "UPSTREAM_SENTINEL"]) {
      assert.equal(combined.includes(forbidden), false, `${forbidden} leaked`)
    }
    const output = readFileSync(sanitizer.outputPath, "utf8")
    assert.match(output, /upstream prematurely closed connection/)
    assert.match(output, /client intended to send too large body number=123456/)
    assert.match(output, /open failed number=2/)
  })

  it("B2: invalid UTF-8, NUL, newlines and random fuzz are processed fast and never leak sentinels", async () => {
    const { dir, sanitizer } = await start({ flushIntervalMs: 50 })
    const sentinel = "FUZZ_SENTINEL_VALUE"
    const validPrefix = Buffer.from(
      raw(
        'upstream prematurely closed connection while reading response header from upstream, client: 203.0.113.9, request: "GET /?q='
      )
    )
    const invalidUtf8 = Buffer.concat([
      validPrefix,
      Buffer.from([0xff, 0xfe, 0x80, 0x00]),
      Buffer.from(sentinel),
    ])
    const nulInside = Buffer.concat([
      validPrefix,
      Buffer.from(sentinel),
      Buffer.from([0x00]),
      Buffer.from('" HTTP/1.1'),
    ])
    const newlineInside = Buffer.concat([
      validPrefix,
      Buffer.from(
        `${sentinel}\r\nINJECTED\r\n" HTTP/1.1, host: "${sentinel}", upstream: "${sentinel}"`
      ),
    ])
    const rawDatagrams = [invalidUtf8, nulInside, newlineInside]
    for (let index = 0; index < 40; index++) {
      rawDatagrams.push(randomBytes(256 + (index % 7) * 200))
    }
    const started = Date.now()
    for (const datagram of rawDatagrams) sendUnixDatagramBytes(sanitizer.socketPath, datagram)
    sendUnixDatagram(
      sanitizer.socketPath,
      raw(
        "upstream prematurely closed connection while reading response header from upstream, client: 203.0.113.9"
      )
    )
    await waitFor(
      () => {
        if (!existsSync(sanitizer.outputPath)) return undefined
        return readFileSync(sanitizer.outputPath, "utf8").includes("upstream prematurely closed")
          ? true
          : undefined
      },
      { timeoutMs: 1_000, message: "linear processing probe" }
    )
    assert.ok(Date.now() - started < 2_000)
    await waitFor(
      () => {
        const entries = readAuditAll(dir)
        return auditTotal(entries) >= rawDatagrams.length ? entries : undefined
      },
      { timeoutMs: 2_000, message: "fuzz audit entries" }
    )
    const combined = allText(dir)
    assert.equal(combined.includes(sentinel), false)
    assert.equal(combined.includes("INJECTED"), false)
    assert.equal(combined.includes("203.0.113.9"), false)
  })

  it("B2: SIGTERM exits cleanly, removes only its own socket and stays fast on restart", async () => {
    const { sanitizer } = await start({ flushIntervalMs: 50 })
    const first = sanitizer
    assert.equal(await first.stop(), 0)
    assert.equal(existsSync(first.socketPath), false)
    const replacement = await start({ flushIntervalMs: 50 })
    assert.equal(await replacement.sanitizer.stop(), 0)
    assert.equal(existsSync(replacement.sanitizer.socketPath), false)
  })

  it("B3: log and audit stay under the shared total cap and dropped bursts aggregate", async () => {
    const { dir, sanitizer } = await start({ maxBytes: 300, keep: 3, flushIntervalMs: 50 })
    sendUnixDatagrams(
      sanitizer.socketPath,
      Array.from({ length: 80 }, (_, index) => Buffer.from(`DROP_SENTINEL_${index}`))
    )
    await waitFor(
      () => {
        const entries = readAuditAll(dir)
        const total = auditTotal(entries)
        return total >= 80 ? total : undefined
      },
      { timeoutMs: 2_000, message: "B3 aggregated dropped audit" }
    )
    const files = readdirSync(dir).filter(
      (name) => name.startsWith("error.log") || name.startsWith("audit.jsonl")
    )
    const totalBytes = files.reduce((sum, name) => sum + statSync(join(dir, name)).size, 0)
    assert.ok(
      totalBytes <= 900,
      `total bytes ${totalBytes} exceed shared cap 900: ${files.join(", ")}`
    )
    const entries = readAuditAll(dir)
    assert.ok(entries.length <= 8, `expected aggregated audit, got ${entries.length} lines`)
    const dropped = entries.filter((entry) => entry.outcome && typeof entry.outcome === "object")
    assert.ok(dropped.length >= 1)
    assert.equal(allText(dir).includes("DROP_SENTINEL"), false)
  })

  it("only owns and deletes its own socket path, refuses a non-socket and stays active on conflict", async () => {
    const dir = tempDir()
    const blockedPath = join(dir, "blocked.sock")
    writeFileSync(blockedPath, "KEEP_FILE")
    await assert.rejects(
      startSanitizer({
        socketPath: blockedPath,
        outputPath: join(dir, "blocked.log"),
        auditPath: join(dir, "blocked.jsonl"),
      })
    )
    assert.equal(readFileSync(blockedPath, "utf8"), "KEEP_FILE")

    const ownPath = join(dir, "own.sock")
    const first = await startSanitizer({
      socketPath: ownPath,
      outputPath: join(dir, "own.log"),
      auditPath: join(dir, "own.jsonl"),
    })
    unlinkSync(ownPath)
    writeFileSync(ownPath, "REPLACEMENT")
    assert.equal(await first.stop(), 0)
    assert.equal(readFileSync(ownPath, "utf8"), "REPLACEMENT")

    const stalePath = join(dir, "stale.sock")
    const stale = await startSanitizer({
      socketPath: stalePath,
      outputPath: join(dir, "stale.log"),
      auditPath: join(dir, "stale.jsonl"),
    })
    stale.process.kill("SIGKILL")
    await new Promise<void>((resolve) => stale.process.once("exit", () => resolve()))
    assert.equal(existsSync(stalePath), true)
    const revived = await startSanitizer({
      socketPath: stalePath,
      outputPath: join(dir, "revived.log"),
      auditPath: join(dir, "revived.jsonl"),
    })
    try {
      sendUnixDatagram(stalePath, raw("no live upstreams"))
      await waitFor(
        () => {
          if (!existsSync(revived.auditPath)) return undefined
          return readFileSync(revived.auditPath, "utf8").includes("persisted") ? true : undefined
        },
        { timeoutMs: 1_000, message: "restart after SIGKILL" }
      )
    } finally {
      assert.equal(await revived.stop(), 0)
    }

    const activePath = join(dir, "live.sock")
    const active = await startSanitizer({
      socketPath: activePath,
      outputPath: join(dir, "live.log"),
      auditPath: join(dir, "live.jsonl"),
    })
    try {
      await assert.rejects(
        startSanitizer({
          socketPath: activePath,
          outputPath: join(dir, "other.log"),
          auditPath: join(dir, "other.jsonl"),
        })
      )
      sendUnixDatagram(
        activePath,
        raw(
          "upstream prematurely closed connection while reading response header from upstream, client: 203.0.113.9"
        )
      )
    } finally {
      assert.equal(await active.stop(), 0)
      rmSync(activePath, { force: true })
    }
  })
})
