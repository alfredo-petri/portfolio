import { createHash } from "node:crypto"
import { lstatSync, readdirSync, readFileSync, renameSync } from "node:fs"
import { basename, join } from "node:path"

import {
  getIfPresent,
  isNewerEnvelope,
  isReplaceable,
  parseJson,
  readPlaces,
  verifiedEnvelope,
} from "./batch-acquisition.ts"
import { toUtcTimestamp } from "./clock.ts"
import { canonicalJson } from "./crypto.ts"
import { fsDurability } from "./durability.ts"
import {
  baseKeyOf,
  coverageFromBatchKey,
  createLocalErasureDestination,
} from "./erasure-destination.ts"
import { directoryIdentity } from "./filesystem-isolation.ts"
import {
  erasureEnvelopeSchema,
  signedContentOf,
  verifyErasureEnvelope,
  type ErasureEnvelope,
} from "./formats.ts"
import { acquireOperationLock } from "./lock.ts"
import { appendPrivateLine, ensurePrivateDirectory } from "./private-files.ts"
import { isUncovered, nextRejectedCopy, readParts, type BatchResidue } from "./residues.ts"
import { restorationPaths } from "./restoration-files.ts"
import { retryTransient, type S3ObjectStorage } from "./s3.ts"
import type { SigningPublicKeys } from "./signing-keys.ts"
import { pathExists } from "./path-exists.ts"

const KINDS = ["erasures", "hold", "local"] as const
type Kind = (typeof KINDS)[number]
// With a number after the key, one of the versions of a batch that has more than one.
const NAME = /^(erasures|hold|local)\/([A-Za-z0-9_-]{1,160}(?:\.[1-9][0-9]*)?)$/

// What a damaged batch claims about itself. Without a signature that verifies, nothing here is
// trusted: it only makes the coverage check stricter.
const claimsOf = (
  directory: string,
  key: string,
  signingPublicKeys: SigningPublicKeys
): Omit<BatchResidue, "source" | "key"> => {
  const raw = parseJson(readParts(directory).envelope)
  const envelope = erasureEnvelopeSchema.safeParse(raw).data ?? null
  const instants = [coverageFromBatchKey(key), envelope && Date.parse(envelope.coverageAt)].filter(
    (value) => value !== null
  )
  return {
    coverageAt: instants.length === 0 ? null : Math.max(...instants),
    sequence: envelope?.sequence ?? null,
    ...(verifiedEnvelope(raw, signingPublicKeys) === null ? {} : { verified: true }),
  }
}

export const listRejectedBatches = (
  root: string,
  signingPublicKeys: SigningPublicKeys = {}
): BatchResidue[] => {
  const { rejected } = restorationPaths(root)
  return KINDS.flatMap((kind) => {
    const directory = join(rejected, kind)
    if (!pathExists(directory)) return []
    return readdirSync(directory)
      .sort()
      .map((key) => ({
        source: "rejected" as const,
        key: `${kind}/${key}`,
        ...claimsOf(join(directory, key), key, signingPublicKeys),
      }))
  })
}

// Only a batch that no key could make valid is damaged. A missing, expired or revoked key is a
// question about the keys, and the batch may be perfect. Null when the inventory does not have it.
const isDamaged = (directory: string, signingPublicKeys: SigningPublicKeys): boolean | null => {
  const { envelope, ciphertext } = readParts(directory)
  const raw = parseJson(envelope)
  const claims = erasureEnvelopeSchema.safeParse(raw)
  if (!claims.success || ciphertext === null) return true
  const { keyRef, ciphertextSha256, ciphertextSize } = claims.data
  const digest = createHash("sha256").update(ciphertext).digest("hex")
  if (digest !== ciphertextSha256 || String(ciphertext.byteLength) !== ciphertextSize) return true
  const entry = signingPublicKeys[keyRef]
  if (entry === undefined) return null
  return !verifyErasureEnvelope(raw, typeof entry === "string" ? entry : entry.publicKey)
}

