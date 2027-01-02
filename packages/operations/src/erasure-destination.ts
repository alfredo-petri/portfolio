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
import type { S3ObjectStorage } from "./s3.ts"
import { erasureEnvelopeSchema, parseErasureEnvelope, type ErasureEnvelope } from "./formats.ts"
import { isUnreadable, pathExists } from "./path-exists.ts"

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
  // Keys that only hold a ciphertext: an export that was interrupted before its signed envelope.
  // They are never batches, but whoever restores must know that they exist.
  residues?(): Promise<string[]>
}

// Coverage instant written in the key of a batch, the only date an unsigned residue has.
export const coverageFromBatchKey = (key: string): number | null => {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})?Z-/.exec(key)
  if (!match) return null
  return Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
    Number(match[7] ?? "0")
  )
}

// A second signed envelope under the same key is kept beside the first one, with a number after it.
// It is evidence of a conflict and never a batch: a key in the storage has no such number.
export const baseKeyOf = (name: string): string =>
  /^([A-Za-z0-9_-]{1,160})\.[1-9][0-9]*$/.exec(name)?.[1] ?? name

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

// An upload interrupted before its signed envelope leaves only the ciphertext. As in the S3
// destination, it was never a batch; every other incomplete entry stays listed and is refused.
const isCiphertextResidue = (directory: string, key: string): boolean => {
  const path = join(directory, key)
  try {
    return (
      KEY_PATTERN.test(key) &&
      lstatSync(path).isDirectory() &&
      readdirSync(path).join() === CIPHERTEXT_FILE
    )
  } catch (error) {
    // What the system refuses to show could be either, and one that is in neither list is forgotten.
    if (isUnreadable(error)) throw error
    return false
  }
}

const validateKey = (key: string): string => {
  if (!KEY_PATTERN.test(key) || key.includes("..")) throw new Error("erasure object key is invalid")
  return key
}

export const newErasureBatchKey = (coverageAt: string): string => {
  const compact = coverageAt.replace(/[^A-Za-z0-9]/g, "")
  return `${compact}-${randomBytes(8).toString("hex")}`
}

export const createLocalErasureDestination = (
  directory: string,
  durability: Durability = fsDurability
): ErasureDestination => {
  // The directory is created on the first write, so opening a destination has no effect.
  const ensure = (): void => {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    ensurePrivateDirectory(directory)
    durability.syncDirectory(dirname(directory))
  }
  // Reading changes nothing, so a job may receive this directory read-only.
  const entries = (): string[] =>
    pathExists(directory)
      ? readdirSync(directory)
          .filter((entry) => !entry.startsWith("."))
          .sort()
      : []
  return {
    write: async (batch) => {
      const envelope = erasureEnvelopeSchema.parse(batch.envelope)
      const key = validateKey(newErasureBatchKey(envelope.coverageAt))
      ensure()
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
    list: async () => entries().filter((entry) => !isCiphertextResidue(directory, entry)),
    residues: async () => entries().filter((entry) => isCiphertextResidue(directory, entry)),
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

const PREFIX_PATTERN = /^[a-z0-9][a-z0-9-]*\/$/

const validatePrefix = (prefix: string): string => {
  if (!PREFIX_PATTERN.test(prefix) || prefix.includes("..")) {
    throw new Error("erasure object prefix is invalid")
  }
  return prefix
}

// R2/S3 destination with the same durable contract as the local one: each batch is a pair of
// objects under a unique key, both written with conditional If-None-Match. Partial attempts stay
// unlisted and expire through the bucket lifecycle (Spec 004, 8.1/T13/T14).
export const createS3ErasureDestination = (
  storage: S3ObjectStorage,
  prefix = "erasures/"
): ErasureDestination => {
  const validPrefix = validatePrefix(prefix)
  const envelopeKey = (key: string): string => `${validPrefix}${key}/${ENVELOPE_FILE}`
  const ciphertextKey = (key: string): string => `${validPrefix}${key}/${CIPHERTEXT_FILE}`
  const listFiles = async (): Promise<Map<string, Set<string>>> => {
    const files = new Map<string, Set<string>>()
    for (const objectKey of await storage.listKeys(validPrefix)) {
      const relative = objectKey.slice(validPrefix.length)
      const match = /^([A-Za-z0-9._-]+)\/(envelope\.json|ciphertext\.age)$/.exec(relative)
      if (!match) continue
      const batchKey = match[1]!
      if (!KEY_PATTERN.test(batchKey) || batchKey.includes("..")) continue
      files.set(batchKey, (files.get(batchKey) ?? new Set<string>()).add(match[2]!))
    }
    return files
  }
  return {
    write: async (batch) => {
      const envelope = erasureEnvelopeSchema.parse(batch.envelope)
      const key = validateKey(newErasureBatchKey(envelope.coverageAt))
      await storage.putObject(ciphertextKey(key), batch.ciphertext, { condition: true })
      await storage.putObject(
        envelopeKey(key),
        new TextEncoder().encode(JSON.stringify(envelope)),
        { condition: true }
      )
      return { key }
    },
    read: async (key) => {
      const valid = validateKey(key)
      const envelope = JSON.parse(
        new TextDecoder().decode(await storage.getObject(envelopeKey(valid)))
      )
      const ciphertext = await storage.getObject(ciphertextKey(valid))
      return { envelope, ciphertext }
    },
    list: async () => {
      return [...(await listFiles())]
        .filter(([, files]) => files.has(ENVELOPE_FILE) && files.has(CIPHERTEXT_FILE))
        .map(([batchKey]) => batchKey)
        .sort()
    },
    residues: async () => {
      return [...(await listFiles())]
        .filter(([, files]) => !files.has(ENVELOPE_FILE))
        .map(([batchKey]) => batchKey)
        .sort()
    },
  }
}
