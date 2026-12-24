import { createHash } from "node:crypto"
import { lstatSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { z } from "zod"

import { decryptAge } from "./crypto.ts"
import { decimalSchema, sha256Schema, type BackupManifest } from "./formats.ts"
import { signingPublicKeysSchema } from "./signing-keys.ts"

const CONFIG_FILE_PATTERN = /^config-v([1-9][0-9]*)\.json\.enc$/

export const configPayloadSchema = z.strictObject({
  version: z.number().int().positive(),
  secrets: z.record(z.string(), z.string()),
  signingPublicKeys: z.union([signingPublicKeysSchema, z.array(z.unknown())]).optional(),
})

export type ConfigPayload = z.infer<typeof configPayloadSchema>

export type ConfigInventoryEntry = {
  sha256: string
  size: string
}

// Owner-maintained inventory of published config ciphertexts (Spec 004, 8.1). It is independent of
// the backup and of the bucket listing and records every rotation or revocation.
export type ConfigInventory = {
  activeVersion: number
  minimumVersion: number
  pendingPublication?: boolean
  packages: Record<string, ConfigInventoryEntry>
}

export type ConfigRestorationOptions = {
  directory: string
  inventory: ConfigInventory
}

export type ActiveRestoredConfig = {
  version: number
  payload: ConfigPayload
}

const readPrivateFile = (path: string): Buffer => {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink())
    throw new Error("config package is not a regular file")
  if ((stat.mode & 0o077) !== 0) throw new Error("config package permissions are too broad")
  return readFileSync(path)
}

export const configPackageSha256 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex")

export const verifyConfigIntegrity = ({
  directory,
  version,
  sha256,
  size,
}: {
  directory: string
  version: number
  sha256: string
  size: string
}): Uint8Array => {
  sha256Schema.parse(sha256)
  decimalSchema.parse(size)
  if (!Number.isInteger(version) || version <= 0) throw new Error("config version is invalid")
  const files = new Set(
    // Only the canonical file name is accepted: no traversal or alternate casing.
    readdirSync(directory).filter((entry) => CONFIG_FILE_PATTERN.test(entry))
  )
  const filename = `config-v${version}.json.enc`
  if (!files.has(filename)) {
    throw new Error(`config package v${version} is missing`)
  }
  const ciphertext = new Uint8Array(readPrivateFile(join(directory, filename)))
  if (String(ciphertext.byteLength) !== size || configPackageSha256(ciphertext) !== sha256) {
    throw new Error(`config package v${version} integrity check failed`)
  }
  return ciphertext
}

const parseInventoryEntry = (inventory: ConfigInventory, version: number): ConfigInventoryEntry => {
  const entry = inventory.packages[String(version)]
  if (!entry) throw new Error(`config package v${version} is not in the owner inventory`)
  return { sha256: sha256Schema.parse(entry.sha256), size: decimalSchema.parse(entry.size) }
}

// Validates the historical ciphertext referenced by the backup manifest and selects only the current
// valid config version from the external owner inventory. It never falls back to an older version
// when a newer rotation or revocation is pending, missing or tampered (Spec 004, 8.1, T31/T41).
export const validateConfigForRestoration = async ({
  manifest,
  config,
  ageIdentity,
}: {
  manifest: BackupManifest
  config: ConfigRestorationOptions
  ageIdentity: string
}): Promise<ActiveRestoredConfig> => {
  const { inventory, directory } = config
  if (!Number.isInteger(inventory.activeVersion) || inventory.activeVersion <= 0) {
    throw new Error("active config version is invalid")
  }
  if (!Number.isInteger(inventory.minimumVersion) || inventory.minimumVersion <= 0) {
    throw new Error("minimum config version is invalid")
  }
  if (inventory.pendingPublication === true) {
    throw new Error("a config rotation or revocation is pending publication")
  }
  if (inventory.activeVersion < inventory.minimumVersion) {
    throw new Error("active config version is older than the last rotation or revocation")
  }
  if (inventory.activeVersion < manifest.configVersion) {
    throw new Error("active config version is older than the backup configuration")
  }

  // Historical integrity: the ciphertext of the version recorded in the signed manifest must exist
  // and match its recorded hash and size. It is not installed or decrypted.
  const historical = parseInventoryEntry(inventory, manifest.configVersion)
  if (historical.sha256 !== manifest.configSha256 || historical.size !== manifest.configSize) {
    throw new Error("historical config inventory differs from the backup manifest")
  }
  verifyConfigIntegrity({
    directory,
    version: manifest.configVersion,
    sha256: manifest.configSha256,
    size: manifest.configSize,
  })

  const active = parseInventoryEntry(inventory, inventory.activeVersion)
  const ciphertext = verifyConfigIntegrity({
    directory,
    version: inventory.activeVersion,
    sha256: active.sha256,
    size: active.size,
  })
  let raw: unknown
  try {
    const clear = await decryptAge(ciphertext, ageIdentity)
    raw = JSON.parse(new TextDecoder().decode(clear))
  } catch {
    throw new Error("active config package could not be decrypted")
  }
  const payload = configPayloadSchema.parse(raw)
  if (payload.version !== inventory.activeVersion) {
    throw new Error("active config package version does not match the owner inventory")
  }
  return { version: inventory.activeVersion, payload }
}
