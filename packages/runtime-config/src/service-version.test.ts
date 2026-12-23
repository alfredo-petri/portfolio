import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { afterAll, describe, expect, it } from "vitest"

import { manifestVersionReader, resolveServiceVersion } from "./service-version.ts"

describe("resolveServiceVersion", () => {
  const directory = mkdtempSync(join(tmpdir(), "runtime-config-"))
  const manifest = pathToFileURL(join(directory, "package.json"))

  afterAll(() => rmSync(directory, { recursive: true, force: true }))

  it("uses the configured version even when the manifest does not exist", () => {
    expect(resolveServiceVersion("1.2.3", manifestVersionReader(manifest))).toBe("1.2.3")
  })

  it("asks for SERVICE_VERSION instead of exposing the manifest path", () => {
    const run = () => resolveServiceVersion(undefined, manifestVersionReader(manifest))
    expect(run).toThrow("SERVICE_VERSION")
    expect(run).not.toThrow(directory)
  })

  it("reads the manifest version as a fallback", () => {
    writeFileSync(manifest, JSON.stringify({ version: "4.5.6" }))
    expect(resolveServiceVersion(undefined, manifestVersionReader(manifest))).toBe("4.5.6")
  })
})
