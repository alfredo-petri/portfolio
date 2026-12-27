import { createHash } from "node:crypto"
import { lstatSync, readdirSync, readFileSync, renameSync } from "node:fs"
import { join } from "node:path"

import { isNewerEnvelope, verifiedEnvelope } from "./backup-download.ts"
import { toUtcTimestamp } from "./clock.ts"
import { canonicalJson } from "./crypto.ts"
import { fsDurability } from "./durability.ts"
import { coverageFromBatchKey, createLocalErasureDestination } from "./erasure-destination.ts"
import { directoryIdentity } from "./filesystem-isolation.ts"
import { erasureEnvelopeSchema, verifyErasureEnvelope, type ErasureEnvelope } from "./formats.ts"
import { acquireOperationLock } from "./lock.ts"
import { appendPrivateLine, ensurePrivateDirectory } from "./private-files.ts"
import { isUncovered, type BatchResidue } from "./residues.ts"
import { restorationPaths } from "./restoration-files.ts"
import { retryTransient, type S3ObjectStorage } from "./s3.ts"
import type { SigningPublicKeys } from "./signing-keys.ts"
import { pathExists } from "./path-exists.ts"

const KINDS = ["erasures", "hold"] as const
type Kind = (typeof KINDS)[number]
const NAME = /^(erasures|hold)\/([A-Za-z0-9_-]{1,160})$/

// What a damaged batch claims about itself. Nothing here is trusted: it only makes the coverage
// check stricter.
const claimsOf = (
  directory: string,
  key: string
): Pick<BatchResidue, "coverageAt" | "sequence"> => {
  let envelope: ErasureEnvelope | null = null
  try {
    const raw: unknown = JSON.parse(readFileSync(join(directory, "envelope.json"), "utf8"))
    envelope = erasureEnvelopeSchema.safeParse(raw).data ?? null
  } catch {
    // Missing or truncated: only the name says when it was made.
  }
  const instants = [coverageFromBatchKey(key), envelope && Date.parse(envelope.coverageAt)].filter(
    (value) => value !== null
  )
  return {
    coverageAt: instants.length === 0 ? null : Math.max(...instants),
    sequence: envelope?.sequence ?? null,
  }
}

export const listRejectedBatches = (root: string): BatchResidue[] => {
  const { rejected } = restorationPaths(root)
  return KINDS.flatMap((kind) => {
    const directory = join(rejected, kind)
    if (!pathExists(directory)) return []
    return readdirSync(directory)
      .sort()
      .map((key) => ({
        source: "rejected" as const,
        key: `${kind}/${key}`,
        ...claimsOf(join(directory, key), key),
      }))
  })
}

const readBatch = (directory: string): { raw: unknown; ciphertext: Uint8Array } | null => {
  try {
    return {
      raw: JSON.parse(readFileSync(join(directory, "envelope.json"), "utf8")),
      ciphertext: new Uint8Array(readFileSync(join(directory, "ciphertext.age"))),
    }
  } catch {
    return null
  }
}

// Only a batch that no key could make valid is damaged. A missing, expired or revoked key is a
// question about the keys, and the batch may be perfect.
const isDamaged = (directory: string, signingPublicKeys: SigningPublicKeys): boolean => {
  const batch = readBatch(directory)
  if (batch === null) return true
  const parsed = erasureEnvelopeSchema.safeParse(batch.raw)
  if (!parsed.success) return true
  const { keyRef, ciphertextSha256, ciphertextSize } = parsed.data
  const digest = createHash("sha256").update(batch.ciphertext).digest("hex")
  if (digest !== ciphertextSha256 || String(batch.ciphertext.byteLength) !== ciphertextSize) {
    return true
  }
  const entry = signingPublicKeys[keyRef]
  if (entry === undefined) throw new Error("erasure batch signing key is not in the inventory")
  return !verifyErasureEnvelope(batch.raw, typeof entry === "string" ? entry : entry.publicKey)
}

export type SetAsideResult = { summary: string[]; confirmationCode: string; executed: boolean }

