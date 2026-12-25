import { spawnSync } from "node:child_process"
import { subscribe } from "node:diagnostics_channel"

import pg from "pg"
import { beforeEach, inject } from "vitest"

import { STAGE_CHANNEL, type StageEvent } from "../trace.ts"
import { DEFAULT_PG_TOOLS_IMAGE } from "./pg-tools.ts"

const events: StageEvent[] = []
subscribe(STAGE_CHANNEL, (message) => events.push(message as StageEvent))

const describeStages = (): string[] => {
  const now = Date.now()
  return events
    .filter(({ event }) => event === "start")
    .map(({ id, stage, at }) => {
      const end = events.find((event) => event.id === id && event.event !== "start")
      return end === undefined
        ? `${stage}: STILL RUNNING after ${now - at} ms`
        : `${stage}: ${end.event} in ${end.at - at} ms`
    })
}

// What the server and Docker were doing: a stage that waits for a lock, for the client or for a
// container that never started looks the same from this side.
const describeServer = async (): Promise<string[]> => {
  const client = new pg.Client({
    connectionString: inject("adminDatabaseUrl"),
    connectionTimeoutMillis: 5_000,
    query_timeout: 5_000,
  })
  client.on("error", () => undefined)
  try {
    await client.connect()
    const { rows } = await client.query<{ line: string }>(
      `select concat_ws(' ', 'backend', pid, application_name, state, wait_event_type, wait_event,
                        'blocked_by=' || pg_blocking_pids(pid)::text,
                        'since=' || extract(epoch from clock_timestamp() - query_start)::int || 's') as line
         from pg_stat_activity
        where backend_type = 'client backend' and pid <> pg_backend_pid() and state <> 'idle'`
    )
    return rows.map(({ line }) => line)
  } catch {
    return ["the test database did not answer"]
  } finally {
    await client.end().catch(() => undefined)
  }
}

const describeContainers = (): string[] => {
  const context = process.env.PORTFOLIO_DOCKER_CONTEXT
  if (context === undefined) return []
  const image = process.env.PORTFOLIO_BACKUP_POSTGRES_IMAGE ?? DEFAULT_PG_TOOLS_IMAGE
  const format = "container {{.CreatedAt}} {{.Status}}: {{.Command}}"
  const { stdout, error } = spawnSync(
    "docker",
    ["--context", context, "ps", "-a", "--filter", `ancestor=${image}`, "--format", format],
    { encoding: "utf8", timeout: 5_000 }
  )
  return error ? ["docker did not answer"] : stdout.trim().split("\n").filter(Boolean)
}

beforeEach((context) => {
  events.length = 0
  context.onTestFailed(async () => {
    if (events.length === 0) return
    const waiting = events.length % 2 === 1
    const lines = [
      ...describeStages(),
      ...(waiting ? [...(await describeServer()), ...describeContainers()] : []),
    ]
    process.stderr.write(
      `stages of the failed test:\n${lines.map((line) => `  ${line}\n`).join("")}`
    )
  })
  if (process.env.PORTFOLIO_TRACE_STAGES === "1") {
    context.onTestFinished(() => {
      const lines = describeStages().map((line) => `  ${line}\n`)
      if (lines.length > 0) process.stderr.write(`stages:\n${lines.join("")}`)
    })
  }
})
