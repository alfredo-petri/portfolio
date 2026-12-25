import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { existsSync, lstatSync } from "node:fs"

/** Sends one datagram to a Unix socket. Node dgram has no AF_UNIX datagram support. */
export const sendUnixDatagram = (socketPath: string, payload: string): void => {
  sendUnixDatagramBytes(socketPath, Buffer.from(payload, "utf8"))
}

export const sendUnixDatagramBytes = (socketPath: string, payload: Buffer): void => {
  const result = spawnSync(
    "python3",
    [
      "-c",
      "import socket, sys\ns = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)\ns.sendto(sys.stdin.buffer.read(), sys.argv[1])\ns.close()\n",
      socketPath,
    ],
    { input: payload }
  )
  if (result.status !== 0) {
    throw new Error(
      `sendUnixDatagram failed: ${result.stderr?.toString() || result.error?.message}`
    )
  }
}

export const sendUnixDatagrams = (socketPath: string, payloads: readonly Buffer[]): void => {
  const chunks: Buffer[] = []
  for (const payload of payloads) {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(payload.length, 0)
    chunks.push(length, payload)
  }
  const result = spawnSync(
    "python3",
    [
      "-c",
      "import socket, struct, sys\ndata = sys.stdin.buffer.read()\ns = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)\noffset = 0\nwhile offset + 4 <= len(data):\n    size = struct.unpack('>I', data[offset:offset+4])[0]\n    offset += 4\n    s.sendto(data[offset:offset+size], sys.argv[1])\n    offset += size\ns.close()\n",
      socketPath,
    ],
    { input: Buffer.concat(chunks), maxBuffer: 16 * 1024 * 1024 }
  )
  if (result.status !== 0) {
    throw new Error(
      `sendUnixDatagrams failed: ${result.stderr?.toString() || result.error?.message}`
    )
  }
}

export interface StartedSanitizer {
  readonly process: ChildProcess
  readonly socketPath: string
  readonly outputPath: string
  readonly auditPath: string
  stop(): Promise<number | null>
}

export const waitFor = async <T,>(
  probe: () => T | undefined | false,
  { timeoutMs = 10_000, intervalMs = 25, message = "condition" } = {}
): Promise<T> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${message}`)
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

const waitForSocket = (path: string) =>
  waitFor(
    () => {
      if (!existsSync(path)) return undefined
      try {
        return lstatSync(path).isSocket() ? true : undefined
      } catch {
        return undefined
      }
    },
    { message: `socket ${path}` }
  )

export const startSanitizer = async ({
  socketPath,
  outputPath,
  auditPath,
  maxBytes = 10 * 1024 * 1024,
  keep = 5,
  maxTotalBytes,
  flushIntervalMs,
  signal,
}: {
  socketPath: string
  outputPath: string
  auditPath: string
  maxBytes?: number
  keep?: number
  maxTotalBytes?: number
  flushIntervalMs?: number
  signal?: AbortSignal
}): Promise<StartedSanitizer> => {
  if (signal?.aborted) throw new Error("sanitizer startup aborted")
  const child = spawn(
    "python3",
    [
      new URL("../../sanitizer.py", import.meta.url).pathname,
      "--socket",
      socketPath,
      "--output",
      outputPath,
      "--audit",
      auditPath,
      "--max-bytes",
      String(maxBytes),
      "--keep",
      String(keep),
      ...(maxTotalBytes === undefined ? [] : ["--max-total-bytes", String(maxTotalBytes)]),
      ...(flushIntervalMs === undefined ? [] : ["--flush-interval-ms", String(flushIntervalMs)]),
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  )
  let stderr = ""
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString()
  })
  const abort = (): void => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM")
  }
  signal?.addEventListener("abort", abort, { once: true })
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const fail = (error: Error) => {
        if (!settled) {
          settled = true
          reject(error)
        }
      }
      child.once("exit", (code) =>
        fail(
          new Error(
            signal?.aborted
              ? "sanitizer startup aborted"
              : `sanitizer exited early with ${code}: ${stderr}`
          )
        )
      )
      void waitForSocket(socketPath)
        .then(() => {
          setTimeout(() => {
            if (settled) return
            if (signal?.aborted) {
              fail(new Error("sanitizer startup aborted"))
              return
            }
            if (child.exitCode !== null || child.signalCode !== null) {
              fail(new Error(`sanitizer exited early with ${child.exitCode}: ${stderr}`))
              return
            }
            settled = true
            resolve()
          }, 100)
        })
        .catch((error) => {
          fail(new Error(signal?.aborted ? "sanitizer startup aborted" : String(error)))
        })
    })
  } catch (error) {
    abort()
    throw error
  } finally {
    signal?.removeEventListener("abort", abort)
  }
  return {
    process: child,
    socketPath,
    outputPath,
    auditPath,
    stop: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return child.exitCode
      child.kill("SIGTERM")
      const exited = await Promise.race([
        new Promise<number | null>((resolve) => child.once("exit", resolve)),
        new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 2_000)),
      ])
      if (exited === "timeout") {
        child.kill("SIGKILL")
        return new Promise<number | null>((resolve) => child.once("exit", resolve))
      }
      return exited
    },
  }
}
