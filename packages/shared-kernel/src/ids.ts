import { randomBytes } from "node:crypto"

// Idempotency keys must be UUID v4 or v7 (Spec 003, I5): at least 122 random bits or a v7 timestamp.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export const isUuid = (value: string): boolean => UUID_PATTERN.test(value)

export const uuidv7 = (now: number = Date.now()): string => {
  const bytes = randomBytes(16)
  const timestamp = BigInt(now)
  for (let index = 0; index < 6; index++) {
    bytes[index] = Number((timestamp >> BigInt(8 * (5 - index))) & 0xffn)
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = bytes.toString("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

// Canonical UUID form used at every boundary; callers validate shape separately.
export const canonicalUuid = (value: unknown): string | null =>
  typeof value === "string" && isUuid(value.trim()) ? value.trim().toLowerCase() : null
