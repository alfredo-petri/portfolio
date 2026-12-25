// Real SigNoz stack (Spec 004, 6.1, 10.1, DP-01/D-044, T18/T21 and item 6 of the PR #29 review):
// renders the production Compose SignNoz services with pinned auxiliary digests, applies the
// schema migration and retention policy, sends OTLP trace/metric/log payloads and verifies them
// in the authenticated ClickHouse store. Only disposable rootless/CI containers and volumes are used.
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"

import { productionCompose, ROOT } from "../helpers/compose.mts"
import {
  compose,
  docker,
  removeDirectory,
  sandbox,
  uniqueName,
  waitFor,
  writeComposeFixture,
} from "../helpers/fixture.mts"

const DIGESTS = {
  SIGNOZ_COLLECTOR_IMAGE:
    "signoz/signoz-otel-collector@sha256:c18e4cbb4f34dfef01523ca0f796c2d4967bc86c9dfde61da62c1b48b9f4eb88",
  SIGNOZ_UI_IMAGE:
    "signoz/signoz@sha256:d07c7c4192faa404a0638cfd1709d6063bd278f8292e91357c8d03637906b3ce",
  SIGNOZ_KEEPER_IMAGE:
    "clickhouse/clickhouse-keeper@sha256:525b8b0f93ccb371131c46f22a066ea43d33d74aba314203e8044609945d8524",
  SIGNOZ_CLICKHOUSE_IMAGE:
    "clickhouse/clickhouse-server@sha256:cacf32d6884291dc2ff5e0156a97f46fc53ff7c929a7906d114e268a929dfd3a",
} as const

const must = <T,>(value: T | undefined | null, message = "missing item"): T => {
  if (value === undefined || value === null) throw new Error(message)
  return value
}

const NODE_IMAGE =
  "node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214"
const CH_USER = "signoz-test-client"
const CH_PASSWORD = "synthetic-clickhouse-password"
const META_USER = "signoz-test-meta"
const META_PASSWORD = "synthetic-metadata-password"

const DSN_METADATA = `postgres://${META_USER}:${META_PASSWORD}@signoz-metadata-db:5432/signoz?sslmode=disable`
const DSN_CLICKHOUSE = `tcp://${CH_USER}:${CH_PASSWORD}@signoz-clickhouse:9000`

const sendScript = (): string => `
const base = "http://signoz-otel-collector:4318";
const now = BigInt(Date.now()) * 1000000n;
const start = now - 1000000n;
const traceId = "1234567890abcdef1234567890abcdef";
const spanId = "1234567890abcdef";
const resource = {attributes:[
  {key:"service.name",value:{stringValue:"portfolio-api"}},
  {key:"service.version",value:{stringValue:"0.4.2"}},
  {key:"deployment.environment",value:{stringValue:"isolated"}}
]};
const trace = {resourceSpans:[{resource,scopeSpans:[{scope:{name:"synthetic",version:"1"},spans:[{traceId,spanId,name:"synthetic.request",kind:2,startTimeUnixNano:String(start),endTimeUnixNano:String(now),attributes:[{key:"http.route",value:{stringValue:"/health/live"}}]}]}]}]};
const metric = {resourceMetrics:[{resource,scopeMetrics:[{scope:{name:"synthetic",version:"1"},metrics:[{name:"portfolio.synthetic.counter",unit:"1",sum:{dataPoints:[{attributes:[{key:"env",value:{stringValue:"isolated"}}],startTimeUnixNano:String(start),timeUnixNano:String(now),asInt:"1"}],aggregationTemporality:1,isMonotonic:true}}]}]}]};
const log = {resourceLogs:[{resource,scopeLogs:[{scope:{name:"synthetic",version:"1"},logRecords:[{timeUnixNano:String(now),observedTimeUnixNano:String(now),severityNumber:9,severityText:"INFO",body:{stringValue:"synthetic event"},attributes:[{key:"event.name",value:{stringValue:"synthetic.event"}}],traceId,spanId}]}]}]};
for (const [path, body] of [["/v1/traces",trace],["/v1/metrics",metric],["/v1/logs",log]]) {
  const response = await fetch(base+path,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
  if (response.status !== 200) throw new Error(path + " returned " + response.status);
  const text = await response.text();
  if (!text.includes("partialSuccess")) throw new Error(path + " unexpected response");
}
// Unauthenticated ClickHouse access must fail (own authentication inside the internal network).
const unauthorized = await fetch("http://signoz-clickhouse:8123/?query=select%201");
if (unauthorized.status === 200) throw new Error("ClickHouse accepted unauthenticated HTTP access");
await unauthorized.body?.cancel();
const authorized = await fetch("http://signoz-clickhouse:8123/?query=select%201", {
  headers: { authorization: "Basic " + Buffer.from(${JSON.stringify(CH_USER)} + ":" + ${JSON.stringify(CH_PASSWORD)}).toString("base64") }
});
if (authorized.status !== 200) throw new Error("ClickHouse rejected authenticated HTTP access");
console.log("ingested");
`

