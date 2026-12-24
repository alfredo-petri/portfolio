import { spawn } from "node:child_process"
import { once } from "node:events"
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  utimesSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { afterEach, describe, expect, it } from "vitest"

import {
  acquireOperationLock,
  releaseActiveOperationLocks,
  type OperationLockOwner,
} from "./lock.ts"

const roots: string[] = []
afterEach(() => {
  releaseActiveOperationLocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const makeRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-ops-lock-"))
  roots.push(root)
  return root
}

const lockDirectory = (directory: string) => join(directory, ".operation.lock")

const createDeadSocket = async (lockDir: string): Promise<void> => {
  const server = net.createServer((socket) => socket.end())
  const fd = openSync(lockDir, "r")
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(`/proc/self/fd/${fd}/holder.sock`, () => resolve())
    })
  } finally {
    closeSync(fd)
  }
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

const createRawLock = async (
  directory: string,
  overrides: Partial<OperationLockOwner> = {},
  listening = false
): Promise<{ close: () => Promise<void> }> => {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const lockDir = lockDirectory(directory)
  mkdirSync(lockDir, { mode: 0o700 })
  chmodSync(lockDir, 0o700)
  const owner: OperationLockOwner = {
    version: 2,
    token: "raw-token",
    pid: 1,
    hostname: "container-or-host",
    namespace: "pid:[1]",
    processStart: "1",
    startedAt: "2026-12-24T00:00:00.000Z",
    ...overrides,
  }
  writeFileSync(join(lockDir, "owner.json"), JSON.stringify(owner), { mode: 0o600 })
  let server: net.Server | undefined
  if (listening) {
    server = net.createServer((socket) => socket.end())
    const fd = openSync(lockDir, "r")
    const reference = `/proc/self/fd/${fd}/holder.sock`
    try {
      await new Promise<void>((resolve, reject) => {
        server!.once("error", reject)
        server!.listen(reference, () => resolve())
      })
    } finally {
      closeSync(fd)
    }
    server.unref()
  }
  return {
    close: async () => {
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
      rmSync(lockDir, { recursive: true, force: true })
    },
  }
}

