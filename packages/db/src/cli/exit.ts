import type { Writable } from "node:stream"

export const writeToStream = (stream: Writable, message: string): Promise<void> =>
  new Promise<void>((resolve) => {
    stream.write(message, () => resolve())
  })

// Wait for the message to be flushed before terminating, and force process exit so a lingering
// socket or client handle cannot keep a CLI alive.
export const exitAfterWriting = async (
  stream: Writable,
  message: string,
  code: number
): Promise<never> => {
  await writeToStream(stream, message)
  process.exit(code)
}
