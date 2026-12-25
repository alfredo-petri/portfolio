import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, it } from "node:test"

import {
  developmentCompose,
  FIXTURE_ENV,
  productionCompose,
  productionSource,
  type ComposeNetwork,
  type ComposeService,
  type RenderedCompose,
} from "../helpers/compose.mts"
import {
  developmentComposeErrors,
  productionComposeErrors,
  productionSourceErrors,
} from "../../validate.mts"

const clone = <T,>(value: T): T => structuredClone(value)

const service = (config: RenderedCompose, name: string): ComposeService => {
  const value = config.services[name]
  assert.ok(value, `missing service ${name}`)
  return value
}

const network = (config: RenderedCompose, name: string): ComposeNetwork => {
  const value = config.networks?.[name]
  assert.ok(value, `missing network ${name}`)
  return value
}

const environment = (target: ComposeService): Record<string, string | null | undefined> => {
  assert.ok(target.environment, "missing environment")
  return target.environment
}

const networksOf = (target: ComposeService): Record<string, unknown> => {
  assert.ok(target.networks, "missing service networks")
  return target.networks
}

describe("production Compose validation (T02/T07/T44)", () => {
  it("fails first: a production Compose with ports: is refused, even on loopback", () => {
    for (const ports of [
      ["5432:5432"],
      ["127.0.0.1:5432:5432"],
      ["127.0.0.1::5432"],
      ["[::1]:5432:5432"],
    ]) {
      const config = productionCompose({
        postgres: { ports },
      })
      const errors = productionComposeErrors(config)
      assert.ok(
        errors.some((error) => /port/i.test(error)),
        `ports ${ports.join(", ")} must be refused, got: ${JSON.stringify(errors)}`
      )
      assert.deepEqual(
        productionComposeErrors(productionCompose()),
        [],
        "the committed production Compose must be valid"
      )
    }
  })

  it("keeps the production source free of literals, builds and exposed ports", () => {
    const source = productionSource()
    assert.deepEqual(productionSourceErrors(source), [])
    assert.match(source, /PORTFOLIO_POSTGRES_ADMIN_PASSWORD:\?/)
    assert.match(source, /PORTFOLIO_API_IMAGE:\?/)
    assert.match(source, /SERVICE_COMMIT_SHA:\?/)
    assert.doesNotMatch(source, /image:\s*\S+:latest\b/)
  })

  it("rejects a mutable tag, a missing digest or a missing required service", () => {
    const config = clone(productionCompose())
    service(config, "api-a").image = "ghcr.io/alfredo-petri/portfolio-api:latest"
    assert.ok(productionComposeErrors(config).some((error) => /digest/.test(error)))
    const missing = clone(productionCompose())
    delete missing.services["local-retention"]
    assert.ok(productionComposeErrors(missing).some((error) => /local-retention/.test(error)))
  })

  it("requires internal:true + gateway_mode_ipv4=isolated and the class labels on service networks", () => {
    const internal = clone(productionCompose())
    network(internal, "net-api-pg").internal = false
    assert.ok(productionComposeErrors(internal).some((error) => /net-api-pg.*internal/.test(error)))
    const gateway = clone(productionCompose())
    delete network(gateway, "net-api-pg").driver_opts
    assert.ok(productionComposeErrors(gateway).some((error) => /gateway_mode_ipv4/.test(error)))
    const label = clone(productionCompose())
    const signozLabel = network(label, "net-signoz").labels
    assert.ok(signozLabel)
    signozLabel["io.portfolio.network.class"] = "egress"
    assert.ok(productionComposeErrors(label).some((error) => /net-signoz.*label/.test(error)))
  })

  it("keeps egress networks non-internal and labeled with their own destination", () => {
    for (const name of [
      "net-egress-api",
      "net-egress-alerts",
      "net-egress-r2",
      "net-egress-heartbeat",
    ]) {
      const config = clone(productionCompose())
      network(config, name).internal = true
      assert.ok(
        productionComposeErrors(config).some((error) =>
          new RegExp(`${name}.*internal`).test(error)
        ),
        `${name} must not be internal:true`
      )
      const destination = clone(productionCompose())
      const labels = network(destination, name).labels
      assert.ok(labels)
      labels["io.portfolio.network.destination"] = "other"
      assert.ok(
        productionComposeErrors(destination).some((error) =>
          new RegExp(`${name}.*destination`).test(error)
        ),
        `${name} must require its destination label`
      )
    }
  })

  it("rejects cross-service network leaks, web backend networks and host networking", () => {
    const leak = clone(productionCompose())
    networksOf(service(leak, "api-a"))["net-egress-r2"] = {}
    assert.ok(productionComposeErrors(leak).some((error) => /api-a networks/.test(error)))
    const web = clone(productionCompose())
    service(web, "web-a").network_mode = "bridge"
    assert.ok(productionComposeErrors(web).some((error) => /web-a.*none/.test(error)))
    const host = clone(productionCompose())
    service(host, "worker").network_mode = "host"
    assert.ok(productionComposeErrors(host).some((error) => /host networking/.test(error)))
  })

  it("enforces non-root UIDs, read-only rootfs, dropped capabilities and no-new-privileges", () => {
    const uid = clone(productionCompose())
    service(uid, "api-a").user = "0:0"
    assert.ok(productionComposeErrors(uid).some((error) => /api-a must run as user/.test(error)))
    const rootfs = clone(productionCompose())
    service(rootfs, "web-a").read_only = false
    assert.ok(productionComposeErrors(rootfs).some((error) => /web-a.*read-only/.test(error)))
    const caps = clone(productionCompose())
    service(caps, "worker").cap_drop = []
    assert.ok(productionComposeErrors(caps).some((error) => /worker.*capabilities/.test(error)))
    const privileges = clone(productionCompose())
    service(privileges, "rum-a").security_opt = []
    assert.ok(
      productionComposeErrors(privileges).some((error) => /rum-a.*no-new-privileges/.test(error))
    )
    const privileged = clone(productionCompose())
    service(privileged, "postgres").privileged = true
    assert.ok(productionComposeErrors(privileged).some((error) => /privileged/.test(error)))
  })

  it("binds the sockets in a/b slots to their service directory and validates the production env", () => {
    const slot = clone(productionCompose())
    environment(service(slot, "api-a"))["API_SOCKET_PATH"] = "/run/portfolio/api/b.sock"
    assert.ok(productionComposeErrors(slot).some((error) => /API_SOCKET_PATH/.test(error)))
    const tcp = clone(productionCompose())
    environment(service(tcp, "api-a"))["PORT"] = "3000"
    assert.ok(productionComposeErrors(tcp).some((error) => /must not set PORT/.test(error)))
    const otel = clone(productionCompose())
    environment(service(otel, "web-a"))["OTEL_EXPORTER_OTLP_ENDPOINT"] =
      "http://signoz-otel-collector:4318"
    assert.ok(productionComposeErrors(otel).some((error) => /must not receive an OTLP/.test(error)))
    const volume = clone(productionCompose())
    service(volume, "web-a").volumes = []
    assert.ok(productionComposeErrors(volume).some((error) => /bind-mount/.test(error)))
    const health = clone(productionCompose())
    service(health, "postgres").healthcheck = {}
    assert.ok(productionComposeErrors(health).some((error) => /healthcheck/.test(error)))
    const grace = clone(productionCompose())
    service(grace, "worker").stop_grace_period = "10s"
    assert.ok(productionComposeErrors(grace).some((error) => /stop_grace_period/.test(error)))
  })

  it("requires the local retention one-shot on the PostgreSQL network without ports or host Node", () => {
    const retention = clone(productionCompose())
    networksOf(service(retention, "local-retention"))["net-egress-r2"] = {}
    assert.ok(
      productionComposeErrors(retention).some((error) => /local-retention networks/.test(error))
    )
    const command = clone(productionCompose())
    service(command, "local-retention").command = ["-e", "1"]
    assert.ok(productionComposeErrors(command).some((error) => /prune-local-backups/.test(error)))
    const port = clone(productionCompose())
    service(port, "local-retention").ports = ["8080:8080"]
    assert.ok(productionComposeErrors(port).some((error) => /port/i.test(error)))
  })

  it("validates the development Compose: pinned PostgreSQL 18 on loopback and dev services", () => {
    const config = developmentCompose()
    assert.deepEqual(developmentComposeErrors(config), [])
    const exposed = clone(config)
    service(exposed, "api").ports = [{ host_ip: "0.0.0.0", published: "3000", target: 3000 }]
    assert.ok(developmentComposeErrors(exposed).some((error) => /api.*loopback/.test(error)))
    const workerPort = clone(config)
    service(workerPort, "worker").ports = [
      { host_ip: "127.0.0.1", published: "9464", target: 9464 },
    ]
    assert.ok(developmentComposeErrors(workerPort).some((error) => /worker.*port/.test(error)))
    const tag = clone(config)
    service(tag, "postgres").image = "postgres:18-alpine"
    assert.ok(developmentComposeErrors(tag).some((error) => /pinned PostgreSQL 18/.test(error)))
  })
})

