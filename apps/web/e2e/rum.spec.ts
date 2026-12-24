import { expect, test } from "@playwright/test"
import { gzipSync } from "node:zlib"

import {
  buildNodeWeb,
  installOriginProxy,
  ORIGIN,
  requestSocket,
  RUM_MODES,
  startCollector,
  startGatewayProcess,
  startWebProcess,
  tempSocket,
  VERSION,
  COMMIT,
  type BrowserPost,
  type Collector,
  type StartedProcess,
  type WebBuild,
} from "./rum-harness"

type AttrValue = { stringValue?: string; doubleValue?: number }
type Attr = { key: string; value: AttrValue }
type Span = {
  traceId: string
  spanId: string
  name: "web_vitals" | "js_error"
  kind: number
  startTimeUnixNano: string
  endTimeUnixNano: string
  attributes: Attr[]
}
type Payload = {
  resourceSpans: {
    resource: { attributes: Attr[] }
    scopeSpans: { scope: { name: string; version: string }; spans: Span[] }[]
  }[]
}

const SPAN_KEYS = [
  "attributes",
  "endTimeUnixNano",
  "kind",
  "name",
  "spanId",
  "startTimeUnixNano",
  "traceId",
]
const VITAL_ATTR_KEYS = ["page.route", "web_vital.name", "web_vital.rating", "web_vital.value"]
const ROUTES = new Set(["home_en", "home_pt_br", "not_found"])
const VITAL_NAMES = new Set(["LCP", "INP", "CLS"])
const RATINGS = new Set(["good", "needs-improvement", "poor"])
const ERROR_TYPES = new Set(["error", "unhandledrejection", "resource"])

const parsePayload = (body: string): Payload => JSON.parse(body) as Payload

const attrString = (attrs: Attr[], key: string): string | undefined => {
  const attr = attrs.find((item) => item.key === key)
  return typeof attr?.value.stringValue === "string" ? attr.value.stringValue : undefined
}

const must = <T>(value: T | undefined, label: string): T => {
  if (value === undefined) throw new Error(`missing ${label}`)
  return value
}

const resourceSpanOf = (payload: Payload) => must(payload.resourceSpans[0], "resourceSpan")
const scopeSpanOf = (payload: Payload) => must(resourceSpanOf(payload).scopeSpans[0], "scopeSpan")
const spansOf = (payload: Payload) => scopeSpanOf(payload).spans
const resourceAttrsOf = (payload: Payload) => resourceSpanOf(payload).resource.attributes

const expectClosedPayload = (payload: Payload, expectedRoute?: string): Span[] => {
  expect(Object.keys(payload)).toEqual(["resourceSpans"])
  expect(payload.resourceSpans).toHaveLength(1)
  const resourceSpan = resourceSpanOf(payload)
  expect(Object.keys(resourceSpan).sort()).toEqual(["resource", "scopeSpans"])
  expect(Object.keys(resourceSpan.resource)).toEqual(["attributes"])
  const resourceAttrs = resourceSpan.resource.attributes
  expect(resourceAttrs.map((attr) => attr.key).sort()).toEqual([
    "service.instance.id",
    "service.name",
    "service.version",
    "vcs.revision",
  ])
  expect(attrString(resourceAttrs, "service.name")).toBe("portfolio-web")
  expect(attrString(resourceAttrs, "service.version")).toBe(VERSION)
  expect(attrString(resourceAttrs, "vcs.revision")).toBe(COMMIT)
  const instanceId = attrString(resourceAttrs, "service.instance.id")
  expect(instanceId).toMatch(/^[0-9a-f]{32}$/)
  expect(instanceId).not.toBe("0".repeat(32))
  expect(JSON.stringify(payload)).not.toContain("deployment.environment")

  const scopeSpans = resourceSpan.scopeSpans
  expect(scopeSpans).toHaveLength(1)
  const scopeSpan = must(scopeSpans[0], "scopeSpan")
  expect(Object.keys(scopeSpan).sort()).toEqual(["scope", "spans"])
  expect(scopeSpan.scope).toEqual({ name: "portfolio.web.rum", version: "1" })
  expect(scopeSpan.spans.length).toBeGreaterThan(0)
  for (const span of scopeSpan.spans) {
    expect(Object.keys(span).sort()).toEqual(SPAN_KEYS)
    expect(span.kind).toBe(1)
    expect(span.traceId).toMatch(/^[0-9a-f]{32}$/)
    expect(span.traceId).not.toBe("0".repeat(32))
    expect(span.spanId).toMatch(/^[0-9a-f]{16}$/)
    expect(span.spanId).not.toBe("0".repeat(16))
    expect(span.startTimeUnixNano).toMatch(/^[0-9]{1,20}$/)
    expect(span.endTimeUnixNano).toMatch(/^[0-9]{1,20}$/)
    expect(BigInt(span.startTimeUnixNano)).toBeGreaterThan(0n)
    expect(BigInt(span.endTimeUnixNano)).toBeGreaterThanOrEqual(BigInt(span.startTimeUnixNano))
    for (const attr of span.attributes) {
      expect(Object.keys(attr).sort()).toEqual(["key", "value"])
      expect(Object.keys(attr.value).length).toBe(1)
      const value = attr.value.stringValue ?? attr.value.doubleValue
      expect(value === undefined).toBe(false)
    }
    const route = attrString(span.attributes, "page.route")
    expect(ROUTES.has(route ?? "")).toBe(true)
    if (expectedRoute) expect(route).toBe(expectedRoute)
    if (span.name === "web_vitals") {
      expect(span.attributes.map((attr) => attr.key).sort()).toEqual(VITAL_ATTR_KEYS)
      expect(VITAL_NAMES.has(attrString(span.attributes, "web_vital.name") ?? "")).toBe(true)
      expect(RATINGS.has(attrString(span.attributes, "web_vital.rating") ?? "")).toBe(true)
      const value = span.attributes.find((attr) => attr.key === "web_vital.value")?.value
        .doubleValue
      expect(typeof value).toBe("number")
      expect(Number.isFinite(value)).toBe(true)
      const name = attrString(span.attributes, "web_vital.name")
      if (name === "CLS") {
        expect(value).toBeGreaterThanOrEqual(0)
        expect(value).toBeLessThanOrEqual(1)
      } else {
        expect(value).toBeGreaterThanOrEqual(0)
        expect(value).toBeLessThanOrEqual(600_000)
      }
    } else {
      expect(span.name).toBe("js_error")
      const keys = span.attributes.map((attr) => attr.key)
      expect(keys).toContain("error.type")
      expect(
        keys.every((key) => ["page.route", "error.type", "error.fingerprint"].includes(key))
      ).toBe(true)
      expect(ERROR_TYPES.has(attrString(span.attributes, "error.type") ?? "")).toBe(true)
      if (keys.includes("error.fingerprint")) {
        expect(attrString(span.attributes, "error.fingerprint")).toMatch(/^[0-9a-f]{64}$/)
      }
    }
  }
  return scopeSpan.spans
}

