// Validation contract for the production Compose stack (Spec 004, 3.1, 4.1, T01/T02/T07/T44).
// It runs on `docker compose config --format json` so interpolation, profiles and YAML anchors are
// resolved before the topology and hardening rules are checked.

type ComposeService = {
  image?: string
  ports?: unknown
  networks?: Record<string, unknown>
  network_mode?: string
  environment?: Record<string, string | null | undefined>
  volumes?: unknown
  healthcheck?: { test?: string[] | string }
  restart?: string
  user?: string
  read_only?: boolean
  cap_drop?: string[]
  security_opt?: string[]
  init?: boolean
  privileged?: boolean
  depends_on?: Record<string, unknown>
  profiles?: string[]
  stop_grace_period?: string
  logging?: { driver?: string; options?: Record<string, string> }
  tmpfs?: string[]
  build?: unknown
  [key: string]: unknown
}

type ComposeNetwork = {
  name?: string
  driver?: string
  internal?: boolean
  enable_ipv6?: boolean
  driver_opts?: Record<string, string>
  labels?: Record<string, string>
}

export type ComposeConfig = {
  services: Record<string, ComposeService>
  networks?: Record<string, ComposeNetwork>
  [key: string]: unknown
}

const DIGEST_IMAGE = /^[a-z0-9][a-z0-9._/:@+-]*@sha256:[0-9a-f]{64}$/
const CANONICAL_ORIGIN = "https://alfredopetri.dev.br"
const OTLP_ENDPOINT = "http://signoz-otel-collector:4318"

const INTERNAL_NETWORKS: Record<string, string> = {
  "net-api-pg": "api-postgres",
  "net-worker-pg": "worker-postgres",
  "net-migration-pg": "migration-postgres",
  "net-gateway-collector": "gateway-collector",
  "net-signoz": "signoz",
}

const EGRESS_NETWORKS: Record<string, string> = {
  "net-egress-api": "github-oauth",
  "net-egress-alerts": "smtp-relay",
  "net-egress-r2": "cloudflare-r2",
  "net-egress-heartbeat": "heartbeat",
}

const SERVICE_NETWORKS: Record<string, string[]> = {
  postgres: ["net-api-pg", "net-worker-pg", "net-migration-pg"],
  "api-a": ["net-api-pg", "net-egress-api"],
  "api-b": ["net-api-pg", "net-egress-api"],
  worker: ["net-worker-pg"],
  "web-a": [],
  "web-b": [],
  "rum-a": ["net-gateway-collector"],
  "rum-b": ["net-gateway-collector"],
  "signoz-otel-collector": ["net-api-pg", "net-worker-pg", "net-gateway-collector", "net-signoz"],
  "signoz-ui": ["net-signoz", "net-egress-alerts"],
  "signoz-alert-rules": ["net-signoz"],
  "signoz-ui-forwarder": ["net-signoz"],
  "signoz-keeper": ["net-signoz"],
  "signoz-schema-migrator": ["net-signoz"],
  "signoz-retention": ["net-signoz"],
  "signoz-metadata-db": ["net-signoz"],
  "signoz-clickhouse": ["net-signoz"],
  migration: ["net-migration-pg"],
  "local-retention": ["net-migration-pg"],
  backup: ["net-migration-pg", "net-egress-r2"],
  "erasure-export": ["net-migration-pg", "net-egress-r2"],
  "config-upload": ["net-egress-r2"],
  "backup-verify": ["net-migration-pg", "net-egress-r2"],
  heartbeat: ["net-egress-heartbeat"],
}

type Mount = { type: "bind" | "volume"; source: string; target: string; read_only?: boolean }

const bind = (source: string, target = source, read_only = true): Mount => ({
  type: "bind",
  source,
  target,
  read_only,
})
const volume = (source: string, target: string): Mount => ({ type: "volume", source, target })

// Exists only while the host firewall is loaded, so no networked container starts without it.
export const FIREWALL_GATE = bind("/run/portfolio-firewall/loaded", "/run/portfolio-firewall")

const BACKUPS = bind("/var/lib/portfolio/backups", undefined, false)
const ALERTING = bind("/opt/portfolio/infra/alerting", "/app/alerting")

// Every mount of each service, besides the firewall gate. Anything else is refused, which covers the
// Docker socket under any path and named volumes that point to the host.
const SERVICE_MOUNTS: Record<string, Mount[]> = {
  postgres: [volume("postgres-data", "/var/lib/postgresql")],
  "api-a": [bind("/run/portfolio/api", undefined, false)],
  "api-b": [bind("/run/portfolio/api", undefined, false)],
  "web-a": [bind("/run/portfolio/web", undefined, false)],
  "web-b": [bind("/run/portfolio/web", undefined, false)],
  "rum-a": [bind("/run/portfolio/rum", undefined, false)],
  "rum-b": [bind("/run/portfolio/rum", undefined, false)],
  "signoz-otel-collector": [
    bind("/opt/portfolio/infra/signoz/collector.yaml", "/etc/otel-collector-config.yaml"),
  ],
  "signoz-alert-rules": [bind("/opt/portfolio/infra/signoz", "/app/signoz"), ALERTING],
  "signoz-ui-forwarder": [
    bind("/opt/portfolio/infra/compose/signoz-ui-forwarder.mjs", "/app/signoz-ui-forwarder.mjs"),
    bind("/run/portfolio/signoz-ui", undefined, false),
  ],
  "signoz-keeper": [
    volume("signoz-keeper-data", "/var/lib/clickhouse_keeper"),
    bind("/opt/portfolio/infra/signoz/keeper/keeper.yaml", "/etc/clickhouse-keeper/keeper.yaml"),
  ],
  "signoz-retention": [
    bind("/opt/portfolio/infra/signoz/apply-retention.mjs", "/app/apply-retention.mjs"),
  ],
  "signoz-metadata-db": [volume("signoz-metadata-data", "/var/lib/postgresql")],
  "signoz-clickhouse": [
    volume("signoz-clickhouse-data", "/var/lib/clickhouse"),
    bind(
      "/opt/portfolio/infra/signoz/clickhouse/config.xml",
      "/etc/clickhouse-server/config.d/zz-portfolio.xml"
    ),
    bind(
      "/opt/portfolio/infra/signoz/clickhouse/users.xml",
      "/etc/clickhouse-server/users.d/zz-portfolio.xml"
    ),
  ],
  "local-retention": [BACKUPS, bind("/var/lib/portfolio/erasures", undefined, false)],
  backup: [BACKUPS],
  "config-upload": [
    bind("/etc/portfolio/config-payload.json", "/run/portfolio-config/config-payload.json"),
  ],
  heartbeat: [ALERTING, bind("/var/lib/portfolio/evidence", "/evidence")],
}

