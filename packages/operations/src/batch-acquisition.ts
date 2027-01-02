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
import { baseKeyOf, createLocalErasureDestination } from "./erasure-destination.ts"
import {
  erasureEnvelopeSchema,
  parseErasureEnvelope,
  signedContentOf,
  type ErasureEnvelope,
} from "./formats.ts"
import { DEFAULT_LOCK_DAYS, lockEnded } from "./object-locks.ts"
import { isUnreadable, pathExists, readIfPresent } from "./path-exists.ts"
import { ensurePrivateDirectory } from "./private-files.ts"
import { readParts, rejectedCopiesOf, type BatchParts } from "./residues.ts"
import { restorationPaths } from "./restoration-files.ts"
import {
  ObjectStorageError,
  isObjectNotFoundError,
  isTransientObjectStorageError,
  retryTransient,
  StorageUnavailableError,
  type S3ObjectStorage,
} from "./s3.ts"
import { resolveSigningPublicKey, type SigningPublicKeys } from "./signing-keys.ts"

// Brings the erasure batches of one prefix to the working directory, one key at a time. The directory
// of a batch is the only record of what was seen of it, and the restoration refuses every directory
// that is not a complete batch:
//
// - before anything is asked, each batch whose envelope is in the listing gets its directory, with
//   ACQUIRING inside. No failure, crash or later listing can make it look like it never had one;
// - each part goes to the disk as it arrives, whatever happens to the other one;
// - ACQUIRING leaves when the batch is complete, or when the storage no longer has a part of it. The
//   second one is a loss, and it stays one until a repair or the decision of the owner;
// - another signed envelope under the same key is another version, with a directory of its own. Two
//   versions block, wherever they came from, and neither the lock nor a newer batch settles them;
// - each copy that the listing shows with an envelope answers for itself. Until it is compared, and
//   for good if its envelope is gone, it has a directory of its own, which PLACES ties to it. An
//   intact copy of another place says nothing about it. The ones whose batch is already complete here
//   are in COMPARING while they are compared, a single file for all of them.

const ENVELOPE = "envelope.json"
const CIPHERTEXT = "ciphertext.age"
const ACQUIRING = ".acquiring"
const CONCURRENCY = 32
// Where the version in this directory was seen, one place per line. Without it, the usual place.
const PLACES = ".places"
const COMPARING = ".comparing"
export const TEMP_PREFIX = "download-"
const EMPTY = new Uint8Array()

export const getObject = async (storage: S3ObjectStorage, key: string): Promise<Uint8Array> => {
  try {
    return await retryTransient(() => storage.getObject(key))
  } catch (error) {
    if (isTransientObjectStorageError(error)) throw new StorageUnavailableError(key)
    throw error
  }
}
export const getIfPresent = async (
  storage: S3ObjectStorage,
  key: string
): Promise<Uint8Array | null> => {
  try {
    return await getObject(storage, key)
  } catch (error) {
    if (isObjectNotFoundError(error)) return null
    throw error
  }
}

export const writePrivate = (path: string, data: Uint8Array): void => {
  writeFileSync(path, data, { mode: 0o600, flag: "wx" })
  fsDurability.syncFile(path)
}
export const tempPath = (root: string): string =>
  join(root, ".tmp", `${TEMP_PREFIX}${randomBytes(8).toString("hex")}`)

