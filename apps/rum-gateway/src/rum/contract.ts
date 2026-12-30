import { decodeStrictUtf8, parseStrictJson, StrictJsonError } from "./strict-json.ts"

export const MAX_BODY_BYTES = 64 * 1024
export const MAX_SPANS = 64
export const RUM_TIMESTAMP_PAST_WINDOW_MS = 24 * 60 * 60 * 1000
export const RUM_TIMESTAMP_FUTURE_WINDOW_MS = 5 * 60 * 1000
export const RUM_SCOPE = { name: "portfolio.web.rum", version: "1" } as const
const RESERVED_ENV = "deployment.environment"

const SERVICE_NAME = "portfolio-web"
const ROUTES = new Set([
  "home_en",
  "home_pt_br",
  "not_found",
  "about_en",
  "about_pt_br",
  "experience_en",
  "experience_pt_br",
  "projects_en",
  "projects_pt_br",
  "blog_en",
  "blog_pt_br",
  "blog_post_en",
  "blog_post_pt_br",
  "contact_en",
  "contact_pt_br",
])
const VITAL_NAMES = new Set(["LCP", "INP", "CLS"])
const VITAL_RATINGS = new Set(["good", "needs-improvement", "poor"])
const ERROR_TYPES = new Set(["error", "unhandledrejection", "resource"])
const HEX_32 = /^[0-9a-f]{32}$/
const HEX_16 = /^[0-9a-f]{16}$/
const HEX_40 = /^[0-9a-f]{40}$/
const HEX_64 = /^[0-9a-f]{64}$/
const RELEASE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const NANOS = /^[0-9]{1,20}$/
const MAX_UINT64 = (1n << 64n) - 1n

const INVALID = new Error("invalid rum payload")
const TOO_MANY = new Error("too many spans")
function fail(): never {
  throw INVALID
}

export type VersionPair = { serviceVersion: string; vcsRevision: string }

export type RumValidationOptions = {
  deploymentEnvironment: string
  acceptedVersionPairs: readonly VersionPair[]
  nowMs?: number
}

type AttributeValue = { type: "string"; value: string } | { type: "double"; value: number }
type OtlpAnyValue = { stringValue: string } | { doubleValue: number }
type OtlpAttribute = { key: string; value: OtlpAnyValue }

export type OtlpSpan = {
  traceId: string
  spanId: string
  name: "web_vitals" | "js_error"
  kind: 1
  startTimeUnixNano: string
  endTimeUnixNano: string
  attributes: OtlpAttribute[]
}

export type OtlpPayload = {
  resourceSpans: {
    resource: { attributes: OtlpAttribute[] }
    scopeSpans: {
      scope: { name: typeof RUM_SCOPE.name; version: typeof RUM_SCOPE.version }
      spans: OtlpSpan[]
    }[]
  }[]
}

export type RumValidationResult =
  | { ok: true; replaced: boolean; spanCount: number; payload: OtlpPayload }
  | { ok: false; reason: "invalid" | "too_many_spans"; replaced: boolean }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const containsReservedEnvironment = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.some(containsReservedEnvironment)
  if (!isRecord(value)) return false
  if (value.key === RESERVED_ENV) return true
  return Object.values(value).some(containsReservedEnvironment)
}

const expectRecord = (value: unknown, keys: readonly string[]): Record<string, unknown> => {
  if (!isRecord(value)) fail()
  const own = Object.keys(value)
  if (own.length !== keys.length || !keys.every((key) => Object.hasOwn(value, key))) fail()
  return value
}

const parseAttributes = (value: unknown, onReserved: () => void): Map<string, AttributeValue> => {
  if (!Array.isArray(value)) fail()
  const result = new Map<string, AttributeValue>()
  for (const item of value) {
    if (!isRecord(item) || typeof item.key !== "string") fail()
    if (item.key === RESERVED_ENV) {
      // Any value or type is accepted and replaced by the gateway stamp; it never fails by itself.
      onReserved()
      continue
    }
    const entry = expectRecord(item, ["key", "value"])
    if (result.has(entry.key as string)) fail()
    if (!isRecord(entry.value)) fail()
    const keys = Object.keys(entry.value)
    if (keys.length !== 1) fail()
    const type = keys[0]!
    const raw = entry.value[type]
    if (type === "stringValue") {
      if (typeof raw !== "string") fail()
      result.set(entry.key as string, { type: "string", value: raw })
    } else if (type === "doubleValue") {
      if (typeof raw !== "number" || !Number.isFinite(raw)) fail()
      result.set(entry.key as string, { type: "double", value: raw })
    } else {
      fail()
    }
  }
  return result
}

