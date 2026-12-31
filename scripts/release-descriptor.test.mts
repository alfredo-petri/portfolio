import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"

import {
  buildArgsFromDescriptor,
  createReleaseDescriptor,
  descriptorDigest,
  escapeRegExp,
  migrationsHashOf,
  readReleaseDescriptor,
  releaseIdentityFromCi,
  resolveReleaseIdentity,
  serializeReleaseDescriptor,
  validateBuildMetadata,
  webMetaVersion,
  writeReleaseDescriptor,
} from "./release-descriptor.mts"

const COMMIT = "a".repeat(40)
const PRODUCT_VERSION = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string
  }
).version

const versionParts = (version: string): [number, number, number] => {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version)
  if (!match) throw new Error(`invalid product version ${version}`)
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

const nextPatchVersion = (version: string): string => {
  const [major, minor, patch] = versionParts(version)
  return `${major}.${minor}.${patch + 1}`
}

const nextMinorVersion = (version: string): string => {
  const [major, minor] = versionParts(version)
  return `${major}.${minor + 1}.0`
}

const DIVERGENT_VERSION = nextPatchVersion(PRODUCT_VERSION)
const ELEVATED_VERSION = nextMinorVersion(PRODUCT_VERSION)

const descriptor = () =>
  createReleaseDescriptor({
    version: PRODUCT_VERSION,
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
      { version: `${PRODUCT_VERSION}+local` },
      { version: `${PRODUCT_VERSION}-dirty` },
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
      mutated.version = DIVERGENT_VERSION
      writeFileSync(path, `${JSON.stringify(mutated, null, 2)}\n`)
      assert.notEqual(readReleaseDescriptor(path).digest, written.digest)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("derives the build arguments from the descriptor and refuses a divergent product version", () => {
    const args = buildArgsFromDescriptor(descriptor())
    assert.deepEqual(args, {
      version: PRODUCT_VERSION,
      commit: COMMIT,
      publicOrigin: "https://alfredopetri.dev.br",
      deploymentEnvironment: "production",
      createdAt: "2026-12-24T12:00:00Z",
      migrationsHash: "b".repeat(32),
      ciRunRef: "github-actions:alfredo-petri/portfolio:42:attempt-1",
    })
    const directory = mkdtempSync(join(tmpdir(), "portfolio-build-metadata-"))
    try {
      const migrationsFolder = new URL("../packages/db/migrations", import.meta.url).pathname
      const realDescriptor = createReleaseDescriptor({
        ...descriptor(),
        migrationsHash: migrationsHashOf(migrationsFolder),
      })
      const descriptorPath = join(directory, "release-descriptor.json")
      const written = writeReleaseDescriptor(descriptorPath, realDescriptor)
      const realArgs = buildArgsFromDescriptor(realDescriptor)
      const metadata = {
        version: realArgs.version,
        commit: realArgs.commit,
        publicOrigin: realArgs.publicOrigin,
        deploymentEnvironment: realArgs.deploymentEnvironment,
        createdAt: realArgs.createdAt,
        migrationsHash: realArgs.migrationsHash,
        ciRunRef: realArgs.ciRunRef,
        descriptorSha256: written.digest,
      }
      const options = { descriptorPath, migrationsFolder }
      assert.doesNotThrow(() => validateBuildMetadata(metadata, PRODUCT_VERSION, options))
      assert.throws(
        () =>
          validateBuildMetadata(
            { ...metadata, version: `${PRODUCT_VERSION}+local` },
            PRODUCT_VERSION,
            options
          ),
        /release version/
      )
      assert.throws(
        () => validateBuildMetadata(metadata, DIVERGENT_VERSION, options),
        /product version/
      )
      assert.throws(
        () =>
          validateBuildMetadata(
            { ...metadata, publicOrigin: "https://example.com" },
            PRODUCT_VERSION,
            options
          ),
        /canonical origin/
      )
      assert.throws(
        () =>
          validateBuildMetadata(
            { ...metadata, descriptorSha256: `sha256:${"d".repeat(64)}` },
            PRODUCT_VERSION,
            options
          ),
        /descriptor digest/
      )
      assert.throws(
        () =>
          validateBuildMetadata(
            { ...metadata, migrationsHash: "c".repeat(32) },
            PRODUCT_VERSION,
            options
          ),
        /migrationsHash/
      )
      assert.throws(
        () =>
          validateBuildMetadata(
            { ...metadata, ciRunRef: "github-actions:other:1:attempt-1" },
            PRODUCT_VERSION,
            options
          ),
        /ciRunRef/
      )

      // A descriptor mutated after generate must not pass with the original metadata/hash.
      const mutated = JSON.parse(readFileSync(descriptorPath, "utf8")) as Record<string, unknown>
      mutated.ciRunRef = "github-actions:other:1:attempt-1"
      writeFileSync(descriptorPath, `${JSON.stringify(mutated, null, 2)}\n`)
      assert.throws(
        () => validateBuildMetadata(metadata, PRODUCT_VERSION, options),
        /descriptor digest|ciRunRef/
      )

      // A descriptor with a valid-format but divergent migrationsHash is refused even when the
      // build arguments match it and its own hash is recomputed.
      const divergent = createReleaseDescriptor({
        ...realDescriptor,
        migrationsHash: "e".repeat(32),
      })
      const divergentPath = join(directory, "divergent-descriptor.json")
      const divergentWritten = writeReleaseDescriptor(divergentPath, divergent)
      const divergentArgs = buildArgsFromDescriptor(divergent)
      assert.throws(
        () =>
          validateBuildMetadata(
            {
              version: divergentArgs.version,
              commit: divergentArgs.commit,
              publicOrigin: divergentArgs.publicOrigin,
              deploymentEnvironment: divergentArgs.deploymentEnvironment,
              createdAt: divergentArgs.createdAt,
              migrationsHash: divergentArgs.migrationsHash,
              ciRunRef: divergentArgs.ciRunRef,
              descriptorSha256: divergentWritten.digest,
            },
            PRODUCT_VERSION,
            { descriptorPath: divergentPath, migrationsFolder }
          ),
        /migrationsHash/
      )

      // The CLI requires the descriptor file and fails on a mutated descriptor.
      const cli = (path: string, sha: string) =>
        spawnSync(
          process.execPath,
          [
            new URL("./release-descriptor.mts", import.meta.url).pathname,
            "verify-build",
            "--descriptor",
            path,
            "--version",
            metadata.version,
            "--commit",
            metadata.commit,
            "--origin",
            metadata.publicOrigin,
            "--deployment-environment",
            metadata.deploymentEnvironment,
            "--created-at",
            metadata.createdAt,
            "--migrations-hash",
            metadata.migrationsHash,
            "--ci-run-ref",
            metadata.ciRunRef,
            "--descriptor-sha256",
            sha,
          ],
          { encoding: "utf8" }
        )
      assert.equal(cli(descriptorPath, written.digest).status, 1)
      const originalPath = join(directory, "original-descriptor.json")
      writeReleaseDescriptor(originalPath, realDescriptor)
      assert.equal(cli(originalPath, written.digest).status, 0)
      assert.equal(cli(originalPath, `sha256:${"f".repeat(64)}`).status, 1)

      // The CLI must compare SERVICE_VERSION with the product manifest, not with the descriptor:
      // a coherent descriptor and digest with a divergent CLI --version still fails closed.
      const divergentCli = spawnSync(
        process.execPath,
        [
          new URL("./release-descriptor.mts", import.meta.url).pathname,
          "verify-build",
          "--descriptor",
          originalPath,
          "--version",
          DIVERGENT_VERSION,
          "--commit",
          metadata.commit,
          "--origin",
          metadata.publicOrigin,
          "--deployment-environment",
          metadata.deploymentEnvironment,
          "--created-at",
          metadata.createdAt,
          "--migrations-hash",
          metadata.migrationsHash,
          "--ci-run-ref",
          metadata.ciRunRef,
          "--descriptor-sha256",
          written.digest,
        ],
        { encoding: "utf8" }
      )
      assert.equal(divergentCli.status, 1)
      assert.match(divergentCli.stderr, /SERVICE_VERSION must equal the product version/)

      // Each descriptor field is compared with its metadata counterpart with a valid but
      // divergent value, so no comparison can silently pass by format validation alone.
      const divergentVersionDescriptor = createReleaseDescriptor({
        ...realDescriptor,
        version: ELEVATED_VERSION,
      })
      const divergentVersionPath = join(directory, "divergent-version-descriptor.json")
      const divergentVersionWritten = writeReleaseDescriptor(
        divergentVersionPath,
        divergentVersionDescriptor
      )
      const mismatchCases: {
        name: string
        descriptorPath: string
        digest: string
        version: string
        commit: string
        deploymentEnvironment: string
        createdAt: string
      }[] = [
        {
          name: "SERVICE_VERSION",
          descriptorPath: divergentVersionPath,
          digest: divergentVersionWritten.digest,
          version: PRODUCT_VERSION,
          commit: metadata.commit,
          deploymentEnvironment: metadata.deploymentEnvironment,
          createdAt: metadata.createdAt,
        },
        {
          name: "SERVICE_COMMIT_SHA",
          descriptorPath: originalPath,
          digest: written.digest,
          version: metadata.version,
          commit: "b".repeat(40),
          deploymentEnvironment: metadata.deploymentEnvironment,
          createdAt: metadata.createdAt,
        },
        {
          name: "DEPLOYMENT_ENVIRONMENT",
          descriptorPath: originalPath,
          digest: written.digest,
          version: metadata.version,
          commit: metadata.commit,
          deploymentEnvironment: "development",
          createdAt: metadata.createdAt,
        },
        {
          name: "CREATED_AT",
          descriptorPath: originalPath,
          digest: written.digest,
          version: metadata.version,
          commit: metadata.commit,
          deploymentEnvironment: metadata.deploymentEnvironment,
          createdAt: "2026-12-25T12:00:00Z",
        },
      ]
      for (const mismatch of mismatchCases) {
        const result = spawnSync(
          process.execPath,
          [
            new URL("./release-descriptor.mts", import.meta.url).pathname,
            "verify-build",
            "--descriptor",
            mismatch.descriptorPath,
            "--version",
            mismatch.version,
            "--commit",
            mismatch.commit,
            "--origin",
            metadata.publicOrigin,
            "--deployment-environment",
            mismatch.deploymentEnvironment,
            "--created-at",
            mismatch.createdAt,
            "--migrations-hash",
            metadata.migrationsHash,
            "--ci-run-ref",
            metadata.ciRunRef,
            "--descriptor-sha256",
            mismatch.digest,
          ],
          { encoding: "utf8" }
        )
        assert.equal(result.status, 1, `${mismatch.name} mutation must fail`)
        assert.match(
          result.stderr,
          new RegExp(`${mismatch.name} does not match the release descriptor`)
        )
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("has no way to select the test content, by a field or by an option of the commands (CA-40)", (t) => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-descriptor-content-"))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const migrationsFolder = new URL("../packages/db/migrations", import.meta.url).pathname
    const value = createReleaseDescriptor({
      ...descriptor(),
      migrationsHash: migrationsHashOf(migrationsFolder),
    })
    const descriptorPath = join(directory, "release-descriptor.json")
    const { digest } = writeReleaseDescriptor(descriptorPath, value)
    const metadata = { ...buildArgsFromDescriptor(value), descriptorSha256: digest }
    const options = { descriptorPath, migrationsFolder }
    assert.doesNotThrow(() => validateBuildMetadata(metadata, PRODUCT_VERSION, options))
    for (const extra of [{ content: "test" }, { "io.portfolio.content": "test" }]) {
      const [name = ""] = Object.keys(extra)
      const refusal = new RegExp(`unexpected field ${escapeRegExp(name)}`)
      assert.throws(() => createReleaseDescriptor({ ...value, ...extra }), refusal)
      // A field that nothing reads must not pass as if it had been obeyed.
      assert.throws(
        () => validateBuildMetadata({ ...metadata, ...extra }, PRODUCT_VERSION, options),
        refusal
      )
    }

    const cli = (args: readonly string[]) =>
      spawnSync(process.execPath, [join(import.meta.dirname, "release-descriptor.mts"), ...args], {
        encoding: "utf8",
      })
    const output = join(directory, "generated.json")
    const commands = {
      generate: ["--commit", COMMIT, "--ci-run-ref", value.ciRunRef, "--out", output],
      "verify-build": [
        ...["--descriptor", descriptorPath, "--version", value.version, "--commit", value.commit],
        ...["--origin", value.publicOrigin, "--created-at", value.createdAt],
        ...["--deployment-environment", value.deploymentEnvironment],
        ...["--migrations-hash", value.migrationsHash, "--ci-run-ref", value.ciRunRef],
        ...["--descriptor-sha256", digest],
      ],
    }
    for (const [command, args] of Object.entries(commands)) {
      for (const [extra, refusal] of [
        [["--content", "test"], /unknown option --content/],
        [["--target", "portfolio-web-test-content"], /unknown option --target/],
        // The last one used to win in silence.
        [["--commit", COMMIT], /option --commit is repeated/],
      ] as const) {
        const refused = cli([command, ...args, ...extra])
        assert.deepEqual([refused.status, refused.stdout], [1, ""], `${command} ${extra.join(" ")}`)
        assert.match(refused.stderr, refusal)
        assert.equal(existsSync(output), false, "nothing is generated")
      }
      const accepted = cli([command, ...args])
      assert.equal(accepted.status, 0, accepted.stderr)
      rmSync(output, { force: true })
    }
  })

  it("derives the CI identity from trusted run variables and refuses missing values", () => {
    const env = {
      GITHUB_SHA: COMMIT,
      GITHUB_RUN_ID: "51543195088",
      GITHUB_RUN_ATTEMPT: "2",
    }
    const now = new Date("2026-12-24T15:00:00.000Z")
    assert.deepEqual(releaseIdentityFromCi(env, now), {
      commit: COMMIT,
      createdAt: "2026-12-24T15:00:00.000Z",
      ciRunRef: "github-actions:51543195088:attempt-2",
    })
    for (const missing of ["GITHUB_SHA", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT"] as const) {
      const incomplete: Partial<typeof env> = { ...env }
      incomplete[missing] = undefined
      assert.throws(() => releaseIdentityFromCi(incomplete, now), new RegExp(missing))
    }
    assert.throws(() => releaseIdentityFromCi({ ...env, GITHUB_SHA: "abc" }, now), /GITHUB_SHA/)
    const fixture = {
      commit: "b".repeat(40),
      createdAt: "2026-12-24T12:00:00Z",
      ciRunRef: "fixture:local",
    }
    assert.deepEqual(
      resolveReleaseIdentity({ artifactOutput: false, env: {}, fixture, now }),
      fixture
    )
    assert.deepEqual(
      resolveReleaseIdentity({ artifactOutput: true, env, fixture, now }),
      releaseIdentityFromCi(env, now)
    )
    assert.throws(
      () => resolveReleaseIdentity({ artifactOutput: true, env: {}, fixture, now }),
      /GITHUB_SHA/
    )
  })

  it("derives the web meta version from the descriptor and supports an elevated version", () => {
    const elevated = createReleaseDescriptor({ ...descriptor(), version: ELEVATED_VERSION })
    assert.equal(webMetaVersion(elevated), `${ELEVATED_VERSION}+${COMMIT}`)
    const pattern = new RegExp(
      `<meta name="version" content="${escapeRegExp(webMetaVersion(elevated))}"`
    )
    assert.match(`<meta name="version" content="${ELEVATED_VERSION}+${COMMIT}">`, pattern)
    assert.doesNotMatch(`<meta name="version" content="${PRODUCT_VERSION}+${COMMIT}">`, pattern)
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
