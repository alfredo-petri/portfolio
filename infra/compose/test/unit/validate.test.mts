import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  developmentCompose,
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
