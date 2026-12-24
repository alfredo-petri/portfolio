import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"

import {
  buildArgsFromDescriptor,
  createReleaseDescriptor,
  descriptorDigest,
  migrationsHashOf,
  readReleaseDescriptor,
  serializeReleaseDescriptor,
  validateBuildMetadata,
  writeReleaseDescriptor,
} from "./release-descriptor.mts"

const COMMIT = "a".repeat(40)

const descriptor = () =>
  createReleaseDescriptor({
    version: "0.4.2",
    commit: COMMIT,
    publicOrigin: "https://alfredopetri.dev.br",
    deploymentEnvironment: "production",
    createdAt: "2026-12-24T12:00:00Z",
    migrationsHash: "b".repeat(32),
    ciRunRef: "github-actions:alfredo-petri/portfolio:42:attempt-1",
  })

describe("immutable release descriptor (T01/T33)", () => {
  it("accepts only release metadata without suffixes, short SHAs, secrets or extra fields", () => {
    for (const override of [
      { version: "0.4.2+local" },
      { version: "0.4.2-dirty" },
      { version: "local" },
      { commit: "abc123" },
      { commit: COMMIT.toUpperCase() },
      { publicOrigin: "https://example.com" },
      { publicOrigin: "https://alfredopetri.dev.br/" },
      { deploymentEnvironment: "unknown" },
      { createdAt: "2026-12-24" },
      { migrationsHash: "short" },
      { ciRunRef: "with space" },
      { secret: "not-allowed" },
    ]) {
      assert.throws(
        () => createReleaseDescriptor({ ...descriptor(), ...override }),
        /./,
        JSON.stringify(override)
      )
    }
    const missing = { ...descriptor() } as Record<string, unknown>
    delete missing.commit
    assert.throws(() => createReleaseDescriptor(missing), /commit/)
  })

  it("serializes deterministically and detects a descriptor mutated after generation", () => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-descriptor-"))
    try {
      const path = join(directory, "release-descriptor.json")
      const written = writeReleaseDescriptor(path, descriptor())
      assert.equal(written.text, serializeReleaseDescriptor(descriptor()))
      assert.equal(written.digest, descriptorDigest(descriptor()))
      assert.equal(readReleaseDescriptor(path).digest, written.digest)

      const mutated = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
      mutated.version = "0.4.3"
      writeFileSync(path, `${JSON.stringify(mutated, null, 2)}\n`)
      assert.notEqual(readReleaseDescriptor(path).digest, written.digest)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("derives the build arguments from the descriptor and refuses a divergent product version", () => {
    const args = buildArgsFromDescriptor(descriptor())
    assert.deepEqual(args, {
      version: "0.4.2",
      commit: COMMIT,
      publicOrigin: "https://alfredopetri.dev.br",
      deploymentEnvironment: "production",
      createdAt: "2026-12-24T12:00:00Z",
      migrationsHash: "b".repeat(32),
      ciRunRef: "github-actions:alfredo-petri/portfolio:42:attempt-1",
    })
    const metadata = {
      version: args.version,
      commit: args.commit,
      publicOrigin: args.publicOrigin,
      deploymentEnvironment: args.deploymentEnvironment,
      createdAt: args.createdAt,
      descriptorSha256: descriptorDigest(descriptor()),
    }
    assert.doesNotThrow(() => validateBuildMetadata(metadata, "0.4.2"))
    assert.throws(
      () => validateBuildMetadata({ ...metadata, version: "0.4.2+local" }, "0.4.2"),
      /release version/
    )
    assert.throws(() => validateBuildMetadata(metadata, "0.4.3"), /product version/)
    assert.throws(
      () => validateBuildMetadata({ ...metadata, publicOrigin: "https://example.com" }, "0.4.2"),
      /canonical origin/
    )
    assert.throws(
      () => validateBuildMetadata({ ...metadata, descriptorSha256: "sha256:abc" }, "0.4.2"),
      /sha256/
    )
  })

  it("computes the migration hash from the journal files (matches Drizzle hashes)", () => {
    const hash = migrationsHashOf(new URL("../packages/db/migrations", import.meta.url).pathname)
    assert.match(hash, /^[0-9a-f]{32}$/)
    const journal = JSON.parse(
      readFileSync(new URL("../packages/db/migrations/meta/_journal.json", import.meta.url), "utf8")
    ) as { entries: { tag: string }[] }
    const sqlHashes = journal.entries.map(({ tag }) =>
      createHash("sha256")
        .update(readFileSync(new URL(`../packages/db/migrations/${tag}.sql`, import.meta.url)))
        .digest("hex")
    )
    assert.equal(hash, createHash("md5").update(sqlHashes.join(",")).digest("hex"))
  })
})
