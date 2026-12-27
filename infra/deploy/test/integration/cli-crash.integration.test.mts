import assert from "node:assert/strict"
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { after, before, describe, it } from "node:test"
import { pathToFileURL } from "node:url"

import {
  SERVICE_NAMES,
  installation,
  publishReleases,
  type Installation,
  type Releases,
} from "../helpers/cli-env.mts"
import { docker, waitFor } from "../helpers/deploy-env.mts"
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

describe("operator CLI: killed in the middle", { timeout: 900_000 }, () => {
  const preload = pathToFileURL(join(import.meta.dirname, "../helpers/die-after-state.mts")).href

  it("init: the next one completes the files and never rewrites one", async (t) => {
    const d = await installation(t, releases, { init: false })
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
    await assertSettled(d, "1.0.0")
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
    const d = await installation(t, releases)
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
      await killed(["promote", "web", digest("1.1.0")], at)
      await repair(d)
      await d.expectCode(0, ["promote", "web", digest("1.2.0")])
      await assertSettled(d, "1.2.0")
    }

    for (const at of [RELOAD, SIGNAL]) {
      await killed(["rollback", "web"], at)
      await repair(d)
      await d.expectCode(0, ["promote", "web", digest("1.2.0")])
      await assertSettled(d, "1.2.0")
    }

    // A slot left draining, whose retirement dies at its own signal.
    await killed(["promote", "web", digest("1.1.0")], RELOAD)
    await killed(["recover"], RELOAD)
    await d.expectCode(0, ["recover"])
    const draining = Object.values((await d.store.readService("web")).slots).some(
      ({ state }) => state === "draining"
    )
    if (draining) await killed(["retire", "web"], SIGNAL)
    await repair(d)
    await d.expectCode(0, ["promote", "web", digest("1.2.0")])
    await assertSettled(d, "1.2.0")
    assert.equal(d.otherInstance(), other)
    assert.deepEqual(
      readdirSync(d.stateDirectory).filter((name) => name.startsWith(".portfolio-candidate-")),
      []
    )
  })

  it("the worker at its last probe: rollback() is the way out when the new one is down", async (t) => {
    const d = await installation(t, releases)
    const old = (await d.active("worker")).containerId ?? ""
    // The first probe of the new worker answers. The second is the last thing before the signal.
    const killed = await d.cli(["promote", "worker", digest("1.1.0")], {
      shim: `case "$*" in *' exec portfolio-p3o-worker-b'*)
  if [ -e ${d.root}/probed ]; then kill -9 $PPID; exit 1; fi; : > ${d.root}/probed;; esac`,
    })
    assert.equal(killed.signal, "SIGKILL")
    const { a, b } = (await d.store.readService("worker")).slots
    assert.deepEqual([a.state, b.state, a.containerId], ["draining", "active", old])
    assert.ok(a.terminationSentAt, "the marker is there although the signal never left")
    assert.ok(d.containers("worker").includes(`${old} running`))
    crash(b.containerId ?? "")

    await d.expectCode(3, ["status"])
    await d.expectCode(1, ["promote", "worker", digest("1.2.0")])
    const rolledBack = await d.cli(["rollback", "worker"])
    assert.deepEqual(rolledBack.out.result?.unavailable, [])
    const active = await d.active("worker")
    assert.equal(active.digest, digest("1.0.0"))
    assert.notEqual(active.containerId, old, "a new container, never the one marked as signalled")
    docker(["kill", "--signal", "SIGTERM", old])
    await waitFor(() => (d.containers("worker").includes(`${old} exited`) ? true : undefined))
    await d.expectCode(0, ["retire", "worker"])
    await assertSettled(d, "1.0.0")
    await d.expectCode(0, ["promote", "worker", digest("1.2.0")])
  })
})

