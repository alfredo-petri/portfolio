export const RUM_ENDPOINT = "/rum/v1/traces"
export const RUM_SCOPE = { name: "portfolio.web.rum", version: "1" } as const

export type PageRoute = "home_en" | "home_pt_br" | "not_found"
export type VitalName = "LCP" | "INP" | "CLS"
export type VitalRating = "good" | "needs-improvement" | "poor"
export type ErrorType = "error" | "unhandledrejection" | "resource"

export type RumBuildMeta = { serviceVersion: string; vcsRevision: string }

export type RumSpanSpec =
  | {
      kind: "web_vitals"
      route: PageRoute
      vital: VitalName
      value: number
      startMs: number
      endMs: number
    }
  | {
      kind: "js_error"
      route: PageRoute
      errorType: ErrorType
      fingerprint?: string
      startMs: number
      endMs: number
    }

export type OtlpAttribute = {
  key: string
  value: { stringValue: string } | { doubleValue: number }
}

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

const RELEASE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const HEX_40 = /^[0-9a-f]{40}$/
const HEX_64 = /^[0-9a-f]{64}$/
const VITAL_LIMIT: Readonly<Record<VitalName, number>> = {
  LCP: 600_000,
  INP: 600_000,
  CLS: 1,
}
const VITAL_THRESHOLDS: Readonly<Record<VitalName, readonly [number, number]>> = {
  LCP: [2_500, 4_000],
  INP: [200, 500],
  CLS: [0.1, 0.25],
}

export const CLS_SESSION_GAP_MS = 1_000
export const CLS_SESSION_MAX_MS = 5_000
export const RUM_SPAN_MAX_AGE_MS = 24 * 60 * 60 * 1000 - 60_000

export type LayoutShiftInput = {
  startTime: number
  value: number
  hadRecentInput?: boolean
}

export type ClsTracker = {
  maxValue: number
  windowValue: number
  windowStart: number
  windowLast: number
  maxStartMs: number
  maxEndMs: number
  hasShift: boolean
}

export const createClsTracker = (timeOrigin: number): ClsTracker => ({
  maxValue: 0,
  windowValue: 0,
  windowStart: 0,
  windowLast: 0,
  maxStartMs: timeOrigin,
  maxEndMs: timeOrigin,
  hasShift: false,
})

export const recordLayoutShift = (
  state: ClsTracker,
  shift: LayoutShiftInput,
  timeOrigin: number
): ClsTracker => {
  if (
    shift.hadRecentInput ||
    !Number.isFinite(shift.startTime) ||
    !Number.isFinite(shift.value) ||
    shift.value <= 0
  ) {
    return state
  }
  const startTime = Math.max(0, shift.startTime)
  const sameWindow =
    state.hasShift &&
    startTime - state.windowLast < CLS_SESSION_GAP_MS &&
    startTime - state.windowStart < CLS_SESSION_MAX_MS
  const windowStart = sameWindow ? state.windowStart : startTime
  const windowValue = sameWindow ? state.windowValue + shift.value : shift.value
  const isNewMax = windowValue > state.maxValue
  return {
    maxValue: isNewMax ? windowValue : state.maxValue,
    windowValue,
    windowStart,
    windowLast: startTime,
    maxStartMs: isNewMax ? timeOrigin + windowStart : state.maxStartMs,
    maxEndMs: isNewMax ? timeOrigin + startTime : state.maxEndMs,
    hasShift: true,
  }
}

export const clampRumSpanTimes = (
  startMs: number,
  endMs: number,
  nowMs: number
): { startMs: number; endMs: number } => {
  const now = Math.max(1, Math.trunc(nowMs))
  const lower = Math.max(1, now - RUM_SPAN_MAX_AGE_MS)
  const start = Math.min(now, Math.max(Math.trunc(startMs), lower))
  const end = Math.min(now, Math.max(Math.trunc(endMs), start))
  return { startMs: start, endMs: Math.max(start, end) }
}

export const supportsEntryType = (
  supported: readonly string[] | undefined,
  type: string
): boolean => Array.isArray(supported) && supported.includes(type)

export const canTrackLcp = (startedHidden: boolean, visibilityState: string): boolean =>
  !startedHidden && visibilityState === "visible"

export const isLcpEntryAllowed = (startTime: number, firstHiddenAt: number | undefined): boolean =>
  firstHiddenAt === undefined || startTime <= firstHiddenAt

export const parseBuildMeta = (content: string | null | undefined): RumBuildMeta | undefined => {
  if (!content) return undefined
  const parts = content.split("+")
  if (parts.length !== 2) return undefined
  const [version, revision] = parts as [string, string]
  if (!RELEASE_VERSION.test(version) || !HEX_40.test(revision)) return undefined
  return { serviceVersion: version, vcsRevision: revision }
}

