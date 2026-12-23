import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { describe, it } from "node:test"

const root = resolve(import.meta.dirname, "..")
const manifest = (path: string) => JSON.parse(readFileSync(join(root, path), "utf8"))
const manifests = () => [
  "package.json",
  ...["apps", "packages"].flatMap((group) =>
    existsSync(join(root, group))
      ? readdirSync(join(root, group)).map((name) => `${group}/${name}/package.json`)
      : []
  ),
]

const REMOVED_PACKAGES = [
  "next",
  "next-intl",
  "next-themes",
  "@next/mdx",
  "@mdx-js/loader",
  "@mdx-js/react",
  "eslint-config-next",
]

describe("workspace after the Astro cut (R1, R11, R12, CA-16)", () => {
  it("keeps the root as tooling only, without runtime dependencies", () => {
    assert.deepEqual(manifest("package.json").dependencies ?? {}, {})
  })

  it("declares no Next.js or MDX package in any manifest", () => {
    for (const path of manifests()) {
      const { dependencies = {}, devDependencies = {} } = manifest(path)
      const names = [...Object.keys(dependencies), ...Object.keys(devDependencies)]
      assert.deepEqual(
        names.filter((name) => REMOVED_PACKAGES.includes(name)),
        [],
        path
      )
    }
  })

  it("removes the prototype files", () => {
    for (const path of [
      "src",
      "public",
      "middleware.ts",
      "next.config.ts",
      "postcss.config.mjs",
      "components.json",
    ]) {
      assert.equal(existsSync(join(root, path)), false, path)
    }
  })

  it("has a single pnpm lockfile", () => {
    for (const other of [
      "package-lock.json",
      "yarn.lock",
      "bun.lockb",
      "apps/web/pnpm-lock.yaml",
    ]) {
      assert.equal(existsSync(join(root, other)), false, other)
    }
    assert.equal(existsSync(join(root, "pnpm-lock.yaml")), true)
  })

  it("uses one TypeScript version across the workspace", () => {
    const versions = new Set(
      manifests()
        .map((path) => manifest(path).devDependencies?.typescript)
        .filter(Boolean)
    )
    assert.equal(versions.size, 1, [...versions].join(", "))
  })
})

describe("OpenTelemetry line (T39)", () => {
  it("resolves one version of each package, without the Node SDK", () => {
    const lockfile = readFileSync(join(root, "pnpm-lock.yaml"), "utf8")
    const resolved = [...lockfile.matchAll(/^ {2}'(@opentelemetry\/[^@]+)@([^'(]+)':$/gm)]
    const versions = Object.fromEntries(resolved.map(([, name, version]) => [name, version]))
    assert.equal(resolved.length, Object.keys(versions).length)
    assert.equal(versions["@opentelemetry/sdk-logs"], "3.2.0")
    assert.equal(versions["@opentelemetry/exporter-logs-otlp-http"], "0.303.0")
    assert.equal(versions["@opentelemetry/sdk-node"], undefined)
  })

  it("keeps exporters out of the web and behind the telemetry package", () => {
    const exporting = manifests().filter((path) =>
      Object.keys(manifest(path).dependencies ?? {}).some((name) => name.includes("/exporter-"))
    )
    assert.deepEqual(exporting, ["packages/telemetry/package.json"])
    const { dependencies = {} } = manifest("apps/web/package.json")
    assert.deepEqual(
      Object.keys(dependencies).filter((name) => /@opentelemetry|telemetry$/.test(name)),
      []
    )
  })
})
