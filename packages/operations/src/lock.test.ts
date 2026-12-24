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
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { pathToFileURL } from "node:url"

import { afterEach, describe, expect, it, vi } from "vitest"

import type { Durability } from "./durability.ts"
import {
  acquireOperationLock,
  releaseActiveOperationLocks,
  type OperationLockOwner,
} from "./lock.ts"

const roots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  releaseActiveOperationLocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const makeRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "portfolio-ops-lock-"))
  roots.push(root)
  return root
}

const lockDirectory = (directory: string) => join(directory, ".operation.lock")
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const waitForFile = async (path: string, timeoutMs = 10_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`)
    await delay(2)
  }
}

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

  it("recovers an old ownerless or empty-owner lock when the socket has no listener", async () => {
    for (const variant of ["missing-owner", "missing-owner-no-socket", "empty-owner"] as const) {
      const directory = join(makeRoot(), "backups")
      const lockDir = lockDirectory(directory)
      mkdirSync(lockDir, { recursive: true, mode: 0o700 })
      if (variant !== "missing-owner-no-socket") await createDeadSocket(lockDir)
      if (variant === "empty-owner") {
        writeFileSync(join(lockDir, "owner.json"), "", { mode: 0o600 })
      } else {
        const old = new Date(Date.now() - 10 * 60_000)
        utimesSync(lockDir, old, old)
      }
      const lock = await acquireOperationLock(directory)
      expect(lock.owner.token).toBeTruthy()
      lock.release()
      expect(existsSync(lockDir)).toBe(false)
    }
  })

  it("refuses a missing or empty owner while the socket still has a listener", async () => {
    for (const variant of ["empty-owner", "missing-owner"] as const) {
      const directory = join(makeRoot(), "backups")
      const raw = await createRawLock(directory, {}, true)
      const lockDir = lockDirectory(directory)
      const ownerPath = join(lockDir, "owner.json")
      if (variant === "empty-owner") {
        writeFileSync(ownerPath, "", { mode: 0o600 })
      } else {
        rmSync(ownerPath, { force: true })
        const old = new Date(Date.now() - 10 * 60_000)
        utimesSync(lockDir, old, old)
      }
      try {
        await expect(acquireOperationLock(directory)).rejects.toThrow(/already running/)
        expect(existsSync(lockDir)).toBe(true)
      } finally {
        await raw.close()
      }
    }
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

  it("fsyncs owner.json before publishing the lock and cleans up when that sync fails", async () => {
    const directory = join(makeRoot(), "backups")
    const events: string[] = []
    const recording: Durability = {
      syncFile: (path) => events.push(`file:${basename(path)}`),
      syncDirectory: (path) => events.push(`dir:${basename(path)}`),
    }
    const lock = await acquireOperationLock(directory, recording)
    const fileIndex = events.findIndex((event) => event.startsWith("file:owner.json."))
    const dirIndex = events.indexOf("dir:.operation.lock")
    expect(fileIndex).toBeGreaterThan(-1)
    expect(dirIndex).toBeGreaterThan(fileIndex)
    lock.release()

    const failedDirectory = join(makeRoot(), "failing-backups")
    await expect(
      acquireOperationLock(failedDirectory, {
        syncFile: () => {
          throw new Error("owner sync failed")
        },
        syncDirectory: () => undefined,
      })
    ).rejects.toThrow(/owner sync failed/)
    expect(existsSync(lockDirectory(failedDirectory))).toBe(false)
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

  it("renames the lock away before closing the listener so a contender can interleave safely", async () => {
    const directory = join(makeRoot(), "backups")
    let contenderPromise: Promise<Awaited<ReturnType<typeof acquireOperationLock>>> | undefined
    const interleaving: Durability = {
      syncFile: () => undefined,
      syncDirectory: (path) => {
        // The release flushes the parent directory after renaming the old lock away and before
        // closing its listener. Start a contender right in that window.
        if (path === directory && contenderPromise === undefined) {
          contenderPromise = acquireOperationLock(directory)
        }
      },
    }
    const lock = await acquireOperationLock(directory, interleaving)
    let oldOwnerPresentAtClose = false
    const originalClose = net.Server.prototype.close
    vi.spyOn(net.Server.prototype, "close").mockImplementation(function (
      this: net.Server,
      ...args: unknown[]
    ) {
      try {
        if (
          readFileSync(join(lockDirectory(directory), "owner.json"), "utf8").includes(
            lock.owner.token
          )
        ) {
          oldOwnerPresentAtClose = true
        }
      } catch {
        // No owner file at close is the safe outcome.
      }
      return (originalClose as (...a: unknown[]) => net.Server).apply(this, args) as never
    } as never)
    let contender: Awaited<ReturnType<typeof acquireOperationLock>> | undefined
    try {
      lock.release()
      expect(oldOwnerPresentAtClose).toBe(false)
      if (!contenderPromise) throw new Error("contender did not start during release")
      contender = await contenderPromise
      expect(contender.owner.token).not.toBe(lock.owner.token)
      // The old release never moved or removed the new lock created after its rename.
      expect(readFileSync(join(lockDirectory(directory), "owner.json"), "utf8")).toContain(
        contender.owner.token
      )
    } finally {
      if (!contender && contenderPromise) {
        contender = await contenderPromise.catch(() => undefined)
      }
      vi.restoreAllMocks()
      contender?.release()
      rmSync(lockDirectory(directory), { recursive: true, force: true })
    }
  })

  it("has no overlap in hundreds of rounds with four separate processes", async () => {
    const root = makeRoot()
    const directory = join(root, "backups")
    mkdirSync(directory, { mode: 0o700 })
    const rounds = 200
    const labels = ["a", "b", "c", "d"]
    const script = join(root, "worker.mts")
    const moduleUrl = pathToFileURL(join(import.meta.dirname, "lock.ts")).href
    writeFileSync(
      script,
      `import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { acquireOperationLock } from "${moduleUrl}"
const [dir, root, label, rounds] = process.argv.slice(2)
const total = Number(rounds)
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (path: string) => {
  while (!existsSync(path)) await delay(1)
}
const writeResult = (round: number, text: string) => {
  const path = join(root, "out", "result-" + round + "-" + label)
  writeFileSync(path + ".tmp", text)
  renameSync(path + ".tmp", path)
}
mkdirSync(join(root, "out"), { recursive: true })
for (let round = 0; round < total; round += 1) {
  writeFileSync(join(root, "out", "ready-" + round + "-" + label), "1")
  await waitFor(join(root, "out", "go-" + round))
  try {
    const lock = await acquireOperationLock(dir)
    writeResult(round, "won")
    await waitFor(join(root, "out", "release-" + round))
    lock.release()
  } catch (error) {
    writeResult(round, "refused:" + (error as Error).message)
  }
  writeFileSync(join(root, "out", "done-" + round + "-" + label), "1")
}
`
    )
    const children = labels.map((label) => {
      const child = spawn(process.execPath, [script, directory, root, label, String(rounds)], {
        stdio: ["ignore", "ignore", "pipe"],
      })
      let stderr = ""
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
      const closed = once(child, "close").then(([code]) => {
        expect(code, stderr).toBe(0)
        return stderr
      })
      return { label, child, closed }
    })
    try {
      for (let round = 0; round < rounds; round += 1) {
        for (const { label } of children) {
          await waitForFile(join(root, "out", `ready-${round}-${label}`))
        }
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
        writeFileSync(join(root, "out", `go-${round}`), "1")
        for (const { label } of children) {
          await waitForFile(join(root, "out", `result-${round}-${label}`))
        }
        const results = labels.map((label) =>
          readFileSync(join(root, "out", `result-${round}-${label}`), "utf8")
        )
        expect(results.filter((result) => result === "won")).toHaveLength(1)
        for (const result of results) {
          if (result !== "won") {
            expect(result).toMatch(
              /refused:.*(already running|changed while reclaiming|could not acquire)/
            )
          }
        }
        expect(existsSync(lockDirectory(directory))).toBe(true)
        writeFileSync(join(root, "out", `release-${round}`), "1")
        for (const { label } of children) {
          await waitForFile(join(root, "out", `done-${round}-${label}`))
        }
        expect(existsSync(lockDirectory(directory))).toBe(false)
      }
      for (const { closed } of children) await closed
    } finally {
      for (const { child } of children) {
        if (child.exitCode === null) child.kill("SIGKILL")
      }
      await Promise.allSettled(children.map(({ closed }) => closed))
    }
  }, 120_000)
})
