import { createHash } from "node:crypto"
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  type BigIntStats,
} from "node:fs"
import { basename, dirname, join, resolve, sep } from "node:path"

import { findServerUsing } from "./postgres-data.ts"
import { pathExists } from "./path-exists.ts"

// Linux flag that Node does not export: it resolves a path without needing read permission.
const O_PATH = 0o10000000
const OPEN_DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW

// Local filesystems whose device number and path identify the data they hold.
const LOCAL_TYPES = new Set(["ext2", "ext3", "ext4", "xfs", "btrfs", "f2fs"])
// Kernel interfaces that never store database files.
const PSEUDO_TYPES = new Set([
  "proc",
  "sysfs",
  "devtmpfs",
  "devpts",
  "mqueue",
  "cgroup",
  "cgroup2",
  "nsfs",
  "securityfs",
])

export type MountEntry = {
  id: string
  device: string
  root: string
  mountPoint: string
  fsType: string
}

// Where data really lives: the filesystem and the path inside it. A bind mount gives the same data
// another path, but never another location.
export type DataLocation = { device: string; path: string; fsType: string }

export type OriginIsolation = "isolated" | "active" | "state" | "mount" | "in-use" | "unverifiable"

export class IsolationUnverifiableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "IsolationUnverifiableError"
  }
}

export class MountCrossingError extends Error {
  constructor() {
    super("the tree contains another mount or filesystem")
    this.name = "MountCrossingError"
  }
}

export const containsPath = (parent: string, child: string): boolean =>
  child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`)

const overlaps = (left: string, right: string): boolean =>
  containsPath(left, right) || containsPath(right, left)

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code

// Resolves symlinks and aliases through the deepest existing ancestor, so a path that does not
// exist yet still compares against the real active database directory.
export const canonicalPath = (path: string): string => {
  let current = resolve(path)
  const missing: string[] = []
  for (;;) {
    try {
      const real = realpathSync(current)
      return missing.length === 0 ? real : join(real, ...missing.reverse())
    } catch {
      const parent = dirname(current)
      if (parent === current) return resolve(path)
      missing.push(basename(current))
      current = parent
    }
  }
}

// Follows every link of a path, component by component, even when the final destination is missing:
// a link into a tree that was just renamed must still reveal where it pointed.
export const resolveLinks = (path: string): string => {
  let resolved: string = sep
  let pending = resolve(path).split(sep).filter(Boolean)
  for (let links = 0; pending.length > 0; ) {
    const next = join(resolved, pending[0]!)
    pending = pending.slice(1)
    let destination: string
    try {
      if (!lstatSync(next).isSymbolicLink()) {
        resolved = next
        continue
      }
      destination = readlinkSync(next)
    } catch (error) {
      if (errorCode(error) !== "ENOENT" && errorCode(error) !== "ENOTDIR") throw error
      resolved = next
      continue
    }
    links += 1
    if (links > 40 || destination.includes("\uFFFD")) {
      throw new IsolationUnverifiableError("symbolic link cannot be resolved")
    }
    const absolute = resolve(resolved, destination)
    pending = [...absolute.split(sep).filter(Boolean), ...pending]
    resolved = sep
  }
  return resolved
}

const unescapeMountField = (value: string): string =>
  value.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(parseInt(octal, 8)))

export const parseMountInfo = (text: string): MountEntry[] => {
  const entries: MountEntry[] = []
  for (const line of text.split("\n")) {
    if (line === "") continue
    const separator = line.indexOf(" - ")
    const fields = line.slice(0, separator).split(" ")
    const fsType = line.slice(separator + 3).split(" ")[0]
    if (separator < 0 || fields.length < 6 || !fsType) {
      throw new IsolationUnverifiableError("mount table is not readable")
    }
    entries.push({
      id: fields[0]!,
      device: fields[2]!,
      root: unescapeMountField(fields[3]!),
      mountPoint: unescapeMountField(fields[4]!),
      fsType,
    })
  }
  if (entries.length === 0) throw new IsolationUnverifiableError("mount table is empty")
  return entries
}

// The kernel may return a torn table while mounts change; only two equal reads are trusted.
const readMounts = (): MountEntry[] => {
  let previous = readFileSync("/proc/self/mountinfo", "latin1")
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const current = readFileSync("/proc/self/mountinfo", "latin1")
    if (current === previous) return parseMountInfo(Buffer.from(current, "latin1").toString("utf8"))
    previous = current
  }
  throw new IsolationUnverifiableError("mount table keeps changing")
}

// Mount tables of the other processes, one per mount namespace. A container that mounts the origin
// does not appear in the table of the current namespace. The kernel shows the table of any visible
// process, but the identity of its namespace only to who may inspect it; then the table stands for it.
const readForeignMounts = (): MountEntry[][] => {
  const tables: MountEntry[][] = []
  const seen = new Set<string>([
    readlinkSync("/proc/self/ns/mnt"),
    readFileSync("/proc/self/mountinfo", "utf8"),
  ])
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue
    let text: string
    try {
      const namespace = namespaceOf(name)
      if (namespace !== null && seen.has(namespace)) continue
      text = readFileSync(`/proc/${name}/mountinfo`, "utf8")
      if (text === "" || seen.has(namespace ?? text)) continue
      seen.add(namespace ?? text)
    } catch {
      // The process ended, or this one may not read its table.
      continue
    }
    tables.push(parseMountInfo(text))
  }
  return tables
}

const namespaceOf = (id: string): string | null => {
  try {
    return readlinkSync(`/proc/${id}/ns/mnt`)
  } catch {
    return null
  }
}

const rootMount = (table: readonly MountEntry[]): MountEntry | undefined =>
  table.findLast(({ mountPoint }) => mountPoint === sep)

// Root filesystem of the host, seen through its first process. Without permission to read it, or
// when the job already runs on the host, the own root stands for it.
const readHostRoot = (own: readonly MountEntry[]): MountEntry | undefined => {
  try {
    return rootMount(parseMountInfo(readFileSync("/proc/1/mountinfo", "utf8")))
  } catch {
    return rootMount(own)
  }
}

// Services of the host reach every directory through the host filesystem, also with a namespace of
// their own (systemd, snap), which says nothing about the origin. Any other mount that contains the
// origin is a volume handed to someone.
export const isVolumeMount = (
  mount: MountEntry,
  table: readonly MountEntry[],
  host: MountEntry | undefined
): boolean => {
  if (!host) return true
  const onHostDisk = mount.device === host.device
  if (onHostDisk && mount.root === host.root) return false
  const root = rootMount(table)
  if (root?.device !== host.device || root.root !== host.root) return true
  return mount.root !== sep && !(onHostDisk && mount.root === join(host.root, mount.mountPoint))
}

const mountIdOf = (descriptor: number): string => {
  const id = /^mnt_id:\s*(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${descriptor}`, "utf8"))?.[1]
  if (id === undefined) throw new IsolationUnverifiableError("mount identity is not available")
  return id
}

