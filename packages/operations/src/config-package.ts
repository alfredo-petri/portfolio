import { createHash } from "node:crypto"
import { lstatSync, readFileSync } from "node:fs"

import { encryptAge } from "./crypto.ts"
import { keyRefSchema } from "./formats.ts"
import {
  assertNoSigningPrivateKey,
  canonicalSigningPublicKey,
  CONFIG_PAYLOAD_TOO_LARGE,
  MAX_CONFIG_PAYLOAD_BYTES,
} from "./private-key-guard.ts"
import { isObjectConflictError, isObjectNotFoundError, type S3ObjectStorage } from "./s3.ts"
import { configPayloadSchema, type ConfigPayload } from "./restoration-config.ts"

export type ConfigPackage = {
  version: number
  sha256: string
  size: string
  key: string
  ciphertext: Uint8Array
}

export type UploadedConfigPackage = {
  version: number
  sha256: string
  size: string
  key: string
  status: "created" | "existing"
}

export const configPackageKey = (version: number): string => `config/config-v${version}.json.enc`

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

export const readConfigPayloadFile = (
  path: string,
  expectedUid: number | undefined = process.getuid?.()
): unknown => {
  let stat
  try {
    stat = lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EACCES") {
      throw new Error("config payload file is not readable by the container user")
    }
    throw new Error("config payload file is not a private regular file")
  }
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) {
    throw new Error("config payload file is not a private regular file")
  }
  if (expectedUid !== undefined && stat.uid !== expectedUid) {
    throw new Error(
      `config payload file is not owned by the container user (expected UID ${expectedUid})`
    )
  }
  // Indentation may double the size of the file, never more than this.
  if (stat.size > 4 * MAX_CONFIG_PAYLOAD_BYTES) throw new Error(CONFIG_PAYLOAD_TOO_LARGE)
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === "EACCES" ||
      (error as NodeJS.ErrnoException).code === "EPERM"
    ) {
      throw new Error("config payload file is not readable by the container user")
    }
    throw new Error("config payload file is not a private regular file")
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new Error("config payload file is not valid JSON")
  }
}

// signingPublicKeys has a closed format: every key is read as an Ed25519 public key and written back
// from the parsed key, under a reference with the same syntax the signed manifests use.
const withCanonicalPublicKeys = (payload: ConfigPayload): ConfigPayload => {
  if (payload.signingPublicKeys === undefined) return payload
  const signingPublicKeys: NonNullable<ConfigPayload["signingPublicKeys"]> = {}
  for (const [keyRef, entry] of Object.entries(payload.signingPublicKeys)) {
    if (!keyRefSchema.safeParse(keyRef).success) {
      throw new Error("config payload signing public key reference is invalid")
    }
    signingPublicKeys[keyRef] =
      typeof entry === "string"
        ? canonicalSigningPublicKey(entry)
        : { ...entry, publicKey: canonicalSigningPublicKey(entry.publicKey) }
  }
  return { ...payload, signingPublicKeys }
}

// Encrypts a validated configuration payload with the owner's public age recipient. Only the
// ciphertext, its SHA-256 and size are returned; clear secrets never leave this function (Spec 004,
// 8.1/B4). The package carries only public signing keys with their history; a private key is refused
// before any encryption or PUT.
export const createConfigPackage = async ({
  payload,
  ageRecipient,
}: {
  payload: unknown
  ageRecipient: string
}): Promise<ConfigPackage> => {
  const received: ConfigPayload = configPayloadSchema.parse(payload)
  if (!Number.isInteger(received.version) || received.version <= 0) {
    throw new Error("config version must be a positive integer")
  }
  assertNoSigningPrivateKey(received)
  const parsed = withCanonicalPublicKeys(received)
  const clear = new TextEncoder().encode(JSON.stringify(parsed))
  const ciphertext = await encryptAge(clear, ageRecipient)
  return {
    version: parsed.version,
    sha256: sha256(ciphertext),
    size: String(ciphertext.byteLength),
    key: configPackageKey(parsed.version),
    ciphertext,
  }
}

// Uploads config/config-v<N>.json.enc with a conditional PUT. A repeated identical package verifies
// the existing immutable object; different content for the same version fails closed.
export const uploadConfigPackage = async ({
  storage,
  payload,
  ageRecipient,
}: {
  storage: S3ObjectStorage
  payload: unknown
  ageRecipient: string
}): Promise<UploadedConfigPackage> => {
  const pkg = await createConfigPackage({ payload, ageRecipient })
  let status: "created" | "existing" = "created"
  try {
    await storage.putObject(pkg.key, pkg.ciphertext, { condition: true })
  } catch (error) {
    if (!isObjectConflictError(error)) throw error
    status = "existing"
    let existing: Uint8Array
    try {
      existing = await storage.getObject(pkg.key)
    } catch (readError) {
      if (isObjectNotFoundError(readError)) throw error
      throw readError
    }
    if (existing.byteLength !== pkg.ciphertext.byteLength || sha256(existing) !== pkg.sha256) {
      throw new Error("config package version already exists")
    }
  }
  const stored = await storage.getObject(pkg.key)
  if (
    stored.byteLength !== pkg.ciphertext.byteLength ||
    sha256(stored) !== pkg.sha256 ||
    String(stored.byteLength) !== pkg.size
  ) {
    throw new Error("stored config package differs from the encrypted package")
  }
  return {
    version: pkg.version,
    sha256: pkg.sha256,
    size: pkg.size,
    key: pkg.key,
    status,
  }
}
