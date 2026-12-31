// A disposable installation for the operator CLI: images with release labels in a loopback registry,
// the first containers started by Docker Compose from the production services, and a real Nginx that
// shares its machine with another instance. Every CLI call is a new process.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import type { TestContext } from "node:test"

import { productionCompose } from "../../../compose/test/helpers/compose.mts"
import { StateStore, type EdgeService, type Service } from "../../state.mts"
import {
  NODE_IMAGE,
  ROOT,
  containerUser,
  docker,
  dockerContext,
  requestHttps,
  startNginxFixture,
  uniqueName,
  waitFor,
} from "./deploy-env.mts"

// The CLI refuses files that the group may write, which is what some machines create by default.
process.umask(0o022)

const REGISTRY_IMAGE =
  "registry:3@sha256:5632e29d4a6e320ed59c1a137df0eb5180f5902d27f737f7ff0e337b5c4efa04"
export const SECRET = "SENTINEL_CLI_TOKEN_123456"
// Of another service of the same Compose file, which no slot may receive.
export const SIGNOZ_SECRET = "SENTINEL_SIGNOZ_PASSWORD_123456"
const REPOSITORY = "portfolio-p3o-cli"

// Version 9.x never starts.
const server = `
const http = require("node:http"), fs = require("node:fs")
const { WEB_SOCKET_PATH, API_SOCKET_PATH, RUM_GATEWAY_SOCKET_PATH, SERVICE_VERSION } = process.env
const socket = WEB_SOCKET_PATH ?? API_SOCKET_PATH ?? RUM_GATEWAY_SOCKET_PATH
console.log("started with " + process.env.SLOT_TOKEN)
if (SERVICE_VERSION.startsWith("9.")) process.exit(1)
const name = socket ? socket.split("/").slice(-2).join("-").replace(".sock", "") : "worker"
const app = http.createServer((_, response) => response.end(name + " " + SERVICE_VERSION))
if (socket) {
  fs.rmSync(socket, { force: true })
  app.listen(socket, () => fs.chmodSync(socket, 0o666))
} else app.listen(Number(process.env.WORKER_HEALTH_PORT), "127.0.0.1")
process.on("SIGTERM", () => process.exit(0))
`

export type Release = { readonly version: string; readonly digest: string }
export type Releases = {
  readonly repository: string
  readonly get: (version: string) => Release
  readonly dispose: () => void
}

// `labels` adds to the image of a version, under the same repository as the others.
export const publishReleases = async (
  versions: readonly string[],
  labels: Readonly<Record<string, Readonly<Record<string, string>>>> = {}
): Promise<Releases> => {
  const registry = uniqueName("registry")
  const directory = mkdtempSync(join(tmpdir(), "portfolio-cli-image-"))
  const images: string[] = []
  const dispose = () => {
    for (const image of images) docker(["rmi", "-f", image], { allowFailure: true })
    docker(["rm", "-f", "-v", registry], { allowFailure: true })
    rmSync(directory, { recursive: true, force: true })
  }
  try {
    // A rootless daemon chooses the port without seeing the ones that the host is using.
    for (let attempt = 1; ; attempt++) {
      const args = ["run", "-d", "--name", registry, "-p", "127.0.0.1::5000", REGISTRY_IMAGE]
      const { status, stderr } = docker(args, { allowFailure: true })
      if (status === 0) break
      assert.ok(attempt < 5 && /address already in use/.test(stderr), stderr)
      docker(["rm", "-f", "-v", registry], { allowFailure: true })
    }
    const mapping = docker(["port", registry, "5000/tcp"]).stdout.trim()
    const address = `127.0.0.1:${mapping.slice(mapping.lastIndexOf(":") + 1)}`
    await waitFor(async () => ((await fetch(`http://${address}/v2/`)).ok ? true : undefined))
    const repository = `${address}/${REPOSITORY}`
    writeFileSync(join(directory, "server.js"), server)
    const releases = new Map<string, Release>()
    for (const version of versions) {
      const builder = uniqueName("builder")
      const tag = `${repository}:${version}`
      docker(["create", "--name", builder, NODE_IMAGE])
      try {
        docker(["cp", join(directory, "server.js"), `${builder}:/server.js`])
        docker([
          "commit",
          ...['ENTRYPOINT ["node"]', 'CMD ["/server.js"]', "STOPSIGNAL SIGTERM"].flatMap(
            (change) => ["--change", change]
          ),
          ...Object.entries({
            "org.opencontainers.image.version": version,
            "org.opencontainers.image.revision": "c".repeat(40),
            ...labels[version],
          }).flatMap(([label, value]) => ["--change", `LABEL ${label}=${value}`]),
          ...[builder, tag],
        ])
      } finally {
        docker(["rm", "-f", "-v", builder], { allowFailure: true })
      }
      images.push(tag)
      const digest = /digest: (sha256:[0-9a-f]{64})/.exec(docker(["push", tag]).stdout)?.[1]
      assert.ok(digest)
      images.push(`${repository}@${digest}`)
      docker(["pull", `${repository}@${digest}`])
      releases.set(version, { version, digest })
    }
    const get = (version: string) => {
      const release = releases.get(version)
      assert.ok(release, version)
      return release
    }
    return { repository, get, dispose }
  } catch (error) {
    dispose()
    throw error
  }
}