describe("local backup operation lock", () => {
  it("refuses a concurrent holder explicitly and releases cleanly", async () => {
    const directory = join(makeRoot(), "backups")
    const first = await acquireOperationLock(directory)
    expect(first.owner.version).toBe(2)
    expect(first.owner.pid).toBe(process.pid)
    expect(first.owner.namespace).toMatch(/^pid:|unknown/)
    await expect(acquireOperationLock(directory)).rejects.toThrow(/already running/)
    first.release()
    const second = await acquireOperationLock(directory)
    second.release()
    expect(existsSync(lockDirectory(directory))).toBe(false)
  })

  it("recovers a dead PID 1 holder left by a killed container or the host systemd PID", async () => {
    const directory = join(makeRoot(), "backups")
    const lockDir = lockDirectory(directory)
    mkdirSync(lockDir, { recursive: true, mode: 0o700 })
    await createDeadSocket(lockDir)
    writeFileSync(
      join(lockDir, "owner.json"),
      JSON.stringify({
        version: 2,
        token: "dead-pid-one",
        pid: 1,
        hostname: "host",
        namespace: "pid:[4026531836]",
        processStart: "1",
        startedAt: "2026-12-24T00:00:00.000Z",
      }),
      { mode: 0o600 }
    )
    const lock = await acquireOperationLock(directory)
    expect(lock.owner.pid).toBe(process.pid)
    lock.release()

    // A non-directory lock path is inconclusive and must not be removed.
    rmSync(lockDir, { recursive: true, force: true })
    writeFileSync(lockDir, "1\nlegacy-stale\n", { mode: 0o600 })
    await expect(acquireOperationLock(directory)).rejects.toThrow(/not a directory|not safe/)
    expect(existsSync(lockDir)).toBe(true)
    rmSync(lockDir, { force: true })
    const fresh = await acquireOperationLock(directory)
    fresh.release()
  })

  it("treats a live holder in another PID namespace as active even with PID 1 in the metadata", async () => {
    const directory = join(makeRoot(), "backups")
    const raw = await createRawLock(
      directory,
      { pid: 1, hostname: "other-container", namespace: "pid:[4026539999]" },
      true
    )
    try {
      await expect(acquireOperationLock(directory)).rejects.toThrow(/already running/)
    } finally {
      await raw.close()
    }
    const lock = await acquireOperationLock(directory)
    lock.release()
  })

  it("has one winner in a barrier race, including contenders reclaiming one stale lock", async () => {
    for (const stale of [false, true]) {
      const repetitions = stale ? 5 : 2
      for (let repetition = 0; repetition < repetitions; repetition += 1) {
        const root = makeRoot()
        const directory = join(root, "backups")
        mkdirSync(directory, { mode: 0o700 })
        if (stale) {
          mkdirSync(lockDirectory(directory), { mode: 0o700 })
          await createDeadSocket(lockDirectory(directory))
          writeFileSync(
            join(lockDirectory(directory), "owner.json"),
            JSON.stringify({
              version: 2,
              token: "stale-race",
              pid: 1,
              hostname: "dead-container",
              namespace: "pid:[4026539000]",
              processStart: "1",
              startedAt: "2026-12-24T00:00:00.000Z",
            }),
            { mode: 0o600 }
          )
        }
        const script = join(root, "contender.mts")
        const moduleUrl = pathToFileURL(join(import.meta.dirname, "lock.ts")).href
        writeFileSync(
          script,
          `import { existsSync, writeFileSync } from "node:fs"
import { acquireOperationLock } from "${moduleUrl}"
const [dir, ready, barrier, label] = process.argv.slice(2)
writeFileSync(ready, label)
while (!existsSync(barrier)) await new Promise((resolve) => setTimeout(resolve, 2))
try {
  const lock = await acquireOperationLock(dir)
  process.stdout.write("acquired:" + label)
  await new Promise((resolve) => setTimeout(resolve, 200))
  lock.release()
} catch (error) {
  process.stdout.write("refused:" + label + ":" + (error as Error).message)
}
`
        )
        const barrier = join(root, `barrier-${stale}-${repetition}`)
        const labels = ["a", "b", "c", "d"]
        const children = labels.map((label) => {
          const child = spawn(
            process.execPath,
            [script, directory, join(root, `ready-${label}`), barrier, label],
            { stdio: ["ignore", "pipe", "pipe"] }
          )
          let out = ""
          child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk))
          const closed = once(child, "close").then(([code]) => {
            expect(code).toBe(0)
            return out
          })
          return { label, closed }
        })
        for (const { label } of children) {
          const deadline = Date.now() + 5_000
          while (!existsSync(join(root, `ready-${label}`))) {
            if (Date.now() > deadline) throw new Error(`contender ${label} did not start`)
            await new Promise((resolve) => setTimeout(resolve, 5))
          }
        }
        writeFileSync(barrier, "go")
        const results = await Promise.all(children.map(({ closed }) => closed))
        const winners = results.filter((result) => result.startsWith("acquired:"))
        const refused = results.filter((result) => result.startsWith("refused:"))
        expect(winners).toHaveLength(1)
        expect(refused).toHaveLength(labels.length - 1)
        for (const result of refused) expect(result).toContain("already running")
        expect(existsSync(lockDirectory(directory))).toBe(false)
      }
    }
  })
  it("refuses indeterminate permission errors instead of reclaiming the active lock", async () => {
    const directory = join(makeRoot(), "backups")
    const raw = await createRawLock(directory, {}, true)
    const lockDir = lockDirectory(directory)
    const ownerPath = join(lockDir, "owner.json")
    const old = new Date(Date.now() - 10 * 60_000)
    utimesSync(lockDir, old, old)
    chmodSync(ownerPath, 0)
    try {
      await expect(acquireOperationLock(directory)).rejects.toThrow(/not safe|not readable|verif/)
      expect(existsSync(lockDir)).toBe(true)
      expect(existsSync(ownerPath)).toBe(true)
    } finally {
      chmodSync(ownerPath, 0o600)
      await raw.close()
    }
  })

  it("refuses an inconclusive socket probe permission error instead of reclaiming", async () => {
    const directory = join(makeRoot(), "backups")
    const raw = await createRawLock(directory, {}, true)
    const lockDir = lockDirectory(directory)
    const socketPath = join(lockDir, "holder.sock")
    chmodSync(socketPath, 0)
    try {
      await expect(acquireOperationLock(directory)).rejects.toThrow(/not safe|inconclusive|verif/)
      expect(existsSync(lockDir)).toBe(true)
    } finally {
      chmodSync(socketPath, 0o600)
      await raw.close()
    }
  })

  it("releases only a lock whose owner token still matches", async () => {
    const directory = join(makeRoot(), "backups")
    const lock = await acquireOperationLock(directory)
    const ownerPath = join(lockDirectory(directory), "owner.json")
    const foreign = {
      ...lock.owner,
      token: "foreign-token",
    }
    writeFileSync(ownerPath, JSON.stringify(foreign), { mode: 0o600 })
    lock.release()
    expect(existsSync(lockDirectory(directory))).toBe(true)
    expect(JSON.parse(readFileSync(ownerPath, "utf8")).token).toBe("foreign-token")
    rmSync(lockDirectory(directory), { recursive: true, force: true })
  })

  it("never overlaps in hundreds of in-process contention rounds, with and without stale locks", async () => {
    const directory = join(makeRoot(), "backups")
    mkdirSync(directory, { mode: 0o700 })
    for (let round = 0; round < 200; round += 1) {
      if (round % 10 === 0) {
        const lockDir = lockDirectory(directory)
        mkdirSync(lockDir, { mode: 0o700 })
        await createDeadSocket(lockDir)
        writeFileSync(
          join(lockDir, "owner.json"),
          JSON.stringify({
            version: 2,
            token: `stale-${round}`,
            pid: 1,
            hostname: "dead",
            namespace: "pid:[1]",
            processStart: "1",
            startedAt: "2026-12-24T00:00:00.000Z",
          }),
          { mode: 0o600 }
        )
      }
      const results = await Promise.allSettled(
        Array.from({ length: 4 }, () => acquireOperationLock(directory))
      )
      const winners = results.filter(
        (
          result
        ): result is PromiseFulfilledResult<Awaited<ReturnType<typeof acquireOperationLock>>> =>
          result.status === "fulfilled"
      )
      expect(winners).toHaveLength(1)
      for (const result of results) {
        if (result.status === "rejected") {
          expect(String(result.reason)).toMatch(/already running|could not acquire/)
        }
      }
      winners[0]!.value.release()
      expect(existsSync(lockDirectory(directory))).toBe(false)
    }
  }, 60_000)
})