const locationInMount = (mount: MountEntry, path: string): DataLocation => {
  if (mount.root.endsWith("//deleted") || !containsPath(mount.mountPoint, path)) {
    throw new IsolationUnverifiableError("path cannot be located in its mount")
  }
  const relative = path.slice(mount.mountPoint === sep ? 0 : mount.mountPoint.length)
  return { device: mount.device, path: join(mount.root, relative), fsType: mount.fsType }
}

// Locates a path; a missing tail is appended to its deepest existing ancestor.
const locate = (path: string, mounts: readonly MountEntry[]): DataLocation => {
  const canonical = canonicalPath(path)
  let existing = canonical
  let descriptor: number
  for (;;) {
    try {
      descriptor = openSync(existing, O_PATH | constants.O_NOFOLLOW)
      break
    } catch (error) {
      if (errorCode(error) !== "ENOENT" || existing === dirname(existing)) throw error
      existing = dirname(existing)
    }
  }
  try {
    const real = readlinkSync(`/proc/self/fd/${descriptor}`)
    const id = mountIdOf(descriptor)
    const mount = mounts.find((entry) => entry.id === id)
    if (real !== existing || !mount) {
      throw new IsolationUnverifiableError("path changed while it was being located")
    }
    const location = locationInMount(mount, real)
    return { ...location, path: join(location.path, canonical.slice(existing.length)) }
  } finally {
    closeSync(descriptor)
  }
}

