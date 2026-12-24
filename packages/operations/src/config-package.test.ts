import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { readConfigPayloadFile } from "./config-package.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const makePayloadFile = (content: string): string => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-config-payload-"))
  roots.push(root)
  const path = join(root, "config-payload.json")
  writeFileSync(path, content, { mode: 0o600 })
  return path
}

describe("config payload file ownership and privacy", () => {
  it("reads a private 0600 payload owned by the expected container UID", () => {
    const payload = { version: 1, secrets: { TEST_SECRET: "synthetic" } }
    const path = makePayloadFile(JSON.stringify(payload))
    expect(readConfigPayloadFile(path)).toEqual(payload)
  })

  it("fails with a specific owner error when the file belongs to another UID", () => {
    const path = makePayloadFile(JSON.stringify({ version: 1, secrets: {} }))
    const expectedUid = (process.getuid?.() ?? 0) + 1
    expect(() => readConfigPayloadFile(path, expectedUid)).toThrow(
      new RegExp(`config payload file is not owned by the container user.*${expectedUid}`)
    )
  })

  it("fails with a specific privacy error when the payload mode is too broad", () => {
    const path = makePayloadFile(JSON.stringify({ version: 1, secrets: {} }))
    writeFileSync(path, JSON.stringify({ version: 1, secrets: {} }))
    chmodSync(path, 0o644)
    expect(() => readConfigPayloadFile(path)).toThrow(/private regular file/)
  })
})
