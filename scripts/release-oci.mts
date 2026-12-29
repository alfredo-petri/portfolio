// OCI layout helpers for preserving the exact release image digests, SBOM/provenance
// attestations and labels (Spec 004, T01/T02/T33).
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { testContentMark } from "../infra/deploy/image-content.mts"
import {
  COMMIT_PATTERN,
  PRODUCT_REPOSITORY,
  RELEASE_VERSION_PATTERN,
  readReleaseDescriptor,
  type ReleaseDescriptor,
} from "./release-descriptor.mts"
import {
  RELEASE_SERVICES,
  parseImageReference,
  serializeReleaseArtifact,
  validateIntermediateManifest,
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
const IN_TOTO_LAYER = "application/vnd.in-toto+json"
const DESCRIPTION_LABEL = "io.portfolio.descriptor.sha256"

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"))

const blobPath = (layout: string, digest: string): string => {
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new Error(`invalid OCI digest ${digest}`)
  }
  return join(layout, "blobs", "sha256", digest.slice(7))
}

// Every referenced blob (metadata, config, image layers and attestation layers) is checked for
// presence, declared length and SHA-256 content, refusing truncated or altered OCI artifacts.
const readBlob = (layout: string, digest: string, size?: number, label = "OCI"): Buffer => {
  if (typeof size !== "number" || !Number.isInteger(size) || size < 0) {
    throw new Error(`${label} blob ${digest} size is missing`)
  }
  const path = blobPath(layout, digest)
  if (!existsSync(path)) throw new Error(`${label} blob ${digest} is missing`)
  const bytes = readFileSync(path)
  if (bytes.length !== size) {
    throw new Error(`${label} blob ${digest} size diverges`)
  }
  if (manifestDigestOf(bytes) !== digest) {
    throw new Error(`${label} blob ${digest} content does not match its digest`)
  }
  return bytes
}

