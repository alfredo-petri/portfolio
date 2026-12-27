import { createHash, randomBytes } from "node:crypto"
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import { fsDurability } from "./durability.ts"
import { coverageFromBatchKey, createLocalErasureDestination } from "./erasure-destination.ts"
import { readRemoteManifest, remoteBackupObjects } from "./external-backup.ts"
import {
  erasureEnvelopeSchema,
  parseErasureEnvelope,
  type BackupManifest,
  type ErasureEnvelope,
} from "./formats.ts"
import { verifyLocalBackup } from "./local-retention.ts"
import { ensurePrivateDirectory } from "./private-files.ts"
import { configPackageKey } from "./config-package.ts"
import { DEFAULT_LOCK_DAYS, lockEnded } from "./object-locks.ts"
import {
  configPackageSha256,
  verifyConfigIntegrity,
  type ConfigInventory,
} from "./restoration-config.ts"
import { isUncovered, readParts, rejectedCopiesOf, type BatchParts } from "./residues.ts"
import { restorationPaths } from "./restoration-files.ts"
import {
  isObjectNotFoundError,
  isTransientObjectStorageError,
  retryTransient,
  StorageUnavailableError,
  type S3ObjectStorage,
} from "./s3.ts"
import { resolveSigningPublicKey, type SigningPublicKeys } from "./signing-keys.ts"
import { isUnreadable, pathExists, readIfPresent } from "./path-exists.ts"

const SET_PATTERN = /^(daily|weekly|monthly)\/[A-Za-z0-9-]+$/
const BATCH_FILES = ["envelope.json", "ciphertext.age"] as const
const BATCH_CONCURRENCY = 32
const TEMP_PREFIX = "download-"

export type DownloadReport = {
  manifest: BackupManifest
  configVersions: number[]
  // Verified batches now on the disk, newest last, and the ones that were already there.
  batches: { erasures: number; hold: number }
  latest: { key: string; sequence: string; coverageAt: string } | null
  // Kept as found, also when the storage no longer lists it. A blocking one is refused by the
  // restoration: an upload that stopped and that no complete batch covers, or a signed batch that
  // lost a part.
  incomplete: Array<{ key: string; blocking: boolean; reason: "interrupted" | "lost" }>
  // Batches that lost their ciphertext after the lock of the storage, as its lifecycle does, and whose
  // envelope verifies and says nothing that a newer complete one does not.
  expired: string[]
  // Batches without all their parts that the owner already took out of the union.
  setAside: string[]
  // Objects of hold/ that are not part of a batch, such as backup sets kept by the owner.
  ignoredHoldObjects: number
}

export const listRemoteBackupSets = async (storage: S3ObjectStorage): Promise<string[]> => {
  const keys = await Promise.all(
    ["daily/", "weekly/", "monthly/"].map((prefix) =>
      retryTransient(() => storage.listKeys(prefix))
    )
  )
  return keys
    .flat()
    .filter((key) => key.endsWith("/backup-manifest.json"))
    .map((key) => key.slice(0, key.lastIndexOf("/")))
    .filter((set) => SET_PATTERN.test(set))
}

const parseJson = (bytes: Uint8Array | null): unknown => {
  try {
    return bytes === null ? null : (JSON.parse(new TextDecoder().decode(bytes)) as unknown)
  } catch {
    return null
  }
}

const get = async (storage: S3ObjectStorage, key: string): Promise<Uint8Array> => {
  try {
    return await retryTransient(() => storage.getObject(key))
  } catch (error) {
    if (isTransientObjectStorageError(error)) throw new StorageUnavailableError(key)
    throw error
  }
}

const getIfPresent = async (storage: S3ObjectStorage, key: string): Promise<Uint8Array | null> => {
  try {
    return await get(storage, key)
  } catch (error) {
    if (isObjectNotFoundError(error)) return null
    throw error
  }
}

const writePrivate = (path: string, data: Uint8Array): void => {
  writeFileSync(path, data, { mode: 0o600, flag: "wx" })
  fsDurability.syncFile(path)
}

// Fills a temporary directory and gives it the final name at the end, so an interrupted download
// never looks like a complete set or batch.
const writeDirectory = (
  root: string,
  target: string,
  files: ReadonlyArray<readonly [string, Uint8Array]>
): void => {
  const temp = join(root, ".tmp", `${TEMP_PREFIX}${randomBytes(8).toString("hex")}`)
  mkdirSync(temp, { recursive: true, mode: 0o700 })
  try {
    for (const [name, data] of files) writePrivate(join(temp, name), data)
    fsDurability.syncDirectory(temp)
    rmSync(target, { recursive: true, force: true })
    renameSync(temp, target)
  } catch (error) {
    rmSync(temp, { recursive: true, force: true })
    throw error
  }
  fsDurability.syncDirectory(join(target, ".."))
}

