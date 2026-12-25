import type { BrowserContext } from "@playwright/test"
import { readdirSync, readFileSync } from "node:fs"
import https from "node:https"
import { join } from "node:path"

export type CollectedRequest = {
  method: string
  url: string
  headers: Record<string, unknown>
  body: string
}

export type BrowserPost = {
  url: string
  headers: Record<string, string>
  body: string
  responseStatus: number
  responseHeaders: Record<string, string>
}

export const envMode = (): "production" | "preview" | "isolated" | "development" =>
  (process.env.PORTFOLIO_E2E_MODE ?? "production") as
    | "production"
    | "preview"
    | "isolated"
    | "development"

export const nginxPort = (): number => {
  const port = Number(process.env.PORTFOLIO_E2E_NGINX_PORT)
  if (!port) throw new Error("PORTFOLIO_E2E_NGINX_PORT is required")
  return port
}

export const pageOrigin = (): string => {
  const origin = process.env.PORTFOLIO_E2E_PAGE_ORIGIN
  if (!origin) throw new Error("PORTFOLIO_E2E_PAGE_ORIGIN is required")
  return origin
}

export const serviceVersion = (): string => process.env.PORTFOLIO_E2E_VERSION ?? ""
export const serviceCommit = (): string => process.env.PORTFOLIO_E2E_COMMIT ?? ""
export const deploymentEnvironment = (): string =>
  process.env.PORTFOLIO_E2E_DEPLOYMENT_ENVIRONMENT ?? "production"

export const expectedEnvironment = (): string => {
  const mode = envMode()
  if (mode === "preview" || mode === "isolated") return mode
  return deploymentEnvironment()
}

export const nginxRequest = ({
  port,
  path,
  method = "GET",
  headers = {},
  body,
}: {
  port: number
  path: string
  method?: string
  headers?: Record<string, string>
  body?: Buffer | string
}): Promise<{
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}> =>
  new Promise((resolveRequest, reject) => {
    const payload =
      body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(body)
    const requestHeaders: Record<string, string | number> = {
      Host: "alfredopetri.dev.br",
      ...headers,
    }
    if (payload !== undefined && requestHeaders["Content-Length"] === undefined) {
      requestHeaders["Content-Length"] = payload.length
    }
    const req = https.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: requestHeaders,
        rejectUnauthorized: false,
        servername: "alfredopetri.dev.br",
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk: Buffer) => chunks.push(chunk))
        res.on("end", () =>
          resolveRequest({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        )
      }
    )
    req.on("error", reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })

/** Routes a browser origin through the real Nginx container without changing the origin. */
export const installNginxProxy = async (
  context: BrowserContext,
  { origin, port, posts = [] }: { origin: string; port: number; posts?: BrowserPost[] }
): Promise<void> => {
  await context.route(`${origin}/**`, async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const body = request.postDataBuffer() ?? undefined
    const allHeaders = Object.fromEntries(
      Object.entries(await request.allHeaders()).map(([key, value]) => [key.toLowerCase(), value])
    )
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(allHeaders)) {
      if (key === "content-length" || key === "connection" || key === "host") continue
      headers[key] = value
    }
    headers.host = "alfredopetri.dev.br"
    if (body) headers["content-length"] = String(body.byteLength)
    const response = await nginxRequest({
      port,
      path: `${url.pathname}${url.search}`,
      method: request.method(),
      headers,
      ...(body ? { body } : {}),
    })
    const responseHeaders: Record<string, string> = {}
    for (const [key, value] of Object.entries(response.headers)) {
      if (
        value === undefined ||
        key === "content-length" ||
        key === "transfer-encoding" ||
        key === "connection"
      ) {
        continue
      }
      responseHeaders[key] = Array.isArray(value) ? value.join(", ") : value
    }
    const isRum = url.pathname === "/rum/v1/traces" && request.method() === "POST"
    if (isRum) {
      posts.push({
        url: request.url(),
        headers: allHeaders,
        body: body?.toString("utf8") ?? "",
        responseStatus: response.status,
        responseHeaders,
      })
    }
    await route.fulfill({
      status: response.status,
      headers: responseHeaders,
      body: response.body,
    })
  })
}

export const collectorRequests = (): CollectedRequest[] => {
  const directory = process.env.PORTFOLIO_E2E_COLLECTOR_DIR
  if (!directory) return []
  try {
    return readdirSync(directory)
      .filter((name) => name.endsWith(".json"))
      .sort()
      .flatMap((name) => {
        try {
          return [JSON.parse(readFileSync(join(directory, name), "utf8")) as CollectedRequest]
        } catch {
          return []
        }
      })
  } catch {
    return []
  }
}

export const waitForCollector = async (
  predicate: (request: CollectedRequest) => boolean,
  timeoutMs = 8_000
): Promise<CollectedRequest> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = collectorRequests().find(predicate)
    if (found) return found
    if (Date.now() > deadline) throw new Error("Timed out waiting for collector request")
    await new Promise((resolveWait) => setTimeout(resolveWait, 100))
  }
}

export type OtlpAttribute = {
  key: string
  value: { stringValue?: string; doubleValue?: number; boolValue?: boolean; intValue?: string }
}

export type OtlpSpan = {
  traceId: string
  spanId: string
  name: string
  kind: number
  startTimeUnixNano: string
  endTimeUnixNano: string
  attributes: OtlpAttribute[]
}

export type OtlpTrace = {
  resourceSpans: {
    resource: { attributes: OtlpAttribute[] }
    scopeSpans: {
      scope?: { name?: string; version?: string }
      spans: OtlpSpan[]
    }[]
  }[]
}

export const attrString = (
  attributes: readonly OtlpAttribute[],
  key: string
): string | undefined => {
  const attribute = attributes.find((entry) => entry.key === key)
  return typeof attribute?.value.stringValue === "string" ? attribute.value.stringValue : undefined
}

export const validRumPayload = ({
  version,
  commit,
  instanceId = "b".repeat(32),
  deploymentEnvironmentValue,
}: {
  version: string
  commit: string
  instanceId?: string
  deploymentEnvironmentValue?: string | number
}): OtlpTrace => {
  const nowNs = BigInt(Date.now()) * 1_000_000n
  const resourceAttributes: OtlpAttribute[] = [
    { key: "service.name", value: { stringValue: "portfolio-web" } },
    { key: "service.version", value: { stringValue: version } },
    { key: "service.instance.id", value: { stringValue: instanceId } },
    { key: "vcs.revision", value: { stringValue: commit } },
  ]
  if (deploymentEnvironmentValue !== undefined) {
    resourceAttributes.push({
      key: "deployment.environment",
      value:
        typeof deploymentEnvironmentValue === "number"
          ? { doubleValue: deploymentEnvironmentValue }
          : { stringValue: deploymentEnvironmentValue },
    })
  }
  return {
    resourceSpans: [
      {
        resource: { attributes: resourceAttributes },
        scopeSpans: [
          {
            scope: { name: "portfolio.web.rum", version: "1" },
            spans: [
              {
                traceId: "c".repeat(32),
                spanId: "d".repeat(16),
                name: "web_vitals",
                kind: 1,
                startTimeUnixNano: (nowNs - 100_000_000n).toString(),
                endTimeUnixNano: nowNs.toString(),
                attributes: [
                  { key: "page.route", value: { stringValue: "home_en" } },
                  { key: "web_vital.name", value: { stringValue: "LCP" } },
                  { key: "web_vital.value", value: { doubleValue: 1234.5 } },
                  { key: "web_vital.rating", value: { stringValue: "good" } },
                ],
              },
            ],
          },
        ],
      },
    ],
  }
}
