import { isIP } from "node:net"

import type { Attributes, AttributeValue } from "@opentelemetry/api"

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])

export const normalizeMethod = (method: string): string => {
  const upper = method.toUpperCase()
  return METHODS.has(upper) ? upper : "OTHER"
}

const BLOCKED_KEYS = new Set([
  "client.address",
  "client.port",
  "network.peer.address",
  "network.peer.port",
  "network.local.address",
  "network.local.port",
  "server.address",
  "server.port",
  "http.client_ip",
  "http.url",
  "url.full",
  "url.path",
  "remoteAddress",
  "remotePort",
])

const IPV4 = /(?:\d{1,3}\.){3}\d{1,3}/
const IPV6_CANDIDATE = /[\da-f]*:[\da-f:.]+/gi
// Raw URL, query string, e-mail address and UUID.
const SENSITIVE = [/:\/\//, /\?/, /@/, /[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/i]

// Text around an address can leave one separator on each side of it, as in "peer:2001:db8::1.".
const isIPv6 = (candidate: string): boolean =>
  isIP(candidate) !== 0 || isIP(candidate.replace(/^:(?!:)|(?<!:)[:.]$/g, "")) !== 0

const isSensitive = (value: string): boolean =>
  IPV4.test(value) ||
  SENSITIVE.some((pattern) => pattern.test(value)) ||
  (value.match(IPV6_CANDIDATE) ?? []).some(isIPv6)

const scrubValue = (value: unknown): unknown => {
  if (typeof value === "string") return isSensitive(value) ? undefined : value
  if (Array.isArray(value)) {
    const clean = value.map(scrubValue)
    return clean.includes(undefined) ? undefined : clean
  }
  if (typeof value === "object" && value !== null) return scrubAttributes(value as Attributes)
  return value
}

// Removes addresses, raw URLs, e-mail addresses and IDs at any depth (RNF2, P2-OP-07).
export const scrubAttributes = (attributes: Attributes): Attributes => {
  const clean: Attributes = {}
  for (const [key, value] of Object.entries(attributes)) {
    if (BLOCKED_KEYS.has(key)) continue
    const safe = scrubValue(value)
    if (safe !== undefined) clean[key] = safe as AttributeValue
  }
  return clean
}

// Identifiers written in the code. They have no digits, so no address or ID fits.
const IDENTIFIER = /^[a-z]+(?:[._-][a-z]+)*$/
const METHOD = new RegExp(`^(?:${[...METHODS, "OTHER"].join("|")})$`)
const ROUTE = /^(?:unmatched|\/[\w/.*{}-]*)$/
const ERROR_NAME = /^\w{1,64}$/

// The closed list of what leaves the process, in spans, events, links, metrics and logs (D-044).
const EXPORTED = new Map<string, RegExp | "number" | "boolean">([
  ["http.request.method", METHOD],
  ["http.route", ROUTE],
  ["http.response.status_code", "number"],
  ["messaging.destination.name", IDENTIFIER],
  ["messaging.operation", IDENTIFIER],
  ["queue.state", IDENTIFIER],
  ["outcome", IDENTIFIER],
  ["error.type", ERROR_NAME],
  ["error.code", ERROR_NAME],
  ["exception.type", ERROR_NAME],
  // Fields of the log entries.
  ["http_method", METHOD],
  ["http_route", ROUTE],
  ["status_code", "number"],
  ["duration_ms", "number"],
  ["queue", IDENTIFIER],
  ["reason", IDENTIFIER],
  ["signal", IDENTIFIER],
  ["definitive", "boolean"],
  ["dead_letter", "boolean"],
  ["auth_level", IDENTIFIER],
  ["requeued", "number"],
  ["exhausted", "number"],
  ["error_name", ERROR_NAME],
  ["error_code", ERROR_NAME],
])

export const exportedAttributeKeys: ReadonlySet<string> = new Set(EXPORTED.keys())

export const exportedAttributes = (attributes: Attributes): Attributes =>
  Object.fromEntries(
    Object.entries(scrubAttributes(attributes)).filter(([key, value]) => {
      const shape = EXPORTED.get(key)
      if (!shape) return false
      return typeof shape === "string"
        ? typeof value === shape
        : typeof value === "string" && shape.test(value)
    })
  )

const HTTP_SPAN = /^HTTP [A-Z]+$/

export const exportedName = (name: string): string =>
  IDENTIFIER.test(name) || (HTTP_SPAN.test(name) && METHOD.test(name.slice(5))) ? name : "unlisted"