export type CliOutcome = {
  readonly code: number | null
  readonly signal: string | null
  readonly out: {
    readonly outcome?: string
    readonly result?: Readonly<Record<string, unknown>> & {
      readonly unavailable?: readonly Readonly<Record<string, unknown>>[]
    }
    readonly problems?: readonly Readonly<Record<string, unknown>>[]
    readonly warnings?: readonly { readonly code: string }[]
    readonly error?: {
      readonly code: string
      readonly message: string
      readonly details?: Readonly<Record<string, unknown>>
    }
  }
  readonly logs: readonly Readonly<Record<string, unknown>>[]
  readonly alerts: readonly Readonly<Record<string, unknown>>[]
}

export type CliOptions = {
  // Shell commands that run before the real Docker client, which `$real` names. The arguments are
  // those of the client, and $PPID is the CLI.
  readonly shim?: string
  readonly env?: Readonly<Record<string, string>>
  readonly config?: string
  // Makes the CLI the leader of a process group of its own, as a shell does.
  readonly ownGroup?: true
}

const realDocker = (process.env.PATH ?? "")
  .split(delimiter)
  .map((entry) => join(entry, "docker"))
  .find((path) => existsSync(path))

export const SERVICE_NAMES = ["web", "api", "rum", "worker"] as const