// Never leaves a moment without the evidence that was there: each file takes the place of the one
// before, and the envelope, which says that there was a batch, is the first one.
const writeBatch = (root: string, target: string, parts: BatchParts): void => {
  const files = [
    ["envelope.json", parts.envelope],
    ["ciphertext.age", parts.ciphertext],
  ].filter((file): file is [string, Uint8Array] => file[1] !== null)
  if (lstatSync(target, { throwIfNoEntry: false })?.isDirectory() !== true) {
    writeDirectory(root, target, files)
    return
  }
  chmodSync(target, 0o700)
  for (const [name, data] of files) {
    const temp = join(root, ".tmp", `${TEMP_PREFIX}${randomBytes(8).toString("hex")}`)
    writePrivate(temp, data)
    renameSync(temp, join(target, name))
  }
  fsDurability.syncDirectory(target)
}

const downloadBackup = async (
  storage: S3ObjectStorage,
  set: string,
  root: string,
  signingPublicKeys: SigningPublicKeys
): Promise<BackupManifest> => {
  const target = restorationPaths(root).backup
  const manifestKey = `${set}/backup-manifest.json`
  const manifest = await readRemoteManifest({ storage, manifestKey, signingPublicKeys })
  if (pathExists(target)) {
    // A set left incomplete by a killed process is not this backup: it is downloaded again.
    const present = parseJson(readIfPresent(join(target, "backup-manifest.json")))
    const presentId = (present as { id?: unknown } | null)?.id
    if (presentId !== undefined && presentId !== manifest.id) {
      throw new Error("the working directory already holds another backup")
    }
    if (presentId === manifest.id) {
      try {
        const present = await verifyLocalBackup({ directory: target, signingPublicKeys })
        if (present.id === manifest.id) return present
      } catch {
        // Truncated or tampered by an interruption: replaced by the verified remote copy below.
      }
    }
  }
  const files: Array<readonly [string, Uint8Array]> = [
    ["backup-manifest.json", new TextEncoder().encode(JSON.stringify(manifest))],
  ]
  for (const object of remoteBackupObjects(manifestKey, manifest)) {
    files.push([manifest.files[object.role].name, await get(storage, object.key)])
  }
  writeDirectory(root, target, files)
  try {
    return await verifyLocalBackup({ directory: target, signingPublicKeys })
  } catch (error) {
    rmSync(target, { recursive: true, force: true })
    throw error
  }
}

const downloadConfig = async (
  storage: S3ObjectStorage,
  root: string,
  inventory: ConfigInventory,
  versions: readonly number[]
): Promise<void> => {
  const { config } = restorationPaths(root)
  ensurePrivateDirectory(config)
  for (const version of versions) {
    const expected = inventory.packages[String(version)]
    if (!expected) throw new Error(`config package v${version} is not in the owner inventory`)
    const path = join(config, `config-v${version}.json.enc`)
    let valid = false
    if (pathExists(path)) {
      try {
        verifyConfigIntegrity({ directory: config, version, ...expected })
        valid = true
      } catch {
        // A package truncated by an interrupted download is fetched again below.
      }
    }
    if (!valid) {
      const bytes = await get(storage, configPackageKey(version))
      if (
        String(bytes.byteLength) !== expected.size ||
        configPackageSha256(bytes) !== expected.sha256
      ) {
        throw new Error(`config package v${version} integrity check failed`)
      }
      const temp = join(root, ".tmp", `${TEMP_PREFIX}${randomBytes(8).toString("hex")}`)
      writePrivate(temp, bytes)
      renameSync(temp, path)
      fsDurability.syncDirectory(config)
    }
    verifyConfigIntegrity({ directory: config, version, ...expected })
  }
}

export const verifiedEnvelope = (
  raw: unknown,
  signingPublicKeys: SigningPublicKeys,
  ciphertext?: Uint8Array
): ErasureEnvelope | null => {
  const parsed = erasureEnvelopeSchema.safeParse(raw)
  if (!parsed.success) return null
  try {
    const publicKey = resolveSigningPublicKey({
      signingPublicKeys,
      keyRef: parsed.data.keyRef,
      issuedAt: Date.parse(parsed.data.coverageAt),
      purpose: "erasure envelope",
    })
    return parseErasureEnvelope(raw, publicKey, ciphertext)
  } catch {
    return null
  }
}

