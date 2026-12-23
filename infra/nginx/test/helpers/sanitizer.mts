import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"

/** Sends one datagram to a Unix socket. Node dgram has no AF_UNIX datagram support. */
export const sendUnixDatagram = (socketPath: string, payload: string): void => {
  const result = spawnSync(
    "python3",
    [
      "-c",
      "import socket, sys\ns = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)\ns.sendto(sys.argv[2].encode('utf-8', 'replace'), sys.argv[1])\ns.close()\n",
      socketPath,
      payload,
    ],
    { encoding: "utf8" }
  )
  if (result.status !== 0) {
    throw new Error(`sendUnixDatagram failed: ${result.stderr || result.error?.message}`)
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
  waitFor(() => existsSync(path), { message: `socket ${path}` })

export const startSanitizer = async ({
  socketPath,
  outputPath,
  auditPath,
  maxBytes = 10 * 1024 * 1024,
  keep = 5,
}: {
  socketPath: string
  outputPath: string
  auditPath: string
  maxBytes?: number
  keep?: number
}): Promise<StartedSanitizer> => {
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
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  )
  let stderr = ""
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString()
  })
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const fail = (error: Error) => {
      if (!settled) {
        settled = true
        reject(error)
      }
    }
    child.once("exit", (code) => fail(new Error(`sanitizer exited early with ${code}: ${stderr}`)))
    void waitForSocket(socketPath)
      .then(() => {
        if (!settled) {
          settled = true
          resolve()
        }
      })
      .catch(fail)
  })
  return {
    process: child,
    socketPath,
    outputPath,
    auditPath,
    stop: async () => {
      if (child.exitCode !== null) return child.exitCode
      child.kill("SIGTERM")
      const code = await new Promise<number | null>((resolve) => child.once("exit", resolve))
      return code
    },
  }
}
