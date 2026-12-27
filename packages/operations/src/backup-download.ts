import { randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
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
import { isUncovered } from "./residues.ts"
import { restorationPaths } from "./restoration-files.ts"
import {
  isObjectNotFoundError,
  isTransientObjectStorageError,
  retryTransient,
  StorageUnavailableError,
  type S3ObjectStorage,
} from "./s3.ts"
import { resolveSigningPublicKey, type SigningPublicKeys } from "./signing-keys.ts"
import { pathExists } from "./path-exists.ts"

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
  // Copied as found. A blocking one is refused by the restoration: an upload that stopped and that no
  // complete batch covers, or signed evidence that lost a part.
  incomplete: Array<{ key: string; blocking: boolean; reason: "interrupted" | "lost" }>
  // Batches that lost a part after the lock of the storage, as its lifecycle does, and that a newer
  // complete one replaces.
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
    let presentId: unknown
    try {
      presentId = (
        JSON.parse(readFileSync(join(target, "backup-manifest.json"), "utf8")) as {
          id?: unknown
        }
      ).id
    } catch {
      presentId = undefined
    }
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

const parseEnvelope = (bytes: Uint8Array): unknown => {
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown
  } catch {
    return null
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

type BatchFiles = Array<readonly [string, Uint8Array]>
type Latest = { key: string; envelope: ErasureEnvelope } | null

export const isNewerEnvelope = (left: ErasureEnvelope, right: ErasureEnvelope): boolean => {
  const sequence = BigInt(left.sequence) - BigInt(right.sequence)
  return sequence === 0n
    ? Date.parse(left.coverageAt) > Date.parse(right.coverageAt)
    : sequence > 0n
}

const downloadBatches = async (
  storage: S3ObjectStorage,
  root: string,
  kind: "erasures" | "hold",
  signingPublicKeys: SigningPublicKeys
) => {
  const directory = restorationPaths(root)[kind]
  ensurePrivateDirectory(directory)
  const local = createLocalErasureDestination(directory)
  // A batch is reused only when both files exist and it verifies; otherwise it is downloaded again.
  const present = new Set<string>()
  for (const key of await local.list!()) {
    if (!BATCH_FILES.every((file) => pathExists(join(directory, key, file)))) continue
    try {
      const stored = await local.read(key)
      const envelope = verifiedEnvelope(stored.envelope, signingPublicKeys, stored.ciphertext)
      if (envelope !== null) present.add(key)
    } catch {
      // Kept: the storage may no longer have it, and the restoration refuses what does not verify.
    }
  }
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
  const lost: Array<{ key: string; files: BatchFiles; expired: boolean }> = []
  const pending = [...batchKeys]
  const work = async (): Promise<void> => {
    for (let key = pending.shift(); key !== undefined; key = pending.shift()) {
      if (!present.has(key)) {
        const [envelope, ciphertext] = await Promise.all(
          BATCH_FILES.map((file) => getIfPresent(storage, `${kind}/${key}/${file}`))
        )
        // A file that the listing had and that is gone keeps its place, empty: the next listing no
        // longer knows it, and the batch must not turn into an upload that never finished.
        const wasListed = (file: string): boolean => createdAt.has(`${kind}/${key}/${file}`)
        const files: BatchFiles = []
        if (envelope || wasListed("envelope.json")) {
          files.push(["envelope.json", envelope ?? new Uint8Array()])
        }
        if (ciphertext || (!envelope && wasListed("ciphertext.age"))) {
          files.push(["ciphertext.age", ciphertext ?? new Uint8Array()])
        }
        if (files[0]![0] === "envelope.json" && !(envelope && ciphertext)) {
          lost.push({ key, files, expired: hasExpired(key) })
          continue
        }
        writeDirectory(root, join(directory, key), files)
        if (!envelope) {
          partial.push(`${kind}/${key}`)
          continue
        }
      }
      const stored = await local.read(key)
      const envelope = verifiedEnvelope(stored.envelope, signingPublicKeys, stored.ciphertext)
      if (!envelope) throw new Error(`erasure batch ${key} is invalid`)
      count += 1
      if (latest === null || isNewerEnvelope(envelope, latest.envelope)) latest = { key, envelope }
    }
  }
  await Promise.all(Array.from({ length: BATCH_CONCURRENCY }, () => work()))
  return { latest: latest as Latest, count, partial, lost, ignored }
}

// The owner already decided about this batch, and the storage has nothing more than what it had then.
const isSetAside = (directory: string, envelope: Uint8Array): boolean => {
  const file = join(directory, "envelope.json")
  return pathExists(file) && Buffer.compare(readFileSync(file), envelope) === 0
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
  const setAside: string[] = []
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
  // without the proof of its age, the loss is damage: the batch stays and the restoration refuses it,
  // even with a newer complete one, which may come from a registry that was damaged too.
  for (const [kind, { lost }] of [
    ["erasures", erasures],
    ["hold", hold],
  ] as const) {
    for (const { key, files, expired: hasExpired } of lost) {
      const name = `${kind}/${key}`
      const bytes = files[0]![1]
      if (isSetAside(join(restorationPaths(directory).rejected, kind, key), bytes)) {
        setAside.push(name)
        continue
      }
      const envelope = verifiedEnvelope(parseEnvelope(bytes), signingPublicKeys)
      const isReplaced =
        latest !== null &&
        (envelope
          ? isNewerEnvelope(latest.envelope, envelope)
          : bytes.byteLength === 0 &&
            !isUncovered(
              { source: kind, key, coverageAt: coverageFromBatchKey(key), sequence: null },
              latest.envelope
            ))
      if (hasExpired && isReplaced) expired.push(name)
      else {
        incomplete.push({ key: name, blocking: true, reason: "lost" })
        writeDirectory(directory, join(restorationPaths(directory)[kind], key), files)
      }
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
    setAside: setAside.sort(),
    ignoredHoldObjects: hold.ignored,
  }
}