// Takes a damaged batch out of the union, which it blocks, when the storage no longer has it to
// replace the copy. The files are kept as evidence, and the restoration still counts what the batch
// claimed as an interval without coverage unless a valid one reaches it.
export const setAsideBatch = async ({
  storage,
  target,
  directory,
  name,
  signingPublicKeys,
  confirmationCode,
}: {
  storage: S3ObjectStorage
  target: { endpoint: string; bucket: string }
  directory: string
  name: string
  signingPublicKeys: SigningPublicKeys
  confirmationCode?: string
}): Promise<SetAsideResult> => {
  const match = NAME.exec(name)
  if (!match) throw new Error("erasure batch must be named as <erasures|hold>/<key>")
  const kind = match[1] as Kind
  const key = match[2]!
  const paths = restorationPaths(directory)
  const lock = await acquireOperationLock(paths.state)
  try {
    const source = join(paths[kind], key)
    if (lstatSync(source, { throwIfNoEntry: false })?.isDirectory() !== true) {
      throw new Error(`erasure batch ${name} is not in the working directory`)
    }
    if (!isDamaged(source, signingPublicKeys)) {
      throw new Error(`erasure batch ${name} is not damaged and stays in the union`)
    }
    // With only a part of it there, downloading again gives the same: under its lock, what is left of
    // a damaged batch stays in the storage for months.
    const stored = await retryTransient(() => storage.listKeys(`${name}/`))
    if (["envelope.json", "ciphertext.age"].every((file) => stored.includes(`${name}/${file}`))) {
      throw new Error(`erasure batch ${name} is still in the storage; download it again`)
    }
    let latest: { name: string; envelope: ErasureEnvelope } | null = null
    for (const other of KINDS) {
      const destination = createLocalErasureDestination(paths[other])
      for (const candidate of await destination.list!()) {
        const batch = readBatch(join(paths[other], candidate))
        const envelope = batch && verifiedEnvelope(batch.raw, signingPublicKeys, batch.ciphertext)
        if (envelope && (latest === null || isNewerEnvelope(envelope, latest.envelope))) {
          latest = { name: `${other}/${candidate}`, envelope }
        }
      }
    }
    const residue: BatchResidue = { source: "rejected", key: name, ...claimsOf(source, key) }
    const files = readdirSync(source)
      .sort()
      .map((file) => {
        const bytes = readFileSync(join(source, file))
        return { file, sha256: createHash("sha256").update(bytes).digest("hex") }
      })
    const covered = !isUncovered(residue, latest?.envelope ?? null)
    const summary = [
      `set aside: ${name}`,
      `claims: coverage=${residue.coverageAt === null ? "unknown" : new Date(residue.coverageAt).toISOString()} sequence=${residue.sequence ?? "unknown"}`,
      latest === null
        ? "latest valid batch: none"
        : `latest valid batch: ${latest.name} coverage=${latest.envelope.coverageAt} sequence=${latest.envelope.sequence}`,
      covered
        ? "covered: the latest valid batch is newer and does not go back in the sequence, so an intact registry gave it everything that this one had"
        : "NOT covered: the restoration will require a new final export or, after a total loss, the acceptance of the owner",
    ]
    const { dev, ino, birthtime } = directoryIdentity(paths.state)!
    const code = createHash("sha256")
      .update(
        canonicalJson({
          version: 1,
          action: "erasure-batch.set-aside",
          directory: { path: paths.state, dev, ino, birthtime },
          target,
          signingPublicKeys,
          name,
          files,
          latest,
          summary,
        })
      )
      .digest("hex")
      .slice(0, 12)
    if (confirmationCode === undefined) return { summary, confirmationCode: code, executed: false }
    if (confirmationCode !== code) {
      throw new Error("erasure batch confirmation code does not match; run --dry-run again")
    }
    const destination = join(paths.rejected, kind)
    ensurePrivateDirectory(paths.rejected)
    ensurePrivateDirectory(destination)
    if (pathExists(join(destination, key))) {
      throw new Error(`erasure batch ${name} was already set aside; keep both copies apart`)
    }
    const record = (result: "started" | "completed"): void =>
      appendPrivateLine(
        paths.state,
        "audit.jsonl",
        {
          action: "erasure-batch.set-aside",
          batch: name,
          files,
          claims: { coverageAt: residue.coverageAt, sequence: residue.sequence },
          latest: latest?.name ?? null,
          covered,
          result,
          occurredAt: toUtcTimestamp(new Date()),
        },
        fsDurability
      )
    record("started")
    renameSync(source, join(destination, key))
    fsDurability.syncDirectory(destination)
    fsDurability.syncDirectory(paths[kind])
    record("completed")
    return { summary, confirmationCode: code, executed: true }
  } finally {
    lock.release()
  }
}