const requireString = (attrs: Map<string, AttributeValue>, key: string): string => {
  const entry = attrs.get(key)
  if (entry === undefined || entry.type !== "string") fail()
  return entry.value
}

const requireDouble = (attrs: Map<string, AttributeValue>, key: string): number => {
  const entry = attrs.get(key)
  if (entry === undefined || entry.type !== "double") fail()
  return entry.value
}

const toOtlpAttribute = ([key, value]: [string, AttributeValue]): OtlpAttribute => ({
  key,
  value: value.type === "string" ? { stringValue: value.value } : { doubleValue: value.value },
})

const parseResource = (
  value: unknown,
  options: RumValidationOptions,
  onReserved: () => void
): OtlpAttribute[] => {
  const resource = expectRecord(value, ["attributes"])
  const attrs = parseAttributes(resource.attributes, onReserved)
  const allowed = new Set([
    "service.name",
    "service.version",
    "service.instance.id",
    "vcs.revision",
  ])
  for (const key of attrs.keys()) {
    if (!allowed.has(key)) fail()
  }
  for (const key of allowed) {
    if (!attrs.has(key)) fail()
  }
  if (requireString(attrs, "service.name") !== SERVICE_NAME) fail()
  const serviceVersion = requireString(attrs, "service.version")
  const revision = requireString(attrs, "vcs.revision")
  const instanceId = requireString(attrs, "service.instance.id")
  if (!RELEASE_VERSION.test(serviceVersion)) fail()
  if (!HEX_40.test(revision)) fail()
  if (!HEX_32.test(instanceId)) fail()
  if (
    !options.acceptedVersionPairs.some(
      (pair) => pair.serviceVersion === serviceVersion && pair.vcsRevision === revision
    )
  ) {
    fail()
  }
  return [
    { key: "service.name", value: { stringValue: SERVICE_NAME } },
    { key: "service.version", value: { stringValue: serviceVersion } },
    { key: "service.instance.id", value: { stringValue: instanceId } },
    { key: "vcs.revision", value: { stringValue: revision } },
    { key: RESERVED_ENV, value: { stringValue: options.deploymentEnvironment } },
  ]
}

const parseNanos = (value: unknown): bigint => {
  if (typeof value !== "string" || !NANOS.test(value)) fail()
  const parsed = BigInt(value)
  if (parsed > MAX_UINT64) fail()
  return parsed
}

const parseSpan = (
  value: unknown,
  onReserved: () => void,
  windowMin: bigint,
  windowMax: bigint
): OtlpSpan => {
  const span = expectRecord(value, [
    "traceId",
    "spanId",
    "name",
    "kind",
    "startTimeUnixNano",
    "endTimeUnixNano",
    "attributes",
  ])
  const traceId = span.traceId
  const spanId = span.spanId
  if (typeof traceId !== "string" || !HEX_32.test(traceId) || traceId === "0".repeat(32)) fail()
  if (typeof spanId !== "string" || !HEX_16.test(spanId) || spanId === "0".repeat(16)) fail()
  const name = span.name
  if (name !== "web_vitals" && name !== "js_error") fail()
  if (span.kind !== 1) fail()
  const start = parseNanos(span.startTimeUnixNano)
  const end = parseNanos(span.endTimeUnixNano)
  if (end < start) fail()
  if (start < windowMin || start > windowMax || end < windowMin || end > windowMax) fail()
  const attrs = parseAttributes(span.attributes, onReserved)

  if (name === "web_vitals") {
    const allowed = new Set(["page.route", "web_vital.name", "web_vital.value", "web_vital.rating"])
    if (attrs.size !== allowed.size) fail()
    for (const key of attrs.keys()) {
      if (!allowed.has(key)) fail()
    }
    const route = requireString(attrs, "page.route")
    if (!ROUTES.has(route)) fail()
    const vitalName = requireString(attrs, "web_vital.name")
    if (!VITAL_NAMES.has(vitalName)) fail()
    const rating = requireString(attrs, "web_vital.rating")
    if (!VITAL_RATINGS.has(rating)) fail()
    const vitalValue = requireDouble(attrs, "web_vital.value")
    if (vitalName === "CLS") {
      if (vitalValue < 0 || vitalValue > 1) fail()
    } else if (vitalValue < 0 || vitalValue > 600_000) {
      fail()
    }
    return {
      traceId,
      spanId,
      name,
      kind: 1,
      startTimeUnixNano: span.startTimeUnixNano as string,
      endTimeUnixNano: span.endTimeUnixNano as string,
      attributes: [...attrs.entries()].map(toOtlpAttribute),
    }
  }

  const allowed = new Set(["page.route", "error.type", "error.fingerprint"])
  if (attrs.size < 2) fail()
  for (const key of attrs.keys()) {
    if (!allowed.has(key)) fail()
  }
  const route = requireString(attrs, "page.route")
  if (!ROUTES.has(route)) fail()
  const errorType = requireString(attrs, "error.type")
  if (!ERROR_TYPES.has(errorType)) fail()
  if (attrs.has("error.fingerprint")) {
    const fingerprint = requireString(attrs, "error.fingerprint")
    if (!HEX_64.test(fingerprint)) fail()
  }
  return {
    traceId,
    spanId,
    name,
    kind: 1,
    startTimeUnixNano: span.startTimeUnixNano as string,
    endTimeUnixNano: span.endTimeUnixNano as string,
    attributes: [...attrs.entries()].map(toOtlpAttribute),
  }
}

