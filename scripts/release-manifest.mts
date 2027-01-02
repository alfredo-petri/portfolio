// Contract for release manifests, digests, SBOM/provenance attestations and evidence (Spec 004,
// T01). Image references always pin a sha256 digest; mutable tags are refused.
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

import { isTestContentReference } from "../infra/deploy/image-content.mts"
import {
  CI_RUN_REF_PATTERN,
  SHA256_PATTERN,
  UTC_PATTERN,
  createReleaseDescriptor,
  descriptorDigest,
  parseOptions,
  type ReleaseDescriptor,
} from "./release-descriptor.mts"

export const RELEASE_SERVICES = ["web", "api", "worker", "rum-gateway", "operations"] as const
export type ReleaseService = (typeof RELEASE_SERVICES)[number]

export const IMAGE_DIGEST_PATTERN = SHA256_PATTERN

export type ImageEntry = {
  repository: string
  digest: string
  sbom: string
  provenance: string
}

export type ReleaseImages = Record<ReleaseService, ImageEntry>

export type IntermediateManifest = ReleaseDescriptor & {
  schemaVersion: 1
  kind: "intermediate"
  descriptorSha256: string
  images: ReleaseImages
}

export type EvidenceKind = "ci" | "heavy-drill" | "t44" | "validation"
export const REQUIRED_EVIDENCE: readonly EvidenceKind[] = ["ci", "heavy-drill", "t44", "validation"]

export type ReleaseEvidence = {
  kind: EvidenceKind
  reference: string
  recordedAt: string
  imageDigests: Record<ReleaseService, string>
}

export type FinalManifest = ReleaseDescriptor & {
  schemaVersion: 1
  kind: "final"
  sealed: true
  descriptorSha256: string
  intermediateSha256: string
  images: ReleaseImages
  evidence: ReleaseEvidence[]
}

const SHA256_HEX_PATTERN = /^sha256:[0-9a-f]{64}$/
const REPOSITORY_PATTERN =
  /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[0-9]+)?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$/
const IMAGE_KEYS = ["repository", "digest", "sbom", "provenance"] as const
const DESCRIPTOR_KEYS = [
  "version",
  "commit",
  "publicOrigin",
  "deploymentEnvironment",
  "createdAt",
  "migrationsHash",
  "ciRunRef",
] as const

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function assertObject(name: string, value: unknown): asserts value is Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${name} must be an object`)
}

function assertStrictKeys(
  name: string,
  value: Record<string, unknown>,
  expected: readonly string[]
): void {
  const unexpected = Object.keys(value).filter((key) => !expected.includes(key))
  if (unexpected.length > 0) {
    throw new Error(`${name} has unexpected field ${unexpected.join(", ")}`)
  }
  const missing = expected.filter((key) => !(key in value))
  if (missing.length > 0) {
    throw new Error(`${name} is missing field ${missing.join(", ")}`)
  }
}

function assertDigest(name: string, value: unknown): asserts value is string {
  if (typeof value !== "string" || !SHA256_HEX_PATTERN.test(value)) {
    throw new Error(`${name} must be a sha256 digest`)
  }
}

function assertTimestamp(name: string, value: unknown): asserts value is string {
  if (typeof value !== "string" || !UTC_PATTERN.test(value) || Number.isNaN(Date.parse(value))) {
    throw new Error(`${name} must be a UTC timestamp`)
  }
}

function assertSafeReference(name: string, value: unknown): asserts value is string {
  if (typeof value !== "string" || !CI_RUN_REF_PATTERN.test(value)) {
    throw new Error(`${name} must be a safe reference without whitespace`)
  }
}

function assertRepository(name: string, value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${name} must be a repository name`)
  }
  if (value.includes("@") || value.includes("://")) {
    throw new Error(`${name} must be a repository name without digest or scheme`)
  }
  const lastSegment = value.slice(value.lastIndexOf("/") + 1)
  if (lastSegment.includes(":")) {
    throw new Error(`${name} must not carry a mutable tag`)
  }
  if (!REPOSITORY_PATTERN.test(value)) {
    throw new Error(`${name} must be a lowercase repository name`)
  }
  if (isTestContentReference(value)) {
    throw new Error(`${name} must not be the image with test content`)
  }
}

