// External heartbeat job (Spec 004, 10.1, DP-04/D-037 and T18). The provider alerts when the ping
// stops, so it is sent only while the evidence shows a healthy product and a working evaluator. The
// job reads evidence files instead of the database: it reaches the internet and holds no credential.
// The provider URL is a secret and never enters logs, errors or process arguments.
import { join } from "node:path"

import { readHost, readJob, readMarker } from "./evidence.mjs"

const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"])
const OBSERVATION_MAX_AGE = 3 * 60
// The evaluator runs every minute and has up to 10 minutes to deliver an e-mail.
const EVALUATOR_MAX_AGE = 15 * 60

const loadConfig = (env) => {
  const provider = (env.HEARTBEAT_PROVIDER ?? "healthchecks").trim()
  if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(provider)) {
    throw new Error("HEARTBEAT_PROVIDER must be a lowercase provider identifier")
  }
  if (!env.HEARTBEAT_URL) throw new Error("HEARTBEAT_URL is required")
  if (/\s/.test(env.HEARTBEAT_URL) || !URL.canParse(env.HEARTBEAT_URL)) {
    throw new Error("HEARTBEAT_URL is invalid")
  }
  const url = new URL(env.HEARTBEAT_URL)
  if (url.username || url.password || url.hash) throw new Error("HEARTBEAT_URL is invalid")
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) {
    throw new Error("HEARTBEAT_URL must use HTTPS unless it targets loopback")
  }
  return { provider, url: env.HEARTBEAT_URL }
}

// The observation lives in memory, so a full disk does not make it stale; the job outcomes persist.
const problems = (observation, evidence, now) => {
  const found = []
  const read = (name, reader) => {
    try {
      return reader()
    } catch {
      found.push(`the evidence of ${name} is damaged`)
      return undefined
    }
  }
  const evaluated = read("the evaluator", () => readMarker(join(observation, "evaluator.ok"), now))
  const host = read("the host", () => readHost(join(observation, "host.json"), now))
  const jobs = Object.fromEntries(
    ["backup", "backup-verify", "erasure-export"].map((job) => [
      job,
      read(job, () => readJob(join(evidence, `${job}.json`), job, now)),
    ])
  )
  const checks = {
    "alert evaluator is not running": now - evaluated <= EVALUATOR_MAX_AGE,
    "host state is stale": now - host?.observed_at <= OBSERVATION_MAX_AGE,
    // The container healthcheck runs SELECT 1 with a deadline.
    "database does not answer": isHealthy(host?.containers, ["postgres"]),
    "API is not ready": isHealthy(host?.containers, ["api-a", "api-b"]),
    // Also before the first backup of a new host.
    "backup is overdue": now <= jobs.backup?.valid_until,
  }
  return [...found, ...Object.keys(checks).filter((name) => checks[name] !== true)]
}

const isHealthy = (containers, services) =>
  containers?.some(
    ({ service, status, health }) =>
      services.includes(service) && status === "running" && health === "healthy"
  )

const ping = async ({ url }) => {
  const response = await fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
    headers: { "user-agent": "portfolio-heartbeat/1" },
  }).catch(() => {
    throw new Error("request failed")
  })
  await response.body?.cancel()
  if (!response.ok) throw new Error(`rejected (status ${response.status})`)
}

try {
  const config = loadConfig(process.env)
  const found = problems(process.argv[2], process.argv[3], Date.now() / 1000)
  if (found.length > 0) {
    process.stdout.write(`heartbeat skipped: ${found.join("; ")}\n`)
  } else {
    await ping(config)
    process.stdout.write(`heartbeat ping sent: provider=${config.provider}\n`)
  }
} catch (error) {
  process.stderr.write(`heartbeat: ${error.message}\n`)
  process.exitCode = 1
}
