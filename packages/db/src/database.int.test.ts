import { connect, createServer, type Socket } from "node:net"

import pg from "pg"
import type { PgBoss } from "pg-boss"
import { describe, expect, it } from "vitest"

import { uuidv7 } from "@portfolio/shared-kernel"

import { createContactReadUnitOfWork, createContactUnitOfWork } from "./adapters/unit-of-work.ts"
import { closePool, listenPoolErrors } from "./pool.ts"
import { createDatabase } from "./index.ts"
import { setupTestDatabase } from "./testing/test-database.ts"

const within = async <T>(promise: Promise<T>, timeoutMs: number): Promise<T | "timeout"> => {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

type BeginDroppingProxy = {
  url: string
  close: () => Promise<void>
}

// Real TCP proxy to PostgreSQL that drops the first connection when the client sends BEGIN.
const startBeginDroppingProxy = async (databaseUrl: string): Promise<BeginDroppingProxy> => {
  const target = new URL(databaseUrl)
  const targetPort = Number(target.port)
  const sockets = new Set<Socket>()
  let dropNextBegin = true
  const server = createServer((client) => {
    const upstream = connect(targetPort, target.hostname)
    sockets.add(client)
    sockets.add(upstream)
    let buffer = Buffer.alloc(0)
    let startup = true
    const drop = () => {
      client.destroy()
      upstream.destroy()
    }
    client.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        if (startup) {
          if (buffer.length < 4) return
          const length = buffer.readInt32BE(0)
          if (buffer.length < length) return
          upstream.write(buffer.subarray(0, length))
          buffer = buffer.subarray(length)
          startup = false
          continue
        }
        if (buffer.length < 5) return
        const type = buffer[0]
        const total = 1 + buffer.readInt32BE(1)
        if (buffer.length < total) return
        const packet = buffer.subarray(0, total)
        buffer = buffer.subarray(total)
        const text = packet.subarray(5).toString("utf8").replace(/\0/g, "").trim().toLowerCase()
        if (dropNextBegin && type === 0x51 && text === "begin") {
          dropNextBegin = false
          drop()
          return
        }
        upstream.write(packet)
      }
    })
    upstream.on("data", (chunk: Buffer) => {
      if (!client.destroyed) client.write(chunk)
    })
    client.on("end", () => upstream.end())
    upstream.on("end", () => client.end())
    client.on("error", drop)
    upstream.on("error", drop)
    client.on("close", () => sockets.delete(client))
    upstream.on("close", () => sockets.delete(upstream))
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const address = server.address()
  const proxyPort = typeof address === "object" && address ? address.port : 0
  const proxyUrl = new URL(databaseUrl)
  proxyUrl.port = String(proxyPort)
  return {
    url: proxyUrl.toString(),
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

describe("createDatabase transaction checkout safety", () => {
  const database = setupTestDatabase()

  it("releases the client when BEGIN fails, keeps serving and closes within timeout", async () => {
    const proxy = await startBeginDroppingProxy(database.url)
    const pool = new pg.Pool({
      connectionString: proxy.url,
      max: 1,
      connectionTimeoutMillis: 500,
    })
    listenPoolErrors(pool, () => undefined)
    const db = createDatabase({ client: pool })
    const unitOfWork = createContactReadUnitOfWork(db, { now: () => new Date() })
    try {
      await expect(unitOfWork.run(async () => undefined)).rejects.toThrow()
      await expect(unitOfWork.run(async () => undefined)).resolves.toBeUndefined()
      expect(await within(closePool(pool, { timeoutMs: 500 }), 1_000)).toBe(true)
    } finally {
      await within(closePool(pool, { timeoutMs: 300 }), 600)
      await proxy.close()
    }
  })

  it("commits and rolls back real UnitOfWork transactions", async () => {
    const pool = new pg.Pool({ connectionString: database.url, max: 1 })
    listenPoolErrors(pool, () => undefined)
    const db = createDatabase({ client: pool })
    const organizationId = await database.createOrganization()
    const boss = { send: async () => null } as unknown as PgBoss
    const unitOfWork = createContactUnitOfWork(db, boss)
    const message = (id: string) => ({
      organizationId,
      id,
      locale: "en" as const,
      name: "Example Person",
      email: "person@example.com",
      message: "Hello, I would like to talk about a project.",
      receivedAt: new Date(),
    })
    try {
      const committedId = uuidv7()
      await unitOfWork.run(async (ports) => {
        await ports.messages.insert(message(committedId))
      })
      const committed = await database.pool.query<{ total: number }>(
        "select count(*)::int as total from app.contact_message where id = $1",
        [committedId]
      )
      expect(committed.rows).toEqual([{ total: 1 }])

      const rolledBackId = uuidv7()
      await expect(
        unitOfWork.run(async (ports) => {
          await ports.messages.insert(message(rolledBackId))
          throw new Error("rollback marker")
        })
      ).rejects.toThrow("rollback marker")
      const rolledBack = await database.pool.query<{ total: number }>(
        "select count(*)::int as total from app.contact_message where id = $1",
        [rolledBackId]
      )
      expect(rolledBack.rows).toEqual([{ total: 0 }])
      expect(await within(closePool(pool, { timeoutMs: 500 }), 1_000)).toBe(true)
    } finally {
      await within(closePool(pool, { timeoutMs: 300 }), 600)
    }
  })
})
