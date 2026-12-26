// The telemetry never stops the product (Spec 004, 10.1, T18; Spec 003, RNF5). The whole production
// Compose file starts from zero with a single `up`, with the release images and one telemetry fault
// at a time, and the host evaluator e-mails the degraded stack from the real container states.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { describe, it } from "node:test"

import { INGESTION_QUERIES } from "../../../signoz/alert-rules.mjs"
import { FakeHost } from "../helpers/alerting.mts"
import type { ComposeService } from "../helpers/compose.mts"
import {
  buildReleaseImages,
  cleanEnv,
  docker,
  dockerContext,
  waitFor,
} from "../helpers/fixture.mts"
import { ProductionStack } from "../helpers/production-stack.mts"

const PRODUCT = ["postgres", "api-a", "api-b", "worker", "web-a", "web-b", "rum-a", "rum-b"]
const ONE_SHOTS = ["signoz-schema-migrator", "signoz-retention"]
// Far below any wait of the telemetry: the migrator alone may take 480 s.
const READY_LIMIT_MS = 90_000

const PSQL = `PGPASSWORD="$POSTGRES_PASSWORD" psql --username "$POSTGRES_USER" --dbname portfolio --set ON_ERROR_STOP=1 --command "$1"`
const LATE_JOB = `
update pgboss.queue set paused_on = now() where name = 'contact.notify';
insert into pgboss.job (name, data, created_on, start_after)
  values ('contact.notify', '{}', now() - interval '301 s', now() - interval '301 s');
`

type Case = {
  name: string
  // Without a fault the stack is healthy and nothing is sent.
  fault?: {
    change: (services: Record<string, ComposeService>) => void
    // A sound stack that is still starting reports the same details, so the evaluation only proves
    // something after the fault.
    happened: (stack: ProductionStack) => boolean
    // Detail of the alert.
    detail: RegExp
  }
}

// Every state in which Docker shows a container that never became healthy. One in a crash loop goes
// through several of them, and the evaluator reports the one of that instant.
const NEVER_HEALTHY =
  /detail: container signoz-clickhouse is (?:created|starting|unhealthy|restarting|exited)\b/

// Independent evaluations of each fault: its instant must not matter. Raise it to insist.
const EVALUATIONS = Number(process.env.PORTFOLIO_FAULT_EVALUATIONS ?? 1)

const service = (services: Record<string, ComposeService>, name: string): ComposeService => {
  const found = services[name]
  assert.ok(found, `missing service ${name}`)
  return found
}

const CASES: Case[] = [
  { name: "no fault" },
  {
    name: "ClickHouse stopped",
    fault: {
      change: (services) => {
        // Alive for a while in each round, so that the loop shows itself as starting too.
        service(services, "signoz-clickhouse").entrypoint = ["sh", "-c", "sleep 2; exit 1"]
      },
      happened: (stack) => Number(stack.inspect("signoz-clickhouse", "{{.RestartCount}}")) > 0,
      detail: NEVER_HEALTHY,
    },
  },
  {
    name: "ClickHouse not answering",
    fault: {
      change: (services) => {
        service(services, "signoz-clickhouse").entrypoint = ["sleep", "infinity"]
      },
      // A probe that ran and failed.
      happened: (stack) =>
        Number(stack.inspect("signoz-clickhouse", "{{len .State.Health.Log}}")) > 0,
      detail: NEVER_HEALTHY,
    },
  },
  {
    name: "migrator failing",
    fault: {
      change: (services) => {
        service(services, "signoz-schema-migrator").command = ["-c", "exit 1"]
      },
      happened: (stack) => /^exited [^0]/.test(stack.state("signoz-schema-migrator")),
      detail: /detail: one-shot signoz-schema-migrator did not succeed/,
    },
  },
  {
    name: "invalid retention",
    fault: {
      change: (services) => {
        const retention = service(services, "signoz-retention")
        retention.environment = { ...retention.environment, SIGNOZ_RETENTION_LOGS_DAYS: "100" }
      },
      happened: (stack) => /^exited [^0]/.test(stack.state("signoz-retention")),
      detail: /detail: one-shot signoz-retention did not succeed/,
    },
  },
]

