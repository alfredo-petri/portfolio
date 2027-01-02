import { expect, test } from "./playwright-test"

import {
  BUILD_HOOK_TIMEOUT_MS,
  buildNodeWeb,
  startCollector,
  startGatewayProcess,
  startOriginHttpServer,
  startTogether,
  startWebProcess,
  tempSocket,
  type WebBuild,
} from "./rum-harness"

type AttrValue = { stringValue?: string; doubleValue?: number }
type Attr = { key: string; value: AttrValue }
type Span = {
  name: "web_vitals" | "js_error"
  attributes: Attr[]
}
type Payload = {
  resourceSpans: {
    resource: { attributes: Attr[] }
    scopeSpans: { spans: Span[] }[]
  }[]
}

const attrString = (attrs: Attr[], key: string): string | undefined => {
  const attr = attrs.find((item) => item.key === key)
  return typeof attr?.value.stringValue === "string" ? attr.value.stringValue : undefined
}

const startEnvironment = (browserName: string, build: WebBuild) =>
  startTogether(async (defer) => {
    const collector = await startCollector()
    defer(collector.close)
    const webTemp = tempSocket(`web-${browserName}-`)
    defer(webTemp.cleanup)
    const gatewayTemp = tempSocket(`rum-${browserName}-`)
    defer(gatewayTemp.cleanup)
    const server = await startOriginHttpServer({
      webSocket: webTemp.socket,
      gatewaySocket: gatewayTemp.socket,
    })
    defer(server.close)
    const web = await startWebProcess({
      mode: "development",
      socket: webTemp.socket,
      build,
      deploymentEnvironment: "development",
    })
    defer(web.stop)
    const gateway = await startGatewayProcess({
      mode: "development",
      socket: gatewayTemp.socket,
      collectorUrl: collector.url,
      webOrigins: [server.origin],
      deploymentEnvironment: "development",
    })
    defer(gateway.stop)
    return { server }
  })

let build: WebBuild | undefined
let environment: Awaited<ReturnType<typeof startEnvironment>> | undefined

test.beforeAll(async () => {
  test.setTimeout(BUILD_HOOK_TIMEOUT_MS)
  build = await buildNodeWeb()
})

test.afterEach(async () => {
  await environment?.close()
})

test.afterAll(() => {
  build?.cleanup()
})

test("sends the RUM POST with the real page Origin and without cookie or referer", async ({
  browserName,
  context,
  page,
}) => {
  test.setTimeout(60_000)
  if (!build) throw new Error("RUM build is not available")
  environment = await startEnvironment(browserName, build)
  const { server } = environment
  const parseSpans = (text: string): Span[] =>
    (JSON.parse(text) as Payload).resourceSpans.flatMap((resourceSpan) =>
      resourceSpan.scopeSpans.flatMap((scopeSpan) => scopeSpan.spans)
    )
  try {
    await context.addCookies([
      {
        name: "session",
        value: "secret-cookie",
        domain: "127.0.0.1",
        path: "/",
        httpOnly: true,
      },
    ])
    await page.goto(`${server.origin}/`)
    await page.waitForLoadState("networkidle")
    await page.evaluate(() => {
      window.dispatchEvent(
        new ErrorEvent("error", {
          filename: `${location.origin}/app.js`,
          lineno: 1,
          colno: 1,
        })
      )
    })
    await expect
      .poll(
        () =>
          server.requests.some((request) =>
            parseSpans(request.text).some((span) => span.name === "js_error")
          ),
        { timeout: 5_000 }
      )
      .toBe(true)
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")))
    await page.waitForTimeout(400)
    expect(server.requests.length).toBeGreaterThan(0)
    for (const request of server.requests) {
      expect(request.method).toBe("POST")
      expect(request.path).toBe("/rum/v1/traces")
      expect(request.headers.origin).toBe(server.origin)
      expect(request.headers.cookie).toBeUndefined()
      expect(request.headers.referer).toBeUndefined()
      expect(request.headers.authorization).toBeUndefined()
      expect(request.responseStatus).toBe(200)
      const spans = parseSpans(request.text)
      expect(JSON.stringify(request.text)).not.toContain("deployment.environment")
      expect(
        spans.some(
          (span) =>
            span.name === "web_vitals" && attrString(span.attributes, "web_vital.name") === "CLS"
        ),
        "no CLS span in any RUM POST"
      ).toBe(false)
    }
    const allSpans = server.requests.flatMap((request) => parseSpans(request.text))
    const resourceAttrs =
      (JSON.parse(server.requests[0]?.text ?? "{}") as Payload).resourceSpans[0]?.resource
        .attributes ?? []
    expect(attrString(resourceAttrs, "service.name")).toBe("portfolio-web")
    expect(allSpans.some((span) => span.name === "js_error")).toBe(true)
  } finally {
    await context.close()
  }
})
