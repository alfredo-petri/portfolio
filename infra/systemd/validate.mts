// Static inventory for the versioned systemd units (Spec 004, 3.1, 8.1, T02/T07/T44). Real
// enablement, ordering and two-reboot evidence belong to the T44 clean-VM heavy drill; this
// module keeps the committed files and their cross-unit contract honest in PR CI.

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

export const REQUIRED_UNITS = [
  "portfolio.service",
  "portfolio-firewall.service",
  "nginx.service.d/portfolio.conf",
  "docker.service.d/portfolio.conf",
  "portfolio-nginx-error-sanitizer.service",
  "portfolio-signoz-ui-forwarder.service",
  "portfolio-alert@.service",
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
    if (!values(firewall, "[Service]", "RemainAfterExit").includes("yes")) {
      add(
        "portfolio-firewall.service must set RemainAfterExit=yes so ExecStop does not remove the table"
      )
    }
    if (!values(firewall, "[Unit]", "DefaultDependencies").includes("no")) {
      add("portfolio-firewall.service must not wait for default boot dependencies")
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

  const dockerDropIn = files["docker.service.d/portfolio.conf"]
  if (dockerDropIn) {
    if (!hasAllTokens(values(dockerDropIn, "[Unit]", "Requires"), ["portfolio-firewall.service"])) {
      add(
        "docker drop-in must Require=portfolio-firewall.service so a firewall failure stops Docker"
      )
    }
    if (!hasAllTokens(values(dockerDropIn, "[Unit]", "After"), ["portfolio-firewall.service"])) {
      add("docker drop-in must start After=portfolio-firewall.service")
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
  const alertTemplate = files["portfolio-alert@.service"]
  if (alertTemplate) {
    const exec = values(alertTemplate, "[Service]", "ExecStart").join(" ")
    for (const token of ["--profile", "jobs", "run", "--rm", "--no-deps", "alerts"]) {
      if (!exec.split(/\s+/).includes(token)) {
        add(`portfolio-alert@.service must run the alerts job (${token})`)
      }
    }
    if (!exec.includes("-e ALERTS_CODES=%i")) {
      add("portfolio-alert@.service must pass ALERTS_CODES=%i to the alerts job")
    }
    if (/\bnode\b/.test(exec)) add("portfolio-alert@.service must not run Node on the host")
    for (const envFile of ["portfolio.env", "signoz.env"]) {
      if (
        !values(alertTemplate, "[Service]", "EnvironmentFile").some((path) =>
          path.includes(envFile)
        )
      ) {
        add(`portfolio-alert@.service must load the host ${envFile} file`)
      }
    }
  }
  const onFailure = (unitName: string, expected: string) => {
    const unit = files[unitName]
    if (unit && !values(unit, "[Unit]", "OnFailure").includes(expected)) {
      add(`${unitName} must set OnFailure=${expected}`)
    }
  }
  onFailure("portfolio.service", "portfolio-alert@stack-degraded.service")
  onFailure("portfolio-backup.service", "portfolio-alert@backup-failed.service")
  onFailure("portfolio-backup-verify.service", "portfolio-alert@backup-failed.service")
  onFailure("portfolio-erasure-export.service", "portfolio-alert@erasure-coverage-delay.service")
  for (const [name, unit] of Object.entries(files)) {
    if (unit.includes("/usr/bin/docker") && !unit.includes("/etc/portfolio/signoz.env")) {
      add(`${name} must load /etc/portfolio/signoz.env for Compose interpolation`)
    }
  }
  return errors
}
