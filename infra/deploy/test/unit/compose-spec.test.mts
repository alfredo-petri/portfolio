import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { productionCompose } from "../../../compose/test/helpers/compose.mts"
import {
  COMPOSE_SERVICES,
  composeServiceOf,
  runSpecFromCompose,
  slotGaps,
  type ComposeModel,
} from "../../compose-spec.mts"
import { dockerCreateArgs } from "../../runtime.mts"
import { SERVICES } from "../../state.mts"

const production = () => productionCompose() as unknown as ComposeModel
type Mutable = Record<string, Record<string, unknown>>
const withService = (name: string, change: (service: Record<string, unknown>) => void) => {
  const model = structuredClone(production())
  change((model.services as Mutable)[name] ?? {})
  return model
}

describe("the slot containers are described by the production Compose file", () => {
  it("expresses every option of every slot service", () => {
    const model = production()
    for (const service of SERVICES) {
      for (const slot of ["a", "b"] as const) {
        const spec = runSpecFromCompose(model, service, slot)
        const label = `${service} ${slot}`
        assert.equal(spec.restart, "unless-stopped", label)
        assert.deepEqual(
          spec.logging,
          { driver: "json-file", options: { "max-file": "5", "max-size": "10m" } },
          label
        )
        const tiny = service === "web" || service === "rum"
        assert.deepEqual([spec.cpus, spec.memory], tiny ? [0.25, "134217728"] : [0.5, "268435456"])
        assert.deepEqual([spec.init, spec.readOnly, spec.capDrop], [true, true, ["ALL"]], label)
        assert.deepEqual(spec.securityOpt, ["no-new-privileges:true"], label)
        assert.equal(spec.stopTimeoutSeconds, service === "worker" ? 20 : 6, label)
        assert.match(spec.image, /@sha256:[0-9a-f]{64}$/)
        if (service !== "worker") {
          const variable = service === "rum" ? "RUM_GATEWAY" : service.toUpperCase()
          const socket = `/run/portfolio/${service}/${slot}.sock`
          assert.equal(spec.env?.[`${variable}_SOCKET_PATH`], socket)
          assert.ok(spec.mounts?.some(({ source }) => source === `/run/portfolio/${service}`))
        }
      }
    }
    assert.deepEqual(runSpecFromCompose(model, "api", "a").network, [
      "portfolio-net-api-pg",
      "portfolio-net-egress-api",
    ])
    assert.deepEqual(runSpecFromCompose(model, "web", "a").network, ["none"])
  })

  it("passes them to docker run, with literal values and without creating a missing mount source", () => {
    const model = withService("api-a", (service) => {
      service.environment = { ...(service.environment as object), API_KEY: "pa$$x" }
    })
    const spec = runSpecFromCompose(model, "api", "a")
    assert.equal(spec.env?.API_KEY, "pa$x", "Compose escapes each $ that it prints")
    const args = dockerCreateArgs("name", spec, "/env").join(" ")
    for (const expected of [
      "--restart unless-stopped",
      "--cpus 0.5",
      "--memory 268435456",
      "--log-driver json-file",
      "--log-opt max-size=10m",
      "--log-opt max-file=5",
      "--network portfolio-net-api-pg --network portfolio-net-egress-api",
      "--stop-timeout 6",
      "--mount type=bind,source=/run/portfolio/api,target=/run/portfolio/api",
      "--read-only",
      "--init",
      "--user 10002:10002",
    ]) {
      assert.ok(args.includes(expected), `${expected} in ${args}`)
    }
    assert.doesNotMatch(args, / -v | --volume /)
    const worker = runSpecFromCompose(production(), "worker", "a").readyCommand
    assert.ok(worker?.at(-1)?.includes("http://127.0.0.1:${process.env.WORKER_HEALTH_PORT"))
  })

  it("carries a mount that must exist, as the firewall gate, read-only", () => {
    const model = withService("rum-b", (service) => {
      ;(service.volumes as unknown[]).unshift({
        type: "bind",
        source: "/run/portfolio-firewall/loaded",
        target: "/run/portfolio-firewall",
        read_only: true,
        bind: { create_host_path: false },
      })
    })
    const args = dockerCreateArgs("name", runSpecFromCompose(model, "rum", "b"), undefined).join(
      " "
    )
    assert.ok(
      args.includes(
        "--mount type=bind,source=/run/portfolio-firewall/loaded,target=/run/portfolio-firewall,readonly"
      ),
      args
    )
  })

  it("refuses what it cannot express instead of starting a different container", () => {
    const changes: Readonly<Record<string, (service: Record<string, unknown>) => void>> = {
      extra_hosts: (service) => (service.extra_hosts = ["x=127.0.0.1"]),
      "networks.net-api-pg": (service) => (service.networks = { "net-api-pg": { aliases: ["x"] } }),
      "volumes.type": (service) =>
        (service.volumes = [{ type: "volume", source: "data", target: "/data" }]),
      "volumes.bind.create_host_path": (service) =>
        (service.volumes = [
          { type: "bind", source: "/a", target: "/a", bind: { create_host_path: true } },
        ]),
      "deploy.resources.reservations": (service) =>
        (service.deploy = { resources: { reservations: { memory: "1" } } }),
      "deploy.resources.limits.pids": (service) =>
        (service.deploy = { resources: { limits: { pids: 5 } } }),
      "healthcheck.test": (service) => (service.healthcheck = { test: ["NONE"] }),
      // An empty list clears what the image says; leaving it out would keep it.
      entrypoint: (service) => (service.entrypoint = []),
      command: (service) => (service.command = []),
      stop_grace_period: (service) => (service.stop_grace_period = "soon"),
      image: (service) => (service.image = "repository:latest"),
    }
    for (const [key, change] of Object.entries(changes)) {
      assert.throws(
        () => runSpecFromCompose(withService("api-a", change), "api", "a"),
        (error: unknown) => String(error).includes(`api-a: ${key}`),
        key
      )
    }
    assert.throws(() => runSpecFromCompose({ services: {} }, "web", "a"), /web-a: is not defined/)
  })
})