// True only when every disk below the device is real hardware. A loop, network or userspace device
// may keep its content in a file that belongs to the other tree.
export const isHardwareBacked = (device: string, sysRoot = "/sys"): boolean => {
  const inspect = (path: string, depth: number): boolean => {
    if (depth > 16) return false
    const disk = pathExists(join(path, "partition")) ? dirname(path) : path
    const slavesPath = join(disk, "slaves")
    const slaves = pathExists(slavesPath) ? readdirSync(slavesPath) : []
    if (slaves.length > 0) {
      return slaves.every((slave) => inspect(realpathSync(join(slavesPath, slave)), depth + 1))
    }
    return pathExists(join(disk, "device"))
  }
  try {
    return inspect(realpathSync(join(sysRoot, "dev/block", device)), 0)
  } catch {
    return false
  }
}

// Decides whether two locations may share data. Only a proven separation returns "separate".
export const relateLocations = (
  origin: DataLocation,
  other: DataLocation,
  hardwareBacked: (device: string) => boolean = isHardwareBacked
): "shared" | "separate" | "unverifiable" => {
  if (origin.device === other.device) {
    if (overlaps(origin.path, other.path)) return "shared"
    return LOCAL_TYPES.has(origin.fsType) ||
      origin.fsType === "tmpfs" ||
      origin.fsType === "overlay"
      ? "separate"
      : "unverifiable"
  }
  if (PSEUDO_TYPES.has(other.fsType)) return "separate"
  const proven = ({ device, fsType }: DataLocation): boolean =>
    fsType === "tmpfs" || (LOCAL_TYPES.has(fsType) && hardwareBacked(device))
  return proven(origin) && proven(other) ? "separate" : "unverifiable"
}

const identityOf = (stat: { dev: bigint; ino: bigint }): string => `${stat.dev}:${stat.ino}`

const joinName = (parent: string, name: Buffer): Buffer =>
  Buffer.concat([Buffer.from(`${parent}${sep}`), name])

// The kernel follows links that no path describes, such as /proc/<pid>/root. The resolved path is
// only trusted when it leads to the same file; a dangling link leads nowhere in both.
const assertSameFile = (path: string | Buffer, resolved: string): void => {
  const identityAt = (candidate: string | Buffer): string | null => {
    try {
      return identityOf(statSync(candidate, { bigint: true }))
    } catch (error) {
      if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return null
      throw error
    }
  }
  if (identityAt(path) !== identityAt(resolved)) {
    throw new IsolationUnverifiableError("path does not lead where it says")
  }
}

type ActiveTree = { roots: string[]; identities: Set<string> }

// Collects everything that belongs to the active database: its files, whatever is mounted below it
// and every destination of its symbolic links (tablespaces and WAL commonly live elsewhere).
const collectActive = (
  activePath: string,
  originPaths: readonly string[]
): ActiveTree | "overlap" => {
  const mounts = readMounts()
  const roots: string[] = []
  const identities = new Set<string>()
  let dangling = false
  const activeRoot = realpathSync(activePath)
  assertSameFile(activePath, activeRoot)
  const pending = [activeRoot]
  const visit = (path: Buffer): void => {
    try {
      const stat = lstatSync(path, { bigint: true })
      identities.add(identityOf(stat))
      if (stat.isSymbolicLink()) {
        const text = path.toString("utf8")
        if (!Buffer.from(text).equals(path)) {
          throw new IsolationUnverifiableError("symbolic link name is not valid UTF-8")
        }
        const destination = resolveLinks(text)
        assertSameFile(path, destination)
        pending.push(destination)
      } else if (stat.isDirectory()) {
        for (const name of readdirSync(path, { encoding: "buffer" })) {
          visit(Buffer.concat([path, Buffer.from(sep), name]))
        }
      }
    } catch (error) {
      // The active database is running and may remove its own files meanwhile.
      if (errorCode(error) !== "ENOENT") throw error
    }
  }
  for (let root = pending.pop(); root !== undefined; root = pending.pop()) {
    const current = root
    if (originPaths.some((origin) => overlaps(current, origin))) return "overlap"
    if (roots.some((known) => containsPath(known, current))) continue
    if (!existsSync(current)) {
      dangling = true
      continue
    }
    if (PSEUDO_TYPES.has(locate(current, mounts).fsType)) continue
    roots.push(current)
    visit(Buffer.from(current))
  }
  // Tablespaces and WAL that this process cannot reach may be anywhere, even inside the origin.
  if (dangling) throw new IsolationUnverifiableError("a link of the active database leads nowhere")
  return { roots, identities }
}

