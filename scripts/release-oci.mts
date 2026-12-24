// OCI layout helpers for preserving the exact release image digests, SBOM/provenance
// attestations and labels (Spec 004, T01/T02/T33).
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import {
  COMMIT_PATTERN,
  PRODUCT_REPOSITORY,
  RELEASE_VERSION_PATTERN,
  type ReleaseDescriptor,
} from "./release-descriptor.mts"
import {
  RELEASE_SERVICES,
  parseImageReference,
  serializeReleaseArtifact,
  type IntermediateManifest,
  type ReleaseImages,
  type ReleaseService,
  sha256Digest as manifestDigestOf,
} from "./release-manifest.mts"

type OciDescriptor = {
  mediaType: string
  digest: string
  size?: number
  annotations?: Record<string, string>
  platform?: { architecture?: string; os?: string }
}

type OciIndex = {
  schemaVersion: number
  mediaType?: string
  manifests: OciDescriptor[]
}

export type InspectedImage = {
  service?: ReleaseService
  digest: string
  imageManifestDigest: string
  sbom: string
  provenance: string
  labels: Record<string, string>
}

const OCI_INDEX = "application/vnd.oci.image.index.v1+json"
const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json"
const SPDX_PREDICATE = "https://spdx.dev/Document"
const SLSA_PREDICATE = "https://slsa.dev/provenance/v1"
const DESCRIPTION_LABEL = "io.portfolio.descriptor.sha256"

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"))

const blobPath = (layout: string, digest: string): string => {
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new Error(`invalid OCI digest ${digest}`)
  }
  return join(layout, "blobs", "sha256", digest.slice(7))
}

const readBlob = (layout: string, digest: string): Buffer => {
  const path = blobPath(layout, digest)
  if (!existsSync(path)) throw new Error(`OCI blob ${digest} is missing`)
  return readFileSync(path)
}

// Metadata blobs are checked against their content digest; large layers are checked by presence.
const readJsonBlob = <T,>(layout: string, digest: string): T => {
  const bytes = readBlob(layout, digest)
  if (manifestDigestOf(bytes) !== digest) {
    throw new Error(`OCI blob ${digest} content does not match its digest`)
  }
  return JSON.parse(bytes.toString("utf8")) as T
}

const loadIndex = (layout: string): OciIndex => {
  const layoutFile = join(layout, "oci-layout")
  if (!existsSync(layoutFile)) throw new Error("OCI layout marker is missing")
  const marker = readJson(layoutFile) as { imageLayoutVersion?: string }
  if (marker.imageLayoutVersion !== "1.0.0") throw new Error("invalid OCI layout version")
  const index = readJson(join(layout, "index.json")) as OciIndex
  if (
    index.schemaVersion !== 2 ||
    !Array.isArray(index.manifests) ||
    (index.mediaType !== undefined && index.mediaType !== OCI_INDEX)
  ) {
    throw new Error("invalid OCI layout index")
  }
  return index
}

const readLayoutDescriptor = (layout: string, descriptor: OciDescriptor): OciIndex => {
  const blob = readJsonBlob<unknown>(layout, descriptor.digest)
  if (descriptor.mediaType === OCI_INDEX) {
    const index = blob as OciIndex
    if (index.schemaVersion !== 2 || !Array.isArray(index.manifests)) {
      throw new Error("invalid OCI image index")
    }
    return index
  }
  if (descriptor.mediaType === OCI_MANIFEST) {
    return {
      schemaVersion: 2,
      manifests: [
        {
          mediaType: OCI_MANIFEST,
          digest: descriptor.digest,
          size: descriptor.size,
          ...(descriptor.platform ? { platform: descriptor.platform } : {}),
        },
      ],
    }
  }
  throw new Error(`unsupported OCI media type ${descriptor.mediaType}`)
}

