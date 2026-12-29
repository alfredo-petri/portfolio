import { readdirSync, renameSync, rmSync } from "node:fs"
import { join } from "node:path"

import {
  acquireBatches,
  confirmLoss,
  conflictsBetween,
  forgetExpired,
  getIfPresent,
  getObject,
  hostBatchStorage,
  inspectBatches,
  isNewerEnvelope,
  parseJson,
  recallExpired,
  requireComparedBatches,
  TEMP_PREFIX,
  tempPath,
  writeDirectory,
  writePrivate,
  type Acquired,
  type Latest,
  type LostEnvelope,
  type Stored,
} from "./batch-acquisition.ts"

export { countRemoteBatches } from "./batch-acquisition.ts"
import { configPackageKey } from "./config-package.ts"
import { fsDurability } from "./durability.ts"
import { coverageFromBatchKey } from "./erasure-destination.ts"
import { manifestPublicKey, readRemoteManifest, remoteBackupObjects } from "./external-backup.ts"
import { parseBackupManifest, type BackupManifest } from "./formats.ts"
import { verifyLocalBackup } from "./local-retention.ts"
import { pathExists, readIfPresent } from "./path-exists.ts"
import { ensurePrivateDirectory } from "./private-files.ts"
import { isUncovered } from "./residues.ts"
import {
  configPackageSha256,
  verifyConfigIntegrity,
  type ConfigInventory,
} from "./restoration-config.ts"
import { restorationPaths } from "./restoration-files.ts"
import { retryTransient, type S3ObjectStorage } from "./s3.ts"
import type { SigningPublicKeys } from "./signing-keys.ts"

const MANIFEST = "backup-manifest.json"
type Role = "dump" | "baseline"
// From the storage, a copy that the owner keeps in hold/, or a backup of this host that is already in
// the working directory.
const SET_PATTERN =
  /^(?:(?:daily|weekly|monthly)\/[A-Za-z0-9-]+|hold(?:\/(?!\.)[A-Za-z0-9._-]+)+|local\/[A-Za-z0-9-]{1,128})$/

export type DownloadReport = {
  manifest: BackupManifest
  configVersions: number[]
  // Verified batches now on the disk whose key the storage still lists, even in part, and all of the
  // ones that the host left. Without the storage, all of them.
  batches: { erasures: number; hold: number; local: number }
  // Verified batches that the storage no longer lists. They are in the union too.
  onlyHere: { erasures: number; hold: number }
  latest: { key: string; sequence: string; coverageAt: string } | null
  // Kept as found, also when the storage no longer lists it. A blocking one is refused by the
  // restoration: an upload that stopped and that no complete batch covers, or a signed batch that
  // lost a part.
  incomplete: Array<{
    key: string
    blocking: boolean
    reason: "interrupted" | "lost"
    // The copy that was lost, when it is not in the usual place of its key.
    place?: string
  }>
  // The lost ones of which no signature was verified, and why. The others had a signed envelope.
  unproven: Array<{ key: string; envelope: Exclude<LostEnvelope, "verified"> }>
  // Batches that lost their ciphertext after the lock of the storage, as its lifecycle does, and whose
  // envelope verifies and says nothing that a newer complete one does not.
  expired: string[]
  // Batches that the owner already took out of the union, and which of them have another version in it.
  setAside: string[]
  inUnion: string[]
  // What became of the keys that the storage has in full. Null when it was not asked.
  stored: { erasures: Stored; hold: Stored } | null
  // Objects of hold/ that are not part of a batch, such as backup sets kept by the owner.
  ignoredHoldObjects: number
}

// What the operator compares with `fetch-backup --list` before the restoration. What is only set aside
// is in the storage and never in the union, and nothing else explains a difference.
export const describeStored = ({
  stored,
  setAside,
  inUnion,
  onlyHere,
}: DownloadReport): string[] => {
  if (stored === null) return []
  const kinds = ["erasures", "hold"] as const
  return [
    `batches in the storage: ${kinds.map((kind) => `${kind}=${stored[kind].total}`).join(" ")}`,
    ...kinds.map((kind) => {
      const { total, union, setAside, expired } = stored[kind]
      return `${kind}/: ${total} in the storage = ${union} in the union + ${setAside} only set aside + ${expired} expired meanwhile`
    }),
    `in the union and no longer in the storage: ${kinds.map((kind) => `${kind}=${onlyHere[kind]}`).join(" ")}`,
    ...setAside.map((name) =>
      inUnion.includes(name)
        ? `another version of an erasure batch already set aside: ${name}`
        : `erasure batch already set aside: ${name}`
    ),
  ]
}

export const listRemoteBackupSets = async (storage: S3ObjectStorage): Promise<string[]> => {
  const keys = await Promise.all(
    ["daily/", "weekly/", "monthly/", "hold/"].map((prefix) =>
      retryTransient(() => storage.listKeys(prefix))
    )
  )
  return keys
    .flat()
    .filter((key) => key.endsWith(`/${MANIFEST}`))
    .map((key) => key.slice(0, key.lastIndexOf("/")))
    .filter((set) => SET_PATTERN.test(set))
}

