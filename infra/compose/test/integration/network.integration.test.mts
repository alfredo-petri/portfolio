// Real Docker boundary checks for the production Compose networks (Spec 004, 3.1, T02/T07).
// The fixture uses the exact network definitions rendered from compose.production.yml; it creates
// only a disposable Compose project with test servers attached to those networks and removes it.
import assert from "node:assert/strict"
import { join } from "node:path"
import { after, describe, it } from "node:test"

import { productionCompose } from "../helpers/compose.mts"
import {
  compose,
  docker,
  dockerText,
  removeDirectory,
  sandbox,
  uniqueName,
  useFreeSubnets,
  waitFor,
  writeComposeFixture,
} from "../helpers/fixture.mts"

const NODE_IMAGE =
  "node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214"

const PROJECTS: string[] = []
const DIRECTORIES: string[] = []

const server = (port: number): string =>
  `import http from "node:http"; http.createServer((request, response) => { response.writeHead(200); response.end("ok"); }).listen(${port}, "0.0.0.0")`

const service = (port: number, networks: Record<string, unknown>): Record<string, unknown> => ({
  image: NODE_IMAGE,
  entrypoint: ["node"],
  command: ["--input-type=module", "-e", server(port)],
  read_only: true,
  cap_drop: ["ALL"],
  security_opt: ["no-new-privileges:true"],
  tmpfs: ["/tmp:rw,noexec,nosuid,nodev,mode=1777,size=8m"],
  networks,
})

const containerIp = (container: string, networkName: string): string => {
  const raw = dockerText(["inspect", "--format", "{{json .NetworkSettings.Networks}}", container])
  const parsed = JSON.parse(raw) as Record<string, { IPAddress?: string }>
  const address = parsed[networkName]?.IPAddress
  assert.ok(address, `container ${container} has no address on ${networkName}`)
  return address
}

const execFetch = (container: string, url: string): boolean =>
  docker(
    [
      "exec",
      container,
      "node",
      "--input-type=module",
      "-e",
      `try { const response = await fetch(${JSON.stringify(url)}, { signal: AbortSignal.timeout(1500) }); process.exit(response.ok ? 0 : 1) } catch { process.exit(1) }`,
    ],
    { allowFailure: true, timeout: 10_000 }
  ).status === 0

const waitListening = async (container: string, port: number): Promise<void> => {
  await waitFor(
    () =>
      docker(
        [
          "exec",
          container,
          "node",
          "--input-type=module",
          "-e",
          `const response = await fetch("http://127.0.0.1:${port}/"); process.exit(response.ok ? 0 : 1)`,
        ],
        { allowFailure: true, timeout: 10_000 }
      ).status === 0
        ? true
        : undefined,
    20_000,
    `${container}:${port}`
  )
}

after(() => {
  for (const project of PROJECTS.splice(0).reverse()) {
    const directory = DIRECTORIES.pop()
    if (directory) {
      compose(join(directory, "compose.yml"), project, ["down", "-v", "--remove-orphans"], {
        allowFailure: true,
      })
      removeDirectory(directory)
    }
  }
})

describe("versioned Compose network boundaries (T02/T07)", { timeout: 180_000 }, () => {
  it("uses the production network definitions and blocks host access to internal container IPs", async () => {
    const prefix = uniqueName("net")
    const rendered = productionCompose({}, { PORTFOLIO_NET_PREFIX: prefix })
    const project = uniqueName("project")
    const directory = sandbox("compose-networks")
    DIRECTORIES.push(directory)
    PROJECTS.push(project)
    const networks = rendered.networks ?? {}
    useFreeSubnets(networks)
    const file = writeComposeFixture(directory, {
      name: project,
      services: {
        postgres: service(8080, { "net-api-pg": {} }),
        api: service(8080, { "net-api-pg": {}, "net-egress-api": {} }),
        peer: service(8081, { "net-egress-api": {} }),
        r2: service(8080, { "net-egress-r2": {} }),
      },
      networks,
    })
    const result = compose(file, project, ["up", "-d", "--remove-orphans"], {
      env: { PORTFOLIO_NET_PREFIX: prefix },
    })
    assert.equal(result.status, 0, result.stderr)
    await Promise.all([
      waitListening(`${project}-postgres-1`, 8080),
      waitListening(`${project}-api-1`, 8080),
      waitListening(`${project}-peer-1`, 8081),
      waitListening(`${project}-r2-1`, 8080),
    ])

    const postgresId = dockerText([
      "compose",
      "--project-name",
      project,
      "-f",
      file,
      "ps",
      "-q",
      "postgres",
    ]).trim()
    const apiId = dockerText([
      "compose",
      "--project-name",
      project,
      "-f",
      file,
      "ps",
      "-q",
      "api",
    ]).trim()
    const r2Id = dockerText([
      "compose",
      "--project-name",
      project,
      "-f",
      file,
      "ps",
      "-q",
      "r2",
    ]).trim()
    const peerId = dockerText([
      "compose",
      "--project-name",
      project,
      "-f",
      file,
      "ps",
      "-q",
      "peer",
    ]).trim()

    // The network objects are the versioned Compose definitions.
    for (const [key, expectedClass] of [
      ["net-api-pg", "internal"],
      ["net-egress-api", "egress"],
      ["net-egress-r2", "egress"],
    ] as const) {
      const name = (networks[key] as { name?: string } | undefined)?.name
      assert.ok(name, `missing rendered network ${key}`)
      const inspected = JSON.parse(dockerText(["network", "inspect", name]))[0] as {
        Internal: boolean
        Labels?: Record<string, string>
        Options?: Record<string, string>
      }
      assert.equal(inspected.Labels?.["io.portfolio.network.class"], expectedClass, `${key} label`)
      if (expectedClass === "internal") {
        assert.equal(inspected.Internal, true, `${key} internal`)
        assert.equal(
          inspected.Options?.["com.docker.network.bridge.gateway_mode_ipv4"],
          "isolated",
          `${key} gateway mode`
        )
      } else {
        assert.notEqual(inspected.Internal, true, `${key} must not be internal`)
      }
    }
    const apiNetwork = (networks["net-api-pg"] as { name: string }).name
    const egressNetwork = (networks["net-egress-api"] as { name: string }).name
    const r2Network = (networks["net-egress-r2"] as { name: string }).name
    const internalAddress = containerIp(postgresId, apiNetwork)
    const r2Address = containerIp(r2Id, r2Network)
    const peerAddress = containerIp(peerId, egressNetwork)

    await assert.rejects(
      fetch(`http://${internalAddress}:8080/`, { signal: AbortSignal.timeout(1500) }),
      "host access to an internal container IP must fail"
    )
    assert.equal(
      execFetch(apiId, `http://${r2Address}:8080/`),
      false,
      "egress networks must be isolated"
    )
    assert.equal(
      execFetch(apiId, `http://${peerAddress}:8081/`),
      true,
      "same egress network must work"
    )
  })
})