describe("production Compose hardening additions (review round 1)", () => {
  const source = productionSource()

  it("uses the pinned operations job image with PostgreSQL tools and no host bind for operations code", () => {
    assert.match(source, /PORTFOLIO_OPERATIONS_IMAGE:\?/)
    const config = productionCompose()
    for (const job of [
      "local-retention",
      "backup",
      "erasure-export",
      "config-upload",
      "backup-verify",
      "heartbeat",
    ]) {
      assert.equal(
        service(config, job).image,
        FIXTURE_ENV.PORTFOLIO_OPERATIONS_IMAGE,
        `${job} must use the pinned operations job image`
      )
      assert.doesNotMatch(
        JSON.stringify(service(config, job).volumes ?? []),
        /\/opt\/portfolio\/operations/,
        `${job} must not depend on host-mounted operations code`
      )
    }
    const backup = service(config, "backup")
    assert.ok(
      Array.isArray(backup.volumes) &&
        backup.volumes.some(
          (mount) =>
            (mount as { source?: string }).source === "/var/lib/portfolio/backups" &&
            (mount as { target?: string }).target === "/var/lib/portfolio/backups"
        ),
      "backup must mount the tmpfiles-owned backups directory"
    )
  })

  it("keeps the documentation image variables in sync with the Compose source", () => {
    const docs = readFileSync(
      resolve(import.meta.dirname, "../../../../aicontext/infraestrutura.md"),
      "utf8"
    )
    const line = docs
      .split("\n")
      .find((entry) => entry.includes("compose.production.yml") && entry.includes("_IMAGE"))
    assert.ok(line, "infrastructure guide must list Compose image variables")
    for (const name of line.match(/[A-Z][A-Z0-9_]*_IMAGE/g) ?? []) {
      assert.ok(
        source.includes(`${name}:?`) || source.includes(`${name}:-`),
        `docs cite ${name} without Compose usage`
      )
    }
    assert.ok(line.includes("PORTFOLIO_OPERATIONS_IMAGE"))
  })

  it("requires ClickHouse credentials to render production Compose", () => {
    assert.throws(
      () => productionCompose({}, { SIGNOZ_CLICKHOUSE_PASSWORD: "" }),
      /SIGNOZ_CLICKHOUSE_PASSWORD/
    )
    assert.throws(
      () => productionCompose({}, { SIGNOZ_CLICKHOUSE_USER: "" }),
      /SIGNOZ_CLICKHOUSE_USER/
    )
    const config = productionCompose()
    const clickhouse = service(config, "signoz-clickhouse")
    assert.equal(clickhouse.environment?.["CLICKHOUSE_USER"], FIXTURE_ENV.SIGNOZ_CLICKHOUSE_USER)
    assert.equal(
      clickhouse.environment?.["CLICKHOUSE_PASSWORD"],
      FIXTURE_ENV.SIGNOZ_CLICKHOUSE_PASSWORD
    )
    const missing = clone(productionCompose())
    delete environment(service(missing, "signoz-clickhouse"))["CLICKHOUSE_PASSWORD"]
    assert.ok(
      productionComposeErrors(missing).some((error) =>
        /clickhouse.*password|CLICKHOUSE_PASSWORD/i.test(error)
      )
    )
  })

  it("declares explicit resource limits for every production service", () => {
    const config = productionCompose()
    for (const name of Object.keys(config.services)) {
      const limits = (
        service(config, name).deploy as
          | { resources?: { limits?: { cpus?: unknown; memory?: unknown } } }
          | undefined
      )?.resources?.limits
      assert.ok(limits?.cpus !== undefined && limits.cpus !== "", `${name} needs a CPU limit`)
      assert.ok(limits.memory !== undefined && limits.memory !== "", `${name} needs a memory limit`)
    }
    const missing = clone(productionCompose())
    delete service(missing, "worker").deploy
    assert.ok(
      productionComposeErrors(missing).some((error) => /worker.*limit/i.test(error)),
      "removing a limit must be rejected"
    )
  })

  it("catches build, IPv6, init and logging mutations", () => {
    const build = clone(productionCompose())
    service(build, "api-a").build = { context: "." }
    assert.ok(productionComposeErrors(build).some((error) => /build/.test(error)))
    const ipv6 = clone(productionCompose())
    network(ipv6, "net-api-pg").enable_ipv6 = true
    assert.ok(productionComposeErrors(ipv6).some((error) => /IPv6/.test(error)))
    const init = clone(productionCompose())
    service(init, "worker").init = false
    assert.ok(productionComposeErrors(init).some((error) => /init/.test(error)))
    const logs = clone(productionCompose())
    service(logs, "web-a").logging = {
      driver: "json-file",
      options: { "max-size": "50m", "max-file": "5" },
    }
    assert.ok(productionComposeErrors(logs).some((error) => /10 MB/.test(error)))
  })
})

