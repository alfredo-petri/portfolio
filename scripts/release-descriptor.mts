// Immutable pre-build release descriptor and build metadata validation (Spec 004, T01/T33).
// It uses only Node built-ins so the Dockerfile build stage and the host tests share one rule.
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

export const CANONICAL_ORIGIN = "https://alfredopetri.dev.br"
export const PRODUCT_REPOSITORY = "https://github.com/alfredo-petri/portfolio"
export const DEPLOYMENT_ENVIRONMENTS = [
  "production",
  "staging",
  "preview",
  "isolated",
  "development",
  "test",
] as const
export type DeploymentEnvironment = (typeof DEPLOYMENT_ENVIRONMENTS)[number]

export const RELEASE_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
export const COMMIT_PATTERN = /^[0-9a-f]{40}$/
export const MIGRATIONS_HASH_PATTERN = /^[0-9a-f]{32}$/
export const UTC_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.\d{1,9})?Z$/
export const CI_RUN_REF_PATTERN = /^[A-Za-z0-9._:/-]{1,200}$/
export const SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/

export type ReleaseDescriptor = {
  version: string
  commit: string
  publicOrigin: string
  deploymentEnvironment: DeploymentEnvironment
  createdAt: string
  migrationsHash: string
  ciRunRef: string
}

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

function assertString(name: string, value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${name} must be a non-empty string`)
  }
}

function assertUtcTimestamp(name: string, value: unknown): asserts value is string {
  assertString(name, value)
  if (!UTC_PATTERN.test(value) || Number.isNaN(Date.parse(value))) {
    throw new Error(`${name} must be a UTC timestamp`)
  }
}

export function assertReleaseVersion(name: string, value: unknown): asserts value is string {
  assertString(name, value)
  if (!RELEASE_VERSION_PATTERN.test(value)) {
    throw new Error(`${name} must be a release version without suffix`)
  }
}

export function assertCommitSha(name: string, value: unknown): asserts value is string {
  assertString(name, value)
  if (!COMMIT_PATTERN.test(value)) {
    throw new Error(`${name} must be a full lowercase 40-character commit SHA`)
  }
}

export function assertPublicOrigin(name: string, value: unknown): asserts value is string {
  assertString(name, value)
  if (value !== CANONICAL_ORIGIN) {
    throw new Error(`${name} must be the canonical origin ${CANONICAL_ORIGIN}`)
  }
}

export function assertDeploymentEnvironment(
  name: string,
  value: unknown
): asserts value is DeploymentEnvironment {
  if (
    typeof value !== "string" ||
    !(DEPLOYMENT_ENVIRONMENTS as readonly string[]).includes(value)
  ) {
    throw new Error(`${name} must be a deployment environment`)
  }
}

const parseDescriptorFields = (value: unknown): ReleaseDescriptor => {
  if (!isRecord(value)) throw new Error("release descriptor must be an object")
  const keys = Object.keys(value)
  const unexpected = keys.filter((key) => !(DESCRIPTOR_KEYS as readonly string[]).includes(key))
  if (unexpected.length > 0) {
    throw new Error(`release descriptor has unexpected field ${unexpected.join(", ")}`)
  }
  const missing = DESCRIPTOR_KEYS.filter((key) => !(key in value))
  if (missing.length > 0) {
    throw new Error(`release descriptor is missing field ${missing.join(", ")}`)
  }
  assertReleaseVersion("version", value.version)
  assertCommitSha("commit", value.commit)
  assertPublicOrigin("publicOrigin", value.publicOrigin)
  assertDeploymentEnvironment("deploymentEnvironment", value.deploymentEnvironment)
  assertUtcTimestamp("createdAt", value.createdAt)
  assertString("migrationsHash", value.migrationsHash)
  if (!MIGRATIONS_HASH_PATTERN.test(value.migrationsHash)) {
    throw new Error("migrationsHash must be a 32-character lowercase hexadecimal MD5 hash")
  }
  assertString("ciRunRef", value.ciRunRef)
  if (!CI_RUN_REF_PATTERN.test(value.ciRunRef)) {
    throw new Error("ciRunRef must be a safe reference without whitespace")
  }
  return {
    version: value.version,
    commit: value.commit,
    publicOrigin: value.publicOrigin,
    deploymentEnvironment: value.deploymentEnvironment,
    createdAt: value.createdAt,
    migrationsHash: value.migrationsHash,
    ciRunRef: value.ciRunRef,
  }
}

// Validates every input field and rejects missing/extra metadata, suffixes such as +local and
// short or uppercase commits.
export const createReleaseDescriptor = (input: unknown): ReleaseDescriptor =>
  parseDescriptorFields(input)

export const serializeReleaseDescriptor = (descriptor: ReleaseDescriptor): string =>
  `${JSON.stringify(parseDescriptorFields(descriptor), null, 2)}\n`

export const sha256Digest = (value: string | Uint8Array): string =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`

export const descriptorDigest = (descriptor: ReleaseDescriptor | string): string =>
  sha256Digest(typeof descriptor === "string" ? descriptor : serializeReleaseDescriptor(descriptor))

export const parseReleaseDescriptor = (text: string): ReleaseDescriptor => {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error("release descriptor is not valid JSON")
  }
  return parseDescriptorFields(value)
}

