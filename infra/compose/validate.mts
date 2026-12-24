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
  "signoz-ui": ["net-signoz"],
  "signoz-ui-forwarder": ["net-signoz"],
  "signoz-keeper": ["net-signoz"],
  "signoz-metadata-db": ["net-signoz"],
  "signoz-clickhouse": ["net-signoz"],
  migration: ["net-migration-pg"],
  "local-retention": ["net-migration-pg"],
  backup: ["net-migration-pg", "net-egress-r2"],
  "erasure-export": ["net-migration-pg", "net-egress-r2"],
  "config-upload": ["net-egress-r2"],
  "backup-verify": ["net-migration-pg", "net-egress-r2"],
  heartbeat: ["net-egress-heartbeat"],
  alerts: ["net-egress-alerts"],
}

const REQUIRED_SERVICES = Object.keys(SERVICE_NETWORKS)

const RELEASE_SERVICES = ["api-a", "api-b", "worker", "web-a", "web-b", "rum-a", "rum-b"] as const

const JOB_SERVICES = [
  "migration",
  "local-retention",
  "backup",
  "erasure-export",
  "config-upload",
  "backup-verify",
  "heartbeat",
  "alerts",
] as const

const HARDENED_SERVICES = [...RELEASE_SERVICES, ...JOB_SERVICES, "signoz-ui-forwarder"] as const

const HEALTHCHECKED_SERVICES = [...RELEASE_SERVICES, "postgres", "signoz-metadata-db"] as const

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
  alerts: "10005:10005",
  "signoz-ui-forwarder": "10006:10006",
}

const SOCKET_DIRECTORIES: Record<string, string> = {
  "api-a": "/run/portfolio/api",
  "api-b": "/run/portfolio/api",
  "web-a": "/run/portfolio/web",
  "web-b": "/run/portfolio/web",
  "rum-a": "/run/portfolio/rum",
  "rum-b": "/run/portfolio/rum",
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
    if (service.build !== undefined) add(`service ${name} must not build images in production`)
    if (typeof service.image !== "string" || !DIGEST_IMAGE.test(service.image)) {
      add(`service ${name} image must be pinned by @sha256 digest`)
    }
    if (!service.security_opt?.some((option) => /^no-new-privileges(?::true)?$/i.test(option))) {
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
    if (name === "postgres" || name === "signoz-metadata-db") {
      if (!test.includes("pg_isready")) add(`service ${name} healthcheck must use pg_isready`)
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

  // Socket bind mounts: the service writes only its own slot directory, which tmpfiles.d owns.
  for (const [name, directory] of Object.entries(SOCKET_DIRECTORIES)) {
    const service = services[name]
    if (!service) continue
    const mounts = Array.isArray(service.volumes)
      ? (service.volumes as { type?: string; source?: string; target?: string }[])
      : []
    const mount = mounts.find((entry) => entry.target === directory)
    if (!mount || mount.type !== "bind" || mount.source !== directory) {
      add(`service ${name} must bind-mount ${directory} at the same path`)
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
    const mounts = Array.isArray(configUpload.volumes)
      ? (configUpload.volumes as {
          type?: string
          source?: string
          target?: string
          read_only?: boolean
        }[])
      : []
    const mount = mounts.find(
      (entry) => entry.target === "/run/portfolio-config/config-payload.json"
    )
    if (
      !mount ||
      mount.type !== "bind" ||
      mount.source !== "/etc/portfolio/config-payload.json" ||
      mount.read_only !== true
    ) {
      add("config-upload must mount /etc/portfolio/config-payload.json read-only")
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

  // Every service uses the Docker default bridge with no host address only when internal; ensure
  // volume definitions are not accidentally declaring the sockets.
  for (const [volumeName] of Object.entries(config.volumes ?? {})) {
    if (/socket|portfolio-web|portfolio-api|portfolio-rum/i.test(volumeName)) {
      add(`named volume ${volumeName} must not be used for the socket directories`)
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
    const volumes = Array.isArray(entry.volumes) ? entry.volumes : []
    if (
      volumes.some(
        (mount) =>
          typeof mount === "object" &&
          mount !== null &&
          (mount as { source?: string }).source === "/opt/portfolio/operations"
      )
    ) {
      add(`service ${name} must not mount host operations code (/opt/portfolio/operations)`)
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
    "/etc/portfolio/alerts.env",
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
