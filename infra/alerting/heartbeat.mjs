// External heartbeat job (Spec 004, 10.1, DP-04/D-037 and T18). The provider alerts when the ping
// stops, so it is sent only while the evidence shows a healthy product and a working evaluator. The
// job reads evidence files instead of the database: it reaches the internet and holds no credential.
// The provider URL is a secret and never enters logs, errors or process arguments.
import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"

const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"])
const OBSERVATION_MAX_AGE_MS = 3 * 60_000
// The evaluator runs every minute and has up to 10 minutes to deliver an e-mail.
const EVALUATOR_MAX_AGE_MS = 15 * 60_000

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

const isFresh = (instantMs, maxAgeMs, now) =>
  now - instantMs <= maxAgeMs && instantMs - now <= 60_000

// Missing, unreadable or malformed evidence counts as a problem.
const holds = (check) => {
  try {
    return check() === true
  } catch {
    return false
  }
}

// The observation lives in memory, so a full disk does not make it stale; the job outcomes persist.
const problems = (observation, evidence, now) => {
  const read = (directory, name) => JSON.parse(readFileSync(join(directory, name), "utf8"))
  const host = () => read(observation, "host.json")
  const checks = {
    "alert evaluator is not running": () =>
      isFresh(statSync(join(observation, "evaluator.ok")).mtimeMs, EVALUATOR_MAX_AGE_MS, now),
    "host state is stale": () => isFresh(host().observed_at * 1000, OBSERVATION_MAX_AGE_MS, now),
    // The container healthcheck runs SELECT 1 with a deadline.
    "database does not answer": () => isHealthy(host().containers, ["postgres"]),
    "API is not ready": () => isHealthy(host().containers, ["api-a", "api-b"]),
    "backup is overdue": () => now <= read(evidence, "backup.json").valid_until * 1000,
  }
  return Object.keys(checks).filter((name) => !holds(checks[name]))
}

const isHealthy = (containers, services) =>
  containers.some(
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
  const found = problems(process.argv[2], process.argv[3], Date.now())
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
