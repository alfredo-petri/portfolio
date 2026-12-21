import { createHmac } from "node:crypto"

import type { RequestHasher } from "./ports.ts"

const canonicalize = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, entry]) => [key, canonicalize(entry)])
    )
  }
  return value
}

export const canonicalJson = (value: unknown): string => JSON.stringify(canonicalize(value))

export const createRequestHasher = (secret: string): RequestHasher => ({
  hash: (value) => createHmac("sha256", secret).update(canonicalJson(value)).digest("hex"),
})
