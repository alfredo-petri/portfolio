import { expect, test } from "./playwright-test"

import {
  attrString,
  collectorRequests,
  envMode,
  expectedEnvironment,
  installNginxProxy,
  nginxPort,
  pageOrigin,
  serviceCommit,
  serviceVersion,
  validRumPayload,
  waitForCollector,
  type BrowserPost,
  type OtlpAttribute,
  type OtlpTrace,
} from "./release-helpers"

const MODE = envMode()
const ORIGIN = pageOrigin()
const VERSION = serviceVersion()
const COMMIT = serviceCommit()
const STAMPED = expectedEnvironment()
const PII_SENTINEL = "secret@example.test"
const RESERVED_SENTINEL = "spoofed-environment-sentinel"
const HEADER_SENTINEL = "header-sentinel-value"
const COOKIE_SENTINEL = "browser-cookie-sentinel"

const resourceAttributesOf = (payload: OtlpTrace): OtlpAttribute[] =>
  payload.resourceSpans[0]?.resource.attributes ?? []

const parseTrace = (text: string): OtlpTrace => JSON.parse(text) as OtlpTrace

test.describe.configure({ mode: "serial" })

test.describe("release image RUM browser flow", () => {
  test("sends Web Vitals and JS errors through Nginx and the gateway with the stamped environment", async ({
    context,
    page,
  }) => {
    test.skip(
      test.info().project.name !== "desktop",
      "RUM release harness runs in the desktop project"
    )
    test.setTimeout(60_000)
    const posts: BrowserPost[] = []
    await context.addCookies([
      {
        name: "session",
        value: COOKIE_SENTINEL,
        domain: new URL(ORIGIN).hostname,
        path: "/",
        secure: true,
        httpOnly: true,
      },
    ])
    await installNginxProxy(context, {
      origin: ORIGIN,
      port: nginxPort(),
      posts,
    })
    try {
      const response = await page.goto(`${ORIGIN}/`)
      expect(response?.status()).toBe(200)
      await page.waitForLoadState("networkidle")
      await page.evaluate(() => {
        setTimeout(() => {
          throw new Error("release e2e play error")
        }, 0)
        void Promise.reject(new Error("release e2e unhandled rejection"))
      })
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")))
      await expect
        .poll(
          () => {
            const names = new Set(
              posts.flatMap((post) =>
                parseTrace(post.body).resourceSpans.flatMap((resourceSpan) =>
                  resourceSpan.scopeSpans.flatMap((scopeSpan) =>
                    scopeSpan.spans.map((span) => span.name)
                  )
                )
              )
            )
            return names.has("web_vitals") && names.has("js_error")
          },
          { timeout: 8_000 }
        )
        .toBe(true)
      for (const post of posts) {
        expect(post.url).toBe(`${ORIGIN}/rum/v1/traces`)
        expect(post.headers.cookie).toBeUndefined()
        expect(post.headers.authorization).toBeUndefined()
        expect(post.headers.referer).toBeUndefined()
        expect(post.body).not.toContain(COOKIE_SENTINEL)
        expect(post.responseStatus).toBe(200)
        expect(post.responseHeaders["access-control-allow-origin"]).toBeUndefined()
        expect(post.responseHeaders["set-cookie"]).toBeUndefined()
        expect(post.body).not.toContain("deployment.environment")
        const payload = parseTrace(post.body)
        expect(attrString(resourceAttributesOf(payload), "service.name")).toBe("portfolio-web")
        expect(attrString(resourceAttributesOf(payload), "service.version")).toBe(VERSION)
        expect(attrString(resourceAttributesOf(payload), "vcs.revision")).toBe(COMMIT)
      }

      await waitForCollector((entry) => {
        if (entry.method !== "POST" || entry.url !== "/v1/traces") return false
        try {
          const payload = JSON.parse(entry.body) as OtlpTrace
          return payload.resourceSpans.some((resourceSpan) => {
            const attrs = resourceSpan.resource.attributes
            return (
              attrString(attrs, "service.name") === "portfolio-web" &&
              attrString(attrs, "service.version") === VERSION &&
              attrString(attrs, "vcs.revision") === COMMIT &&
              attrString(attrs, "deployment.environment") === STAMPED
            )
          })
        } catch {
          return false
        }
      })
    } finally {
      await context.unroute(`${ORIGIN}/**`)
    }
  })

  test("replaces the reserved deployment.environment and keeps the stamped environment", async ({
    request,
  }) => {
    test.skip(
      test.info().project.name !== "desktop",
      "RUM release harness runs in the desktop project"
    )
    const stamped = []
    for (const [index, value] of ([RESERVED_SENTINEL, 42] as const).entries()) {
      const instanceId = (index === 0 ? "e" : "a").repeat(32)
      const payload = validRumPayload({
        version: VERSION,
        commit: COMMIT,
        instanceId,
        deploymentEnvironmentValue: value,
      })
      const response = await request.post("/rum/v1/traces", {
        headers: { Origin: ORIGIN, "Content-Type": "application/json" },
        data: JSON.stringify(payload),
      })
      expect(response.status()).toBe(200)
      expect(await response.text()).toBe("{}")
      const entry = await waitForCollector((candidate) => {
        if (candidate.method !== "POST" || candidate.url !== "/v1/traces") return false
        try {
          const forwarded = JSON.parse(candidate.body) as OtlpTrace
          return forwarded.resourceSpans.some((resourceSpan) => {
            const attrs = resourceSpan.resource.attributes
            const environment = attrString(attrs, "deployment.environment")
            return (
              attrString(attrs, "service.name") === "portfolio-web" &&
              attrString(attrs, "service.instance.id") === instanceId &&
              environment === STAMPED
            )
          })
        } catch {
          return false
        }
      })
      stamped.push({ instanceId, entry })
    }
    expect(stamped).toHaveLength(2)
    expect(new Set(stamped.map(({ instanceId }) => instanceId)).size).toBe(2)
    for (const { instanceId, entry } of stamped) {
      const forwarded = JSON.parse(entry.body) as OtlpTrace
      const resource = forwarded.resourceSpans.find((resourceSpan) =>
        resourceSpan.resource.attributes.some(
          (attr) => attr.key === "service.instance.id" && attr.value.stringValue === instanceId
        )
      )
      expect(resource).toBeDefined()
      const attrs = resource?.resource.attributes ?? []
      expect(attrString(attrs, "service.instance.id")).toBe(instanceId)
      expect(attrString(attrs, "deployment.environment")).toBe(STAMPED)
    }
    expect(collectorRequests().some((entry) => entry.body.includes(RESERVED_SENTINEL))).toBe(false)
  })

  test("rejects malformed payloads, forbidden fields, PII, transport headers and Origin generically", async ({
    request,
  }) => {
    test.skip(
      test.info().project.name !== "desktop",
      "RUM release harness runs in the desktop project"
    )
    const origin = ORIGIN
    const valid = validRumPayload({ version: VERSION, commit: COMMIT })
    const resourceSpan = valid.resourceSpans[0]
    if (!resourceSpan) throw new Error("valid payload has no resource span")
    const scopeSpan = resourceSpan.scopeSpans[0]
    if (!scopeSpan) throw new Error("valid payload has no scope span")
    const span = scopeSpan.spans[0]
    if (!span) throw new Error("valid payload has no span")

    const invalidPayloads = [
      "{not json",
      JSON.stringify({
        ...valid,
        resourceSpans: [
          {
            ...resourceSpan,
            resource: {
              attributes: [
                ...resourceSpan.resource.attributes,
                { key: "outside.allowlist", value: { stringValue: "x" } },
              ],
            },
          },
        ],
      }),
      JSON.stringify({
        ...valid,
        resourceSpans: [
          {
            ...resourceSpan,
            resource: {
              attributes: resourceSpan.resource.attributes.map((attr) =>
                attr.key === "service.instance.id"
                  ? { key: attr.key, value: { stringValue: "192.168.1.2" } }
                  : attr
              ),
            },
          },
        ],
      }),
      JSON.stringify({
        ...valid,
        resourceSpans: [
          {
            ...resourceSpan,
            scopeSpans: [
              {
                ...scopeSpan,
                spans: [
                  {
                    ...span,
                    attributes: span.attributes.map((attr) =>
                      attr.key === "page.route"
                        ? { key: "page.route", value: { stringValue: PII_SENTINEL } }
                        : attr
                    ),
                  },
                ],
              },
            ],
          },
        ],
      }),
      JSON.stringify({
        ...valid,
        resourceSpans: [
          {
            ...resourceSpan,
            scopeSpans: [
              {
                ...scopeSpan,
                spans: [
                  {
                    ...span,
                    attributes: span.attributes.map((attr) =>
                      attr.key === "web_vital.value"
                        ? { key: "web_vital.value", value: { boolValue: true } }
                        : attr
                    ),
                  },
                ],
              },
            ],
          },
        ],
      }),
    ]
    const forbiddenContent = [PII_SENTINEL, "192.168.1.2", "outside.allowlist"]
    for (const raw of invalidPayloads) {
      const response = await request.post("/rum/v1/traces", {
        headers: { Origin: origin, "Content-Type": "application/json" },
        data: raw,
      })
      expect(response.status()).toBe(400)
      expect(await response.text()).toBe('{"error":{"code":"invalid_request"}}')
    }
    for (const response of [
      await request.post("/rum/v1/traces", {
        headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
        data: JSON.stringify(valid),
      }),
      await request.post("/rum/v1/traces", {
        headers: { Origin: "null", "Content-Type": "application/json" },
        data: JSON.stringify(valid),
      }),
    ]) {
      expect(response.status()).toBe(403)
      expect(await response.text()).toBe('{"error":{"code":"origin_not_allowed"}}')
    }

    const withTransportHeaders = await request.post("/rum/v1/traces", {
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        Cookie: `session=${HEADER_SENTINEL}`,
        Authorization: `Bearer ${HEADER_SENTINEL}`,
        "Proxy-Authorization": `Basic ${HEADER_SENTINEL}`,
        "X-Api-Key": HEADER_SENTINEL,
        "X-Forwarded-For": "203.0.113.44",
        "X-Forwarded-Custom": HEADER_SENTINEL,
        Forwarded: `for=203.0.113.44;by=${HEADER_SENTINEL}`,
        "X-Real-IP": "203.0.113.44",
        Referer: `https://example.test/${HEADER_SENTINEL}`,
        "User-Agent": HEADER_SENTINEL,
      },
      data: JSON.stringify(
        validRumPayload({ version: VERSION, commit: COMMIT, instanceId: "f".repeat(32) })
      ),
    })
    expect(withTransportHeaders.status()).toBe(200)
    await waitForCollector((entry) => {
      try {
        return (
          entry.url === "/v1/traces" &&
          JSON.parse(entry.body).resourceSpans?.some?.(
            (resourceSpan: { resource: { attributes: OtlpAttribute[] } }) =>
              attrString(resourceSpan.resource.attributes, "service.instance.id") === "f".repeat(32)
          ) === true
        )
      } catch {
        return false
      }
    })
    await new Promise((resolveWait) => setTimeout(resolveWait, 500))
    const allCollectorContent = collectorRequests()
      .map((entry) => `${entry.body}\n${JSON.stringify(entry.headers)}`)
      .join("\n")
    for (const forbidden of [...forbiddenContent, HEADER_SENTINEL, COOKIE_SENTINEL]) {
      expect(allCollectorContent).not.toContain(forbidden)
    }
  })
})

test("mode matrix has a known own origin", () => {
  expect(["production", "preview", "isolated", "development"]).toContain(MODE)
})
