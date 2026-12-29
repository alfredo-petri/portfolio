import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, it } from "node:test"

import {
  developmentCompose,
  FIXTURE_ENV,
  productionCompose,
  productionReferences,
  productionSource,
  type ComposeNetwork,
  type ComposeService,
  type RenderedCompose,
} from "../helpers/compose.mts"
import {
  developmentComposeErrors,
  productionComposeErrors,
  productionImageErrors,
  productionReferenceErrors,
  productionSourceErrors,
} from "../../validate.mts"
import type { InspectedImage } from "../../../deploy/image-content.mts"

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

  it("takes every image, secret and host variable from the expected reference", () => {
    assert.deepEqual(productionReferenceErrors(productionReferences()), [])
  })

  it("rejects a mutable tag, a missing digest or a missing required service", () => {
    const config = clone(productionCompose())
    service(config, "api-a").image = "ghcr.io/alfredo-petri/portfolio-api:latest"
    assert.ok(productionComposeErrors(config).some((error) => /digest/.test(error)))
    const missing = clone(productionCompose())
    delete missing.services["local-retention"]
    assert.ok(productionComposeErrors(missing).some((error) => /local-retention/.test(error)))
  })

  it("refuses the image with test content, by its name and by the image that it resolves to (CA-40)", () => {
    const pinned = (name: string, fill: string) =>
      `ghcr.io/alfredo-petri/${name}@sha256:${fill.repeat(64)}`
    const errorsWith = (image: string) =>
      productionComposeErrors(productionCompose({}, { PORTFOLIO_WEB_IMAGE: image }))
    assert.deepEqual(errorsWith(pinned("portfolio-web", "a")), [])
    assert.deepEqual(errorsWith(pinned("portfolio-web-test-content", "a")), [
      "service web-a must not run the image with test content",
      "service web-b must not run the image with test content",
    ])
    // Only the host variable decides the image, so the file itself cannot name it either.
    const named = productionSource().replace(
      /\$\{PORTFOLIO_WEB_IMAGE:[^}]*\}/,
      pinned("portfolio-web-test-content", "a")
    )
    assert.notEqual(named, productionSource())
    assert.ok(productionReferenceErrors(productionReferences(named)).length > 0)
    // A label of the service is not the label of the image, and production accepts none of them.
    const labelled = productionCompose({
      "web-b": { labels: { "io.portfolio.content": "test" } },
    })
    assert.deepEqual(productionComposeErrors(labelled), ["service web-b must not set labels"])

    // What the render cannot show is in the image that Docker finds for each reference.
    const config = productionCompose()
    const clean = Object.fromEntries(
      Object.entries(config.services).map(([, { image = "" }]) => [
        image,
        { digests: [image], labels: { "org.opencontainers.image.title": "portfolio" } },
      ])
    )
    const web = service(config, "web-a").image ?? ""
    const errorsFor = (image: InspectedImage | undefined) =>
      productionImageErrors(config, (reference) => (reference === web ? image : clean[reference]))
    assert.deepEqual(errorsFor(clean[web]), [])
    for (const [image, cause] of [
      [undefined, "was not inspected"],
      [
        { digests: [web], labels: { "io.portfolio.content": "test" } },
        "has test content (label io.portfolio.content)",
      ],
      // The labels of another image say nothing about the one that would run.
      [
        { digests: [pinned("portfolio-web", "b")], labels: {} },
        "does not have the digest of its reference",
      ],
    ] as const) {
      assert.deepEqual(errorsFor(image), [
        `service web-a: image ${web} ${cause}`,
        `service web-b: image ${web} ${cause}`,
      ])
    }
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
    assert.ok(productionComposeErrors(ipv6).some((error) => /enable_ipv6/.test(error)))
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

  it("versions the local backups with only the networks, mounts and secrets of each kind", () => {
    const config = productionCompose()
    const references = productionReferences()
    for (const [name, kind, networks] of [
      ["local-backup", "manual", ["net-migration-pg"]],
      ["pre-migration-backup", "pre-migration", ["net-egress-r2", "net-migration-pg"]],
    ] as const) {
      const job = service(config, name)
      assert.deepEqual(job.command, ["dist/cli/local-backup.js"])
      assert.deepEqual(Object.keys(networksOf(job)).sort(), networks)
      assert.deepEqual(
        (job.volumes as { source: string }[]).map(({ source }) => source),
        [
          "/run/portfolio-firewall/loaded",
          "/var/lib/portfolio/backups",
          "/var/lib/portfolio/erasures",
        ]
      )
      // The manual one has no route to R2, and its own file keeps the R2 credential away from it.
      assert.deepEqual(service(references, name).env_file, [
        { path: `/etc/portfolio/${name}.env`, required: false },
      ])
      const refused = (change: (job: ComposeService) => void, pattern: RegExp): void => {
        const mutated = clone(config)
        change(service(mutated, name))
        const errors = productionComposeErrors(mutated)
        assert.ok(
          errors.some((error) => error.includes(name) && pattern.test(error)),
          `${name}: ${pattern} in ${JSON.stringify(errors)}`
        )
      }
      const other = kind === "manual" ? "pre-migration" : "manual"
      refused((job) => (environment(job)["PORTFOLIO_BACKUP_KIND"] = other), /BACKUP_KIND/)
      refused((job) => delete environment(job)["PORTFOLIO_BACKUP_KIND"], /BACKUP_KIND/)
      refused((job) => (environment(job)["PORTFOLIO_BACKUP_DIRECTORY"] = "/tmp"), /backups/)
      refused(
        (job) => delete environment(job)["PORTFOLIO_ERASURE_DESTINATION_DIRECTORY"],
        /erasures/
      )
      refused((job) => (job.command = ["dist/cli/external-backup.js"]), /local-backup CLI/)
      refused((job) => (networksOf(job)["net-egress-api"] = {}), /networks must be exactly/)
      refused((job) => (job.user = "0:0"), /must run as user/)
      refused((job) => (job.restart = "always"), /must not restart/)
      refused((job) => delete job.profiles, /jobs profile/)
      refused((job) => delete job.depends_on, /postgres being healthy/)
    }
  })

  it("gives the manual backup no R2 credential, even from an old host file", () => {
    const names = [
      "PORTFOLIO_R2_ENDPOINT",
      "PORTFOLIO_R2_BUCKET",
      "PORTFOLIO_R2_ACCESS_KEY_ID",
      "PORTFOLIO_R2_SECRET_ACCESS_KEY",
    ]
    const config = productionCompose()
    const manual = service(config, "local-backup")
    assert.deepEqual(manual.entrypoint, [
      "/usr/bin/env",
      ...names.flatMap((name) => ["-u", name]),
      "node",
    ])
    for (const name of names) {
      assert.equal(manual.environment?.[name], null, `${name} must unset what env_file brings`)
    }
    for (const name of names) {
      for (const [label, change] of [
        ["removed", (job: ComposeService) => delete job.environment?.[name]],
        [
          "empty",
          (job: ComposeService) => {
            if (job.environment) job.environment[name] = ""
          },
        ],
        [
          "from the host",
          (job: ComposeService) => {
            if (job.environment) job.environment[name] = null
            job.entrypoint = (job.entrypoint as string[]).filter(
              (item, index, all) => !(item === "-u" && all[index + 1] === name)
            )
          },
        ],
      ] as const) {
        const mutated = clone(config)
        change(service(mutated, "local-backup"))
        assert.ok(
          productionComposeErrors(mutated).some((error) => error.startsWith("local-backup")),
          `${name} ${label} must be refused`
        )
      }
    }
    // The old file may still say pre-migration: the job stays manual.
    const kind = clone(config)
    environment(service(kind, "local-backup"))["PORTFOLIO_BACKUP_KIND"] = "pre-migration"
    assert.ok(
      productionComposeErrors(kind).some((error) =>
        /local-backup must set PORTFOLIO_BACKUP_KIND/.test(error)
      )
    )
  })

  it("starts PostgreSQL through the lock of the volume and mounts its script read-only", () => {
    const config = productionCompose()
    const postgres = service(config, "postgres")
    assert.deepEqual(postgres.entrypoint, [
      "/bin/sh",
      "/usr/local/libexec/portfolio/postgres-lock.sh",
    ])
    const lock = {
      type: "bind",
      source: "/opt/portfolio/infra/compose/postgres-lock.sh",
      target: "/usr/local/libexec/portfolio/postgres-lock.sh",
      read_only: true,
    }
    assert.ok(
      (postgres.volumes as Record<string, unknown>[]).some(
        (mount) =>
          mount.source === lock.source && mount.target === lock.target && mount.read_only === true
      ),
      "postgres must mount the lock script read-only"
    )
    for (const [label, change] of [
      ["without the entrypoint", (job: ComposeService) => delete job.entrypoint],
      [
        "with the image entrypoint",
        (job: ComposeService) => {
          job.entrypoint = undefined
        },
      ],
      [
        "with a writable script",
        (job: ComposeService) => {
          job.volumes = (job.volumes as Record<string, unknown>[]).map((mount) =>
            mount.target === lock.target ? { ...mount, read_only: false } : mount
          )
        },
      ],
      [
        "without the script",
        (job: ComposeService) => {
          job.volumes = (job.volumes as Record<string, unknown>[]).filter(
            (mount) => mount.target !== lock.target
          )
        },
      ],
    ] as const) {
      const mutated = clone(config)
      change(service(mutated, "postgres"))
      assert.ok(
        productionComposeErrors(mutated).some((error) => /postgres.*lock/i.test(error)),
        `${label} must be refused`
      )
    }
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
    config.volumes["signoz-metadata-data"] = {
      name: "portfolio_signoz-metadata-data",
      driver: "local",
      driver_opts: { type: "none", o: "bind", device: "/var/run/docker.sock" },
    }
    assert.ok(
      productionComposeErrors(config).some((error) =>
        /signoz-metadata-data.*driver_opts/.test(error)
      )
    )
    const extra = clone(productionCompose())
    assert.ok(extra.volumes)
    extra.volumes["host-data"] = {}
    assert.ok(productionComposeErrors(extra).some((error) => /unexpected volume/.test(error)))
  })

  it("never creates the database volume and takes its name only from the host", () => {
    const name = "portfolio_postgres-data"
    assert.deepEqual(productionCompose().volumes?.["postgres-data"], { name, external: true })
    const restored = productionCompose({}, { PORTFOLIO_POSTGRES_VOLUME: "portfolio-restored" })
    assert.deepEqual(productionComposeErrors(restored), [])
    assert.deepEqual(restored.volumes?.["postgres-data"], {
      name: "portfolio-restored",
      external: true,
    })
    for (const definition of [
      { name },
      { name, external: false },
      { name, external: true, driver: "local" },
      { name: "portfolio_signoz-metadata-data", external: true },
      { name: "database-of-another-project", external: true },
    ]) {
      const config = clone(productionCompose())
      assert.ok(config.volumes)
      config.volumes["postgres-data"] = definition
      assert.ok(
        productionComposeErrors(config).some((error) => /^volume postgres-data /.test(error)),
        JSON.stringify(definition)
      )
    }
    const missing = clone(productionCompose())
    delete missing.volumes?.["postgres-data"]
    assert.ok(
      productionComposeErrors(missing).some((error) => /^volume postgres-data /.test(error))
    )
    for (const reference of [
      name,
      "${PORTFOLIO_POSTGRES_VOLUME}",
      "${PORTFOLIO_POSTGRES_VOLUME-portfolio_postgres-data}",
      "${PORTFOLIO_POSTGRES_VOLUME:-portfolio-other}",
      "${PORTFOLIO_NET_PREFIX:-portfolio}_postgres-data",
    ]) {
      const config = clone(productionReferences())
      assert.ok(config.volumes)
      config.volumes["postgres-data"] = { name: reference, external: true }
      assert.ok(
        productionReferenceErrors(config).some((error) => /volumes?.postgres-data/.test(error)),
        reference
      )
    }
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

  const workerImage = "image: ${PORTFOLIO_WORKER_IMAGE:?set the pinned worker image}"
  const refusedSource = (replacement: string, pattern: RegExp, label: string): void => {
    const source = productionSource()
    const mutated = source.replace(workerImage, replacement)
    assert.notEqual(mutated, source)
    const errors = productionReferenceErrors(productionReferences(mutated))
    assert.ok(
      errors.some((error) => pattern.test(error)),
      `${label} must be refused, got: ${JSON.stringify(errors)}`
    )
  }

  it("accepts an image only from its own required variable or a pinned upstream default", () => {
    const digest = `ghcr.io/x/y@sha256:${"a".repeat(64)}`
    for (const reference of [
      `\${PORTFOLIO_WORKER_IMAGE-${digest}}`,
      `\${PORTFOLIO_WORKER_IMAGE:-${digest}}`,
      `\${PORTFOLIO_WORKER_IMAGE:+${digest}}`,
      "${PORTFOLIO_WORKER_IMAGE?unset only}",
      "${PORTFOLIO_API_IMAGE:?the image of another service}",
      "$PORTFOLIO_WORKER_IMAGE",
      digest,
    ]) {
      const pattern = /service worker must not accept the image reference/
      refusedSource(`image: "${reference}"`, pattern, reference)
      // The same key in the other forms of YAML.
      refusedSource(`"image": "${reference}"`, pattern, `quoted key with ${reference}`)
      refusedSource(`? image\n    : "${reference}"`, pattern, `explicit key with ${reference}`)
    }
    const source = productionSource()
    const mutable = source.replace(/(PORTFOLIO_NODE_IMAGE:-node:26-bookworm-slim)@sha256:\w+/, "$1")
    assert.notEqual(mutable, source)
    assert.ok(
      productionReferenceErrors(productionReferences(mutable)).some((error) =>
        /signoz-retention must not accept the image/.test(error)
      )
    )
  })

  it("takes nothing from another file and checks what extends brings from the same one", () => {
    const source = productionSource()
    const extended = source.replace(
      workerImage,
      `${workerImage}\n    extends: {file: other.yml, service: x}`
    )
    assert.throws(() => productionReferences(extended), /other\.yml/)
    const included = `include: [other.yml]\n${source}`
    assert.throws(() => productionReferences(included), /other\.yml/)
    // The base has only an image: some versions of Compose refuse a list repeated in both services.
    const inherited = source
      .replace(
        /^services:$/m,
        `services:\n  base:\n    image: ghcr.io/x/y@sha256:${"a".repeat(64)}`
      )
      .replace(workerImage, "extends: {service: base}")
    assert.ok(
      productionReferenceErrors(productionReferences(inherited)).some((error) =>
        /service worker must not accept the image/.test(error)
      )
    )
  })

  it("gives each service only the host variables and the env file that it reads", () => {
    const leaks: Array<[string, string]> = [
      ["signoz-retention", "SIGNOZ_ADMIN_PASSWORD"],
      ["signoz-retention", "SIGNOZ_METADATA_PASSWORD"],
      ["signoz-otel-collector", "SIGNOZ_ADMIN_PASSWORD"],
      ["heartbeat", "ALERTS_SMTP_PASSWORD"],
      ["api-a", "PORTFOLIO_POSTGRES_ADMIN_PASSWORD"],
    ]
    for (const [name, variable] of leaks) {
      const config = clone(productionReferences())
      const target = service(config, name)
      target.environment = { ...target.environment, INNOCENT: `\${${variable}:-}` }
      assert.ok(
        productionReferenceErrors(config).some((error) =>
          error.startsWith(`service ${name} must receive only`)
        ),
        `${name} must not receive ${variable}`
      )
    }
    const shared = clone(productionReferences())
    service(shared, "signoz-retention").env_file = [
      { path: "/etc/portfolio/signoz.env", required: false },
    ]
    assert.ok(
      productionReferenceErrors(shared).some((error) => /signoz-retention env_file/.test(error))
    )
    const swapped = clone(productionReferences())
    service(swapped, "worker").env_file = service(swapped, "api-a").env_file
    assert.ok(productionReferenceErrors(swapped).some((error) => /worker env_file/.test(error)))
    const literal = clone(productionReferences())
    environment(service(literal, "postgres")).POSTGRES_PASSWORD = "literal"
    assert.ok(productionReferenceErrors(literal).some((error) => /literal secret/.test(error)))
  })

  // Every form goes through the real render: one service with nothing else per field. Returns the
  // errors about the fields of each one.
  const probe = (fields: string[]): string[][] => {
    const image = `image: x@sha256:${"a".repeat(64)}`
    const services = fields.map(
      (field, index) => `  probe-${index}:\n    ${image}\n    ${field.replaceAll("\n", "\n    ")}\n`
    )
    const source = productionSource().replace(/^services:\n/m, (key) => key + services.join(""))
    const errors = productionReferenceErrors(productionReferences(source))
    return fields.map((_field, index) =>
      errors.filter((error) => error.startsWith(`services.probe-${index}.`))
    )
  }
  const TEXT_FIELDS: Record<string, (text: string) => string> = {
    "command as a list": (text) => `command: ["sh", "-c", ${JSON.stringify(text)}]`,
    "command as a text": (text) => `command: ${JSON.stringify(text)}`,
    "entrypoint as a list": (text) => `entrypoint: ["env", ${JSON.stringify(text)}]`,
    "entrypoint as a text": (text) => `entrypoint: ${JSON.stringify(text)}`,
    "healthcheck as a list": (text) =>
      `healthcheck:\n  test: ["CMD-SHELL", ${JSON.stringify(text)}]`,
    "healthcheck as a text": (text) => `healthcheck:\n  test: ${JSON.stringify(text)}`,
    "labels as a map": (text) => `labels:\n  note: ${JSON.stringify(text)}`,
    "labels as a list": (text) => `labels: [${JSON.stringify(text)}]`,
    "environment as a map": (text) => `environment:\n  NOTE: ${JSON.stringify(text)}`,
    "environment as a list": (text) => `environment: [${JSON.stringify(text)}]`,
    "build arguments": (text) =>
      `build:\n  context: .\n  args: [${JSON.stringify(`NOTE=${text}`)}]`,
  }

  it("refuses a literal secret in every field and form", () => {
    const secrets: [text: string, name: string][] = [
      ["PASSWORD=hunter2", "PASSWORD"],
      ["ALERTS_SMTP_PASSWORD=hunter2", "ALERTS_SMTP_PASSWORD"],
      ["TOKEN=hunter2", "TOKEN"],
      ["HEARTBEAT_URL=https://status.example.test/x", "HEARTBEAT_URL"],
      ["DATABASE_URL=postgres://db.example.test/portfolio", "DATABASE_URL"],
      ["ADDRESS=postgres://portfolio:hunter2@db.example.test/portfolio", "URL credential"],
      ["ADDRESS=https://hc-ping.com/0190d5a0", "heartbeat URL"],
      ["SMTP_PASS=hunter2", "SMTP_PASS"],
      ["HEADER=Bearer hunter2hunter2", "authorization header"],
      ["PASSWORD=${INNOCENT:-hunter2}", "PASSWORD"],
      ["ADDRESS=${SIGNOZ_ADMIN_PASSWORD:-hunter2}", "SIGNOZ_ADMIN_PASSWORD"],
    ]
    const cases = Object.entries(TEXT_FIELDS).flatMap(([field, write]) =>
      secrets.map(([text, name]) => ({ field, text, name, yaml: write(text) }))
    )
    const errors = probe(cases.map(({ yaml }) => yaml))
    for (const [index, { field, text, name }] of cases.entries()) {
      assert.match(errors[index]?.join() ?? "", new RegExp(`\\(${name}`), `${text} in ${field}`)
    }
    assert.doesNotMatch(errors.join(), /hunter2|0190d5a0|status\.example/, "no value in the log")
  })

  it("refuses a literal secret by its key, whatever the type of the value", () => {
    const fields = [
      "environment:\n  PASSWORD: hunter2",
      "environment:\n  ALERTS_SMTP_PASSWORD: 12345678",
      "environment:\n  HEARTBEAT_URL: https://status.example.test/x",
      "environment:\n  DATABASE_URL: postgres://db.example.test/portfolio",
      "environment:\n  SIGNING_KEY: ${INNOCENT}suffix",
      "labels:\n  io.portfolio.token: hunter2",
      "build:\n  context: .\n  args:\n    TOKEN: hunter2",
      'command: ["client", "--password", "hunter2"]',
      "command: client --password hunter2",
      'command: \'node -e "login({ password: \\"hunter2\\" })"\'',
    ]
    for (const [index, errors] of probe(fields).entries()) {
      assert.match(errors.join(), /literal secret/, fields[index])
    }
  })

  it("refuses a literal secret outside the services, even where Compose drops it", () => {
    const source = productionSource()
    for (const block of [
      "configs:\n  probe:\n    content: PASSWORD=hunter2",
      "secrets:\n  probe:\n    file: ./x\n    labels:\n      TOKEN: hunter2",
      "x-probe:\n  ALERTS_SMTP_PASSWORD: hunter2",
      "# ALERTS_SMTP_PASSWORD=hunter2",
    ]) {
      const errors = [
        ...productionReferenceErrors(productionReferences(`${source}\n${block}\n`)),
        ...productionSourceErrors(`${source}\n${block}\n`),
      ]
      assert.ok(
        errors.some((error) => /literal secret/.test(error)),
        block
      )
    }
    assert.deepEqual(productionSourceErrors(source), [])
  })

  it("accepts a host variable only in the fields that the stack uses", () => {
    const writers = Object.entries(TEXT_FIELDS).filter(
      ([field]) => !field.startsWith("environment")
    )
    for (const variable of ["${SIGNOZ_ADMIN_PASSWORD}", "$ALERTS_SMTP_PASSWORD", "$$${ANY:-}"]) {
      const errors = probe(writers.map(([, write]) => write(variable)))
      for (const [index, [field]] of writers.entries()) {
        const found = errors[index]?.join() ?? ""
        assert.match(found, /must not receive a host variable/, `${variable} in ${field}`)
      }
    }
    // The container reads its own variable.
    const own = probe(writers.map(([, write]) => write("PASSWORD=$${POSTGRES_PASSWORD}")))
    assert.deepEqual(own.flat(), [])
    const networks = clone(productionReferences())
    assert.ok(networks.networks?.["net-signoz"])
    networks.networks["net-signoz"].name = "${SIGNOZ_ADMIN_PASSWORD}"
    assert.ok(
      productionReferenceErrors(networks).some((error) => /^networks\.net-signoz\.name/.test(error))
    )
  })

  it("counts a variable passed without a value and one after an escaped dollar", () => {
    for (const [key, value] of [
      ["ALERTS_RECIPIENT", null],
      ["NOTE", "$$${ALERTS_RECIPIENT}"],
      ["${ALERTS_RECIPIENT}", "1"],
      ["a list", ["ALERTS_RECIPIENT"]],
    ] as const) {
      const config = clone(productionReferences())
      const target = service(config, "worker") as Record<string, unknown>
      target.environment = Array.isArray(value)
        ? value
        : { ...environment(service(config, "worker")), [key]: value }
      assert.ok(
        productionReferenceErrors(config).some((error) =>
          /^service worker must receive only .*got .*ALERTS_RECIPIENT/.test(error)
        ),
        `${key}: ${value}`
      )
    }
  })

  it("sees a service of any profile", () => {
    const image = `x@sha256:${"a".repeat(64)}`
    const hidden = productionCompose({ hidden: { image, profiles: ["debug"], ports: ["80:80"] } })
    const errors = productionComposeErrors(hidden).join()
    assert.match(errors, /unexpected production service hidden/)
    assert.match(errors, /service hidden must not declare published ports/)
  })

  it("accepts only the reviewed temporary filesystem", () => {
    for (const entry of [
      "/tmp:rw,noexec,nosuid,nodev,mode=1777,size=16m,exec,suid,dev",
      "/tmp:rw,noexec,nosuid,nodev,exec,mode=1777,size=16m",
      "/tmp",
      "/etc:rw,noexec,nosuid,nodev,mode=1777,size=16m",
    ]) {
      const config = clone(productionCompose())
      service(config, "worker").tmpfs = [entry]
      assert.ok(
        productionComposeErrors(config).some((error) =>
          /worker accepts only a private/.test(error)
        ),
        `${entry} must be refused`
      )
    }
  })

  it("accepts only the reviewed definition of each network", () => {
    const mode = "com.docker.network.bridge.gateway_mode_ipv4"
    const mutations: Array<[string, Record<string, unknown>]> = [
      ["net-egress-api", { driver_opts: { [mode]: "nat-unprotected" } }],
      ["net-egress-api", { driver_opts: { [mode]: "routed" } }],
      ["net-signoz", { driver_opts: { [mode]: "nat-unprotected" } }],
      ["net-signoz", { driver_opts: { "com.docker.network.bridge.name": "eth0" } }],
      ["net-signoz", { ipam: { config: [{ subnet: "172.31.5.0/24" }] } }],
      ["net-egress-r2", { ipam: { config: [{ subnet: "10.0.0.0/24" }] } }],
      ["net-egress-r2", { attachable: true }],
      ["net-egress-alerts", { labels: { "io.portfolio.network.class": "internal" } }],
    ]
    for (const [name, change] of mutations) {
      const errors = productionComposeErrors(productionCompose({}, {}, { [name]: change }))
      assert.ok(
        errors.some((error) => error.startsWith(`network ${name} `)),
        `${name} ${JSON.stringify(change)} must be refused, got: ${JSON.stringify(errors)}`
      )
    }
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