describe("production Compose hardening additions (review round 2)", () => {
  it("pins the daily backup service to the external R2 CLI and keeps the job private", () => {
    const config = productionCompose()
    const backup = service(config, "backup")
    assert.ok(
      Array.isArray(backup.command) &&
        backup.command.some((part) => String(part).includes("external-backup")),
      "the rendered backup service must run the external backup CLI"
    )
    assert.equal(backup.environment?.["PORTFOLIO_BACKUP_KIND"], undefined)
    assert.equal(
      backup.environment?.["PORTFOLIO_TEMP_DIRECTORY"],
      "/var/lib/portfolio/backups/.tmp"
    )
    const wrongCommand = clone(productionCompose())
    service(wrongCommand, "backup").command = ["dist/cli/local-backup.js"]
    assert.ok(
      productionComposeErrors(wrongCommand).some((error) => /backup.*external-backup/.test(error)),
      "a local backup command must fail validation"
    )
    const wrongTemp = clone(productionCompose())
    environment(service(wrongTemp, "backup"))["PORTFOLIO_TEMP_DIRECTORY"] = "/tmp"
    assert.ok(
      productionComposeErrors(wrongTemp).some((error) => /backup.*temporary/.test(error)),
      "a public temporary directory must fail validation"
    )
    const wrongLock = clone(productionCompose())
    delete environment(service(wrongLock, "backup"))["PORTFOLIO_BACKUP_DIRECTORY"]
    assert.ok(
      productionComposeErrors(wrongLock).some((error) => /backup.*shared lock/.test(error)),
      "a backup without the shared local retention lock directory must fail validation"
    )
    const localKind = clone(productionCompose())
    environment(service(localKind, "backup"))["PORTFOLIO_BACKUP_KIND"] = "manual"
    assert.ok(
      productionComposeErrors(localKind).some((error) =>
        /backup.*PORTFOLIO_BACKUP_KIND/.test(error)
      ),
      "the external backup service must not keep the local backup kind"
    )
  })

  it("requires the erasure export and config upload job CLIs with confined mounts", () => {
    const config = productionCompose()
    const erasure = service(config, "erasure-export")
    assert.ok(
      Array.isArray(erasure.command) &&
        erasure.command.some((part) => String(part).includes("erasure-export"))
    )
    const upload = service(config, "config-upload")
    assert.ok(
      Array.isArray(upload.command) &&
        upload.command.some((part) => String(part).includes("upload-config"))
    )
    assert.equal(
      upload.environment?.["PORTFOLIO_CONFIG_PAYLOAD_FILE"],
      "/run/portfolio-config/config-payload.json"
    )
    const wrongUpload = clone(productionCompose())
    service(wrongUpload, "config-upload").command = ["dist/cli/local-backup.js"]
    assert.ok(
      productionComposeErrors(wrongUpload).some((error) =>
        /config-upload.*upload-config/.test(error)
      )
    )
    const writable = clone(productionCompose())
    service(writable, "config-upload").volumes = [
      {
        type: "bind",
        source: "/etc/portfolio/config-payload.json",
        target: "/run/portfolio-config/config-payload.json",
        read_only: false,
      },
    ]
    assert.ok(
      productionComposeErrors(writable).some((error) => /config-upload.*read-only/.test(error))
    )
    const retention = clone(productionCompose())
    delete environment(service(retention, "local-retention"))[
      "PORTFOLIO_ERASURE_DESTINATION_DIRECTORY"
    ]
    assert.ok(
      productionComposeErrors(retention).some((error) => /local-retention.*erasures/.test(error))
    )
  })

  it("sets no-new-privileges on postgres as on every service", () => {
    const config = productionCompose()
    assert.ok(
      service(config, "postgres").security_opt?.some((option) =>
        /^no-new-privileges(?::true)?$/i.test(option)
      ),
      "postgres must set no-new-privileges"
    )
    const postgres = clone(productionCompose())
    delete service(postgres, "postgres").security_opt
    assert.ok(
      productionComposeErrors(postgres).some((error) => /postgres.*no-new-privileges/i.test(error)),
      "removing no-new-privileges from postgres must fail validation"
    )
  })
})
describe("production Compose hardening additions (P3m review round 3)", () => {
  it("rejects a mounted docker socket, added capabilities, host PID and unconfined seccomp", () => {
    const dockerSocket = clone(productionCompose())
    service(dockerSocket, "api-a").volumes = [
      {
        type: "bind",
        source: "/var/run/docker.sock",
        target: "/var/run/docker.sock",
        read_only: true,
      },
    ]
    assert.ok(
      productionComposeErrors(dockerSocket).some((error) => /docker\.sock/i.test(error)),
      "mounting the Docker daemon socket must fail validation"
    )
    const capAdd = clone(productionCompose())
    ;(service(capAdd, "worker") as Record<string, unknown>).cap_add = ["NET_ADMIN"]
    assert.ok(
      productionComposeErrors(capAdd).some((error) => /cap_add/i.test(error)),
      "cap_add must fail validation"
    )
    const pid = clone(productionCompose())
    ;(service(pid, "api-a") as Record<string, unknown>).pid = "host"
    assert.ok(
      productionComposeErrors(pid).some((error) => /pid/i.test(error)),
      "pid: host must fail validation"
    )
    const seccomp = clone(productionCompose())
    service(seccomp, "worker").security_opt = ["no-new-privileges:true", "seccomp:unconfined"]
    assert.ok(
      productionComposeErrors(seccomp).some((error) => /seccomp/i.test(error)),
      "seccomp:unconfined must fail validation"
    )
  })

  it("requires a persistent postgres volume and a worker OTLP endpoint", () => {
    const postgres = clone(productionCompose())
    service(postgres, "postgres").volumes = []
    assert.ok(
      productionComposeErrors(postgres).some((error) => /postgres.*volume/i.test(error)),
      "postgres without a volume must fail validation"
    )
    const worker = clone(productionCompose())
    delete environment(service(worker, "worker"))["OTEL_EXPORTER_OTLP_ENDPOINT"]
    assert.ok(
      productionComposeErrors(worker).some((error) => /worker.*OTLP/i.test(error)),
      "worker without OTLP must fail validation"
    )
  })

  it("requires :? digest variables and rejects a default digest for the worker image", () => {
    const source = productionSource()
    const mutated = source.replace(
      "${PORTFOLIO_WORKER_IMAGE:?set the pinned worker image}",
      "${PORTFOLIO_WORKER_IMAGE:-ghcr.io/alfredo-petri/portfolio-worker@sha256:" +
        "a".repeat(64) +
        "}"
    )
    assert.notEqual(mutated, source)
    assert.ok(
      productionSourceErrors(mutated).some((error) => /PORTFOLIO_WORKER_IMAGE/.test(error)),
      "a default digest instead of :? must fail validation"
    )
    const missing = source.replace(/\$\{SIGNOZ_UI_IMAGE:\?[^}]+\}/, "")
    assert.notEqual(missing, source)
    assert.ok(
      productionSourceErrors(missing).some((error) => /SIGNOZ_UI_IMAGE/.test(error)),
      "a missing required image variable must fail validation"
    )
  })
})

