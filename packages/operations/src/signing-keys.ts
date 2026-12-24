import { z } from "zod"

import { utcTimestampSchema } from "./formats.ts"

export const signingKeyPeriodSchema = z.looseObject({
  publicKey: z.string().min(1).optional(),
  key: z.string().min(1).optional(),
  value: z.string().min(1).optional(),
  validFrom: utcTimestampSchema.nullable().optional(),
  validUntil: utcTimestampSchema.nullable().optional(),
  from: utcTimestampSchema.nullable().optional(),
  to: utcTimestampSchema.nullable().optional(),
  notBefore: utcTimestampSchema.nullable().optional(),
  notAfter: utcTimestampSchema.nullable().optional(),
  startsAt: utcTimestampSchema.nullable().optional(),
  expiresAt: utcTimestampSchema.nullable().optional(),
  until: utcTimestampSchema.nullable().optional(),
  revoked: z.boolean().optional(),
  revokedAt: utcTimestampSchema.nullable().optional(),
  revokedFrom: utcTimestampSchema.nullable().optional(),
  revokedUntil: utcTimestampSchema.nullable().optional(),
})

const signingPublicKeyValueSchema = z.union([
  z.string().min(1),
  signingKeyPeriodSchema,
  z.array(z.union([z.string().min(1), signingKeyPeriodSchema])),
])

export const signingPublicKeysSchema = z.record(z.string(), signingPublicKeyValueSchema)

export type SigningKeyPeriod = {
  publicKey?: string
  key?: string
  value?: string
  validFrom?: string | null
  validUntil?: string | null
  from?: string | null
  to?: string | null
  notBefore?: string | null
  notAfter?: string | null
  startsAt?: string | null
  expiresAt?: string | null
  until?: string | null
  revoked?: boolean
  revokedAt?: string | null
  revokedFrom?: string | null
  revokedUntil?: string | null
  [key: string]: unknown
}

export type SigningPublicKeyEntry =
  | string
  | SigningKeyPeriod
  | readonly (string | SigningKeyPeriod)[]

// keyRef -> public key or keyRef -> periods with validity/revocation intervals. Plain strings remain
// unbounded for compatibility with older inventories.
export type SigningPublicKeys = Readonly<Record<string, SigningPublicKeyEntry>>

type NormalizedRevocation = {
  from: number | null
  until: number | null
}

type NormalizedPeriod = {
  publicKey: string
  validFrom: number | null
  validUntil: number | null
  revoked: boolean
  revocations: NormalizedRevocation[]
}

const instantOrNull = (value: unknown, label: string): number | null => {
  if (value === undefined || value === null) return null
  if (typeof value !== "string") throw new Error(`signing key ${label} is invalid`)
  const parsed = utcTimestampSchema.safeParse(value)
  if (!parsed.success || Number.isNaN(Date.parse(value))) {
    throw new Error(`signing key ${label} is invalid`)
  }
  return Date.parse(value)
}

const pickInstant = (
  source: Record<string, unknown> | null,
  names: readonly string[]
): number | null => {
  if (!source) return null
  for (const name of names) {
    const value = source[name]
    if (value !== undefined && value !== null) return instantOrNull(value, name)
  }
  return null
}

const pickPublicKey = (source: Record<string, unknown>): string | null => {
  for (const name of ["publicKey", "key", "value"]) {
    const value = source[name]
    if (typeof value === "string" && value.trim() !== "") return value
  }
  return null
}

