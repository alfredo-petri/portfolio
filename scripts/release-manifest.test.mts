import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"

import {
  createReleaseDescriptor,
  descriptorDigest,
  serializeReleaseDescriptor,
  sha256Digest,
} from "./release-descriptor.mts"
import {
  createFinalManifest,
  createIntermediateManifest,
  parseImageReference,
  serializeReleaseArtifact,
  validateFinalManifest,
  validateIntermediateManifest,
  verifyReleaseManifestFile,
} from "./release-manifest.mts"

const COMMIT = "a".repeat(40)
const VERSION = "0.4.2"
const digest = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`

const descriptor = () =>
  createReleaseDescriptor({
    version: VERSION,
    commit: COMMIT,
    publicOrigin: "https://alfredopetri.dev.br",
    deploymentEnvironment: "production",
    createdAt: "2026-12-24T12:00:00Z",
    migrationsHash: "b".repeat(32),
    ciRunRef: "github-actions:alfredo-petri/portfolio:42:attempt-1",
  })

const images = () => ({
  web: {
    repository: "127.0.0.1:5000/portfolio-web",
    digest: digest("web-image"),
    sbom: digest("web-sbom"),
    provenance: digest("web-provenance"),
  },
  api: {
    repository: "127.0.0.1:5000/portfolio-api",
    digest: digest("api-image"),
    sbom: digest("api-sbom"),
    provenance: digest("api-provenance"),
  },
  worker: {
    repository: "127.0.0.1:5000/portfolio-worker",
    digest: digest("worker-image"),
    sbom: digest("worker-sbom"),
    provenance: digest("worker-provenance"),
  },
  "rum-gateway": {
    repository: "127.0.0.1:5000/portfolio-rum-gateway",
    digest: digest("rum-image"),
    sbom: digest("rum-sbom"),
    provenance: digest("rum-provenance"),
  },
  operations: {
    repository: "127.0.0.1:5000/portfolio-operations",
    digest: digest("operations-image"),
    sbom: digest("operations-sbom"),
    provenance: digest("operations-provenance"),
  },
})

const imageDigests = () =>
  Object.fromEntries(
    Object.entries(images()).map(([service, image]) => [service, image.digest])
  ) as Record<string, string>

const evidence = () =>
  (["ci", "heavy-drill", "t44", "validation"] as const).map((kind) => ({
    kind,
    reference:
      kind === "heavy-drill"
        ? "ci:heavy-drill:run-7"
        : kind === "t44"
          ? "ci:t44:run-7"
          : kind === "validation"
            ? "ci:tests:run-7"
            : "ci:verify:run-7",
    recordedAt: "2026-12-24T13:00:00Z",
    imageDigests: imageDigests(),
  }))

describe("release manifest digests and mutable tags (T01)", () => {
  it("refuses a mutable image tag instead of a sha256 digest", () => {
    assert.throws(() => parseImageReference("ghcr.io/alfredo-petri/portfolio-web:latest"), /sha256/)
    assert.throws(() => parseImageReference("127.0.0.1:5000/portfolio-api:ci-20261224"), /sha256/)
    assert.throws(
      () =>
        validateIntermediateManifest({
          schemaVersion: 1,
          kind: "intermediate",
          descriptorSha256: descriptorDigest(descriptor()),
          ...descriptor(),
          images: {
            ...images(),
            api: { ...images().api, digest: "latest" },
          },
        } as never),
      /sha256/
    )
    assert.equal(
      parseImageReference(`127.0.0.1:5000/portfolio-api@${images().api.digest}`),
      `127.0.0.1:5000/portfolio-api@${images().api.digest}`
    )
  })
})

describe("intermediate and sealed release manifests (T01)", () => {
  const intermediate = () =>
    createIntermediateManifest({
      descriptor: descriptor(),
      images: images(),
    })

  it("binds the intermediate manifest to the descriptor and requires all five images", () => {
    const manifest = intermediate()
    assert.equal(manifest.descriptorSha256, descriptorDigest(descriptor()))
    assert.equal(manifest.ciRunRef, descriptor().ciRunRef)
    assert.deepEqual(validateIntermediateManifest(manifest), manifest)
    assert.deepEqual(
      validateIntermediateManifest(manifest, {
        descriptorText: serializeReleaseDescriptor(descriptor()),
      }),
      manifest
    )

    const missing = JSON.parse(JSON.stringify(manifest)) as Record<string, unknown>
    delete (missing.images as Record<string, unknown>).worker
    assert.throws(() => validateIntermediateManifest(missing), /worker/)
    const missingOperations = JSON.parse(JSON.stringify(manifest)) as Record<string, unknown>
    delete (missingOperations.images as Record<string, unknown>).operations
    assert.throws(() => validateIntermediateManifest(missingOperations), /operations/)

    assert.throws(
      () =>
        validateIntermediateManifest(manifest, {
          descriptorText: serializeReleaseDescriptor(
            createReleaseDescriptor({ ...descriptor(), version: "0.4.3" })
          ),
        }),
      /immutable descriptor|descriptor digest/
    )
  })

  it("requires all evidence kinds linked to the same digests and rejects incomplete or divergent manifests", () => {
    const base = intermediate()
    const final = createFinalManifest({
      descriptor: descriptor(),
      intermediate: base,
      evidence: evidence(),
    })
    assert.equal(final.sealed, true)
    assert.equal(
      validateFinalManifest(final, {
        descriptorText: serializeReleaseDescriptor(descriptor()),
        intermediateText: serializeReleaseArtifact(base),
      }).intermediateSha256,
      final.intermediateSha256
    )

    assert.throws(
      () =>
        createFinalManifest({
          descriptor: descriptor(),
          intermediate: base,
          evidence: evidence().filter((entry) => entry.kind !== "heavy-drill"),
        }),
      /heavy-drill/
    )
    assert.throws(
      () =>
        createFinalManifest({
          descriptor: descriptor(),
          intermediate: base,
          evidence: evidence().map((entry, index) => {
            if (index !== 0) return entry
            const imageDigests = { ...entry.imageDigests } as Record<string, string>
            delete imageDigests.operations
            return { ...entry, imageDigests }
          }),
        }),
      /operations/
    )
    assert.throws(
      () =>
        createFinalManifest({
          descriptor: descriptor(),
          intermediate: base,
          evidence: evidence().map((entry, index) =>
            index === 2
              ? {
                  ...entry,
                  imageDigests: { ...entry.imageDigests, api: digest("other-api") },
                }
              : entry
          ),
        }),
      /differs from the release digest/
    )
    // Mutate the image and every evidence digest coherently, keeping the original descriptor and
    // intermediate: only the final<->intermediate image comparison can reject this manifest.
    const diverged = JSON.parse(JSON.stringify(final)) as {
      images: Record<string, { digest: string }>
      evidence: { imageDigests: Record<string, string> }[]
    }
    const divergentApi = digest("divergent-api")
    const apiImage = diverged.images.api
    if (!apiImage) throw new Error("missing api image")
    apiImage.digest = divergentApi
    for (const entry of diverged.evidence) entry.imageDigests.api = divergentApi
    assert.throws(
      () =>
        validateFinalManifest(diverged, {
          descriptorText: serializeReleaseDescriptor(descriptor()),
          intermediateText: serializeReleaseArtifact(base),
        }),
      /final and intermediate image digests differ/
    )

    // Mutate the descriptor and recompute its hash against the mutated descriptor text; the
    // original intermediate still binds the original descriptor, so verification must fail.
    const mutatedDescriptor = createReleaseDescriptor({
      ...descriptor(),
      createdAt: "2026-12-24T12:01:00Z",
    })
    const mutatedDescriptorText = serializeReleaseDescriptor(mutatedDescriptor)
    const mutatedFinal = JSON.parse(JSON.stringify(final)) as Record<string, unknown>
    Object.assign(mutatedFinal, mutatedDescriptor, {
      descriptorSha256: sha256Digest(mutatedDescriptorText),
    })
    assert.throws(
      () =>
        validateFinalManifest(mutatedFinal, {
          descriptorText: mutatedDescriptorText,
          intermediateText: serializeReleaseArtifact(base),
        }),
      /final and intermediate manifests reference different descriptors/
    )
    assert.throws(
      () =>
        createFinalManifest({
          descriptor: descriptor(),
          intermediate: base,
          evidence: evidence().map((entry) =>
            entry.kind === "t44" ? { ...entry, kind: "other" } : entry
          ),
        }),
      /evidence/
    )
  })

  // Whoever confirms the digest confirms these bytes, and another reader may not see in them what
  // JSON.parse does: of a repeated key, it keeps the last one.
  it("verifies only the bytes that the release writes", () => {
    const base = intermediate()
    const final = createFinalManifest({
      descriptor: descriptor(),
      intermediate: base,
      evidence: evidence(),
    })
    const directory = mkdtempSync(join(tmpdir(), "portfolio-manifest-form-"))
    try {
      const paths = {
        manifestPath: join(directory, "release-manifest.json"),
        descriptorPath: join(directory, "release-descriptor.json"),
        intermediatePath: join(directory, "release-manifest.intermediate.json"),
      }
      writeFileSync(paths.descriptorPath, serializeReleaseDescriptor(descriptor()))
      writeFileSync(paths.intermediatePath, serializeReleaseArtifact(base))
      for (const manifest of [final, base]) {
        const text = serializeReleaseArtifact(manifest)
        const verify = (changed: string): string => {
          writeFileSync(paths.manifestPath, changed)
          return verifyReleaseManifestFile(paths)
        }
        assert.equal(verify(text), sha256Digest(text))
        const api = / {4}"api": \{\n[^}]*\},\n/.exec(text)?.[0] ?? "missing"
        const other = api.replace(
          /"digest": "sha256:[0-9a-f]{64}"/,
          `"digest": "sha256:${"e".repeat(64)}"`
        )
        const [first, ...rest] = text.split("\n")
        for (const [name, changed] of [
          ["a service twice", text.replace(api, other + api)],
          ["a field twice", [first, '  "migrationsHash": "none",', ...rest].join("\n")],
          ["another line at the end", `${text}\n`],
          ["no line at the end", text.trimEnd()],
          ["a byte order mark", `\uFEFF${text}`],
          ["another indentation", `${JSON.stringify(manifest)}\n`],
          ["another order", text.replace(/( {2}"version".*\n)( {2}"commit".*\n)/, "$2$1")],
          ["CRLF", text.replaceAll("\n", "\r\n")],
        ] as const) {
          assert.notEqual(changed, text, name)
          assert.throws(() => verify(changed), /not in the form|not valid JSON/, name)
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("requires descriptor and intermediate files to verify a sealed final manifest", () => {
    const base = intermediate()
    const final = createFinalManifest({
      descriptor: descriptor(),
      intermediate: base,
      evidence: evidence(),
    })
    const directory = mkdtempSync(join(tmpdir(), "portfolio-manifest-verify-"))
    try {
      const manifestPath = join(directory, "release-manifest.json")
      const descriptorPath = join(directory, "release-descriptor.json")
      const intermediatePath = join(directory, "release-manifest.intermediate.json")
      writeFileSync(manifestPath, serializeReleaseArtifact(final))
      writeFileSync(descriptorPath, serializeReleaseDescriptor(descriptor()))
      writeFileSync(intermediatePath, serializeReleaseArtifact(base))
      assert.equal(
        verifyReleaseManifestFile({ manifestPath, descriptorPath, intermediatePath }),
        sha256Digest(serializeReleaseArtifact(final))
      )
      assert.throws(
        () => verifyReleaseManifestFile({ manifestPath }),
        /--descriptor and --intermediate/
      )
      assert.throws(
        () => verifyReleaseManifestFile({ manifestPath, descriptorPath }),
        /--descriptor and --intermediate/
      )
      assert.throws(
        () => verifyReleaseManifestFile({ manifestPath, intermediatePath }),
        /--descriptor and --intermediate/
      )

      const cli = (args: string[]) =>
        spawnSync(
          process.execPath,
          [new URL("./release-manifest.mts", import.meta.url).pathname, "verify", ...args],
          { encoding: "utf8" }
        )
      assert.equal(cli(["--manifest", manifestPath]).status, 1)
      const verified = cli([
        "--manifest",
        manifestPath,
        "--descriptor",
        descriptorPath,
        "--intermediate",
        intermediatePath,
      ])
      assert.equal(verified.status, 0, verified.stderr)
      assert.equal(verified.stdout.trim(), sha256Digest(serializeReleaseArtifact(final)))

      const forged = JSON.parse(JSON.stringify(final)) as Record<string, unknown>
      forged.intermediateSha256 = `sha256:${"d".repeat(64)}`
      writeFileSync(manifestPath, serializeReleaseArtifact(forged))
      assert.throws(
        () => verifyReleaseManifestFile({ manifestPath, descriptorPath, intermediatePath }),
        /intermediate manifest digest does not match/
      )
      assert.equal(
        cli([
          "--manifest",
          manifestPath,
          "--descriptor",
          descriptorPath,
          "--intermediate",
          intermediatePath,
        ]).status,
        1
      )
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

export {
  createFinalManifest,
  createIntermediateManifest,
  serializeReleaseArtifact,
  validateFinalManifest,
}
