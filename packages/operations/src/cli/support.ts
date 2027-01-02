import { lstatSync, readFileSync } from "node:fs"

import type { z } from "zod"

import type { DownloadReport } from "../backup-download.ts"
import { describeOperationLockFailure } from "../lock.ts"

export const write = (stream: NodeJS.WriteStream, text: string): Promise<void> =>
  new Promise((resolve) => {
    stream.write(text, () => resolve())
  })

// Wrong arguments, or a required variable that is not set.
export class UsageError extends Error {}

export const requireEnv = (env: NodeJS.ProcessEnv, name: string): string => {
  const value = env[name]
  if (!value) throw new UsageError(`Missing: ${name}\n`)
  return value
}

const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
])

// Only messages that start with a known fixed text leave the process. Anything else could quote a
// value, so it is reduced to a safe code or to the generic failure.
export const describeSafely = (error: unknown, prefixes: readonly string[]): string | null => {
  const message = error instanceof Error ? error.message : ""
  if (prefixes.some((prefix) => message.startsWith(prefix))) return message
  const lock = describeOperationLockFailure(error)
  if (lock !== null) return lock
  const fields = error as { code?: unknown; errno?: unknown; severity?: unknown } | null
  const code = typeof fields?.code === "string" ? fields.code : null
  if (code !== null) {
    if (NETWORK_CODES.has(code)) return `the database or the storage is unreachable (${code})`
    // A PostgreSQL error carries a severity and a SQLSTATE such as 23505.
    if (typeof fields?.severity === "string" && /^[0-9A-Z]{5}$/.test(code)) {
      return `the database refused the operation (SQLSTATE ${code})`
    }
    // System errors carry an errno: a filesystem or the job user refused the operation.
    if (typeof fields?.errno === "number" || /^E[A-Z0-9]{3,}$/.test(code) || code === "EIO") {
      if (code === "EACCES" || code === "EPERM") return `the job user has no permission (${code})`
      if (code === "ENOENT") return "a required file or directory does not exist (ENOENT)"
      return `the filesystem refused the operation (${code})`
    }
  }
  return null
}

// Private input of the operator: secrets and personal data only enter through files, never through
// arguments. `name` is the variable that holds the path.
export const readPrivateInput = (env: NodeJS.ProcessEnv, name: string): string => {
  const path = requireEnv(env, name)
  let stat
  try {
    stat = lstatSync(path)
  } catch {
    throw new Error(`${name} is not readable by the job user`)
  }
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
    throw new Error(`${name} must be a private regular file (0600)`)
  }
  try {
    return readFileSync(path, "utf8")
  } catch {
    throw new Error(`${name} is not readable by the job user`)
  }
}

export const readPrivateJson = <T>(
  env: NodeJS.ProcessEnv,
  name: string,
  schema: z.ZodType<T>
): T => {
  const text = readPrivateInput(env, name)
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error(`${name} is not valid JSON`)
  }
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    // Field names are fixed by the schema; the values are never shown.
    const fields = parsed.error.issues.map((issue) => issue.path.join(".") || "document")
    throw new Error(`${name} has invalid fields: ${[...new Set(fields)].join(", ")}`)
  }
  return parsed.data
}

export const INPUT_PREFIXES = ["PORTFOLIO_"] as const

export const parseSeconds = (raw: string | undefined, fallback: number, name: string): number => {
  if (raw === undefined) return fallback
  if (!/^[0-9]{1,9}$/.test(raw)) throw new Error(`${name} must be a whole number of seconds`)
  return Number(raw)
}

export const S3_PREFIXES = [
  "object storage ",
  "S3 configuration is incomplete",
  "S3 endpoint is invalid",
  "S3 bucket is invalid",
  "S3 credentials are missing",
  "S3 region is invalid",
  "S3 checksum mode is invalid",
] as const

// Names found on the disk or in the storage are only printed when they cannot carry anything else.
export const printableName = (name: string): string =>
  /^[A-Za-z0-9._/-]{1,200}$/.test(name) ? name : "<invalid name>"

// Says of a lost batch only what was read of it. Whatever it is, the restoration refuses it.
export const describeLoss = (
  { key, place }: DownloadReport["incomplete"][number],
  unproven: DownloadReport["unproven"]
): string => {
  const at = place === undefined ? "" : ` at ${printableName(place)}`
  const envelope = unproven.find((one) => one.key === key)?.envelope
  const seen =
    envelope === "unread"
      ? `its envelope${at} was listed and came missing or empty, so no signature was checked`
      : envelope === "unverified"
        ? `it has an envelope${at} whose signature does not verify with the keys of the inventory`
        : `it had a signed envelope${at} and lost a part or was damaged`
  return `${seen}, and nothing proves that it expired; the restoration refuses it`
}
