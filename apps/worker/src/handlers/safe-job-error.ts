import { safeErrorCode } from "@portfolio/db"

// pg-boss stores the error of a failed job, and copies it to the dead letter, with every property,
// the stack and the causes. The original may carry SQL, parameters and data of the sender.
export const safeJobError = (error: unknown): Error => {
  const code = safeErrorCode(error)
  const safe = new Error(code ? `job failed (${code})` : "job failed")
  safe.name = error instanceof Error ? error.name : "unknown"
  delete safe.stack
  return safe
}
