// Real Docker network checks for the production boundaries (Spec 004, 3.1, T02/T07).
// Requires an explicit Docker context (rootless locally, default on CI); it only touches containers
// and networks it creates and removes them in a finally block. It uses the pinned Node 26 image.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { after, describe, it } from "node:test"

const CONTEXT = process.env.PORTFOLIO_DOCKER_CONTEXT
const NODE_IMAGE =
  "node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214"
const CONTAINERS: string[] = []
const NETWORKS: string[] = []

const cleanEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env }
  delete env.DOCKER_HOST
  return env
}

const docker = (args: readonly string[], allowFailure = false): string => {
  if (!CONTEXT) throw new Error("Set PORTFOLIO_DOCKER_CONTEXT to run compose integration tests.")
  const result = spawnSync("docker", ["--context", CONTEXT, ...args], {
    encoding: "utf8",
    env: cleanEnv(),
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error) throw result.error
  if (!allowFailure && result.status !== 0) {
    throw new Error(`docker ${args.join(" ")} failed: ${result.stderr}\n${result.stdout}`)
  }
  return result.stdout.trim()
}

const unique = (purpose: string) => `portfolio-p3m-${purpose}-${randomBytes(4).toString("hex")}`

const createNetwork = (
  name: string,
  options: { internal: boolean; gatewayModeIsolated: boolean; labels: Record<string, string> }
): string => {
  const args = ["network", "create", "--label", "io.portfolio.test=1"]
  if (options.internal) args.push("--internal")
  if (options.gatewayModeIsolated) {
    args.push("--opt", "com.docker.network.bridge.gateway_mode_ipv4=isolated")
  }
  for (const [key, value] of Object.entries(options.labels)) args.push("--label", `${key}=${value}`)
  args.push(name)
  docker(args)
  NETWORKS.push(name)
  return name
}

const startServer = (network: string, name: string, port: number): void => {
  docker([
    "run",
    "-d",
    "--rm",
    "--name",
    name,
    "--network",
    network,
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--entrypoint",
    "node",
    NODE_IMAGE,
    "--input-type=module",
    "-e",
    `import http from "node:http"; http.createServer((q,s)=>{s.writeHead(200);s.end("ok")}).listen(${port},"0.0.0.0")`,
  ])
  CONTAINERS.push(name)
}

const containerIp = (name: string, network: string): string => {
  const raw = docker(["inspect", "--format", "{{json .NetworkSettings.Networks}}", name])
  const parsed = JSON.parse(raw) as Record<string, { IPAddress?: string }>
  const address = parsed[network]?.IPAddress
  assert.ok(address, `container ${name} must have an address on ${network}`)
  return address
}

const waitHealthy = async (name: string, port = 8080): Promise<void> => {
  const deadline = Date.now() + 20_000
  for (;;) {
    const probe = spawnSync(
      "docker",
      [
        "--context",
        CONTEXT ?? "default",
        "exec",
        name,
        "node",
        "--input-type=module",
        "-e",
        `const response = await fetch("http://127.0.0.1:${port}/"); process.exit(response.ok ? 0 : 1)`,
      ],
      { encoding: "utf8", env: cleanEnv(), timeout: 10_000 }
    )
    if (probe.status === 0) return
    if (Date.now() > deadline) throw new Error(`server ${name} did not start listening`)
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

const canReach = async (source: string, url: string): Promise<boolean> =>
  new Promise((resolve) => {
    const result = spawnSync(
      "timeout",
      [
        "5",
        "docker",
        "--context",
        CONTEXT ?? "default",
        "exec",
        source,
        "node",
        "--input-type=module",
        "-e",
        `try { const response = await fetch(${JSON.stringify(url)}, { signal: AbortSignal.timeout(1500) }); process.exit(response.ok ? 0 : 1) } catch { process.exit(1) }`,
      ],
      { encoding: "utf8", env: cleanEnv(), timeout: 10_000 }
    )
    resolve(result.status === 0)
  })

after(() => {
  if (!CONTEXT) return
  for (const name of CONTAINERS.splice(0)) {
    docker(["rm", "-f", name], true)
  }
  for (const name of NETWORKS.splice(0)) {
    docker(["network", "rm", name], true)
  }
})

describe("Docker network boundaries (T02/T07)", { timeout: 120_000 }, () => {
  it("isolates internal service networks with internal:true + gateway_mode_ipv4=isolated and blocks host access to container IPs", async () => {
    const internal = createNetwork(unique("net-api-pg"), {
      internal: true,
      gatewayModeIsolated: true,
      labels: {
        "io.portfolio.network.class": "internal",
        "io.portfolio.network.function": "api-postgres",
      },
    })
    const server = unique("postgres")
    startServer(internal, server, 8080)
    await waitHealthy(server)
    const address = containerIp(server, internal)

    // The host cannot connect to the container IP on the isolated internal bridge.
    await assert.rejects(
      fetch(`http://${address}:8080/`, { signal: AbortSignal.timeout(1500) }),
      "host access to an internal container IP must fail"
    )
    const inspect = JSON.parse(docker(["network", "inspect", internal])) as Array<{
      Internal: boolean
      Options?: Record<string, string>
      Labels?: Record<string, string>
    }>
    assert.equal(inspect[0]?.Internal, true)
    assert.equal(inspect[0]?.Options?.["com.docker.network.bridge.gateway_mode_ipv4"], "isolated")
    assert.equal(inspect[0]?.Labels?.["io.portfolio.network.class"], "internal")
  })

  it("isolates separate egress networks while allowing same-network traffic", async () => {
    const api = createNetwork(unique("net-egress-api"), {
      internal: false,
      gatewayModeIsolated: false,
      labels: {
        "io.portfolio.network.class": "egress",
        "io.portfolio.network.destination": "github-oauth",
      },
    })
    const r2 = createNetwork(unique("net-egress-r2"), {
      internal: false,
      gatewayModeIsolated: false,
      labels: {
        "io.portfolio.network.class": "egress",
        "io.portfolio.network.destination": "cloudflare-r2",
      },
    })
    const apiServer = unique("api")
    const r2Server = unique("r2")
    const samePeer = unique("peer")
    startServer(api, apiServer, 8080)
    startServer(r2, r2Server, 8080)
    startServer(api, samePeer, 8081)
    await Promise.all([waitHealthy(apiServer), waitHealthy(r2Server), waitHealthy(samePeer, 8081)])

    const r2Address = containerIp(r2Server, r2)
    const sameAddress = containerIp(samePeer, api)
    assert.equal(await canReach(apiServer, `http://${r2Address}:8080/`), false)
    assert.equal(await canReach(apiServer, `http://${sameAddress}:8081/`), true)
  })
})
