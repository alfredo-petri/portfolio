import { spawnSync } from "node:child_process"
import { subscribe } from "node:diagnostics_channel"

import pg from "pg"
import { afterAll, beforeAll, beforeEach, inject, type RunnerTask } from "vitest"

import { STAGE_CHANNEL, type StageEvent } from "../trace.ts"
import { DEFAULT_PG_TOOLS_IMAGE } from "./pg-tools.ts"

const TIMED_OUT = /timed out in \d+\s?ms/i

const events: StageEvent[] = []
let startedAt = Date.now()
subscribe(STAGE_CHANNEL, (message) => events.push(message as StageEvent))

const describeStages = (): string[] => {
  const now = Date.now()
  const lines = events
    .filter(({ event }) => event === "start")
    .map(({ id, stage, at }) => {
      const end = events.find((event) => event.id === id && event.event !== "start")
      return end === undefined
        ? `${stage}: STILL RUNNING after ${now - at} ms`
        : `${stage}: ${end.event} in ${end.at - at} ms`
    })
  // Most waits happen between stages: in a fixture, in a child process or in the test itself.
  const last = events.at(-1)
  const since = last === undefined ? startedAt : last.at
  return [
    ...lines,
    `${last === undefined ? "no stage ran; started" : `last stage event (${last.stage} ${last.event})`} ${now - since} ms ago`,
  ]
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
    return rows.length === 0 ? ["PostgreSQL: no active backend"] : rows.map(({ line }) => line)
  } catch {
    return ["PostgreSQL: the test database did not answer"]
  } finally {
    await client.end().catch(() => undefined)
  }
}

const describeContainers = (): string[] => {
  const context = process.env.PORTFOLIO_DOCKER_CONTEXT
  if (context === undefined) return ["Docker: no context was given"]
  const image = process.env.PORTFOLIO_BACKUP_POSTGRES_IMAGE ?? DEFAULT_PG_TOOLS_IMAGE
  const format = "container {{.CreatedAt}} {{.Status}}: {{.Command}}"
  const { stdout, error, status } = spawnSync(
    "docker",
    ["--context", context, "ps", "-a", "--filter", `ancestor=${image}`, "--format", format],
    { encoding: "utf8", timeout: 5_000 }
  )
  if (error || status !== 0) return ["Docker: it did not answer"]
  const lines = stdout.trim().split("\n").filter(Boolean)
  return lines.length === 0 ? ["Docker: no container of the PostgreSQL image"] : lines
}

const report = async (title: string, timedOut: boolean): Promise<void> => {
  // Taken first: asking the server and Docker also takes time.
  const stages = describeStages()
  const lines = timedOut
    ? [...stages, ...(await describeServer()), ...describeContainers()]
    : stages
  process.stderr.write(`${title}:\n${lines.map((line) => `  ${line}\n`).join("")}`)
}

const timedOutIn = (task: { result?: RunnerTask["result"] }): boolean =>
  task.result?.errors?.some(({ message }) => TIMED_OUT.test(message)) ?? false

beforeEach((context) => {
  events.length = 0
  startedAt = Date.now()
  context.onTestFailed(async ({ task }) => {
    const timedOut = timedOutIn(task)
    if (timedOut || events.length > 0) await report("stages of the failed test", timedOut)
  })
  if (process.env.PORTFOLIO_TRACE_STAGES === "1") {
    context.onTestFinished(() => {
      if (events.length > 0) void report("stages", false)
    })
  }
})

// A hook of a whole file or group has no test to report it.
beforeAll(() => {
  startedAt = Date.now()
})
afterAll(async ({}, suite) => {
  const groups: RunnerTask[] = [suite]
  for (const group of groups) {
    if (group.type === "suite") groups.push(...group.tasks)
    if (group.type === "suite" && timedOutIn(group)) {
      await report(`stages of the failed hook of ${group.name}`, true)
    }
  }
})
