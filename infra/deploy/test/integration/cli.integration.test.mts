import assert from "node:assert/strict"
import { spawn } from "node:child_process"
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
import { after, before, describe, it } from "node:test"
import { pathToFileURL } from "node:url"

import {
  SECRET,
  SIGNOZ_SECRET,
  SERVICE_NAMES,
  installation,
  publishReleases,
  type Installation,
  type Releases,
} from "../helpers/cli-env.mts"
import { NODE_IMAGE, docker, uniqueName, waitFor } from "../helpers/deploy-env.mts"
import { dockerCommands, wayOut } from "../helpers/guide.mts"

const RELOAD = "kill -HUP"
const SIGNAL = "kill --signal SIGTERM"

let releases: Releases
before(async () => {
  releases = await publishReleases(["1.0.0", "1.1.0", "1.2.0", "9.0.0"])
})
after(() => releases?.dispose())
const digest = (version: string) => releases.get(version).digest

const crash = (id: string) => docker(["kill", "--signal", "SIGKILL", id])

// What the guide promises after any accident: everything answers and nothing is left behind.
const assertSettled = async (d: Installation, version: string) => {
  const status = await d.expectCode(0, ["status"])
  assert.deepEqual(status.alerts, [])
  assert.equal(await d.route(), `web-${(await d.active("web")).slot} ${version}`)
  for (const service of SERVICE_NAMES) {
    const { containerId } = await d.active(service)
    const running = d.containers(service)
    assert.equal(running.length, 1, `${service}: ${running.join()}`)
    assert.match(running[0] ?? "", / running$/)
    assert.ok(containerId)
    const id = docker(["inspect", "--format", "{{.Id}}", containerId]).stdout.trim()
    assert.equal(running[0], `${id} running`)
  }
}

