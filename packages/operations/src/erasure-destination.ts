import { randomBytes } from "node:crypto"
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"

import { fsDurability, type Durability } from "./durability.ts"
import { erasureEnvelopeSchema, parseErasureEnvelope, type ErasureEnvelope } from "./formats.ts"

const KEY_PATTERN = /^[A-Za-z0-9._-]{1,160}$/
const ENVELOPE_FILE = "envelope.json"
const CIPHERTEXT_FILE = "ciphertext.age"

export type ErasureBatch = {
  envelope: ErasureEnvelope
  ciphertext: Uint8Array
}

export type StoredErasureBatch = {
  envelope: unknown
  ciphertext: Uint8Array
}

// Durable destination for the cumulative erasure batch. The local implementation below keeps two
// files per key; the P3q R2 adapter implements the same contract with conditional PUT.
export type ErasureDestination = {
  write(batch: ErasureBatch): Promise<{ key: string }>
  read(key: string): Promise<StoredErasureBatch>
  // Optional listing for local restoration and verification jobs; the R2 adapter implements the
  // same contract over a prefix. Keys are opaque object identifiers.
  list?(): Promise<string[]>
}

const ensurePrivateDirectory = (directory: string): void => {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)
}

const readPrivateFile = (path: string): Buffer => {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink())
    throw new Error("erasure object is not a regular file")
  if ((stat.mode & 0o077) !== 0) throw new Error("erasure object permissions are too broad")
  return readFileSync(path)
}

const writePrivateFile = (
  path: string,
  data: string | Uint8Array,
  durability: Durability
): void => {
  writeFileSync(path, data, { mode: 0o600, flag: "wx" })
  chmodSync(path, 0o600)
  durability.syncFile(path)
}

const validateKey = (key: string): string => {
  if (!KEY_PATTERN.test(key) || key.includes("..")) throw new Error("erasure object key is invalid")
  return key
}

const objectKey = (coverageAt: string): string => {
  const compact = coverageAt.replace(/[^A-Za-z0-9]/g, "")
  return `${compact}-${randomBytes(8).toString("hex")}`
}

export const createLocalErasureDestination = (
  directory: string,
  durability: Durability = fsDurability
): ErasureDestination => {
  ensurePrivateDirectory(directory)
  durability.syncDirectory(dirname(directory))
  return {
    write: async (batch) => {
      const envelope = erasureEnvelopeSchema.parse(batch.envelope)
      const key = validateKey(objectKey(envelope.coverageAt))
      const target = join(directory, key)
      mkdirSync(target, { mode: 0o700 })
      chmodSync(target, 0o700)
      try {
        writePrivateFile(join(target, ENVELOPE_FILE), JSON.stringify(envelope), durability)
        writePrivateFile(join(target, CIPHERTEXT_FILE), batch.ciphertext, durability)
        durability.syncDirectory(target)
        durability.syncDirectory(directory)
      } catch (error) {
        rmSync(target, { recursive: true, force: true })
        throw error
      }
      return { key }
    },
    read: async (key) => {
      const valid = validateKey(key)
      const target = join(directory, valid)
      const stat = lstatSync(target)
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error("erasure object directory is invalid")
      }
      if ((stat.mode & 0o077) !== 0) throw new Error("erasure object directory is not private")
      const envelope = JSON.parse(readPrivateFile(join(target, ENVELOPE_FILE)).toString("utf8"))
      const ciphertext = new Uint8Array(readPrivateFile(join(target, CIPHERTEXT_FILE)))
      return { envelope, ciphertext }
    },
    list: async () => {
      ensurePrivateDirectory(directory)
      return readdirSync(directory)
        .filter((entry) => !entry.startsWith("."))
        .sort()
    },
  }
}

export const verifyStoredErasureBatch = async ({
  destination,
  key,
  signingPublicKey,
}: {
  destination: ErasureDestination
  key: string
  signingPublicKey: string
}): Promise<ErasureEnvelope> => {
  const stored = await destination.read(key)
  return parseErasureEnvelope(stored.envelope, signingPublicKey, stored.ciphertext)
}
