// Alert email delivery job (Spec 004, 10.1, DP-04/D-036, T18). Configuration is validated before
// any network connection; a missing recipient is refused and no address is fixed in code.
import { sendMail } from "./smtp.mjs"
import { ALERT_RULE_BY_CODE } from "./rules.mjs"

const EMAIL =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/

const required = (env, name, message = `${name} is required`) => {
  const value = env[name]
  if (!value || value.trim() === "") throw new Error(message)
  return value.trim()
}

const email = (value, name) => {
  if (/[\r\n]/.test(value) || value.length > 254 || !EMAIL.test(value)) {
    throw new Error(`${name} must be a valid e-mail address`)
  }
  return value
}

export const loadAlertsConfig = (env) => {
  // Missing recipient is checked first: without a destination nothing may connect to SMTP.
  const recipient = email(
    required(env, "ALERTS_RECIPIENT", "ALERTS_RECIPIENT is required"),
    "ALERTS_RECIPIENT"
  )
  const host = required(env, "ALERTS_SMTP_HOST")
  if (/[\s\r\n]/.test(host)) throw new Error("ALERTS_SMTP_HOST must be a hostname")
  const portText = required(env, "ALERTS_SMTP_PORT")
  if (!/^[0-9]{1,5}$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) {
    throw new Error("ALERTS_SMTP_PORT must be an integer from 1 to 65535")
  }
  const tlsMode = (env.ALERTS_SMTP_TLS ?? "starttls").trim()
  if (!["none", "starttls", "tls"].includes(tlsMode)) {
    throw new Error("ALERTS_SMTP_TLS must be none, starttls or tls")
  }
  const from = email(required(env, "ALERTS_SMTP_FROM"), "ALERTS_SMTP_FROM")
  const username = env.ALERTS_SMTP_USERNAME?.trim() || ""
  const password = env.ALERTS_SMTP_PASSWORD ?? ""
  if ((username && !password) || (!username && password)) {
    throw new Error("ALERTS_SMTP_USERNAME and ALERTS_SMTP_PASSWORD must be provided together")
  }
  if (username && /[\r\n]/.test(username)) throw new Error("ALERTS_SMTP_USERNAME is invalid")
  if (password && /[\r\n]/.test(password)) throw new Error("ALERTS_SMTP_PASSWORD is invalid")
  const timeoutText = env.ALERTS_SMTP_TIMEOUT_MS ?? "10000"
  if (!/^[0-9]+$/.test(timeoutText) || Number(timeoutText) < 1000 || Number(timeoutText) > 60000) {
    throw new Error("ALERTS_SMTP_TIMEOUT_MS must be an integer from 1000 to 60000")
  }
  const prefix = env.ALERTS_SUBJECT_PREFIX?.trim() || "[portfolio]"
  if (prefix.length > 60 || /[\r\n]/.test(prefix)) {
    throw new Error("ALERTS_SUBJECT_PREFIX is invalid")
  }
  const rawCodes = env.ALERTS_CODES?.trim()
  if (!rawCodes) throw new Error("ALERTS_CODES is required")
  const codes = [...new Set(rawCodes.split(",").map((code) => code.trim()))]
  if (codes.length === 0 || codes.some((code) => !ALERT_RULE_BY_CODE.has(code))) {
    throw new Error("ALERTS_CODES contains an unknown alert code")
  }
  return {
    recipient,
    host,
    port: Number(portText),
    tls: tlsMode,
    from,
    username,
    password,
    timeoutMs: Number(timeoutText),
    prefix,
    codes,
    rules: codes.map((code) => ALERT_RULE_BY_CODE.get(code)),
  }
}

export const renderAlertMessage = (config, now = new Date()) => {
  const severities = [...new Set(config.rules.map((rule) => rule.severity))]
  const subject = `${config.prefix} ${severities.includes("critical") ? "[critical]" : "[warning]"} ${config.rules
    .map((rule) => rule.code)
    .join(",")}`
  const lines = [
    `From: ${config.from}`,
    `To: ${config.recipient}`,
    `Subject: ${subject}`,
    `Date: ${now.toUTCString()}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    "Portfolio alert notification",
    "",
  ]
  for (const rule of config.rules) {
    lines.push(`code: ${rule.code}`)
    lines.push(`severity: ${rule.severity}`)
    lines.push(`summary: ${rule.summary}`)
    lines.push(`condition: ${rule.condition}`)
    lines.push("")
  }
  lines.push(`generated_at: ${now.toISOString()}`)
  return lines.join("\r\n")
}

const main = async () => {
  let config
  try {
    config = loadAlertsConfig(process.env)
  } catch (error) {
    process.stderr.write(
      `alerts: ${error instanceof Error ? error.message : "invalid configuration"}\n`
    )
    process.exitCode = 1
    return
  }
  try {
    await sendMail(
      {
        host: config.host,
        port: config.port,
        tls: config.tls,
        username: config.username,
        password: config.password,
        timeoutMs: config.timeoutMs,
      },
      {
        from: config.from,
        to: config.recipient,
        message: renderAlertMessage(config),
      }
    )
    process.stdout.write(`alert delivered: codes=${config.codes.join(",")}\n`)
  } catch (error) {
    process.stderr.write(
      `alerts: delivery failed (${error instanceof Error ? error.message : "unknown error"})\n`
    )
    process.exitCode = 1
  }
}

import { fileURLToPath } from "node:url"
if (fileURLToPath(import.meta.url) === process.argv[1]) await main()