type TreeEntry = {
  name: string
  path: Buffer | string
  stat: BigIntStats
  // The directory that holds the entry; the root of the walk has none.
  parent: { path: string; stat: BigIntStats } | null
}

// Reads the whole target without following links and refuses any directory of another mount.
const walkSingleMount = (targetPath: string, visitEntry: (entry: TreeEntry) => void): void => {
  const walk = (descriptor: number, mountId: string, stat: BigIntStats): void => {
    const base = `/proc/self/fd/${descriptor}`
    const parent = { path: base, stat }
    for (const name of readdirSync(base, { encoding: "buffer" })) {
      const path = joinName(base, name)
      const entry = lstatSync(path, { bigint: true })
      visitEntry({ name: name.toString("latin1"), path, stat: entry, parent })
      if (!entry.isDirectory()) continue
      const child = openWithinMount(path, mountId, stat.dev)
      try {
        walk(child, mountId, entry)
      } finally {
        closeSync(child)
      }
    }
  }
  const root = openSync(targetPath, OPEN_DIRECTORY)
  try {
    const stat = fstatSync(root, { bigint: true })
    visitEntry({ name: basename(targetPath), path: targetPath, stat, parent: null })
    walk(root, mountIdOf(root), stat)
  } finally {
    closeSync(root)
  }
}

const openWithinMount = (path: string | Buffer, mountId: string, device: bigint): number => {
  const descriptor = openSync(path, OPEN_DIRECTORY)
  try {
    if (
      mountIdOf(descriptor) !== mountId ||
      fstatSync(descriptor, { bigint: true }).dev !== device
    ) {
      throw new MountCrossingError()
    }
    return descriptor
  } catch (error) {
    closeSync(descriptor)
    throw error
  }
}

// The server writes this file in its data directory and removes it on a clean shutdown.
const SERVER_LOCK_FILE = "postmaster.pid"

const insideServerDirectory = (targetPath: string): boolean => {
  for (let path = dirname(targetPath); ; path = dirname(path)) {
    if (pathExists(join(path, SERVER_LOCK_FILE))) return true
    if (path === dirname(path)) return false
  }
}

// Answers whether removing the target could reach the active database, the isolation state or any
// other mount. Every doubt is "unverifiable"; only a complete check answers "isolated".
export const inspectOriginIsolation = ({
  targetPath,
  formerPath,
  activePath,
  stateDirectory,
}: {
  targetPath: string
  // Name the target had before it was renamed: links to it still belong to the active database.
  formerPath?: string
  activePath?: string
  stateDirectory: string
}): OriginIsolation => {
  try {
    let active: ActiveTree | null = null
    if (activePath !== undefined) {
      const collected = collectActive(
        activePath,
        formerPath === undefined ? [targetPath] : [targetPath, formerPath]
      )
      if (collected === "overlap") return "active"
      active = collected
    }
    const mountVerdict = (): OriginIsolation => {
      const mounts = readMounts()
      const target = locate(targetPath, mounts)
      const targetMounts = mounts.filter(({ mountPoint }) => containsPath(targetPath, mountPoint))
      const reachable = [
        target,
        ...targetMounts.map((mount) => locationInMount(mount, mount.mountPoint)),
      ]
      const activeLocations = (active?.roots ?? []).flatMap((root) => [
        locate(root, mounts),
        ...mounts
          .filter(({ mountPoint }) => containsPath(root, mountPoint))
          .map((mount) => locationInMount(mount, mount.mountPoint)),
      ])
      const relations = activeLocations.flatMap((location) =>
        reachable.map((origin) => relateLocations(origin, location))
      )
      if (relations.includes("shared")) return "active"
      const state = locate(stateDirectory, mounts)
      if (state.device === target.device && containsPath(target.path, state.path)) return "state"
      const foreign = readForeignMounts()
      const host = readHostRoot(mounts)
      const mountedElsewhere = foreign.some((table) =>
        table.some(
          ({ device, root }) => device === target.device && containsPath(target.path, root)
        )
      )
      if (targetMounts.length > 0 || mountedElsewhere) return "mount"
      const volumeInUse = foreign.some((table) =>
        table.some(
          (mount) =>
            mount.device === target.device &&
            containsPath(mount.root, target.path) &&
            isVolumeMount(mount, table, host)
        )
      )
      if (volumeInUse) return "in-use"
      return relations.includes("unverifiable") ? "unverifiable" : "isolated"
    }
    const before = mountVerdict()
    if (before !== "isolated") return before
    let shared = false
    let locked = insideServerDirectory(targetPath)
    const directories = new Set<string>()
    const owners = new Set<string>()
    walkSingleMount(targetPath, ({ name, stat }) => {
      const identity = identityOf(stat)
      if (active?.identities.has(identity)) shared = true
      if (name === SERVER_LOCK_FILE) locked = true
      if (stat.isDirectory()) {
        directories.add(identity)
        owners.add(stat.uid.toString())
      }
    })
    if (shared) return "active"
    const server = findServerUsing(directories, owners)
    if (locked || server === "running") return "in-use"
    if (server === "unverifiable") return "unverifiable"
    // Reading both trees takes time: the mounts are checked again before the answer is trusted.
    return mountVerdict()
  } catch (error) {
    return error instanceof MountCrossingError ? "mount" : "unverifiable"
  }
}