const isWebRumExport = (request: Collector["requests"][number]): boolean => {
  const payload = request.json as Partial<Payload> | undefined
  if (!Array.isArray(payload?.resourceSpans)) return false
  return payload.resourceSpans.some(
    (resourceSpan) =>
      attrString(resourceSpan.resource?.attributes ?? [], "service.name") === "portfolio-web"
  )
}

const waitForPost = async (
  posts: BrowserPost[],
  predicate: (payload: Payload, post: BrowserPost) => boolean,
  timeoutMs = 5_000
): Promise<{ payload: Payload; post: BrowserPost }> => {
  await expect
    .poll(() => posts.some((post) => predicate(parsePayload(post.body), post)), {
      timeout: timeoutMs,
    })
    .toBe(true)
  const post = posts.find((item) => predicate(parsePayload(item.body), item))
  if (!post) throw new Error("expected browser RUM post")
  return { payload: parsePayload(post.body), post }
}

const expectNoSensitiveContent = (
  text: string,
  { allowStampedEnvironment = false }: { allowStampedEnvironment?: boolean } = {}
): void => {
  for (const forbidden of [
    "secret@example.test",
    "192.168.1.2",
    "token=abc",
    "q=secret",
    "Error:",
    "secret-cookie",
    ...(allowStampedEnvironment ? [] : ["deployment.environment"]),
    "schemaUrl",
    "Access-Control-Allow-Origin",
  ]) {
    expect(text).not.toContain(forbidden)
  }
}

const expectGatewayResponse = (post: BrowserPost): void => {
  expect(post.url).toBe(`${ORIGIN}/rum/v1/traces`)
  expect(post.headers["content-type"]).toBe("application/json")
  expect(post.headers.cookie).toBeUndefined()
  expect(post.headers.authorization).toBeUndefined()
  expect(post.headers.referer).toBeUndefined()
  expect(post.headers.origin === ORIGIN || post.headers.origin === undefined).toBe(true)
  expect(post.responseStatus).toBe(200)
  expect(post.responseHeaders["access-control-allow-origin"]).toBeUndefined()
  expect(post.responseHeaders["set-cookie"]).toBeUndefined()
  expect(post.responseHeaders["cache-control"]).toBe("no-store")
  expect(post.responseHeaders["content-type"]).toMatch(/^application\/json/)
}