describe(
  "SigNoz self-hosted stack, schema migration, retention and ingestion (T18/T21)",
  { timeout: 600_000 },
  () => {
    it("ingests trace, metric and log through the collector and applies 7/30/14 day retention", async () => {
      const prefix = uniqueName("signoznet")
      const project = uniqueName("signoz")
      const directory = sandbox("signoz-stack")
      const rendered = productionCompose(
        {},
        {
          PORTFOLIO_NET_PREFIX: prefix,
          ...DIGESTS,
          SIGNOZ_CLICKHOUSE_USER: CH_USER,
          SIGNOZ_CLICKHOUSE_PASSWORD: CH_PASSWORD,
          SIGNOZ_METADATA_USER: META_USER,
          SIGNOZ_METADATA_PASSWORD: META_PASSWORD,
          SIGNOZ_RETENTION_TRACES_DAYS: "7",
          SIGNOZ_RETENTION_METRICS_DAYS: "30",
          SIGNOZ_RETENTION_LOGS_DAYS: "14",
        }
      )
      const serviceNames = [
        "signoz-keeper",
        "signoz-metadata-db",
        "signoz-clickhouse",
        "signoz-schema-migrator",
        "signoz-retention",
        "signoz-ui",
        "signoz-otel-collector",
      ] as const
      const services: Record<string, Record<string, unknown>> = {}
      for (const name of serviceNames) {
        const template = structuredClone(rendered.services[name])
        assert.ok(template, `production Compose must define ${name}`)
        delete template.env_file
        delete template.profiles
        // The fixture mounts the versioned repository files directly instead of /opt/portfolio.
        if (Array.isArray(template.volumes)) {
          template.volumes = (template.volumes as Array<Record<string, unknown> | string>).map(
            (mount) => {
              if (
                typeof mount === "string" ||
                !String(mount.source ?? "").startsWith("/opt/portfolio/")
              ) {
                return mount
              }
              return {
                ...mount,
                source: String(mount.source).replace("/opt/portfolio/", `${ROOT}/`),
              }
            }
          )
        }
        services[name] = template
      }
      // Use test-local credentials in the rendered environment (never host credentials).
      for (const name of ["signoz-otel-collector", "signoz-retention", "signoz-clickhouse"]) {
        const env = must(services[name]).environment as Record<string, string>
        if (env.CLICKHOUSE_USER) env.CLICKHOUSE_USER = CH_USER
        if (env.CLICKHOUSE_PASSWORD) env.CLICKHOUSE_PASSWORD = CH_PASSWORD
        if (env.SIGNOZ_CLICKHOUSE_USER) env.SIGNOZ_CLICKHOUSE_USER = CH_USER
        if (env.SIGNOZ_CLICKHOUSE_PASSWORD) env.SIGNOZ_CLICKHOUSE_PASSWORD = CH_PASSWORD
      }
      const migratorEnv = must(services["signoz-schema-migrator"]).environment as Record<
        string,
        string
      >
      migratorEnv.SIGNOZ_OTEL_COLLECTOR_CLICKHOUSE_DSN = DSN_CLICKHOUSE
      const uiEnv = must(services["signoz-ui"]).environment as Record<string, string>
      uiEnv.SIGNOZ_SQLSTORE_POSTGRES_DSN = DSN_METADATA
      uiEnv.SIGNOZ_TELEMETRYSTORE_CLICKHOUSE_DSN = DSN_CLICKHOUSE
      const metadataEnv = must(services["signoz-metadata-db"]).environment as Record<string, string>
      metadataEnv.POSTGRES_USER = META_USER
      metadataEnv.POSTGRES_PASSWORD = META_PASSWORD
      for (const name of ["signoz-schema-migrator", "signoz-ui", "signoz-otel-collector"]) {
        services[name] = {
          ...must(services[name]),
          depends_on: structuredClone(must(rendered.services[name]).depends_on),
        }
      }
      const fixture = writeComposeFixture(directory, {
        name: project,
        services,
        networks: rendered.networks,
        volumes: rendered.volumes,
      })
      const env = { PORTFOLIO_NET_PREFIX: prefix }
      const network = `${prefix}-net-signoz`
      try {
        const up = compose(fixture, project, ["up", "-d", "--wait"], {
          env,
          timeout: 600_000,
        })
        assert.equal(up.status, 0, `${up.stderr}\n${up.stdout}`)
        for (const name of ["signoz-schema-migrator", "signoz-retention"]) {
          const id = compose(fixture, project, ["ps", "-a", "-q", name], { env }).stdout.trim()
          assert.ok(id, `missing one-shot container ${name}`)
          assert.equal(
            docker(["inspect", "--format", "{{.State.ExitCode}}", id]).stdout.trim(),
            "0",
            `${name} must complete successfully`
          )
        }
        const scriptPath = join(directory, "send.mjs")
        writeFileSync(scriptPath, sendScript())
        const run = docker(
          [
            "run",
            "--rm",
            "--network",
            network,
            "-v",
            `${scriptPath}:/send.mjs:ro`,
            NODE_IMAGE,
            "node",
            "/send.mjs",
          ],
          { timeout: 120_000, allowFailure: true }
        )
        assert.equal(run.status, 0, `${run.stderr}\n${run.stdout}`)
        assert.match(run.stdout, /ingested/)
        const clickhouse = compose(fixture, project, ["ps", "-q", "signoz-clickhouse"], {
          env,
        }).stdout.trim()
        assert.ok(clickhouse)
        const sql = (query: string): string =>
          docker(
            [
              "exec",
              clickhouse,
              "clickhouse-client",
              "--user",
              CH_USER,
              "--password",
              CH_PASSWORD,
              "--query",
              query,
            ],
            { timeout: 30_000 }
          ).stdout.trim()
        await waitFor(
          () =>
            Number(sql("select count() from signoz_traces.signoz_index_v3")) > 0 ? true : undefined,
          60_000,
          "trace ingestion"
        )
        await waitFor(
          () =>
            Number(sql("select count() from signoz_metrics.samples_v4")) > 0 ? true : undefined,
          60_000,
          "metric ingestion"
        )
        await waitFor(
          () => (Number(sql("select count() from signoz_logs.logs_v2")) > 0 ? true : undefined),
          60_000,
          "log ingestion"
        )
        assert.equal(Number(sql("select count() from signoz_traces.signoz_index_v3")), 1)
        assert.equal(Number(sql("select count() from signoz_metrics.samples_v4")), 1)
        assert.equal(Number(sql("select count() from signoz_logs.logs_v2")), 1)
        const ttl = (qualified: string): string => {
          const [database, table] = qualified.split(".")
          return sql(
            `select extract(engine_full, 'TTL (.*?) SETTINGS') from system.tables where database='${database}' and name='${table}'`
          )
        }
        assert.match(ttl("signoz_traces.signoz_index_v3"), /toIntervalSecond\(604800\)/)
        assert.match(ttl("signoz_logs.logs_v2"), /toIntervalSecond\(1209600\)/)
        assert.match(ttl("signoz_metrics.samples_v4"), /toIntervalSecond\(2592000\)/)
        assert.match(ttl("signoz_metrics.time_series_v4_1week"), /toIntervalSecond\(2592000\)/)
        assert.match(ttl("signoz_logs.logs_v2_resource"), /1209600/)
        const retentionId = compose(fixture, project, ["ps", "-a", "-q", "signoz-retention"], {
          env,
        }).stdout.trim()
        assert.match(
          docker(["logs", retentionId]).stdout + docker(["logs", retentionId]).stderr,
          /retention applied: traces=7d metrics=30d logs=14d/
        )
      } finally {
        compose(fixture, project, ["down", "-v", "--remove-orphans"], { allowFailure: true })
        removeDirectory(directory)
      }
    })
  }
)
