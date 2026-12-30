import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { pathToFileURL } from "node:url"

const stackUrl = pathToFileURL(new URL("./release-e2e-stack.mts", import.meta.url).pathname).href

const fakeDockerSource = `#!/usr/bin/env node
const fs = require("node:fs")
const path = require("node:path")
const { spawn } = require("node:child_process")
const raw = process.argv.slice(2)
const args = raw[0] === "--context" ? raw.slice(2) : raw
const state = process.env.FAKE_DOCKER_STATE
const gateMode = process.env.FAKE_DOCKER_WAIT_GATE === "1"
const gateStage = process.env.FAKE_DOCKER_GATE_STAGE || ""
const gate = path.join(state, "gate")
const containers = path.join(state, "containers")
const markers = path.join(state, "markers")
fs.mkdirSync(containers, { recursive: true })
fs.mkdirSync(markers, { recursive: true })
const append = (line) => fs.appendFileSync(path.join(state, "events.log"), line + "\\n")
const touch = (name) => fs.writeFileSync(path.join(markers, name), "1")
const stageOf = (name) =>
  name.includes("e2e-collector")
    ? "collector"
    : name.includes("e2e-pg")
      ? "postgres"
      : name.includes("e2e-api")
        ? "api"
        : name.includes("e2e-worker")
          ? "worker"
          : name.includes("e2e-web-")
            ? "web"
            : name.includes("e2e-rum-")
              ? "gateway"
              : name.includes("e2e-nginx")
                ? "nginx"
                : "other"
const out = (text, code = 0) => {
  if (text) process.stdout.write(text)
  process.exit(code)
}
const fail = (text, code = 1) => {
  process.stderr.write(text)
  process.exit(code)
}
const containerName = () => {
  const index = args.indexOf("--name")
  return index >= 0 ? args[index + 1] : args[args.length - 1]
}
const killTls = (name) => {
  if (gateMode) return
  const pidFile = path.join(state, "tls-" + name + ".pid")
  if (!fs.existsSync(pidFile)) return
  try {
    process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGTERM")
  } catch {}
  fs.rmSync(pidFile, { force: true })
}
const command = args[0]
if (command === "info") out('["name=seccomp,profile=builtin"]')
if (command === "network") {
  if (args[1] === "create") fs.writeFileSync(path.join(state, "network"), args[2])
  else if (args[1] === "rm") fs.rmSync(path.join(state, "network"), { force: true })
  out("")
}
if (command === "run") {
  if (args.includes("--rm") && !args.includes("-d")) {
    const entry = args.find((arg) => /(?:provision-roles|migrate|bootstrap-owner)\\.js$/.test(arg)) || ""
    if (entry.endsWith("migrate.js")) out("Migrations applied.\\n")
    if (entry.endsWith("provision-roles.js")) out("PostgreSQL roles provisioned\\n")
    if (entry.endsWith("bootstrap-owner.js")) out("owner grant created\\n")
    out("")
  }
  const name = containerName()
  const stage = stageOf(name)
  if (stage === "nginx") {
    const attemptsPath = path.join(state, "nginx-attempts")
    const attempt = Number(fs.existsSync(attemptsPath) ? fs.readFileSync(attemptsPath, "utf8") : "0") + 1
    fs.writeFileSync(attemptsPath, String(attempt))
    const mode = process.env.FAKE_DOCKER_NGINX_FAIL || ""
    if (mode === "other") {
      append("nginx-fail-other:" + attempt)
      fail("Error response from daemon: injected other failure\\n", 125)
    }
    if (mode === "address-once" && attempt === 1) {
      fs.writeFileSync(path.join(containers, name), "created")
      append("nginx-fail-address:" + attempt + ":" + name + ":" + args.join(" "))
      fail(
        "docker: Error response from daemon: driver failed programming external connectivity: Bind for 0.0.0.0:80 failed: address already in use\\n",
        125
      )
    }
    if (mode === "allocated-once" && attempt === 1) {
      fs.writeFileSync(path.join(containers, name), "created")
      append("nginx-fail-allocated:" + attempt + ":" + name + ":" + args.join(" "))
      fail(
        "docker: Error response from daemon: driver failed programming external connectivity on endpoint e2e: Bind for 127.0.0.1:80 failed: port is already allocated\\n",
        125
      )
    }
    if (mode === "address-always") {
      fs.writeFileSync(path.join(containers, name), "created")
      append("nginx-fail-address:" + attempt + ":" + name + ":" + args.join(" "))
      fail(
        "docker: Error response from daemon: driver failed programming external connectivity: Bind for 0.0.0.0:80 failed: address already in use\\n",
        125
      )
    }
  }
  fs.writeFileSync(path.join(containers, name), stage)
  append("run:" + stage + ":" + name + ":" + args.join(" "))
  if (stage === "nginx") {
    let httpsPort = 0
    for (let index = 0; index < args.length - 1; index += 1) {
      if (args[index] !== "-p") continue
      const spec = args[index + 1]
      if (spec.endsWith(":443")) httpsPort = Number(spec.split(":")[1])
    }
    const certMount = args.find((arg) => arg.includes(":/etc/letsencrypt/live/alfredopetri.dev.br:ro")) || ""
    const certDir = certMount.split(":")[0]
    const child = spawn(
      process.execPath,
      [
        process.env.FAKE_DOCKER_TLS_SCRIPT,
        String(httpsPort),
        path.join(certDir, "privkey.pem"),
        path.join(certDir, "fullchain.pem"),
        state,
        gateMode ? "gate" : "open",
      ],
      { detach: true, stdio: "ignore" }
    )
    fs.writeFileSync(path.join(state, "tls-" + name + ".pid"), String(child.pid))
    child.unref()
  }
  out("fake-" + name + "\\n")
}
if (command === "logs") {
  const name = args[1]
  const stage = stageOf(name)
  if (stage === "collector") {
    if (gateMode && gateStage === stage && !fs.existsSync(gate)) {
      touch("probe-collector")
      out("")
    }
    out("COLLECTOR_READY\\n")
  }
  out("")
}
if (command === "inspect") {
  const name = args[args.length - 1]
  if (gateMode) out("true\\n")
  out(fs.existsSync(path.join(containers, name)) ? "true\\n" : "false\\n")
}
if (command === "exec") {
  const name = args[1]
  const stage = stageOf(name)
  const rest = args.slice(2)
  if (gateMode && gateStage === stage && !fs.existsSync(gate)) {
    touch("probe-" + stage)
    fail("", 1)
  }
  if (rest.includes("pg_isready")) out("")
  if (stage === "worker") out("200")
  if (stage === "api" || stage === "web" || stage === "gateway") {
    out(JSON.stringify({ status: 200, headers: {}, bodyBase64: "" }))
  }
  out("syntax is ok\\n")
}
if (command === "kill" || command === "rm") {
  const name = args[args.length - 1]
  fs.rmSync(path.join(containers, name), { force: true })
  append(command + ":" + name)
  killTls(name)
  out("")
}
fail("fake docker unsupported: " + args.join(" "), 2)
`