// Merges the four build outputs into one OCI layout without rewriting any blob.
export const mergeOciLayouts = (layouts: Record<ReleaseService, string>, target: string): void => {
  mkdirSync(join(target, "blobs", "sha256"), { recursive: true })
  writeFileSync(join(target, "oci-layout"), '{"imageLayoutVersion":"1.0.0"}')
  const manifests: OciDescriptor[] = []
  for (const service of RELEASE_SERVICES) {
    const source = layouts[service]
    const sourceIndex = loadIndex(source)
    const sourceBlobs = join(source, "blobs", "sha256")
    if (existsSync(sourceBlobs)) {
      for (const name of readdirSync(sourceBlobs)) {
        cpSync(join(sourceBlobs, name), join(target, "blobs", "sha256", name))
      }
    }
    for (const descriptor of sourceIndex.manifests) {
      manifests.push({
        ...descriptor,
        annotations: { ...descriptor.annotations, "io.portfolio.service": service },
      })
    }
  }
  const index: OciIndex = {
    schemaVersion: 2,
    mediaType: OCI_INDEX,
    manifests,
  }
  writeFileSync(join(target, "index.json"), serializeReleaseArtifact(index))
}

export const inspectServiceFromLayout = (
  layout: string,
  service: ReleaseService | undefined,
  expectedDigest: string
): InspectedImage => {
  const root = loadIndex(layout)
  let rootDescriptor = root.manifests.find((descriptor) => descriptor.digest === expectedDigest)
  if (!rootDescriptor && service !== undefined) {
    rootDescriptor = root.manifests.find(
      (descriptor) => descriptor.annotations?.["io.portfolio.service"] === service
    )
  }
  if (!rootDescriptor || rootDescriptor.digest !== expectedDigest) {
    throw new Error(`OCI layout digest is missing or diverges for ${service ?? expectedDigest}`)
  }
  const imageIndex = readLayoutDescriptor(layout, rootDescriptor)
  const imageManifestDescriptor = imageIndex.manifests.find(
    (descriptor) =>
      descriptor.mediaType === OCI_MANIFEST &&
      descriptor.annotations?.["vnd.docker.reference.type"] !== "attestation-manifest" &&
      descriptor.platform?.os !== "unknown"
  )
  if (!imageManifestDescriptor) {
    throw new Error("OCI image manifest is missing from the image index")
  }
  const imageManifest = readJsonBlob<{
    config?: { digest?: string }
    layers?: { digest?: string }[]
  }>(layout, imageManifestDescriptor.digest)
  if (!imageManifest.config?.digest) throw new Error("OCI image config is missing")
  const config = readJsonBlob<{
    config?: { Labels?: Record<string, string> }
  }>(layout, imageManifest.config.digest)
  const labels = config.config?.Labels ?? {}

  const attestations = imageIndex.manifests.filter(
    (descriptor) => descriptor.annotations?.["vnd.docker.reference.type"] === "attestation-manifest"
  )
  let sbom: string | undefined
  let provenance: string | undefined
  for (const descriptor of attestations) {
    const attestation = readJsonBlob<{
      subject?: { digest?: string }
      layers?: { digest?: string; annotations?: Record<string, string> }[]
    }>(layout, descriptor.digest)
    if (
      attestation.subject?.digest !== undefined &&
      attestation.subject.digest !== imageManifestDescriptor.digest
    ) {
      throw new Error("attestation subject diverges from the image manifest")
    }
    for (const layer of attestation.layers ?? []) {
      const predicate = layer.annotations?.["in-toto.io/predicate-type"]
      if (!layer.digest) continue
      if (predicate === SPDX_PREDICATE) sbom = layer.digest
      if (predicate === SLSA_PREDICATE) provenance = layer.digest
      if (predicate === SPDX_PREDICATE || predicate === SLSA_PREDICATE) {
        if (!existsSync(blobPath(layout, layer.digest))) {
          throw new Error(`OCI attestation blob ${layer.digest} is missing`)
        }
      }
    }
  }
  if (!sbom || !provenance) {
    throw new Error("OCI SBOM or provenance attestation is missing")
  }
  return {
    ...(service ? { service } : {}),
    digest: rootDescriptor.digest,
    imageManifestDigest: imageManifestDescriptor.digest,
    sbom,
    provenance,
    labels,
  }
}

