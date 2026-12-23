import { z } from "zod"

export const CANONICAL_ORIGIN = "https://alfredopetri.dev.br"

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"])

// `new URL` accepts wildcard hosts, so "*" is refused separately.
export const isExactOrigin = (value: string): boolean => {
  if (value.includes("*") || !URL.canParse(value)) return false
  const { origin, protocol } = new URL(value)
  return value === origin && (protocol === "https:" || protocol === "http:")
}

export const isLoopbackHttpOrigin = (origin: string): boolean => {
  if (!URL.canParse(origin)) return false
  const { protocol, hostname } = new URL(origin)
  return protocol === "http:" && LOOPBACK_HOSTS.has(hostname)
}

export const exactOrigin = z
  .string()
  .refine(isExactOrigin, "must be an exact origin, such as https://example.com")

export const originList = z
  .string()
  .transform((value) => value.split(",").map((entry) => entry.trim()))
  .refine(
    (entries) => entries.every(isExactOrigin),
    "must be a comma-separated list of exact origins without empty entries"
  )

export type SocketService = "web" | "api" | "rum"

export const socketPath = (service: SocketService) =>
  z
    .string()
    .refine(
      (value) =>
        value === `/run/portfolio/${service}/a.sock` ||
        value === `/run/portfolio/${service}/b.sock`,
      `must be the ${service} socket of slot a or b`
    )

export const secret = z.string().min(32, "must have at least 32 characters")

export const postgresUrl = z
  .string()
  .refine((value) => /^postgres(ql)?:\/\//.test(value), "must be a PostgreSQL URL")

export const hasPostgresCredentials = (value: string): boolean => {
  if (!URL.canParse(value)) return false
  const { username, password } = new URL(value)
  return username !== "" && password !== ""
}

const hasOnlyAddressAndPath = (value: string): boolean => {
  if (!URL.canParse(value)) return false
  const { username, password } = new URL(value)
  return username === "" && password === "" && !/[?#]/.test(value)
}

// Any host is accepted: the network decides which collector is reachable (Spec 004, 6.1). The
// signal path, such as /v1/traces, is appended to the result, so it never ends with a slash.
export const optionalOtlpEndpoint = z.preprocess(
  (value) => (value === "" ? undefined : value),
  z
    .url({ protocol: /^https?$/, error: "must be an HTTP URL", abort: true })
    .refine(hasOnlyAddressAndPath, "must not have credentials, a query or a fragment")
    .transform((value) => value.replace(/\/+$/, ""))
    .optional()
)

export const integerBetween = (min: number, max: number) =>
  z
    .string()
    .refine(
      (value) => /^[1-9]\d*$/.test(value) && Number(value) >= min && Number(value) <= max,
      `must be an integer from ${min} to ${max}`
    )
    .transform(Number)

export const ratioBetween = (min: number, max: number) =>
  z
    .string()
    .refine(
      (value) => /^\d+(\.\d+)?$/.test(value) && Number(value) >= min && Number(value) <= max,
      `must be a number from ${min} to ${max}`
    )
    .transform(Number)

export const commitSha = z
  .string()
  .regex(/^[0-9a-f]{40}$/, "must be a full lowercase 40-character commit SHA")

export const isReleaseVersion = (value: string): boolean =>
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)