// Reads the exact file bytes so any mutation changes the returned digest.
export const readReleaseDescriptor = (
  path: string
): { descriptor: ReleaseDescriptor; text: string; digest: string } => {
  const text = readFileSync(path, "utf8")
  const descriptor = parseReleaseDescriptor(text)
  return { descriptor, text, digest: sha256Digest(text) }
}

export const writeReleaseDescriptor = (
  path: string,
  descriptor: ReleaseDescriptor
): { text: string; digest: string } => {
  const text = serializeReleaseDescriptor(descriptor)
  writeFileSync(path, text)
  return { text, digest: sha256Digest(text) }
}

export const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

export const webMetaVersion = (descriptor: ReleaseDescriptor): string => {
  const valid = parseDescriptorFields(descriptor)
  return `${valid.version}+${valid.commit}`
}

export type ReleaseIdentity = {
  commit: string
  createdAt: string
  ciRunRef: string
}

const validateIdentity = (identity: ReleaseIdentity): ReleaseIdentity => {
  assertCommitSha("commit", identity.commit)
  assertUtcTimestamp("createdAt", identity.createdAt)
  assertString("ciRunRef", identity.ciRunRef)
  if (!CI_RUN_REF_PATTERN.test(identity.ciRunRef)) {
    throw new Error("ciRunRef must be a safe reference without whitespace")
  }
  return identity
}

// Trusted CI run identity for the main artifact; it is never the synthetic PR fixture.
export const releaseIdentityFromCi = (
  env: NodeJS.ProcessEnv,
  now = new Date()
): ReleaseIdentity => {
  assertCommitSha("GITHUB_SHA", env.GITHUB_SHA)
  const runId = env.GITHUB_RUN_ID
  if (typeof runId !== "string" || !/^[1-9]\d*$/.test(runId)) {
    throw new Error("GITHUB_RUN_ID is required and must be a positive run ID")
  }
  const attempt = env.GITHUB_RUN_ATTEMPT
  if (typeof attempt !== "string" || !/^[1-9]\d*$/.test(attempt)) {
    throw new Error("GITHUB_RUN_ATTEMPT is required and must be a positive attempt")
  }
  return validateIdentity({
    commit: env.GITHUB_SHA,
    createdAt: now.toISOString(),
    ciRunRef: `github-actions:${runId}:attempt-${attempt}`,
  })
}

export const resolveReleaseIdentity = ({
  artifactOutput,
  env = process.env,
  fixture,
  now = new Date(),
}: {
  artifactOutput: boolean
  env?: NodeJS.ProcessEnv
  fixture: ReleaseIdentity
  now?: Date
}): ReleaseIdentity =>
  artifactOutput ? releaseIdentityFromCi(env, now) : validateIdentity(fixture)

