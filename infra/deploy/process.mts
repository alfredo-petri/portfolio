// The only place that starts processes. Each child leads a session of its own: Ctrl-C, a lost SSH
// session and a signal to the process group reach the operation, which goes on, and not the command
// that it is waiting for, which would die halfway. A control group is not a process group: a systemd
// unit also needs KillMode=mixed.
import { spawn, spawnSync, type ChildProcessByStdio, type StdioOptions } from "node:child_process"
import type { Readable } from "node:stream"

export type ProcessResult = {
  // Null when a signal ended the process.
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

// Descriptors that every child gets a copy of. A lock on one of them lasts until the last child that
// got it ends, also when this process is killed first.
const lent = new Set<number>()
export const lendToChildren = (descriptor: number): (() => void) => {
  lent.add(descriptor)
  return () => void lent.delete(descriptor)
}

export const runProcess = (
  command: string,
  args: readonly string[],
  options: {
    readonly env: NodeJS.ProcessEnv
    readonly timeoutMs: number
    // Names the command in the error of a timeout, without its arguments.
    readonly label: string
  }
): Promise<ProcessResult> =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: options.env,
      stdio: ["ignore", "pipe", "pipe", ...lent],
      detached: true,
    }) as ChildProcessByStdio<null, Readable, Readable>
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    const timer = setTimeout(() => {
      // The child leads a session and process group of our own making: end both, so no grandchild
      // (a shell running nginx -t, for instance) keeps pipes or the lock of the commands open. No
      // other group is ever signalled.
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL")
        } catch {
          // It already ended.
        }
      }
      child.kill("SIGKILL")
      // A grandchild may keep the pipes open after the command dies; do not wait for it.
      child.stdout.destroy()
      child.stderr.destroy()
      reject(new Error(`${options.label} timed out after ${options.timeoutMs} ms`))
    }, options.timeoutMs)
    child.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once("close", (status) => {
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })

// Blocks the event loop.
export const runProcessSync = (
  command: string,
  args: readonly string[],
  options: {
    readonly env?: NodeJS.ProcessEnv
    readonly timeoutMs: number
    readonly stdio?: StdioOptions
  }
): ProcessResult & { readonly error?: Error | undefined } => {
  // Node passes `detached` on here too, although its types only name it for spawn().
  const spawnOptions = {
    encoding: "utf8" as const,
    timeout: options.timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    detached: true,
    ...(options.env ? { env: options.env } : {}),
    stdio: options.stdio ?? ["ignore", "pipe", "pipe", ...lent],
  }
  const { status, stdout, stderr, error } = spawnSync(command, args, spawnOptions)
  return { status, stdout: stdout ?? "", stderr: stderr ?? "", error }
}
