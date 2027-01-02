import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { fsDurability } from "./durability.ts"
import { createLocalErasureDestination } from "./erasure-destination.ts"
import { pathExists } from "./path-exists.ts"
import { appendPrivateLine } from "./private-files.ts"
import { listRejectedBatches } from "./rejected-batches.ts"
import { createSealedState } from "./restoration-state.ts"

// Each one decided by an absence. A link to itself is there, and the system does not say what it is,
// also for root, whom no permission stops.
describe("a path that cannot be examined (Spec 004, 8.1 and 8.2)", () => {
  let root: string
  const loop = (...path: string[]): string => {
    const link = join(root, ...path)
    mkdirSync(join(link, ".."), { recursive: true })
    symlinkSync(link, link)
    return link
  }
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "portfolio-path-exists-"))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it("is not absent", () => {
    expect(pathExists(root)).toBe(true)
    expect(pathExists(join(root, "missing"))).toBe(false)
    expect(() => pathExists(loop("link"))).toThrow("ELOOP")
  })

  it.each([
    ["the batches of a directory", () => createLocalErasureDestination(loop("hold")).list!()],
    ["the batches set aside", () => listRejectedBatches(join(loop("rejected", "hold"), "../.."))],
    [
      "the state of the restoration",
      () => {
        loop("state.json")
        return createSealedState(root, "identity").read("state.json", null as never)
      },
    ],
    [
      "the audit that a new line continues",
      () => {
        loop("audit.jsonl")
        appendPrivateLine(root, "audit.jsonl", {}, fsDurability)
      },
    ],
  ])("stops the reading of %s", async (_, read) => {
    await expect((async () => read())()).rejects.toThrow("ELOOP")
  })
})