// The signed manifest of a set, wherever it is.
const parseManifest = (raw: unknown, signingPublicKeys: SigningPublicKeys): BackupManifest => {
  const manifest = parseBackupManifest(raw, manifestPublicKey(raw, signingPublicKeys))
  if (!/^[A-Za-z0-9-]{1,128}$/.test(manifest.id))
    throw new Error("remote backup manifest is invalid")
  return manifest
}

// A set that the owner copied to hold/: from daily/, weekly/ or monthly/, with its files in <id>/, or
// from the directory of a local backup, with all of them together.
const readHeldSet = async (
  storage: S3ObjectStorage,
  set: string,
  signingPublicKeys: SigningPublicKeys
): Promise<{ manifest: BackupManifest; read: (role: Role) => Promise<Uint8Array> }> => {
  const bytes = await getIfPresent(storage, `${set}/${MANIFEST}`)
  if (bytes === null) throw new Error(`backup set ${set} is not in the storage`)
  const manifest = parseManifest(parseJson(bytes), signingPublicKeys)
  const read = async (role: Role): Promise<Uint8Array> => {
    const { name, sha256, size } = manifest.files[role]
    const copies = [
      await getIfPresent(storage, `${set}/${name}`),
      await getIfPresent(storage, `${set}/${manifest.id}/${name}`),
    ].filter((copy) => copy !== null)
    if (copies.length === 0) throw new Error(`backup set ${set}: ${name} is not in the storage`)
    const intact = copies.find(
      (copy) => String(copy.byteLength) === size && configPackageSha256(copy) === sha256
    )
    if (!intact) throw new Error("remote backup object does not match the signed manifest")
    return intact
  }
  return { manifest, read }
}

const readGfsSet = async (
  storage: S3ObjectStorage,
  set: string,
  signingPublicKeys: SigningPublicKeys
): Promise<{ manifest: BackupManifest; read: (role: Role) => Promise<Uint8Array> }> => {
  const manifestKey = `${set}/${MANIFEST}`
  const manifest = await readRemoteManifest({ storage, manifestKey, signingPublicKeys })
  const objects = remoteBackupObjects(manifestKey, manifest)
  return {
    manifest,
    read: (role) => getObject(storage, objects.find((object) => object.role === role)!.key),
  }
}

// The set that the operator put in place, which no other one may replace or be mixed with.
const verifyPlacedSet = async (
  set: string,
  root: string,
  signingPublicKeys: SigningPublicKeys
): Promise<BackupManifest> => {
  const target = restorationPaths(root).backup
  if (!pathExists(join(target, MANIFEST))) {
    throw new Error(`backup set ${set} is not in the working directory; put it in backup/ first`)
  }
  const manifest = await verifyLocalBackup({ directory: target, signingPublicKeys })
  if (`local/${manifest.id}` !== set) {
    throw new Error("the working directory already holds another backup")
  }
  return manifest
}