// What only a change of the Compose file or of its unit can close. The list is exact: closing one of
// them, or opening another, fails here.
describe("pending parity between Compose and the orchestrator", () => {
  it("lists the differences that depend on changing Compose", () => {
    const gaps = slotGaps(production())
    const unlabelled = COMPOSE_SERVICES.map((name) => `${name}: has no slot labels`)
    assert.deepEqual(
      [...gaps].sort(),
      [
        ...unlabelled,
        ...COMPOSE_SERVICES.map((name) => `${name}: is started by a plain "up"`),
        "worker: has one service for the slots a and b",
      ].sort()
    )
  })

  it("has nothing pending once Compose carries the labels and leaves the slots to the orchestrator", () => {
    const model = structuredClone(production()) as { services: Mutable }
    const { worker = {} } = model.services
    delete model.services.worker
    model.services["worker-a"] = worker
    model.services["worker-b"] = structuredClone(worker)
    for (const service of SERVICES) {
      for (const slot of ["a", "b"] as const) {
        const entry = model.services[`${service}-${slot}`] ?? {}
        entry.profiles = ["slots"]
        entry.labels = {
          "io.portfolio.p3o.environment": "production",
          "io.portfolio.p3o.service": service,
          "io.portfolio.p3o.slot": slot,
          "io.portfolio.p3o.digest": "sha256:0",
          "io.portfolio.p3o.generation": "1",
          ...(service === "worker" ? {} : { "io.portfolio.p3o.ready-command": '["true"]' }),
        }
      }
    }
    assert.deepEqual(slotGaps(model), [])
    assert.equal(composeServiceOf(model, "worker", "b"), "worker-b")
    assert.equal(runSpecFromCompose(model, "worker", "b").restart, "unless-stopped")
  })
})
