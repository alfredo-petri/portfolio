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
  pid?: string
  cap_add?: string[]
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
  heartbeat: ["net-migration-pg", "net-egress-heartbeat"],
  alerts: ["net-egress-alerts"],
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

const HARDENED_SERVICES = [
  ...RELEASE_SERVICES,
  ...JOB_SERVICES,
  "signoz-ui-forwarder",
  "signoz-retention",
] as const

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
  "signoz-retention": "10005:10005",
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
    if (service.pid !== undefined) {
      add(`service ${name} must not set pid (the host PID namespace is forbidden)`)
    }
    if (Array.isArray(service.cap_add) && service.cap_add.length > 0) {
      add(`service ${name} must not add Linux capabilities (cap_add is forbidden)`)
    }
    if (service.security_opt?.some((option) => /^seccomp(?::|=)unconfined$/i.test(option))) {
      add(`service ${name} must not disable syscall filtering (seccomp:unconfined)`)
    }
    const serviceMounts = Array.isArray(service.volumes)
      ? (service.volumes as Array<string | { source?: unknown; target?: unknown }>)
      : []
    for (const mount of serviceMounts) {
      const source = typeof mount === "string" ? mount : String(mount?.source ?? "")
      const target = typeof mount === "string" ? mount : String(mount?.target ?? "")
      if (/docker\.sock/i.test(source) || /docker\.sock/i.test(target)) {
        add(`service ${name} must not mount docker.sock (the Docker daemon socket)`)
      }
    }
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

  const postgresVolumes = services["postgres"]?.volumes
  const postgresMounts = Array.isArray(postgresVolumes)
    ? (postgresVolumes as Array<string | { type?: string; source?: unknown; target?: unknown }>)
    : []
  if (
    !postgresMounts.some((mount) => {
      const target = typeof mount === "string" ? mount.split(":")[1] : String(mount?.target ?? "")
      const source = typeof mount === "string" ? mount.split(":")[0] : String(mount?.source ?? "")
      return target === "/var/lib/postgresql" && source.length > 0
    })
  ) {
    add("postgres must persist its data in a volume mounted at /var/lib/postgresql")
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

  // SigNoz self-hosted inventory (Spec 004, 6.1, 10.1, item 6 of PR #29 review): collector and
  // ClickHouse configuration, schema migration, retention consumer and authenticated metadata DB.
  const mountsFor = (service: ComposeService | undefined) =>
    Array.isArray(service?.volumes)
      ? (service.volumes as Array<
          string | { type?: string; source?: string; target?: string; read_only?: boolean }
        >)
      : []
  const hasBindMount = (
    name: string,
    service: ComposeService | undefined,
    source: string,
    target: string
  ) => {
    const found = mountsFor(service).some((mount) => {
      if (typeof mount === "string") return false
      return (
        mount.type === "bind" &&
        mount.source === source &&
        mount.target === target &&
        mount.read_only === true
      )
    })
    if (!found) add(`service ${name} must bind-mount ${source} read-only at ${target}`)
  }
  const signozCollector = services["signoz-otel-collector"]
  if (signozCollector) {
    hasBindMount(
      "signoz-otel-collector",
      signozCollector,
      "/opt/portfolio/infra/signoz/collector.yaml",
      "/etc/otel-collector-config.yaml"
    )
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
    for (const dependency of ["signoz-schema-migrator", "signoz-retention"]) {
      const depends = signozCollector.depends_on?.[dependency] as { condition?: string } | undefined
      if (depends?.condition !== "service_completed_successfully") {
        add(`signoz-otel-collector must wait for ${dependency} to complete`)
      }
    }
    for (const dependency of ["signoz-clickhouse", "signoz-keeper"]) {
      const depends = signozCollector.depends_on?.[dependency] as { condition?: string } | undefined
      if (depends?.condition !== "service_healthy") {
        add(`signoz-otel-collector must wait for healthy ${dependency}`)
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
    hasBindMount(
      "signoz-retention",
      signozRetention,
      "/opt/portfolio/infra/signoz/apply-retention.mjs",
      "/app/apply-retention.mjs"
    )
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
    if (!healthcheckText(signozUi).includes("/api/v1/health")) {
      add("signoz-ui must define the /api/v1/health healthcheck")
    }
  }
  const signozClickhouse = services["signoz-clickhouse"]
  if (signozClickhouse) {
    hasBindMount(
      "signoz-clickhouse",
      signozClickhouse,
      "/opt/portfolio/infra/signoz/clickhouse/config.xml",
      "/etc/clickhouse-server/config.d/zz-portfolio.xml"
    )
    if (!healthcheckText(signozClickhouse).includes("/ping")) {
      add("signoz-clickhouse must define the /ping healthcheck")
    }
    for (const key of ["CLICKHOUSE_USER", "CLICKHOUSE_PASSWORD"]) {
      if (!envString(signozClickhouse, key)) {
        add(`signoz-clickhouse must set ${key} (rendering must fail without credentials)`)
      }
    }
    const volume = mountsFor(signozClickhouse).some((mount) => {
      if (typeof mount === "string") return mount.split(":")[1] === "/var/lib/clickhouse"
      return mount.target === "/var/lib/clickhouse"
    })
    if (!volume) add("signoz-clickhouse must persist its data in a volume")
  }
  const signozKeeper = services["signoz-keeper"]
  if (signozKeeper) {
    hasBindMount(
      "signoz-keeper",
      signozKeeper,
      "/opt/portfolio/infra/signoz/keeper/keeper.yaml",
      "/etc/clickhouse-keeper/keeper.yaml"
    )
    if (!healthcheckText(signozKeeper).includes("clickhouse-keeper-client")) {
      add("signoz-keeper must define the clickhouse-keeper-client healthcheck")
    }
  }
  const signozMetadata = services["signoz-metadata-db"]
  if (signozMetadata) {
    for (const key of ["POSTGRES_USER", "POSTGRES_PASSWORD"]) {
      if (!envString(signozMetadata, key)) {
        add(`signoz-metadata-db must set ${key}`)
      }
    }
    if (!healthcheckText(signozMetadata).includes("pg_isready")) {
      add("signoz-metadata-db must define the pg_isready healthcheck")
    }
  }

  const alerts = services["alerts"]
  if (alerts) {
    const command = Array.isArray(alerts.command)
      ? alerts.command.join(" ")
      : String(alerts.command ?? "")
    if (!command.includes("/app/alerting/alerts.mjs")) {
      add("alerts must execute the versioned alert email CLI")
    }
    hasBindMount("alerts", alerts, "/opt/portfolio/infra/alerting", "/app/alerting")
  }
  const heartbeat = services["heartbeat"]
  if (heartbeat) {
    const command = Array.isArray(heartbeat.command)
      ? heartbeat.command.join(" ")
      : String(heartbeat.command ?? "")
    if (!command.includes("/app/alerting/heartbeat.mjs")) {
      add("heartbeat must execute the versioned heartbeat CLI")
    }
    hasBindMount("heartbeat", heartbeat, "/opt/portfolio/infra/alerting", "/app/alerting")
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
  for (const variable of REQUIRED_DIGEST_IMAGE_VARS) {
    if (!source.includes(`\${${variable}:?`)) {
      errors.push(`production Compose must require the pinned digest variable ${variable} with :?`)
    }
    if (source.includes(`\${${variable}:-`)) {
      errors.push(`production Compose must not provide a default digest for ${variable}`)
    }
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
