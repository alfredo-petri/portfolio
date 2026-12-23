import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { connect, createServer, type Socket } from "node:net"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import { setupTestDatabase } from "../testing/test-database.ts"

const CLI = fileURLToPath(new URL("./migrate.ts", import.meta.url))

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

const waitFor = async <T>(probe: () => Promise<T | undefined>, timeoutMs = 5_000): Promise<T> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe().catch(() => undefined)
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error("Condition not met in time")
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })

type HoldFirstProxy = { url: string; close: () => Promise<void> }

// Lets connections pass through and close normally except the first (the dedicated migration
// client), whose client-facing socket is kept open after Terminate.
const startHoldFirstConnectionProxy = async (databaseUrl: string): Promise<HoldFirstProxy> => {
  const target = new URL(databaseUrl)
  const sockets = new Set<Socket>()
  let connections = 0
  const server = createServer({ allowHalfOpen: true }, (client) => {
    const hold = connections === 0
    connections += 1
    const upstream = connect(Number(target.port), target.hostname)
    sockets.add(client)
    sockets.add(upstream)
    client.on("data", (chunk: Buffer) => {
      if (!upstream.destroyed) upstream.write(chunk)
    })
    upstream.on("data", (chunk: Buffer) => {
      if (!client.destroyed) client.write(chunk)
    })
    if (hold) {
      client.on("end", () => undefined)
      upstream.on("end", () => undefined)
    } else {
      client.on("end", () => upstream.end())
      upstream.on("end", () => client.end())
    }
    client.on("error", () => upstream.destroy())
    upstream.on("error", () => undefined)
    client.on("close", () => sockets.delete(client))
    upstream.on("close", () => sockets.delete(upstream))
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  const proxyUrl = new URL(databaseUrl)
  proxyUrl.port = String(port)
  return {
    url: proxyUrl.toString(),
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

describe("migrate CLI errors", () => {
  it("prints only a fixed category and safe code without host, port, user or password", async () => {
    const port = await freePort()
    const username = `migrate_user_${randomUUID()}`
    const password = `migrate-password-${randomUUID()}`
    const result = spawnSync(process.execPath, [CLI], {
      encoding: "utf8",
      env: {
        ...process.env,
        DATABASE_URL: `postgres://${username}:${password}@127.0.0.1:${port}/postgres`,
      },
    })

    expect(result.status).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toBe("migrate failed: could not connect to the database (ECONNREFUSED)\n")
    for (const leak of [
      "127.0.0.1",
      String(port),
      username,
      password,
      "postgres://",
      "Unhandled",
      "at ",
    ]) {
      expect(result.stderr).not.toContain(leak)
    }
  })

  it("bounds the connection attempt and exits with code 1 on a silent server", async () => {
    const silentSockets = new Set<Socket>()
    const silent = createServer((socket) => {
      silentSockets.add(socket)
      socket.on("close", () => silentSockets.delete(socket))
    })
    await new Promise<void>((resolve, reject) => {
      silent.once("error", reject)
      silent.listen(0, "127.0.0.1", () => resolve())
    })
    const address = silent.address()
    const port = typeof address === "object" && address ? address.port : 0
    const username = `migrate_timeout_user_${randomUUID()}`
    const password = `migrate-timeout-password-${randomUUID()}`
    let child: ChildProcess | undefined
    try {
      child = spawn(process.execPath, [CLI], {
        env: {
          ...process.env,
          DATABASE_URL: `postgres://${username}:${password}@127.0.0.1:${port}/postgres`,
        },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stdout = ""
      let stderr = ""
      child.stdout?.setEncoding("utf8")
      child.stderr?.setEncoding("utf8")
      child.stdout?.on("data", (chunk: string) => {
        stdout += chunk
      })
      child.stderr?.on("data", (chunk: string) => {
        stderr += chunk
      })
      const exited = once(child, "exit")

      const result = await within(exited, 5_000)
      expect(result).not.toBe("timeout")
      if (result === "timeout") return
      expect(result[0]).toBe(1)
      expect(stdout).toBe("")
      expect(stderr).toBe("migrate failed: could not connect to the database\n")
      for (const leak of [
        "127.0.0.1",
        String(port),
        username,
        password,
        "postgres://",
        "Unhandled",
        "at ",
      ]) {
        expect(stderr).not.toContain(leak)
      }
    } finally {
      if (child && child.exitCode === null) {
        const exited = once(child, "exit")
        child.kill("SIGKILL")
        await exited
      }
      for (const socket of silentSockets) socket.destroy()
      await new Promise<void>((resolve) => silent.close(() => resolve()))
    }
  })
})

describe("migrate CLI shutdown", () => {
  const database = setupTestDatabase()

  it("exits within the bounded client shutdown when the socket never closes", async () => {
    const proxy = await startHoldFirstConnectionProxy(database.url)
    let child: ChildProcess | undefined
    try {
      child = spawn(process.execPath, [CLI], {
        env: {
          ...process.env,
          DATABASE_URL: proxy.url,
        },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stdout = ""
      let stderr = ""
      child.stdout?.setEncoding("utf8")
      child.stderr?.setEncoding("utf8")
      child.stdout?.on("data", (chunk: string) => {
        stdout += chunk
      })
      child.stderr?.on("data", (chunk: string) => {
        stderr += chunk
      })
      const exited = once(child, "exit")

      const result = await within(exited, 8_000)
      expect(result).not.toBe("timeout")
      if (result === "timeout") return
      expect(result[0]).toBe(0)
      expect(stdout).toBe("Migrations applied.\n")
      expect(stderr).toBe("")
      const proxyUrl = new URL(proxy.url)
      for (const leak of [
        proxy.url,
        proxyUrl.hostname,
        proxyUrl.port,
        decodeURIComponent(proxyUrl.username),
        decodeURIComponent(proxyUrl.password),
      ]) {
        expect(stderr).not.toContain(leak)
      }
    } finally {
      if (child && child.exitCode === null) {
        const exited = once(child, "exit")
        child.kill("SIGKILL")
        await exited
      }
      await proxy.close()
    }
  })

  it("does not bound the duration of the migration itself", async () => {
    const locker = await database.pool.connect()
    await locker.query("begin")
    await locker.query("lock table drizzle.__drizzle_migrations in access exclusive mode")
    const lockerPid = await locker.query<{ pid: number }>("select pg_backend_pid() as pid")
    let child: ChildProcess | undefined
    try {
      child = spawn(process.execPath, [CLI], {
        env: {
          ...process.env,
          DATABASE_URL: database.url,
        },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stdout = ""
      let stderr = ""
      child.stdout?.setEncoding("utf8")
      child.stderr?.setEncoding("utf8")
      child.stdout?.on("data", (chunk: string) => {
        stdout += chunk
      })
      child.stderr?.on("data", (chunk: string) => {
        stderr += chunk
      })
      const exited = once(child, "exit")

      await waitFor(async () => {
        const result = await database.pool.query<{ pid: number }>(
          `select pid from pg_stat_activity
            where datname = current_database()
              and pid <> pg_backend_pid()
              and pid <> $1
              and state = 'active'
              and wait_event_type = 'Lock'
              and query like '%__drizzle_migrations%'`,
          [lockerPid.rows[0]!.pid]
        )
        return result.rows[0]?.pid
      })
      await new Promise((resolve) => setTimeout(resolve, 2_300))
      await locker.query("rollback")

      const result = await within(exited, 10_000)
      expect(result).not.toBe("timeout")
      if (result === "timeout") return
      expect(result[0]).toBe(0)
      expect(stdout).toBe("Migrations applied.\n")
      expect(stderr).toBe("")
    } finally {
      if (child && child.exitCode === null) {
        const exited = once(child, "exit")
        child.kill("SIGKILL")
        await exited
      }
      await locker.query("rollback").catch(() => undefined)
      locker.release()
    }
  })
})
