import { randomBytes } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readFileSync,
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
  // Copied as found. A blocking one is not covered by the latest complete batch, so the restoration
  // refuses it.
  incomplete: Array<{ key: string; blocking: boolean }>
  // Envelopes whose ciphertext already expired and that a newer complete batch replaces.
  expired: string[]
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
  if (existsSync(target)) {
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
    if (existsSync(path)) {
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
    if (!BATCH_FILES.every((file) => existsSync(join(directory, key, file)))) continue
    try {
      const stored = await local.read(key)
      const envelope = verifiedEnvelope(stored.envelope, signingPublicKeys, stored.ciphertext)
      if (envelope !== null) present.add(key)
    } catch {
      // Kept: the storage may no longer have it, and the restoration refuses what does not verify.
    }
  }
  const keys = await retryTransient(() => storage.listKeys(`${kind}/`))
  const batchKeys = new Set<string>()
  let ignored = 0
  for (const key of keys) {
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
  const orphans = new Map<string, Uint8Array>()
  const pending = [...batchKeys]
  const work = async (): Promise<void> => {
    for (let key = pending.shift(); key !== undefined; key = pending.shift()) {
      if (!present.has(key)) {
        const [envelope, ciphertext] = await Promise.all(
          BATCH_FILES.map((file) => getIfPresent(storage, `${kind}/${key}/${file}`))
        )
        if (envelope && !ciphertext) {
          orphans.set(key, envelope)
          continue
        }
        if (!envelope && !ciphertext) continue
        const files: Array<readonly [string, Uint8Array]> = []
        if (envelope) files.push(["envelope.json", envelope])
        if (ciphertext) files.push(["ciphertext.age", ciphertext])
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
  return { latest: latest as Latest, count, partial, orphans, ignored }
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
  // Batches are cumulative: one whose ciphertext expired says nothing that a newer one does not.
  // Any other envelope without ciphertext is kept, and the restoration refuses it.
  const expired: string[] = []
  const incomplete = [...erasures.partial, ...hold.partial].map((key) => ({
    key,
    blocking: isUncovered(
      {
        source: "erasures",
        key,
        coverageAt: coverageFromBatchKey(key.slice(key.indexOf("/") + 1)),
        sequence: null,
      },
      latest?.envelope ?? null
    ),
  }))
  for (const [kind, { orphans }] of [
    ["erasures", erasures],
    ["hold", hold],
  ] as const) {
    for (const [key, bytes] of orphans) {
      const envelope = verifiedEnvelope(parseEnvelope(bytes), signingPublicKeys)
      if (envelope && latest && isNewerEnvelope(latest.envelope, envelope))
        expired.push(`${kind}/${key}`)
      else {
        incomplete.push({ key: `${kind}/${key}`, blocking: true })
        writeDirectory(directory, join(restorationPaths(directory)[kind], key), [
          ["envelope.json", bytes],
        ])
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
    ignoredHoldObjects: hold.ignored,
  }
}
