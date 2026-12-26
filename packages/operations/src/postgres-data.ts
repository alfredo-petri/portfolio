import {
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs"
import { join } from "node:path"

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code

const isMissing = (error: unknown): boolean =>
  errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR" || errorCode(error) === "ESRCH"

// PostgreSQL identifies a cluster by a number written by initdb in the first eight bytes of
// global/pg_control. The server reports the same number, so it ties a directory to a connection.
const readSystemIdentifier = (dataDirectory: string): string | null => {
  let descriptor: number
  try {
    descriptor = openSync(join(dataDirectory, "global/pg_control"), "r")
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
  try {
    const bytes = Buffer.alloc(8)
    if (readSync(descriptor, bytes, 0, 8, 0) !== 8) throw new Error("pg_control is truncated")
    return bytes.readBigUInt64LE().toString()
  } finally {
    closeSync(descriptor)
  }
}

export type DataDirectory = { path: string; systemIdentifier: string }

// Every PostgreSQL data directory at or below a path, without following links. An unreadable
// directory throws: it could hold one.
export const findDataDirectories = (root: string): DataDirectory[] => {
  const found: DataDirectory[] = []
  const pending = [root]
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    let entries
    try {
      const systemIdentifier = readSystemIdentifier(path)
      if (systemIdentifier !== null) found.push({ path, systemIdentifier })
      entries = readdirSync(path, { withFileTypes: true })
    } catch (error) {
      // A running server removes its own directories.
      if (path !== root && isMissing(error)) continue
      throw error
    }
    for (const entry of entries) if (entry.isDirectory()) pending.push(join(path, entry.name))
  }
  return found
}

const processIds = (): string[] => readdirSync("/proc").filter((name) => /^\d+$/.test(name))

const processText = (id: string, file: string): string | null => {
  try {
    return readFileSync(`/proc/${id}/${file}`, "utf8")
  } catch {
    return null
  }
}

const identityOf = (path: string): string => {
  const stat = statSync(path, { bigint: true })
  return `${stat.dev}:${stat.ino}`
}

// A PostgreSQL server and all its backends keep the data directory as working directory, which
// shows the same inode from any mount namespace.
//
// "unverifiable": a server that this process may not inspect runs as an owner of the tree. A server
// of any other user cannot use it, because PostgreSQL only starts as the owner of its directory.
export const findServerUsing = (
  identities: ReadonlySet<string>,
  owners: ReadonlySet<string>
): "none" | "running" | "unverifiable" => {
  let hidden = false
  for (const id of processIds()) {
    try {
      if (identities.has(identityOf(`/proc/${id}/cwd`))) return "running"
    } catch (error) {
      if (isMissing(error)) continue
      if (processText(id, "comm")?.trim() !== "postgres") continue
      const effective = /^Uid:\s+\d+\s+(\d+)/m.exec(processText(id, "status") ?? "")?.[1]
      if (effective === undefined || owners.has(effective)) hidden = true
    }
  }
  return hidden ? "unverifiable" : "none"
}

// Ties the connected database to the declared path and tells it apart from the origin. Seeing the
// running server is also the control of the process inspection: whoever cannot see the active
// server could not see one running on the origin either.
export const proveActiveCluster = ({
  activePath,
  targetPath,
  systemIdentifier,
}: {
  activePath: string
  targetPath: string | null
  systemIdentifier: string
}): string | null => {
  try {
    if (
      targetPath !== null &&
      lstatSync(targetPath).isDirectory() &&
      findDataDirectories(targetPath).some((data) => data.systemIdentifier === systemIdentifier)
    ) {
      return "target_is_active_database"
    }
    const active = findDataDirectories(activePath)
    if (active.length === 0 || active.some((data) => data.systemIdentifier !== systemIdentifier)) {
      return "active_target_mismatch"
    }
    const visible = active.every(
      ({ path }) => findServerUsing(new Set([identityOf(path)]), new Set()) === "running"
    )
    return visible ? null : "active_server_not_visible"
  } catch {
    return "target_isolation_unverifiable"
  }
}
