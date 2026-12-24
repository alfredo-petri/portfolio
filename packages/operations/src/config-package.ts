import { createHash } from "node:crypto"

import { encryptAge } from "./crypto.ts"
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

// Encrypts a validated configuration payload with the owner's public age recipient. Only the
// ciphertext, its SHA-256 and size are returned; clear secrets never leave this function (Spec 004,
// 8.1/B4).
export const createConfigPackage = async ({
  payload,
  ageRecipient,
}: {
  payload: unknown
  ageRecipient: string
}): Promise<ConfigPackage> => {
  const parsed: ConfigPayload = configPayloadSchema.parse(payload)
  if (!Number.isInteger(parsed.version) || parsed.version <= 0) {
    throw new Error("config version must be a positive integer")
  }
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
    if (
      existing.byteLength !== pkg.ciphertext.byteLength ||
      sha256(existing) !== pkg.sha256
    ) {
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
