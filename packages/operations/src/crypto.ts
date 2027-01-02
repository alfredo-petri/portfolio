import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as signBytes,
  verify as verifyBytes,
} from "node:crypto"

import { Decrypter, Encrypter, generateX25519Identity, identityToRecipient } from "age-encryption"

export type AgeIdentity = { identity: string; recipient: string }
export type Ed25519KeyPair = { publicKey: string; privateKey: string }

export const generateAgeIdentity = async (): Promise<AgeIdentity> => {
  const identity = await generateX25519Identity()
  const recipient = await identityToRecipient(identity)
  return { identity, recipient }
}

export const ageRecipientOf = (identity: string): Promise<string> => identityToRecipient(identity)

export const encryptAge = async (plaintext: Uint8Array, recipient: string): Promise<Uint8Array> => {
  try {
    const encrypter = new Encrypter()
    encrypter.addRecipient(recipient)
    return await encrypter.encrypt(plaintext)
  } catch {
    // Never echo the recipient or the plaintext.
    throw new Error("age encryption failed")
  }
}

export const decryptAge = async (ciphertext: Uint8Array, identity: string): Promise<Uint8Array> => {
  try {
    const decrypter = new Decrypter()
    decrypter.addIdentity(identity)
    return await decrypter.decrypt(ciphertext)
  } catch {
    // Never echo the identity or plaintext on a failed decryption.
    throw new Error("age decryption failed")
  }
}

export const generateEd25519KeyPair = (): Ed25519KeyPair => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  return {
    publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    privateKey: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  }
}

export const ed25519PublicKeyFromPrivate = (privateKey: string): string => {
  try {
    const key = createPrivateKey({
      key: Buffer.from(privateKey, "base64"),
      format: "der",
      type: "pkcs8",
    })
    return createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64")
  } catch {
    throw new Error("ed25519 private key is invalid")
  }
}

const canonicalValue = (value: unknown): string => {
  if (value === null) return "null"
  if (typeof value === "boolean" || typeof value === "number") return JSON.stringify(value)
  if (typeof value === "string") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalValue(item)).join(",")}]`
  if (typeof value === "object") {
    const record = value as Record<string, unknown>
    const entries = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalValue(record[key])}`)
    return `{${entries.join(",")}}`
  }
  throw new Error("value cannot be canonicalized as JSON")
}

// Fixed key order so a signature covers the same bytes regardless of property insertion order.
export const canonicalJson = (value: unknown): string => canonicalValue(value)

const unsigned = (signed: Record<string, unknown>): Record<string, unknown> => {
  const { signature: _signature, ...rest } = signed
  return rest
}

export const signJson = <T extends Record<string, unknown>>(
  payload: T,
  privateKey: string
): T & { signature: string } => {
  const key = createPrivateKey({
    key: Buffer.from(privateKey, "base64"),
    format: "der",
    type: "pkcs8",
  })
  const signature = signBytes(
    null,
    Buffer.from(canonicalJson(unsigned(payload)), "utf8"),
    key
  ).toString("base64")
  return { ...unsigned(payload), signature } as T & { signature: string }
}

export const verifySignedJson = (
  signed: unknown,
  publicKey: string
): signed is Record<string, unknown> & { signature: string } => {
  if (typeof signed !== "object" || signed === null || Array.isArray(signed)) return false
  const record = signed as Record<string, unknown>
  if (typeof record.signature !== "string") return false
  let signature: Buffer
  try {
    signature = Buffer.from(record.signature, "base64")
  } catch {
    return false
  }
  if (signature.length !== 64) return false
  try {
    const key = createPublicKey({
      key: Buffer.from(publicKey, "base64"),
      format: "der",
      type: "spki",
    })
    return verifyBytes(null, Buffer.from(canonicalJson(unsigned(record)), "utf8"), key, signature)
  } catch {
    return false
  }
}