// A Docker client whose CLI was killed goes on by itself. Every row lets it finish at one moment of
// what the operator does next.
describe("operator CLI: a client that outlives its operation", { timeout: 1_500_000 }, () => {
  const settled = async (d: Installation, service: "web" | "worker", version: string) => {
    const active = await d.active(service)
    assert.equal(active.digest, digest(version))
    const id = docker(["inspect", "--format", "{{.Id}}", active.containerId ?? ""]).stdout.trim()
    assert.deepEqual(d.containers(service), [`${id} running`])
    if (service === "web") assert.equal(await d.route(), `web-${active.slot} ${version}`)
    assert.deepEqual((await d.expectCode(0, ["status"])).out.problems, [])
  }

  // The client whose arguments match leaves the CLI dead behind it, waits for `go` and then does its
  // work. As the CLI starts it, it holds the lock that the next command waits for. `accepted` stands
  // for a request that Docker had already taken when its client died: nothing holds that lock.
  const outliving = (
    d: Installation,
    name: string,
    pattern: string,
    { accepted = false }: { readonly accepted?: boolean } = {}
  ) => {
    const flag = join(d.root, name)
    const shim = `matches() { case "$*" in *'${pattern}'*) [ ! -e ${flag}.pid ];; *) false;; esac; }
if matches "$@"; then
  echo $$ > ${flag}.pid
  ${accepted ? "exec 3>&-" : ""}
  copy=
  for argument in "$@"; do
    if [ "$copy" = --env-file ]; then cp "$argument" ${flag}.env; argument=${flag}.env; fi
    set -- "$@" "$argument"; shift; copy=$argument
  done
  kill -9 $PPID
  exec >/dev/null 2>&1
  while [ ! -e ${flag}.go ]; do sleep 0.05; done
  $real "$@"; echo $? > ${flag}.partial; mv ${flag}.partial ${flag}.done
  exit
fi`
    return {
      shim,
      pid: () => Number(readFileSync(`${flag}.pid`, "utf8")),
      // Shell for another CLI: lets the client go on now and waits until it has ended.
      release: `if [ ! -e ${flag}.done ]; then : > ${flag}.go; while [ ! -e ${flag}.done ]; do sleep 0.05; done; fi`,
      finish: async () => {
        writeFileSync(`${flag}.go`, "")
        await waitFor(() => (existsSync(`${flag}.done`) ? true : undefined))
        return Number(readFileSync(`${flag}.done`, "utf8"))
      },
    }
  }

  for (const service of ["web", "worker"] as const) {
    for (const command of ["create", "start"] as const) {
      it(`${service}: docker ${command}, finished before, during or after the next operation`, async (t) => {
        const d = await installation(t, releases)
        const versions = ["1.1.0", "1.2.0"]
        for (const when of ["before", "during", "after"] as const) {
          const client = outliving(d, `${service}-${command}-${when}`, ` ${command} `, {
            accepted: true,
          })
          const target = (await d.active(service)).slot === "a" ? "b" : "a"
          const [abandoned = "", next = ""] = versions
          versions.reverse()
          const promote = ["promote", service, digest(abandoned)]
          assert.equal((await d.cli(promote, { shim: client.shim })).signal, "SIGKILL")
          const label = `${command} ${when}`
          if (when === "before") await client.finish()

          // The slot of the dead operation is never taken as if nothing had happened.
          const started = command === "start" && when === "before"
          const problems = JSON.stringify((await d.expectCode(3, ["status"])).out.problems)
          const unfinished = service === "web" ? "loaded_include_unproven" : "operation_unfinished"
          assert.match(problems, new RegExp(`"service":"${service}","code":"${unfinished}"`), label)
          // Nothing creates it, or starts it, but the client that is still waiting.
          const waiting = when === "before" || command === "start"
          assert.equal(/orphan_slot_container/.test(problems), waiting, label)
          if (service === "web" || started) {
            const refused = await d.expectCode(1, ["promote", service, digest(next)])
            const code = started ? "orphan_slot_container" : "recovery_required"
            assert.equal(refused.out.error?.code, code, label)
            if (started) {
              const ids = refused.out.error?.details?.containerIds as string[]
              assert.match(String(ids), new RegExp(`^portfolio-p3o-${service}-${target}-`))
              if (service === "worker") docker(["stop", ...ids])
            }
          }
          // Freed with proof, also while the client acts right in the middle.
          if (service === "web") {
            const during = `case "$*" in *'${RELOAD}'*) ${client.release};; esac`
            const { logs } = await d.expectCode(
              0,
              ["recover"],
              when === "during" ? { shim: during } : {}
            )
            assert.ok(logs.some(({ event }) => event === "deploy.nginx.recovered"))
          }
          const during = `if [ "$3" = ${command} ]; then ${client.release}; fi`
          await d.expectCode(
            0,
            ["promote", service, digest(next)],
            when === "during" ? { shim: during } : {}
          )
          if (when === "after") {
            // What was removed cannot be started, and what was only created never runs. The intent
            // was already proven and cleared, so a created container that appears now is not ours
            // to remove: it is reported until the operator removes it.
            assert.equal((await client.finish()) === 0, command === "create", label)
            const status = await d.cli(["status"])
            if (command !== "create") {
              assert.equal(status.code, 0, label)
              await d.expectCode(0, ["retire", service])
            } else {
              assert.equal(status.code, 3, label)
              const problem = (status.out.problems ?? []).find(
                ({ code }) => code === "orphan_slot_container"
              )
              assert.match(String(problem?.cause), /created/, label)
              const retire = await d.cli(["retire", service])
              assert.ok(
                [1, 3].includes(retire.code ?? 0),
                `${label}: ${JSON.stringify(retire.out)}`
              )
              // The row of the guide: check that it is the one, and remove it without force.
              const name = problem?.containerId as string
              const cell = wayOut("orphan_slot_container", "it was created and never started")
              const [check = [], remove = [], ...rest] = dockerCommands(cell, name)
              assert.deepEqual([docker(check).stdout.trim(), rest], [`created /${name}`, []], label)
              docker(["stop", name])
              assert.equal((await d.cli(["status"])).code, 3, "stopping it does not take it away")
              docker(remove)
              await d.expectCode(0, ["retire", service])
            }
          }
          await settled(d, service, next)
        }
      })
    }
  }

  const impatient = (d: Installation): string => {
    const path = join(d.root, "impatient.json")
    const timing = { ...d.configuration.timing, lateCommandTimeoutMs: 1_000 }
    writeFileSync(path, JSON.stringify({ ...d.configuration, timing }))
    return path
  }
  const refusesFor = async (d: Installation, pid: number, commands: readonly string[][]) => {
    const before = d.stateBytes()
    for (const args of commands) {
      const { out } = await d.expectCode(1, args, { config: impatient(d) })
      assert.equal(out.error?.code, "late_command_running", args.join(" "))
      const late = out.error?.details?.commands as { pid: number; command: string }[]
      assert.ok(late.some((entry) => entry.pid === pid && /docker/.test(entry.command)))
    }
    assert.deepEqual(d.stateBytes(), before)
  }

  for (const service of ["web", "worker"] as const) {
    it(`${service}: the next command waits for a late client, and names it when it does not end`, async (t) => {
      const d = await installation(t, releases)
      const repair = service === "web" ? ["recover"] : ["retire", "worker"]
      const versions = ["1.1.0", "1.2.0"]
      const late = [" create ", " start ", SIGNAL, ...(service === "web" ? [RELOAD] : [])]
      for (const [index, pattern] of late.entries()) {
        const client = outliving(d, `${service}-late-${index}`, pattern)
        const [abandoned = "", next = ""] = versions
        versions.reverse()
        const promote = ["promote", service, digest(abandoned)]
        assert.equal((await d.cli(promote, { shim: client.shim })).signal, "SIGKILL")
        const route = await d.route()
        await refusesFor(d, client.pid(), [["status"], ["promote", service, digest(next)], repair])
        assert.equal(await d.route(), route)

        const waiting = d.launch(repair)
        await waitFor(() => (existsSync(join(d.stateDirectory, ".deploy.lock")) ? true : undefined))
        await new Promise((resolve) => setTimeout(resolve, 500))
        assert.equal(waiting.child.exitCode, null)
        assert.equal(await client.finish(), 0)
        const { code, out } = await waiting.finished
        // Nothing but the operator stops a worker that may have claimed jobs.
        const claimed = service === "worker" && pattern === " start "
        assert.equal(code, claimed ? 1 : 0, `${pattern}: ${JSON.stringify(out)}`)
        if (claimed) {
          assert.equal(out.error?.code, "orphan_slot_container")
          docker(["stop", ...(out.error?.details?.containerIds as string[])])
        }
        // recover() completes a switch that died at the reload, and leaves the other slot draining.
        await d.expectCode(0, ["retire", service])
        await d.expectCode(0, ["promote", service, digest(next)])
        await settled(d, service, next)
      }
    })
  }

  it("a late signal never reaches a container that recover() adopted", async (t) => {
    const d = await installation(t, releases)
    // The switch fails and is undone, and the CLI dies while it stops its target.
    const client = outliving(d, "late-signal", SIGNAL)
    const flag = join(d.root, "reloaded")
    const failing = `case "$*" in *'${RELOAD}'*) if [ ! -e ${flag} ]; then : > ${flag}; $real "$@"; exit 1; fi;; esac`
    const killed = await d.cli(["promote", "web", digest("1.1.0")], {
      shim: `${failing}\n${client.shim}`,
    })
    assert.equal(killed.signal, "SIGKILL")
    assert.equal(await d.route(), "web-a 1.0.0")
    crash((await d.active("web")).containerId ?? "")
    await refusesFor(d, client.pid(), [["recover"]])
    // The way out of the guide: end the late client, and only then decide.
    process.kill(client.pid(), "SIGKILL")
    const { out } = await d.expectCode(0, ["recover"])
    assert.equal((out.result?.adopted as unknown[]).length, 1)
    await settled(d, "web", "1.1.0")
  })

  it("a container that nobody recorded in the active slot stops every operation, with its ID", async (t) => {
    const d = await installation(t, releases)
    await d.expectCode(0, ["promote", "web", digest("1.1.0")])
    await d.expectCode(0, ["promote", "worker", digest("1.1.0")])
    for (const service of ["web", "worker"] as const) {
      const { containerId, slot } = await d.active(service)
      // As an older version of the CLI, or anybody else, could leave it: it takes the socket.
      const stray = `${containerId}-stray`
      const labels = JSON.parse(
        docker(["inspect", "--format", "{{json .Config.Labels}}", containerId ?? ""]).stdout
      ) as Record<string, string>
      const volume = join(d.nginx.runDir, service)
      docker([
        ...["run", "-d", "--name", stray, "--user", d.user, "--network", "none"],
        ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
        ...["-e", "SERVICE_VERSION=1.2.0", "-e", "WORKER_HEALTH_PORT=9464"],
        ...(service === "web"
          ? [
              ...["-e", `WEB_SOCKET_PATH=/run/portfolio/web/${slot}.sock`],
              ...["--mount", `type=bind,source=${volume},target=/run/portfolio/web`],
            ]
          : []),
        `${releases.repository}@${digest("1.2.0")}`,
      ])
      if (service === "web") {
        await waitFor(async () => ((await d.route()) === `web-${slot} 1.2.0` ? true : undefined))
      }
      const before = d.stateBytes()
      const operations = [
        ["promote", service, digest("1.2.0")],
        ["rollback", service],
        ["retire", service],
        ...(service === "web" ? [["recover"]] : []),
      ]
      for (const args of operations) {
        const { out, logs } = await d.expectCode(1, args)
        assert.equal(out.error?.code, "orphan_slot_container", args.join(" "))
        assert.deepEqual(out.error?.details?.containerIds, [stray])
        assert.equal(
          logs.some(({ event }) => event === "deploy.nginx.recovered"),
          false
        )
      }
      assert.match(JSON.stringify((await d.expectCode(3, ["status"])).out.problems), /-stray/)
      assert.deepEqual(d.stateBytes(), before)
      // The way out of the guide: the stray goes, and the recorded one takes its socket back.
      docker(["rm", "-f", stray])
      if (service === "web") docker(["restart", containerId ?? ""])
      await waitFor(async () => ((await d.cli(["status"])).code === 0 ? true : undefined))
    }
    await settled(d, "web", "1.1.0")
    await settled(d, "worker", "1.1.0")
  })

  it("a switch that was not undone with proof keeps saying so after its target is gone", async (t) => {
    const d = await installation(t, releases)
    // The first reload is applied and reported as failed, and Nginx takes no other one.
    const flag = join(d.root, "reloaded")
    const failed = await d.expectCode(1, ["promote", "web", digest("1.1.0")], {
      shim: `case "$*" in *'${RELOAD}'*)
  if [ -e ${flag} ]; then exit 1; fi; : > ${flag}; $real "$@"; sleep 1; exit 1;; esac`,
    })
    assert.equal(failed.alerts[0]?.kind, "failed-target-left-running")
    assert.equal(await d.route(), "web-b 1.1.0", "Nginx uses what the state does not record")
    const orphan = String(failed.alerts[0]?.containerId)
    assert.match(JSON.stringify((await d.expectCode(3, ["status"])).out.problems), /orphan_slot/)

    docker(["stop", orphan])
    assert.match(await d.route(), /^status 50/)
    for (const args of [["status"], ["retire"], ["retire", "web"]]) {
      const { out } = await d.expectCode(3, args)
      assert.match(
        JSON.stringify(out.problems),
        /"service":"web","code":"loaded_include_unproven"/,
        args.join(" ")
      )
    }
    const refused = await d.expectCode(1, ["promote", "web", digest("1.2.0")])
    assert.equal(refused.out.error?.code, "recovery_required")
    await d.expectCode(0, ["recover"])
    await settled(d, "web", "1.0.0")
    await d.expectCode(0, ["promote", "web", digest("1.2.0")])
    await settled(d, "web", "1.2.0")
  })
})