export const routeForPath = (pathname: string): PageRoute =>
  pathname === "/" ? "home_en" : pathname === "/pt-br" ? "home_pt_br" : "not_found"

export const normalizeVitalValue = (name: VitalName, value: number): number | undefined => {
  if (!Number.isFinite(value)) return undefined
  return Math.min(Math.max(value, 0), VITAL_LIMIT[name])
}

export const ratingFor = (name: VitalName, value: number): VitalRating => {
  const [good, needsImprovement] = VITAL_THRESHOLDS[name]
  if (value <= good) return "good"
  if (value <= needsImprovement) return "needs-improvement"
  return "poor"
}

export const randomHex = (bytes: number): string => {
  const data = new Uint8Array(bytes)
  for (;;) {
    globalThis.crypto.getRandomValues(data)
    if (data.some((byte) => byte !== 0)) break
  }
  return Array.from(data, (byte) => byte.toString(16).padStart(2, "0")).join("")
}

export const toUnixNano = (ms: number): string => {
  const safe = Math.max(1, Math.trunc(ms))
  return (BigInt(safe) * 1_000_000n).toString()
}

export const normalizeAssetPath = (href: string | null | undefined, origin: string): string => {
  if (!href) return "inline"
  try {
    const url = new URL(href, origin)
    return url.origin === origin ? url.pathname : "external"
  } catch {
    return "inline"
  }
}

export const errorFingerprintInput = (
  type: ErrorType,
  asset: string,
  line: number,
  column: number
): string => `${type}|${asset}|${Math.max(0, Math.trunc(line))}|${Math.max(0, Math.trunc(column))}`

export const sha256Hex = async (input: string): Promise<string> => {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(input))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

const vitalAttributes = (route: PageRoute, name: VitalName, value: number): OtlpAttribute[] => [
  { key: "page.route", value: { stringValue: route } },
  { key: "web_vital.name", value: { stringValue: name } },
  { key: "web_vital.value", value: { doubleValue: value } },
  { key: "web_vital.rating", value: { stringValue: ratingFor(name, value) } },
]

const errorAttributes = (
  route: PageRoute,
  errorType: ErrorType,
  fingerprint?: string
): OtlpAttribute[] => [
  { key: "page.route", value: { stringValue: route } },
  { key: "error.type", value: { stringValue: errorType } },
  ...(fingerprint && HEX_64.test(fingerprint)
    ? [{ key: "error.fingerprint", value: { stringValue: fingerprint } }]
    : []),
]

const buildSpan = (spec: RumSpanSpec, traceId: string, spanId: string): OtlpSpan | undefined => {
  const startMs = Math.max(1, Math.trunc(spec.startMs))
  const endMs = Math.max(startMs, Math.trunc(spec.endMs))
  if (spec.kind === "web_vitals") {
    const value = normalizeVitalValue(spec.vital, spec.value)
    if (value === undefined) return undefined
    return {
      traceId,
      spanId,
      name: "web_vitals",
      kind: 1,
      startTimeUnixNano: toUnixNano(startMs),
      endTimeUnixNano: toUnixNano(endMs),
      attributes: vitalAttributes(spec.route, spec.vital, value),
    }
  }
  return {
    traceId,
    spanId,
    name: "js_error",
    kind: 1,
    startTimeUnixNano: toUnixNano(startMs),
    endTimeUnixNano: toUnixNano(endMs),
    attributes: errorAttributes(
      spec.route,
      spec.errorType,
      spec.fingerprint && HEX_64.test(spec.fingerprint) ? spec.fingerprint : undefined
    ),
  }
}

export const buildOtlpPayload = (
  resource: RumBuildMeta & { instanceId: string },
  specs: readonly RumSpanSpec[]
): OtlpPayload => {
  if (
    !RELEASE_VERSION.test(resource.serviceVersion) ||
    !HEX_40.test(resource.vcsRevision) ||
    !/^[0-9a-f]{32}$/.test(resource.instanceId) ||
    resource.instanceId === "0".repeat(32)
  ) {
    throw new Error("invalid RUM resource")
  }
  const traceId = randomHex(16)
  const spans = specs.flatMap((spec) => {
    const span = buildSpan(spec, traceId, randomHex(8))
    return span ? [span] : []
  })
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "portfolio-web" } },
            { key: "service.version", value: { stringValue: resource.serviceVersion } },
            { key: "service.instance.id", value: { stringValue: resource.instanceId } },
            { key: "vcs.revision", value: { stringValue: resource.vcsRevision } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: RUM_SCOPE.name, version: RUM_SCOPE.version },
            spans,
          },
        ],
      },
    ],
  }
}