// Only these options appear in the stack. A new one, such as cap_add, devices, ipc, pid, userns_mode
// or use_api_socket, needs a review here before it is accepted.
const SERVICE_OPTIONS = new Set([
  "cap_drop",
  "command",
  "depends_on",
  "deploy",
  "entrypoint",
  "environment",
  "healthcheck",
  "image",
  "init",
  "logging",
  "network_mode",
  "networks",
  "profiles",
  "read_only",
  "restart",
  "security_opt",
  "stop_grace_period",
  "tmpfs",
  "user",
  "volumes",
  "working_dir",
])
const TOP_LEVEL_OPTIONS = new Set(["name", "networks", "services", "volumes"])

const describeMount = (mount: Mount): string =>
  `${mount.type} ${mount.source} at ${mount.target}${mount.read_only ? " read-only" : ""}`

const isEmpty = (value: unknown): boolean =>
  value === undefined || value === null || Object.keys(value).length === 0

// Compares the rendered mounts with the expected ones, including the options that change what a
// mount reaches, such as the propagation.
const mountErrors = (name: string, service: ComposeService, expected: Mount[]): string[] => {
  const mounts = Array.isArray(service.volumes) ? (service.volumes as unknown[]) : []
  const found = mounts.map((entry) => {
    if (typeof entry !== "object" || entry === null) return String(entry)
    const { type, source, target, read_only, bind, volume, ...others } = entry as Mount & {
      bind?: Record<string, unknown>
      volume?: unknown
    }
    const plain =
      isEmpty(others) &&
      isEmpty(volume) &&
      Object.entries(bind ?? {}).every(([key, value]) => key === "create_host_path" && !value)
    const text = describeMount({ type, source, target, read_only })
    return plain ? text : `${text} with extra options`
  })
  const wanted = expected.map(describeMount)
  return [
    ...wanted
      .filter((mount) => !found.includes(mount))
      .map((mount) => `service ${name} must bind-mount or attach the volume: ${mount}`),
    ...found
      .filter((mount) => !wanted.includes(mount))
      .map((mount) => `service ${name} must not mount ${mount}`),
  ]
}

const REQUIRED_SERVICES = Object.keys(SERVICE_NETWORKS)

const RELEASE_SERVICES = ["api-a", "api-b", "worker", "web-a", "web-b", "rum-a", "rum-b"] as const

const REQUIRED_DIGEST_IMAGE_VARS = [
  "PORTFOLIO_API_IMAGE",
  "PORTFOLIO_WORKER_IMAGE",
  "PORTFOLIO_WEB_IMAGE",
  "PORTFOLIO_RUM_GATEWAY_IMAGE",
  "PORTFOLIO_OPERATIONS_IMAGE",
  "SIGNOZ_COLLECTOR_IMAGE",
  "SIGNOZ_UI_IMAGE",
  "SIGNOZ_KEEPER_IMAGE",
  "SIGNOZ_CLICKHOUSE_IMAGE",
] as const

// Upstream images that are not part of the release manifest.
const PINNED_IMAGE_VARS = ["PORTFOLIO_POSTGRES_IMAGE", "PORTFOLIO_NODE_IMAGE"] as const

const JOB_SERVICES = [
  "migration",
  "local-retention",
  "backup",
  "erasure-export",
  "config-upload",
  "backup-verify",
  "heartbeat",
] as const

const HARDENED_SERVICES = [
  ...RELEASE_SERVICES,
  ...JOB_SERVICES,
  "signoz-alert-rules",
  "signoz-ui-forwarder",
  "signoz-retention",
] as const

const HEALTHCHECKED_SERVICES = [
  ...RELEASE_SERVICES,
  "postgres",
  "signoz-alert-rules",
  "signoz-clickhouse",
  "signoz-keeper",
  "signoz-metadata-db",
  "signoz-otel-collector",
  "signoz-ui",
] as const

const HEALTH_PROBES: Record<string, string> = {
  // The heartbeat relies on a real query with a deadline.
  postgres: "statement_timeout",
  "signoz-alert-rules": "/tmp/provisioned",
  "signoz-clickhouse": "/ping",
  "signoz-keeper": "clickhouse-keeper-client",
  "signoz-metadata-db": "pg_isready",
  "signoz-otel-collector": "13133",
  "signoz-ui": "/api/v1/health",
}

