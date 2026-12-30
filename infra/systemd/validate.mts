// Static inventory for the versioned systemd units (Spec 004, 3.1, 8.1, T02/T07/T44). Real
// enablement, ordering and two-reboot evidence belong to the T44 clean-VM heavy drill; this
// module keeps the committed files and their cross-unit contract honest in PR CI.

import { FIREWALL_GATE } from "../compose/validate.mts"

export type UnitFile = Record<string, string>

const parseSections = (source: string): Record<string, string[]> => {
  const sections: Record<string, string[]> = {}
  let current = ""
  for (const raw of source.split("\n")) {
    const line = raw.trim()
    if (!line || line.startsWith("#") || line.startsWith(";")) continue
    if (/^\[[^\]]+\]$/.test(line)) {
      current = line
      sections[current] = sections[current] ?? []
      continue
    }
    if (!current) continue
    ;(sections[current] ??= []).push(line)
  }
  return sections
}

const values = (source: string, section: string, key: string): string[] => {
  const lines = parseSections(source)[section] ?? []
  return lines
    .filter((line) => line.startsWith(`${key}=`))
    .map((line) => line.slice(key.length + 1).trim())
}

const hasToken = (value: string | undefined, token: string): boolean =>
  value !== undefined && value.split(/\s+/).includes(token)

const hasAllTokens = (valuesList: readonly string[], tokens: readonly string[]): boolean =>
  tokens.every((token) => valuesList.some((value) => hasToken(value, token)))

const TIMERS: Array<{
  timer: string
  service: string
  job: string
  calendar: string
}> = [
  {
    timer: "portfolio-backup.timer",
    service: "portfolio-backup.service",
    job: "backup",
    calendar: "*-*-* 03:00:00 UTC",
  },
  {
    timer: "portfolio-erasure-export.timer",
    service: "portfolio-erasure-export.service",
    job: "erasure-export",
    calendar: "*-*-* *:00/15:00 UTC",
  },
  {
    timer: "portfolio-backup-verify.timer",
    service: "portfolio-backup-verify.service",
    job: "backup-verify",
    calendar: "*-*-* 04:30:00 UTC",
  },
  {
    timer: "portfolio-local-retention.timer",
    service: "portfolio-local-retention.service",
    job: "local-retention",
    calendar: "*-*-* 04:00:00 UTC",
  },
  {
    timer: "portfolio-heartbeat.timer",
    service: "portfolio-heartbeat.service",
    job: "heartbeat",
    calendar: "*-*-* *:00/5:00 UTC",
  },
]

// Services started by each unit; the unit tests compare them with the Compose file.
export const PRODUCT_SERVICES = [
  "postgres",
  "api-a",
  "api-b",
  "worker",
  "web-a",
  "web-b",
  "rum-a",
  "rum-b",
]
export const TELEMETRY_SERVICES = [
  "signoz-keeper",
  "signoz-metadata-db",
  "signoz-clickhouse",
  "signoz-schema-migrator",
  "signoz-retention",
  "signoz-ui",
  "signoz-otel-collector",
  "signoz-alert-rules",
]

// Jobs whose outcome feeds the alerts and the heartbeat.
const RECORDED_JOBS = new Set(["backup", "backup-verify", "erasure-export"])
const EVALUATOR_SCRIPT = "/opt/portfolio/infra/alerting/evaluator.py"
// Refuses to start the product on a volume without the existing database.
const VOLUME_CHECK = "/bin/sh /opt/portfolio/infra/compose/postgres-volume.sh"
const VOLUME_RELOAD = `${VOLUME_CHECK} reload `
// Refuses to start an image that is absent or has test content.
const IMAGES_CHECK = "/bin/sh /opt/portfolio/infra/compose/release-images.sh"
const EVALUATOR = `/usr/bin/python3 ${EVALUATOR_SCRIPT}`

