import { spawn } from "node:child_process"

export type LogCommand = {
  readonly command: string
  readonly args: readonly string[]
}

export type CaptureLogOptions = {
  readonly marker: string
  readonly timeoutMs?: number
  readonly maxBytes?: number
}

export const LOG_CAPTURE_TIMEOUT_MS = 10_000
export const LOG_CAPTURE_MAX_BYTES = 64 * 1024 * 1024

// Follows the log stream until the marker is present, then stops the reader. A marker was already
// written to the same stream after the event under test, so its presence proves the capture
// includes every earlier event. Failures never include the captured output in their message.
export const captureLogUntilMarker = (
  { command, args }: LogCommand,
  {
    marker,
    timeoutMs = LOG_CAPTURE_TIMEOUT_MS,
    maxBytes = LOG_CAPTURE_MAX_BYTES,
  }: CaptureLogOptions
): Promise<string> =>
  new Promise((resolve, reject) => {
    if (marker.length === 0) {
      reject(new Error("The server log marker must not be empty."))
      return
    }
    const child = spawn(command, [...args], { stdio: ["ignore", "pipe", "pipe"] })
    let output = ""
    let bytes = 0
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const stop = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    }
    const finish = (result: { output: string } | { error: Error }) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      stop()
      if ("error" in result) reject(result.error)
      else resolve(result.output)
    }
    const fail = (message: string) => finish({ error: new Error(message) })

    const onData = (chunk: Buffer | string) => {
      if (settled) return
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8")
      bytes += Buffer.byteLength(text)
      if (bytes > maxBytes) {
        fail(`The server log exceeded the capture limit of ${maxBytes} bytes.`)
        return
      }
      output += text
      if (output.includes(marker)) finish({ output })
    }

    child.stdout.on("data", onData)
    child.stderr.on("data", onData)
    child.on("error", (error) => {
      const code = "code" in error && typeof error.code === "string" ? error.code : "spawn failure"
      fail(`Could not read the server log (${code}).`)
    })
    child.on("close", (code, signal) => {
      fail(
        `The server log reader exited before the marker (code ${code ?? "none"}, signal ${signal ?? "none"}).`
      )
    })
    timer = setTimeout(() => {
      fail(`Timed out after ${timeoutMs} ms waiting for the server log marker.`)
    }, timeoutMs)
  })