type Version = { name: string; envelope: ErasureEnvelope | null; files: Array<string | null> }
// Everything that the working directory has under the key of a batch, except the one that leaves. Only
// a complete batch that verifies has an envelope here.
const otherVersionsOf = async (
  root: string,
  name: string,
  signingPublicKeys: SigningPublicKeys
): Promise<Version[]> => {
  const base = baseKeyOf(basename(name))
  const versions: Version[] = []
  for (const kind of KINDS) {
    const directory = restorationPaths(root)[kind]
    for (const key of await createLocalErasureDestination(directory).list!()) {
      if (baseKeyOf(key) !== base || `${kind}/${key}` === name) continue
      const { envelope, ciphertext } = readParts(join(directory, key))
      versions.push({
        name: `${kind}/${key}`,
        envelope:
          ciphertext && verifiedEnvelope(parseJson(envelope), signingPublicKeys, ciphertext),
        files: [envelope, ciphertext].map(
          (bytes) => bytes && createHash("sha256").update(bytes).digest("hex")
        ),
      })
    }
  }
  return versions
}

const describeVersion = ({ name, envelope }: Version): string =>
  `${name} (${envelope === null ? "not valid" : `valid, sequence=${envelope.sequence}`})`

// Two objects with the right names may be empty or damaged, and another version only adds a
// conflict: neither repairs this copy.
const isRepairedAt = async (
  storage: S3ObjectStorage,
  objects: readonly string[],
  place: string,
  source: string,
  signingPublicKeys: SigningPublicKeys
): Promise<boolean> => {
  const [envelopeKey, ciphertextKey] = [`${place}/envelope.json`, `${place}/ciphertext.age`]
  if (!objects.includes(envelopeKey) || !objects.includes(ciphertextKey)) return false
  const envelope = await getIfPresent(storage, envelopeKey)
  const ciphertext = await getIfPresent(storage, ciphertextKey)
  const stored = ciphertext && verifiedEnvelope(parseJson(envelope), signingPublicKeys, ciphertext)
  if (!stored) return false
  const kept = readParts(source).envelope
  const claims = erasureEnvelopeSchema.safeParse(parseJson(kept)).data
  return (
    isReplaceable(kept, signingPublicKeys) ||
    (claims !== undefined && signedContentOf(claims) === signedContentOf(stored))
  )
}

export type SetAsideResult = { summary: string[]; confirmationCode: string; executed: boolean }