export const REQUIRED_UNITS = [
  "portfolio.service",
  "portfolio-telemetry.service",
  "portfolio-alerting.service",
  "portfolio-alerting.timer",
  "portfolio-firewall.service",
  "nginx.service.d/portfolio.conf",
  "portfolio-nginx-error-sanitizer.service",
  "portfolio-signoz-ui-forwarder.service",
  ...TIMERS.flatMap(({ timer, service }) => [timer, service]),
]

export const systemdInventoryErrors = (files: Record<string, string>): string[] => {
  const errors: string[] = []
  const add = (message: string) => errors.push(message)
  for (const name of REQUIRED_UNITS) {
    if (typeof files[name] !== "string") add(`missing versioned unit ${name}`)
  }
  for (const name of Object.keys(files)) {
    if (!REQUIRED_UNITS.includes(name)) add(`unexpected systemd file ${name}`)
  }

  const stack = files["portfolio.service"]
  if (stack) {
    if (!values(stack, "[Service]", "Type").includes("oneshot")) {
      add("portfolio.service must be a oneshot")
    }
    if (!values(stack, "[Service]", "RemainAfterExit").includes("yes")) {
      add("portfolio.service must remain active after starting the stack")
    }
    const execStart = values(stack, "[Service]", "ExecStart").join("\n")
    if (!/compose[\s\S]*compose\.production\.yml/.test(execStart)) {
      add("portfolio.service must invoke the production Compose stack")
    }
    for (const token of ["up", "-d", "--remove-orphans", "--wait"]) {
      if (!execStart.split(/\s+/).includes(token)) {
        add(`portfolio.service must wait for stack readiness (${token})`)
      }
    }
    // The images are checked on the same Compose command that starts them.
    const imagesCheck = `${IMAGES_CHECK} ${execStart.split(" up ")[0]} -- ${PRODUCT_SERVICES.join(" ")}`
    for (const command of ["ExecStart", "ExecReload"]) {
      const lines = values(stack, "[Service]", command)
      const checks =
        command === "ExecStart" ? values(stack, "[Service]", "ExecStartPre") : lines.splice(0, 1)
      if (checks[0] !== imagesCheck) {
        add(
          `portfolio.service ${command} must check the images of the product first, on its own Compose command`
        )
      }
      const line = lines.join(" ")
      const compose = command === "ExecStart" ? line : line.slice(VOLUME_RELOAD.length)
      if (!compose.startsWith(`${execStart.split(" up ")[0]} up -d --pull never `)) {
        add(`portfolio.service ${command} must not download images`)
      }
      if (command === "ExecStart") {
        if (checks.slice(1).join(" ") !== VOLUME_CHECK) {
          add(`portfolio.service ${command} must check the PostgreSQL volume before the stack`)
        }
        if (values(stack, "[Service]", "ExecStartPost").join(" ") !== `${VOLUME_CHECK} after`) {
          add(`portfolio.service ${command} must check the PostgreSQL volume again after`)
        }
      } else if (!line.startsWith(VOLUME_RELOAD)) {
        add(`portfolio.service ${command} must check the PostgreSQL volume before the stack`)
      }
      if (line.split(" --wait ")[1] !== PRODUCT_SERVICES.join(" ")) {
        add(`portfolio.service ${command} must start exactly the product services`)
      }
    }
    for (const key of ["Requires", "Requisite", "BindsTo", "After"]) {
      if (hasAllTokens(values(stack, "[Unit]", key), ["portfolio-telemetry.service"])) {
        add(`portfolio.service must not depend on the telemetry (${key})`)
      }
    }
    if (!hasAllTokens(values(stack, "[Unit]", "Wants"), ["portfolio-telemetry.service"])) {
      add("portfolio.service must want portfolio-telemetry.service, without waiting for it")
    }
    const requires = values(stack, "[Unit]", "Requires")
    for (const dependency of [
      "docker.service",
      "portfolio-firewall.service",
      "systemd-tmpfiles-setup.service",
    ]) {
      if (!hasAllTokens(requires, [dependency])) {
        add(`portfolio.service Requires must include ${dependency}`)
      }
    }
    const after = values(stack, "[Unit]", "After")
    for (const dependency of [
      "network-online.target",
      "docker.service",
      "portfolio-firewall.service",
      "systemd-tmpfiles-setup.service",
    ]) {
      if (!hasAllTokens(after, [dependency])) {
        add(`portfolio.service After must include ${dependency}`)
      }
    }
    if (!values(stack, "[Install]", "WantedBy").includes("multi-user.target")) {
      add("portfolio.service must be enabled at boot (WantedBy=multi-user.target)")
    }
    if (!values(stack, "[Service]", "ExecStop").join(" ").includes(" down")) {
      add("portfolio.service must stop the stack on stop")
    }
    if (
      !values(stack, "[Service]", "EnvironmentFile").some((path) => path.includes("portfolio.env"))
    ) {
      add("portfolio.service must load the host environment file")
    }
  }

  for (const [name, unit] of Object.entries(files)) {
    if (values(unit, "[Unit]", "ConditionPathExists").length > 0) {
      add(`${name} must not use ConditionPathExists (a skipped unit does not fail Requires)`)
    }
  }

  const firewall = files["portfolio-firewall.service"]
  if (firewall) {
    // Networked containers mount this file, so they cannot start before or without the ruleset.
    if (
      !values(firewall, "[Service]", "RuntimeDirectory").includes("portfolio-firewall") ||
      !values(firewall, "[Service]", "ExecStartPost").join().endsWith(` ${FIREWALL_GATE.source}`)
    ) {
      add("firewall unit must create the container gate only after loading the ruleset")
    }
    if (!values(firewall, "[Service]", "ExecReload").join().includes("nft -f ")) {
      add("firewall unit must support reload, which keeps the stack running")
    }
    if (!values(firewall, "[Service]", "RemainAfterExit").includes("yes")) {
      add(
        "portfolio-firewall.service must set RemainAfterExit=yes so ExecStop does not remove the table"
      )
    }
    if (!values(firewall, "[Unit]", "DefaultDependencies").includes("no")) {
      add("portfolio-firewall.service must not wait for default boot dependencies")
    }
    // tmpfiles empties /tmp at boot, and systemd prepares the private /dev of the unit there.
    if (
      !hasAllTokens(values(firewall, "[Unit]", "After"), ["systemd-tmpfiles-setup.service"]) &&
      values(firewall, "[Service]", "PrivateDevices").includes("yes")
    ) {
      add("portfolio-firewall.service must start after systemd-tmpfiles-setup.service")
    }
    if (
      !hasAllTokens(values(firewall, "[Unit]", "Before"), [
        "docker.service",
        "portfolio.service",
        "nginx.service",
      ])
    ) {
      add("firewall must load before docker.service, portfolio.service and nginx.service")
    }
    if (
      !values(firewall, "[Unit]", "AssertPathExists").includes(
        "/etc/portfolio/firewall/portfolio.nft"
      )
    ) {
      add("firewall unit must AssertPathExists=/etc/portfolio/firewall/portfolio.nft")
    }
    const exec = values(firewall, "[Service]", "ExecStart").join(" ")
    if (!exec.includes("nft -f /etc/portfolio/firewall/portfolio.nft")) {
      add("firewall unit must load the versioned nftables ruleset")
    }
    if (
      !values(firewall, "[Service]", "CapabilityBoundingSet").join(" ").includes("CAP_NET_ADMIN")
    ) {
      add("firewall unit needs CAP_NET_ADMIN only")
    }
    if (!values(firewall, "[Install]", "WantedBy").includes("multi-user.target")) {
      add("firewall unit must be enabled at boot")
    }
  }

  const telemetry = files["portfolio-telemetry.service"]
  if (telemetry) {
    const start = values(telemetry, "[Service]", "ExecStart").join(" ")
    if (start.split(" --wait ")[1] !== TELEMETRY_SERVICES.join(" ")) {
      add("portfolio-telemetry.service must start exactly the SigNoz services")
    }
    if (!hasAllTokens(values(telemetry, "[Unit]", "After"), ["portfolio.service"])) {
      add("portfolio-telemetry.service must start after the product")
    }
    if (!values(telemetry, "[Unit]", "PartOf").includes("portfolio.service")) {
      add("portfolio-telemetry.service must stop with the product stack")
    }
    if (/signoz-ui-forwarder/.test(values(telemetry, "[Service]", "ExecStop").join())) {
      add("portfolio-telemetry.service must leave the forwarder container to its own unit")
    }
    if (
      !hasAllTokens(values(telemetry, "[Unit]", "Wants"), ["portfolio-signoz-ui-forwarder.service"])
    ) {
      add("portfolio-telemetry.service must start the SigNoz UI forwarder again")
    }
    // The schema migrator gives up after 480 s, and its failure must be reported by this unit.
    if (!(Number(values(telemetry, "[Service]", "TimeoutStartSec")[0]) > 480)) {
      add("portfolio-telemetry.service must outlast the schema migrator limit")
    }
  }

  const alerting = files["portfolio-alerting.service"]
  if (alerting) {
    if (values(alerting, "[Service]", "ExecStart").join() !== `${EVALUATOR} evaluate`) {
      add("portfolio-alerting.service must run the versioned evaluator")
    }
    const observe = values(alerting, "[Service]", "ExecStartPre").join()
    if (!observe.endsWith(` ${EVALUATOR_SCRIPT} observe`)) {
      add("portfolio-alerting.service must observe the host before the evaluation")
    }
    // The delivery process talks to the network, and the observation runs as root: each one only
    // receives what it reads.
    if (!observe.startsWith("-+/usr/bin/env -i ")) {
      add("portfolio-alerting.service must observe the host without the SMTP credentials")
    }
    if (values(alerting, "[Service]", "EnvironmentFile").join() !== "-/etc/portfolio/alerts.env") {
      add("portfolio-alerting.service must load only alerts.env")
    }
    if (!values(alerting, "[Service]", "RuntimeDirectoryPreserve").includes("yes")) {
      add("portfolio-alerting.service must keep the state in memory while the disk is full")
    }
    if (!values(alerting, "[Service]", "DynamicUser").includes("yes")) {
      add("portfolio-alerting.service must evaluate and send e-mails without root")
    }
    for (const key of ["Requires", "Requisite", "BindsTo", "PartOf"]) {
      const required = values(alerting, "[Unit]", key).join(" ")
      if (/docker|portfolio/.test(required)) {
        add(`portfolio-alerting.service must run without Docker or the stack (${key})`)
      }
    }
    if (
      !values(alerting, "[Service]", "ExecStartPost")
        .join()
        .endsWith("/run/portfolio/evidence/evaluator.ok")
    ) {
      add("portfolio-alerting.service must prove its runs to the external heartbeat")
    }
    if (!(Number(values(alerting, "[Service]", "TimeoutStartSec")[0]) >= 600)) {
      add("portfolio-alerting.service must outlast a slow SMTP dialogue")
    }
  }
  const alertingTimer = files["portfolio-alerting.timer"]
  if (alertingTimer) {
    if (!values(alertingTimer, "[Timer]", "OnCalendar").includes("*-*-* *:*:00 UTC")) {
      add("portfolio-alerting.timer must run every minute")
    }
    if (!values(alertingTimer, "[Install]", "WantedBy").includes("timers.target")) {
      add("portfolio-alerting.timer must be enabled at boot")
    }
  }

  const nginxDropIn = files["nginx.service.d/portfolio.conf"]
  if (nginxDropIn) {
    const unitDirectives = parseSections(nginxDropIn)["[Unit]"] ?? []
    for (const directive of unitDirectives) {
      const tokens = (directive.split("=")[1] ?? "").split(/\s+/)
      if (tokens.includes("portfolio.service")) {
        add("nginx drop-in must not order against or want portfolio.service")
      }
    }
  }

  const sanitizer = files["portfolio-nginx-error-sanitizer.service"]
  if (sanitizer) {
    if (!hasAllTokens(values(sanitizer, "[Unit]", "Before"), ["nginx.service"])) {
      add("error_log sanitizer must start before nginx.service")
    }
    const exec = values(sanitizer, "[Service]", "ExecStart").join(" ")
    for (const option of [
      "sanitizer.py",
      "--socket /run/portfolio/log/nginx-error.sock",
      "--output /var/log/portfolio/nginx-error.log",
      "--max-bytes 10485760",
      "--keep 5",
    ]) {
      if (!exec.includes(option)) add(`error_log sanitizer ExecStart missing ${option}`)
    }
    if (!values(sanitizer, "[Service]", "User").includes("www-data")) {
      add("error_log sanitizer must run as www-data (matching Nginx workers)")
    }
    if (!values(sanitizer, "[Service]", "Restart").includes("on-failure")) {
      add("error_log sanitizer must restart on failure")
    }
    if (!values(sanitizer, "[Install]", "WantedBy").includes("multi-user.target")) {
      add("error_log sanitizer must start at boot")
    }
  }

  const forwarder = files["portfolio-signoz-ui-forwarder.service"]
  if (forwarder) {
    if (!hasAllTokens(values(forwarder, "[Unit]", "Requires"), ["portfolio.service"])) {
      add("SigNoz UI forwarder must require the stack")
    }
    if (!hasAllTokens(values(forwarder, "[Unit]", "PartOf"), ["portfolio-telemetry.service"])) {
      add("SigNoz UI forwarder must stop and restart with portfolio-telemetry.service")
    }
    if (!values(forwarder, "[Service]", "ExecStart").join(" ").includes("signoz-ui-forwarder")) {
      add("SigNoz UI forwarder unit must start the forwarder service")
    }
    if (!values(forwarder, "[Install]", "WantedBy").includes("multi-user.target")) {
      add("SigNoz UI forwarder must start at boot")
    }
  }

  const DISABLED_TIMERS = new Set<string>()
  for (const { timer, service, job, calendar } of TIMERS) {
    const timerUnit = files[timer]
    const serviceUnit = files[service]
    if (timerUnit) {
      const calendars = values(timerUnit, "[Timer]", "OnCalendar")
      if (!calendars.some((value) => value === calendar)) {
        add(`${timer} must schedule ${calendar} (got ${calendars.join(", ") || "none"})`)
      }
      if (!values(timerUnit, "[Timer]", "Persistent").includes("true")) {
        add(`${timer} must be persistent across reboots`)
      }
      if (!values(timerUnit, "[Timer]", "Unit").includes(service)) {
        add(`${timer} must activate ${service}`)
      }
      if (
        [
          ...values(timerUnit, "[Unit]", "Requires"),
          ...values(timerUnit, "[Unit]", "Wants"),
          ...values(timerUnit, "[Unit]", "BindsTo"),
        ].some((value) => hasToken(value, "portfolio.service"))
      ) {
        add(`${timer} must not Requires=portfolio.service; stop/start would leave it inactive`)
      }
      if (timer === "portfolio-backup.timer") {
        const description = values(timerUnit, "[Unit]", "Description").join(" ")
        if (!/\bexternal\b.*R2/i.test(description) || /\blocal\b/i.test(description)) {
          add("portfolio-backup.timer must describe the daily external R2 backup")
        }
      }
      if (DISABLED_TIMERS.has(timer)) {
        const install = values(timerUnit, "[Install]", "WantedBy").concat(
          values(timerUnit, "[Install]", "RequiredBy")
        )
        if (install.includes("timers.target") || parseSections(timerUnit)["[Install]"]) {
          add(
            `${timer} is disabled until its CLI ships and must not be enabled (WantedBy=timers.target)`
          )
        }
        if (!/P3q|P3r|P3s|disabled/i.test(timerUnit)) {
          add(`${timer} must document why it is disabled`)
        }
      } else if (!values(timerUnit, "[Install]", "WantedBy").includes("timers.target")) {
        add(`${timer} must be enabled at boot (WantedBy=timers.target)`)
      }
    }
    if (serviceUnit) {
      if (!values(serviceUnit, "[Service]", "Type").includes("oneshot")) {
        add(`${service} must be a one-shot systemd service`)
      }
      if (!values(serviceUnit, "[Service]", "Type").includes("oneshot")) return errors
      const exec = values(serviceUnit, "[Service]", "ExecStart").join("\n")
      const parts = exec.split(/\s+/)
      for (const token of ["--profile", "jobs", "run", "--rm", "--no-deps", job]) {
        if (!parts.includes(token))
          add(`${service} must run the one-shot container ${job} (${token})`)
      }
      if (/\bnode\b/.test(exec)) add(`${service} must not run Node directly on the host`)
      const recorder = `${EVALUATOR} run ${job} -- /usr/bin/docker `
      if (RECORDED_JOBS.has(job) && !exec.startsWith(recorder)) {
        add(`${service} must record its outcome as evidence for the alerts`)
      }
      if (
        [
          ...values(serviceUnit, "[Unit]", "Requires"),
          ...values(serviceUnit, "[Unit]", "Wants"),
          ...values(serviceUnit, "[Unit]", "BindsTo"),
        ].some((value) => hasToken(value, "portfolio.service"))
      ) {
        add(
          `${service} must not Requires/Wants/BindsTo portfolio.service; it would start the stack`
        )
      }
      if (!hasAllTokens(values(serviceUnit, "[Unit]", "Requisite"), ["portfolio.service"])) {
        add(
          `${service} must Requisite=portfolio.service so it fails closed when the stack is stopped`
        )
      }
      if (!hasAllTokens(values(serviceUnit, "[Unit]", "After"), ["portfolio.service"])) {
        add(`${service} must run after portfolio.service`)
      }
      if (
        service === "portfolio-local-retention.service" &&
        !hasAllTokens(values(serviceUnit, "[Unit]", "After"), ["portfolio-backup.service"])
      ) {
        add(`${service} must run after portfolio-backup.service when both timers fire on boot`)
      }
      if (service === "portfolio-local-retention.service") {
        const restart = values(serviceUnit, "[Service]", "Restart")
        const restartSec = values(serviceUnit, "[Service]", "RestartSec")
        if (!restart.includes("on-failure")) {
          add(`${service} must set Restart=on-failure to retry after a lock collision`)
        }
        if (restartSec.length === 0 || restartSec.includes("0") || restartSec.includes("0s")) {
          add(`${service} must set a positive RestartSec retry delay`)
        }
      }
      if (service === "portfolio-backup.service") {
        const description = values(serviceUnit, "[Unit]", "Description").join(" ")
        if (!/\bexternal\b/i.test(description) || /\blocal\b/i.test(description)) {
          add(`${service} must describe the external R2 backup`)
        }
        const restart = values(serviceUnit, "[Service]", "Restart")
        const restartSec = values(serviceUnit, "[Service]", "RestartSec")
        if (!restart.includes("on-failure")) {
          add(`${service} must set Restart=on-failure to retry a failed daily backup`)
        }
        if (restartSec.length === 0 || restartSec.includes("0") || restartSec.includes("0s")) {
          add(`${service} must set a positive RestartSec retry delay`)
        }
      }
      if (
        !values(serviceUnit, "[Service]", "EnvironmentFile").some((path) =>
          path.includes("portfolio.env")
        )
      ) {
        add(`${service} must load the host environment file`)
      }
    }
  }
  for (const [name, unit] of Object.entries(files)) {
    // A retry would send one e-mail per attempt; the evaluator reports each failure window once.
    if (values(unit, "[Unit]", "OnFailure").length > 0) {
      add(`${name} must leave the alerts to the evaluator (OnFailure)`)
    }
  }
  for (const [name, unit] of Object.entries(files)) {
    if (unit.includes("/usr/bin/docker") && !unit.includes("/etc/portfolio/signoz.env")) {
      add(`${name} must load /etc/portfolio/signoz.env for Compose interpolation`)
    }
  }
  return errors
}