const SERVICE_USERS: Record<string, string> = {
  "api-a": "10002:10002",
  "api-b": "10002:10002",
  worker: "10003:10003",
  "web-a": "10001:10001",
  "web-b": "10001:10001",
  "rum-a": "10004:10004",
  "rum-b": "10004:10004",
  migration: "10002:10002",
  "local-retention": "10005:10005",
  backup: "10005:10005",
  "erasure-export": "10005:10005",
  "config-upload": "10005:10005",
  "backup-verify": "10005:10005",
  heartbeat: "10005:10005",
  "signoz-alert-rules": "10005:10005",
  "signoz-ui-forwarder": "10006:10006",
  "signoz-retention": "10005:10005",
}

const SOCKET_ENV: Record<string, [string, string]> = {
  "api-a": ["API_SOCKET_PATH", "/run/portfolio/api/a.sock"],
  "api-b": ["API_SOCKET_PATH", "/run/portfolio/api/b.sock"],
  "web-a": ["WEB_SOCKET_PATH", "/run/portfolio/web/a.sock"],
  "web-b": ["WEB_SOCKET_PATH", "/run/portfolio/web/b.sock"],
  "rum-a": ["RUM_GATEWAY_SOCKET_PATH", "/run/portfolio/rum/a.sock"],
  "rum-b": ["RUM_GATEWAY_SOCKET_PATH", "/run/portfolio/rum/b.sock"],
}

const seconds = (value: string | undefined): number | undefined => {
  if (!value) return undefined
  const match = /^(\d+)(ms|s|m|h)$/.exec(value.trim())
  if (!match) return undefined
  const amount = Number(match[1])
  const unit = match[2]
  if (unit === "ms") return amount / 1000
  if (unit === "s") return amount
  if (unit === "m") return amount * 60
  return amount * 3600
}

const sorted = (values: readonly string[]): string[] => [...values].sort()

const envString = (service: ComposeService, name: string): string | undefined => {
  const value = service.environment?.[name]
  return value === null || value === undefined ? undefined : String(value)
}

const healthcheckText = (service: ComposeService): string => {
  const test = service.healthcheck?.test
  if (Array.isArray(test)) return test.join(" ")
  return typeof test === "string" ? test : ""
}