// Takes a damaged batch out of the union, which it blocks, when the storage no longer has it to
// replace the copy, or one of two versions that verify, when the other one stays. The files are kept as evidence, and the restoration still counts what the batch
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
  if (!match) throw new Error("erasure batch must be named as <erasures|hold|local>/<key>")
  const kind = match[1] as Kind
  const key = match[2]!
  const paths = restorationPaths(directory)
  const lock = await acquireOperationLock(paths.state)
  try {
    const source = join(paths[kind], key)
    if (lstatSync(source, { throwIfNoEntry: false })?.isDirectory() !== true) {
      throw new Error(`erasure batch ${name} is not in the working directory`)
    }
    // It is not in the union, and taking it away would only hide that it exists.
    if ((await createLocalErasureDestination(paths[kind]).residues!()).includes(key)) {
      throw new Error(`erasure batch ${name} never had its envelope; only a newer batch covers it`)
    }
    // An intact batch only leaves for another version of it that is as good and says something else.
    // A copy that differs because it is damaged blocks the restoration, and it is the one to take away.
    const versions = await otherVersionsOf(directory, name, signingPublicKeys)
    const damaged = isDamaged(source, signingPublicKeys)
    if (damaged !== true) {
      const own = signedContentOf(
        erasureEnvelopeSchema.parse(parseJson(readParts(source).envelope))
      )
      const isAlternative = ({ envelope }: Version): boolean =>
        envelope !== null && signedContentOf(envelope) !== own
      if (!versions.some(isAlternative)) {
        throw new Error(
          damaged === null
            ? "erasure batch signing key is not in the inventory"
            : `erasure batch ${name} is not damaged and stays in the union`
        )
      }
    }
    // With only a part of it there, downloading again gives the same: under its lock, what is left of
    // a damaged batch stays in the storage for months. The batches of the host are not in the storage,
    // and each download reads them again.
    if (damaged === true && kind !== "local") {
      const objects = await retryTransient(() => storage.listKeys(`${kind}/`))
      for (const place of readPlaces(source, `${kind}/${baseKeyOf(key)}`)) {
        if (await isRepairedAt(storage, objects, place, source, signingPublicKeys)) {
          throw new Error(`erasure batch ${name} is still in the storage; download it again`)
        }
      }
    }
    let latest: { name: string; envelope: ErasureEnvelope } | null = null
    for (const other of KINDS) {
      const destination = createLocalErasureDestination(paths[other])
      for (const candidate of await destination.list!()) {
        if (`${other}/${candidate}` === name) continue
        const parts = readParts(join(paths[other], candidate))
        const envelope =
          parts.ciphertext &&
          verifiedEnvelope(parseJson(parts.envelope), signingPublicKeys, parts.ciphertext)
        if (envelope && (latest === null || isNewerEnvelope(envelope, latest.envelope))) {
          latest = { name: `${other}/${candidate}`, envelope }
        }
      }
    }
    const residue: BatchResidue = {
      ...{ source: "rejected", key: name },
      ...claimsOf(source, key, signingPublicKeys),
    }
    const files = readdirSync(source)
      .sort()
      .map((file) => {
        const bytes = readFileSync(join(source, file))
        return { file, sha256: createHash("sha256").update(bytes).digest("hex") }
      })
    const covered = !isUncovered(residue, latest?.envelope ?? null)
    const summary = [
      `set aside: ${name}`,
      `claims: coverage=${residue.coverageAt === null ? "unknown" : new Date(residue.coverageAt).toISOString()} sequence=${residue.sequence ?? "unknown"}${residue.sequence !== null && residue.verified !== true ? " (its signature does not verify)" : ""}`,
      `other versions of it: ${versions.map(describeVersion).join(", ") || "none"}`,
      latest === null
        ? "latest valid batch: none"
        : `latest valid batch: ${latest.name} coverage=${latest.envelope.coverageAt} sequence=${latest.envelope.sequence}`,
      covered
        ? "covered: the latest valid batch is newer and does not go back in the sequence, so an intact registry gave it everything that this one had"
        : "NOT covered: only a final export of the original database, made after it, or, after a total loss, the acceptance of the owner answers for what it had",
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
          // What lets this one leave, and what stays beside it, also when the latest is another batch.
          versions,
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
    // Another version of a batch that was already set aside is another decision, with its own copy.
    const copy = nextRejectedCopy(destination, baseKeyOf(key))
    const record = (result: "started" | "completed"): void =>
      appendPrivateLine(
        paths.state,
        "audit.jsonl",
        {
          action: "erasure-batch.set-aside",
          batch: name,
          files,
          copy: basename(copy),
          claims: {
            coverageAt: residue.coverageAt,
            sequence: residue.sequence,
            verified: residue.verified === true,
          },
          versions: versions.map(({ name, envelope }) => ({ name, valid: envelope !== null })),
          latest: latest?.name ?? null,
          covered,
          result,
          occurredAt: toUtcTimestamp(new Date()),
        },
        fsDurability
      )
    record("started")
    renameSync(source, copy)
    fsDurability.syncDirectory(destination)
    fsDurability.syncDirectory(paths[kind])
    record("completed")
    return { summary, confirmationCode: code, executed: true }
  } finally {
    lock.release()
  }
}