export const sha256Digest = (value: string | Uint8Array): string =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`

// A pinned reference is exactly repository@sha256:<64 hex>; tags are never accepted.
export const parseImageReference = (reference: string): string => {
  if (typeof reference !== "string" || reference.includes("://")) {
    throw new Error("image reference must be repository@sha256 digest")
  }
  const at = reference.indexOf("@")
  if (at < 0 || reference.indexOf("@", at + 1) >= 0) {
    throw new Error("image reference must pin a sha256 digest with @sha256")
  }
  const repository = reference.slice(0, at)
  const digest = reference.slice(at + 1)
  assertRepository("image repository", repository)
  assertDigest("image digest", digest)
  return `${repository}@${digest}`
}

const parseImageEntry = (service: ReleaseService, value: unknown): ImageEntry => {
  assertObject(`images.${service}`, value)
  assertStrictKeys(`images.${service}`, value, IMAGE_KEYS)
  assertRepository(`images.${service}.repository`, value.repository)
  assertDigest(`images.${service}.digest`, value.digest)
  assertDigest(`images.${service}.sbom`, value.sbom)
  assertDigest(`images.${service}.provenance`, value.provenance)
  return {
    repository: value.repository,
    digest: value.digest,
    sbom: value.sbom,
    provenance: value.provenance,
  }
}

const parseImages = (value: unknown): ReleaseImages => {
  assertObject("images", value)
  assertStrictKeys("images", value, RELEASE_SERVICES)
  return Object.fromEntries(
    RELEASE_SERVICES.map((service) => [service, parseImageEntry(service, value[service])])
  ) as ReleaseImages
}

const descriptorFromFields = (value: Record<string, unknown>): ReleaseDescriptor =>
  createReleaseDescriptor(Object.fromEntries(DESCRIPTOR_KEYS.map((key) => [key, value[key]])))

const parseDescriptorHash = (value: unknown, name = "descriptorSha256"): string => {
  assertDigest(name, value)
  return value
}

const parseIntermediateShape = (value: unknown): IntermediateManifest => {
  assertObject("intermediate manifest", value)
  const keys = ["schemaVersion", "kind", "descriptorSha256", ...DESCRIPTOR_KEYS, "images"]
  assertStrictKeys("intermediate manifest", value, keys)
  if (value.schemaVersion !== 1) throw new Error("intermediate manifest schemaVersion must be 1")
  if (value.kind !== "intermediate") throw new Error("manifest kind must be intermediate")
  const descriptor = descriptorFromFields(value)
  const descriptorSha256 = parseDescriptorHash(value.descriptorSha256)
  if (descriptorSha256 !== descriptorDigest(descriptor)) {
    throw new Error("intermediate manifest descriptor hash does not match its descriptor fields")
  }
  const images = parseImages(value.images)
  return {
    schemaVersion: 1,
    kind: "intermediate",
    descriptorSha256,
    ...descriptor,
    images,
  }
}

export const validateIntermediateManifest = (
  value: unknown,
  options: { descriptorText?: string; descriptorPathText?: string } = {}
): IntermediateManifest => {
  const manifest = parseIntermediateShape(value)
  const text = options.descriptorText ?? options.descriptorPathText
  if (text !== undefined) {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error("release descriptor is not valid JSON")
    }
    const descriptor = createReleaseDescriptor(parsed)
    if (DESCRIPTOR_KEYS.some((key) => descriptor[key] !== manifest[key])) {
      throw new Error("release manifest does not match the immutable descriptor")
    }
    if (sha256Digest(text) !== manifest.descriptorSha256) {
      throw new Error("release descriptor digest does not match the manifest")
    }
  }
  return manifest
}

export const createIntermediateManifest = (input: {
  descriptor: ReleaseDescriptor
  descriptorSha256?: string
  images: unknown
}): IntermediateManifest => {
  const descriptor = createReleaseDescriptor(input.descriptor)
  const digest = input.descriptorSha256 ?? descriptorDigest(descriptor)
  return validateIntermediateManifest({
    schemaVersion: 1,
    kind: "intermediate",
    descriptorSha256: digest,
    ...descriptor,
    images: input.images,
  })
}

const parseEvidence = (value: unknown, images: ReleaseImages): ReleaseEvidence[] => {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("release evidence must be a non-empty list")
  }
  const kinds = new Set<EvidenceKind>()
  const digests = Object.fromEntries(
    RELEASE_SERVICES.map((service) => [service, images[service].digest])
  ) as Record<ReleaseService, string>
  const parsed = value.map((entry, index) => {
    const name = `evidence[${index}]`
    assertObject(name, entry)
    assertStrictKeys(name, entry, ["kind", "reference", "recordedAt", "imageDigests"])
    if (
      typeof entry.kind !== "string" ||
      !(REQUIRED_EVIDENCE as readonly string[]).includes(entry.kind)
    ) {
      throw new Error(`${name}.kind is not a required evidence kind`)
    }
    const kind = entry.kind as EvidenceKind
    assertSafeReference(`${name}.reference`, entry.reference)
    assertTimestamp(`${name}.recordedAt`, entry.recordedAt)
    assertObject(`${name}.imageDigests`, entry.imageDigests)
    assertStrictKeys(`${name}.imageDigests`, entry.imageDigests, RELEASE_SERVICES)
    for (const service of RELEASE_SERVICES) {
      assertDigest(`${name}.imageDigests.${service}`, entry.imageDigests[service])
      if (entry.imageDigests[service] !== digests[service]) {
        throw new Error(`${name}.imageDigests.${service} differs from the release digest`)
      }
    }
    kinds.add(kind)
    return {
      kind,
      reference: entry.reference,
      recordedAt: entry.recordedAt,
      imageDigests: digests,
    }
  })
  const missing = REQUIRED_EVIDENCE.filter((kind) => !kinds.has(kind))
  if (missing.length > 0) {
    throw new Error(`release evidence is missing ${missing.join(", ")}`)
  }
  return parsed
}

export const validateFinalManifest = (
  value: unknown,
  options: {
    descriptorText?: string
    intermediateText?: string
    intermediate?: IntermediateManifest
  } = {}
): FinalManifest => {
  assertObject("final manifest", value)
  const keys = [
    "schemaVersion",
    "kind",
    "sealed",
    "descriptorSha256",
    "intermediateSha256",
    ...DESCRIPTOR_KEYS,
    "images",
    "evidence",
  ]
  assertStrictKeys("final manifest", value, keys)
  if (value.schemaVersion !== 1) throw new Error("final manifest schemaVersion must be 1")
  if (value.kind !== "final") throw new Error("manifest kind must be final")
  if (value.sealed !== true) throw new Error("final manifest must be sealed")
  const descriptor = descriptorFromFields(value)
  const descriptorSha256 = parseDescriptorHash(value.descriptorSha256)
  const intermediateSha256 = parseDescriptorHash(value.intermediateSha256, "intermediateSha256")
  const images = parseImages(value.images)
  if (descriptorSha256 !== descriptorDigest(descriptor)) {
    throw new Error("final manifest descriptor hash does not match its descriptor fields")
  }
  if (options.descriptorText !== undefined) {
    let parsed: unknown
    try {
      parsed = JSON.parse(options.descriptorText)
    } catch {
      throw new Error("release descriptor is not valid JSON")
    }
    const fromFile = createReleaseDescriptor(parsed)
    if (DESCRIPTOR_KEYS.some((key) => fromFile[key] !== descriptor[key])) {
      throw new Error("final manifest does not match the immutable descriptor")
    }
    if (sha256Digest(options.descriptorText) !== descriptorSha256) {
      throw new Error("release descriptor digest does not match the final manifest")
    }
  }
  let intermediate: IntermediateManifest | undefined = options.intermediate
  if (options.intermediateText !== undefined) {
    let parsed: unknown
    try {
      parsed = JSON.parse(options.intermediateText)
    } catch {
      throw new Error("intermediate manifest is not valid JSON")
    }
    intermediate = validateIntermediateManifest(parsed)
    if (sha256Digest(options.intermediateText) !== intermediateSha256) {
      throw new Error("intermediate manifest digest does not match the final manifest")
    }
  } else if (intermediate !== undefined) {
    intermediate = validateIntermediateManifest(intermediate)
    if (sha256Digest(serializeReleaseArtifact(intermediate)) !== intermediateSha256) {
      throw new Error("intermediate manifest digest does not match the final manifest")
    }
  }
  if (intermediate !== undefined) {
    if (intermediate.descriptorSha256 !== descriptorSha256) {
      throw new Error("final and intermediate manifests reference different descriptors")
    }
    for (const key of DESCRIPTOR_KEYS) {
      if (intermediate[key] !== value[key]) {
        throw new Error(`final and intermediate manifests differ in ${key}`)
      }
    }
    if (serializeReleaseArtifact(intermediate.images) !== serializeReleaseArtifact(images)) {
      throw new Error("final and intermediate image digests differ")
    }
  }
  const evidence = parseEvidence(value.evidence, images)
  return {
    schemaVersion: 1,
    kind: "final",
    sealed: true,
    descriptorSha256,
    intermediateSha256,
    ...descriptor,
    images,
    evidence,
  }
}

export const createFinalManifest = (input: {
  descriptor: ReleaseDescriptor
  descriptorSha256?: string
  intermediate: IntermediateManifest
  intermediateSha256?: string
  evidence: unknown
}): FinalManifest => {
  const descriptor = createReleaseDescriptor(input.descriptor)
  const descriptorSha256 = input.descriptorSha256 ?? descriptorDigest(descriptor)
  const intermediate = validateIntermediateManifest(input.intermediate)
  const intermediateSha256 =
    input.intermediateSha256 ?? sha256Digest(serializeReleaseArtifact(intermediate))
  return validateFinalManifest(
    {
      schemaVersion: 1,
      kind: "final",
      sealed: true,
      descriptorSha256,
      intermediateSha256,
      ...descriptor,
      images: intermediate.images,
      evidence: input.evidence,
    },
    { intermediate }
  )
}

export const serializeReleaseArtifact = (value: unknown): string =>
  `${JSON.stringify(value, null, 2)}\n`

export const manifestDigest = (value: unknown): string =>
  sha256Digest(serializeReleaseArtifact(value))

// Promotion consumes only pinned references; this helper is what a deploy should resolve.
export const promotionReferences = (
  manifest: IntermediateManifest | FinalManifest
): Record<ReleaseService, string> =>
  Object.fromEntries(
    RELEASE_SERVICES.map((service) => {
      const image = manifest.images[service]
      return [service, parseImageReference(`${image.repository}@${image.digest}`)]
    })
  ) as Record<ReleaseService, string>

export const verifyReleaseManifestFile = ({
  manifestPath,
  descriptorPath,
  intermediatePath,
}: {
  manifestPath: string
  descriptorPath?: string
  intermediatePath?: string
}): string => {
  const text = readFileSync(manifestPath, "utf8")
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error("release manifest is not valid JSON")
  }
  const kind = isRecord(value) ? value.kind : undefined
  let manifest: IntermediateManifest | FinalManifest
  if (kind === "intermediate") {
    if (intermediatePath !== undefined) {
      throw new Error("--intermediate is only for a final manifest")
    }
    const descriptorText =
      descriptorPath === undefined ? undefined : readFileSync(descriptorPath, "utf8")
    manifest = validateIntermediateManifest(
      value,
      descriptorText === undefined ? {} : { descriptorText }
    )
  } else if (kind === "final") {
    if (descriptorPath === undefined || intermediatePath === undefined) {
      throw new Error("final manifest verification requires --descriptor and --intermediate")
    }
    manifest = validateFinalManifest(value, {
      descriptorText: readFileSync(descriptorPath, "utf8"),
      intermediateText: readFileSync(intermediatePath, "utf8"),
    })
  } else {
    throw new Error("manifest kind must be intermediate or final")
  }
  // The digest is of the bytes, and the checks above are of what JSON.parse made of them. They only
  // speak of the same thing when nothing is repeated, reordered or left over.
  if (serializeReleaseArtifact(manifest) !== text) {
    throw new Error("release manifest is not in the form that the release writes")
  }
  return sha256Digest(text)
}

const CLI = () => {
  const [command, ...rest] = process.argv.slice(2)
  if (command !== "verify") {
    throw new Error(
      "usage: release-manifest.mts verify --manifest <path> [--descriptor <path> --intermediate <path>]"
    )
  }
  const args = parseOptions(rest, ["manifest", "descriptor", "intermediate"])
  const required = (name: string): string => {
    const value = args.get(name)
    if (value === undefined || value === "") throw new Error(`--${name} is required`)
    return value
  }
  const digest = verifyReleaseManifestFile({
    manifestPath: required("manifest"),
    ...(args.get("descriptor") ? { descriptorPath: args.get("descriptor") } : {}),
    ...(args.get("intermediate") ? { intermediatePath: args.get("intermediate") } : {}),
  })
  process.stdout.write(`${digest}\n`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    CLI()
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}
