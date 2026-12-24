import { expect, test } from "@playwright/test"

import {
  buildNodeWeb,
  startCollector,
  startGatewayProcess,
  startOriginHttpServer,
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

let build: WebBuild | undefined

test.beforeAll(() => {
  build = buildNodeWeb()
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
  const collector = await startCollector()
  const webTemp = tempSocket(`web-${browserName}-`)
  const gatewayTemp = tempSocket(`rum-${browserName}-`)
  const server = await startOriginHttpServer({
    webSocket: webTemp.socket,
    gatewaySocket: gatewayTemp.socket,
  })
  const web = await startWebProcess({
    mode: "development",
    socket: webTemp.socket,
    build,
    deploymentEnvironment: "development",
  })
  const gateway = await startGatewayProcess({
    mode: "development",
    socket: gatewayTemp.socket,
    collectorUrl: collector.url,
    webOrigins: [server.origin],
    deploymentEnvironment: "development",
  })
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
    await page.waitForTimeout(50)
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")))
    await expect.poll(() => server.requests.length, { timeout: 5_000 }).toBeGreaterThan(0)
    const request = server.requests[0]
    if (!request) throw new Error("expected RUM request")
    expect(request.method).toBe("POST")
    expect(request.path).toBe("/rum/v1/traces")
    expect(request.headers.origin).toBe(server.origin)
    expect(request.headers.cookie).toBeUndefined()
    expect(request.headers.referer).toBeUndefined()
    expect(request.headers.authorization).toBeUndefined()
    expect(request.responseStatus).toBe(200)
    const payload = JSON.parse(request.text) as Payload
    expect(JSON.stringify(payload)).not.toContain("deployment.environment")
    const resourceAttrs = payload.resourceSpans[0]?.resource.attributes ?? []
    expect(attrString(resourceAttrs, "service.name")).toBe("portfolio-web")
    const spans = payload.resourceSpans[0]?.scopeSpans[0]?.spans ?? []
    expect(spans.some((span) => span.name === "js_error")).toBe(true)
    expect(
      spans.some(
        (span) =>
          span.name === "web_vitals" && attrString(span.attributes, "web_vital.name") === "CLS"
      )
    ).toBe(false)
  } finally {
    await context.close()
    await gateway.stop()
    await web.stop()
    await server.close()
    await collector.close()
    gatewayTemp.cleanup()
    webTemp.cleanup()
  }
})