type Latest = { key: string; envelope: ErasureEnvelope } | null

export const isNewerEnvelope = (left: ErasureEnvelope, right: ErasureEnvelope): boolean => {
  const sequence = BigInt(left.sequence) - BigInt(right.sequence)
  return sequence === 0n
    ? Date.parse(left.coverageAt) > Date.parse(right.coverageAt)
    : sequence > 0n
}

const EMPTY = new Uint8Array()
const isSame = (left: Uint8Array, right: Uint8Array | null): boolean =>
  right !== null && Buffer.compare(left, right) === 0

// The pair that verifies, made of what the storage and the working directory have.
const intactPairOf = (
  copies: readonly BatchParts[],
  signingPublicKeys: SigningPublicKeys
): { parts: BatchParts; envelope: ErasureEnvelope } | null => {
  for (const { envelope } of copies) {
    for (const { ciphertext } of copies) {
      if (envelope === null || ciphertext === null) continue
      const verified = verifiedEnvelope(parseJson(envelope), signingPublicKeys, ciphertext)
      if (verified) return { parts: { envelope, ciphertext }, envelope: verified }
    }
  }
  return null
}

// What says the most about a batch that is not complete. The first copy stays when both say the same.
const bestPartsOf = (
  copies: readonly BatchParts[],
  signingPublicKeys: SigningPublicKeys
): BatchParts => {
  const worth = (envelope: Uint8Array): number => {
    const raw = parseJson(envelope)
    if (verifiedEnvelope(raw, signingPublicKeys)) return 3
    return erasureEnvelopeSchema.safeParse(raw).success ? 2 : Math.min(envelope.byteLength, 1)
  }
  const best = (files: Array<Uint8Array | null>, valueOf: (file: Uint8Array) => number) =>
    files
      .filter((file) => file !== null)
      .reduce<Uint8Array | null>(
        (max, file) => (max === null || valueOf(file) > valueOf(max) ? file : max),
        null
      )
  const envelope = best(
    copies.map((copy) => copy.envelope),
    worth
  )
  const expected = erasureEnvelopeSchema.safeParse(parseJson(envelope)).data?.ciphertextSha256
  const ciphertext = best(
    copies.map((copy) => copy.ciphertext),
    (file) =>
      createHash("sha256").update(file).digest("hex") === expected
        ? Number.MAX_SAFE_INTEGER
        : file.byteLength
  )
  return { envelope, ciphertext }
}

// The owner already decided about what the storage still has of this batch. Anything else under the
// same name is something that the owner has not seen.
const isDecided = (now: BatchParts, copy: BatchParts): boolean =>
  (now.envelope === null || isSame(now.envelope, copy.envelope)) &&
  (now.ciphertext === null ||
    now.ciphertext.byteLength === 0 ||
    isSame(now.ciphertext, copy.ciphertext))

type Lost = { key: string; expiredEnvelope: ErasureEnvelope | null }