const CAP_FOWNER = 3n
const BIGINT = { bigint: true } as const
const S_IFMT = BigInt(constants.S_IFMT)

const hasCapability = (capability: bigint): boolean => {
  const effective = /^CapEff:\s*([0-9a-f]+)$/m.exec(readFileSync("/proc/self/status", "utf8"))?.[1]
  return effective !== undefined && ((BigInt(`0x${effective}`) >> capability) & 1n) === 1n
}

const isImmutable = (path: string | Buffer): boolean => {
  try {
    accessSync(path, constants.W_OK)
    return false
  } catch (error) {
    // EACCES only says that the file is not writable, which never prevents its removal.
    return errorCode(error) === "EPERM" || errorCode(error) === "EROFS"
  }
}

// Whether this process can remove the whole tree, answered before anything is touched. Unlinking
// depends on the directory that holds the entry: in the PostgreSQL 18 image that is a mix of
// directories of root and of the server user.
export const canRemoveTree = (targetPath: string): boolean => {
  const user = BigInt(process.geteuid?.() ?? 0)
  const owner = hasCapability(CAP_FOWNER)
  const canUnlink = (path: string, directory: BigIntStats, entry: BigIntStats): boolean => {
    accessSync(path, constants.W_OK | constants.X_OK)
    const sticky = (directory.mode & 0o1000n) !== 0n
    return !sticky || owner || directory.uid === user || entry.uid === user
  }
  try {
    const above = { path: dirname(targetPath), stat: statSync(dirname(targetPath), BIGINT) }
    let removable = true
    walkSingleMount(targetPath, ({ path, stat, parent }) => {
      const holder = parent ?? above
      if (!canUnlink(holder.path, holder.stat, stat)) removable = false
      if (!stat.isSymbolicLink() && isImmutable(path)) removable = false
    })
    return removable
  } catch {
    return false
  }
}

// `birthtime` tells a recreated directory from the original one when the filesystem gives both the
// same inode. Without it (null), the `fingerprint` of the content does.
export type DirectoryIdentity = {
  dev: string
  ino: string
  birthtime: string | null
  fingerprint: string
}

