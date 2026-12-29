import assert from "node:assert/strict"
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"
import { pathToFileURL } from "node:url"
import { cliSuite, RELOAD, SIGNAL } from "../helpers/cli-suite.mts"
import { SERVICE_NAMES, installation, type Installation } from "../helpers/cli-env.mts"
import { docker, waitFor } from "../helpers/deploy-env.mts"

const suite = cliSuite()

describe("operator CLI: killed in the middle", { timeout: 900_000 }, () => {
  const preload = pathToFileURL(join(import.meta.dirname, "../helpers/die-after-state.mts")).href

  it("init: the next one completes the files and never rewrites one", async (t) => {
    const d = await installation(t, suite.releases, { init: false })
    for (const [round, count] of [1, 2].entries()) {
      const killed = await d.cli(["init"], {
        env: { NODE_OPTIONS: `--import=${preload}`, DIE_AFTER_STATES: "1" },
      })
      assert.equal(killed.signal, "SIGKILL")
      assert.equal(d.stateBytes().filter(Boolean).length, count, `round ${round}`)
    }
    const recorded = async () => JSON.stringify([await d.active("web"), await d.active("api")])
    const partial = await recorded()
    // Nothing had proven yet what Nginx loaded, and the state says so to every other command.
    const unproven = JSON.stringify((await d.expectCode(3, ["status"])).out)
    assert.match(unproven, /"service":"web","code":"loaded_include_unproven"/)
    const { out } = await d.expectCode(0, ["init"])
    assert.deepEqual(out.result?.kept, ["web", "api"])
    const created = out.result?.created as { readonly service: string }[]
    assert.deepEqual(
      created.map(({ service }) => service),
      ["rum", "worker"]
    )
    assert.equal(await recorded(), partial)
    await suite.assertSettled(d, "1.0.0")
  })

  // The documented procedure after any of them: recover, then retire until it is done, sending the
  // uncertain signal by hand when the log says that it is pending.
  const repair = async (d: Installation) => {
    await d.expectCode(0, ["recover"])
    for (const service of SERVICE_NAMES) {
      const { slots } = await d.store.readService(service)
      for (const record of Object.values(slots)) {
        if (record.state === "draining" && record.terminationSentAt) {
          docker(["kill", "--signal", "SIGTERM", record.containerId ?? ""], { allowFailure: true })
          await waitFor(() =>
            d.containers(service).some((entry) => entry.includes("exited")) ? true : undefined
          )
        }
      }
    }
    await d.expectCode(0, ["retire"])
  }

  it("promote, rollback, retire and recover: the documented steps bring everything back", async (t) => {
    const d = await installation(t, suite.releases)
    const other = d.otherInstance()
    const killed = async (args: readonly string[], at: string) => {
      const outcome = await d.cli(args, { shim: d.killAt(at) })
      assert.equal(outcome.signal, "SIGKILL", `${args.join(" ")} at ${at}`)
      assert.match(await d.route(), /^web-/, `${args.join(" ")} at ${at} keeps the route`)
    }
    for (const at of [
      " create ",
      " start ",
      "nginx -t -c /etc/nginx/candidate",
      RELOAD,
      SIGNAL,
      " rm -v ",
    ]) {
      await killed(["promote", "web", suite.digest("1.1.0")], at)
      await repair(d)
      await d.expectCode(0, ["promote", "web", suite.digest("1.2.0")])
      await suite.assertSettled(d, "1.2.0")
    }

    for (const at of [RELOAD, SIGNAL]) {
      await killed(["rollback", "web"], at)
      await repair(d)
      await d.expectCode(0, ["promote", "web", suite.digest("1.2.0")])
      await suite.assertSettled(d, "1.2.0")
    }

    // A slot left draining, whose retirement dies at its own signal.
    await killed(["promote", "web", suite.digest("1.1.0")], RELOAD)
    await killed(["recover"], RELOAD)
    await d.expectCode(0, ["recover"])
    const draining = Object.values((await d.store.readService("web")).slots).some(
      ({ state }) => state === "draining"
    )
    if (draining) await killed(["retire", "web"], SIGNAL)
    await repair(d)
    await d.expectCode(0, ["promote", "web", suite.digest("1.2.0")])
    await suite.assertSettled(d, "1.2.0")
    assert.equal(d.otherInstance(), other)
    assert.deepEqual(
      readdirSync(d.stateDirectory).filter((name) => name.startsWith(".portfolio-candidate-")),
      []
    )
  })

  it("the worker at its last probe: rollback() is the way out when the new one is down", async (t) => {
    const d = await installation(t, suite.releases)
    const old = (await d.active("worker")).containerId ?? ""
    // The first probe of the new worker answers. The second is the last thing before the signal.
    const killed = await d.cli(["promote", "worker", suite.digest("1.1.0")], {
      shim: `case "$*" in *' exec portfolio-p3o-worker-b'*)
  if [ -e ${d.root}/probed ]; then kill -9 $PPID; exit 1; fi; : > ${d.root}/probed;; esac`,
    })
    assert.equal(killed.signal, "SIGKILL")
    const { a, b } = (await d.store.readService("worker")).slots
    assert.deepEqual([a.state, b.state, a.containerId], ["draining", "active", old])
    assert.ok(a.terminationSentAt, "the marker is there although the signal never left")
    assert.ok(d.containers("worker").includes(`${old} running`))
    suite.crash(b.containerId ?? "")

    await d.expectCode(3, ["status"])
    await d.expectCode(1, ["promote", "worker", suite.digest("1.2.0")])
    const rolledBack = await d.cli(["rollback", "worker"])
    assert.deepEqual(rolledBack.out.result?.unavailable, [])
    const active = await d.active("worker")
    assert.equal(active.digest, suite.digest("1.0.0"))
    assert.notEqual(active.containerId, old, "a new container, never the one marked as signalled")
    docker(["kill", "--signal", "SIGTERM", old])
    await waitFor(() => (d.containers("worker").includes(`${old} exited`) ? true : undefined))
    await d.expectCode(0, ["retire", "worker"])
    await suite.assertSettled(d, "1.0.0")
    await d.expectCode(0, ["promote", "worker", suite.digest("1.2.0")])
  })
})