const countSpans = (root: unknown): void => {
  const envelope = expectRecord(root, ["resourceSpans"])
  if (!Array.isArray(envelope.resourceSpans)) fail()
  let total = 0
  for (const resourceSpan of envelope.resourceSpans) {
    if (!isRecord(resourceSpan)) fail()
    const scopeSpans = resourceSpan.scopeSpans
    if (!Array.isArray(scopeSpans)) fail()
    for (const scopeSpan of scopeSpans) {
      if (!isRecord(scopeSpan) || !Array.isArray(scopeSpan.spans)) fail()
      total += scopeSpan.spans.length
      if (total > MAX_SPANS) throw TOO_MANY
    }
  }
  if (total === 0) fail()
}

const buildPayload = (
  root: unknown,
  options: RumValidationOptions,
  onReserved: () => void,
  windowMin: bigint,
  windowMax: bigint
): { payload: OtlpPayload; spanCount: number } => {
  countSpans(root)
  const envelope = expectRecord(root, ["resourceSpans"])
  const resourceSpans = envelope.resourceSpans as unknown[]
  const output: OtlpPayload["resourceSpans"] = []
  let spanCount = 0
  for (const rawResourceSpan of resourceSpans) {
    const resourceSpan = expectRecord(rawResourceSpan, ["resource", "scopeSpans"])
    const resourceAttributes = parseResource(resourceSpan.resource, options, onReserved)
    if (!Array.isArray(resourceSpan.scopeSpans)) fail()
    const scopeSpans: OtlpPayload["resourceSpans"][number]["scopeSpans"] = []
    for (const rawScopeSpan of resourceSpan.scopeSpans) {
      const scopeSpan = expectRecord(rawScopeSpan, ["scope", "spans"])
      const scope = expectRecord(scopeSpan.scope, ["name", "version"])
      if (scope.name !== RUM_SCOPE.name || scope.version !== RUM_SCOPE.version) fail()
      if (!Array.isArray(scopeSpan.spans)) fail()
      const spans = scopeSpan.spans.map((span) => {
        spanCount++
        return parseSpan(span, onReserved, windowMin, windowMax)
      })
      scopeSpans.push({
        scope: { name: RUM_SCOPE.name, version: RUM_SCOPE.version },
        spans,
      })
    }
    output.push({
      resource: { attributes: resourceAttributes },
      scopeSpans,
    })
  }
  return { payload: { resourceSpans: output }, spanCount }
}

export const validateRumPayload = (
  body: Buffer,
  options: RumValidationOptions
): RumValidationResult => {
  const nowMs = options.nowMs ?? Date.now()
  if (!Number.isFinite(nowMs)) return { ok: false, reason: "invalid", replaced: false }
  const nowNs = BigInt(Math.trunc(nowMs)) * 1_000_000n
  const windowMin = nowNs - BigInt(RUM_TIMESTAMP_PAST_WINDOW_MS) * 1_000_000n
  const windowMax = nowNs + BigInt(RUM_TIMESTAMP_FUTURE_WINDOW_MS) * 1_000_000n
  let root: unknown
  try {
    const text = decodeStrictUtf8(body)
    root = parseStrictJson(text)
  } catch (error) {
    if (error instanceof StrictJsonError || error instanceof TypeError) {
      return { ok: false, reason: "invalid", replaced: false }
    }
    return { ok: false, reason: "invalid", replaced: false }
  }
  // Count the reserved field before validating anything else: an earlier invalid attribute or an
  // oversized batch still replaced it when it was present in the parsed payload.
  let replaced = containsReservedEnvironment(root)
  const onReserved = () => {
    replaced = true
  }
  try {
    const { payload, spanCount } = buildPayload(root, options, onReserved, windowMin, windowMax)
    return { ok: true, replaced, spanCount, payload }
  } catch (error) {
    if (error === TOO_MANY) return { ok: false, reason: "too_many_spans", replaced }
    return { ok: false, reason: "invalid", replaced }
  }
}
