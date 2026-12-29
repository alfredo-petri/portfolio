import assert from "node:assert/strict"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"
import { cliSuite, RELOAD, SIGNAL, switched } from "../helpers/cli-suite.mts"
import { SECRET, SIGNOZ_SECRET, SERVICE_NAMES, installation } from "../helpers/cli-env.mts"
import { docker, waitFor } from "../helpers/deploy-env.mts"

// The only difference from the other releases is the label, under the same repository.
const TEST_CONTENT = "1.3.0"
const suite = cliSuite({ [TEST_CONTENT]: { "io.portfolio.content": "test" } })

describe("operator CLI: the daily path", { timeout: 600_000 }, () => {
  it("installs, promotes, rolls back and retires with exit 0, beside another Nginx", async (t) => {
    const d = await installation(t, suite.releases, { init: false })
    const other = d.otherInstance()
    assert.equal(other.split("\n").length, 2)

    const absent = await d.expectCode(3, ["status"])
    assert.equal(JSON.stringify(absent.out).match(/"code":"state_missing"/g)?.length, 4)
    assert.deepEqual((await d.expectCode(1, ["promote", "web", suite.digest("1.1.0")])).out.error, {
      code: "state_missing",
      message:
        "persistent slot state with real container IDs is required for web; refusing to invent one",
      details: { service: "web" },
    })

    // The first state holds what Docker says about the containers that Compose started.
    const first = await d.expectCode(0, ["init"])
    assert.ok(first.out.result?.recovery, "it also proves which include Nginx loaded")
    for (const service of SERVICE_NAMES) {
      const active = await d.active(service)
      assert.deepEqual(d.containers(service), [`${active.containerId} running`])
      assert.deepEqual([active.slot, active.digest], ["a", suite.digest("1.0.0")])
    }
    const installed = d.stateBytes()
    const again = await d.expectCode(1, ["init"])
    assert.equal(again.out.error?.code, "state_exists")
    assert.deepEqual(d.stateBytes(), installed)
    await suite.assertSettled(d, "1.0.0")

    // The version comes from the image, although the Compose environment still says 1.0.0.
    const promoted = await d.expectCode(0, ["promote", "web", suite.digest("1.1.0")])
    assert.deepEqual([promoted.out.outcome, promoted.out.result?.retired], ["ok", true])
    assert.equal(promoted.out.warnings?.[0]?.code, "release_manifest_not_verified")
    assert.equal(await d.route(), "web-b 1.1.0")
    await d.expectCode(0, ["promote", "worker", suite.digest("1.1.0")])
    // The containers get what their own service declares, and nothing of SigNoz.
    for (const service of ["web", "worker"] as const) {
      const { containerId } = await d.active(service)
      const { stdout } = docker(["inspect", "--format", "{{json .Config}}", containerId ?? ""])
      assert.ok(stdout.includes(SECRET), service)
      assert.equal(stdout.includes(SIGNOZ_SECRET), false, service)
    }
    assert.equal(d.stateBytes().join().includes("SENTINEL"), false)
    await d.expectCode(0, ["rollback", "web"])
    assert.equal(await d.route(), "web-a 1.0.0")
    await d.expectCode(0, ["rollback", "worker"])
    assert.equal((await d.active("worker")).digest, suite.digest("1.0.0"))

    // What Compose had started is recorded by its full ID. One that is left stopped is removed by the
    // next operation, and is not taken for a container of somebody else.
    await d.expectCode(0, ["promote", "api", suite.digest("1.1.0")], {
      shim: `case "$*" in *' rm -v '*) echo "the daemon is busy" >&2; exit 1;; esac`,
    })
    const [stopped = ""] = d.containers("api").filter((entry) => / exited$/.test(entry))
    const { b, a } = (await d.store.readService("api")).slots
    assert.equal(stopped, `${(a.state === "retired" ? a : b).containerId} exited`)
    const repaired = await d.expectCode(0, ["recover"])
    assert.deepEqual(repaired.out.result?.orphans, [])
    assert.equal(d.containers("api").length, 1)
    await d.expectCode(0, ["rollback", "api"])

    // The timer: repeating it with nothing to do changes nothing.
    await d.expectCode(0, ["retire"])
    const settled = d.stateBytes()
    const idle = await d.expectCode(0, ["retire"])
    assert.deepEqual(d.stateBytes(), settled)
    assert.deepEqual(idle.alerts, [])
    assert.equal((idle.out.result as unknown as unknown[]).length, 4)
    await d.expectCode(0, ["retire", "api"])
    await d.expectCode(0, ["recover"])
    await suite.assertSettled(d, "1.0.0")
    assert.equal(d.otherInstance(), other, "the other instance keeps its processes")
  })

  it("refuses a wrong call or configuration with exit 2, without printing what it read", async (t) => {
    const d = await installation(t, suite.releases)
    const before = d.stateBytes()
    for (const args of [
      [],
      ["deploy"],
      ["promote", "web"],
      ["promote", "web", "sha256:123"],
      ["promote", "web", "1.1.0"],
      ["promote", "site", suite.digest("1.1.0")],
      ["promote", "web", suite.digest("1.1.0"), "now"],
      ["rollback"],
      ["rollback", "web", suite.digest("1.1.0")],
      ["recover", "worker"],
      ["init", "web"],
      ["status", "--verbose"],
    ]) {
      const { out } = await d.expectCode(2, args)
      assert.equal(out.outcome, "usage", args.join(" "))
    }
    const configured = (name: string, change: object) => {
      const path = join(d.root, name)
      writeFileSync(path, JSON.stringify({ ...d.configuration, ...change }))
      return path
    }
    for (const [change, reason] of [
      [{ dockerContext: undefined }, /dockerContext is required/],
      [{ environmentId: "" }, /environmentId must not be empty/],
      [{ environmentId: "a b" }, /environmentId must be a name/],
      [{ stateDirectory: "state" }, /stateDirectory must be an absolute path/],
      [{ stateDirectory: "" }, /stateDirectory must not be empty/],
      [{ nginx: { pidfile: "/x" } }, /unknown option nginx.pidfile/],
      [{ timing: { retireTimeoutMs: 0 } }, /timing.retireTimeoutMs must be a positive integer/],
    ] as const) {
      const config = configured("other.json", change)
      assert.match((await d.expectCode(2, ["status"], { config })).out.error?.message ?? "", reason)
    }
    await d.expectCode(2, ["status"], { config: join(d.root, "absent.json") })

    const env = readFileSync(d.envFile, "utf8")
    writeFileSync(d.envFile, env.replace(/^SERVICE_VERSION=.*\n/m, ""))
    const missing = await d.expectCode(2, ["promote", "web", suite.digest("1.1.0")])
    assert.match(missing.out.error?.message ?? "", /SERVICE_VERSION is not set in/)
    // Compose quotes the broken line, which `launch` checks that nobody sees.
    writeFileSync(d.envFile, `${env}BROKEN ${env.split("SLOT_TOKEN=")[1]}`)
    await d.expectCode(2, ["promote", "web", suite.digest("1.1.0")])
    // The containers that Compose started carry no probe, so without the file nothing is known, or
    // decided, about them.
    assert.match(JSON.stringify((await d.expectCode(3, ["status"])).out), /slot_unobservable/)
    writeFileSync(d.envFile, env)

    // A message of Docker itself may quote a secret, and `launch` checks that nobody sees it.
    const quoted = await d.expectCode(0, ["retire", "web"], {
      shim: `case "$*" in *' ps -a '*) echo "the daemon quotes ${SECRET}" >&2; exit 1;; esac`,
    })
    assert.match(JSON.stringify(quoted.logs), /the daemon quotes \[redacted\]/)

    // Without the firewall nothing that has a network starts, as with Compose.
    rmSync(d.firewall)
    const unprotected = await d.expectCode(1, ["promote", "api", suite.digest("1.1.0")])
    assert.match(unprotected.out.error?.message ?? "", /bind source path does not exist/)
    writeFileSync(d.firewall, "")

    const absent = `sha256:${"0".repeat(64)}`
    const unknown = await d.expectCode(1, ["promote", "web", absent])
    assert.match(unknown.out.error?.message ?? "", /is not on this machine; pull it/)
    assert.deepEqual(d.stateBytes(), before)
    await suite.assertSettled(d, "1.0.0")

    const bad = (change: object) => {
      const path = join(d.root, `bad-${Math.random().toString(16).slice(2)}.json`)
      writeFileSync(path, JSON.stringify({ ...d.configuration, ...change }))
      return path
    }
    // candidateDir is gone, and the state directory is a directory of this user only.
    const removedOption = await d.expectCode(2, ["status"], {
      config: bad({ nginx: { ...d.configuration.nginx, candidateDir: "/tmp" } }),
    })
    assert.match(removedOption.out.error?.message ?? "", /candidateDir.*stateDirectory/)
    const common = join(d.root, "common")
    writeFileSync(common, "")
    await d.expectCode(2, ["status"], { config: bad({ stateDirectory: common }) })
    assert.deepEqual(
      readdirSync(d.stateDirectory).filter((n) => n.startsWith(".portfolio-candidate-")),
      []
    )
    // A leftover of a dead operation with our own prefix is swept; one that is not is left.
    const stale = join(d.stateDirectory, ".portfolio-candidate-dead")
    mkdirSync(stale, { mode: 0o700 })
    writeFileSync(join(stale, "nginx.conf"), "")
    const loose = join(d.stateDirectory, ".portfolio-candidate-loose")
    mkdirSync(loose)
    chmodSync(loose, 0o755)
    const target = join(d.root, "target")
    mkdirSync(target, { mode: 0o700 })
    writeFileSync(join(target, "keep"), "")
    symlinkSync(target, join(d.stateDirectory, ".portfolio-candidate-link"))
    await d.expectCode(0, ["promote", "web", suite.digest("1.1.0")])
    assert.equal(existsSync(stale), false)
    assert.deepEqual(
      readdirSync(d.stateDirectory).filter((n) => /^\.portfolio-candidate-[0-9A-Za-z]{6}$/.test(n)),
      []
    )
    for (const kept of [
      loose,
      join(target, "keep"),
      join(d.stateDirectory, ".portfolio-candidate-link"),
    ]) {
      assert.ok(existsSync(kept), kept)
    }
    rmSync(loose, { recursive: true, force: true })
    rmSync(target, { recursive: true, force: true })
    rmSync(join(d.stateDirectory, ".portfolio-candidate-link"), { force: true })
    await d.expectCode(0, ["rollback", "web"])

    // The ones that the orchestrator started do, so repairing them does not depend on that file.
    for (const service of ["web", "api", "rum"]) {
      await d.expectCode(0, ["promote", service, suite.digest("1.1.0")])
    }
    writeFileSync(d.envFile, "")
    for (const command of ["status", "retire", "recover"]) {
      const { logs } = await d.expectCode(0, [command])
      assert.ok(logs.some(({ event }) => event === "deploy.cli.compose-unavailable"))
    }
    writeFileSync(d.envFile, env)
    await suite.assertSettled(d, "1.1.0")
  })
})
describe("operator CLI: a service that is down is never exit 0", { timeout: 600_000 }, () => {
  it("on the edge, for the service, for a neighbour and for each command", async (t) => {
    const d = await installation(t, suite.releases)
    // The new version dies right after the reload that gives it the traffic.
    const dying = `case "$*" in *'${RELOAD}'*)
  $real "$@"; status=$?
  $real --context "$2" kill --signal SIGKILL $($real --context "$2" ps -q --filter label=io.portfolio.p3o.environment=${d.configuration.environmentId} --filter label=io.portfolio.p3o.service=web --filter label=io.portfolio.p3o.slot=b) >/dev/null
  exit $status;; esac`
    const promoted = await d.cli(["promote", "web", suite.digest("1.1.0")], { shim: dying })
    assert.notEqual(promoted.code, 0, JSON.stringify(promoted.out))
    assert.ok(promoted.alerts.length > 0)
    if (promoted.code === 3) assert.equal(promoted.out.result?.unavailable?.[0]?.service, "web")
    await d.cli(["recover"])
    await d.cli(["retire", "web"])
    await d.expectCode(0, ["promote", "web", suite.digest("1.1.0")])
    await suite.assertSettled(d, "1.1.0")

    // Nothing is left to go back to: every command keeps saying so.
    suite.crash((await d.active("web")).containerId ?? "")
    for (const command of [["status"], ["retire", "web"], ["retire"], ["recover"]]) {
      const down = await d.expectCode(3, command)
      assert.equal(down.out.outcome, "attention")
      assert.match(JSON.stringify(down.out.result), /"web"/)
      if (command[0] !== "status") {
        assert.equal(down.alerts[0]?.kind, "service-unavailable", command.join(" "))
      }
    }
    await d.expectCode(0, ["promote", "web", suite.digest("1.2.0")])
    await suite.assertSettled(d, "1.2.0")

    // A neighbour that goes down while the operation runs is its business too.
    const neighbour = (await d.active("rum")).containerId
    const beside = await d.expectCode(3, ["promote", "api", suite.digest("1.1.0")], {
      shim: `case "$*" in *'${RELOAD}'*) $real --context "$2" kill --signal SIGKILL ${neighbour} >/dev/null;; esac`,
    })
    assert.deepEqual(
      beside.out.result?.unavailable?.map(({ service }) => service),
      ["rum"]
    )
    await d.expectCode(0, ["promote", "rum", suite.digest("1.1.0")])

    // A version that cannot start under the restart policy never gets the traffic nor stays.
    const broken = await d.expectCode(1, ["promote", "web", suite.digest("9.0.0")])
    assert.match(broken.out.error?.message ?? "", /did not become ready|before readiness/)
    await suite.assertSettled(d, "1.2.0")
  })

  it("on the worker, also when the new one stops after the old one was signalled", async (t) => {
    const d = await installation(t, suite.releases)
    const dying = `case "$*" in *'${SIGNAL}'*)
  $real --context "$2" kill --signal SIGKILL $($real --context "$2" ps -q --filter label=io.portfolio.p3o.environment=${d.configuration.environmentId} --filter label=io.portfolio.p3o.service=worker) >/dev/null;; esac`
    const promoted = await d.expectCode(3, ["promote", "worker", suite.digest("1.1.0")], {
      shim: dying,
    })
    assert.equal(promoted.out.result?.retired, true, "the operation itself reached its end")
    assert.equal(promoted.alerts[0]?.kind, "service-unavailable")
    await d.expectCode(3, ["status"])
    await d.expectCode(3, ["retire", "worker"])
    await d.expectCode(0, ["promote", "worker", suite.digest("1.2.0")])
    await suite.assertSettled(d, "1.0.0")
  })

  it("keeps failing while a slot drains past the second limit, and alerts once", async (t) => {
    const d = await installation(t, suite.releases, { alertAfterMs: 1_000 })
    await d.cli(["promote", "web", suite.digest("1.1.0")], { shim: d.killAt(SIGNAL) })
    const { secondDeadlineAt } = (await d.store.readService("web")).slots.a
    await waitFor(() => (Date.now() > Date.parse(secondDeadlineAt ?? "") ? true : undefined))
    const first = await d.expectCode(3, ["retire"])
    assert.deepEqual(
      first.alerts.map(({ kind, service }) => [kind, service]),
      [["second-limit-exceeded", "web"]]
    )
    const second = await d.expectCode(3, ["retire"])
    assert.deepEqual(second.alerts, [], "the alert is raised once")
    assert.match(JSON.stringify((await d.expectCode(3, ["status"])).out), /second_limit_exceeded/)

    // The documented way out of an uncertain signal.
    const { a } = (await d.store.readService("web")).slots
    docker(["kill", "--signal", "SIGTERM", a.containerId ?? ""])
    await d.expectCode(0, ["retire"])
    await suite.assertSettled(d, "1.1.0")
  })
})
describe("operator CLI: the worker is asked where it answers", { timeout: 300_000 }, () => {
  it("keeps the port that it started with when Compose changes or cannot be read", async (t) => {
    const d = await installation(t, suite.releases)
    const compose = readFileSync(d.composeFile, "utf8")
    const onPort = (port: string) =>
      compose.replace(/"WORKER_HEALTH_PORT":"[^"]*"/g, `"WORKER_HEALTH_PORT":"${port}"`)
    writeFileSync(d.composeFile, onPort("9500"))
    await d.expectCode(0, ["promote", "worker", suite.digest("1.1.0")])
    const environment = docker([
      ...["inspect", "--format", "{{json .Config.Env}}"],
      (await d.active("worker")).containerId ?? "",
    ]).stdout
    assert.match(environment, /WORKER_HEALTH_PORT=9500/)
    for (const content of [onPort("9464"), "not a Compose file"]) {
      writeFileSync(d.composeFile, content)
      for (const args of [["status"], ["retire", "worker"]]) {
        const { out } = await d.cli(args)
        const problems = (out.problems ?? []).filter(({ service }) => service === "worker")
        assert.deepEqual(problems, [], args.join(" "))
      }
    }
    writeFileSync(d.composeFile, compose)
    await d.expectCode(0, ["status"])
  })
})
describe("operator CLI: the image with test content (CA-40)", { timeout: 300_000 }, () => {
  const marked = /has test content \(label io\.portfolio\.content\)/

  it("is not started by its digest, and a clean one is still promoted and rolled back", async (t) => {
    const d = await installation(t, suite.releases)
    const include = () => readFileSync(join(d.nginx.portfolioDir, "upstreams.conf"), "utf8")
    const before = [include(), ...d.stateBytes()]
    const web = await d.expectCode(1, ["promote", "web", suite.digest(TEST_CONTENT)])
    assert.match(web.out.error?.message ?? "", marked)
    assert.deepEqual([include(), ...d.stateBytes()], before)
    const worker = await d.expectCode(1, ["promote", "worker", suite.digest(TEST_CONTENT)])
    assert.match(worker.out.error?.message ?? "", marked)
    await suite.assertSettled(d, "1.0.0")

    await d.expectCode(0, ["promote", "web", suite.digest("1.1.0")])
    assert.equal(await d.route(), "web-b 1.1.0")
    await d.expectCode(0, ["rollback", "web"])
    await suite.assertSettled(d, "1.0.0")
  })

  it("is neither recorded, reactivated nor adopted when it already runs", async (t) => {
    const d = await installation(t, suite.releases, { init: false })
    const compose = readFileSync(d.composeFile, "utf8")
    const { services, ...rest } = JSON.parse(compose) as {
      services: Record<string, { image: string }>
    }
    const image = `${suite.releases.repository}@${suite.digest(TEST_CONTENT)}`
    const changed = { ...services, "web-a": { ...services["web-a"], image } }
    writeFileSync(d.composeFile, JSON.stringify({ ...rest, services: changed }))
    d.composeUp(["web-a"])
    writeFileSync(d.composeFile, compose)
    const init = await d.expectCode(1, ["init"])
    assert.equal(init.out.error?.code, "initial_container_refused")
    assert.match(init.out.error?.message ?? "", marked)
    assert.deepEqual(d.stateBytes(), ["", "", "", ""])

    // As a CLI without this check would have left it: recorded, and then draining.
    await d.store.ensureService("web", {
      activeSlot: "a",
      activeDigest: suite.digest(TEST_CONTENT),
      activeContainerId: d.composeId("web-a"),
      loadedIncludeUnproven: true,
    })
    await d.expectCode(0, ["init"])
    const killed = await d.cli(["promote", "web", suite.digest("1.1.0")], { env: switched })
    assert.equal(killed.signal, "SIGKILL")
    const { a, b } = (await d.store.readService("web")).slots
    assert.deepEqual([a.state, b.state], ["draining", "active"])
    const before = d.stateBytes()
    const rollback = await d.expectCode(1, ["rollback", "web"])
    assert.equal(rollback.out.error?.code, "image_refused")
    assert.match(rollback.out.error?.message ?? "", marked)
    assert.deepEqual(d.stateBytes(), before)
    assert.equal(await d.route(), "web-b 1.1.0")

    // Not even as the only one that answers. The way out is the one of the guide.
    suite.crash(b.containerId ?? "")
    const recover = await d.expectCode(1, ["recover"])
    assert.equal(recover.out.error?.code, "image_refused")
    assert.deepEqual(d.stateBytes(), before)
    assert.doesNotMatch(await d.route(), /^web-a/)
    docker(["stop", a.containerId ?? ""])
    await d.expectCode(3, ["recover"])
    await d.expectCode(0, ["promote", "web", suite.digest("1.2.0")])
    await suite.assertSettled(d, "1.2.0")
  })
})
describe("operator CLI: first installation", { timeout: 300_000 }, () => {
  it("refuses what it cannot identify as the only container in service", async (t) => {
    const d = await installation(t, suite.releases, {
      up: ["web-a", "web-b", "api-a", "rum-a", "worker"],
    })
    const refusal = async () => {
      const { out } = await d.expectCode(1, ["init"])
      assert.deepEqual(d.stateBytes(), ["", "", "", ""])
      assert.equal(out.error?.code, "initial_container_refused", out.error?.message)
      return out.error?.message ?? ""
    }
    // Compose starts both slots today, and only one of them may serve.
    assert.match(await refusal(), /web: slot b also has a running container/)
    const id = d.composeId
    docker(["stop", "-t", "2", id("web-b")])
    docker(["pause", id("api-a")])
    assert.match(await refusal(), /api: container \w+ is not ready/)
    docker(["unpause", id("api-a")])
    docker(["rm", "-f", id("worker")])
    assert.match(await refusal(), /worker: slot b has no running container/)
    d.composeUp(["worker"])

    docker(["exec", d.nginx.container, "sh", "-c", "mv /tmp/nginx.pid /tmp/moved.pid"])
    assert.equal((await d.expectCode(1, ["init"])).out.error?.code, "nginx_unobservable")
    assert.deepEqual(d.stateBytes(), ["", "", "", ""])
    docker(["exec", d.nginx.container, "sh", "-c", "mv /tmp/moved.pid /tmp/nginx.pid"])

    // A state that cannot be read is still a state.
    const corrupt = join(d.stateDirectory, "rum-state.json")
    writeFileSync(corrupt, "{")
    const { out } = await d.expectCode(1, ["init"])
    assert.equal(out.error?.code, "state_corrupt")
    assert.equal(readFileSync(corrupt, "utf8"), "{")
    rmSync(corrupt)

    // The include, not the slot order, says which one serves.
    const include = join(d.nginx.portfolioDir, "upstreams.conf")
    const content = readFileSync(include, "utf8")
    docker(["start", id("web-b")])
    docker(["stop", "-t", "2", id("web-a")])
    assert.match(await refusal(), /web: slot a has no running container/)
    writeFileSync(include, content.replace("web/a.sock", "web/b.sock"))
    docker(["exec", d.nginx.container, "nginx", "-s", "reload"])
    await d.expectCode(0, ["init"])
    assert.deepEqual((await d.active("web")).containerId, id("web-b"))
    await d.expectCode(0, ["recover"])
    assert.equal(await d.route(), "web-b 1.0.0")
  })
})
