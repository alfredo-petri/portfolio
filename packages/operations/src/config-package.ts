import { createHash, createPrivateKey, createPublicKey } from "node:crypto"
import { lstatSync, readFileSync } from "node:fs"

import { ed25519PublicKeyFromPrivate, encryptAge } from "./crypto.ts"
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

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex")

const canonicalPublicKey = (value: string): string | null => {
  const attempts: Array<() => ReturnType<typeof createPublicKey>> = [
    () =>
      createPublicKey({
        key: Buffer.from(value, "base64"),
        format: "der",
        type: "spki",
      }),
    () => createPublicKey(value),
  ]
  for (const attempt of attempts) {
    try {
      const key = attempt()
      if (key.asymmetricKeyType !== "ed25519") continue
      return key.export({ format: "der", type: "spki" }).toString("base64")
    } catch {
      // Try the next public key encoding.
    }
  }
  return null
}

const publicKeyFromPkcs8 = (der: Buffer): string | null => {
  try {
    const key = createPrivateKey({ key: der, format: "der", type: "pkcs8" })
    if (key.asymmetricKeyType !== "ed25519") return null
    return createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64")
  } catch {
    return null
  }
}

const publicKeyFromSeed = (seed: Buffer): string | null => {
  if (seed.length !== 32) return null
  return publicKeyFromPkcs8(Buffer.concat([PKCS8_ED25519_PREFIX, seed]))
}

const historyPublicKeys = (payload: ConfigPayload): Set<string> => {
  const keys = new Set<string>()
  const add = (value: unknown): void => {
    if (typeof value !== "string" || value === "") return
    keys.add(value)
    const canonical = canonicalPublicKey(value)
    if (canonical) keys.add(canonical)
  }
  for (const entry of Object.values(payload.signingPublicKeys ?? {})) {
    if (typeof entry === "string") add(entry)
    else add(entry.publicKey)
  }
  return keys
}

const looksLikePrivateKey = (
  value: string,
  historyKeys: ReadonlySet<string>,
  rejectAnyPkcs8: boolean
): boolean => {
  const rejects = (publicKey: string | null): boolean => {
    if (publicKey === null) return false
    if (rejectAnyPkcs8 || historyKeys.has(publicKey)) return true
    const canonical = canonicalPublicKey(publicKey)
    return canonical !== null && historyKeys.has(canonical)
  }
  if (value.includes("PRIVATE KEY")) {
    try {
      const key = createPrivateKey(value)
      if (key.asymmetricKeyType === "ed25519") {
        return rejects(
          createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64")
        )
      }
    } catch {
      // Not a PEM private key.
    }
    return false
  }
  if (value.trimStart().startsWith("{")) {
    try {
      const raw = JSON.parse(value) as Record<string, unknown>
      if (raw.kty === "OKP" && raw.crv === "Ed25519" && typeof raw.d === "string") {
        const seed = Buffer.from(raw.d, "base64url")
        const derived = publicKeyFromSeed(seed)
        if (derived !== null) {
          if (typeof raw.x !== "string") return rejects(derived)
          const x = raw.x
          const derivedUrl = Buffer.from(derived, "base64").toString("base64url")
          if (x === derivedUrl || rejects(derived)) return true
        }
      }
    } catch {
      // Not a JWK JSON string.
    }
  }
  const decoded: Buffer[] = []
  const tryDecode = (buffer: Buffer): void => {
    if (buffer.length === 0) return
    const publicKey = publicKeyFromPkcs8(buffer)
    if (publicKey !== null && rejectAnyPkcs8) {
      decoded.push(buffer)
      return
    }
    if (publicKey !== null && historyKeys.has(publicKey)) {
      decoded.push(buffer)
      return
    }
    if (buffer.length === 32) {
      const seedKey = publicKeyFromSeed(buffer)
      if (seedKey !== null) {
        const canonical = canonicalPublicKey(seedKey)
        if (historyKeys.has(seedKey) || (canonical !== null && historyKeys.has(canonical))) {
          decoded.push(buffer)
        }
      }
    }
  }
  tryDecode(Buffer.from(value, "base64"))
  tryDecode(Buffer.from(value, "base64url"))
  if (/^[0-9a-fA-F]+$/.test(value) && value.length % 2 === 0) {
    tryDecode(Buffer.from(value, "hex"))
  }
  if (value.length === 32 && [...value].every((character) => character.charCodeAt(0) <= 255)) {
    tryDecode(Buffer.from(value, "latin1"))
  }
  if (Buffer.byteLength(value, "utf8") === 32) tryDecode(Buffer.from(value, "utf8"))
  return decoded.length > 0
}

const assertNoSigningPrivateKey = (payload: ConfigPayload): void => {
  const historyKeys = historyPublicKeys(payload)
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      if (looksLikePrivateKey(value, historyKeys, true)) {
        throw new Error("config payload must not contain a signing private key")
      }
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (value !== null && typeof value === "object") {
      for (const nested of Object.values(value as Record<string, unknown>)) visit(nested)
    }
  }
  visit(payload)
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
  const parsed: ConfigPayload = configPayloadSchema.parse(payload)
  if (!Number.isInteger(parsed.version) || parsed.version <= 0) {
    throw new Error("config version must be a positive integer")
  }
  assertNoSigningPrivateKey(parsed)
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