describe("production Compose allowlists (P3s review round 1)", () => {
  const rejected = (
    overrides: Record<string, Partial<ComposeService>>,
    pattern: RegExp,
    label: string
  ): void => {
    const errors = productionComposeErrors(productionCompose(overrides))
    assert.ok(
      errors.some((error) => pattern.test(error)),
      `${label} must be refused, got: ${JSON.stringify(errors)}`
    )
  }

  it("refuses every mount that is not in the reviewed list", () => {
    for (const source of ["/var/run", "/run", "/", "/var/run/docker.sock"]) {
      rejected(
        { worker: { volumes: [{ type: "bind", source, target: "/host", read_only: true }] } },
        new RegExp(`worker must not mount bind ${source} at /host`),
        `bind of ${source}`
      )
    }
    rejected(
      {
        "api-a": {
          volumes: [
            {
              type: "bind",
              source: "/run/portfolio/api",
              target: "/run/portfolio/api",
              bind: { propagation: "shared" },
            },
          ],
        },
      },
      /api-a must not mount .* with extra options/,
      "shared propagation"
    )
  })

  it("refuses a known volume that points to the host through its driver options", () => {
    const config = clone(productionCompose())
    assert.ok(config.volumes)
    config.volumes["postgres-data"] = {
      name: "portfolio_postgres-data",
      driver: "local",
      driver_opts: { type: "none", o: "bind", device: "/var/run/docker.sock" },
    }
    assert.ok(
      productionComposeErrors(config).some((error) => /postgres-data.*driver_opts/.test(error))
    )
    const extra = clone(productionCompose())
    assert.ok(extra.volumes)
    extra.volumes["host-data"] = {}
    assert.ok(productionComposeErrors(extra).some((error) => /unexpected volume/.test(error)))
  })

  it("refuses service options outside the reviewed list", () => {
    const options: Record<string, unknown> = {
      use_api_socket: true,
      ipc: "host",
      pid: "host",
      uts: "host",
      userns_mode: "host",
      cgroup: "host",
      devices: ["/dev/kmsg:/dev/kmsg"],
      cap_add: ["SYS_ADMIN"],
      group_add: ["docker"],
      volumes_from: ["postgres"],
      extra_hosts: ["host.docker.internal:host-gateway"],
      dns: ["192.0.2.1"],
      sysctls: { "net.ipv4.ip_forward": "1" },
    }
    for (const [option, value] of Object.entries(options)) {
      rejected(
        { worker: { [option]: value } },
        new RegExp(`worker must not set ${option}\\b`),
        option
      )
    }
    rejected(
      {
        worker: {
          deploy: {
            resources: { reservations: { devices: [{ capabilities: ["gpu"], count: 1 }] } },
          },
        },
      },
      /worker must not reserve host resources or devices/,
      "device reservation"
    )
  })

  it("refuses every security option but no-new-privileges", () => {
    for (const option of [
      "seccomp:unconfined",
      "seccomp=unconfined",
      "apparmor:unconfined",
      "apparmor=unconfined",
      "systempaths=unconfined",
      "label:disable",
      "no-new-privileges:false",
    ]) {
      rejected({ worker: { security_opt: [option] } }, /worker security_opt accepts only/, option)
    }
  })

  it("accepts an image only from a required variable or a pinned upstream default", () => {
    const source = productionSource()
    const required = "${PORTFOLIO_WORKER_IMAGE:?set the pinned worker image}"
    const digest = `ghcr.io/x/y@sha256:${"a".repeat(64)}`
    for (const reference of [
      `\${PORTFOLIO_WORKER_IMAGE-${digest}}`,
      `\${PORTFOLIO_WORKER_IMAGE:-${digest}}`,
      `\${PORTFOLIO_WORKER_IMAGE:+${digest}}`,
      `\${PORTFOLIO_WORKER_IMAGE?unset only}`,
      "$PORTFOLIO_WORKER_IMAGE",
      digest,
    ]) {
      // Another service keeps the required form, so the presence of the variable is not enough.
      const mutated = source.replace(required, reference).concat(`# ${required}\n`)
      assert.ok(
        productionSourceErrors(mutated).some((error) => error.includes(reference)),
        `${reference} must be refused`
      )
    }
    const mutable = source.replace(/(PORTFOLIO_NODE_IMAGE:-node:26-bookworm-slim)@sha256:\w+/, "$1")
    assert.notEqual(mutable, source)
    assert.ok(productionSourceErrors(mutable).some((error) => /image reference/.test(error)))
  })

  it("keeps the product independent of the telemetry", () => {
    for (const condition of ["service_started", "service_healthy"]) {
      rejected(
        { "api-a": { depends_on: { "signoz-otel-collector": { condition } } } },
        /api-a must not depend on the telemetry/,
        `api-a waiting for ${condition}`
      )
    }
    rejected(
      {
        "signoz-otel-collector": {
          depends_on: { "signoz-clickhouse": { condition: "service_healthy", required: true } },
        },
      },
      /signoz-otel-collector must depend on signoz-clickhouse with required: false/,
      "a required telemetry dependency"
    )
  })

  it("requires the firewall gate in every networked container", () => {
    const config = productionCompose()
    for (const [name, target] of Object.entries(config.services)) {
      if (Object.keys(target.networks ?? {}).length === 0) continue
      const mutated = clone(config)
      service(mutated, name).volumes = (target.volumes as { target: string }[]).filter(
        (mount) => mount.target !== "/run/portfolio-firewall"
      )
      assert.ok(
        productionComposeErrors(mutated).some((error) => error.includes("portfolio-firewall")),
        `${name} without the firewall gate must be refused`
      )
    }
  })

  it("runs SELECT 1 with a deadline on postgres and gives the heartbeat no database credential", () => {
    const weak = clone(productionCompose())
    service(weak, "postgres").healthcheck = { test: ["CMD-SHELL", "pg_isready -h 127.0.0.1"] }
    assert.ok(productionComposeErrors(weak).some((error) => /postgres.*SELECT 1/.test(error)))
    const heartbeat = clone(productionCompose())
    service(heartbeat, "heartbeat").environment = { DATABASE_URL: "postgres://user:x@postgres/db" }
    assert.ok(
      productionComposeErrors(heartbeat).some((error) => /heartbeat.*credential/.test(error))
    )
  })
})