const downloadBackup = async (
  storage: S3ObjectStorage,
  set: string,
  root: string,
  signingPublicKeys: SigningPublicKeys
): Promise<BackupManifest> => {
  const target = restorationPaths(root).backup
  const { manifest, read } = await (set.startsWith("hold/") ? readHeldSet : readGfsSet)(
    ...([storage, set, signingPublicKeys] as const)
  )
  if (pathExists(target)) {
    // A set left incomplete by a killed process is not this backup: it is downloaded again.
    const present = parseJson(readIfPresent(join(target, MANIFEST)))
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
    [MANIFEST, new TextEncoder().encode(JSON.stringify(manifest))],
  ]
  for (const role of ["dump", "baseline"] as const) {
    files.push([manifest.files[role].name, await read(role)])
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
  manifest: BackupManifest,
  offline: boolean
): Promise<number[]> => {
  // The one of the backup proves its integrity, and only the active one is ever installed.
  const versions = [...new Set([manifest.configVersion, inventory.activeVersion])]
  const historical = inventory.packages[String(manifest.configVersion)]
  if (
    historical &&
    (historical.sha256 !== manifest.configSha256 || historical.size !== manifest.configSize)
  ) {
    throw new Error(
      `config package v${manifest.configVersion} of the owner inventory is not the one of the backup`
    )
  }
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
    if (!valid && !offline) {
      const bytes = await getObject(storage, configPackageKey(version))
      if (
        String(bytes.byteLength) !== expected.size ||
        configPackageSha256(bytes) !== expected.sha256
      ) {
        throw new Error(`config package v${version} integrity check failed`)
      }
      const temp = tempPath(root)
      writePrivate(temp, bytes)
      renameSync(temp, path)
      fsDurability.syncDirectory(config)
    }
    verifyConfigIntegrity({ directory: config, version, ...expected })
  }
  return versions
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
  hostBatches,
  offline = false,
}: {
  storage: S3ObjectStorage
  set: string
  directory: string
  signingPublicKeys: SigningPublicKeys
  inventory: ConfigInventory
  // Where the local backups of this host leave their batches. No other place has them.
  hostBatches?: string | undefined
  // Without the storage, only what is already in the working directory and in the host is judged.
  offline?: boolean
}): Promise<DownloadReport> => {
  if (!SET_PATTERN.test(set)) {
    throw new Error("backup set must be <daily|weekly|monthly>/<period>, hold/<path> or local/<id>")
  }
  if (offline && !set.startsWith("local/")) {
    throw new Error(
      "backup set must be local/<id> without the storage: only a set of this host is here"
    )
  }
  ensurePrivateDirectory(directory)
  const temp = join(directory, ".tmp")
  ensurePrivateDirectory(temp)
  for (const name of readdirSync(temp)) {
    if (name.startsWith(TEMP_PREFIX)) rmSync(join(temp, name), { recursive: true, force: true })
  }
  const manifest = set.startsWith("local/")
    ? await verifyPlacedSet(set, directory, signingPublicKeys)
    : await downloadBackup(storage, set, directory, signingPublicKeys)
  const configVersions = await downloadConfig(storage, directory, inventory, manifest, offline)
  const acquire = (kind: "erasures" | "hold"): Promise<Acquired> =>
    offline
      ? inspectBatches(directory, kind, signingPublicKeys)
      : acquireBatches(storage, directory, kind, signingPublicKeys)
  const erasures = await acquire("erasures")
  const hold = await acquire("hold")
  // Also with a set of the storage: a local backup may be the only one that saw an erasure.
  const local = await (hostBatches === undefined
    ? inspectBatches(directory, "local", signingPublicKeys)
    : acquireBatches(hostBatchStorage(hostBatches), directory, "local", signingPublicKeys))
  requireComparedBatches(directory)
  const sources = [erasures, hold, local]
  recallExpired(directory, ["hold", "local"], signingPublicKeys)
  const conflicts = conflictsBetween(directory, ["erasures", "hold", "local"], signingPublicKeys)
  const latest = sources
    .map((source) => source.latest)
    .filter((batch) => batch !== null)
    .reduce<Latest>(
      (max, batch) => (max === null || isNewerEnvelope(batch.envelope, max.envelope) ? batch : max),
      null
    )
  const expired: string[] = []
  const interrupted = sources.flatMap((source) => source.interrupted)
  const incomplete: DownloadReport["incomplete"] = interrupted.map((key) => ({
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
  }))
  // The storage does not remove a part of a signed batch before the end of its lock. Until then, or
  // without the proof of its age and of what it said, the loss is damage: the batch stays and the
  // restoration refuses it, even with a newer complete one, which may come from a registry that was
  // damaged too.
  const unproven: DownloadReport["unproven"] = []
  for (const lost of sources.flatMap((source) => source.lost)) {
    const { name, expired: envelope, place } = lost
    const isReplaced =
      envelope !== null &&
      !conflicts.has(name.slice(name.indexOf("/") + 1)) &&
      !isUncovered(
        {
          ...{ source: "erasures", key: name, sequence: envelope.sequence },
          coverageAt: Date.parse(envelope.coverageAt),
        },
        latest?.envelope ?? null
      )
    if (isReplaced) {
      forgetExpired(directory, name)
      expired.push(name)
    } else {
      confirmLoss(directory, join(directory, name))
      incomplete.push({ key: name, blocking: true, reason: "lost", ...(place && { place }) })
      if (lost.envelope !== "verified") unproven.push({ key: name, envelope: lost.envelope })
    }
  }
  // Everything that the storage said is on the disk by now, so the next attempt says it again.
  const refused = [
    ...sources.flatMap((source) => source.refused),
    ...[...conflicts].map(
      ([key, names]) => `erasure batch ${key} has two signed versions: ${names.join(" and ")}`
    ),
  ]
  if (refused.length > 0) throw new Error(refused.join("; "))
  return {
    manifest,
    configVersions,
    batches: { erasures: erasures.count, hold: hold.count, local: local.count },
    onlyHere: { erasures: erasures.onlyHere, hold: hold.onlyHere },
    latest: latest && {
      key: latest.key,
      sequence: latest.envelope.sequence,
      coverageAt: latest.envelope.coverageAt,
    },
    incomplete: incomplete.sort((left, right) => (left.key < right.key ? -1 : 1)),
    unproven: unproven.sort((left, right) => (left.key < right.key ? -1 : 1)),
    expired: expired.sort(),
    setAside: sources.flatMap((source) => source.setAside).sort(),
    inUnion: sources.flatMap((source) => source.inUnion).sort(),
    stored: erasures.stored && hold.stored && { erasures: erasures.stored, hold: hold.stored },
    ignoredHoldObjects: hold.ignored,
  }
}
