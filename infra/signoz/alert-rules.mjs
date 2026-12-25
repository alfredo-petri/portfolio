// SigNoz alert rules (Spec 004, 10.2): the conditions of infra/alerting/catalog.json that depend on
// telemetry. Each query returns one point, compared with the threshold of its rule.
//
// Counters are cumulative and a series only appears at its first event, so the increase counts from
// zero when no earlier sample exists. The builder's rate would miss that first 5xx or failed job.
const DAY_MS = 86_400_000

const increases = (metric, labels, filter = "1") => `
  SELECT ${labels.map((label) => `${label.sql} AS ${label.name}`).join(", ") || "1 AS one"}, delta
  FROM (
    SELECT fingerprint,
      maxIf(value, unix_milli > {{.start_timestamp_ms}})
        - maxIf(value, unix_milli <= {{.start_timestamp_ms}}) AS delta
    FROM signoz_metrics.samples_v4
    WHERE metric_name = '${metric}'
      AND unix_milli > {{.start_timestamp_ms}} - ${DAY_MS} AND unix_milli <= {{.end_timestamp_ms}}
    GROUP BY fingerprint
    HAVING countIf(unix_milli > {{.start_timestamp_ms}}) > 0
  ) AS samples
  INNER JOIN (
    SELECT fingerprint, any(labels) AS labels FROM signoz_metrics.time_series_v4
    WHERE metric_name = '${metric}' AND unix_milli > {{.start_timestamp_ms}} - ${DAY_MS}
    GROUP BY fingerprint
  ) AS series USING (fingerprint)
  WHERE ${filter}`

const label = (name) => `JSONExtractString(labels, '${name}')`
const REQUESTS = "http.server.request.duration"
const STATUS = { name: "status", sql: label("http.response.status_code") }
const NOT_HEALTH = `NOT startsWith(${label("http.route")}, '/health')`

const share = (part, whole) => `if(${whole} > 0, 100 * ${part} / ${whole}, 0)`

// The p95 exceeds 1000 ms when more than 5% of the requests took longer; the same for 1% and 2500 ms.
// Both limits are bounds of the histogram, so no interpolation is needed.
const latency = `
SELECT now() AS ts, toFloat64(greatest(
  ifNull(${share("(total - within_1000)", "total")}, 0) / 5,
  ifNull(${share("(total - within_2500)", "total")}, 0) / 1
)) AS value
FROM (
  SELECT sumIf(delta, le = '+Inf') AS total,
    sumIf(delta, le != '+Inf' AND toFloat64OrZero(le) = 1000) AS within_1000,
    sumIf(delta, le != '+Inf' AND toFloat64OrZero(le) = 2500) AS within_2500
  FROM (${increases(`${REQUESTS}.bucket`, [{ name: "le", sql: label("le") }], NOT_HEALTH)})
)`

const errors = `
SELECT now() AS ts, toFloat64(${share("sumIf(delta, startsWith(status, '5'))", "sum(delta)")}) AS value
FROM (${increases(`${REQUESTS}.count`, [STATUS], NOT_HEALTH)})`

// The exhausted erasures stay pending until the owner decides, so only new ones count.
const queue = `
SELECT now() AS ts, toFloat64(
  (SELECT sum(delta) FROM (${increases("portfolio.job.definitive_failures", [])}))
  + (SELECT greatest(0, maxIf(value, unix_milli > {{.start_timestamp_ms}})
      - maxIf(value, unix_milli <= {{.start_timestamp_ms}}))
    FROM signoz_metrics.samples_v4
    WHERE metric_name = 'portfolio.erasure.exhausted_pending'
      AND unix_milli > {{.start_timestamp_ms}} - ${DAY_MS} AND unix_milli <= {{.end_timestamp_ms}})
  + (SELECT max(value) > 300 FROM signoz_metrics.samples_v4
    WHERE metric_name = 'portfolio.queue.ready_oldest'
      AND unix_milli > {{.start_timestamp_ms}} AND unix_milli <= {{.end_timestamp_ms}})
) AS value`

// The browser resends a vital that changed, so only the last value of each page load counts. Each
// term is the measured value over its limit.
const rum = `
WITH vitals AS (
  SELECT resources_string['service.instance.id'] AS page,
    attributes_string['web_vital.name'] AS vital,
    argMax(attributes_number['web_vital.value'], timestamp) AS measured,
    argMax(attributes_string['web_vital.rating'], timestamp) AS rating
  FROM signoz_traces.signoz_index_v3
  WHERE timestamp >= fromUnixTimestamp64Milli({{.start_timestamp_ms}})
    AND timestamp <= fromUnixTimestamp64Milli({{.end_timestamp_ms}})
    AND ts_bucket_start >= intDiv({{.start_timestamp_ms}}, 1000) - 1800
    AND resources_string['service.name'] = 'portfolio-web' AND name = 'web_vitals'
  GROUP BY page, vital
)
SELECT now() AS ts, toFloat64(greatest(
  (SELECT if(count() > 0, quantileExact(0.75)(measured), 0) FROM vitals WHERE vital = 'CLS') / 0.1,
  (SELECT ${share("countIf(rating = 'poor')", "count()")} FROM vitals) / 25,
  (SELECT ${share("sumIf(delta, status >= '400')", "sum(delta)")}
    FROM (${increases(
      `${REQUESTS}.count`,
      [STATUS],
      `${NOT_HEALTH} AND ${label("service.name")} = 'portfolio-rum-gateway'`
    )})) / 10
)) AS value`

export const ALERT_QUERIES = {
  "http-5xx": { query: errors, above: 5, window: "5m0s" },
  latency: { query: latency, above: 1, window: "5m0s" },
  "queue-error-delay": { query: queue, above: 0, window: "5m0s" },
  "rum-limits": { query: rum, above: 1, window: "24h0m0s" },
}