export const productionComposeErrors = (config: ComposeConfig): string[] => {
  const errors: string[] = []
  const add = (message: string) => errors.push(message)
  const services = config.services ?? {}

  for (const name of REQUIRED_SERVICES) {
    if (!services[name]) add(`service ${name} is required in the production stack`)
  }
  for (const name of Object.keys(services)) {
    if (!REQUIRED_SERVICES.includes(name)) add(`unexpected production service ${name}`)
  }

  for (const [name, service] of Object.entries(services)) {
    if (service.ports !== undefined) {
      add(`service ${name} must not declare published ports (ports is forbidden in production)`)
    }
    if (service.network_mode === "host") add(`service ${name} must not use host networking`)
    if (service.privileged === true) add(`service ${name} must not be privileged`)
    for (const [option, value] of Object.entries(service)) {
      if (!SERVICE_OPTIONS.has(option) && value !== undefined)
        add(`service ${name} must not set ${option}`)
    }
    const securityOptions = service.security_opt ?? []
    if (securityOptions.some((option) => option !== "no-new-privileges:true")) {
      add(
        `service ${name} security_opt accepts only no-new-privileges:true (got ${securityOptions.join(", ")})`
      )
    }
    const { resources } = (service.deploy ?? {}) as { resources?: Record<string, unknown> }
    if (Object.keys(resources ?? {}).some((key) => key !== "limits"))
      add(`service ${name} must not reserve host resources or devices`)
    if ((service.tmpfs ?? []).some((entry) => !/^\/tmp:rw,noexec,nosuid,nodev,/.test(entry))) {
      add(`service ${name} accepts only a private noexec tmpfs at /tmp`)
    }
    for (const [network, options] of Object.entries(service.networks ?? {})) {
      if (!isEmpty(options)) add(`service ${name} must use network ${network} without options`)
    }
    const mounts = SERVICE_MOUNTS[name] ?? []
    errors.push(
      ...mountErrors(name, service, isEmpty(service.networks) ? mounts : [FIREWALL_GATE, ...mounts])
    )
    if (service.build !== undefined) add(`service ${name} must not build images in production`)
    if (typeof service.image !== "string" || !DIGEST_IMAGE.test(service.image)) {
      add(`service ${name} image must be pinned by @sha256 digest`)
    }
    if (!securityOptions.includes("no-new-privileges:true")) {
      add(`service ${name} must set no-new-privileges`)
    }
    const expectedNetworks = SERVICE_NETWORKS[name]
    if (!expectedNetworks || expectedNetworks.length === 0) {
      if (name === "web-a" || name === "web-b") {
        if (service.network_mode !== "none") {
          add(`service ${name} must have network_mode none and no backend network`)
        }
        if (Object.keys(service.networks ?? {}).length > 0) {
          add(`service ${name} must not attach to any network`)
        }
      }
    } else {
      if (service.network_mode !== undefined) {
        add(`service ${name} must use networks, not network_mode ${service.network_mode}`)
      }
      const attached = Object.keys(service.networks ?? {})
      if (JSON.stringify(sorted(attached)) !== JSON.stringify(sorted(expectedNetworks))) {
        add(
          `service ${name} networks must be exactly ${sorted(expectedNetworks).join(", ")} (got ${sorted(attached).join(", ") || "none"})`
        )
      }
    }
  }

  for (const option of Object.keys(config)) {
    if (!TOP_LEVEL_OPTIONS.has(option) && !option.startsWith("x-")) {
      add(`production Compose must not declare ${option}`)
    }
  }
  const mountedVolumes = Object.values(SERVICE_MOUNTS)
    .flat()
    .filter(({ type }) => type === "volume")
    .map(({ source }) => source)
  for (const [name, definition] of Object.entries(config.volumes ?? {})) {
    if (!mountedVolumes.includes(name)) add(`unexpected volume ${name} in production`)
    const options = Object.keys(definition ?? {}).filter((option) => option !== "name")
    if (options.length > 0) {
      add(`volume ${name} must be a plain local volume (got ${options.join(", ")})`)
    }
  }

  // The product starts and stays up without the telemetry (T18), and a required dependency that
  // fails makes Compose abandon the services still waiting.
  for (const [name, service] of Object.entries(services)) {
    for (const [dependency, options] of Object.entries(service.depends_on ?? {})) {
      if (!dependency.startsWith("signoz-")) continue
      if (!name.startsWith("signoz-")) {
        add(`service ${name} must not depend on the telemetry service ${dependency}`)
      } else if ((options as { required?: boolean }).required !== false) {
        add(`service ${name} must depend on ${dependency} with required: false`)
      }
    }
  }

  // Networks: every internal network uses internal:true plus gateway_mode_ipv4=isolated and carries
  // its role label; egress networks are not internal and carry their destination label.
  const networks = config.networks ?? {}
  const expectedNetworkNames = [...Object.keys(INTERNAL_NETWORKS), ...Object.keys(EGRESS_NETWORKS)]
  for (const name of expectedNetworkNames) {
    const network = networks[name]
    if (!network) {
      add(`network ${name} is required`)
      continue
    }
    if (network.driver !== "bridge") add(`network ${name} driver must be bridge`)
    if (network.enable_ipv6 !== false) add(`network ${name} must disable IPv6`)
    if (name in INTERNAL_NETWORKS) {
      if (network.internal !== true) add(`network ${name} must set internal: true`)
      if (network.driver_opts?.["com.docker.network.bridge.gateway_mode_ipv4"] !== "isolated") {
        add(`network ${name} must set gateway_mode_ipv4=isolated`)
      }
      if (network.labels?.["io.portfolio.network.class"] !== "internal") {
        add(`network ${name} must carry label io.portfolio.network.class=internal`)
      }
      if (network.labels?.["io.portfolio.network.function"] !== INTERNAL_NETWORKS[name]) {
        add(
          `network ${name} must carry label io.portfolio.network.function=${INTERNAL_NETWORKS[name]}`
        )
      }
    } else {
      if (network.internal === true) {
        add(`egress network ${name} must not be internal:true (it needs the NAT gateway)`)
      }
      if (network.driver_opts?.["com.docker.network.bridge.gateway_mode_ipv4"] === "isolated") {
        add(`egress network ${name} must not use gateway_mode_ipv4=isolated`)
      }
      if (network.labels?.["io.portfolio.network.class"] !== "egress") {
        add(`network ${name} must carry label io.portfolio.network.class=egress`)
      }
      if (network.labels?.["io.portfolio.network.destination"] !== EGRESS_NETWORKS[name]) {
        add(
          `network ${name} must carry label io.portfolio.network.destination=${EGRESS_NETWORKS[name]}`
        )
      }
    }
  }
  for (const name of Object.keys(networks)) {
    if (!expectedNetworkNames.includes(name)) add(`unexpected network ${name} in production`)
  }

  // Hardened services: non-root users, read-only rootfs, dropped capabilities, no new privileges,
  // init, tmpfs /tmp, graceful stop and rotating local stdout logs.
  for (const name of HARDENED_SERVICES) {
    const service = services[name]
    if (!service) continue
    if (service.user !== SERVICE_USERS[name]) {
      add(`service ${name} must run as user ${SERVICE_USERS[name]}`)
    }
    if (service.read_only !== true) add(`service ${name} must use a read-only rootfs`)
    if (!service.cap_drop?.includes("ALL")) add(`service ${name} must drop ALL capabilities`)
    if (service.init !== true) add(`service ${name} must set init: true`)
    if (!(service.tmpfs ?? []).some((entry) => entry.startsWith("/tmp:"))) {
      add(`service ${name} must mount a tmpfs at /tmp`)
    }
  }

  for (const name of JOB_SERVICES) {
    const service = services[name]
    if (!service) continue
    if (!service.profiles?.includes("jobs")) add(`job service ${name} must be in the jobs profile`)
    if (service.restart !== "no" && service.restart !== undefined) {
      add(`job service ${name} must not restart automatically`)
    }
  }

  const backup = services["backup"]
  if (backup) {
    const command = backup.command
    if (!Array.isArray(command) || !command.some((part) => part.includes("external-backup"))) {
      add("backup must execute the compiled external-backup CLI")
    }
    if (envString(backup, "PORTFOLIO_BACKUP_DIRECTORY") !== "/var/lib/portfolio/backups") {
      add("backup must use /var/lib/portfolio/backups as the shared lock directory")
    }
    if (envString(backup, "PORTFOLIO_TEMP_DIRECTORY") !== "/var/lib/portfolio/backups/.tmp") {
      add("backup must use /var/lib/portfolio/backups/.tmp as its private temporary root")
    }
    if (envString(backup, "PORTFOLIO_BACKUP_KIND") !== undefined) {
      add("backup must not set PORTFOLIO_BACKUP_KIND for the external R2 job")
    }
  }

  for (const name of HEALTHCHECKED_SERVICES) {
    const service = services[name]
    if (!service) continue
    const test = healthcheckText(service)
    if (!test) {
      add(`service ${name} must define a healthcheck`)
      continue
    }
    const probe = HEALTH_PROBES[name]
    if (probe) {
      if (!test.includes(probe)) add(`service ${name} healthcheck must probe ${probe}`)
      if (name === "postgres" && !test.includes("SELECT 1")) {
        add("service postgres healthcheck must run SELECT 1")
      }
    } else if (name === "worker") {
      if (!test.includes("/health/ready"))
        add(`service ${name} healthcheck must probe /health/ready`)
    } else {
      if (!test.includes("/health/ready"))
        add(`service ${name} healthcheck must probe /health/ready`)
      const variable = name.startsWith("api")
        ? "API_SOCKET_PATH"
        : name.startsWith("web")
          ? "WEB_SOCKET_PATH"
          : "RUM_GATEWAY_SOCKET_PATH"
      if (!test.includes(variable)) {
        add(`service ${name} healthcheck must probe its own Unix socket`)
      }
    }
  }

  const postgresHealthy = (name: string, service: ComposeService | undefined) => {
    if (!service) return
    const depends = service.depends_on?.["postgres"] as { condition?: string } | undefined
    if (depends?.condition !== "service_healthy") {
      add(`service ${name} must depend on postgres being healthy`)
    }
  }
  for (const name of ["api-a", "api-b", "worker", "migration", "local-retention"] as const) {
    postgresHealthy(name, services[name])
  }
  for (const name of ["api-a", "api-b", "worker"] as const) {
    const service = services[name]
    if (service) {
      if (envString(service, "PORTFOLIO_RUNTIME_ENV") !== "production") {
        add(`service ${name} must set PORTFOLIO_RUNTIME_ENV=production`)
      }
      if (envString(service, "NODE_ENV") !== "production") {
        add(`service ${name} must set NODE_ENV=production`)
      }
      if (envString(service, "DEPLOYMENT_ENVIRONMENT") !== "production") {
        add(`service ${name} must set DEPLOYMENT_ENVIRONMENT=production`)
      }
      if (!/^[0-9a-f]{40}$/.test(envString(service, "SERVICE_COMMIT_SHA") ?? "")) {
        add(`service ${name} must set SERVICE_COMMIT_SHA to a 40-hex commit`)
      }
      if (!/^\d+\.\d+\.\d+$/.test(envString(service, "SERVICE_VERSION") ?? "")) {
        add(`service ${name} must set SERVICE_VERSION without suffix`)
      }
    }
  }

  for (const name of ["api-a", "api-b"] as const) {
    const service = services[name]
    if (!service) continue
    const socket = SOCKET_ENV[name]
    if (!socket) continue
    const [key, path] = socket
    if (envString(service, key) !== path) add(`service ${name} must set ${key}=${path}`)
    if (envString(service, "API_REPLICAS") !== "1") {
      add(`service ${name} must set API_REPLICAS=1`)
    }
    if (envString(service, "SHUTDOWN_TIMEOUT_MS") !== "4000") {
      add(`service ${name} must set SHUTDOWN_TIMEOUT_MS=4000`)
    }
    if (envString(service, "PUBLIC_ORIGIN") !== CANONICAL_ORIGIN) {
      add(`service ${name} must use the canonical PUBLIC_ORIGIN`)
    }
    if (envString(service, "BETTER_AUTH_URL") !== CANONICAL_ORIGIN) {
      add(`service ${name} must use the canonical BETTER_AUTH_URL`)
    }
    if (envString(service, "WEB_ORIGINS") !== CANONICAL_ORIGIN) {
      add(`service ${name} must use only the canonical WEB_ORIGINS`)
    }
    if (envString(service, "OTEL_EXPORTER_OTLP_ENDPOINT") !== OTLP_ENDPOINT) {
      add(`service ${name} must export OTLP to the internal collector`)
    }
    for (const forbidden of ["HOST", "PORT", "TEST_DATABASE_URL"]) {
      if (service.environment?.[forbidden] !== undefined) {
        add(`service ${name} must not set ${forbidden}`)
      }
    }
  }

  for (const name of ["web-a", "web-b"] as const) {
    const service = services[name]
    if (!service) continue
    const socket = SOCKET_ENV[name]
    if (!socket) continue
    const [key, path] = socket
    if (envString(service, key) !== path) add(`service ${name} must set ${key}=${path}`)
    if (envString(service, "SHUTDOWN_TIMEOUT_MS") !== "4000") {
      add(`service ${name} must set SHUTDOWN_TIMEOUT_MS=4000`)
    }
    if (envString(service, "PUBLIC_ORIGIN") !== CANONICAL_ORIGIN) {
      add(`service ${name} must use the canonical PUBLIC_ORIGIN`)
    }
    if (service.environment?.["OTEL_EXPORTER_OTLP_ENDPOINT"] !== undefined) {
      add(`service ${name} must not receive an OTLP endpoint`)
    }
  }

  for (const name of ["rum-a", "rum-b"] as const) {
    const service = services[name]
    if (!service) continue
    const socket = SOCKET_ENV[name]
    if (!socket) continue
    const [key, path] = socket
    if (envString(service, key) !== path) add(`service ${name} must set ${key}=${path}`)
    if (envString(service, "SHUTDOWN_TIMEOUT_MS") !== "4000") {
      add(`service ${name} must set SHUTDOWN_TIMEOUT_MS=4000`)
    }
    if (envString(service, "WEB_ORIGINS") !== CANONICAL_ORIGIN) {
      add(`service ${name} must accept only the canonical WEB_ORIGINS`)
    }
    if (envString(service, "OTEL_EXPORTER_OTLP_ENDPOINT") !== OTLP_ENDPOINT) {
      add(`service ${name} must export OTLP to the internal collector`)
    }
  }

  const worker = services["worker"]
  if (worker) {
    if (envString(worker, "OTEL_EXPORTER_OTLP_ENDPOINT") !== OTLP_ENDPOINT) {
      add("worker must export OTLP to the internal collector")
    }
    if (envString(worker, "WORKER_BACKGROUND") !== "true") {
      add("worker must set WORKER_BACKGROUND=true")
    }
    if (envString(worker, "WORKER_HEALTH_HOST") !== "127.0.0.1") {
      add("worker must bind its health server to 127.0.0.1")
    }
    const concurrency = envString(worker, "WORKER_CONCURRENCY")
    if (!concurrency || !/^[1-4]$/.test(concurrency)) {
      add("worker must set WORKER_CONCURRENCY between 1 and 4")
    }
    if (envString(worker, "SHUTDOWN_TIMEOUT_MS") !== "13000") {
      add("worker must set SHUTDOWN_TIMEOUT_MS=13000")
    }
    for (const forbidden of ["HOST", "PORT"]) {
      if (worker.environment?.[forbidden] !== undefined) {
        add(`worker must not set ${forbidden}`)
      }
    }
  }

  // Stop grace period exceeds the service shutdown ceiling (API/web/RUM 4 s, worker 13 s).
  const stopCeilings: Record<string, number> = {
    "api-a": 4,
    "api-b": 4,
    "web-a": 4,
    "web-b": 4,
    "rum-a": 4,
    "rum-b": 4,
    worker: 13,
  }
  for (const [name, ceiling] of Object.entries(stopCeilings)) {
    const grace = seconds(services[name]?.stop_grace_period)
    if (grace === undefined || grace <= ceiling) {
      add(`service ${name} stop_grace_period must exceed ${ceiling}s`)
    }
  }

  // Local retention is a one-shot container on the PostgreSQL network only; no host Node process
  // and no published port (Spec 004, 8.1; P3p requirement).
  const retention = services["local-retention"]
  if (retention) {
    if (retention.working_dir !== "/app") {
      add("local-retention must run the compiled operations CLI from /app")
    }
    const command = retention.command
    if (!Array.isArray(command) || !command.some((part) => part.includes("prune-local-backups"))) {
      add("local-retention must execute the compiled prune-local-backups CLI")
    }
    if (envString(retention, "PORTFOLIO_BACKUP_DIRECTORY") !== "/var/lib/portfolio/backups") {
      add("local-retention must use /var/lib/portfolio/backups as its backup directory")
    }
    if (
      envString(retention, "PORTFOLIO_ERASURE_DESTINATION_DIRECTORY") !==
      "/var/lib/portfolio/erasures"
    ) {
      add("local-retention must use /var/lib/portfolio/erasures as its erasure directory")
    }
  }

  const erasureExport = services["erasure-export"]
  if (erasureExport) {
    const command = erasureExport.command
    if (!Array.isArray(command) || !command.some((part) => part.includes("erasure-export"))) {
      add("erasure-export must execute the compiled erasure-export CLI")
    }
  }

  const configUpload = services["config-upload"]
  if (configUpload) {
    const command = configUpload.command
    if (!Array.isArray(command) || !command.some((part) => part.includes("upload-config"))) {
      add("config-upload must execute the compiled upload-config CLI")
    }
    if (
      envString(configUpload, "PORTFOLIO_CONFIG_PAYLOAD_FILE") !==
      "/run/portfolio-config/config-payload.json"
    ) {
      add("config-upload must point PORTFOLIO_CONFIG_PAYLOAD_FILE at the read-only payload mount")
    }
  }

  // SigNoz self-hosted inventory (Spec 004, 6.1, 10.1, item 6 of PR #29 review): collector and
  // ClickHouse configuration, schema migration, retention consumer and authenticated metadata DB.
  const signozCollector = services["signoz-otel-collector"]
  if (signozCollector) {
    const command = Array.isArray(signozCollector.command)
      ? signozCollector.command.join(" ")
      : String(signozCollector.command ?? "")
    if (!command.includes("--config=/etc/otel-collector-config.yaml")) {
      add("signoz-otel-collector must use the versioned collector configuration")
    }
    for (const key of ["SIGNOZ_CLICKHOUSE_USER", "SIGNOZ_CLICKHOUSE_PASSWORD"]) {
      if (!envString(signozCollector, key)) {
        add(`signoz-otel-collector must set ${key} for authenticated ClickHouse access`)
      }
    }
  }
  const signozMigrator = services["signoz-schema-migrator"]
  if (signozMigrator) {
    const command = Array.isArray(signozMigrator.command)
      ? signozMigrator.command.join(" ")
      : String(signozMigrator.command ?? "")
    for (const token of [
      "migrate ready",
      "migrate bootstrap",
      "migrate sync up",
      "migrate async up",
    ]) {
      if (!command.includes(token)) add(`signoz-schema-migrator must run ${token}`)
    }
    if (signozMigrator.restart !== "no" && signozMigrator.restart !== undefined) {
      add("signoz-schema-migrator must be a one-shot service")
    }
    const dsn = envString(signozMigrator, "SIGNOZ_OTEL_COLLECTOR_CLICKHOUSE_DSN") ?? ""
    if (!/^tcp:\/\/[^:@\s]+:[^@\s]+@signoz-clickhouse:9000/.test(dsn)) {
      add("signoz-schema-migrator must use the authenticated internal ClickHouse DSN")
    }
  }
  const signozRetention = services["signoz-retention"]
  if (signozRetention) {
    const command = Array.isArray(signozRetention.command)
      ? signozRetention.command.join(" ")
      : String(signozRetention.command ?? "")
    if (!command.includes("/app/apply-retention.mjs")) {
      add("signoz-retention must execute the versioned apply-retention.mjs applier")
    }
    for (const key of ["SIGNOZ_CLICKHOUSE_USER", "SIGNOZ_CLICKHOUSE_PASSWORD"]) {
      if (!envString(signozRetention, key)) {
        add(`signoz-retention must set ${key} for authenticated ClickHouse access`)
      }
    }
    const depends = signozRetention.depends_on?.["signoz-schema-migrator"] as
      | { condition?: string }
      | undefined
    if (depends?.condition !== "service_completed_successfully") {
      add("signoz-retention must wait for signoz-schema-migrator to complete")
    }
    if (signozRetention.restart !== "no" && signozRetention.restart !== undefined) {
      add("signoz-retention must be a one-shot service")
    }
  }
  const signozUi = services["signoz-ui"]
  if (signozUi) {
    if (envString(signozUi, "SIGNOZ_SQLSTORE_PROVIDER") !== "postgres") {
      add("signoz-ui must use the authenticated PostgreSQL metadata store")
    }
    if (envString(signozUi, "SIGNOZ_TELEMETRYSTORE_PROVIDER") !== "clickhouse") {
      add("signoz-ui must use the ClickHouse telemetry store")
    }
    const metadataDsn = envString(signozUi, "SIGNOZ_SQLSTORE_POSTGRES_DSN") ?? ""
    if (!/^postgres:\/\/[^:@\s]+:[^@\s]+@signoz-metadata-db:5432\/signoz/.test(metadataDsn)) {
      add("signoz-ui must use the authenticated metadata PostgreSQL DSN")
    }
    const clickhouseDsn = envString(signozUi, "SIGNOZ_TELEMETRYSTORE_CLICKHOUSE_DSN") ?? ""
    if (!/^tcp:\/\/[^:@\s]+:[^@\s]+@signoz-clickhouse:9000/.test(clickhouseDsn)) {
      add("signoz-ui must use the authenticated internal ClickHouse DSN")
    }
    if (envString(signozUi, "SIGNOZ_ALERTMANAGER_SIGNOZ_GLOBAL_SMTP__REQUIRE__TLS") !== "true") {
      add("signoz-ui must require TLS to send alert e-mails")
    }
  }
  const signozClickhouse = services["signoz-clickhouse"]
  if (signozClickhouse) {
    for (const key of ["CLICKHOUSE_USER", "CLICKHOUSE_PASSWORD"]) {
      if (!envString(signozClickhouse, key)) {
        add(`signoz-clickhouse must set ${key} (rendering must fail without credentials)`)
      }
    }
  }
  const signozMetadata = services["signoz-metadata-db"]
  if (signozMetadata) {
    for (const key of ["POSTGRES_USER", "POSTGRES_PASSWORD"]) {
      if (!envString(signozMetadata, key)) {
        add(`signoz-metadata-db must set ${key}`)
      }
    }
  }

  const heartbeat = services["heartbeat"]
  if (heartbeat) {
    const command = Array.isArray(heartbeat.command)
      ? heartbeat.command.join(" ")
      : String(heartbeat.command ?? "")
    if (!command.includes("/app/alerting/heartbeat.mjs")) {
      add("heartbeat must execute the versioned heartbeat CLI")
    }
    // The job reaches the internet, so it must hold no database credential.
    if (Object.keys(heartbeat.environment ?? {}).some((key) => /DATABASE|POSTGRES/.test(key))) {
      add("heartbeat must not receive a database credential")
    }
  }

  // Logging rotation defaults: json-file 10 MB x 5.
  for (const name of [...RELEASE_SERVICES, "postgres"]) {
    const logging = services[name]?.logging
    if (
      logging?.driver !== "json-file" ||
      logging.options?.["max-size"] !== "10m" ||
      logging.options?.["max-file"] !== "5"
    ) {
      add(`service ${name} must keep local stdout logs at 10 MB x 5`)
    }
  }

  // ClickHouse requires its own credentials in every render, and every service carries explicit
  // resource limits (conservative defaults documented until T0 measures capacity).
  const clickhouse = services["signoz-clickhouse"]
  if (clickhouse) {
    for (const key of ["CLICKHOUSE_USER", "CLICKHOUSE_PASSWORD"]) {
      const value = envString(clickhouse, key)
      if (!value) add(`signoz-clickhouse must set ${key} (rendering must fail without credentials)`)
    }
  }
  for (const [name, entry] of Object.entries(services)) {
    const limits = (
      entry.deploy as { resources?: { limits?: { cpus?: unknown; memory?: unknown } } } | undefined
    )?.resources?.limits
    if (
      limits?.cpus === undefined ||
      limits.cpus === "" ||
      limits.memory === undefined ||
      limits.memory === ""
    ) {
      add(`service ${name} must declare CPU and memory resource limits`)
    }
  }

  return errors
}

