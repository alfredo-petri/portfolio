import { z } from "zod"

import { utcTimestampSchema } from "./formats.ts"

// One strict format for every signing public key: either a bare string (unbounded legacy key) or
// one object with the public key and optional validity/revocation instants. Revocation and validity
// always apply to the whole entry; unknown fields and nested/duplicate periods are rejected.
export const signingKeyPeriodSchema = z.strictObject({
  publicKey: z.string().min(1),
  validFrom: utcTimestampSchema.nullable().optional(),
  validUntil: utcTimestampSchema.nullable().optional(),
  revokedAt: utcTimestampSchema.nullable().optional(),
})

export const signingPublicKeyEntrySchema = z.union([z.string().min(1), signingKeyPeriodSchema])
export const signingPublicKeysSchema = z.record(z.string(), signingPublicKeyEntrySchema)

export type SigningKeyPeriod = {
  publicKey: string
  validFrom?: string | null
  validUntil?: string | null
  revokedAt?: string | null
}

export type SigningPublicKeyEntry = string | SigningKeyPeriod

// keyRef -> public key or keyRef -> strict validity/revocation record. A plain string remains
// unbounded for compatibility with older inventories.
export type SigningPublicKeys = Readonly<Record<string, SigningPublicKeyEntry>>

const instantOrNull = (value: string | null | undefined, label: string): number | null => {
  if (value === undefined || value === null) return null
  const parsed = utcTimestampSchema.safeParse(value)
  if (!parsed.success || Number.isNaN(Date.parse(value))) {
    throw new Error(`signing key ${label} is invalid`)
  }
  return Date.parse(value)
}

export const resolveSigningPublicKey = ({
  signingPublicKeys,
  keyRef,
  issuedAt,
  purpose,
}: {
  signingPublicKeys: SigningPublicKeys
  keyRef: string
  issuedAt: number
  purpose: string
}): string => {
  if (!Object.hasOwn(signingPublicKeys, keyRef)) {
    throw new Error(`${purpose} signing key is unknown`)
  }
  const parsed = signingPublicKeyEntrySchema.safeParse(signingPublicKeys[keyRef])
  if (!parsed.success) throw new Error(`${purpose} signing key entry is invalid`)
  if (!Number.isFinite(issuedAt)) throw new Error(`${purpose} issuance instant is invalid`)
  const entry = parsed.data
  if (typeof entry === "string") return entry
  const validFrom = instantOrNull(entry.validFrom, "validFrom")
  const validUntil = instantOrNull(entry.validUntil, "validUntil")
  const revokedAt = instantOrNull(entry.revokedAt, "revokedAt")
  if (validFrom !== null && validUntil !== null && validFrom > validUntil) {
    throw new Error(`${purpose} signing key validity interval is invalid`)
  }
  if (
    (validFrom !== null && issuedAt < validFrom) ||
    (validUntil !== null && issuedAt > validUntil)
  ) {
    throw new Error(`${purpose} signing key is expired or outside its validity period`)
  }
  if (revokedAt !== null && issuedAt >= revokedAt) {
    throw new Error(`${purpose} signing key is revoked for this period`)
  }
  return entry.publicKey
}

// Reads the public-key history by keyRef from the job environment. Keys are public, never secrets.
export const readSigningPublicKeys = (env: NodeJS.ProcessEnv): SigningPublicKeys | null => {
  if (env.PORTFOLIO_SIGNING_PUBLIC_KEYS) {
    try {
      const parsed = JSON.parse(env.PORTFOLIO_SIGNING_PUBLIC_KEYS) as unknown
      const validated = signingPublicKeysSchema.safeParse(parsed)
      if (!validated.success) return null
      const keys: SigningPublicKeys = validated.data
      return Object.keys(keys).length > 0 ? keys : null
    } catch {
      return null
    }
  }
  if (env.PORTFOLIO_SIGNING_KEY_REF && env.PORTFOLIO_SIGNING_PUBLIC_KEY) {
    return { [env.PORTFOLIO_SIGNING_KEY_REF]: env.PORTFOLIO_SIGNING_PUBLIC_KEY }
  }
  return null
}
