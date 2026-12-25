import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"

import { runReleaseCleanup } from "./release-cleanup.mts"

describe("release image cleanup lifecycle", () => {
  it("cleans the registry and sandbox and restores the descriptor after an injected failure", async () => {
    const root = mkdtempSync(join(tmpdir(), "portfolio-cleanup-"))
    try {
      const sandbox = join(root, "sandbox")
      const descriptorPath = join(root, "release-descriptor.json")
      const events: string[] = []
      await assert.rejects(
        runReleaseCleanup([
          {
            name: "write image state",
            run: () => {
              events.push("state")
              throw new Error("injected failure after the first image")
            },
          },
          {
            name: "cleanup containers",
            run: () => events.push("containers"),
          },
          {
            name: "stop registry",
            run: () => events.push("registry"),
          },
          {
            name: "remove sandbox",
            run: () => {
              rmSync(sandbox, { recursive: true, force: true })
              events.push("sandbox")
            },
          },
          {
            name: "restore descriptor",
            run: () => {
              writeFileSync(descriptorPath, "original descriptor\n")
              events.push("descriptor")
            },
          },
        ]),
        /injected failure after the first image/
      )
      assert.deepEqual(events, ["state", "containers", "registry", "sandbox", "descriptor"])
      assert.equal(existsSync(sandbox), false)
      assert.equal(readFileSync(descriptorPath, "utf8"), "original descriptor\n")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
