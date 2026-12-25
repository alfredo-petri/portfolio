// Synthetic telemetry for the SigNoz alert rules (Spec 004, 10.2): the OTLP sender and one scenario
// per branch of each query. Every scenario has windows of its own in the past, so all of them share one
// ClickHouse and none touches the windows of the running rules. The collector drops metrics older than
// two weeks without any message.
import { ALERT_QUERIES, INGESTION_QUERIES } from "../../../signoz/alert-rules.mjs"

export const SEND = `
const base = "http://signoz-otel-collector:4318"
const attribute = (key, value) => ({ key, value: typeof value === "number" ? { doubleValue: value } : { stringValue: value } })
const attributes = (values) => Object.entries(values).map(([key, value]) => attribute(key, value))
const random = (size) => Array.from({ length: size }, () => Math.floor(Math.random() * 16).toString(16)).join("")
// Instant of the telemetry, in milliseconds.
let clock = () => Date.now()
const nano = (offset = 0) => String(BigInt(clock() + offset) * 1000000n)
const send = async (path, body) => {
  const response = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  if (response.status !== 200) throw new Error(path + " returned " + response.status)
}
const resource = (service, instance) => ({ attributes: attributes({ "service.name": service, "service.version": "0.4.2", "deployment.environment": "isolated", "service.instance.id": instance }) })
const sendMetrics = (service, instance, metrics) => send("/v1/metrics", { resourceMetrics: [{ resource: resource(service, instance), scopeMetrics: [{ scope: { name: "portfolio" }, metrics }] }] })
const BOUNDS = [0, 5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500, 10000]
// Cumulative histogram, as the OTLP exporter of the services sends it.
const requests = (series) => ({ name: "http.server.request.duration", unit: "ms", histogram: { aggregationTemporality: 2, dataPoints: series.map(({ route, status, ms, count }) => {
  const bucket = BOUNDS.findIndex((bound) => ms <= bound)
  return { attributes: attributes({ "http.request.method": "POST", "http.route": route, "http.response.status_code": String(status) }), startTimeUnixNano: nano(-60000), timeUnixNano: nano(), count: String(count), sum: ms * count, min: ms, max: ms, explicitBounds: BOUNDS, bucketCounts: [...BOUNDS, 0].map((_, index) => String(index === bucket ? count : 0)) }
}) } })
const gauge = (name, value, values = {}) => ({ name, gauge: { dataPoints: [{ attributes: attributes(values), timeUnixNano: nano(), asDouble: value }] } })
const counter = (name, value) => ({ name, sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints: [{ attributes: attributes({ "messaging.destination.name": "contact.notify" }), startTimeUnixNano: nano(-60000), timeUnixNano: nano(), asInt: String(value) }] } })
const page = (values) => {
  const span = ([value, rating, vital = "CLS"], index) => ({ traceId: random(32), spanId: random(16), name: "web_vitals", kind: 1, startTimeUnixNano: nano(index - 10), endTimeUnixNano: nano(index - 10), attributes: attributes({ "page.route": "home_en", "web_vital.name": vital, "web_vital.value": value, "web_vital.rating": rating }) })
  return { resource: resource("portfolio-web", random(32)), scopeSpans: [{ scope: { name: "portfolio.web.rum", version: "1" }, spans: values.map(span) }] }
}
const pages = (count, values) => send("/v1/traces", { resourceSpans: Array.from({ length: count }, () => page(values)) })
`

type Code = keyof typeof ALERT_QUERIES
type Service = keyof typeof INGESTION_QUERIES

const INGESTION_WINDOW = "5m0s"
// A condition of the rules, or the query that tells whether the metrics of a service arrive.
const rules: Record<Code | Service, { query: string; above: number; window: string }> = {
  ...ALERT_QUERIES,
  "portfolio-worker": {
    query: INGESTION_QUERIES["portfolio-worker"],
    above: 0,
    window: INGESTION_WINDOW,
  },
  "portfolio-api": {
    query: INGESTION_QUERIES["portfolio-api"],
    above: 0,
    window: INGESTION_WINDOW,
  },
  "portfolio-rum-gateway": {
    query: INGESTION_QUERIES["portfolio-rum-gateway"],
    above: 0,
    window: INGESTION_WINDOW,
  },
}