// The options of a release command. One that the command does not know, or that is repeated, is
// refused: ignoring it would look as if it had been obeyed. So is one without a value, and no value
// starts as an option does, because it would hide the option that it is.
export const parseOptions = (
  args: readonly string[],
  known: readonly string[]
): ReadonlyMap<string, string> => {
  const options = new Map<string, string>()
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]
    const value = args[index + 1]
    if (!key?.startsWith("--")) throw new Error(`unexpected argument ${key ?? ""}`)
    const name = key.slice(2)
    if (!known.includes(name)) throw new Error(`unknown option ${key}`)
    if (!value || value.startsWith("--")) throw new Error(`option ${key} needs a value`)
    if (options.has(name)) throw new Error(`option ${key} is repeated`)
    options.set(name, value)
  }
  return options
}

// The same, for a command whose options have no value.
export const parseFlags = (
  args: readonly string[],
  known: readonly string[]
): ReadonlySet<string> => {
  const flags = new Set<string>()
  for (const flag of args) {
    if (!known.includes(flag)) throw new Error(`unknown option ${flag}`)
    if (flags.has(flag)) throw new Error(`option ${flag} is repeated`)
    flags.add(flag)
  }
  return flags
}

export const migrationsHashOf = (migrationsFolder: string): string => {
  const journal = JSON.parse(
    readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf8")
  ) as { entries?: { tag?: unknown }[] }
  const entries = journal.entries ?? []
  if (entries.length === 0) throw new Error("the migration journal has no entries")
  const hashes = entries.map((entry) => {
    if (typeof entry.tag !== "string") throw new Error("invalid migration journal entry")
    return createHash("sha256")
      .update(readFileSync(join(migrationsFolder, `${entry.tag}.sql`)).toString())
      .digest("hex")
  })
  return createHash("md5").update(hashes.join(",")).digest("hex")
}

export type ReleaseBuildArgs = {
  version: string
  commit: string
  publicOrigin: string
  deploymentEnvironment: DeploymentEnvironment
  createdAt: string
  migrationsHash: string
  ciRunRef: string
}

export const buildArgsFromDescriptor = (descriptor: ReleaseDescriptor): ReleaseBuildArgs => {
  const valid = parseDescriptorFields(descriptor)
  return {
    version: valid.version,
    commit: valid.commit,
    publicOrigin: valid.publicOrigin,
    deploymentEnvironment: valid.deploymentEnvironment,
    createdAt: valid.createdAt,
    migrationsHash: valid.migrationsHash,
    ciRunRef: valid.ciRunRef,
  }
}

// Used inside the Docker build stage: only the exact descriptor metadata matching the product
// manifest version is accepted. Values are validated, never echoed in errors.
export type ReleaseBuildMetadata = {
  version?: string
  commit?: string
  publicOrigin?: string
  deploymentEnvironment?: string
  createdAt?: string
  migrationsHash?: string
  ciRunRef?: string
  descriptorSha256?: string
}

const BUILD_METADATA_KEYS: readonly string[] = [...DESCRIPTOR_KEYS, "descriptorSha256"]

