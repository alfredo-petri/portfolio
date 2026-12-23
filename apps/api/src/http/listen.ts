import { randomBytes } from "node:crypto"
import { linkSync, lstatSync, renameSync, unlinkSync } from "node:fs"
import { chmod } from "node:fs/promises"
import { connect } from "node:net"

import type { FastifyInstance } from "fastify"

import type { Listen } from "../config.ts"

// The group is the Nginx worker's, granted by the directory ACL (Spec 004, 3.1).
const SOCKET_MODE = 0o660

const inUse = () => new Error("API_SOCKET_PATH is in use by another process")

// Identifies the socket file at a path, or returns null when the path is free.
const identifySocket = (path: string): string | null => {
  const stats = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!stats) return null
  if (!stats.isSocket()) throw new Error("API_SOCKET_PATH is not a socket")
  return `${stats.ino}:${stats.ctimeNs}`
}

// Only a refused connection proves that nobody listens. A busy process answers EAGAIN, for example.
const isAbandoned = (path: string): Promise<boolean> =>
  new Promise((resolve) => {
    const probe = connect(path)
    probe.once("connect", () => {
      probe.destroy()
      resolve(false)
    })
    probe.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "ECONNREFUSED"))
  })

// A killed process leaves its socket file behind, and binding to it fails. The file is moved aside
// and probed again before it is deleted, so that a socket which replaced it meanwhile is given back.
// This relies on one process per slot: if two start at once in the same slot, one of them may still
// lose its path while its socket is aside.
const removeAbandonedSocket = async (path: string): Promise<void> => {
  const found = identifySocket(path)
  if (found === null) return
  if (!(await isAbandoned(path)) || identifySocket(path) !== found) throw inUse()

  const aside = `${path}.${randomBytes(4).toString("hex")}`
  renameSync(path, aside)
  if (!(await isAbandoned(aside))) {
    try {
      linkSync(aside, path)
    } catch {
      throw new Error(
        "API_SOCKET_PATH was taken by another process during startup; run one process per slot"
      )
    } finally {
      unlinkSync(aside)
    }
    throw inUse()
  }
  unlinkSync(aside)
}

export const listenOn = async (app: FastifyInstance, listen: Listen): Promise<void> => {
  if (listen.kind === "tcp") {
    await app.listen({ port: listen.port, host: listen.host })
    return
  }
  await removeAbandonedSocket(listen.path)
  await app.listen({ path: listen.path })
  await chmod(listen.path, SOCKET_MODE)
}