export type Scenario = {
  name: string
  code: Code | Service
  // The windows of the rules end this many hours ago.
  hoursAgo: number
  // Statements of the sender. `at(minutes)` moves the clock to that long before the end.
  script: string
  fires: boolean
}

const api = (series: string) => `await sendMetrics("portfolio-api", id, [requests([${series}])])`
const rum = (series: string) =>
  `at(60); await sendMetrics("portfolio-rum-gateway", id, [requests([${series}])])`
const route = (status: number, ms: number, count: number, name = "/v1/contact-messages") =>
  `{ route: "${name}", status: ${status}, ms: ${ms}, count: ${count} }`
const exhausted = (minutes: number, value: number) =>
  `at(${minutes}); await sendMetrics("portfolio-worker", id, [gauge("portfolio.erasure.exhausted_pending", ${value})])`
const oldest = (value: number) =>
  `await sendMetrics("portfolio-worker", id, [gauge("portfolio.queue.ready_oldest", ${value}, { "messaging.destination.name": "contact.notify" })])`

export const SCENARIOS: Scenario[] = [
  // The rule looks 24 hours back, and the spans are kept for 7 days.
  {
    name: "a layout shift in 10 page loads",
    code: "rum-limits",
    hoursAgo: 48,
    script: 'at(60); await pages(10, [[0.2, "needs-improvement"]])',
    fires: true,
  },
  {
    name: "other poor vitals in 10 page loads",
    code: "rum-limits",
    hoursAgo: 72,
    script: 'at(60); await pages(10, [[0.01, "good"], [9000, "poor", "LCP"]])',
    fires: true,
  },
  {
    name: "9 bad page loads",
    code: "rum-limits",
    hoursAgo: 96,
    script: 'at(60); await pages(9, [[0.5, "poor"], [9000, "poor", "LCP"]])',
    fires: false,
  },
  {
    name: "a layout shift corrected in the same page load",
    code: "rum-limits",
    hoursAgo: 120,
    script: 'at(60); await pages(12, [[0.5, "poor"], [0.01, "good"]])',
    fires: false,
  },
  {
    name: "one 5xx in 10 requests",
    code: "http-5xx",
    hoursAgo: 50,
    script: api([route(202, 30, 9), route(500, 30, 1)].join()),
    fires: true,
  },
  {
    name: "5xx only in the health checks",
    code: "http-5xx",
    hoursAgo: 52,
    script: api([route(202, 30, 9), route(503, 30, 90, "/health/ready")].join()),
    fires: false,
  },
  {
    name: "p95 alone",
    code: "latency",
    hoursAgo: 54,
    script: api([route(202, 30, 45), route(202, 1800, 5, "/v1/auth")].join()),
    fires: true,
  },
  {
    name: "p99 alone",
    code: "latency",
    hoursAgo: 56,
    script: api([route(202, 30, 195), route(202, 3000, 5, "/v1/auth")].join()),
    fires: true,
  },
  {
    name: "4 slow requests and nothing else",
    code: "latency",
    hoursAgo: 58,
    script: api(route(202, 9000, 4)),
    fires: false,
  },
  {
    name: "5 slow requests in 1000",
    code: "latency",
    hoursAgo: 60,
    script: api([route(202, 30, 995), route(202, 9000, 5, "/v1/auth")].join()),
    fires: false,
  },
  {
    name: "the first failed job",
    code: "queue-error-delay",
    hoursAgo: 62,
    script:
      'await sendMetrics("portfolio-worker", id, [counter("portfolio.job.definitive_failures", 1)])',
    fires: true,
  },
  {
    name: "a job ready for 301 s",
    code: "queue-error-delay",
    hoursAgo: 64,
    script: oldest(301),
    fires: true,
  },
  {
    name: "a job ready for 299 s",
    code: "queue-error-delay",
    hoursAgo: 66,
    script: oldest(299),
    fires: false,
  },
  // The exhausted erasures look 24 hours before the window, so these are two days apart.
  {
    name: "exhausted erasures from 2 to 0 and then 1",
    code: "queue-error-delay",
    hoursAgo: 216,
    script: [exhausted(120, 2), exhausted(60, 0), exhausted(1, 1)].join("\n"),
    fires: true,
  },
  {
    name: "2 exhausted erasures already notified",
    code: "queue-error-delay",
    hoursAgo: 264,
    script: [exhausted(120, 2), exhausted(3, 2), exhausted(1, 2)].join("\n"),
    fires: false,
  },
  {
    name: "exhausted erasures decided by the owner",
    code: "queue-error-delay",
    hoursAgo: 312,
    script: [exhausted(120, 2), exhausted(1, 1)].join("\n"),
    fires: false,
  },
  {
    name: "10 rejections in 50 requests of the RUM gateway",
    code: "rum-limits",
    hoursAgo: 144,
    script: rum([route(202, 30, 40, "/v1/traces"), route(429, 30, 10, "/v1/traces")].join()),
    fires: true,
  },
  {
    name: "9 rejections and nothing else",
    code: "rum-limits",
    hoursAgo: 168,
    script: rum(route(403, 30, 9, "/v1/traces")),
    fires: false,
  },
  {
    name: "10 rejections in 200 requests",
    code: "rum-limits",
    hoursAgo: 192,
    script: rum([route(202, 30, 190, "/v1/traces"), route(429, 30, 10, "/v1/traces")].join()),
    fires: false,
  },
  // Each service counts only for itself, and the health checks of a site without visits are enough.
  { name: "a queue metric", code: "portfolio-worker", hoursAgo: 66, script: "", fires: true },
  { name: "no queue metric", code: "portfolio-worker", hoursAgo: 52, script: "", fires: false },
  {
    name: "only health checks",
    code: "portfolio-api",
    hoursAgo: 68,
    script: api(route(200, 3, 6, "/health/ready")),
    fires: true,
  },
  {
    name: "only requests to the API",
    code: "portfolio-rum-gateway",
    hoursAgo: 68,
    script: "",
    fires: false,
  },
  {
    name: "only health checks",
    code: "portfolio-rum-gateway",
    hoursAgo: 70,
    script: `await sendMetrics("portfolio-rum-gateway", id, [requests([${route(200, 3, 6, "/health/ready")}])])`,
    fires: true,
  },
  {
    name: "only requests to the gateway",
    code: "portfolio-api",
    hoursAgo: 70,
    script: "",
    fires: false,
  },
]