export const productionSourceErrors = (source: string): string[] => {
  const errors: string[] = []
  // Comments may mention the forbidden key; only directives count.
  const directives = source
    .split("\n")
    .map((line) => line.replace(/\s+#.*$/, ""))
    .join("\n")
  if (/^\s*ports\s*:/m.test(directives)) errors.push("production Compose must not declare ports:")
  if (/^\s*build\s*:/m.test(directives)) errors.push("production Compose must not build images")
  if (/^\s*expose\s*:/m.test(directives)) {
    errors.push("production Compose must not expose ports (expose is not needed with sockets)")
  }
  for (const match of source.matchAll(/\b(PASSWORD|SECRET|TOKEN|PRIVATE_KEY)\s*[:=]\s*(?!\$)/g)) {
    errors.push(`production Compose must not contain a literal secret (${match[1]})`)
  }
  for (const variable of REQUIRED_DIGEST_IMAGE_VARS) {
    if (!source.includes(`\${${variable}:?`)) {
      errors.push(`production Compose must require the pinned digest variable ${variable} with :?`)
    }
  }
  // `${VAR-…}` and `${VAR:+…}` would also give an image a value that did not come from the manifest.
  for (const [, reference = ""] of directives.matchAll(/^\s*image\s*:\s*(.*?)\s*$/gm)) {
    const required = /^\$\{([A-Z_]+):\?[^}]*\}$/.exec(reference)?.[1]
    const pinned = /^\$\{([A-Z_]+):-[^\s}]+@sha256:[0-9a-f]{64}\}$/.exec(reference)?.[1]
    if (REQUIRED_DIGEST_IMAGE_VARS.some((name) => name === required)) continue
    if (PINNED_IMAGE_VARS.some((name) => name === pinned)) continue
    errors.push(`production Compose must not accept the image reference ${reference}`)
  }
  for (const path of [
    "/etc/portfolio/api.env",
    "/etc/portfolio/worker.env",
    "/etc/portfolio/web.env",
    "/etc/portfolio/rum.env",
    "/etc/portfolio/migration.env",
    "/etc/portfolio/local-retention.env",
    "/etc/portfolio/backup.env",
    "/etc/portfolio/erasure-export.env",
    "/etc/portfolio/config-upload.env",
    "/etc/portfolio/backup-verify.env",
    "/etc/portfolio/heartbeat.env",
    "/etc/portfolio/signoz.env",
  ]) {
    if (!source.includes(path))
      errors.push(`production Compose must reference host env file ${path}`)
  }
  return errors
}

