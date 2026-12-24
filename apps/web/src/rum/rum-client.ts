import {
  buildOtlpPayload,
  errorFingerprintInput,
  normalizeAssetPath,
  normalizeVitalValue,
  parseBuildMeta,
  randomHex,
  routeForPath,
  RUM_ENDPOINT,
  sha256Hex,
  type ErrorType,
  type RumSpanSpec,
  type VitalName,
} from "./contract.ts"

const startBrowserRum = (): void => {
  type InteractionEntry = { value: number; startMs: number; endMs: number }

  const metaContent = document.querySelector('meta[name="version"]')?.getAttribute("content")
  const build = parseBuildMeta(metaContent)

  if (build) {
    const origin = location.origin
    const timeOrigin = performance.timeOrigin
    const instanceId = randomHex(16)
    const pending: RumSpanSpec[] = []
    let flushScheduled = false
    let vitalsFlushed = false

    const flush = (): void => {
      if (pending.length === 0) return
      const batch = pending.splice(0, 64)
      const payload = buildOtlpPayload(
        { serviceVersion: build.serviceVersion, vcsRevision: build.vcsRevision, instanceId },
        batch
      )
      const body = JSON.stringify(payload)
      if (new TextEncoder().encode(body).byteLength > 64 * 1024) return
      void fetch(RUM_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        keepalive: true,
        credentials: "omit",
        mode: "same-origin",
        cache: "no-store",
        referrerPolicy: "no-referrer",
      }).catch(() => {})
    }

    const scheduleFlush = (): void => {
      if (flushScheduled) return
      flushScheduled = true
      Promise.resolve().then(() => {
        flushScheduled = false
        flush()
      })
    }

    const recordError = async (
      errorType: ErrorType,
      asset: string,
      line: number,
      column: number
    ): Promise<void> => {
      let fingerprint: string | undefined
      try {
        fingerprint = await sha256Hex(errorFingerprintInput(errorType, asset, line, column))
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
      scheduleFlush()
    }

    let lcp: { value: number; startMs: number } | undefined
    const processLcp = (entries: readonly PerformanceEntry[]): void => {
      for (const entry of entries) {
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

    let cls = 0
    let clsStartMs = timeOrigin
    const processCls = (entries: readonly PerformanceEntry[]): void => {
      for (const entry of entries) {
        const shift = entry as PerformanceEntry & { value?: number; hadRecentInput?: boolean }
        if (shift.hadRecentInput) continue
        cls = Math.min(1, cls + (shift.value ?? 0))
        clsStartMs = Math.min(clsStartMs, timeOrigin + entry.startTime)
      }
    }
    let clsObserver: PerformanceObserver | undefined
    try {
      clsObserver = new PerformanceObserver((list) => processCls(list.getEntries()))
      clsObserver.observe({ type: "layout-shift", buffered: true })
    } catch {
      // Layout shifts are optional in older browsers.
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
      if (vitalsFlushed) return
      vitalsFlushed = true
      processLcp(lcpObserver?.takeRecords() ?? [])
      processCls(clsObserver?.takeRecords() ?? [])
      processInp(eventObserver?.takeRecords() ?? [])
      const route = routeForPath(location.pathname)
      const end = Date.now()
      if (lcp) {
        const value = normalizeVitalValue("LCP", lcp.value)
        if (value !== undefined) {
          pending.push({
            kind: "web_vitals",
            route,
            vital: "LCP",
            value,
            startMs: lcp.startMs,
            endMs: Math.max(lcp.startMs, end),
          })
        }
      }
      const clsValue = normalizeVitalValue("CLS", cls)
      if (clsValue !== undefined) {
        pending.push({
          kind: "web_vitals",
          route,
          vital: "CLS",
          value: clsValue,
          startMs: clsStartMs,
          endMs: Math.max(clsStartMs, end),
        })
      }
      if (inp) {
        const vitalName: VitalName = "INP"
        const value = normalizeVitalValue(vitalName, inp.value)
        if (value !== undefined) {
          pending.push({
            kind: "web_vitals",
            route,
            vital: vitalName,
            value,
            startMs: inp.startMs,
            endMs: inp.endMs,
          })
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
      if (document.visibilityState === "hidden") flushVitals()
    })
    window.addEventListener("pagehide", flushVitals)
  }
}

if (typeof document !== "undefined") startBrowserRum()