const DAY_MS = 86_400_000

export const scenarioSender = (now: number): string =>
  [
    SEND,
    "let id",
    ...SCENARIOS.filter(({ script }) => script).map(
      ({ hoursAgo, script }) => `{
  id = random(32)
  const at = (minutes) => { clock = () => ${now - hoursAgo * 3_600_000} - minutes * 60_000 }
  at(1)
  ${script}
}`
    ),
    // Sent last, so its arrival means that the metrics of every scenario reached ClickHouse.
    "clock = () => Date.now()",
    'await sendMetrics("portfolio-worker", random(32), [gauge("portfolio.test.sentinel", 1)])',
  ].join("\n")

const WINDOW_MS: Record<string, number> = { "5m0s": 300_000, "15m0s": 900_000, "24h0m0s": DAY_MS }

// The query of the rule over the window that ends at the instant of the scenario. SigNoz fills the
// same variables.
export const scenarioQuery = (
  { code, hoursAgo }: Pick<Scenario, "code" | "hoursAgo">,
  now: number
): string => {
  const rule = rules[code]
  const end = now - hoursAgo * 3_600_000
  const window = WINDOW_MS[rule.window]
  if (!window) throw new Error(`unknown window ${rule.window}`)
  return rule.query
    .replaceAll("{{.start_timestamp_ms}}", String(end - window))
    .replaceAll("{{.end_timestamp_ms}}", String(end))
}

export const scenarioFires = (code: Scenario["code"], output: string): boolean => {
  const value = Number(output.split("\t")[1])
  if (!Number.isFinite(value)) throw new Error(`${code} returned ${JSON.stringify(output)}`)
  return value > rules[code].above
}
