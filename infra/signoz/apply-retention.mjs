// Applies the configured SigNoz retention TTLs (Spec 004, 5, 10.1, DP-01/D-044, T21) to the
// Signal ClickHouse tables. Values are validated before any network call; credentials come only
// from the environment and are never printed, echoed or placed in the URL.
const TABLE_TTL = [
  {
    signal: "SIGNOZ_RETENTION_TRACES_DAYS",
    database: "signoz_traces",
    tables: [
      ["dependency_graph_minutes_v2", "toDateTime(timestamp)"],
      ["signoz_error_index_v2", "toDateTime(timestamp)"],
      ["signoz_index_v2", "toDateTime(timestamp)"],
      ["signoz_index_v3", "toDateTime(timestamp)"],
      ["trace_summary", "toDateTime(end)"],
      ["traces_v3_resource", "(toDateTime(seen_at_ts_bucket_start) + toIntervalSecond(1800))"],
      ["usage_explorer", "toDateTime(timestamp)"],
      ["span_attributes_keys", "toDateTime(timestamp)"],
    ],
  },
  {
    signal: "SIGNOZ_RETENTION_METRICS_DAYS",
    database: "signoz_metrics",
    tables: [
      ["exp_hist", "toDateTime(unix_milli / 1000)"],
      ["metadata", "toDateTime(last_reported_unix_milli / 1000)"],
      ["samples_v2", "toDateTime(timestamp_ms / 1000)"],
      ["samples_v4", "toDateTime(unix_milli / 1000)"],
      ["samples_v4_agg_5m", "toDateTime(unix_milli / 1000)"],
      ["samples_v4_agg_30m", "toDateTime(unix_milli / 1000)"],
      ["samples_v4_reduced_last_5m", "toDateTime(unix_milli / 1000)"],
      ["samples_v4_reduced_last_30m", "toDateTime(unix_milli / 1000)"],
      ["samples_v4_reduced_last_60s", "toDateTime(unix_milli / 1000)"],
      ["samples_v4_reduced_sum_5m", "toDateTime(unix_milli / 1000)"],
      ["samples_v4_reduced_sum_30m", "toDateTime(unix_milli / 1000)"],
      ["samples_v4_reduced_sum_60s", "toDateTime(unix_milli / 1000)"],
      ["time_series_v4", "toDateTime(unix_milli / 1000)"],
      ["time_series_v4_6hrs", "toDateTime(unix_milli / 1000)"],
      ["time_series_v4_1day", "toDateTime(unix_milli / 1000)"],
      ["time_series_v4_1week", "toDateTime(unix_milli / 1000)"],
      ["time_series_v4_reduced", "toDateTime(unix_milli / 1000)"],
      ["time_series_v4_reduced_1day", "toDateTime(unix_milli / 1000)"],
    ],
  },
  {
    signal: "SIGNOZ_RETENTION_LOGS_DAYS",
    database: "signoz_logs",
    tables: [
      ["logs_attribute_keys", "toDateTime(timestamp)"],
      ["logs_resource_keys", "toDateTime(timestamp)"],
      ["logs_v2", "toDateTime(timestamp / 1000000000)"],
      ["logs_v2_resource", "(toDateTime(seen_at_ts_bucket_start) + toIntervalSecond(1800))"],
    ],
  },
]

const DEFAULTS = {
  SIGNOZ_RETENTION_TRACES_DAYS: "7",
  SIGNOZ_RETENTION_METRICS_DAYS: "30",
  SIGNOZ_RETENTION_LOGS_DAYS: "14",
}

const DAYS = (value, name) => {
  if (!/^[1-9][0-9]?$/.test(value)) throw new Error(`${name} must be an integer from 1 to 90`)
  const days = Number(value)
  if (days < 1 || days > 90) throw new Error(`${name} must be an integer from 1 to 90`)
  return days
}

const readConfig = (env) => {
  const retention = {}
  for (const [name, fallback] of Object.entries(DEFAULTS)) {
    retention[name] = DAYS(env[name] ?? fallback, name)
  }
  const user = env.SIGNOZ_CLICKHOUSE_USER
  const password = env.SIGNOZ_CLICKHOUSE_PASSWORD
  if (!user || !password) {
    throw new Error("SIGNOZ_CLICKHOUSE_USER and SIGNOZ_CLICKHOUSE_PASSWORD are required")
  }
  const unsafe = (value) =>
    [...value].some(
      (char) =>
        char.trim() === "" ||
        "@:/?#%".includes(char) ||
        char.charCodeAt(0) < 32 ||
        char.charCodeAt(0) === 127
    )
  if (unsafe(user) || unsafe(password)) {
    throw new Error("SIGNOZ_CLICKHOUSE_USER and SIGNOZ_CLICKHOUSE_PASSWORD must be URL-safe")
  }
  const url = env.SIGNOZ_CLICKHOUSE_URL ?? "http://signoz-clickhouse:8123"
  const parsed = new URL(url)
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("SIGNOZ_CLICKHOUSE_URL must be HTTP(S)")
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("SIGNOZ_CLICKHOUSE_URL must not include credentials, query or fragment")
  }
  return { retention, user, password, url: parsed.toString().replace(/\/$/, "") }
}

const apply = async ({ retention, user, password, url }) => {
  const authorization = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`
  let applied = 0
  for (const group of TABLE_TTL) {
    const days = retention[group.signal]
    const interval = days * 86400
    for (const [table, timeExpression] of group.tables) {
      const ttl = `${timeExpression} + toIntervalSecond(${interval})`
      const statement = `ALTER TABLE ${group.database}.${table} MODIFY TTL ${ttl}`
      const response = await fetch(`${url}/?default_format=JSON`, {
        method: "POST",
        headers: { authorization, "content-type": "text/plain; charset=utf-8" },
        body: statement,
        signal: AbortSignal.timeout(30_000),
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error(
          `retention failed for ${group.database}.${table} (status ${response.status})`
        )
      }
      await response.body?.cancel()
      applied += 1
    }
  }
  return applied
}

const main = async () => {
  let config
  try {
    config = readConfig(process.env)
  } catch (error) {
    process.stderr.write(
      `retention: ${error instanceof Error ? error.message : "invalid config"}\n`
    )
    process.exitCode = 1
    return
  }
  try {
    const applied = await apply(config)
    process.stdout.write(
      `retention applied: traces=${config.retention.SIGNOZ_RETENTION_TRACES_DAYS}d metrics=${config.retention.SIGNOZ_RETENTION_METRICS_DAYS}d logs=${config.retention.SIGNOZ_RETENTION_LOGS_DAYS}d tables=${applied}\n`
    )
  } catch (error) {
    process.stderr.write(`retention: ${error instanceof Error ? error.message : "failed"}\n`)
    process.exitCode = 1
  }
}

await main()
