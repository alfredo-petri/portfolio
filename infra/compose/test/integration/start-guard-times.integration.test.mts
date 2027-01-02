// How long each phase of a start takes under a real systemd and a real Docker (Spec 004, 8.5, B2, T45, F7):
// ten starts, ten reloads and five recoveries of PostgreSQL after a crash, with few data. What it prints
// goes to the table of the spec, with the machine that it ran on. It is a measure of the CI, and not of
// the host: T0 measures that one. Nothing here refuses a slow machine, but the guard itself does.
import assert from "node:assert/strict"
import { cpus, totalmem } from "node:os"
import { describe, it } from "node:test"

import { ALL_RUNNING, ORIGIN } from "../helpers/docker-host.mts"
import { type Action, type Call, GuardedHost, UP } from "../helpers/guarded-host.mts"

const ROWS = 1_000_000
const isProbe = ({ text }: Call) => text.includes(" run --rm ")
const isUp = ({ text }: Call) => text.includes(" up -d ")
const isHealth = ({ text }: Call) => text.includes("label=com.docker.compose.project=portfolio")
const isList = ({ text }: Call) => text.includes(`--filter volume=${ORIGIN}`)

type Times = Record<string, number[]>

describe("time of a start (T45, B2)", { timeout: 1_200_000 }, () => {
  it("measures the phases of starts, reloads and recoveries", async (t) => {
    const host = new GuardedHost()
    t.after(() => host.remove())
    await host.start()
    host.install()
    const versions = host.run(`
docker version --format 'client {{.Client.Version}}, engine {{.Server.Version}}'
docker compose version --short
/usr/bin/python3 --version
systemctl --version | head -n 1`).stdout
    t.diagnostic(
      `measured with ${cpus().length} CPUs (${cpus()[0]?.model}), ${Math.round(totalmem() / 2 ** 30)} GiB, ${versions.replaceAll("\n", ", ")}`
    )

    // The installation left only the database running, and nothing of the unit.
    host.succeeds("start")

    // From the entry of the guard until each client, by the clock that both share.
    const measure = (action: Action, times: Times) => {
      host.forget()
      const { began, took } = host.succeeds(action)
      const calls = host.calls()
      const probe = calls.find(isProbe)
      const up = calls.find(isUp)
      assert.ok(probe && up)
      const health = calls.filter((call) => isHealth(call) && call.began >= up.ended).at(-1)
      const list = calls.find((call) => isList(call) && call.began >= up.ended)
      assert.ok(health && list)
      const own: Record<string, number> = {
        checks: probe.began - began,
        probe: up.began - probe.began,
        up: up.ended - up.began,
        health: health.ended - up.ended,
        "start (up and health)": health.ended - up.began,
        list: list.ended - list.began,
        "after the health": began + took - health.ended,
        whole: took,
      }
      for (const [name, seconds] of Object.entries(own)) (times[name] ??= []).push(seconds)
    }
    const tell = (title: string, times: Times) => {
      for (const [name, samples] of Object.entries(times)) {
        const sorted = samples.toSorted((one, other) => one - other)
        const at = (share: number) =>
          (sorted[Math.floor((sorted.length - 1) * share)] ?? 0).toFixed(2)
        t.diagnostic(
          `${title}, ${name}: min ${at(0)} s, median ${at(0.5)} s, max ${at(1)} s (${samples.length} samples)`
        )
      }
    }

    await t.test("ten starts of a stack that was down", () => {
      const times: Times = {}
      for (let sample = 0; sample < 10; sample += 1) {
        host.run("systemctl stop portfolio.service")
        measure("start", times)
      }
      tell("start", times)
    })

    await t.test("ten reloads that change one image", () => {
      const times: Times = {}
      for (let sample = 0; sample < 10; sample += 1) {
        const image = host.reference(sample % 2 === 0 ? "portfolio-next" : "portfolio-stand-in")
        host.configure({ PORTFOLIO_WORKER_IMAGE: image })
        measure("reload", times)
      }
      tell("reload", times)
      assert.deepEqual(host.product(), ALL_RUNNING)
    })

    await t.test("five recoveries of the database after a crash", () => {
      const times: Times = {}
      host.sql("create table filler (number bigint, text text);")
      for (let sample = 0; sample < 5; sample += 1) {
        host.sql(`truncate filler;
checkpoint;
insert into filler select number, md5(number::text) from generate_series(1, ${ROWS}) as number;`)
        host.run(`docker kill --signal KILL ${host.postgres()}`)
        host.run("systemctl stop portfolio.service")
        measure("start", times)
        // PostgreSQL tells the time of its own work, which is only a part of the wait.
        const log = host.run(`docker logs ${host.postgres()} 2>&1`).stdout
        const redo = /redo done at .* elapsed: ([\d.]+) s/.exec(log)?.[1]
        assert.ok(redo, "the server recovered from its log")
        ;(times.redo ??= []).push(Number(redo))
        assert.equal(host.sql("select count(*) from filler;"), String(ROWS), "no row is lost")
        assert.equal(host.database(), "origin")
      }
      tell(`start with a recovery of ${ROWS} rows`, times)
    })

    await t.test("leaves no request of a start that ended well", () => {
      // A mark in the events of Docker, right after the client ended, is in the same order as they are.
      host.run("systemctl stop portfolio.service")
      host.watch(`  ${UP})
    "$real" "$@" && status=0 || status=$?
    "$real" volume create after-the-start >/dev/null
    exit $status ;;`)
      const { stdout: since } = host.run("date +%s")
      host.succeeds("start")
      host.watch()
      const events = host
        .run(
          `docker events --since ${since} --until "$(($(date +%s) + 1))" --format '{{.Type}} {{.Action}} {{index .Actor.Attributes "com.docker.compose.service"}} {{.Actor.ID}}'`
        )
        .stdout.split("\n")
      const mark = events.findIndex((event) => /^volume create .*after-the-start$/.test(event))
      assert.ok(mark > 0, "the mark is there")
      const changes = (list: string[]) =>
        list.filter((event) =>
          /^container (?:create|start|stop|kill|die|destroy|rename) \S/.test(event)
        )
      assert.ok(changes(events.slice(0, mark)).length >= ALL_RUNNING.length * 2, "create and start")
      assert.deepEqual(changes(events.slice(mark)), [], "nothing changes after the client ended")
      host.run("docker volume rm after-the-start")
    })
  })
})