// Development Compose (T04): a pinned PostgreSQL 18 on a loopback port and API, worker and web with
// hot reload (Compose watch + Node --watch/Astro dev) and the same provisioned roles/schemas.
export const developmentComposeErrors = (config: ComposeConfig): string[] => {
  const errors: string[] = []
  const add = (message: string) => errors.push(message)
  const services = config.services ?? {}
  for (const name of ["postgres", "init", "api", "worker", "web"]) {
    if (!services[name]) add(`development service ${name} is required`)
  }
  const postgres = services["postgres"]
  if (postgres) {
    if (
      typeof postgres.image !== "string" ||
      !/^postgres:18-[a-z0-9.]+@sha256:[0-9a-f]{64}$/.test(postgres.image)
    ) {
      add("development postgres must be pinned PostgreSQL 18 by digest")
    }
    if (!Object.keys(config.volumes ?? {}).some((name) => name.startsWith("postgres"))) {
      add("development postgres must persist its data in a named volume")
    }
  }
  const checkLoopbackPorts = (name: string, service: ComposeService) => {
    if (name === "worker") {
      if (service.ports !== undefined) add("development worker must not publish any port")
      return
    }
    if (service.ports === undefined) return
    const ports = Array.isArray(service.ports) ? service.ports : []
    for (const entry of ports) {
      const port = entry as { host_ip?: string; published?: string | number; target?: number }
      const host = String(port.host_ip ?? "")
      if (!(host === "127.0.0.1" || host === "::1" || host === "[::1]")) {
        add(`development service ${name} port ${String(port.published)} must bind only loopback`)
      }
    }
  }
  for (const [name, service] of Object.entries(services)) {
    checkLoopbackPorts(name, service)
    if (service.privileged === true) add(`development service ${name} must not be privileged`)
    if (name === "postgres") continue
    if (service.build === undefined) {
      add(`development service ${name} must build from the shared dev target`)
    } else {
      const build = service.build as { target?: string }
      if (build.target !== "dev") add(`development service ${name} must use the dev target`)
    }
  }
  for (const name of ["api", "worker", "web"] as const) {
    const service = services[name]
    if (!service) continue
    const env = service.environment ?? {}
    if (env.NODE_ENV !== "development") add(`development ${name} must set NODE_ENV=development`)
    if (env.PORTFOLIO_RUNTIME_ENV !== "development") {
      add(`development ${name} must set PORTFOLIO_RUNTIME_ENV=development`)
    }
    if (name !== "web") {
      const url = String(env.DATABASE_URL ?? "")
      if (!url.includes(`portfolio_${name}:`)) {
        add(`development ${name} must use its own least-privilege database login`)
      }
    }
    const watch = service.develop as { watch?: unknown[] } | undefined
    if (!watch?.watch?.length) add(`development ${name} must configure hot-reload watch`)
  }
  const init = services["init"]
  if (init) {
    const command = Array.isArray(init.command)
      ? init.command.join(" ")
      : String(init.command ?? "")
    if (!command.includes("provision-roles") || !command.includes("db:migrate")) {
      add("development init must provision the roles and apply migrations")
    }
    if (init.restart !== "no" && init.restart !== undefined) {
      add("development init must be a one-shot container")
    }
  }
  for (const name of ["api", "worker"] as const) {
    const service = services[name]
    if (!service) continue
    const depends = service.depends_on?.["init"] as { condition?: string } | undefined
    if (depends?.condition !== "service_completed_successfully") {
      add(`development ${name} must wait for init to complete`)
    }
  }
  return errors
}

// The egress services cannot share a network; ensure only the intended job/API carries each
// egress network (verified by the per-service matrix above). Keep a helper for callers that need
// to assert the destination labels of a single network.
export const expectedEgressDestination = (network: string): string | undefined =>
  EGRESS_NETWORKS[network]