const tlsServerSource = `#!/usr/bin/env node
const https = require("node:https")
const fs = require("node:fs")
const path = require("node:path")
const port = Number(process.argv[2])
const key = fs.readFileSync(process.argv[3])
const cert = fs.readFileSync(process.argv[4])
const state = process.argv[5]
const mode = process.argv[6]
const gate = path.join(state, "gate")
const requestMark = path.join(state, "markers", "probe-nginx")
const server = https.createServer({ key, cert }, (request, response) => {
  fs.writeFileSync(requestMark, "1")
  const respond = () => {
    response.writeHead(200, { "content-type": "text/html" })
    response.end("ok")
    if (mode === "gate") setTimeout(() => process.exit(0), 50)
  }
  if (mode === "gate" && !fs.existsSync(gate)) {
    const timer = setInterval(() => {
      if (!fs.existsSync(gate)) return
      clearInterval(timer)
      respond()
    }, 20)
    setTimeout(() => {
      clearInterval(timer)
      process.exit(1)
    }, 10_000)
  } else {
    respond()
  }
})
server.listen(port, "127.0.0.1")
process.on("SIGTERM", () => process.exit(0))
process.on("SIGINT", () => process.exit(0))
`

const imageState = {
  descriptor: {
    version: "0.4.2",
    commit: "a".repeat(40),
    publicOrigin: "https://alfredopetri.dev.br",
    deploymentEnvironment: "production",
    createdAt: "2026-12-24T12:00:00Z",
    migrationsHash: "b".repeat(32),
    ciRunRef: "github-actions:alfredo-petri/portfolio:1:attempt-1",
  },
  images: {
    web: "fake-web",
    api: "fake-api",
    worker: "fake-worker",
    "rum-gateway": "fake-rum-gateway",
    operations: "fake-operations",
  },
}