// Removes a tree through directory descriptors. Each directory proves that it belongs to the mount
// of the root before anything inside it is unlinked, so a mount made meanwhile is never entered.
export const removeTreeWithinMount = (path: string, identity: DirectoryIdentity): void => {
  const empty = (descriptor: number, mountId: string, device: bigint): void => {
    const base = `/proc/self/fd/${descriptor}`
    for (const name of readdirSync(base, { encoding: "buffer" })) {
      const entry = joinName(base, name)
      if (!lstatSync(entry).isDirectory()) {
        unlinkSync(entry)
        continue
      }
      const child = openWithinMount(entry, mountId, device)
      try {
        empty(child, mountId, device)
      } finally {
        closeSync(child)
      }
      rmdirSync(entry)
    }
  }
  const parent = openSync(dirname(path), OPEN_DIRECTORY)
  try {
    const root = `/proc/self/fd/${parent}/${basename(path)}`
    const device = BigInt(identity.dev)
    const mountId = mountIdOf(parent)
    const descriptor = openWithinMount(root, mountId, device)
    try {
      const { ino, birthtimeNs } = fstatSync(descriptor, BIGINT)
      if (
        ino.toString() !== identity.ino ||
        (identity.birthtime !== null && birthtimeNs.toString() !== identity.birthtime)
      ) {
        throw new IsolationUnverifiableError("the directory to remove was replaced")
      }
      empty(descriptor, mountId, device)
    } finally {
      closeSync(descriptor)
    }
    rmdirSync(root)
  } finally {
    closeSync(parent)
  }
}

// Names, types, inodes, sizes and modification times at the top of the tree. A stopped database does
// not change them, and neither does a rename or a change of permissions.
const contentFingerprint = (path: string, stat: BigIntStats): string => {
  const hash = createHash("sha256").update(`${stat.mtimeNs}`)
  const names = readdirSync(path, { encoding: "buffer" }).sort(Buffer.compare)
  for (const name of names) {
    const entry = lstatSync(joinName(path, name), BIGINT)
    hash.update(`\0${name.toString("hex")}`)
    hash.update(` ${entry.mode & S_IFMT} ${entry.ino} ${entry.size} ${entry.mtimeNs}`)
  }
  return hash.digest("hex")
}

export type TreeSummary = { entries: number; bytes: number; digest: string }

// Summary of every entry of a tree, read the same way as the removal does (never through links).
// Two summaries differ when an entry, its content metadata or its place changes. The name of the
// tree itself is left out: the removal checks the summary again under the quarantine name.
export const summarizeTree = (targetPath: string): TreeSummary => {
  let entries = 0
  let bytes = 0
  const hash = createHash("sha256")
  walkSingleMount(targetPath, ({ name, stat, parent }) => {
    entries += 1
    if (stat.isFile()) bytes += Number(stat.size)
    hash.update(
      `${parent === null ? "root" : `${parent.stat.ino}\0${name}`}\0${stat.mode & S_IFMT}\0${stat.ino}\0${stat.size}\0${stat.mtimeNs}\0${stat.uid}\0${stat.gid}\n`
    )
  })
  return { entries, bytes, digest: hash.digest("hex") }
}

export const directoryIdentity = (path: string): DirectoryIdentity | null => {
  const stat = lstatSync(path, BIGINT)
  if (!stat.isDirectory()) return null
  return {
    dev: stat.dev.toString(),
    ino: stat.ino.toString(),
    birthtime: stat.birthtimeNs > 0n ? stat.birthtimeNs.toString() : null,
    fingerprint: contentFingerprint(path, stat),
  }
}

export type QuarantinedRemoval<Refusal> = { removed: true } | { removed: false; refusal: Refusal }

// Closes the window between check and removal: the tree first gets a private random name, which no
// other process can use to mount or open it, and everything is verified again under that name. A
// refusal or failure gives the original name back.
export const removeThroughQuarantine = <Refusal>({
  targetPath,
  quarantinePath,
  identity,
  verify,
  onVerified,
}: {
  targetPath: string
  quarantinePath: string
  identity: DirectoryIdentity
  verify: (path: string) => Refusal | null
  onVerified: () => void
}): QuarantinedRemoval<Refusal> => {
  if (!pathExists(quarantinePath)) renameSync(targetPath, quarantinePath)
  try {
    const refusal = verify(quarantinePath)
    if (refusal !== null) {
      restoreFromQuarantine(targetPath, quarantinePath)
      return { removed: false, refusal }
    }
    onVerified()
    removeTreeWithinMount(quarantinePath, identity)
    return { removed: true }
  } catch (error) {
    restoreFromQuarantine(targetPath, quarantinePath)
    throw error
  }
}

const restoreFromQuarantine = (targetPath: string, quarantinePath: string): void => {
  try {
    statSync(quarantinePath)
    if (!pathExists(targetPath)) renameSync(quarantinePath, targetPath)
  } catch {
    // The recorded quarantine path keeps the origin reachable for the next attempt.
  }
}