// Used inside the Docker build stage: every metadata argument and the migrations hash must match
// the descriptor file present in the build context byte for byte, and the product version.
export const validateBuildMetadata = (
  metadata: ReleaseBuildMetadata,
  productVersion: string,
  options: { descriptorPath: string; migrationsFolder: string }
): void => {
  const unexpected = Object.keys(metadata).filter((key) => !BUILD_METADATA_KEYS.includes(key))
  if (unexpected.length > 0) {
    throw new Error(`build metadata has unexpected field ${unexpected.join(", ")}`)
  }
  assertReleaseVersion("SERVICE_VERSION", metadata.version)
  assertReleaseVersion("product version", productVersion)
  if (metadata.version !== productVersion) {
    throw new Error("SERVICE_VERSION must equal the product version")
  }
  assertCommitSha("SERVICE_COMMIT_SHA", metadata.commit)
  assertPublicOrigin("PUBLIC_ORIGIN", metadata.publicOrigin)
  assertDeploymentEnvironment("DEPLOYMENT_ENVIRONMENT", metadata.deploymentEnvironment)
  assertUtcTimestamp("CREATED_AT", metadata.createdAt)
  assertString("MIGRATIONS_HASH", metadata.migrationsHash)
  if (!MIGRATIONS_HASH_PATTERN.test(metadata.migrationsHash)) {
    throw new Error("migrationsHash must be a 32-character lowercase hexadecimal MD5 hash")
  }
  assertString("CI_RUN_REF", metadata.ciRunRef)
  if (!CI_RUN_REF_PATTERN.test(metadata.ciRunRef)) {
    throw new Error("ciRunRef must be a safe reference without whitespace")
  }
  if (
    typeof metadata.descriptorSha256 !== "string" ||
    !SHA256_PATTERN.test(metadata.descriptorSha256)
  ) {
    throw new Error("DESCRIPTOR_SHA256 must be a sha256 digest")
  }
  const actual = readReleaseDescriptor(options.descriptorPath)
  if (metadata.descriptorSha256 !== actual.digest) {
    throw new Error("DESCRIPTOR_SHA256 does not match the release descriptor digest")
  }
  const mismatches: [keyof ReleaseDescriptor, string, unknown][] = [
    ["version", "SERVICE_VERSION", metadata.version],
    ["commit", "SERVICE_COMMIT_SHA", metadata.commit],
    ["publicOrigin", "PUBLIC_ORIGIN", metadata.publicOrigin],
    ["deploymentEnvironment", "DEPLOYMENT_ENVIRONMENT", metadata.deploymentEnvironment],
    ["createdAt", "CREATED_AT", metadata.createdAt],
    ["migrationsHash", "migrationsHash", metadata.migrationsHash],
    ["ciRunRef", "ciRunRef", metadata.ciRunRef],
  ]
  for (const [field, name, value] of mismatches) {
    if (value !== actual.descriptor[field]) {
      throw new Error(`${name} does not match the release descriptor`)
    }
  }
  const computedMigrationsHash = migrationsHashOf(options.migrationsFolder)
  if (
    actual.descriptor.migrationsHash !== computedMigrationsHash ||
    metadata.migrationsHash !== computedMigrationsHash
  ) {
    throw new Error("migrationsHash does not match the repository migrations hash")
  }
}

const COMMAND_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  generate: [
    "out",
    "version",
    "commit",
    "public-origin",
    "deployment-environment",
    "created-at",
    "migrations-hash",
    "ci-run-ref",
  ],
  "verify-build": [
    "root",
    "descriptor",
    "version",
    "commit",
    "origin",
    "deployment-environment",
    "created-at",
    "migrations-hash",
    "ci-run-ref",
    "descriptor-sha256",
  ],
}

const CLI = () => {
  const [command = "", ...rest] = process.argv.slice(2)
  const known = COMMAND_OPTIONS[command]
  if (!known) throw new Error("usage: release-descriptor.mts generate|verify-build ...")
  const args = parseOptions(rest, known)
  const required = (name: string): string => {
    const value = args.get(name)
    if (value === undefined || value === "") throw new Error(`--${name} is required`)
    return value
  }
  const root = resolve(import.meta.dirname, "..")
  if (command === "generate") {
    const product = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      version: string
    }
    const descriptor = createReleaseDescriptor({
      version: args.get("version") ?? product.version,
      commit: required("commit"),
      publicOrigin: args.get("public-origin") ?? CANONICAL_ORIGIN,
      deploymentEnvironment: args.get("deployment-environment") ?? "production",
      createdAt: args.get("created-at") ?? new Date().toISOString(),
      migrationsHash:
        args.get("migrations-hash") ?? migrationsHashOf(join(root, "packages/db/migrations")),
      ciRunRef: required("ci-run-ref"),
    })
    const output = resolve(required("out"))
    const written = writeReleaseDescriptor(output, descriptor)
    process.stdout.write(`${written.digest}\n`)
    return
  }
  const projectRoot = resolve(args.get("root") ?? root)
  const product = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8")) as {
    version: string
  }
  validateBuildMetadata(
    {
      version: args.get("version"),
      commit: args.get("commit"),
      publicOrigin: args.get("origin"),
      deploymentEnvironment: args.get("deployment-environment"),
      createdAt: args.get("created-at"),
      migrationsHash: args.get("migrations-hash"),
      ciRunRef: args.get("ci-run-ref"),
      descriptorSha256: args.get("descriptor-sha256"),
    },
    product.version,
    {
      descriptorPath: resolve(required("descriptor")),
      migrationsFolder: join(projectRoot, "packages/db/migrations"),
    }
  )
  process.stdout.write("release metadata verified\n")
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    CLI()
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}