describe("product start with a broken telemetry (T18)", { timeout: 3_600_000 }, () => {
  it("starts the product and reports each telemetry fault", async (t) => {
    const suffix = `${process.pid}-${Date.now()}`
    const targets = {
      PORTFOLIO_API_IMAGE: "runtime-api",
      PORTFOLIO_WORKER_IMAGE: "runtime-worker",
      PORTFOLIO_WEB_IMAGE: "runtime-web",
      PORTFOLIO_RUM_GATEWAY_IMAGE: "runtime-rum-gateway",
    }
    const images = Object.fromEntries(
      Object.entries(targets).map(([variable, target]) => [
        variable,
        `portfolio-p3s-${target}:${suffix}`,
      ])
    )
    t.after(() => docker(["rmi", "--force", ...Object.values(images)], { allowFailure: true }))
    buildReleaseImages(
      Object.fromEntries(
        Object.entries(targets).map(([variable, target]) => [target, String(images[variable])])
      )
    )
    const stack = new ProductionStack({ images })
    t.after(() => stack.remove())
    stack.prepareDatabase()
    stack.compose(["down"])

    for (const { name, fault } of CASES) {
      await t.test(name, async (subtest) => {
        // Containers left by the previous case would answer for this one.
        assert.equal(stack.compose(["ps", "--all", "--quiet"]).stdout, "", "the stack is not empty")
        stack.configure(fault?.change)
        const hosts: FakeHost[] = []
        const newHost = async (): Promise<FakeHost> => {
          const host = await FakeHost.start()
          host.dockerProject = { context: dockerContext(), project: stack.project }
          hosts.push(host)
          return host
        }
        const startedAt = Date.now()
        const up = spawn("docker", stack.composeArguments(["up", "--detach"]), {
          env: cleanEnv(),
          stdio: "ignore",
        })
        let upStatus: number | null = null
        const ended = new Promise<void>((resolve) =>
          up.on("close", (status) => {
            upStatus = status
            resolve()
          })
        )
        subtest.after(async () => {
          up.kill()
          await ended
          for (const host of hosts) await host.close()
          stack.compose(["down", "--timeout", "5"])
          for (const volume of ["signoz-clickhouse-data", "signoz-keeper-data"]) {
            docker(["volume", "rm", "--force", `${stack.project}_${volume}`])
          }
        })
        const pending = () => PRODUCT.filter((item) => stack.state(item) !== "running 0 healthy")
        await waitFor(
          () => pending().length === 0 || undefined,
          READY_LIMIT_MS,
          "the product services"
        ).catch((error: Error) => {
          const states = PRODUCT.map((item) => `${item}: ${stack.state(item)}`).join(", ")
          throw new Error(`${error.message} (${states})`, { cause: error })
        })
        subtest.diagnostic(`product ready in ${Date.now() - startedAt} ms`)

        if (fault) {
          await waitFor(() => fault.happened(stack) || undefined, 300_000, `the fault: ${name}`)
          for (let evaluation = 0; evaluation < EVALUATIONS; evaluation += 1) {
            const host = await newHost()
            await host.run(7)
            // A crash loop also raises container-restart, which is right.
            const degraded = host.sink.mails.filter(({ text }) =>
              text.includes("code: stack-degraded")
            )
            const [mail] = degraded
            assert.ok(mail, "no e-mail about the degraded stack")
            assert.equal(degraded.length, 1, "one e-mail per failure")
            assert.match(mail.subject, /\[critical\] /)
            assert.match(mail.text, fault.detail)
            assert.ok(host.sink.mails.every(({ text }) => !text.includes("code: availability")))
          }
          assert.deepEqual(pending(), [], "the product stays ready")
        } else {
          await ended
          assert.equal(upStatus, 0)
          // Every service, not only the last one: the evaluation goes through minutes of its own
          // clock in seconds, and would report one that is still starting.
          const unready = () =>
            stack
              .services()
              .filter(
                (item) =>
                  !(ONE_SHOTS.includes(item) ? /^exited 0$/ : /^running 0(?: healthy)?$/).test(
                    stack.state(item)
                  )
              )
          await waitFor(() => unready().length === 0 || undefined, 240_000, "the whole stack")
          const host = await newHost()
          await host.run(12)
          assert.deepEqual(
            host.sink.mails.map(({ text }) => text),
            []
          )

          // Nobody visited the site, and the metrics of every service arrive all the same.
          for (const [service, query] of Object.entries(INGESTION_QUERIES)) {
            await waitFor(
              () => {
                const now = Date.now()
                const output = stack.sql(
                  query
                    .replaceAll("{{.start_timestamp_ms}}", String(now - 5 * 60_000))
                    .replaceAll("{{.end_timestamp_ms}}", String(now))
                )
                return Number(output.split("\t")[1]) > 0 || undefined
              },
              120_000,
              `the metrics of ${service} without visits`
            )
          }

          // A job that no worker takes for more than 5 minutes: from PostgreSQL to the e-mail.
          stack.compose(["exec", "--no-TTY", "postgres", "sh", "-c", PSQL, "sh", LATE_JOB])
          const lateMetric = (): number =>
            Number(
              stack.sql(
                "select coalesce(max(value), 0) from signoz_metrics.samples_v4 where metric_name = 'portfolio.queue.ready_oldest'"
              )
            )
          // The limits of production: collection every 30 s, export every 60 s and 30 s for the
          // collector; then eval_delay of 2 min, evaluation every minute and group_wait of 1 min.
          const metricDeadlineMs = 30_000 + 60_000 + 30_000
          const emailDeadlineMs = 2 * 60_000 + 60_000 + 60_000
          await waitFor(
            () => lateMetric() > 300 || undefined,
            metricDeadlineMs,
            "the late job metric in ClickHouse"
          )
          await waitFor(
            () =>
              stack
                .mails()
                .some(({ subject }) => subject.endsWith("[warning] queue-error-delay")) ||
              undefined,
            emailDeadlineMs,
            "the e-mail about the late job"
          )
        }
      })
    }
  })
})
