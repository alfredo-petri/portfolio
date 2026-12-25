import {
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
} from "node:fs"
import { basename, dirname, join, resolve, sep } from "node:path"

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

export type OriginIsolation = "isolated" | "active" | "state" | "mount" | "unverifiable"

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

// Mount tables of the other processes this one may inspect. A container that mounts the origin does
// not appear in the table of the current mount namespace.
const readForeignMounts = (): MountEntry[] => {
  const entries: MountEntry[] = []
  const seen = new Set<string>()
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue
    let text: string
    try {
      const namespace = readlinkSync(`/proc/${name}/ns/mnt`)
      if (seen.has(namespace)) continue
      text = readFileSync(`/proc/${name}/mountinfo`, "utf8")
      if (text === "") continue
      seen.add(namespace)
    } catch {
      // The process ended or belongs to someone else.
      continue
    }
    entries.push(...parseMountInfo(text))
  }
  return entries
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
    const disk = existsSync(join(path, "partition")) ? dirname(path) : path
    const slavesPath = join(disk, "slaves")
    const slaves = existsSync(slavesPath) ? readdirSync(slavesPath) : []
    if (slaves.length > 0) {
      return slaves.every((slave) => inspect(realpathSync(join(slavesPath, slave)), depth + 1))
    }
    return existsSync(join(disk, "device"))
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
    if (roots.some((known) => containsPath(known, current)) || !existsSync(current)) continue
    if (PSEUDO_TYPES.has(locate(current, mounts).fsType)) continue
    roots.push(current)
    visit(Buffer.from(current))
  }
  return { roots, identities }
}

// Reads the whole target without following links and refuses any directory of another mount.
const assertSingleMount = (targetPath: string, visitIdentity: (identity: string) => void): void => {
  const walk = (descriptor: number, mountId: string, device: bigint): void => {
    const base = `/proc/self/fd/${descriptor}`
    for (const name of readdirSync(base, { encoding: "buffer" })) {
      const path = joinName(base, name)
      const stat = lstatSync(path, { bigint: true })
      visitIdentity(identityOf(stat))
      if (!stat.isDirectory()) continue
      const child = openWithinMount(path, mountId, device)
      try {
        walk(child, mountId, device)
      } finally {
        closeSync(child)
      }
    }
  }
  const root = openSync(targetPath, OPEN_DIRECTORY)
  try {
    const stat = fstatSync(root, { bigint: true })
    visitIdentity(identityOf(stat))
    walk(root, mountIdOf(root), stat.dev)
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
      const mountedElsewhere = readForeignMounts().some(
        ({ device, root }) => device === target.device && containsPath(target.path, root)
      )
      if (targetMounts.length > 0 || mountedElsewhere) return "mount"
      return relations.includes("unverifiable") ? "unverifiable" : "isolated"
    }
    const before = mountVerdict()
    if (before !== "isolated") return before
    let shared = false
    assertSingleMount(targetPath, (identity) => {
      if (active?.identities.has(identity)) shared = true
    })
    if (shared) return "active"
    // Reading both trees takes time: the mounts are checked again before the answer is trusted.
    return mountVerdict()
  } catch (error) {
    return error instanceof MountCrossingError ? "mount" : "unverifiable"
  }
}

export type DirectoryIdentity = { dev: string; ino: string }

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
      if (fstatSync(descriptor, { bigint: true }).ino.toString() !== identity.ino) {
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

export const directoryIdentity = (path: string): DirectoryIdentity | null => {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isDirectory()) return null
  return { dev: stat.dev.toString(), ino: stat.ino.toString() }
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
  if (!existsSync(quarantinePath)) renameSync(targetPath, quarantinePath)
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
    if (!existsSync(targetPath)) renameSync(quarantinePath, targetPath)
  } catch {
    // The recorded quarantine path keeps the origin reachable for the next attempt.
  }
}