const readJsonBlob = <T,>(
  layout: string,
  descriptor: { digest: string; size?: number },
  label = "OCI"
): T => {
  const bytes = readBlob(layout, descriptor.digest, descriptor.size, label)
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
  const blob = readJsonBlob<unknown>(layout, descriptor, "OCI descriptor")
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

// Merges the five build outputs into one OCI layout without rewriting any blob.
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
  if (
    service !== undefined &&
    rootDescriptor.annotations?.["io.portfolio.service"] !== undefined &&
    rootDescriptor.annotations["io.portfolio.service"] !== service
  ) {
    throw new Error(`OCI service annotation diverges for ${service}`)
  }
  const imageIndex = readLayoutDescriptor(layout, rootDescriptor)
  // Everything that does not say it is an attestation could run, so it counts as an image.
  const isAttestation = (descriptor: OciDescriptor): boolean =>
    descriptor.annotations?.["vnd.docker.reference.type"] === "attestation-manifest"
  const [imageManifestDescriptor, ...others] = imageIndex.manifests.filter(
    (descriptor) => !isAttestation(descriptor)
  )
  if (
    !imageManifestDescriptor ||
    others.length > 0 ||
    imageManifestDescriptor.mediaType !== OCI_MANIFEST ||
    imageManifestDescriptor.platform?.os === "unknown"
  ) {
    throw new Error(
      `OCI image index of ${service ?? expectedDigest} must have exactly one executable image`
    )
  }
  const imageManifest = readJsonBlob<{
    config?: { digest?: string; size?: number; mediaType?: string }
    layers?: { digest?: string; size?: number; mediaType?: string }[]
  }>(layout, imageManifestDescriptor, "OCI image manifest")
  const configDescriptor = imageManifest.config
  if (!configDescriptor?.digest) throw new Error("OCI image config is missing")
  const config = readJsonBlob<{
    config?: { Labels?: Record<string, string> }
  }>(layout, { ...configDescriptor, digest: configDescriptor.digest }, "OCI image config")
  for (const [index, layer] of (imageManifest.layers ?? []).entries()) {
    if (!layer.digest) throw new Error(`OCI image layer ${index} digest is missing`)
    readBlob(layout, layer.digest, layer.size, `OCI image layer ${index}`)
  }
  const labels = config.config?.Labels ?? {}
  const mark = testContentMark(labels)
  if (mark) {
    throw new Error(
      `image ${service ?? expectedDigest} has test content (label ${mark}) and is never released`
    )
  }

  const attestations = imageIndex.manifests.filter(isAttestation)
  let sbom: string | undefined
  let provenance: string | undefined
  for (const descriptor of attestations) {
    const attestation = readJsonBlob<{
      config?: { digest?: string; size?: number; mediaType?: string }
      subject?: { digest?: string }
      layers?: {
        mediaType?: string
        digest?: string
        size?: number
        annotations?: Record<string, string>
      }[]
    }>(layout, descriptor, "OCI attestation manifest")
    // An image with file system layers could still run, whatever its entry in the index says.
    if ((attestation.layers ?? []).some((layer) => layer.mediaType !== IN_TOTO_LAYER)) {
      throw new Error("OCI attestation manifest must have only in-toto layers")
    }
    if (!attestation.config?.digest) {
      throw new Error("OCI attestation config is missing")
    }
    readBlob(layout, attestation.config.digest, attestation.config.size, "OCI attestation config")
    if (
      attestation.subject?.digest !== undefined &&
      attestation.subject.digest !== imageManifestDescriptor.digest
    ) {
      throw new Error("attestation subject diverges from the image manifest")
    }
    for (const [index, layer] of (attestation.layers ?? []).entries()) {
      const predicate = layer.annotations?.["in-toto.io/predicate-type"]
      if (!layer.digest) throw new Error(`OCI attestation layer ${index} digest is missing`)
      readBlob(layout, layer.digest, layer.size, `OCI attestation layer ${index}`)
      if (predicate === SPDX_PREDICATE) sbom = layer.digest
      if (predicate === SLSA_PREDICATE) provenance = layer.digest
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
  descriptor: ReleaseDescriptor
): Record<ReleaseService, InspectedImage> => {
  if (!descriptor) {
    throw new Error("release descriptor is required to validate the OCI layout")
  }
  const index = loadIndex(layout)
  const expected = manifest.images
  const expectedDigests = new Set(RELEASE_SERVICES.map((service) => expected[service].digest))
  if (expectedDigests.size !== RELEASE_SERVICES.length) {
    throw new Error("release manifest must name five distinct image digests")
  }
  const rootDigests = new Set(index.manifests.map((entry) => entry.digest))
  if (
    rootDigests.size !== RELEASE_SERVICES.length ||
    [...expectedDigests].some((digest) => !rootDigests.has(digest))
  ) {
    throw new Error("OCI layout digests diverge from the release manifest")
  }
  const annotatedServices = new Set<string>()
  for (const root of index.manifests) {
    const service = root.annotations?.["io.portfolio.service"]
    if (
      service === undefined ||
      !(RELEASE_SERVICES as readonly string[]).includes(service) ||
      annotatedServices.has(service)
    ) {
      throw new Error(`OCI layout service annotation is missing or duplicated for ${root.digest}`)
    }
    if (expected[service as ReleaseService].digest !== root.digest) {
      throw new Error(
        `OCI layout service annotation diverges from the release manifest for ${service}`
      )
    }
    annotatedServices.add(service)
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
    requireLabel(labels, "org.opencontainers.image.version", descriptor.version)
    requireLabel(labels, "org.opencontainers.image.revision", descriptor.commit)
    requireLabel(labels, "org.opencontainers.image.created", descriptor.createdAt)
    requireLabel(labels, "io.portfolio.public-origin", descriptor.publicOrigin)
    requireLabel(labels, "io.portfolio.deployment.environment", descriptor.deploymentEnvironment)
    requireLabel(labels, "org.opencontainers.image.title", `portfolio-${service}`)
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
      const [root, ...others] = index.manifests
      if (!root || others.length > 0) {
        throw new Error(`OCI layout for ${service} must have exactly one root manifest`)
      }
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

const CLI = () => {
  const [command, ...rest] = process.argv.slice(2)
  const args = new Map<string, string>()
  for (let index = 0; index < rest.length; index += 2) {
    const key = rest[index]
    const value = rest[index + 1]
    if (!key?.startsWith("--") || value === undefined) throw new Error("invalid argument list")
    args.set(key.slice(2), value)
  }
  const required = (name: string): string => {
    const value = args.get(name)
    if (value === undefined || value === "") throw new Error(`--${name} is required`)
    return value
  }
  if (command !== "verify")
    throw new Error(
      "usage: release-oci.mts verify --layout <dir> --manifest <path> --descriptor <path>"
    )
  const descriptorFile = readReleaseDescriptor(resolve(required("descriptor")))
  const manifest = validateIntermediateManifest(
    JSON.parse(readFileSync(resolve(required("manifest")), "utf8")),
    { descriptorText: descriptorFile.text }
  )
  validateOciLayout(resolve(required("layout")), manifest, descriptorFile.descriptor)
  process.stdout.write("OCI layout verified\n")
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    CLI()
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}