describe("operator CLI: the daily path", { timeout: 600_000 }, () => {
  it("installs, promotes, rolls back and retires with exit 0, beside another Nginx", async (t) => {
    const d = await installation(t, releases, { init: false })
    const other = d.otherInstance()
    assert.equal(other.split("\n").length, 2)

    const absent = await d.expectCode(3, ["status"])
    assert.equal(JSON.stringify(absent.out).match(/"code":"state_missing"/g)?.length, 4)
    assert.deepEqual((await d.expectCode(1, ["promote", "web", digest("1.1.0")])).out.error, {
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
      assert.deepEqual([active.slot, active.digest], ["a", digest("1.0.0")])
    }
    const installed = d.stateBytes()
    const again = await d.expectCode(1, ["init"])
    assert.equal(again.out.error?.code, "state_exists")
    assert.deepEqual(d.stateBytes(), installed)
    await assertSettled(d, "1.0.0")

    // The version comes from the image, although the Compose environment still says 1.0.0.
    const promoted = await d.expectCode(0, ["promote", "web", digest("1.1.0")])
    assert.deepEqual([promoted.out.outcome, promoted.out.result?.retired], ["ok", true])
    assert.equal(promoted.out.warnings?.[0]?.code, "release_manifest_not_verified")
    assert.equal(await d.route(), "web-b 1.1.0")
    await d.expectCode(0, ["promote", "worker", digest("1.1.0")])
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
    assert.equal((await d.active("worker")).digest, digest("1.0.0"))

    // What Compose had started is recorded by its full ID. One that is left stopped is removed by the
    // next operation, and is not taken for a container of somebody else.
    await d.expectCode(0, ["promote", "api", digest("1.1.0")], {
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
    await assertSettled(d, "1.0.0")
    assert.equal(d.otherInstance(), other, "the other instance keeps its processes")
  })

  it("refuses a wrong call or configuration with exit 2, without printing what it read", async (t) => {
    const d = await installation(t, releases)
    const before = d.stateBytes()
    for (const args of [
      [],
      ["deploy"],
      ["promote", "web"],
      ["promote", "web", "sha256:123"],
      ["promote", "web", "1.1.0"],
      ["promote", "site", digest("1.1.0")],
      ["promote", "web", digest("1.1.0"), "now"],
      ["rollback"],
      ["rollback", "web", digest("1.1.0")],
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
    const missing = await d.expectCode(2, ["promote", "web", digest("1.1.0")])
    assert.match(missing.out.error?.message ?? "", /SERVICE_VERSION is not set in/)
    // Compose quotes the broken line, which `launch` checks that nobody sees.
    writeFileSync(d.envFile, `${env}BROKEN ${env.split("SLOT_TOKEN=")[1]}`)
    await d.expectCode(2, ["promote", "web", digest("1.1.0")])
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
    const unprotected = await d.expectCode(1, ["promote", "api", digest("1.1.0")])
    assert.match(unprotected.out.error?.message ?? "", /bind source path does not exist/)
    writeFileSync(d.firewall, "")

    const absent = `sha256:${"0".repeat(64)}`
    const unknown = await d.expectCode(1, ["promote", "web", absent])
    assert.match(unknown.out.error?.message ?? "", /is not on this machine; pull it/)
    assert.deepEqual(d.stateBytes(), before)
    await assertSettled(d, "1.0.0")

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
    await d.expectCode(0, ["promote", "web", digest("1.1.0")])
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
      await d.expectCode(0, ["promote", service, digest("1.1.0")])
    }
    writeFileSync(d.envFile, "")
    for (const command of ["status", "retire", "recover"]) {
      const { logs } = await d.expectCode(0, [command])
      assert.ok(logs.some(({ event }) => event === "deploy.cli.compose-unavailable"))
    }
    writeFileSync(d.envFile, env)
    await assertSettled(d, "1.1.0")
  })
})

describe("operator CLI: a service that is down is never exit 0", { timeout: 600_000 }, () => {
  it("on the edge, for the service, for a neighbour and for each command", async (t) => {
    const d = await installation(t, releases)
    // The new version dies right after the reload that gives it the traffic.
    const dying = `case "$*" in *'${RELOAD}'*)
  $real "$@"; status=$?
  $real --context "$2" kill --signal SIGKILL $($real --context "$2" ps -q --filter label=io.portfolio.p3o.environment=${d.configuration.environmentId} --filter label=io.portfolio.p3o.service=web --filter label=io.portfolio.p3o.slot=b) >/dev/null
  exit $status;; esac`
    const promoted = await d.cli(["promote", "web", digest("1.1.0")], { shim: dying })
    assert.notEqual(promoted.code, 0, JSON.stringify(promoted.out))
    assert.ok(promoted.alerts.length > 0)
    if (promoted.code === 3) assert.equal(promoted.out.result?.unavailable?.[0]?.service, "web")
    await d.cli(["recover"])
    await d.cli(["retire", "web"])
    await d.expectCode(0, ["promote", "web", digest("1.1.0")])
    await assertSettled(d, "1.1.0")

    // Nothing is left to go back to: every command keeps saying so.
    crash((await d.active("web")).containerId ?? "")
    for (const command of [["status"], ["retire", "web"], ["retire"], ["recover"]]) {
      const down = await d.expectCode(3, command)
      assert.equal(down.out.outcome, "attention")
      assert.match(JSON.stringify(down.out.result), /"web"/)
      if (command[0] !== "status") {
        assert.equal(down.alerts[0]?.kind, "service-unavailable", command.join(" "))
      }
    }
    await d.expectCode(0, ["promote", "web", digest("1.2.0")])
    await assertSettled(d, "1.2.0")

    // A neighbour that goes down while the operation runs is its business too.
    const neighbour = (await d.active("rum")).containerId
    const beside = await d.expectCode(3, ["promote", "api", digest("1.1.0")], {
      shim: `case "$*" in *'${RELOAD}'*) $real --context "$2" kill --signal SIGKILL ${neighbour} >/dev/null;; esac`,
    })
    assert.deepEqual(
      beside.out.result?.unavailable?.map(({ service }) => service),
      ["rum"]
    )
    await d.expectCode(0, ["promote", "rum", digest("1.1.0")])

    // A version that cannot start under the restart policy never gets the traffic nor stays.
    const broken = await d.expectCode(1, ["promote", "web", digest("9.0.0")])
    assert.match(broken.out.error?.message ?? "", /did not become ready|before readiness/)
    await assertSettled(d, "1.2.0")
  })

  it("on the worker, also when the new one stops after the old one was signalled", async (t) => {
    const d = await installation(t, releases)
    const dying = `case "$*" in *'${SIGNAL}'*)
  $real --context "$2" kill --signal SIGKILL $($real --context "$2" ps -q --filter label=io.portfolio.p3o.environment=${d.configuration.environmentId} --filter label=io.portfolio.p3o.service=worker) >/dev/null;; esac`
    const promoted = await d.expectCode(3, ["promote", "worker", digest("1.1.0")], { shim: dying })
    assert.equal(promoted.out.result?.retired, true, "the operation itself reached its end")
    assert.equal(promoted.alerts[0]?.kind, "service-unavailable")
    await d.expectCode(3, ["status"])
    await d.expectCode(3, ["retire", "worker"])
    await d.expectCode(0, ["promote", "worker", digest("1.2.0")])
    await assertSettled(d, "1.0.0")
  })

  it("keeps failing while a slot drains past the second limit, and alerts once", async (t) => {
    const d = await installation(t, releases, { alertAfterMs: 1_000 })
    await d.cli(["promote", "web", digest("1.1.0")], { shim: d.killAt(SIGNAL) })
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
    await assertSettled(d, "1.1.0")
  })
})

describe(
  "operator CLI: what is down or unproven at the end is never exit 0",
  { timeout: 900_000 },
  () => {
    const dieAfterStates = (count: number) => ({
      NODE_OPTIONS: `--import=${pathToFileURL(join(import.meta.dirname, "../helpers/die-after-state.mts")).href}`,
      DIE_AFTER_STATES: String(count),
    })
    // The first state that a promotion saves is its intent, and the second one is the switch.
    const switched = dieAfterStates(2)
    // recover() keeps a container that is not ours in a retired slot, and the row of the guide ends it.
    const followGuide = async (d: Installation, service: "web" | "api"): Promise<string> => {
      let left = ""
      for (let round = 0; round < 2; round++) {
        const { out } = await d.expectCode(3, ["recover"])
        const orphans = out.result?.orphans as {
          readonly service: string
          readonly containerId: string
          readonly terminated: boolean
          readonly reason?: string
        }[]
        assert.deepEqual(
          orphans.map((entry) => [entry.service, entry.terminated, entry.reason]),
          [[service, false, "not_recorded"]]
        )
        left = orphans[0]?.containerId ?? ""
        const state = docker(["inspect", "--format", "{{.State.Status}}", left]).stdout.trim()
        assert.equal(state, "running", "nobody proved that it may be ended")
      }
      const cell = wayOut("orphan_slot_container", "reason: not_recorded")
      const commands = dockerCommands(cell, left)
      assert.equal(commands.length, 2)
      for (const command of commands) docker(command)
      await d.expectCode(0, ["recover"])
      return left
    }
    const refused = async (d: Installation, args: readonly string[], cause: RegExp) => {
      const outcome = await d.cli(args)
      const printed = JSON.stringify(outcome.out)
      assert.ok([1, 3].includes(outcome.code ?? 0), `${args.join(" ")}: ${outcome.code} ${printed}`)
      assert.match(printed, cause, args.join(" "))
      return outcome
    }

    it("init looks again at the services that an interrupted one had recorded", async (t) => {
      const d = await installation(t, releases, { init: false })
      assert.equal((await d.cli(["init"], { env: dieAfterStates(1) })).signal, "SIGKILL")
      const web = (await d.active("web")).containerId ?? ""
      const partial = d.stateBytes()
      docker(["rm", "-f", web])
      const { out } = await refused(d, ["init"], /"service":"web","code":"active_slot_stopped"/)
      assert.equal(out.error?.code, "initial_container_refused")
      assert.deepEqual(d.stateBytes(), partial, "nothing is recorded beside a service that is down")
      // Compose brings another container back, which is not the recorded one.
      d.composeUp(["web-a"])
      await refused(d, ["status"], /"service":"web","code":"active_slot_stopped"/)
    })

    it("init refuses a container in the empty slot of a service that it had recorded", async (t) => {
      const d = await installation(t, releases, { init: false })
      assert.equal((await d.cli(["init"], { env: dieAfterStates(1) })).signal, "SIGKILL")
      const partial = d.stateBytes()
      d.composeUp(["web-b"])
      const extra = d.composeId("web-b")
      const { out } = await d.expectCode(1, ["init"])
      assert.equal(out.error?.code, "initial_container_refused")
      assert.match(JSON.stringify(out.error?.details), new RegExp(extra))
      assert.deepEqual(d.stateBytes(), partial)
      assert.ok(d.containers("web").includes(`${extra} running`), "nobody authorized its end")
      docker(["stop", extra])
      await d.expectCode(0, ["init"])
      docker(["rm", extra])
      await assertSettled(d, "1.0.0")
    })

    it("names a stopped container of ours that no state records and never removes it without proof", async (t) => {
      const d = await installation(t, releases)
      const stray = uniqueName("stray").toLowerCase()
      const labels = [
        `--label`,
        `io.portfolio.p3o.environment=${d.configuration.environmentId}`,
        `--label`,
        `io.portfolio.p3o.service=web`,
        `--label`,
        `io.portfolio.p3o.slot=b`,
      ]
      docker([
        ...["run", "-d", "--name", stray, "--entrypoint", "sleep", ...labels],
        ...[NODE_IMAGE, "60"],
      ])
      t.after(() => docker(["rm", "-f", "-v", stray], { allowFailure: true }))
      docker(["stop", "-t", "2", stray])
      const unproven = await d.expectCode(3, ["recover"])
      const orphans = unproven.out.result?.orphans as { containerId: string; terminated: boolean }[]
      assert.deepEqual(
        orphans.map(({ containerId, terminated }) => [containerId, terminated]),
        [[stray, false]]
      )
      assert.equal(
        docker(["inspect", "--format", "{{.State.Status}}", stray]).stdout.trim(),
        "exited"
      )
      const status = await d.expectCode(3, ["status"])
      assert.match(
        JSON.stringify(status.out.problems),
        /"code":"orphan_slot_container","containerId":"[^"]*"[^}]*"cause":"it is stopped"/
      )
      docker(["rm", "-f", stray])
      await d.expectCode(0, ["status"])
      await assertSettled(d, "1.0.0")
    })

    it("no command takes ready containers for a service when Nginx is gone", async (t) => {
      const d = await installation(t, releases)
      assert.equal(
        (await d.cli(["promote", "web", digest("1.1.0")], { env: switched })).signal,
        "SIGKILL"
      )
      const { a, b } = (await d.store.readService("web")).slots
      assert.deepEqual([a.state, b.state], ["draining", "active"])
      docker(["exec", d.nginx.container, "sh", "-c", "mv /tmp/nginx.pid /tmp/moved.pid"])
      for (const args of [
        ["status"],
        ["retire", "web"],
        ["retire"],
        ["recover"],
        ["rollback", "web"],
      ]) {
        await refused(d, args, /nginx_unobservable/)
      }
      docker(["exec", d.nginx.container, "sh", "-c", "mv /tmp/moved.pid /tmp/nginx.pid"])
      await d.expectCode(0, ["retire"])
      await assertSettled(d, "1.1.0")
    })

    it("status names a draining slot that Nginx may still use", async (t) => {
      const d = await installation(t, releases)
      await d.cli(["promote", "web", digest("1.1.0")], { env: switched })
      // The rollback reloads, takes it for a failure, puts the include back and dies before reloading.
      const flag = join(d.root, "reloaded")
      const killed = await d.cli(["rollback", "web"], {
        shim: `case "$*" in *'${RELOAD}'*)
  if [ -e ${flag} ]; then kill -9 $PPID; exit 1; fi; : > ${flag}; $real "$@"; exit 1;; esac`,
      })
      assert.equal(killed.signal, "SIGKILL")
      assert.equal(await d.route(), "web-a 1.0.0", "Nginx uses the slot that the state drains")
      await refused(d, ["status"], /"service":"web","code":"loaded_include_unproven"/)
      crash((await d.store.readService("web")).slots.a.containerId ?? "")
      assert.notEqual(await d.route(), "web-b 1.1.0")
      const { out } = await refused(d, ["status"], /loaded_include_unproven/)
      assert.match(JSON.stringify(out), /"service":"web","serving":false/)
      await d.expectCode(0, ["recover"])
      await assertSettled(d, "1.1.0")
    })

    it("recover and retire name an overdue slot and a container that no state records", async (t) => {
      const d = await installation(t, releases, { alertAfterMs: 1_000 })
      await d.cli(["promote", "web", digest("1.1.0")], { shim: d.killAt(SIGNAL) })
      const { a } = (await d.store.readService("web")).slots
      await waitFor(() => (Date.now() > Date.parse(a.secondDeadlineAt ?? "") ? true : undefined))
      await refused(d, ["recover"], /"service":"web","code":"second_limit_exceeded"/)
      docker(["kill", "--signal", "SIGTERM", a.containerId ?? ""])
      await waitFor(() =>
        d.containers("web").some((entry) => / exited$/.test(entry)) ? true : undefined
      )
      await d.expectCode(0, ["retire"])

      // What portfolio.service does today at boot: Compose starts the slot that is retired.
      d.composeUp(["api-b"])
      const args = ["promote", "api", digest("1.1.0")]
      for (const command of [["status"], ["retire", "api"], ["retire"], args]) {
        await refused(d, command, /"service":"api","code":"orphan_slot_container"/)
      }
      // Compose's container is not ours to stop or remove without proof: recover reports it, however
      // often it is repeated, and the guide says how to end it.
      await followGuide(d, "api")
      await d.expectCode(0, args)

      // One with our labels, whose name only begins like that of the active container.
      const { containerId, slot } = await d.active("web")
      const stray = `${containerId}-stray`
      const labels = { service: "web", slot: slot === "a" ? "b" : "a" }
      docker([
        ...["run", "-d", "--init", "--name", stray, "--entrypoint", "sleep"],
        ...["--label", `io.portfolio.p3o.environment=${d.configuration.environmentId}`],
        ...Object.entries(labels).flatMap(([key, value]) => [
          ...["--label", `io.portfolio.p3o.${key}=${value}`],
        ]),
        ...[NODE_IMAGE, "600"],
      ])
      t.after(() => docker(["rm", "-f", "-v", stray], { allowFailure: true }))
      assert.equal(await followGuide(d, "web"), stray)
      await d.expectCode(0, ["promote", "web", digest("1.0.0")])
      await d.expectCode(0, ["promote", "web", digest("1.1.0")])
      await assertSettled(d, "1.1.0")
    })
  }
)

describe("operator CLI: the worker is asked where it answers", { timeout: 300_000 }, () => {
  it("keeps the port that it started with when Compose changes or cannot be read", async (t) => {
    const d = await installation(t, releases)
    const compose = readFileSync(d.composeFile, "utf8")
    const onPort = (port: string) =>
      compose.replace(/"WORKER_HEALTH_PORT":"[^"]*"/g, `"WORKER_HEALTH_PORT":"${port}"`)
    writeFileSync(d.composeFile, onPort("9500"))
    await d.expectCode(0, ["promote", "worker", digest("1.1.0")])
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

describe("operator CLI: two at the same time", { timeout: 600_000 }, () => {
  it("every other command waits its turn outside with exit 75 and changes nothing", async (t) => {
    const d = await installation(t, releases)
    const gate = join(d.root, "gate")
    const first = d.launch(["promote", "web", digest("1.1.0")], {
      shim: `case "$*" in *' start '*) : > ${gate}.reached; while [ ! -e ${gate} ]; do sleep 0.05; done;; esac`,
    })
    await waitFor(() => (existsSync(`${gate}.reached`) ? true : undefined))
    const before = d.stateBytes()
    for (const args of [
      ["promote", "web", digest("1.2.0")],
      ["promote", "worker", digest("1.2.0")],
      ["rollback", "api"],
      ["recover"],
      ["retire"],
      ["init"],
      ["status"],
    ]) {
      const refused = await d.expectCode(75, args)
      assert.equal(refused.out.outcome, "locked")
      assert.match(JSON.stringify(refused.out), new RegExp(`"pid":${first.child.pid}`))
    }
    assert.deepEqual(d.stateBytes(), before)
    assert.equal(await d.route(), "web-a 1.0.0")

    writeFileSync(gate, "")
    const done = await first.finished
    assert.equal(done.code, 0, JSON.stringify(done))
    await assertSettled(d, "1.1.0")
  })

  it("a retire of every service keeps the lock from the first to the last", async (t) => {
    const d = await installation(t, releases)
    const gate = join(d.root, "gate")
    const running = d.launch(["retire"], {
      shim: `case "$*" in *' ps -a '*service=web*) : > ${gate}.reached; while [ ! -e ${gate} ]; do sleep 0.05; done;; esac`,
    })
    await waitFor(() => (existsSync(`${gate}.reached`) ? true : undefined))
    // It waits in the kernel queue, and takes the lock as soon as it is free for a moment.
    const waiting = spawn(
      "flock",
      [join(d.stateDirectory, ".deploy.flock"), "sh", "-c", "date +%s%N; sleep 3"],
      { stdio: ["ignore", "pipe", "ignore"] }
    )
    let taken = ""
    waiting.stdout.setEncoding("utf8").on("data", (chunk: string) => (taken += chunk))
    const released = new Promise((resolve) => waiting.once("close", resolve))
    writeFileSync(gate, "")
    const outcome = await running.finished
    assert.equal(outcome.code, 0, JSON.stringify(outcome.out))
    await released
    assert.match(taken, /^\d+\n$/, "the contender had its turn afterwards")
  })

  it("two that start together: one version wins and both say what happened", async (t) => {
    const d = await installation(t, releases)
    for (let round = 0; round < 3; round++) {
      const versions = ["1.1.0", "1.2.0"] as const
      const outcomes = await Promise.all(
        versions.map((version) => d.cli(["promote", "web", digest(version)]))
      )
      const winners = versions.filter((_, index) => outcomes[index]?.code === 0)
      for (const { code } of outcomes) assert.ok(code === 0 || code === 75, String(code))
      assert.ok(winners.length >= 1)
      const active = await d.active("web")
      assert.ok(winners.some((version) => digest(version) === active.digest))
      await assertSettled(d, digest("1.1.0") === active.digest ? "1.1.0" : "1.2.0")
    }
  })

  it("signals to the whole process group change nothing at any point", async (t) => {
    const d = await installation(t, releases)
    // What Ctrl-C and a lost SSH session do, while the real command is pending and after it ran.
    const signalled = async (args: readonly string[], at: string, version: string) => {
      const gate = join(d.root, `group-${at.replace(/\W/g, "")}-${args[1]}`)
      const pause = (step: number) =>
        `: > ${gate}.${step}; while [ ! -e ${gate}.${step}.go ]; do sleep 0.05; done`
      const { child, finished } = d.launch(args, {
        ownGroup: true,
        shim: `case "$*" in *'${at}'*) if [ ! -e ${gate}.1 ]; then ${pause(1)}; $real "$@"; status=$?; ${pause(2)}; exit $status; fi;; esac`,
      })
      for (const step of [1, 2]) {
        await waitFor(
          () => (existsSync(`${gate}.${step}`) ? true : undefined),
          60_000,
          `${at} ${step}`
        )
        for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const) {
          process.kill(-(child.pid ?? 0), signal)
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
        writeFileSync(`${gate}.${step}.go`, "")
      }
      const { code, out, logs } = await finished
      const label = `${args.join(" ")} at ${at}: ${JSON.stringify(out)}`
      assert.equal(code, 0, label)
      assert.equal(out.result?.retired, true, label)
      assert.equal(logs.filter(({ event }) => event === "deploy.cli.signal-ignored").length, 8)
      assert.equal((await d.active(args[1] as "web")).digest, digest(version))
      await assertSettled(d, args[1] === "web" ? version : "1.2.0")
    }
    await signalled(["promote", "web", digest("1.1.0")], " start ", "1.1.0")
    await signalled(["promote", "web", digest("1.2.0")], RELOAD, "1.2.0")
    await signalled(["rollback", "web"], SIGNAL, "1.1.0")
    await d.expectCode(0, ["promote", "web", digest("1.2.0")])
    await signalled(["promote", "worker", digest("1.1.0")], " start ", "1.1.0")
    await signalled(["promote", "worker", digest("1.2.0")], SIGNAL, "1.2.0")
  })

  it("goes on when nobody reads its output any more", async (t) => {
    const d = await installation(t, releases)
    const { child } = d.launch(["promote", "web", digest("1.1.0")])
    child.stdout.destroy()
    child.stderr.destroy()
    const code = await new Promise((resolve) => child.once("exit", resolve))
    assert.equal(code, 0)
    await assertSettled(d, "1.1.0")
  })
})

describe("operator CLI: first installation", { timeout: 300_000 }, () => {
  it("refuses what it cannot identify as the only container in service", async (t) => {
    const d = await installation(t, releases, {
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
