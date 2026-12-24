import {
  buildOtlpPayload,
  canTrackLcp,
  clampRumSpanTimes,
  createClsTracker,
  errorFingerprintInput,
  isLcpEntryAllowed,
  normalizeAssetPath,
  normalizeVitalValue,
  parseBuildMeta,
  randomHex,
  recordLayoutShift,
  routeForPath,
  RUM_ENDPOINT,
  sha256Hex,
  supportsEntryType,
  type ErrorType,
  type RumSpanSpec,
} from "./contract.ts"

const MAX_ERROR_SPANS = 20
const MAX_ERROR_REQUESTS = 3
const ERROR_FLUSH_DELAY_MS = 250

const startBrowserRum = (): void => {
  type InteractionEntry = { value: number; startMs: number; endMs: number }

  const metaContent = document.querySelector('meta[name="version"]')?.getAttribute("content")
  const build = parseBuildMeta(metaContent)

  if (build) {
    const origin = location.origin
    const timeOrigin = performance.timeOrigin
    const startedHidden = document.visibilityState !== "visible"
    let hasBeenVisible = !startedHidden
    const instanceId = randomHex(16)
    const pending: RumSpanSpec[] = []
    let errorFlushTimer: ReturnType<typeof setTimeout> | undefined
    let recordedErrors = 0
    let errorRequests = 0
    const seenErrors = new Set<string>()
    let lastSentLcpValue: number | undefined
    let lastSentClsValue: number | undefined
    let lastSentInpKey: string | undefined
    let inpDirty = false

    const cancelErrorFlush = (): void => {
      if (errorFlushTimer !== undefined) {
        clearTimeout(errorFlushTimer)
        errorFlushTimer = undefined
      }
    }

    const flush = (): void => {
      cancelErrorFlush()
      if (pending.length === 0) return
      const batch = pending.splice(0, 64)
      const allowed = batch.filter(
        (spec) => !(spec.kind === "js_error" && errorRequests >= MAX_ERROR_REQUESTS)
      )
      if (allowed.length === 0) return
      if (allowed.some((spec) => spec.kind === "js_error")) errorRequests++
      const now = Date.now()
      const normalized = allowed.map((spec) => {
        const times = clampRumSpanTimes(spec.startMs, spec.endMs, now)
        return { ...spec, startMs: times.startMs, endMs: times.endMs } as RumSpanSpec
      })
      const payload = buildOtlpPayload(
        { serviceVersion: build.serviceVersion, vcsRevision: build.vcsRevision, instanceId },
        normalized
      )
      const body = JSON.stringify(payload)
      if (new TextEncoder().encode(body).byteLength > 64 * 1024) return
      void fetch(RUM_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        keepalive: true,
        credentials: "omit",
        mode: "cors",
        cache: "no-store",
        referrerPolicy: "no-referrer",
      }).catch(() => {})
    }

    const scheduleErrorFlush = (): void => {
      if (errorFlushTimer !== undefined) return
      errorFlushTimer = setTimeout(() => {
        errorFlushTimer = undefined
        flush()
      }, ERROR_FLUSH_DELAY_MS)
    }

    const recordError = async (
      errorType: ErrorType,
      asset: string,
      line: number,
      column: number
    ): Promise<void> => {
      const key = errorFingerprintInput(errorType, asset, line, column)
      if (seenErrors.has(key) || recordedErrors >= MAX_ERROR_SPANS) return
      seenErrors.add(key)
      recordedErrors++
      let fingerprint: string | undefined
      try {
        fingerprint = await sha256Hex(key)
      } catch {
        fingerprint = undefined
      }
      const now = Date.now()
      pending.push({
        kind: "js_error",
        route: routeForPath(location.pathname),
        errorType,
        ...(fingerprint ? { fingerprint } : {}),
        startMs: now,
        endMs: now,
      })
      scheduleErrorFlush()
    }

    let lcp: { value: number; startMs: number } | undefined
    let firstHiddenAt: number | undefined
    const processLcp = (entries: readonly PerformanceEntry[]): void => {
      if (!canTrackLcp(startedHidden)) return
      for (const entry of entries) {
        if (!isLcpEntryAllowed(entry.startTime, firstHiddenAt)) continue
        lcp = { value: entry.startTime, startMs: timeOrigin + entry.startTime }
      }
    }
    let lcpObserver: PerformanceObserver | undefined
    try {
      lcpObserver = new PerformanceObserver((list) => processLcp(list.getEntries()))
      lcpObserver.observe({ type: "largest-contentful-paint", buffered: true })
    } catch {
      // Unsupported observers simply omit that vital.
    }

    const supportedEntryTypes =
      typeof PerformanceObserver === "undefined"
        ? undefined
        : PerformanceObserver.supportedEntryTypes
    const layoutShiftSupported = supportsEntryType(supportedEntryTypes, "layout-shift")
    let clsTracker = createClsTracker(timeOrigin)
    const processCls = (entries: readonly PerformanceEntry[]): void => {
      for (const entry of entries) {
        const shift = entry as PerformanceEntry & { value?: number; hadRecentInput?: boolean }
        clsTracker = recordLayoutShift(
          clsTracker,
          {
            startTime: entry.startTime,
            value: shift.value ?? 0,
            hadRecentInput: shift.hadRecentInput,
          },
          timeOrigin
        )
      }
    }
    let clsObserver: PerformanceObserver | undefined
    if (layoutShiftSupported) {
      try {
        clsObserver = new PerformanceObserver((list) => processCls(list.getEntries()))
        clsObserver.observe({ type: "layout-shift", buffered: true })
      } catch {
        // Layout shifts are optional in older browsers.
      }
    }

    let inp: InteractionEntry | undefined
    const processInp = (entries: readonly PerformanceEntry[]): void => {
      for (const entry of entries) {
        const interactionId = Reflect.get(entry, "interactionId") as unknown
        if (typeof interactionId !== "number" || interactionId <= 0) continue
        if (!inp || entry.duration > inp.value) {
          const startMs = timeOrigin + entry.startTime
          const endMs = Math.max(
            startMs,
            Math.min(startMs + entry.duration, Math.max(startMs, Date.now()))
          )
          inp = { value: entry.duration, startMs, endMs }
          inpDirty = true
        }
      }
    }
    let eventObserver: PerformanceObserver | undefined
    try {
      eventObserver = new PerformanceObserver((list) => processInp(list.getEntries()))
      try {
        eventObserver.observe({
          type: "event",
          buffered: true,
          durationThreshold: 16,
        } as PerformanceObserverInit)
      } catch {
        eventObserver.observe({ type: "event", buffered: true })
      }
    } catch {
      // Event timing is not available in every browser.
    }

    const flushVitals = (): void => {
      processLcp(lcpObserver?.takeRecords() ?? [])
      processCls(clsObserver?.takeRecords() ?? [])
      processInp(eventObserver?.takeRecords() ?? [])
      const route = routeForPath(location.pathname)
      const end = Date.now()
      if (lcp) {
        const value = normalizeVitalValue("LCP", lcp.value)
        if (value !== undefined && value !== lastSentLcpValue) {
          pending.push({
            kind: "web_vitals",
            route,
            vital: "LCP",
            value,
            startMs: lcp.startMs,
            endMs: Math.max(lcp.startMs, end),
          })
          lastSentLcpValue = value
        }
      }
      const clsValue =
        layoutShiftSupported && hasBeenVisible
          ? normalizeVitalValue("CLS", clsTracker.maxValue)
          : undefined
      if (clsValue !== undefined && clsValue !== lastSentClsValue) {
        pending.push({
          kind: "web_vitals",
          route,
          vital: "CLS",
          value: clsValue,
          startMs: clsTracker.maxStartMs,
          endMs: Math.max(clsTracker.maxStartMs, end),
        })
        lastSentClsValue = clsValue
      }
      if (inp) {
        const value = normalizeVitalValue("INP", inp.value)
        if (value !== undefined) {
          const key = `${value}|${inp.startMs}|${inp.endMs}`
          if (inpDirty || key !== lastSentInpKey) {
            pending.push({
              kind: "web_vitals",
              route,
              vital: "INP",
              value,
              startMs: inp.startMs,
              endMs: inp.endMs,
            })
            lastSentInpKey = key
            inpDirty = false
          }
        }
      }
      flush()
    }

    window.addEventListener(
      "error",
      (event) => {
        const target = event.target
        if (target && target !== window && target instanceof Element) {
          const href =
            target instanceof HTMLScriptElement || target instanceof HTMLImageElement
              ? target.src
              : target instanceof HTMLLinkElement
                ? target.href
                : ""
          void recordError("resource", normalizeAssetPath(href, origin), 0, 0)
          return
        }
        if (!(event instanceof ErrorEvent)) return
        void recordError(
          "error",
          normalizeAssetPath(event.filename, origin),
          event.lineno,
          event.colno
        )
      },
      true
    )
    window.addEventListener("unhandledrejection", () => {
      void recordError("unhandledrejection", "document", 0, 0)
    })
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") hasBeenVisible = true
      if (document.visibilityState === "hidden") {
        if (firstHiddenAt === undefined) firstHiddenAt = performance.now()
        flushVitals()
      }
    })
    window.addEventListener("pagehide", flushVitals)
  }
}

if (typeof document !== "undefined") startBrowserRum()
