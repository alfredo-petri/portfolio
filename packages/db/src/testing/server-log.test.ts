import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { captureLogUntilMarker } from "./server-log.ts"

describe("captureLogUntilMarker", () => {
  let directory: string

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "portfolio-server-log-"))
  })

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  const capture = (source: string, marker: string, timeoutMs = 5_000) => {
    const script = join(directory, "log-source.mjs")
    writeFileSync(script, source)
    return captureLogUntilMarker(
      { command: process.execPath, args: [script] },
      { marker, timeoutMs }
    )
  }

  it("waits for the marker before returning a log that first arrived partially", async () => {
    const marker = "portfolio_log_sync_partial_complete"
    const source = `
process.stderr.write("statement: previous\\n")
setTimeout(() => {
  process.stderr.write("ERROR: final failure\\n")
  process.stderr.write(${JSON.stringify(`${marker}\n`)})
  setInterval(() => {}, 1_000)
}, 30)
`
    await expect(capture(source, marker)).resolves.toBe(
      "statement: previous\nERROR: final failure\nportfolio_log_sync_partial_complete\n"
    )
  })

  it("rejects on timeout without echoing the captured lines", async () => {
    const source = `
process.stderr.write("synthetic sensitive line\\n")
setInterval(() => {}, 1_000)
`
    const error = await capture(source, "absent_marker", 150).then(
      () => undefined,
      (reason: unknown) => reason
    )

    expect(error).toBeInstanceOf(Error)
    const message = error instanceof Error ? error.message : String(error)
    expect(message).toBe("Timed out after 150 ms waiting for the server log marker.")
    expect(message).not.toContain("synthetic sensitive line")
  })

  it("rejects when the reader fails before the marker without echoing its output", async () => {
    const source = `
process.stderr.write("synthetic reader failure with token\\n")
process.exitCode = 7
`
    const error = await capture(source, "absent_marker").then(
      () => undefined,
      (reason: unknown) => reason
    )

    expect(error).toBeInstanceOf(Error)
    const message = error instanceof Error ? error.message : String(error)
    expect(message).toBe("The server log reader exited before the marker (code 7, signal none).")
    expect(message).not.toContain("synthetic reader failure with token")
  })

  it("rejects with a safe diagnostic when the reader command cannot start", async () => {
    await expect(
      captureLogUntilMarker(
        { command: join(directory, "missing-log-reader"), args: [] },
        { marker: "absent_marker", timeoutMs: 100 }
      )
    ).rejects.toThrow("Could not read the server log (ENOENT).")
  })
})