const setupFake = () => {
  const base = mkdtempSync(join(tmpdir(), "p3z-"))
  const bin = join(base, "bin")
  const state = join(base, "state")
  const tmp = join(base, "t")
  mkdirSync(bin, { recursive: true })
  mkdirSync(state, { recursive: true })
  mkdirSync(tmp, { recursive: true })
  const dockerPath = join(bin, "docker")
  const tlsPath = join(bin, "fake-tls.cjs")
  writeFileSync(dockerPath, fakeDockerSource)
  writeFileSync(tlsPath, tlsServerSource)
  chmodSync(dockerPath, 0o755)
  const stateFile = join(base, "state.json")
  writeFileSync(stateFile, JSON.stringify(imageState))
  return { base, bin, state, tmp, stateFile, tlsPath }
}

const waitForPath = async (path: string, timeoutMs = 10_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`)
    await new Promise((resolveWait) => setTimeout(resolveWait, 10))
  }
}

const childEnv = (
  fake: ReturnType<typeof setupFake>,
  extra: Record<string, string>
): NodeJS.ProcessEnv => ({
  ...process.env,
  PATH: `${fake.bin}:${process.env.PATH ?? ""}`,
  TMPDIR: fake.tmp,
  PORTFOLIO_DOCKER_CONTEXT: "rootless",
  PORTFOLIO_RELEASE_IMAGE_STATE: fake.stateFile,
  FAKE_DOCKER_STATE: fake.state,
  FAKE_DOCKER_TLS_SCRIPT: fake.tlsPath,
  ...extra,
})

const stopChild = async (
  child: ReturnType<typeof spawn>,
  timeoutMs = 15_000
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> => {
  let stderr = ""
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
  const exit = await Promise.race([
    new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
      child.once("exit", (code, signal) => resolveExit({ code, signal }))
    }),
    new Promise<never>((_, reject) =>
      setTimeout(() => {
        child.kill("SIGKILL")
        reject(new Error(`child timed out: ${stderr}`))
      }, timeoutMs)
    ),
  ])
  return { ...exit, stderr }
}

const killLeftoverTls = (state: string): void => {
  if (!existsSync(state)) return
  for (const name of readdirSync(state)) {
    if (!name.startsWith("tls-") || !name.endsWith(".pid")) continue
    const pid = Number(readFileSync(join(state, name), "utf8"))
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, "SIGKILL")
      } catch {
        // The fixture process may already have exited.
      }
    }
  }
}

const assertNoFakeResidues = (fake: ReturnType<typeof setupFake>): void => {
  assert.deepEqual(readdirSync(join(fake.state, "containers")), [], "containers must be removed")
  assert.equal(existsSync(join(fake.state, "network")), false, "network must be removed")
  assert.deepEqual(readdirSync(fake.tmp), [], "stack temp directories must be removed")
}

describe("release E2E stack real createReleaseStack with a fake docker on PATH", () => {
  const stages = ["collector", "postgres", "api", "worker", "web", "gateway", "nginx"] as const
  for (const stage of stages) {
    it(`signal during the ${stage} stage cleans every resource without continuing startup`, async () => {
      const fake = setupFake()
      try {
        const childSource = `
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { createReleaseStack } from ${JSON.stringify(stackUrl)}
const base = process.env.TEST_BASE
const write = (name, text = "1") => writeFileSync(join(base, name), text)
let stack
let handled = false
const handleSignal = () => {
  if (handled) return
  handled = true
  void (async () => {
    try {
      if (stack) {
        await stack.stop()
        write("stopped")
      } else {
        write("no-stack")
      }
    } catch (error) {
      write("stop-error", String(error))
    } finally {
      writeFileSync(join(process.env.FAKE_DOCKER_STATE, "gate"), "1")
    }
  })()
}
process.on("SIGTERM", handleSignal)
process.on("SIGINT", handleSignal)
process.on("SIGHUP", handleSignal)
try {
  await createReleaseStack((value) => { stack = value })
  write("resolved")
} catch (error) {
  write("rejected", error instanceof Error ? error.message : String(error))
}
process.exit(0)
`
        const child = spawn(process.execPath, ["--input-type=module", "-e", childSource], {
          env: childEnv(fake, {
            TEST_BASE: fake.base,
            FAKE_DOCKER_WAIT_GATE: "1",
            FAKE_DOCKER_GATE_STAGE: stage,
          }),
          stdio: "pipe",
        })
        await waitForPath(join(fake.state, "markers", `probe-${stage}`))
        child.kill("SIGTERM")
        const exit = await stopChild(child)
        assert.equal(exit.code, 0, exit.stderr)
        assert.equal(existsSync(join(fake.base, "resolved")), false, `${stage} must stop startup`)
        assert.equal(existsSync(join(fake.base, "no-stack")), false, `${stage} must register stack`)
        assert.equal(existsSync(join(fake.base, "stopped")), true, `${stage} must stop stack`)
        assert.match(
          readFileSync(join(fake.base, "rejected"), "utf8"),
          /release stack stopped/,
          `${stage} rejection`
        )
        assertNoFakeResidues(fake)
      } finally {
        killLeftoverTls(fake.state)
        rmSync(fake.base, { recursive: true, force: true })
      }
    })
  }

  for (const [mode, eventPrefix, message] of [
    ["address-once", "nginx-fail-address:", "address already in use"],
    ["allocated-once", "nginx-fail-allocated:", "port is already allocated"],
  ] as const) {
    it(`retries nginx startup once on ${message} with new ports and no residue`, async () => {
      const fake = setupFake()
      try {
        const childSource = `
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { createReleaseStack } from ${JSON.stringify(stackUrl)}
const base = process.env.TEST_BASE
const write = (name, text = "1") => writeFileSync(join(base, name), text)
try {
  const stack = await createReleaseStack()
  write("started", JSON.stringify({ httpPort: stack.httpPort, httpsPort: stack.httpsPort }))
  await stack.stop()
  write("stopped")
} catch (error) {
  write("rejected", error instanceof Error ? error.message : String(error))
}
process.exit(0)
`
        const child = spawn(process.execPath, ["--input-type=module", "-e", childSource], {
          env: childEnv(fake, { TEST_BASE: fake.base, FAKE_DOCKER_NGINX_FAIL: mode }),
          stdio: "pipe",
        })
        const exit = await stopChild(child)
        assert.equal(exit.code, 0, exit.stderr)
        const rejectedPath = join(fake.base, "rejected")
        assert.equal(
          existsSync(join(fake.base, "started")),
          true,
          existsSync(rejectedPath) ? readFileSync(rejectedPath, "utf8") : "no rejection marker"
        )
        assert.equal(existsSync(join(fake.base, "stopped")), true)
        assert.equal(existsSync(join(fake.base, "rejected")), false)
        const events = readFileSync(join(fake.state, "events.log"), "utf8").trim().split("\n")
        const runs = events.filter((line) => line.startsWith("run:nginx:"))
        assert.equal(runs.length, 1, events.join("\n"))
        const failed = events.find((line) => line.startsWith(eventPrefix))
        assert.ok(failed, events.join("\n"))
        const failedFields = failed?.split(":")
        const failedName = failedFields?.[2] ?? ""
        assert.ok(failedName)
        const failedArgs = failed?.slice(failed.indexOf(":") + 1)
        const failedHttp = /127\.0\.0\.1:(\d+):80/.exec(failedArgs ?? "")?.[1]
        const failedHttps = /127\.0\.0\.1:(\d+):443/.exec(failedArgs ?? "")?.[1]
        const runHttp = /127\.0\.0\.1:(\d+):80/.exec(runs[0] ?? "")?.[1]
        const runHttps = /127\.0\.0\.1:(\d+):443/.exec(runs[0] ?? "")?.[1]
        assert.notEqual(failedHttp, runHttp, "retry must allocate a new HTTP port")
        assert.notEqual(failedHttps, runHttps, "retry must allocate a new HTTPS port")
        assert.ok(events.includes(`rm:${failedName}`), "failed container must be removed")
        assertNoFakeResidues(fake)
      } finally {
        killLeftoverTls(fake.state)
        rmSync(fake.base, { recursive: true, force: true })
      }
    })
  }

  // The image with test content refuses to start in production, even for the moment of a restart.
  it("starts isolated from the first container, and in production by default", async () => {
    for (const [mode, args] of [
      ["isolated", 'undefined, "isolated"'],
      ["production", ""],
    ] as const) {
      const fake = setupFake()
      try {
        const childSource = `
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createReleaseStack } from ${JSON.stringify(stackUrl)}
const stack = await createReleaseStack(${args})
const map = readFileSync(join(stack.confDir, "snippets/http-common.conf"), "utf8")
writeFileSync(join(process.env.TEST_BASE, "started"), JSON.stringify({ mode: stack.mode, map }))
await stack.stop()
process.exit(0)
`
        const child = spawn(process.execPath, ["--input-type=module", "-e", childSource], {
          env: childEnv(fake, { TEST_BASE: fake.base }),
          stdio: "pipe",
        })
        const exit = await stopChild(child)
        assert.equal(exit.code, 0, exit.stderr)
        const started = JSON.parse(readFileSync(join(fake.base, "started"), "utf8")) as {
          mode: string
          map: string
        }
        assert.equal(started.mode, mode)
        assert.equal(started.map.includes("https://isolated.example.test"), mode === "isolated")
        const events = readFileSync(join(fake.state, "events.log"), "utf8").split("\n")
        for (const stage of ["web", "gateway"]) {
          const runs = events.filter((line) => line.startsWith(`run:${stage}:`))
          assert.equal(runs.length, 1, stage)
          assert.ok(runs[0]?.includes(`PORTFOLIO_RUNTIME_ENV=${mode}`), stage)
        }
        assertNoFakeResidues(fake)
      } finally {
        killLeftoverTls(fake.state)
        rmSync(fake.base, { recursive: true, force: true })
      }
    }
  })

  it("retries nginx startup only once when the port collision persists", async () => {
    const fake = setupFake()
    try {
      const childSource = `
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { createReleaseStack } from ${JSON.stringify(stackUrl)}
const base = process.env.TEST_BASE
const write = (name, text = "1") => writeFileSync(join(base, name), text)
try {
  await createReleaseStack()
  write("started")
} catch (error) {
  write("rejected", error instanceof Error ? error.message : String(error))
}
process.exit(0)
`
      const child = spawn(process.execPath, ["--input-type=module", "-e", childSource], {
        env: childEnv(fake, { TEST_BASE: fake.base, FAKE_DOCKER_NGINX_FAIL: "address-always" }),
        stdio: "pipe",
      })
      const exit = await stopChild(child)
      assert.equal(exit.code, 0, exit.stderr)
      assert.equal(existsSync(join(fake.base, "started")), false)
      assert.match(readFileSync(join(fake.base, "rejected"), "utf8"), /address already in use/)
      const events = readFileSync(join(fake.state, "events.log"), "utf8").trim().split("\n")
      const failures = events.filter((line) => line.startsWith("nginx-fail-address:"))
      assert.equal(failures.length, 2, "one startup retry matches the documented limit")
      assert.equal(events.filter((line) => line.startsWith("run:nginx:")).length, 0)
      for (const failure of failures) {
        const failedName = failure.split(":")[2] ?? ""
        assert.ok(events.includes(`rm:${failedName}`), "each failed container must be removed")
      }
      assertNoFakeResidues(fake)
    } finally {
      killLeftoverTls(fake.state)
      rmSync(fake.base, { recursive: true, force: true })
    }
  })

  it("does not retry other nginx startup errors", async () => {
    const fake = setupFake()
    try {
      const childSource = `
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { createReleaseStack } from ${JSON.stringify(stackUrl)}
const base = process.env.TEST_BASE
const write = (name, text = "1") => writeFileSync(join(base, name), text)
try {
  await createReleaseStack()
  write("started")
} catch (error) {
  write("rejected", error instanceof Error ? error.message : String(error))
}
process.exit(0)
`
      const child = spawn(process.execPath, ["--input-type=module", "-e", childSource], {
        env: childEnv(fake, { TEST_BASE: fake.base, FAKE_DOCKER_NGINX_FAIL: "other" }),
        stdio: "pipe",
      })
      const exit = await stopChild(child)
      assert.equal(exit.code, 0, exit.stderr)
      assert.match(readFileSync(join(fake.base, "rejected"), "utf8"), /injected other failure/)
      assert.equal(existsSync(join(fake.base, "started")), false)
      const events = readFileSync(join(fake.state, "events.log"), "utf8").trim().split("\n")
      assert.equal(events.filter((line) => line.startsWith("nginx-fail-other:")).length, 1)
      assert.equal(events.filter((line) => line.startsWith("run:nginx:")).length, 0)
      assertNoFakeResidues(fake)
    } finally {
      killLeftoverTls(fake.state)
      rmSync(fake.base, { recursive: true, force: true })
    }
  })
})