const downloadBatches = async (
  storage: S3ObjectStorage,
  root: string,
  kind: "erasures" | "hold",
  signingPublicKeys: SigningPublicKeys
) => {
  const directory = restorationPaths(root)[kind]
  const rejected = join(restorationPaths(root).rejected, kind)
  ensurePrivateDirectory(directory)
  const local = createLocalErasureDestination(directory)
  // A batch is reused only when it is complete and it verifies; otherwise it is downloaded again.
  const present = new Set<string>()
  // What is here and does not verify is evidence of a batch that was signed, except an upload that
  // stopped. The storage may no longer have it, and it stays until it is repaired or set aside.
  const damaged = new Set<string>()
  for (const key of await local.list!()) {
    let envelope: ErasureEnvelope | null = null
    try {
      const stored = await local.read(key)
      envelope = verifiedEnvelope(stored.envelope, signingPublicKeys, stored.ciphertext)
    } catch (error) {
      if (isUnreadable(error)) throw error
    }
    if (envelope === null) damaged.add(key)
    else present.add(key)
  }
  const stopped = await local.residues!()
  const objects = await retryTransient(async () =>
    storage.listObjects
      ? storage.listObjects(`${kind}/`)
      : (await storage.listKeys(`${kind}/`)).map((key) => ({ key, modifiedAt: null }))
  )
  // Both times come from the storage: a host whose clock is ahead would forget evidence. Without
  // them nothing is proved to have expired, and hold/ has no lifecycle at all.
  const now = storage.listedAt?.()?.getTime() ?? Number.NaN
  const createdAt = new Map(objects.map(({ key, modifiedAt }) => [key, modifiedAt?.getTime()]))
  const hasExpired = (key: string): boolean =>
    kind === "erasures" &&
    lockEnded(createdAt.get(`${kind}/${key}/envelope.json`), DEFAULT_LOCK_DAYS.erasures, now)
  const batchKeys = new Set<string>()
  let ignored = 0
  for (const { key } of objects) {
    const [name, file, ...rest] = key.slice(kind.length + 1).split("/")
    const isBatch =
      rest.length === 0 &&
      (BATCH_FILES as readonly string[]).includes(file ?? "") &&
      /^[A-Za-z0-9_-]{1,160}$/.test(name!)
    if (isBatch) batchKeys.add(name!)
    else ignored += 1
  }
  if (kind === "erasures" && ignored > 0) {
    throw new Error("erasure batch prefix has unexpected objects")
  }
  let latest: Latest = null
  let count = 0
  const partial: string[] = []
  const lost: Lost[] = []
  const setAside: string[] = []
  const add = (key: string, envelope: ErasureEnvelope): void => {
    count += 1
    if (latest === null || isNewerEnvelope(envelope, latest.envelope)) latest = { key, envelope }
  }
  // A file that the listing had and that is gone keeps its place, empty: the next listing no longer
  // knows it, and the batch must not turn into an upload that never finished.
  const fetchPart = async (key: string, file: string): Promise<Uint8Array | null> => {
    if (!batchKeys.has(key)) return null
    const name = `${kind}/${key}/${file}`
    return (await getIfPresent(storage, name)) ?? (createdAt.has(name) ? EMPTY : null)
  }
  const pending = [...new Set([...batchKeys, ...damaged, ...stopped])]
  const work = async (): Promise<void> => {
    for (let key = pending.shift(); key !== undefined; key = pending.shift()) {
      const target = join(directory, key)
      if (present.has(key)) {
        const stored = await local.read(key)
        const envelope = verifiedEnvelope(stored.envelope, signingPublicKeys, stored.ciphertext)
        if (!envelope) throw new Error(`erasure batch ${key} is invalid`)
        add(key, envelope)
        continue
      }
      const [envelope, ciphertext] = await Promise.all([
        fetchPart(key, "envelope.json"),
        fetchPart(key, "ciphertext.age"),
      ])
      const remote: BatchParts = { envelope, ciphertext }
      const kept = readParts(target)
      const copies = [kept, remote]
      const versions = new Set(
        copies.flatMap((copy) =>
          verifiedEnvelope(parseJson(copy.envelope), signingPublicKeys)
            ? [Buffer.from(copy.envelope!).toString("base64")]
            : []
        )
      )
      // The storage never replaces an object: one of them would hide what the other says.
      if (versions.size > 1) throw new Error(`erasure batch ${key} has two signed versions`)
      const intact = intactPairOf(copies, signingPublicKeys)
      if (intact) {
        writeBatch(root, target, intact.parts)
        add(key, intact.envelope)
        continue
      }
      const isKept = damaged.has(key)
      const decisions = rejectedCopiesOf(rejected, key).map(readParts)
      if (!isKept && batchKeys.has(key) && decisions.some((copy) => isDecided(remote, copy))) {
        setAside.push(`${kind}/${key}`)
        continue
      }
      const wasSigned =
        isKept || envelope !== null || decisions.some((copy) => copy.envelope !== null)
      const best = bestPartsOf(copies, signingPublicKeys)
      const parts: BatchParts = {
        // What is here without an envelope and is not an upload that stopped is refused as it is.
        envelope: best.envelope ?? (wasSigned && !isKept ? EMPTY : null),
        ciphertext: wasSigned && best.ciphertext?.byteLength === 0 ? null : best.ciphertext,
      }
      // On the disk before anything else: a crash must not forget what the storage had.
      const isNew = (part: Uint8Array | null, old: Uint8Array | null): boolean =>
        part !== null && !isSame(part, old)
      if (isNew(parts.envelope, kept.envelope) || isNew(parts.ciphertext, kept.ciphertext)) {
        writeBatch(root, target, parts)
      }
      if (envelope && envelope.byteLength > 0 && ciphertext && ciphertext.byteLength > 0) {
        throw new Error(`erasure batch ${key} is invalid`)
      }
      if (!wasSigned) partial.push(`${kind}/${key}`)
      else {
        // A loss that was seen under the lock stays a loss after it.
        const isExpired = !isKept && envelope !== null && hasExpired(key)
        lost.push({
          key,
          expiredEnvelope: isExpired
            ? verifiedEnvelope(parseJson(envelope), signingPublicKeys)
            : null,
        })
      }
    }
  }
  // The others stop too, before the caller gives the directory back.
  const workers = await Promise.allSettled(
    Array.from({ length: BATCH_CONCURRENCY }, () =>
      work().catch((error: unknown) => {
        pending.length = 0
        throw error
      })
    )
  )
  const failed = workers.find((result) => result.status === "rejected")
  if (failed) throw failed.reason
  return { latest: latest as Latest, count, partial, lost, setAside, ignored }
}

