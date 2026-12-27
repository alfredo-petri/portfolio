import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"
import { pathToFileURL } from "node:url"
import { cliSuite, RELOAD, SIGNAL } from "../helpers/cli-suite.mts"
import { installation, type Installation } from "../helpers/cli-env.mts"
import { NODE_IMAGE, docker, uniqueName, waitFor } from "../helpers/deploy-env.mts"
import { dockerCommands, wayOut } from "../helpers/guide.mts"

const suite = cliSuite()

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
      const d = await installation(t, suite.releases, { init: false })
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
      const d = await installation(t, suite.releases, { init: false })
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
      await suite.assertSettled(d, "1.0.0")
    })

    it("names a stopped container of ours that no state records and never removes it without proof", async (t) => {
      const d = await installation(t, suite.releases)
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
      await suite.assertSettled(d, "1.0.0")
    })

    it("no command takes ready containers for a service when Nginx is gone", async (t) => {
      const d = await installation(t, suite.releases)
      assert.equal(
        (await d.cli(["promote", "web", suite.digest("1.1.0")], { env: switched })).signal,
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
      await suite.assertSettled(d, "1.1.0")
    })

    it("status names a draining slot that Nginx may still use", async (t) => {
      const d = await installation(t, suite.releases)
      await d.cli(["promote", "web", suite.digest("1.1.0")], { env: switched })
      // The rollback reloads, takes it for a failure, puts the include back and dies before reloading.
      const flag = join(d.root, "reloaded")
      const killed = await d.cli(["rollback", "web"], {
        shim: `case "$*" in *'${RELOAD}'*)
  if [ -e ${flag} ]; then kill -9 $PPID; exit 1; fi; : > ${flag}; $real "$@"; exit 1;; esac`,
      })
      assert.equal(killed.signal, "SIGKILL")
      assert.equal(await d.route(), "web-a 1.0.0", "Nginx uses the slot that the state drains")
      await refused(d, ["status"], /"service":"web","code":"loaded_include_unproven"/)
      suite.crash((await d.store.readService("web")).slots.a.containerId ?? "")
      assert.notEqual(await d.route(), "web-b 1.1.0")
      const { out } = await refused(d, ["status"], /loaded_include_unproven/)
      assert.match(JSON.stringify(out), /"service":"web","serving":false/)
      await d.expectCode(0, ["recover"])
      await suite.assertSettled(d, "1.1.0")
    })

    it("recover and retire name an overdue slot and a container that no state records", async (t) => {
      const d = await installation(t, suite.releases, { alertAfterMs: 1_000 })
      await d.cli(["promote", "web", suite.digest("1.1.0")], { shim: d.killAt(SIGNAL) })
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
      const args = ["promote", "api", suite.digest("1.1.0")]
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
      await d.expectCode(0, ["promote", "web", suite.digest("1.0.0")])
      await d.expectCode(0, ["promote", "web", suite.digest("1.1.0")])
      await suite.assertSettled(d, "1.1.0")
    })
  }
)
describe("operator CLI: two at the same time", { timeout: 600_000 }, () => {
  it("every other command waits its turn outside with exit 75 and changes nothing", async (t) => {
    const d = await installation(t, suite.releases)
    const gate = join(d.root, "gate")
    const first = d.launch(["promote", "web", suite.digest("1.1.0")], {
      shim: `case "$*" in *' start '*) : > ${gate}.reached; while [ ! -e ${gate} ]; do sleep 0.05; done;; esac`,
    })
    await waitFor(() => (existsSync(`${gate}.reached`) ? true : undefined))
    const before = d.stateBytes()
    for (const args of [
      ["promote", "web", suite.digest("1.2.0")],
      ["promote", "worker", suite.digest("1.2.0")],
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
    await suite.assertSettled(d, "1.1.0")
  })

  it("a retire of every service keeps the lock from the first to the last", async (t) => {
    const d = await installation(t, suite.releases)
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
    const d = await installation(t, suite.releases)
    for (let round = 0; round < 3; round++) {
      const versions = ["1.1.0", "1.2.0"] as const
      const outcomes = await Promise.all(
        versions.map((version) => d.cli(["promote", "web", suite.digest(version)]))
      )
      const winners = versions.filter((_, index) => outcomes[index]?.code === 0)
      for (const { code } of outcomes) assert.ok(code === 0 || code === 75, String(code))
      assert.ok(winners.length >= 1)
      const active = await d.active("web")
      assert.ok(winners.some((version) => suite.digest(version) === active.digest))
      await suite.assertSettled(d, suite.digest("1.1.0") === active.digest ? "1.1.0" : "1.2.0")
    }
  })

  it("signals to the whole process group change nothing at any point", async (t) => {
    const d = await installation(t, suite.releases)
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
      assert.equal((await d.active(args[1] as "web")).digest, suite.digest(version))
      await suite.assertSettled(d, args[1] === "web" ? version : "1.2.0")
    }
    await signalled(["promote", "web", suite.digest("1.1.0")], " start ", "1.1.0")
    await signalled(["promote", "web", suite.digest("1.2.0")], RELOAD, "1.2.0")
    await signalled(["rollback", "web"], SIGNAL, "1.1.0")
    await d.expectCode(0, ["promote", "web", suite.digest("1.2.0")])
    await signalled(["promote", "worker", suite.digest("1.1.0")], " start ", "1.1.0")
    await signalled(["promote", "worker", suite.digest("1.2.0")], SIGNAL, "1.2.0")
  })

  it("goes on when nobody reads its output any more", async (t) => {
    const d = await installation(t, suite.releases)
    const { child } = d.launch(["promote", "web", suite.digest("1.1.0")])
    child.stdout.destroy()
    child.stderr.destroy()
    const code = await new Promise((resolve) => child.once("exit", resolve))
    assert.equal(code, 0)
    await suite.assertSettled(d, "1.1.0")
  })
})