const startRumEnvironment = async (
  mode: (typeof RUM_MODES)[number],
  build: WebBuild
): Promise<{
  web: StartedProcess
  gateway: StartedProcess
  collector: Collector
  webTemp: ReturnType<typeof tempSocket>
  gatewayTemp: ReturnType<typeof tempSocket>
  close: () => Promise<void>
}> => {
  const collector = await startCollector()
  const webTemp = tempSocket(`web-rum-${mode}-`)
  const gatewayTemp = tempSocket(`rum-gw-${mode}-`)
  const web = await startWebProcess({ mode, socket: webTemp.socket, build })
  const gateway = await startGatewayProcess({
    mode,
    socket: gatewayTemp.socket,
    collectorUrl: collector.url,
  })
  return {
    web,
    gateway,
    collector,
    webTemp,
    gatewayTemp,
    close: async () => {
      await gateway.stop()
      await web.stop()
      await collector.close()
      gatewayTemp.cleanup()
      webTemp.cleanup()
    },
  }
}

test.describe.configure({ mode: "serial" })

test.describe("browser RUM", () => {
  let build: WebBuild | undefined
  const requireBuild = (): WebBuild => must(build, "RUM build")

  test.beforeAll(async () => {
    if (test.info().project.name !== "desktop") return
    build = buildNodeWeb()
  })

  test.afterAll(() => {
    build?.cleanup()
  })

  test("sends Web Vitals and JS errors through the same-origin gateway in each runtime mode", async ({
    browser,
  }) => {
    test.skip(test.info().project.name !== "desktop", "RUM harness runs in the desktop project")
    test.setTimeout(60_000)
    for (const mode of RUM_MODES) {
      const environment = await startRumEnvironment(mode, requireBuild())
      const context = await browser.newContext()
      const page = await context.newPage()
      const posts: BrowserPost[] = []
      const requestedUrls: string[] = []
      context.on("request", (request) => requestedUrls.push(request.url()))
      await context.addCookies([
        {
          name: "session",
          value: "secret-cookie",
          domain: "alfredopetri.dev.br",
          path: "/",
          secure: true,
          httpOnly: true,
        },
      ])
      await installOriginProxy(context, {
        webSocket: environment.webTemp.socket,
        gatewaySocket: environment.gatewayTemp.socket,
        posts,
      })
      try {
        const response = await page.goto(`${ORIGIN}/`)
        expect(response?.status()).toBe(200)
        await page.waitForLoadState("networkidle")
        await page.evaluate(() => {
          document.addEventListener(
            "click",
            () => {
              const end = performance.now() + 60
              while (performance.now() < end) {
                // Hold the trusted interaction long enough for Event Timing to report INP.
              }
            },
            { once: true, capture: true }
          )
          setTimeout(() => {
            throw new Error(
              "PII secret@example.test 192.168.1.2 token=abc http://192.168.1.2/?q=secret"
            )
          }, 0)
          void Promise.reject(
            new Error("PII secret@example.test 192.168.1.2 token=abc http://192.168.1.2/?q=secret")
          )
          const missing = document.createElement("img")
          missing.src = "/missing-asset.png?q=secret"
          document.body.append(missing)
        })
        await page.getByRole("button", { name: "Theme" }).click()
        await page.waitForTimeout(100)
        await waitForPost(posts, (payload) =>
          spansOf(payload).some((span) => span.name === "js_error")
        )
        await expect
          .poll(
            () => {
              const types = posts
                .flatMap((post) => spansOf(parsePayload(post.body)))
                .filter((span) => span.name === "js_error")
                .map((span) => attrString(span.attributes, "error.type"))
              return ["error", "unhandledrejection", "resource"].every((type) =>
                types.includes(type)
              )
            },
            { timeout: 5_000 }
          )
          .toBe(true)
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")))
        const vitals = await waitForPost(posts, (payload) =>
          spansOf(payload).some((span) => span.name === "web_vitals")
        )

        const homeSpans = posts.flatMap((post) => {
          const payload = parsePayload(post.body)
          expectClosedPayload(payload, "home_en")
          expectGatewayResponse(post)
          expectNoSensitiveContent(post.body)
          return spansOf(payload)
        })
        const vitalNames = new Set(
          spansOf(vitals.payload)
            .filter((span) => span.name === "web_vitals")
            .map((span) => attrString(span.attributes, "web_vital.name"))
        )
        expect(vitalNames.has("LCP")).toBe(true)
        expect(vitalNames.has("INP")).toBe(true)
        expect(vitalNames.has("CLS")).toBe(true)
        expect(homeSpans.some((span) => span.name === "js_error")).toBe(true)
        expect(homeSpans.some((span) => span.name === "web_vitals")).toBe(true)

        const instanceIds = new Set(
          posts.map((post) =>
            attrString(resourceAttrsOf(parsePayload(post.body)), "service.instance.id")
          )
        )
        expect(instanceIds.size).toBe(1)

        const stamped = mode === "production" ? "production" : mode
        await expect
          .poll(
            () =>
              environment.collector.requests.some(
                (request) =>
                  isWebRumExport(request) &&
                  attrString(resourceAttrsOf(request.json as Payload), "deployment.environment") ===
                    stamped
              ),
            { timeout: 5_000 }
          )
          .toBe(true)
        const rumExports = environment.collector.requests.filter(isWebRumExport)
        expect(rumExports.length).toBeGreaterThan(0)
        for (const request of rumExports) {
          const payload = request.json as Payload
          const attrs = resourceAttrsOf(payload)
          expect(attrString(attrs, "service.name")).toBe("portfolio-web")
          expect(attrString(attrs, "service.version")).toBe(VERSION)
          expect(attrString(attrs, "vcs.revision")).toBe(COMMIT)
          expect(attrString(attrs, "deployment.environment")).toBe(stamped)
          expectNoSensitiveContent(request.text, { allowStampedEnvironment: true })
        }
        expect(requestedUrls.every((url) => url.startsWith(`${ORIGIN}/`))).toBe(true)
      } finally {
        await context.close()
        await environment.close()
      }
    }
  })

  test("uses not_found on the 404 page and a fresh instance id per page load", async ({
    context,
    page,
  }) => {
    test.skip(test.info().project.name !== "desktop", "RUM harness runs in the desktop project")
    const environment = await startRumEnvironment("production", requireBuild())
    const posts: BrowserPost[] = []
    await installOriginProxy(context, {
      webSocket: environment.webTemp.socket,
      gatewaySocket: environment.gatewayTemp.socket,
      posts,
    })
    try {
      await page.goto(`${ORIGIN}/`)
      await page.waitForLoadState("networkidle")
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")))
      const home = await waitForPost(posts, (payload) =>
        spansOf(payload).some((span) => attrString(span.attributes, "page.route") === "home_en")
      )
      expectClosedPayload(home.payload, "home_en")
      const homeInstance = attrString(resourceAttrsOf(home.payload), "service.instance.id")

      const missing = await page.goto(`${ORIGIN}/missing-page`)
      expect(missing?.status()).toBe(404)
      await page.waitForLoadState("networkidle")
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")))
      const notFound = await waitForPost(posts, (payload) =>
        spansOf(payload).some((span) => attrString(span.attributes, "page.route") === "not_found")
      )
      expectClosedPayload(notFound.payload, "not_found")
      const notFoundInstance = attrString(resourceAttrsOf(notFound.payload), "service.instance.id")
      expect(notFoundInstance).not.toBe(homeInstance)
    } finally {
      await context.unroute(`${ORIGIN}/**`)
      await environment.close()
    }
  })

  test("keeps the Home JavaScript budget with browser RUM enabled", async ({ context, page }) => {
    test.skip(test.info().project.name !== "desktop", "RUM harness runs in the desktop project")
    const environment = await startRumEnvironment("production", requireBuild())
    const posts: BrowserPost[] = []
    await installOriginProxy(context, {
      webSocket: environment.webTemp.socket,
      gatewaySocket: environment.gatewayTemp.socket,
      posts,
    })
    const scriptBodies: Promise<{ url: string; body: Buffer }>[] = []
    page.on("response", (response) => {
      if (response.request().resourceType() !== "script") return
      scriptBodies.push(response.body().then((body) => ({ url: response.url(), body })))
    })
    try {
      await page.goto(`${ORIGIN}/`)
      await page.waitForLoadState("networkidle")
      const html = (await requestSocket(environment.webTemp.socket, "/")).body.toString("utf8")
      const externalScripts = await Promise.all(scriptBodies)
      const inlineScripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)]
        .filter((match) => !/\bsrc\s*=/.test(match[1] ?? ""))
        .map((match) => match[2] ?? "")
      const allScripts = [
        ...externalScripts.map(({ body }) => body.toString("utf8")),
        ...inlineScripts,
      ]
      expect(allScripts.some((script) => script.includes("/rum/v1/traces"))).toBe(true)
      expect(allScripts.join("\n")).not.toMatch(/OTEL_EXPORTER_OTLP_ENDPOINT|\b4317\b|\b4318\b/)
      const totalGzip =
        externalScripts.reduce((sum, { body }) => sum + gzipSync(body).length, 0) +
        inlineScripts.reduce((sum, script) => sum + gzipSync(script).length, 0)
      test.info().annotations.push({
        type: "home-js-gzip-bytes-with-rum",
        description: String(totalGzip),
      })
      console.log(
        `home JS with RUM (gzip): ${totalGzip} bytes in ${externalScripts.length} files and ${inlineScripts.length} inline scripts`
      )
      expect(totalGzip).toBeLessThanOrEqual(105_624)
    } finally {
      page.removeAllListeners("response")
      await context.unroute(`${ORIGIN}/**`)
      await environment.close()
    }
  })
})
