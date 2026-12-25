// External heartbeat job (Spec 004, 10.1, DP-04/D-037 and T18). The provider URL is a secret:
// it is read only from HEARTBEAT_URL and is never written to logs, errors or process arguments.
// The ping is sent only while the configured conditions hold (the database port is reachable).
import net from "node:net"

const LOOPBACK = new Set(["127.0.0.1", "::1", "[::1]", "localhost"])

export const loadHeartbeatConfig = (env) => {
  const provider = (env.HEARTBEAT_PROVIDER ?? "healthchecks").trim()
  if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(provider)) {
    throw new Error("HEARTBEAT_PROVIDER must be a lowercase provider identifier")
  }
  const rawUrl = env.HEARTBEAT_URL
  if (!rawUrl || rawUrl.trim() === "") throw new Error("HEARTBEAT_URL is required")
  if (/[\s\r\n]/.test(rawUrl)) throw new Error("HEARTBEAT_URL is invalid")
  let url
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error("HEARTBEAT_URL is invalid")
  }
  if (url.username || url.password || url.hash) throw new Error("HEARTBEAT_URL is invalid")
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("HEARTBEAT_URL must use HTTP(S)")
  }
  if (url.protocol === "http:" && !LOOPBACK.has(url.hostname)) {
    throw new Error("HEARTBEAT_URL must use HTTPS unless it targets loopback")
  }
  const intervalText = env.HEARTBEAT_INTERVAL_SECONDS ?? "300"
  if (!/^[0-9]+$/.test(intervalText) || Number(intervalText) < 60 || Number(intervalText) > 3600) {
    throw new Error("HEARTBEAT_INTERVAL_SECONDS must be an integer from 60 to 3600")
  }
  const rawDatabase = env.DATABASE_URL
  if (!rawDatabase) throw new Error("DATABASE_URL is required")
  let database
  try {
    database = new URL(rawDatabase)
  } catch {
    throw new Error("DATABASE_URL is invalid")
  }
  if (!["postgres:", "postgresql:"].includes(database.protocol) || !database.hostname) {
    throw new Error("DATABASE_URL is invalid")
  }
  const port = Number(database.port || "5432")
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("DATABASE_URL is invalid")
  }
  return {
    provider,
    url: rawUrl.trim(),
    intervalSeconds: Number(intervalText),
    databaseHost: database.hostname,
    databasePort: port,
  }
}

export const canReachDatabase = ({ host, port, timeoutMs = 3000 }) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port })
    let settled = false
    const finish = (reachable) => {
      if (settled) return
      settled = true
      socket.off("connect", onConnect)
      socket.off("error", onError)
      socket.off("timeout", onTimeout)
      socket.setTimeout(0)
      socket.destroy()
      resolve(reachable)
    }
    const onConnect = () => finish(true)
    const onError = () => finish(false)
    const onTimeout = () => finish(false)
    socket.once("connect", onConnect)
    socket.once("error", onError)
    socket.once("timeout", onTimeout)
    socket.setTimeout(timeoutMs)
  })

export const sendHeartbeat = async (config, { fetchImpl = fetch, timeoutMs = 10000 } = {}) => {
  try {
    const response = await fetchImpl(config.url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "user-agent": "portfolio-heartbeat/1" },
    })
    await response.body?.cancel().catch(() => undefined)
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`heartbeat rejected (status ${response.status})`)
    }
    return true
  } catch (error) {
    if (error instanceof Error && /^heartbeat rejected/.test(error.message)) throw error
    throw new Error("heartbeat request failed", { cause: error })
  }
}

const main = async () => {
  let config
  try {
    config = loadHeartbeatConfig(process.env)
  } catch (error) {
    process.stderr.write(
      `heartbeat: ${error instanceof Error ? error.message : "invalid configuration"}\n`
    )
    process.exitCode = 1
    return
  }
  const reachable = await canReachDatabase({
    host: config.databaseHost,
    port: config.databasePort,
  })
  if (!reachable) {
    process.stdout.write("heartbeat skipped: database unreachable\n")
    return
  }
  try {
    await sendHeartbeat(config)
    process.stdout.write(`heartbeat ping sent: provider=${config.provider}\n`)
  } catch (error) {
    process.stderr.write(
      `heartbeat: ${error instanceof Error ? error.message : "delivery failed"}\n`
    )
    process.exitCode = 1
  }
}

import { fileURLToPath } from "node:url"
if (fileURLToPath(import.meta.url) === process.argv[1]) await main()