// Copies everything a restoration reads into a private working directory: one backup set, the
// historical and active config packages and every erasure batch, also the ones in hold/. It only
// needs a read-only token and public keys, decrypts nothing and can be repeated to complete an
// interrupted download or to bring the final export.
export const downloadRestoration = async ({
  storage,
  set,
  directory,
  signingPublicKeys,
  inventory,
}: {
  storage: S3ObjectStorage
  set: string
  directory: string
  signingPublicKeys: SigningPublicKeys
  inventory: ConfigInventory
}): Promise<DownloadReport> => {
  if (!SET_PATTERN.test(set)) throw new Error("backup set must be <daily|weekly|monthly>/<period>")
  ensurePrivateDirectory(directory)
  const temp = join(directory, ".tmp")
  ensurePrivateDirectory(temp)
  for (const name of readdirSync(temp)) {
    if (name.startsWith(TEMP_PREFIX)) rmSync(join(temp, name), { recursive: true, force: true })
  }
  const manifest = await downloadBackup(storage, set, directory, signingPublicKeys)
  const configVersions = [...new Set([manifest.configVersion, inventory.activeVersion])]
  await downloadConfig(storage, directory, inventory, configVersions)
  const erasures = await downloadBatches(storage, directory, "erasures", signingPublicKeys)
  const hold = await downloadBatches(storage, directory, "hold", signingPublicKeys)
  const latest = [erasures.latest, hold.latest]
    .filter((batch) => batch !== null)
    .reduce<Latest>(
      (max, batch) => (max === null || isNewerEnvelope(batch.envelope, max.envelope) ? batch : max),
      null
    )
  const expired: string[] = []
  const incomplete: DownloadReport["incomplete"] = [...erasures.partial, ...hold.partial].map(
    (key) => ({
      key,
      reason: "interrupted",
      blocking: isUncovered(
        {
          source: "erasures",
          key,
          coverageAt: coverageFromBatchKey(key.slice(key.indexOf("/") + 1)),
          sequence: null,
        },
        latest?.envelope ?? null
      ),
    })
  )
  // The storage does not remove a part of a signed batch before the end of its lock. Until then, or
  // without the proof of its age and of what it said, the loss is damage: the batch stays and the
  // restoration refuses it, even with a newer complete one, which may come from a registry that was
  // damaged too.
  for (const [kind, { lost }] of [
    ["erasures", erasures],
    ["hold", hold],
  ] as const) {
    for (const { key, expiredEnvelope } of lost) {
      const name = `${kind}/${key}`
      const isReplaced =
        expiredEnvelope !== null &&
        !isUncovered(
          {
            ...{ source: kind, key, sequence: expiredEnvelope.sequence },
            coverageAt: Date.parse(expiredEnvelope.coverageAt),
          },
          latest?.envelope ?? null
        )
      if (isReplaced) {
        rmSync(join(restorationPaths(directory)[kind], key), { recursive: true, force: true })
        expired.push(name)
      } else incomplete.push({ key: name, blocking: true, reason: "lost" })
    }
  }
  return {
    manifest,
    configVersions,
    batches: { erasures: erasures.count, hold: hold.count },
    latest: latest && {
      key: latest.key,
      sequence: latest.envelope.sequence,
      coverageAt: latest.envelope.coverageAt,
    },
    incomplete: incomplete.sort((left, right) => (left.key < right.key ? -1 : 1)),
    expired: expired.sort(),
    setAside: [...erasures.setAside, ...hold.setAside].sort(),
    ignoredHoldObjects: hold.ignored,
  }
}
