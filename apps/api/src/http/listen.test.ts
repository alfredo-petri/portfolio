import { spawn, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { connect, createServer, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import Fastify, { type FastifyInstance } from "fastify"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { listenOn } from "./listen.ts"

const rename = vi.hoisted(() => ({ before: () => {}, after: () => {} }))

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>()
  return {
    ...fs,
    renameSync: (...args: Parameters<typeof fs.renameSync>) => {
      rename.before()
      fs.renameSync(...args)
      rename.after()
    },
  }
})

let directory: string
let path: string
const apps: FastifyInstance[] = []
const children: ChildProcess[] = []

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "listen-"))
  path = join(directory, "a.sock")
})

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL")
      await once(child, "exit")
    }
  }
  await Promise.all(apps.splice(0).map((app) => app.close()))
  rmSync(directory, { recursive: true, force: true })
})

const start = async (): Promise<FastifyInstance> => {
  const app = Fastify()
  apps.push(app)
  await listenOn(app, { kind: "socket", path })
  return app
}

const reach = (): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = connect(path, () => {
      socket.destroy()
      resolve("connected")
    })
    socket.on("error", reject)
  })

const listenInChild = async (backlog = 511): Promise<ChildProcess> => {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `require("node:net").createServer(() => {}).listen({ path: process.argv[1], backlog: ${backlog} }, () => console.log("ready"))`,
      path,
    ],
    { stdio: ["ignore", "pipe", "inherit"] }
  )
  children.push(child)
  await once(child.stdout!, "data")
  return child
}

const leaveOrphan = async (): Promise<void> => {
  const child = await listenInChild()
  child.kill("SIGKILL")
  await once(child, "exit")
  expect(lstatSync(path).isSocket()).toBe(true)
}

describe("listenOn a Unix socket", () => {
  it("lets only the owner and the group connect", async () => {
    await start()
    expect(lstatSync(path).mode & 0o777).toBe(0o660)
    expect(await reach()).toBe("connected")
  })

  it("replaces the socket left by a process that was killed", async () => {
    await leaveOrphan()
    await start()
    expect(await reach()).toBe("connected")
    expect(readdirSync(directory)).toEqual(["a.sock"])
  })

  it("refuses to start and keeps the socket of a live process", async () => {
    await start()
    const { ino } = lstatSync(path)
    await expect(start()).rejects.toThrow("API_SOCKET_PATH is in use by another process")
    expect(lstatSync(path).ino).toBe(ino)
    expect(await reach()).toBe("connected")
  })

  it("keeps the socket of a live process that is not accepting connections", async () => {
    const child = await listenInChild(1)
    child.kill("SIGSTOP")
    const waiting: Socket[] = Array.from({ length: 4 }, () => connect(path).on("error", () => {}))
    await new Promise((resolve) => setTimeout(resolve, 100))
    try {
      await expect(start()).rejects.toThrow("API_SOCKET_PATH")
      expect(lstatSync(path).isSocket()).toBe(true)
    } finally {
      for (const socket of waiting) socket.destroy()
    }
  })

  it.each([
    ["a regular file", () => writeFileSync(path, "content")],
    ["a directory", () => mkdirSync(path)],
    ["a dangling link", () => symlinkSync(join(directory, "missing"), path)],
  ])("refuses to replace %s", async (_case, create) => {
    create()
    await expect(start()).rejects.toThrow("API_SOCKET_PATH is not a socket")
    expect(lstatSync(path)).toBeDefined()
    expect(lstatSync(path).isSocket()).toBe(false)
  })

  it("never deletes the socket of the instance that wins a race for the same orphan", async () => {
    for (let round = 0; round < 10; round++) {
      await leaveOrphan()
      const results = await Promise.allSettled([start(), start(), start()])
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
      expect(await reach()).toBe("connected")
      expect(readdirSync(directory)).toEqual(["a.sock"])
      await Promise.all(apps.splice(0).map((app) => app.close()))
    }
  })

  it("restores a live socket that replaced the orphan just before it was moved aside", async () => {
    await leaveOrphan()
    const other = createServer(() => {})
    rename.before = () => {
      rmSync(path)
      other.listen(path)
    }
    try {
      await expect(start()).rejects.toThrow("API_SOCKET_PATH is in use by another process")
      expect(await reach()).toBe("connected")
      expect(readdirSync(directory)).toEqual(["a.sock"])
    } finally {
      rename.before = () => {}
      other.close()
    }
  })

  it("reports a path taken while a live socket was aside and leaves no extra file", async () => {
    await leaveOrphan()
    const [other, third] = [createServer(() => {}), createServer(() => {})]
    rename.before = () => {
      rmSync(path)
      other.listen(path)
    }
    rename.after = () => void third.listen(path)
    try {
      await expect(start()).rejects.toThrow(
        "API_SOCKET_PATH was taken by another process during startup; run one process per slot"
      )
      expect(await reach()).toBe("connected")
      expect(readdirSync(directory)).toEqual(["a.sock"])
    } finally {
      rename.before = () => {}
      rename.after = () => {}
      other.close()
      third.close()
    }
  })

  it("removes the socket on close", async () => {
    const app = await start()
    await app.close()
    expect(existsSync(path)).toBe(false)
  })
})

describe("listenOn a TCP port", () => {
  it("listens on the configured address", async () => {
    const app = Fastify()
    apps.push(app)
    await listenOn(app, { kind: "tcp", host: "127.0.0.1", port: 0 })
    expect(app.addresses()).toMatchObject([{ address: "127.0.0.1", family: "IPv4" }])
  })
})