const normalizePeriods = (raw: unknown, inheritedKey: string | null = null): NormalizedPeriod[] => {
  if (typeof raw === "string") {
    if (raw.trim() === "") throw new Error("signing key is invalid")
    return [
      {
        publicKey: raw,
        validFrom: null,
        validUntil: null,
        revoked: false,
        revocations: [],
      },
    ]
  }
  if (Array.isArray(raw)) {
    return raw.flatMap((item) => normalizePeriods(item, inheritedKey))
  }
  if (typeof raw !== "object" || raw === null) throw new Error("signing key is invalid")
  const object = raw as Record<string, unknown>
  const ownKey = pickPublicKey(object)
  let nested: unknown[] | undefined
  for (const candidate of [object.periods, object.intervals, object.history]) {
    if (Array.isArray(candidate)) {
      nested = candidate as unknown[]
      break
    }
  }
  if (nested) {
    return nested.flatMap((item) => normalizePeriods(item, ownKey ?? inheritedKey))
  }
  const publicKey = ownKey ?? inheritedKey
  if (!publicKey) throw new Error("signing key entry has no public key")
  const validityRaw = object.validity
  const validity =
    typeof validityRaw === "object" && validityRaw !== null && !Array.isArray(validityRaw)
      ? (validityRaw as Record<string, unknown>)
      : null
  const validFrom =
    pickInstant(object, ["validFrom", "from", "notBefore", "startsAt"]) ??
    pickInstant(validity, ["from", "validFrom", "notBefore", "start"])
  const validUntil =
    pickInstant(object, ["validUntil", "until", "to", "notAfter", "expiresAt"]) ??
    pickInstant(validity, ["to", "until", "validUntil", "notAfter", "end"])
  const revocations: NormalizedRevocation[] = []
  const revokedAt = pickInstant(object, ["revokedAt"])
  if (revokedAt !== null) revocations.push({ from: revokedAt, until: null })
  const revokedFrom = pickInstant(object, ["revokedFrom"])
  const revokedUntil = pickInstant(object, ["revokedUntil"])
  if (revokedFrom !== null || revokedUntil !== null) {
    revocations.push({ from: revokedFrom, until: revokedUntil })
  }
  for (const field of ["revocations", "revokedPeriods", "revokedIntervals"]) {
    const value = object[field]
    if (!Array.isArray(value)) continue
    for (const item of value) {
      if (typeof item === "string") {
        const at = instantOrNull(item, "revocation")
        if (at !== null) revocations.push({ from: at, until: null })
        continue
      }
      if (typeof item !== "object" || item === null || Array.isArray(item)) continue
      const record = item as Record<string, unknown>
      const from = pickInstant(record, ["from", "validFrom", "start", "revokedAt", "at"])
      const until = pickInstant(record, ["to", "until", "validUntil", "end"])
      if (from !== null || until !== null) revocations.push({ from, until })
    }
  }
  return [
    {
      publicKey,
      validFrom,
      validUntil,
      revoked: object.revoked === true,
      revocations,
    },
  ]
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
  const periods = normalizePeriods(signingPublicKeys[keyRef])
  if (periods.length === 0) throw new Error(`${purpose} signing key is unknown`)
  if (!Number.isFinite(issuedAt)) throw new Error(`${purpose} issuance instant is invalid`)
  let revokedPeriod = false
  for (const period of periods) {
    const withinValidity =
      (period.validFrom === null || issuedAt >= period.validFrom) &&
      (period.validUntil === null || issuedAt <= period.validUntil)
    if (!withinValidity) continue
    const isRevoked =
      period.revoked ||
      period.revocations.some(
        (range) =>
          (range.from === null || issuedAt >= range.from) &&
          (range.until === null || issuedAt <= range.until)
      )
    if (isRevoked) {
      revokedPeriod = true
      continue
    }
    return period.publicKey
  }
  if (revokedPeriod) throw new Error(`${purpose} signing key is revoked for this period`)
  throw new Error(`${purpose} signing key is expired or outside its validity period`)
}

// Reads the public-key history by keyRef from the job environment. Keys are public, never secrets.
export const readSigningPublicKeys = (env: NodeJS.ProcessEnv): SigningPublicKeys | null => {
  if (env.PORTFOLIO_SIGNING_PUBLIC_KEYS) {
    try {
      const parsed = JSON.parse(env.PORTFOLIO_SIGNING_PUBLIC_KEYS) as unknown
      const validated = signingPublicKeysSchema.safeParse(parsed)
      if (!validated.success) return null
      const keys = validated.data as SigningPublicKeys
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
