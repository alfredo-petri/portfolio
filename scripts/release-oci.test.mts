import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it, type TestContext } from "node:test"

import {
  createReleaseDescriptor,
  descriptorDigest,
  serializeReleaseDescriptor,
} from "./release-descriptor.mts"
import {
  RELEASE_SERVICES,
  createIntermediateManifest,
  serializeReleaseArtifact,
  type ReleaseService,
} from "./release-manifest.mts"
import {
  inspectServiceFromLayout,
  manifestImagesFromLayouts,
  mergeOciLayouts,
  validateOciLayout,
} from "./release-oci.mts"

const descriptor = () =>
  createReleaseDescriptor({
    version: "0.4.2",
    commit: "a".repeat(40),
    publicOrigin: "https://alfredopetri.dev.br",
    deploymentEnvironment: "production",
    createdAt: "2026-12-24T12:00:00Z",
    migrationsHash: "b".repeat(32),
    ciRunRef: "github-actions:alfredo-petri/portfolio:42:attempt-1",
  })

const digestOf = (value: string | Buffer) =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`

const blob = (layout: string, bytes: string | Buffer): string => {
  const digest = digestOf(bytes)
  mkdirSync(join(layout, "blobs", "sha256"), { recursive: true })
  writeFileSync(join(layout, "blobs", "sha256", digest.slice(7)), bytes)
  return digest
}

type Entry = {
  mediaType: string
  digest: string
  size: number
  annotations?: Record<string, string>
  platform?: { architecture: string; os: string }
}

// What varies before anything is serialized, so every size, digest and subject is recalculated.
type LayoutChange = {
  labels?: Record<string, string>
  // More entries of the image index, made from an image of the same layout.
  others?: { labels: Record<string, string>; entry?: Partial<Entry> }[]
}

const writeImageManifest = (
  layout: string,
  service: string,
  labels: Record<string, string>
): Entry => {
  const configBytes = Buffer.from(
    JSON.stringify({
      architecture: "amd64",
      os: "linux",
      config: {
        User: "10001:10001",
        Labels: labels,
      },
    })
  )
  const configDigest = blob(layout, configBytes)
  const layerBytes = Buffer.from(`layer-${service}`)
  const layerDigest = blob(layout, layerBytes)
  const imageManifest = JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    config: {
      mediaType: "application/vnd.oci.image.config.v1+json",
      digest: configDigest,
      size: configBytes.byteLength,
    },
    layers: [
      {
        mediaType: "application/vnd.oci.image.layer.v1.tar+gzip",
        digest: layerDigest,
        size: layerBytes.byteLength,
      },
    ],
  })
  return {
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    digest: blob(layout, imageManifest),
    size: Buffer.byteLength(imageManifest),
    platform: { architecture: "amd64", os: "linux" },
  }
}

const makeServiceLayout = (
  root: string,
  service: string,
  version: string,
  commit: string,
  descriptorSha256: string,
  change: LayoutChange = {}
) => {
  const layout = join(root, service)
  mkdirSync(join(layout, "blobs", "sha256"), { recursive: true })
  writeFileSync(join(layout, "oci-layout"), '{"imageLayoutVersion":"1.0.0"}')
  const labels = {
    "org.opencontainers.image.source": "https://github.com/alfredo-petri/portfolio",
    "org.opencontainers.image.title": `portfolio-${service}`,
    "org.opencontainers.image.version": version,
    "org.opencontainers.image.revision": commit,
    "org.opencontainers.image.created": "2026-12-24T12:00:00Z",
    "io.portfolio.descriptor.sha256": descriptorSha256,
    "io.portfolio.public-origin": "https://alfredopetri.dev.br",
    "io.portfolio.deployment.environment": "production",
    ...change.labels,
  }
  const image = writeImageManifest(layout, service, labels)
  const others = (change.others ?? []).map((other) => ({
    ...writeImageManifest(layout, service, { ...labels, ...other.labels }),
    ...other.entry,
  }))
  const sbomBytes = Buffer.from(`sbom-${service}`)
  const provenanceBytes = Buffer.from(`provenance-${service}`)
  const sbomDigest = blob(layout, sbomBytes)
  const provenanceDigest = blob(layout, provenanceBytes)
  const emptyConfigDigest = blob(layout, "{}")
  const attestationManifest = JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    artifactType: "application/vnd.docker.attestation.manifest.v1+json",
    config: {
      mediaType: "application/vnd.oci.empty.v1+json",
      digest: emptyConfigDigest,
      size: 2,
    },
    layers: [
      {
        mediaType: "application/vnd.in-toto+json",
        digest: sbomDigest,
        size: sbomBytes.byteLength,
        annotations: { "in-toto.io/predicate-type": "https://spdx.dev/Document" },
      },
      {
        mediaType: "application/vnd.in-toto+json",
        digest: provenanceDigest,
        size: provenanceBytes.byteLength,
        annotations: { "in-toto.io/predicate-type": "https://slsa.dev/provenance/v1" },
      },
    ],
    subject: {
      mediaType: "application/vnd.oci.image.manifest.v1+json",
      digest: image.digest,
      size: image.size,
    },
  })
  const attestationDigest = blob(layout, attestationManifest)
  const indexManifest = JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.index.v1+json",
    manifests: [
      image,
      ...others,
      {
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        digest: attestationDigest,
        size: Buffer.byteLength(attestationManifest),
        annotations: {
          "vnd.docker.reference.digest": image.digest,
          "vnd.docker.reference.type": "attestation-manifest",
        },
        platform: { architecture: "unknown", os: "unknown" },
      },
    ],
  })
  const indexDigest = blob(layout, indexManifest)
  writeFileSync(
    join(layout, "index.json"),
    serializeReleaseArtifact({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.index.v1+json",
      manifests: [
        {
          mediaType: "application/vnd.oci.image.index.v1+json",
          digest: indexDigest,
          size: Buffer.byteLength(indexManifest),
        },
      ],
    })
  )
  return {
    layout,
    digest: indexDigest,
    sbom: sbomDigest,
    provenance: provenanceDigest,
  }
}

describe("OCI layout preserved with the same five digests (T01)", () => {
  it("merges five layouts and refuses a digest that diverges from the manifest", () => {
    const root = mkdtempSync(join(tmpdir(), "portfolio-oci-"))
    try {
      const descriptorValue = descriptor()
      const descriptorSha256 = descriptorDigest(descriptorValue)
      const services = ["web", "api", "worker", "rum-gateway", "operations"] as const
      const layouts = Object.fromEntries(
        services.map((service) => [
          service,
          makeServiceLayout(
            root,
            service,
            descriptorValue.version,
            descriptorValue.commit,
            descriptorSha256
          ),
        ])
      ) as Record<(typeof services)[number], ReturnType<typeof makeServiceLayout>>
      const merged = join(root, "merged")
      mergeOciLayouts(
        Object.fromEntries(services.map((service) => [service, layouts[service].layout])) as Record<
          (typeof services)[number],
          string
        >,
        merged
      )
      const manifest = createIntermediateManifest({
        descriptor: descriptorValue,
        descriptorSha256,
        images: Object.fromEntries(
          services.map((service) => [
            service,
            {
              repository: `127.0.0.1:5000/portfolio-${service}`,
              digest: layouts[service].digest,
              sbom: layouts[service].sbom,
              provenance: layouts[service].provenance,
            },
          ])
        ),
      })
      const inspected = inspectServiceFromLayout(merged, "web", manifest.images.web.digest)
      assert.equal(inspected.digest, layouts.web.digest)
      assert.equal(inspected.sbom, layouts.web.sbom)
      assert.equal(inspected.provenance, layouts.web.provenance)
      assert.equal(inspected.labels["org.opencontainers.image.version"], "0.4.2")
      assert.doesNotThrow(() => validateOciLayout(merged, manifest, descriptorValue))

      // Divergent digest in an OCI layout must fail.
      const divergent = join(root, "divergent")
      cpSync(merged, divergent, { recursive: true })
      const index = JSON.parse(readFileSync(join(divergent, "index.json"), "utf8")) as {
        manifests: { digest: string; annotations?: Record<string, string> }[]
      }
      const firstManifest = index.manifests[0]
      assert.ok(firstManifest)
      firstManifest.digest = layouts.api.digest
      writeFileSync(join(divergent, "index.json"), serializeReleaseArtifact(index))
      assert.throws(
        () => validateOciLayout(divergent, manifest, descriptorValue),
        /digest|blob|manifest|annotation/i
      )

      // Duplicate expected digests cannot satisfy the five-image manifest contract.
      const duplicateDigestManifest = createIntermediateManifest({
        descriptor: descriptorValue,
        descriptorSha256,
        images: {
          ...manifest.images,
          operations: {
            ...manifest.images.operations,
            digest: manifest.images.web.digest,
            sbom: manifest.images.web.sbom,
            provenance: manifest.images.web.provenance,
          },
        },
      })
      assert.throws(
        () => validateOciLayout(merged, duplicateDigestManifest, descriptorValue),
        /distinct|digest|manifest/i
      )

      // The descriptor is mandatory and label comparisons use its fields.
      assert.throws(
        () => validateOciLayout(merged, manifest, undefined as never),
        /descriptor is required/
      )
      const wrongDescriptor = createReleaseDescriptor({
        ...descriptorValue,
        commit: "d".repeat(40),
      })
      assert.throws(() => validateOciLayout(merged, manifest, wrongDescriptor), /label/i)

      // Missing or wrong service annotations are refused.
      const wrongAnnotation = join(root, "wrong-annotation")
      cpSync(merged, wrongAnnotation, { recursive: true })
      const annotatedIndex = JSON.parse(
        readFileSync(join(wrongAnnotation, "index.json"), "utf8")
      ) as { manifests: { digest: string; annotations?: Record<string, string> }[] }
      const annotated = annotatedIndex.manifests[0]
      assert.ok(annotated)
      annotated.annotations = { ...annotated.annotations, "io.portfolio.service": "api" }
      writeFileSync(join(wrongAnnotation, "index.json"), serializeReleaseArtifact(annotatedIndex))
      assert.throws(
        () => validateOciLayout(wrongAnnotation, manifest, descriptorValue),
        /annotation/i
      )

      // Missing, truncated or altered image/attestation blob content must fail closed.
      const mutatedRoots = [
        ["image layer", "web", "layer-web"],
        ["attestation layer", "api", "sbom-api"],
        ["attestation provenance", "worker", "provenance-worker"],
      ] as const
      for (const [label, service, content] of mutatedRoots) {
        const missing = join(root, `missing-${label}-${service}`)
        cpSync(merged, missing, { recursive: true })
        const digest = digestOf(content)
        rmSync(join(missing, "blobs", "sha256", digest.slice(7)))
        assert.throws(
          () => validateOciLayout(missing, manifest, descriptorValue),
          /missing|content|digest|layer/i,
          `${label} removal for ${service}`
        )
        const altered = join(root, `altered-${label}-${service}`)
        cpSync(merged, altered, { recursive: true })
        writeFileSync(join(altered, "blobs", "sha256", digest.slice(7)), `${content}-tampered`)
        assert.throws(
          () => validateOciLayout(altered, manifest, descriptorValue),
          /content does not match|size|digest/i,
          `${label} alteration for ${service}`
        )
        // Same-length corruption must still be caught by the SHA-256 comparison, not by size.
        const sameSize = join(root, `same-size-${label}-${service}`)
        cpSync(merged, sameSize, { recursive: true })
        const tampered = Buffer.from(content)
        tampered[tampered.length - 1] = tampered[tampered.length - 1] === 0x78 ? 0x79 : 0x78
        writeFileSync(join(sameSize, "blobs", "sha256", digest.slice(7)), tampered)
        assert.throws(
          () => validateOciLayout(sameSize, manifest, descriptorValue),
          /content does not match|digest/i,
          `${label} same-size alteration for ${service}`
        )
      }

      // The attestation config blob (empty JSON) must be present, complete and unchanged.
      const emptyConfigDigest = digestOf("{}")
      for (const [label, mutate] of [
        ["removal", (path: string) => rmSync(path)],
        ["truncation", (path: string) => writeFileSync(path, "{")],
        ["alteration", (path: string) => writeFileSync(path, "[]")],
      ] as const) {
        const mutatedConfig = join(root, `attestation-config-${label}`)
        cpSync(merged, mutatedConfig, { recursive: true })
        mutate(join(mutatedConfig, "blobs", "sha256", emptyConfigDigest.slice(7)))
        assert.throws(
          () => validateOciLayout(mutatedConfig, manifest, descriptorValue),
          /missing|size|content|config/i,
          `attestation config ${label}`
        )
      }

      // Every index descriptor must declare its size.
      const missingRootSize = join(root, "missing-size-root")
      cpSync(merged, missingRootSize, { recursive: true })
      const rootIndex = JSON.parse(readFileSync(join(missingRootSize, "index.json"), "utf8")) as {
        manifests: { size?: number }[]
      }
      delete rootIndex.manifests[0]?.size
      writeFileSync(join(missingRootSize, "index.json"), serializeReleaseArtifact(rootIndex))
      assert.throws(
        () => validateOciLayout(missingRootSize, manifest, descriptorValue),
        /size/i,
        "missing root index descriptor size"
      )

      const missingNestedSize = join(root, "missing-size-nested")
      cpSync(merged, missingNestedSize, { recursive: true })
      const nestedRootIndex = JSON.parse(
        readFileSync(join(missingNestedSize, "index.json"), "utf8")
      ) as { manifests: { digest: string; size?: number }[] }
      const webRoot = nestedRootIndex.manifests.find(
        (entry) => entry === nestedRootIndex.manifests[0]
      )
      assert.ok(webRoot)
      const nestedPath = join(missingNestedSize, "blobs", "sha256", webRoot.digest.slice(7))
      const nested = JSON.parse(readFileSync(nestedPath, "utf8")) as {
        manifests: { size?: number }[]
      }
      delete nested.manifests[0]?.size
      // Keep the nested blob digest valid so only the missing size is refused.
      const nestedBytes = Buffer.from(JSON.stringify(nested))
      const newNestedDigest = digestOf(nestedBytes)
      writeFileSync(
        join(missingNestedSize, "blobs", "sha256", newNestedDigest.slice(7)),
        nestedBytes
      )
      webRoot.digest = newNestedDigest
      webRoot.size = nestedBytes.byteLength
      writeFileSync(
        join(missingNestedSize, "index.json"),
        serializeReleaseArtifact(nestedRootIndex)
      )
      const nestedManifest = createIntermediateManifest({
        descriptor: descriptorValue,
        descriptorSha256,
        images: {
          ...manifest.images,
          web: { ...manifest.images.web, digest: newNestedDigest },
        },
      })
      assert.throws(
        () => validateOciLayout(missingNestedSize, nestedManifest, descriptorValue),
        /size/i,
        "missing nested index descriptor size"
      )

      // The CLI verifies the downloaded OCI layout and rejects truncated content.
      const filesDir = join(root, "files")
      mkdirSync(filesDir, { recursive: true })
      writeFileSync(
        join(filesDir, "release-descriptor.json"),
        serializeReleaseDescriptor(descriptorValue)
      )
      writeFileSync(
        join(filesDir, "release-manifest.intermediate.json"),
        serializeReleaseArtifact(manifest)
      )
      const cli = spawnSync(
        process.execPath,
        [
          new URL("./release-oci.mts", import.meta.url).pathname,
          "verify",
          "--layout",
          merged,
          "--manifest",
          join(filesDir, "release-manifest.intermediate.json"),
          "--descriptor",
          join(filesDir, "release-descriptor.json"),
        ],
        { encoding: "utf8" }
      )
      assert.equal(cli.status, 0, cli.stderr)
      assert.equal(cli.stdout, "OCI layout verified\n")
      const brokenLayout = join(root, "cli-broken")
      cpSync(merged, brokenLayout, { recursive: true })
      const brokenDigest = digestOf("layer-web")
      rmSync(join(brokenLayout, "blobs", "sha256", brokenDigest.slice(7)))
      const rejectedCli = spawnSync(
        process.execPath,
        [
          new URL("./release-oci.mts", import.meta.url).pathname,
          "verify",
          "--layout",
          brokenLayout,
          "--manifest",
          join(filesDir, "release-manifest.intermediate.json"),
          "--descriptor",
          join(filesDir, "release-descriptor.json"),
        ],
        { encoding: "utf8" }
      )
      assert.equal(rejectedCli.status, 1)
      assert.match(rejectedCli.stderr, /missing|content|digest|layer/i)

      // A different version label across images must fail.
      const otherLayout = makeServiceLayout(
        root,
        "other",
        "0.4.3",
        descriptorValue.commit,
        descriptorSha256
      )
      const mismatched = createIntermediateManifest({
        descriptor: descriptorValue,
        descriptorSha256,
        images: {
          ...manifest.images,
          api: {
            ...manifest.images.api,
            digest: otherLayout.digest,
            sbom: otherLayout.sbom,
            provenance: otherLayout.provenance,
          },
        },
      })
      const mixed = join(root, "mixed")
      mergeOciLayouts(
        {
          web: layouts.web.layout,
          api: otherLayout.layout,
          worker: layouts.worker.layout,
          "rum-gateway": layouts["rum-gateway"].layout,
          operations: layouts.operations.layout,
        },
        mixed
      )
      assert.throws(() => validateOciLayout(mixed, mismatched, descriptorValue), /version|label/i)
      assert.equal(existsSync(join(root, "missing")), false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// The five layouts, the merged one and the manifest that names exactly what was built.
const makeRelease = (root: string, changes: Partial<Record<ReleaseService, LayoutChange>> = {}) => {
  const value = descriptor()
  const descriptorSha256 = descriptorDigest(value)
  const layouts = Object.fromEntries(
    RELEASE_SERVICES.map((service) => [
      service,
      makeServiceLayout(
        root,
        service,
        value.version,
        value.commit,
        descriptorSha256,
        changes[service]
      ),
    ])
  ) as Record<ReleaseService, ReturnType<typeof makeServiceLayout>>
  const paths = Object.fromEntries(
    RELEASE_SERVICES.map((service) => [service, layouts[service].layout])
  ) as Record<ReleaseService, string>
  const merged = join(root, "merged")
  mergeOciLayouts(paths, merged)
  const manifest = createIntermediateManifest({
    descriptor: value,
    descriptorSha256,
    images: Object.fromEntries(
      RELEASE_SERVICES.map((service) => [
        service,
        {
          repository: `ghcr.io/alfredo-petri/portfolio-${service}`,
          digest: layouts[service].digest,
          sbom: layouts[service].sbom,
          provenance: layouts[service].provenance,
        },
      ])
    ),
  })
  return { value, layouts, paths, merged, manifest }
}

const temporaryRoot = (t: TestContext): string => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-oci-content-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

const verifyByCli = (
  root: string,
  { value, merged, manifest }: ReturnType<typeof makeRelease>,
  extra: readonly string[] = []
) => {
  const manifestPath = join(root, "release-manifest.intermediate.json")
  const descriptorPath = join(root, "release-descriptor.json")
  writeFileSync(manifestPath, serializeReleaseArtifact(manifest))
  writeFileSync(descriptorPath, serializeReleaseDescriptor(value))
  return spawnSync(
    process.execPath,
    [
      ...[join(import.meta.dirname, "release-oci.mts"), "verify", "--layout", merged],
      ...["--manifest", manifestPath, "--descriptor", descriptorPath],
      ...extra,
    ],
    { encoding: "utf8" }
  )
}

describe("the image with test content is never a release image (CA-40)", () => {
  it("refuses a web image whose only difference is the content label, in a sound layout", (t) => {
    const clean = makeRelease(temporaryRoot(t))
    assert.doesNotThrow(() => validateOciLayout(clean.merged, clean.manifest, clean.value))

    const marked = makeRelease(temporaryRoot(t), {
      web: { labels: { "io.portfolio.content": "test" } },
    })
    assert.notEqual(marked.layouts.web.digest, clean.layouts.web.digest)
    assert.equal(marked.layouts.api.digest, clean.layouts.api.digest)
    assert.throws(
      () => validateOciLayout(marked.merged, marked.manifest, marked.value),
      /web.*test content/
    )
  })

  it("refuses it in the command that verifies the downloaded layout", (t) => {
    const cleanRoot = temporaryRoot(t)
    const clean = verifyByCli(cleanRoot, makeRelease(cleanRoot))
    assert.deepEqual([clean.status, clean.stdout], [0, "OCI layout verified\n"], clean.stderr)
    const root = temporaryRoot(t)
    const marked = verifyByCli(
      root,
      makeRelease(root, { web: { labels: { "io.portfolio.content": "test" } } })
    )
    assert.deepEqual([marked.status, marked.stdout], [1, ""])
    assert.match(marked.stderr, /web.*test content/)
  })

  it("refuses an option that the command would ignore", (t) => {
    const root = temporaryRoot(t)
    const release = makeRelease(root)
    for (const [extra, refusal] of [
      [["--content", "test"], /unknown option --content/],
      [["--layout", release.merged], /option --layout is repeated/],
    ] as const) {
      const refused = verifyByCli(root, release, extra)
      assert.deepEqual([refused.status, refused.stdout], [1, ""])
      assert.match(refused.stderr, refusal)
    }
  })

  it("finds the mark in any service, by its title too, whatever the manifest calls the image", (t) => {
    const content = { "io.portfolio.content": "test" }
    for (const [service, labels] of [
      ["operations", content],
      // Release images have no content label at all, so no value makes it acceptable.
      ["web", { "io.portfolio.content": "real" }],
      ["web", { "io.portfolio.content": "" }],
      ["web", { "org.opencontainers.image.title": "portfolio-web-test-content" }],
    ] as const) {
      const { merged, manifest, value, layouts, paths } = makeRelease(temporaryRoot(t), {
        [service]: { labels },
      })
      const refusal = new RegExp(`${service}.*test content`)
      const { digest } = layouts[service]
      assert.throws(() => validateOciLayout(merged, manifest, value), refusal)
      // Also before anything keeps only the digests and drops the labels.
      assert.throws(() => inspectServiceFromLayout(paths[service], service, digest), refusal)
      assert.throws(
        () => inspectServiceFromLayout(paths[service], undefined, digest),
        /test content/
      )
      assert.throws(() => manifestImagesFromLayouts(paths), refusal)
      const renamed = createIntermediateManifest({
        descriptor: value,
        images: {
          ...manifest.images,
          [service]: { ...manifest.images[service], repository: "ghcr.io/alfredo-petri/renamed" },
        },
      })
      assert.throws(() => validateOciLayout(merged, renamed, value), refusal)
    }
  })

  it("refuses the digest of a clean image beside the marked layout, and the reverse", (t) => {
    const clean = makeRelease(temporaryRoot(t))
    const marked = makeRelease(temporaryRoot(t), {
      web: { labels: { "io.portfolio.content": "test" } },
    })
    const { value } = clean
    assert.throws(() => validateOciLayout(marked.merged, clean.manifest, value), /digests diverge/)
    assert.throws(() => validateOciLayout(clean.merged, marked.manifest, value), /digests diverge/)
    assert.deepEqual(manifestImagesFromLayouts(clean.paths), clean.manifest.images)
  })

  it("accepts one executable image in each index, and nothing that hides another one", (t) => {
    const labels = { "io.portfolio.content": "test" }
    const attestation = { "vnd.docker.reference.type": "attestation-manifest" }
    const unknown = { architecture: "unknown", os: "unknown" }
    for (const [change, refusal] of [
      [{ labels }, /exactly one executable image/],
      [{ labels: {} }, /exactly one executable image/],
      [{ labels, entry: { platform: unknown } }, /exactly one executable image/],
      [{ labels, entry: { platform: { architecture: "arm64", os: "linux" } } }, /exactly one/],
      [
        { labels, entry: { mediaType: "application/vnd.oci.image.index.v1+json" } },
        /exactly one executable image/,
      ],
      // An image is not an attestation because its entry says so.
      [{ labels, entry: { platform: unknown, annotations: attestation } }, /attestation.*in-toto/],
    ] as const) {
      const { merged, manifest, value, paths } = makeRelease(temporaryRoot(t), {
        web: { others: [change] },
      })
      const name = JSON.stringify(change)
      assert.throws(() => validateOciLayout(merged, manifest, value), refusal, name)
      assert.throws(() => manifestImagesFromLayouts(paths), refusal, name)
    }
  })

  it("does not choose between two images in the output of one build", (t) => {
    const clean = makeRelease(temporaryRoot(t))
    const other = makeRelease(temporaryRoot(t), {
      web: { labels: { "io.portfolio.content": "test" } },
    })
    const path = join(clean.paths.web, "index.json")
    const index = JSON.parse(readFileSync(path, "utf8")) as { manifests: unknown[] }
    const added = JSON.parse(readFileSync(join(other.paths.web, "index.json"), "utf8")) as {
      manifests: unknown[]
    }
    cpSync(join(other.paths.web, "blobs"), join(clean.paths.web, "blobs"), { recursive: true })
    writeFileSync(
      path,
      serializeReleaseArtifact({ ...index, manifests: [...index.manifests, ...added.manifests] })
    )
    assert.throws(() => manifestImagesFromLayouts(clean.paths), /web.*exactly one root/)
  })
})
