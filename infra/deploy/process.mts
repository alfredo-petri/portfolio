// The only place that starts processes. Each child leads a session of its own: Ctrl-C, a lost SSH
// session and a signal to the process group reach the operation, which goes on, and not the command
// that it is waiting for, which would die halfway. A control group is not a process group: a systemd
// unit also needs KillMode=mixed.
import { spawn, spawnSync, type StdioOptions } from "node:child_process"

export type ProcessResult = {
  // Null when a signal ended the process.
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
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
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    const timer = setTimeout(() => {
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
    ...(options.stdio ? { stdio: options.stdio } : {}),
  }
  const { status, stdout, stderr, error } = spawnSync(command, args, spawnOptions)
  return { status, stdout: stdout ?? "", stderr: stderr ?? "", error }
}