export const installation = async (
  t: TestContext,
  releases: Releases,
  options: {
    readonly up?: readonly string[]
    readonly init?: false
    // For the tests of the second limit, which no other test may reach on a slow machine.
    readonly alertAfterMs?: number
  } = {}
) => {
  const project = uniqueName("cli").toLowerCase()
  const environmentId = uniqueName("env")
  const networks: Record<string, { name: string; external: true }> = {}
  t.after(() => {
    const filters = [
      `label=io.portfolio.p3o.environment=${environmentId}`,
      `label=com.docker.compose.project=${project}`,
    ]
    for (const filter of filters) {
      const left = docker(["ps", "-aq", "--filter", filter], { allowFailure: true }).stdout
      for (const id of left.split(/\s+/).filter(Boolean)) {
        docker(["rm", "-f", "-v", id], { allowFailure: true })
      }
    }
    for (const { name } of Object.values(networks)) {
      docker(["network", "rm", name], { allowFailure: true })
    }
  })
  const root = mkdtempSync(join(tmpdir(), "portfolio-cli-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const nginx = await startNginxFixture(undefined)
  t.after(() => nginx.stop())

  // Another instance on the same machine, which no operation may count or signal.
  const inNginx = (script: string) =>
    docker(["exec", nginx.container, "sh", "-c", script]).stdout.trim()
  inNginx(`printf 'pid /tmp/other.pid; events {} http { server { listen 8099; } }' > /tmp/other.conf
nginx -c /tmp/other.conf`)
  const otherInstance = () =>
    inNginx("ps -eo pid,ppid,args | awk -v m=$(cat /tmp/other.pid) '$1 == m || $2 == m {print $1}'")

  const initial = releases.get("1.0.0")
  // Stands for the file that exists only while the firewall is loaded.
  const firewall = join(root, "firewall-loaded")
  writeFileSync(firewall, "")
  const production = productionCompose().services
  const services = Object.fromEntries(
    ["web-a", "web-b", "api-a", "api-b", "rum-a", "rum-b", "worker"].map((name) => {
      const service = structuredClone(production[name] ?? {}) as Record<string, unknown>
      const [kind = ""] = name.split("-")
      delete service.depends_on
      service.image = `${releases.repository}@${initial.digest}`
      service.user = containerUser()
      service.environment = {
        ...(service.environment as object),
        SERVICE_VERSION: "${SERVICE_VERSION:?set the release version}",
        SLOT_TOKEN: "${SLOT_TOKEN:?set the token}",
      }
      for (const mount of (service.volumes ?? []) as { source: string; target: string }[]) {
        mount.source =
          mount.target === "/run/portfolio-firewall" ? firewall : join(nginx.runDir, kind)
      }
      for (const network of Object.keys((service.networks as object | undefined) ?? {})) {
        networks[network] ??= { name: uniqueName(network), external: true }
      }
      return [name, service]
    })
  )
  for (const { name } of Object.values(networks)) docker(["network", "create", "--internal", name])
  const composeFile = join(root, "compose.json")
  const envFile = join(root, "portfolio.env")
  const signozEnvFile = join(root, "signoz.env")
  services["signoz-ui"] = {
    image: `${releases.repository}@${initial.digest}`,
    profiles: ["telemetry"],
    environment: { PASSWORD: "${SIGNOZ_METADATA_PASSWORD:?set the password}" },
  }
  writeFileSync(composeFile, JSON.stringify({ services, networks }))
  writeFileSync(signozEnvFile, `SIGNOZ_METADATA_PASSWORD=${SIGNOZ_SECRET}\n`)
  writeFileSync(envFile, `SERVICE_VERSION=1.0.0\nSLOT_TOKEN=${SECRET}\n`)
  const composeUp = (names: readonly string[]) =>
    docker([
      ...["compose", "--project-name", project, "--env-file", envFile],
      ...["--env-file", signozEnvFile, "-f", composeFile],
      ...["up", "-d", ...names],
    ])
  composeUp(options.up ?? ["web-a", "api-a", "rum-a", "worker"])

  // Inside the fixture candidate mount, so the container Nginx sees the candidate of every operation.
  chmodSync(nginx.candidateDir, 0o700)
  chmodSync(nginx.portfolioDir, 0o755)
  const stateDirectory = join(nginx.candidateDir, "state")
  const configFile = join(root, "deploy.json")
  const configuration = {
    dockerContext: dockerContext(),
    environmentId,
    stateDirectory,
    compose: {
      file: composeFile,
      projectDirectory: root,
      projectName: project,
      envFile,
      signozEnvFile,
    },
    nginx: {
      binary: "nginx",
      command: ["docker", "--context", dockerContext(), "exec", nginx.container],
      pidFile: "/tmp/nginx.pid",
      cgroup: "",
      configFile: nginx.mainConfigPath,
      portfolioDir: nginx.portfolioDir,
      portfolioVirtualDir: "/etc/nginx/portfolio",
      candidateVirtualDir: join(nginx.candidateVirtualDir, "state"),
      stagedDirs: [],
    },
    timing: {
      startupTimeoutMs: 8_000,
      reloadTimeoutMs: 5_000,
      generationTimeoutMs: 8_000,
      retireTimeoutMs: 5_000,
      alertAfterMs: options.alertAfterMs ?? 600_000,
      terminationTimeoutMs: 8_000,
      workerDrainTimeoutMs: 5_000,
    },
  }
  writeFileSync(configFile, JSON.stringify(configuration))
  const store = new StateStore({ directory: stateDirectory })

  // The process and a promise of its outcome, for the tests that act while it runs.
  const launch = (args: readonly string[], cli: CliOptions = {}) => {
    let path = process.env.PATH ?? ""
    if (cli.shim) {
      const directory = mkdtempSync(join(root, "shim-"))
      writeFileSync(
        join(directory, "docker"),
        `#!/bin/sh\nreal=${realDocker}\n${cli.shim}\nexec $real "$@"\n`,
        { mode: 0o755 }
      )
      path = `${directory}${delimiter}${path}`
    }
    const child = spawn(
      process.execPath,
      [join(ROOT, "infra/deploy/cli.mts"), "--config", cli.config ?? configFile, ...args],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, ...cli.env, PATH: path },
        detached: cli.ownGroup === true,
      }
    )
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    const finished = new Promise<CliOutcome>((resolve, reject) => {
      const deadline = setTimeout(() => {
        child.kill("SIGKILL")
        reject(new Error(`${args.join(" ")} hung: ${stderr}`))
      }, 120_000)
      child.once("close", (code, signal) => {
        clearTimeout(deadline)
        try {
          for (const secret of [SECRET, SIGNOZ_SECRET]) {
            assert.equal(`${stdout}${stderr}`.includes(secret), false, "a secret was printed")
          }
          const lines = stderr
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Record<string, unknown>)
          const out = stdout ? (JSON.parse(stdout) as CliOutcome["out"]) : {}
          resolve({
            code,
            signal,
            out,
            logs: lines.filter(({ type }) => type === "log"),
            alerts: lines.filter(({ type }) => type === "alert"),
          })
        } catch (error) {
          reject(new Error(`${args.join(" ")}: ${stdout}\n${stderr}`, { cause: error }))
        }
      })
    })
    return { child, finished }
  }
  const cli = (args: readonly string[], options?: CliOptions) => launch(args, options).finished
  const expectCode = async (code: number, args: readonly string[], options?: CliOptions) => {
    const outcome = await cli(args, options)
    assert.equal(outcome.code, code, `${args.join(" ")}: ${JSON.stringify(outcome, null, 1)}`)
    return outcome
  }
  if (options.init !== false && !options.up) await expectCode(0, ["init"])

  return {
    root,
    store,
    nginx,
    stateDirectory,
    firewall,
    envFile,
    composeFile,
    configFile,
    configuration,
    launch,
    cli,
    expectCode,
    composeUp,
    composeId: (service: string) =>
      docker([
        ...["ps", "-aq", "--no-trunc"],
        ...["--filter", `label=com.docker.compose.project=${project}`],
        ...["--filter", `label=com.docker.compose.service=${service}`],
      ]).stdout.trim(),
    otherInstance,
    user: containerUser(),
    // Kills the CLI when its Docker client is about to run a command that contains the text.
    killAt: (text: string): string => `case "$*" in *'${text}'*) kill -9 $PPID; exit 1;; esac`,
    active: async (service: Service) => {
      const { a, b } = (await store.readService(service)).slots
      return a.state === "active" ? a : b
    },
    route: async () => {
      const response = await requestHttps({ port: nginx.httpsPort, path: "/", timeoutMs: 2_000 })
      return response.status === 200 ? response.body : `status ${response.status}`
    },
    stateBytes: () =>
      SERVICE_NAMES.map((service) => {
        const path = join(stateDirectory, `${service}-state.json`)
        return existsSync(path) ? readFileSync(path, "utf8") : ""
      }),
    // Every container of the service, running or not, whoever started it.
    containers: (service: Service): readonly string[] =>
      [
        `label=io.portfolio.p3o.environment=${environmentId}`,
        `label=com.docker.compose.project=${project}`,
      ].flatMap((filter) =>
        docker([
          ...["ps", "-a", "--no-trunc", "--filter", filter, "--format"],
          `{{.ID}}|{{.State}}|{{.Label "io.portfolio.p3o.service"}}{{.Label "com.docker.compose.service"}}`,
        ])
          .stdout.split("\n")
          .filter((line) => line.split("|")[2]?.startsWith(service))
          .map((line) => line.split("|").slice(0, 2).join(" "))
      ),
  }
}

export type Installation = Awaited<ReturnType<typeof installation>>
export type { EdgeService }