// Fills a temporary directory and gives it the final name at the end, so an interrupted download
// never looks like a complete set or batch.
export const writeDirectory = (
  root: string,
  target: string,
  files: ReadonlyArray<readonly [string, Uint8Array]>
): void => {
  const temp = tempPath(root)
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
// Puts one file in a directory that is there. Each file takes the place of the one before, so there
// is no moment without the evidence.
const place = (root: string, directory: string, name: string, data: Uint8Array): void => {
  if (lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() !== true) {
    writeDirectory(root, directory, [[name, data]])
    return
  }
  chmodSync(directory, 0o700)
  const temp = tempPath(root)
  writePrivate(temp, data)
  renameSync(temp, join(directory, name))
  fsDurability.syncDirectory(directory)
}

export const parseJson = (bytes: Uint8Array | null): unknown => {
  try {
    return bytes === null ? null : (JSON.parse(new TextDecoder().decode(bytes)) as unknown)
  } catch {
    return null
  }
}

const signingKeyOf = (
  envelope: ErasureEnvelope,
  signingPublicKeys: SigningPublicKeys
): string | null => {
  try {
    return resolveSigningPublicKey({
      signingPublicKeys,
      keyRef: envelope.keyRef,
      issuedAt: Date.parse(envelope.coverageAt),
      purpose: "erasure envelope",
    })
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
  const publicKey = parsed.success ? signingKeyOf(parsed.data, signingPublicKeys) : null
  if (publicKey === null) return null
  try {
    return parseErasureEnvelope(raw, publicKey, ciphertext)
  } catch {
    return null
  }
}

export const isNewerEnvelope = (left: ErasureEnvelope, right: ErasureEnvelope): boolean => {
  const sequence = BigInt(left.sequence) - BigInt(right.sequence)
  return sequence === 0n
    ? Date.parse(left.coverageAt) > Date.parse(right.coverageAt)
    : sequence > 0n
}

const isSame = (left: Uint8Array | null, right: Uint8Array | null): boolean =>
  left !== null && right !== null && Buffer.compare(left, right) === 0

// What an envelope proves: nothing (0 when it is not there), damage, a claim under a key that the
// inventory cannot judge, or a signature that verifies. Only the last two are a version of the batch.
const DAMAGED = 1
const worthOf = (bytes: Uint8Array | null, signingPublicKeys: SigningPublicKeys): number => {
  if (bytes === null || bytes.byteLength === 0) return 0
  const raw = parseJson(bytes)
  if (verifiedEnvelope(raw, signingPublicKeys)) return 3
  const parsed = erasureEnvelopeSchema.safeParse(raw)
  return parsed.success && signingKeyOf(parsed.data, signingPublicKeys) === null ? 2 : DAMAGED
}
// A download gives its place to what the storage has now.
export const isReplaceable = (
  bytes: Uint8Array | null,
  signingPublicKeys: SigningPublicKeys
): boolean => worthOf(bytes, signingPublicKeys) <= DAMAGED

// The same envelope, or two that verify and sign the same content.
const isSameEnvelope = (
  left: Uint8Array | null,
  right: Uint8Array | null,
  signingPublicKeys: SigningPublicKeys
): boolean => {
  if (isSame(left, right)) return true
  const [one, other] = [left, right].map((bytes) =>
    verifiedEnvelope(parseJson(bytes), signingPublicKeys)
  )
  return !!one && !!other && signedContentOf(one) === signedContentOf(other)
}

// The owner already decided about what the storage still has of this batch. Anything else under the
// same name is something that the owner has not seen.
const isDecided = (now: BatchParts, copy: BatchParts): boolean =>
  (now.envelope === null || isSame(now.envelope, copy.envelope)) &&
  (now.ciphertext === null ||
    now.ciphertext.byteLength === 0 ||
    isSame(now.ciphertext, copy.ciphertext))

// The places of a version, also of one that was set aside. `usual` is where a batch of this key goes.
export const readPlaces = (directory: string, usual: string): string[] => {
  const bytes = readIfPresent(join(directory, PLACES))
  return bytes === null ? [usual] : new TextDecoder().decode(bytes).split("\n")
}

// A download that stopped in the middle left copies that may differ from the ones that are here.
export const requireComparedBatches = (root: string): void => {
  const paths = restorationPaths(root)
  for (const kind of ["erasures", "hold", "local"] as const) {
    if (pathExists(join(paths[kind], COMPARING))) {
      throw new Error(`erasure batch comparison of ${kind}/ did not finish; download again`)
    }
  }
}

const isAcquiring = (directory: string): boolean => pathExists(join(directory, ACQUIRING))

// A loss that is certain. The envelope file, also empty, says that the batch had one. What is there
// without it and without ACQUIRING is refused as it is.
export const confirmLoss = (root: string, directory: string): void => {
  if (!isAcquiring(directory)) return
  if (readIfPresent(join(directory, ENVELOPE)) === null) place(root, directory, ENVELOPE, EMPTY)
  rmSync(join(directory, ACQUIRING))
  fsDurability.syncDirectory(directory)
}

// At the first failure the others stop too, before the caller gives the directory back.
const forEachOf = async (
  keys: Iterable<string>,
  use: (key: string) => Promise<void>
): Promise<void> => {
  const pending = [...keys]
  const work = async (): Promise<void> => {
    for (let key = pending.shift(); key !== undefined; key = pending.shift()) await use(key)
  }
  const workers = await Promise.allSettled(
    Array.from({ length: CONCURRENCY }, () =>
      work().catch((error: unknown) => {
        pending.length = 0
        throw error
      })
    )
  )
  const failed = workers.find((result) => result.status === "rejected")
  if (failed) throw failed.reason
}

// What was read of the envelope of a lost batch: a signature that verifies, something that does not
// verify with these keys, or nothing at all. A listing alone, or another copy, proves no signature.
export type LostEnvelope = "verified" | "unverified" | "unread"
const lostEnvelopeOf = (
  bytes: Uint8Array | null,
  signingPublicKeys: SigningPublicKeys
): LostEnvelope => {
  if (bytes === null || bytes.byteLength === 0) return "unread"
  return verifiedEnvelope(parseJson(bytes), signingPublicKeys) ? "verified" : "unverified"
}

export type Latest = { key: string; envelope: ErasureEnvelope } | null
export type Kind = "erasures" | "hold" | "local"
export type Acquired = {
  latest: Latest
  // Complete batches here whose key the listing still has, even in part, and the ones that it does
  // not have any more. Both are in the union.
  count: number
  onlyHere: number
  // Uploads that stopped before their envelope.
  interrupted: string[]
  // Batches that lost a part. With an envelope, the storage proved that its lock had ended: it only
  // has to be replaced by a newer batch.
  lost: Array<{
    name: string
    expired: ErasureEnvelope | null
    place?: string
    envelope: LostEnvelope
  }>
  setAside: string[]
  // The ones of setAside with another version that stays.
  inUnion: string[]
  // Batches that the storage has in full and that do not verify, and keys with two versions.
  refused: string[]
  // Objects of hold/ that are not part of a batch.
  ignored: number
  // The keys that the listing had in full, by what became of them. Null without a listing.
  stored: Stored | null
}
export type Stored = {
  total: number
  // With a version in the union.
  union: number
  // Without one, because the owner set aside all that the storage has of it.
  setAside: number
  // Removed by the lifecycle after the listing.
  expired: number
}

const KEY = /^[A-Za-z0-9_-]{1,160}$/
// The places of each batch in a listing. In hold/ the owner may have copied it to any directory, and
// each copy counts: one that differs is another version.
const placesOf = (
  objects: Iterable<string>,
  kind: Kind
): { places: Map<string, string[]>; ignored: number } => {
  const places = new Map<string, string[]>()
  let ignored = 0
  for (const object of objects) {
    const path = object.slice(kind.length + 1).split("/")
    const [key = "", file = ""] = path.slice(-2)
    const isPart = (file === ENVELOPE || file === CIPHERTEXT) && KEY.test(key)
    if (!isPart || (path.length > 2 && kind !== "hold")) {
      ignored += 1
      continue
    }
    const place = object.slice(0, object.lastIndexOf("/"))
    const known = places.get(key) ?? []
    // The usual place goes first, so its version is the one that has the key alone.
    if (known.includes(place)) continue
    places.set(key, path.length === 2 ? [place, ...known] : [...known, place])
  }
  return { places, ignored }
}
// The keys that a listing has in full, in the way that the download counts them.
const completeKeysOf = (
  objects: { has(object: string): boolean },
  places: ReadonlyMap<string, readonly string[]>
): string[] => {
  const has = (from: readonly string[], file: string): boolean =>
    from.some((place) => objects.has(`${place}/${file}`))
  return [...places]
    .filter(([, from]) => has(from, ENVELOPE) && has(from, CIPHERTEXT))
    .map(([key]) => key)
}
export const countRemoteBatches = async (
  storage: S3ObjectStorage
): Promise<{ erasures: number; hold: number }> => {
  const count = async (kind: "erasures" | "hold"): Promise<number> => {
    const objects = new Set(await retryTransient(() => storage.listKeys(`${kind}/`)))
    return completeKeysOf(objects, placesOf(objects, kind).places).length
  }
  return { erasures: await count("erasures"), hold: await count("hold") }
}

// The batches that the local backups left in the host, read like a storage. Each directory is a batch
// that was being written with its envelope first: without it, the batch lost it.
export const hostBatchStorage = (root: string): S3ObjectStorage => {
  const listKeys = async (): Promise<string[]> => {
    if (!pathExists(root)) return []
    return readdirSync(root)
      .filter((name) => !name.startsWith("."))
      .flatMap((name) => {
        if (!KEY.test(name) || !lstatSync(join(root, name)).isDirectory()) {
          throw new Error("host erasure directory has something that is not a batch")
        }
        const files = readdirSync(join(root, name)).filter((file) => file === CIPHERTEXT)
        return [ENVELOPE, ...files].map((file) => `local/${name}/${file}`)
      })
  }
  return {
    putObject: async () => {
      throw new Error("the batches of the host are only read")
    },
    getObject: async (key) => {
      const bytes = readIfPresent(join(root, key.slice("local/".length)))
      if (bytes === null) throw new ObjectStorageError(404)
      return bytes
    },
    listKeys,
  }
}

// What an expired batch said, to compare it with whatever takes its key later.
export const forgetExpired = (root: string, name: string): void => {
  const target = join(restorationPaths(root).expired, name)
  ensurePrivateDirectory(restorationPaths(root).expired)
  ensurePrivateDirectory(join(target, ".."))
  rmSync(target, { recursive: true, force: true })
  renameSync(join(root, name), target)
  fsDurability.syncDirectory(join(target, ".."))
  fsDurability.syncDirectory(join(root, name, ".."))
}

// Without the storage, only what is already here can be judged, and nothing of it changes.
export const inspectBatches = async (
  root: string,
  kind: Kind,
  signingPublicKeys: SigningPublicKeys
): Promise<Acquired> => {
  const directory = restorationPaths(root)[kind]
  const local = createLocalErasureDestination(directory)
  const result: Acquired = {
    ...{
      latest: null,
      count: 0,
      onlyHere: 0,
      interrupted: [],
      lost: [],
      setAside: [],
      inUnion: [],
      refused: [],
      ignored: 0,
    },
    stored: null,
  }
  for (const name of await local.list!()) {
    let envelope: ErasureEnvelope | null = null
    try {
      const stored = await local.read(name)
      envelope = verifiedEnvelope(stored.envelope, signingPublicKeys, stored.ciphertext)
    } catch (error) {
      if (isUnreadable(error)) throw error
    }
    const bytes = readIfPresent(join(directory, name, ENVELOPE))
    const isSigned = (bytes?.byteLength ?? 0) > 0
    if (baseKeyOf(name) !== name && isSigned) {
      result.refused.push(
        `erasure batch ${baseKeyOf(name)} has two signed versions: ${kind}/${name}`
      )
    }
    if (envelope === null) {
      const envelope = lostEnvelopeOf(bytes, signingPublicKeys)
      result.lost.push({ name: `${kind}/${name}`, expired: null, envelope })
      continue
    }
    result.count += 1
    if (result.latest === null || isNewerEnvelope(envelope, result.latest.envelope)) {
      result.latest = { key: name, envelope }
    }
  }
  result.interrupted = (await local.residues!()).map((name) => `${kind}/${name}`)
  return result
}

// The same key in more than one source must be the same batch, too.
export const conflictsBetween = (
  root: string,
  kinds: readonly Kind[],
  signingPublicKeys: SigningPublicKeys
): Map<string, string[]> => {
  const sources = new Map<string, string[]>()
  for (const kind of kinds) {
    const directory = restorationPaths(root)[kind]
    for (const key of pathExists(directory) ? readdirSync(directory) : []) {
      if (KEY.test(key)) sources.set(key, [...(sources.get(key) ?? []), `${kind}/${key}`])
    }
  }
  const conflicts = new Map<string, string[]>()
  for (const [key, names] of sources) {
    if (names.length === 1) continue
    const envelopes = names
      .map((name) => readIfPresent(join(root, name, ENVELOPE)))
      .filter((envelope) => envelope !== null && envelope.byteLength > 0)
    const isOther = (envelope: Uint8Array | null): boolean =>
      !isSameEnvelope(envelope, envelopes[0]!, signingPublicKeys)
    if (envelopes.some(isOther)) conflicts.set(key, names)
  }
  return conflicts
}

// What expired in erasures/ comes back when another source has something else under its key.
export const recallExpired = (
  root: string,
  kinds: readonly Kind[],
  signingPublicKeys: SigningPublicKeys
): void => {
  const { expired, rejected } = restorationPaths(root)
  const directory = join(expired, "erasures")
  for (const key of pathExists(directory) ? readdirSync(directory) : []) {
    const envelope = readIfPresent(join(directory, key, ENVELOPE))
    const target = join(restorationPaths(root).erasures, key)
    const others = kinds.map((kind) => readIfPresent(join(root, kind, key, ENVELOPE)))
    const isOther = others.some(
      (one) =>
        one !== null && one.byteLength > 0 && !isSameEnvelope(one, envelope, signingPublicKeys)
    )
    if (!isOther || pathExists(target)) continue
    const copies = rejectedCopiesOf(join(rejected, "erasures"), key).map(readParts)
    if (copies.some((copy) => isSame(copy.envelope, envelope))) continue
    rmSync(join(directory, key, ACQUIRING), { force: true })
    renameSync(join(directory, key), target)
    fsDurability.syncDirectory(directory)
    fsDurability.syncDirectory(join(target, ".."))
  }
}

export const acquireBatches = async (
  storage: S3ObjectStorage,
  root: string,
  kind: Kind,
  signingPublicKeys: SigningPublicKeys
): Promise<Acquired> => {
  const directory = restorationPaths(root)[kind]
  const rejected = join(restorationPaths(root).rejected, kind)
  const at = (name: string): string => join(directory, name)
  const envelopeAt = (name: string): Uint8Array | null => readIfPresent(join(at(name), ENVELOPE))
  ensurePrivateDirectory(directory)
  const local = createLocalErasureDestination(directory)
  const readComplete = async (name: string): Promise<ErasureEnvelope | null> => {
    try {
      const stored = await local.read(name)
      return verifiedEnvelope(stored.envelope, signingPublicKeys, stored.ciphertext)
    } catch (error) {
      // What is missing or does not verify is asked for again; what cannot be read is another matter.
      if (isUnreadable(error)) throw error
      return null
    }
  }

  // --- what is here
  const versions = new Map<string, string[]>()
  const versionsOf = (key: string): string[] => versions.get(key) ?? []
  // An upload that stopped has only its ciphertext.
  const stopped = new Set(await local.residues!())
  for (const name of [...(await local.list!()), ...stopped].sort()) {
    versions.set(baseKeyOf(name), [...versionsOf(baseKeyOf(name)), name])
  }
  const complete = new Map<string, ErasureEnvelope>()
  for (const [key, names] of versions) {
    // The owner set the first version aside, and the other one is the batch now.
    if (names.length === 1 && names[0] !== key) {
      renameSync(at(names[0]!), at(key))
      fsDurability.syncDirectory(directory)
      versions.set(key, [key])
    }
    for (const name of versionsOf(key)) {
      const envelope = await readComplete(name)
      if (envelope !== null) complete.set(name, envelope)
    }
  }

  // --- what the storage says that it has
  const objects = await retryTransient(async () =>
    storage.listObjects
      ? storage.listObjects(`${kind}/`)
      : (await storage.listKeys(`${kind}/`)).map((key) => ({ key, modifiedAt: null }))
  )
  // Both times come from the storage: a host whose clock is ahead would forget evidence. Without
  // them nothing is proved to have expired, and hold/ has no lifecycle at all.
  const now = storage.listedAt?.()?.getTime() ?? Number.NaN
  const createdAt = new Map(objects.map(({ key, modifiedAt }) => [key, modifiedAt]))
  const { places, ignored } = placesOf(createdAt.keys(), kind)
  if (kind === "erasures" && ignored > 0) {
    throw new Error("erasure batch prefix has unexpected objects")
  }
  const remote = new Set(places.keys())
  const isListed = (key: string, file: string): boolean =>
    (places.get(key) ?? []).some((place) => createdAt.has(`${place}/${file}`))
  // The bytes, empty when the listing had the object and it is gone, or null when it never had it.
  const gone = new Set<string>()
  const fetchPart = async (place: string, file: string): Promise<Uint8Array | null> => {
    const object = `${place}/${file}`
    const bytes = await getIfPresent(storage, object)
    if (bytes === null && createdAt.has(object)) gone.add(object)
    return bytes ?? (createdAt.has(object) ? EMPTY : null)
  }

  // --- a place for every batch that has an envelope, before the first request
  const usualOf = (key: string): string => `${kind}/${key}`
  const seenAt = (key: string, name: string): string[] => readPlaces(at(name), usualOf(key))
  const encodePlaces = (places: readonly string[]): Uint8Array =>
    new TextEncoder().encode(places.join("\n"))
  const start = (
    key: string,
    name: string,
    from: string,
    files: Array<readonly [string, Uint8Array]> = []
  ): void => {
    stopped.delete(name)
    const created = createdAt.get(`${kind}/${key}/${ENVELOPE}`)
    const marks: Array<readonly [string, Uint8Array]> = [
      [ACQUIRING, new TextEncoder().encode(created?.toISOString() ?? "unknown")],
      ...(from === usualOf(key) ? [] : [[PLACES, encodePlaces([from])] as const]),
    ]
    if (versionsOf(key).includes(name)) {
      for (const [file, data] of [...marks, ...files]) place(root, at(name), file, data)
    } else {
      writeDirectory(root, at(name), [...marks, ...files])
      versions.set(key, [...versionsOf(key), name])
    }
  }
  const newName = (key: string): string => {
    for (let version = 1; ; version += 1) {
      const name = version === 1 ? key : `${key}.${version}`
      if (!versionsOf(key).includes(name)) return name
    }
  }
  const isStopped = (key: string): boolean => versionsOf(key).length === 1 && stopped.has(key)
  for (const [key, from] of places) {
    for (const one of from.filter((place) => createdAt.has(`${place}/${ENVELOPE}`))) {
      if (isStopped(key)) start(key, key, one)
      else if (!versionsOf(key).some((name) => seenAt(key, name).includes(one))) {
        start(key, newName(key), one)
      }
    }
  }
  const isLockOver = (key: string, name: string): boolean => {
    const since = readIfPresent(join(at(name), ACQUIRING)) ?? EMPTY
    const created =
      createdAt.get(`${kind}/${key}/${ENVELOPE}`)?.getTime() ??
      Date.parse(new TextDecoder().decode(since))
    return kind === "erasures" && lockEnded(created, DEFAULT_LOCK_DAYS.erasures, now)
  }
  const decisionsOf = (key: string): BatchParts[] => rejectedCopiesOf(rejected, key).map(readParts)
  // A part is gone under the lock. It is written now, because the next request may fail and the lock
  // may be over at the next attempt. What the owner decided about waits for the comparison.
  const loseUnderLock = (key: string): void => {
    for (const name of versionsOf(key)) {
      if (complete.has(name) || !isAcquiring(at(name)) || isLockOver(key, name)) continue
      if (decisionsOf(key).length === 0) confirmLoss(root, at(name))
    }
  }
  for (const key of versions.keys()) {
    if (![ENVELOPE, CIPHERTEXT].every((file) => isListed(key, file))) loseUnderLock(key)
  }

  // --- the envelopes, also of the batches that are complete here: a key does not say that it is the
  // same batch, and an envelope fixes its ciphertext
  const seen = new Map<string, Uint8Array | null>()
  // The version that each place of the storage has now.
  const current = new Map<string, string>()
  const hasNoEnvelope = (name: string): boolean => (envelopeAt(name) ?? EMPTY).byteLength === 0
  const explained = new Set<string>()
  const drop = (key: string, name: string): void => {
    rmSync(at(name), { recursive: true })
    fsDurability.syncDirectory(directory)
    versions.set(
      key,
      versionsOf(key).filter((one) => one !== name)
    )
  }
  // What the listing had at this place cannot be compared any more. The version that came from it
  // says so, unless it is complete: then the loss has a directory of its own. Only the lifecycle of
  // the storage explains it, and what it removes had been under its lock since it was compared.
  const loseEnvelope = (key: string, from: string, isExplained: boolean): void => {
    const own = versionsOf(key).filter((name) => seenAt(key, name).includes(from))
    let name = own.find((one) => !complete.has(one))
    if (name === undefined) {
      if (isExplained && own[0]) {
        current.set(from, own[0])
        explained.add(from)
        return
      }
      name = newName(key)
      start(key, name, from)
    }
    current.set(from, name)
    if (decisionsOf(key).length === 0 && !isLockOver(key, name)) confirmLoss(root, at(name))
  }
  // It has the envelope of a version that is here, so the place needs no directory of its own,
  // whatever it had lost before.
  const settleAt = (key: string, from: string, name: string): void => {
    current.set(from, name)
    for (const other of versionsOf(key)) {
      const isOwn = other !== name && seenAt(key, other).includes(from)
      if (isOwn && hasNoEnvelope(other)) drop(key, other)
    }
    const known = seenAt(key, name)
    if (!known.includes(from)) place(root, at(name), PLACES, encodePlaces([...known, from]))
  }
  const isRemoved = (created: number): boolean =>
    kind === "erasures" && lockEnded(created, DEFAULT_LOCK_DAYS.erasures, now)
  // Each line has a place and the date of its envelope.
  const comparing = readIfPresent(at(COMPARING)) ?? EMPTY
  for (const line of new TextDecoder().decode(comparing).split("\n").filter(Boolean)) {
    const [from = "", created = ""] = line.split("\t")
    if (createdAt.has(`${from}/${ENVELOPE}`) || isRemoved(Date.parse(created))) continue
    loseEnvelope(from.slice(from.lastIndexOf("/") + 1), from, false)
  }
  const compared = [...places].flatMap(([key, from]) =>
    versionsOf(key).some((name) => complete.has(name))
      ? from.filter((one) => createdAt.has(`${one}/${ENVELOPE}`))
      : []
  )
  const lines = compared.map(
    (one) => `${one}\t${createdAt.get(`${one}/${ENVELOPE}`)?.toISOString() ?? "unknown"}`
  )
  if (lines.length > 0) {
    place(root, directory, COMPARING, new TextEncoder().encode(lines.join("\n")))
  }

  const adopt = (key: string, from: string, envelope: Uint8Array): void => {
    const worth = worthOf(envelope, signingPublicKeys)
    // Only what this place had before is repaired by it.
    const damaged = versionsOf(key).find(
      (name) =>
        !complete.has(name) &&
        seenAt(key, name).includes(from) &&
        worthOf(envelopeAt(name), signingPublicKeys) <= DAMAGED
    )
    if (damaged === undefined) {
      const name = newName(key)
      start(key, name, from, [[ENVELOPE, envelope]])
      current.set(from, name)
      return
    }
    // Damage on both sides says nothing new.
    if (worthOf(envelopeAt(damaged), signingPublicKeys) < worth) {
      place(root, at(damaged), ENVELOPE, envelope)
    }
    current.set(from, damaged)
  }
  const versionWith = (key: string, envelope: Uint8Array): string | undefined =>
    versionsOf(key).find((name) => isSameEnvelope(envelopeAt(name), envelope, signingPublicKeys))
  await forEachOf(remote, async (key) => {
    for (const from of places.get(key)!) {
      const envelope = await fetchPart(from, ENVELOPE)
      seen.set(from, envelope)
      if (envelope === null) continue
      if (envelope.byteLength === 0) {
        const created = createdAt.get(`${from}/${ENVELOPE}`)?.getTime() ?? Number.NaN
        loseEnvelope(key, from, gone.has(`${from}/${ENVELOPE}`) && isRemoved(created))
        continue
      }
      const isDecidedEnvelope = (one: Uint8Array): boolean =>
        decisionsOf(key).some((copy) => isSame(copy.envelope, one))
      // What expired under this key is a version of it too, unless it is this one.
      const expired = readIfPresent(join(restorationPaths(root).expired, kind, key, ENVELOPE))
      const isExpired = expired !== null && isSameEnvelope(expired, envelope, signingPublicKeys)
      if (expired !== null && !isExpired && !isDecidedEnvelope(expired)) {
        if (versionWith(key, expired) === undefined) adopt(key, `${kind}/${key} expired`, expired)
      }
      const same = versionWith(key, envelope)
      if (same !== undefined) settleAt(key, from, same)
      // The owner may have decided about this one: its ciphertext says it, below.
      else if (!isDecidedEnvelope(envelope)) adopt(key, from, envelope)
    }
    if (places.get(key)!.every((from) => (seen.get(from) ?? EMPTY).byteLength === 0)) {
      loseUnderLock(key)
    }
  })
  rmSync(at(COMPARING), { force: true })
  fsDurability.syncDirectory(directory)

  // --- the ciphertexts that are missing, and what became of each batch
  const result: Acquired = {
    ...{
      latest: null,
      count: 0,
      onlyHere: 0,
      interrupted: [],
      lost: [],
      setAside: [],
      inUnion: [],
      refused: [],
      ignored,
    },
    stored: { total: 0, union: 0, setAside: 0, expired: 0 },
  }
  const placeCiphertext = (key: string, from: string, ciphertext: Uint8Array): void => {
    const open = versionsOf(key).filter((name) => !complete.has(name))
    const completed = open.filter((name) =>
      verifiedEnvelope(parseJson(envelopeAt(name)), signingPublicKeys, ciphertext)
    )
    if (completed.length > 0) {
      for (const name of completed) place(root, at(name), CIPHERTEXT, ciphertext)
      return
    }
    const name = current.get(from) ?? open.find((one) => seenAt(key, one).includes(from))
    if (name === undefined || complete.has(name)) return
    // It proves nothing with any envelope, and the longest one says the most.
    const kept = readParts(at(name))
    const claims = erasureEnvelopeSchema.safeParse(parseJson(kept.envelope)).data
    const isClaimed =
      kept.ciphertext !== null &&
      createHash("sha256").update(kept.ciphertext).digest("hex") === claims?.ciphertextSha256
    if (!isClaimed && ciphertext.byteLength > (kept.ciphertext?.byteLength ?? 0)) {
      place(root, at(name), CIPHERTEXT, ciphertext)
    }
  }
  const settle = async (key: string): Promise<void> => {
    const isOpen = (name: string): boolean => !complete.has(name)
    // The versions that the storage has in full: one that does not verify is not a loss.
    const received = new Set<string>()
    let isUndecided = false
    let isDecidedHere = false
    // A place without an envelope may still complete what another one has, so it comes last.
    const from = places.get(key) ?? []
    const isUnlisted = (one: string): boolean => (seen.get(one) ?? null) === null
    for (const one of [...from.filter((place) => !isUnlisted(place)), ...from.filter(isUnlisted)]) {
      const envelope = seen.get(one) ?? null
      const hasEnvelope = (envelope?.byteLength ?? 0) > 0
      const known = current.get(one)
      if (known !== undefined && !isOpen(known)) continue
      if (envelope === null && versionsOf(key).length > 0 && !versionsOf(key).some(isOpen)) continue
      const ciphertext = await fetchPart(one, CIPHERTEXT)
      const decisions = decisionsOf(key)
      const isDecidedBy = (path: string): boolean =>
        isDecided({ envelope, ciphertext }, readParts(path)) &&
        // A lost envelope is only the one of its place.
        (envelope === null || hasEnvelope || readPlaces(path, usualOf(key)).includes(one))
      if (rejectedCopiesOf(rejected, key).some(isDecidedBy)) {
        isDecidedHere = true
        // Nothing was seen there that the owner did not see.
        for (const name of versionsOf(key)) {
          if (!isOpen(name) || !seenAt(key, name).includes(one) || !hasNoEnvelope(name)) continue
          const kept = readParts(at(name)).ciphertext
          const isNew = isAcquiring(at(name)) && envelopeAt(name) === null && kept === null
          const isAnswered = hasEnvelope && (kept === null || isSame(kept, ciphertext))
          if (isNew || isAnswered) drop(key, name)
        }
        continue
      }
      isUndecided = true
      if (hasEnvelope && known === undefined) adopt(key, one, envelope!)
      // The storage forgot the envelope that the owner saw. It is not an upload that stopped.
      const wasSigned = decisions.some((copy) => copy.envelope !== null)
      if (versionsOf(key).length === 0 && !wasSigned) {
        writeDirectory(root, at(key), [[CIPHERTEXT, ciphertext ?? EMPTY]])
        versions.set(key, [key])
        stopped.add(key)
      } else if (wasSigned && (versionsOf(key).length === 0 || stopped.has(key))) {
        start(key, key, one)
      }
      if (ciphertext === null) continue
      placeCiphertext(key, one, ciphertext)
      for (const name of versionsOf(key).filter(isOpen)) {
        const envelope = await readComplete(name)
        if (envelope !== null) complete.set(name, envelope)
      }
      const name = current.get(one)
      // In the host there is no other copy to ask for: what does not verify there is lost.
      const isReceived = hasEnvelope && ciphertext.byteLength > 0 && kind !== "local"
      if (name !== undefined && isReceived) received.add(name)
    }
    // A version that got complete does not answer for the envelope that its place lost.
    for (const one of from) {
      const name = current.get(one)
      const isLost = seen.get(one)?.byteLength === 0 && !explained.has(one)
      if (isLost && name !== undefined && !isOpen(name)) loseEnvelope(key, one, false)
    }
    if (isDecidedHere && !isUndecided && !versionsOf(key).some(isOpen)) {
      result.setAside.push(usualOf(key))
      if (versionsOf(key).length > 0) result.inUnion.push(usualOf(key))
    }
    // What is left alone after a decision or a repair is the batch.
    const [only] = versionsOf(key)
    if (versionsOf(key).length === 1 && only !== key) {
      renameSync(at(only!), at(key))
      fsDurability.syncDirectory(directory)
      versions.set(key, [key])
      if (complete.has(only!)) complete.set(key, complete.get(only!)!)
      complete.delete(only!)
      if (received.delete(only!)) received.add(key)
    }
    for (const name of versionsOf(key)) await judge(key, name, received.has(name))
    const signed = versionsOf(key).filter((name) => !hasNoEnvelope(name))
    if (signed.length > 1) {
      const names = signed.map((name) => `${kind}/${name}`)
      result.refused.push(`erasure batch ${key} has two signed versions: ${names.join(" and ")}`)
    }
  }
  const judge = async (key: string, name: string, isReceived: boolean): Promise<void> => {
    let envelope = complete.get(name) ?? (await readComplete(name))
    const parts = envelope === null ? readParts(at(name)) : null
    if (parts?.envelope && parts.ciphertext) {
      envelope = verifiedEnvelope(parseJson(parts.envelope), signingPublicKeys, parts.ciphertext)
      // The bytes are right, and someone changed who may read them.
      if (envelope)
        for (const file of [ENVELOPE, CIPHERTEXT]) {
          place(root, at(name), file, file === ENVELOPE ? parts.envelope : parts.ciphertext)
        }
    }
    if (envelope) {
      rmSync(join(at(name), ACQUIRING), { force: true })
      if (remote.has(key) || kind === "local") result.count += 1
      else result.onlyHere += 1
      if (result.latest === null || isNewerEnvelope(envelope, result.latest.envelope)) {
        result.latest = { key: name, envelope }
      }
      return
    }
    const since = readIfPresent(join(at(name), ACQUIRING))
    if (stopped.has(name) && since === null) {
      result.interrupted.push(`${kind}/${name}`)
      return
    }
    // The storage has all of it, and it is not what was signed.
    if (isReceived) result.refused.push(`erasure batch ${key} is invalid`)
    const claimed = verifiedEnvelope(parseJson(parts!.envelope), signingPublicKeys)
    const isExpired =
      since !== null &&
      claimed !== null &&
      !isReceived &&
      versionsOf(key).length === 1 &&
      isLockOver(key, name)
    // Seen now, and no later clock may take it for an expiration.
    if (!isExpired) confirmLoss(root, at(name))
    const [from] = seenAt(key, name)
    result.lost.push({
      ...{ name: `${kind}/${name}`, expired: isExpired ? claimed : null },
      envelope: lostEnvelopeOf(parts!.envelope, signingPublicKeys),
      ...(from === usualOf(key) ? {} : { place: from! }),
    })
  }
  await forEachOf(new Set([...remote, ...versions.keys()]), settle)
  const setAside = new Set(result.setAside)
  const lost = new Map(result.lost.map((one) => [one.name, one]))
  const stored = result.stored!
  for (const key of completeKeysOf(createdAt, places)) {
    const name = `${kind}/${key}`
    stored.total += 1
    if (versionsOf(key).some((one) => complete.has(one))) stored.union += 1
    else if (setAside.has(name)) stored.setAside += 1
    else if (lost.get(name)?.expired) stored.expired += 1
    // Whatever else happened to it is already a refusal.
    else if (!lost.has(name)) result.refused.push(`erasure batch ${key} was not brought`)
  }
  return result
}
