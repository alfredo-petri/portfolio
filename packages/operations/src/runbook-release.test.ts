import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  boundLines,
  imageOf,
  manifestOf,
  MIGRATIONS_HASH,
  releaseOf,
  type ManifestName,
} from "./testing/runbook-release.ts"

// The runbook has no format of its own for a release: what the owner confirms is the digest that the
// validator of the manifests prints. The simulated host must not accept what the real one refuses.
describe("release of the restoration runbook (Spec 004, 4.2 and 8.2)", () => {
  const validator = fileURLToPath(new URL("../../../scripts/release-manifest.mts", import.meta.url))
  let directory: string
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "portfolio-release-"))
  })
  afterEach(() => rmSync(directory, { recursive: true, force: true }))

  const verify = (manifest: string, name: "chosen" | "other") => {
    const { descriptor, intermediate } = releaseOf(name)
    const files = { manifest, descriptor, intermediate }
    const args = Object.entries(files).flatMap(([file, content]) => {
      const path = join(directory, `${file}.json`)
      writeFileSync(path, content)
      return [`--${file}`, path]
    })
    const { status, stdout } = spawnSync(process.execPath, [validator, "verify", ...args], {
      encoding: "utf8",
      timeout: 20_000,
    })
    return { status, stdout }
  }

  it("confirms the digest of the manifest that the validator prints", () => {
    for (const name of ["chosen", "other"] as const) {
      const { manifest, digest } = releaseOf(name)
      expect(verify(manifest, name)).toEqual({ status: 0, stdout: `${digest}\n` })
    }
  })

  it("compares two releases that only their images tell apart", () => {
    expect(releaseOf("other").digest).not.toBe(releaseOf("chosen").digest)
    for (const name of ["chosen", "other"] as const) {
      expect(releaseOf(name).manifest).toContain(`"migrationsHash": "${MIGRATIONS_HASH}"`)
    }
    expect(imageOf("other", "api")).not.toBe(imageOf("chosen", "api"))
    expect(boundLines()).toContain(`\napi ${imageOf("chosen", "api")}\n`)
  })

  it("has no wrong manifest that the validator would seal", () => {
    const wrong: ManifestName[] = [
      ...(["not sealed", "of staging", "without migrations"] as const),
      ...(["without api", "tag of api", "without operations", "tag of operations"] as const),
    ]
    for (const name of wrong) {
      expect([name, verify(manifestOf(name).manifest, "chosen").status]).toEqual([name, 1])
    }
  })
})