const requireLabel = (labels: Record<string, string>, name: string, expected: string): void => {
  if (labels[name] !== expected) {
    throw new Error(`image label ${name} is missing or divergent`)
  }
}

// Verifies that the OCI layout preserves the exact manifest digests, attestations and labels.
export const validateOciLayout = (
  layout: string,
  manifest: IntermediateManifest,
  descriptor?: ReleaseDescriptor
): Record<ReleaseService, InspectedImage> => {
  const index = loadIndex(layout)
  const expected = manifest.images
  const expectedDigests = new Set(RELEASE_SERVICES.map((service) => expected[service].digest))
  const rootDigests = new Set(index.manifests.map((descriptor) => descriptor.digest))
  if (
    rootDigests.size !== RELEASE_SERVICES.length ||
    [...expectedDigests].some((digest) => !rootDigests.has(digest))
  ) {
    throw new Error("OCI layout digests diverge from the release manifest")
  }
  const inspected = {} as Record<ReleaseService, InspectedImage>
  for (const service of RELEASE_SERVICES) {
    const entry = expected[service]
    const inspect = inspectServiceFromLayout(layout, service, entry.digest)
    if (inspect.digest !== entry.digest) throw new Error("OCI image digest diverges")
    if (
      parseImageReference(`${entry.repository}@${entry.digest}`) !==
      `${entry.repository}@${entry.digest}`
    ) {
      throw new Error("invalid image reference")
    }
    if (inspect.sbom !== entry.sbom || inspect.provenance !== entry.provenance) {
      throw new Error("OCI SBOM or provenance digest diverges from the manifest")
    }
    const labels = inspect.labels
    if (!RELEASE_VERSION_PATTERN.test(labels["org.opencontainers.image.version"] ?? "")) {
      throw new Error("image version label is missing or has a suffix")
    }
    if (!COMMIT_PATTERN.test(labels["org.opencontainers.image.revision"] ?? "")) {
      throw new Error("image revision label is missing")
    }
    requireLabel(labels, "org.opencontainers.image.source", PRODUCT_REPOSITORY)
    requireLabel(labels, DESCRIPTION_LABEL, manifest.descriptorSha256)
    if (descriptor) {
      requireLabel(labels, "org.opencontainers.image.version", descriptor.version)
      requireLabel(labels, "org.opencontainers.image.revision", descriptor.commit)
      requireLabel(labels, "org.opencontainers.image.created", descriptor.createdAt)
      requireLabel(labels, "io.portfolio.public-origin", descriptor.publicOrigin)
      requireLabel(labels, "io.portfolio.deployment.environment", descriptor.deploymentEnvironment)
      requireLabel(labels, "org.opencontainers.image.title", `portfolio-${service}`)
    }
    inspected[service] = inspect
  }
  const referenceLabels = inspected[RELEASE_SERVICES[0]].labels
  for (const service of RELEASE_SERVICES.slice(1)) {
    for (const name of [
      "org.opencontainers.image.version",
      "org.opencontainers.image.revision",
      "org.opencontainers.image.created",
      DESCRIPTION_LABEL,
      "io.portfolio.public-origin",
      "io.portfolio.deployment.environment",
    ]) {
      if (inspected[service].labels[name] !== referenceLabels[name]) {
        throw new Error(`image labels diverge between services in ${name}`)
      }
    }
  }
  return inspected
}

// Extracts the manifest image entry from a single built OCI layout directory.
export const manifestImagesFromLayouts = (layouts: Record<ReleaseService, string>): ReleaseImages =>
  Object.fromEntries(
    RELEASE_SERVICES.map((service) => {
      const index = loadIndex(layouts[service])
      const root = index.manifests[0]
      if (!root) throw new Error(`OCI layout for ${service} has no root manifest`)
      const inspected = inspectServiceFromLayout(layouts[service], service, root.digest)
      return [
        service,
        {
          repository: `ghcr.io/alfredo-petri/portfolio-${service}`,
          digest: inspected.digest,
          sbom: inspected.sbom,
          provenance: inspected.provenance,
        },
      ]
    })
  ) as ReleaseImages
