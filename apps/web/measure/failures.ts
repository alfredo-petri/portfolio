// What an error may say in a log or in an annotation. The ones of the browser, of Playwright, of a
// parser or of the system may repeat what a page wrote, so only known codes of theirs are said.

/** An error of the measurement itself, whose text is written here and has nothing of a page. */
export class MeasurementError extends Error {}

const BROWSER_CODES = [
  "ERR_ABORTED",
  "ERR_CERT_AUTHORITY_INVALID",
  "ERR_CONNECTION_CLOSED",
  "ERR_CONNECTION_REFUSED",
  "ERR_CONNECTION_RESET",
  "ERR_CONTENT_LENGTH_MISMATCH",
  "ERR_EMPTY_RESPONSE",
  "ERR_HTTP2_PROTOCOL_ERROR",
  "ERR_INCOMPLETE_CHUNKED_ENCODING",
  "ERR_INVALID_REDIRECT",
  "ERR_INVALID_RESPONSE",
  "ERR_NAME_NOT_RESOLVED",
  "ERR_SSL_PROTOCOL_ERROR",
  "ERR_TIMED_OUT",
  "ERR_TOO_MANY_REDIRECTS",
]
const SYSTEM_CODES = ["EACCES", "EADDRINUSE", "ECONNREFUSED", "ENOENT", "ENOMEM", "ENOSPC", "EPIPE"]

export const failureOf = (error: unknown): string => {
  if (error instanceof MeasurementError) return error.message
  if (error instanceof Error) {
    if (error.name === "TimeoutError") return "it took too long"
    const said = /^(?:page\.goto: )?net::([A-Z0-9_]+) at /.exec(error.message)?.[1]
    if (said && BROWSER_CODES.includes(said)) return `the browser said ${said}`
    const { code } = error as NodeJS.ErrnoException
    if (code && SYSTEM_CODES.includes(code)) return `the system said ${code}`
  }
  return "it failed for another reason"
}

/** What is still waiting for a browser that was closed fails like this, and nobody listens to it. */
export const isClosed = (error: unknown): boolean =>
  /Protocol error|Target closed|has been closed/.test(String(error))

/** Runs a command that writes nothing else of an error, wherever it comes from, and then ends. */
export const runCommand = async (name: string, command: () => Promise<void>): Promise<void> => {
  const fail = (error: unknown): never => {
    console.error(`${name}: ${failureOf(error)}`)
    process.exit(1)
  }
  process.on("uncaughtException", fail)
  process.on("unhandledRejection", (error) => {
    if (!isClosed(error)) fail(error)
  })
  try {
    await command()
  } catch (error) {
    fail(error)
  }
}
