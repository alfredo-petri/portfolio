// Node and PostgreSQL error codes are safe fixed identifiers. Never include error messages, SQL,
// connection strings, causes or client objects: DrizzleQueryError embeds query text and params,
// while pg errors and their client carry host, user, port and password.

const NODE_ERROR_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "EACCES",
  "EADDRINUSE",
  "EADDRNOTAVAIL",
  "EAI_AGAIN",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTDOWN",
  "EHOSTUNREACH",
  "EMFILE",
  "ENETDOWN",
  "ENETUNREACH",
  "ENFILE",
  "ENOBUFS",
  "ENOTFOUND",
  "EPIPE",
  "EPROTO",
  "ERR_INVALID_ARG_TYPE",
  "ERR_INVALID_STATE",
  "ERR_INVALID_URL",
  "ERR_SOCKET_CONNECTION_TIMEOUT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "ETIMEDOUT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
])

const SQLSTATE = /^[0-9A-Z]{5}$/
const MAX_CAUSE_DEPTH = 8

const isSafeCode = (code: string): boolean => SQLSTATE.test(code) || NODE_ERROR_CODES.has(code)

export const safeErrorCode = (error: unknown): string | undefined => {
  const seen = new Set<object>()
  let current: unknown = error
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current && typeof current === "object"; depth++) {
    if (seen.has(current)) break
    seen.add(current)
    const record = current as Record<string, unknown>
    const code = record.code
    if (typeof code === "string" && isSafeCode(code)) return code
    current = record.cause
  }
  return undefined
}

// pg and pg-pool report their own connection timeouts with these fixed messages and no code.
const CONNECTION_TIMEOUT_MESSAGES = new Set([
  "timeout expired",
  "timeout exceeded when trying to connect",
  "Connection terminated due to connection timeout",
])

const isConnectionTimeout = (error: unknown): boolean => {
  let current: unknown = error
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth++) {
    if (CONNECTION_TIMEOUT_MESSAGES.has(current.message)) return true
    current = current.cause
  }
  return false
}

const isConnectionCode = (code: string): boolean =>
  NODE_ERROR_CODES.has(code) || code.startsWith("08")

// One fixed message per category plus an optional allowlisted code. The CLI never echoes messages
// or causes; argument validation messages are written separately before any error can occur.
export const describeCliError = (error: unknown): string => {
  const code = safeErrorCode(error)
  const message =
    code === undefined
      ? isConnectionTimeout(error)
        ? "could not connect to the database"
        : "database operation failed"
      : code.startsWith("28")
        ? "database authentication failed"
        : isConnectionCode(code)
          ? "could not connect to the database"
          : "database operation failed"
  return code === undefined ? message : `${message} (${code})`
}
