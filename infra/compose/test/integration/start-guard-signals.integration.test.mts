// What interrupts a start, and what it protects at its end, under a real systemd and a real Docker (Spec
// 004, 8.5, B2, T45, F7): a stop of the unit, a Ctrl-C, another start at the same time, a cut by systemd,
// the stop by hand of the operator, and containers of someone else that are slow to leave the volume.
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { PRODUCT_SERVICES } from "../../../systemd/validate.mts"
import { ALL_RUNNING, compose, productGuard } from "../helpers/docker-host.mts"
import {
  type Action,
  DEAF,
  GuardedHost,
  intruder,
  PENDING,
  STOP,
  UP,
} from "../helpers/guarded-host.mts"

const CHECKPOINTER = (signal: string): string =>
  `for own in /proc/[0-9]*; do
      ! grep -aqs 'postgres: [c]heckpointer' "$own/cmdline" || kill -${signal} "\${own#/proc/}"
    done`

describe("start that is interrupted (T45, B2)", { timeout: 1_200_000 }, () => {
  it("leaves its record and keeps the time of the database", async (t) => {
    const host = new GuardedHost()
    t.after(() => host.remove())
    await host.start()
    host.install()
    host.run("systemctl enable portfolio.service")
    host.succeeds("start")

    const recovers = (action: Action, otherBoot = true) => {
      host.watch()
      host.reconcile(otherBoot)
      host.succeeds(action)
      assert.deepEqual(host.product(), ALL_RUNNING)
      assert.equal(host.database(), "origin", "the data is the same")
    }

    await t.test("keeps the record after a stop of the unit during a start", async () => {
      host.run("systemctl stop portfolio.service")
      host.watch(`  ${UP}) ${DEAF} ;;`)
      const cursor = host.cursor()
      host.begin("start")
      await host.waitFor("/root/held")
      host.run("systemctl stop portfolio.service")
      await host.ends()
      assert.equal(host.code("start"), 128 + 15)
      await host.said(cursor, /a signal interrupted stage start: do not repeat before/)
      assert.equal(host.attempt()?.stage, "start")
      host.watch()
      await host.isRefused("start")
      recovers("start")
    })

    for (const [moment, cases, stage] of [
      ["the start", `  ${UP}) ${DEAF} ;;`, "start"],
      [
        "the protection of the volume",
        `  ${UP}) ${intruder("slow")} ;;
  ${STOP}) : > /root/held ;;`,
        "protection",
      ],
    ] as const) {
      await t.test(
        `keeps the record after a stop of the unit during ${moment} of a reload`,
        async (t) => {
          host.watch(cases)
          host.begin("reload")
          await host.waitFor("/root/held")
          host.run("systemctl stop portfolio.service")
          await host.ends()
          // Depending on its version, systemd ends the reload or runs the stop of the unit beside it.
          const took = host.asked().some((call) => call.includes(" down "))
          t.diagnostic(`stop during ${moment} of a reload: ${took ? "the" : "no"} down ran`)
          const left = host.attempt()?.stage
          // With the whole answer of every stop, nothing is pending although the start did not end well.
          assert.ok(
            left === stage || (stage === "protection" && left === "ended"),
            `the stage ${left}`
          )
          host.run("docker rm --force slow 2>/dev/null", true)
          host.watch()
          await host.isRefused("start")
          recovers("start", left !== "ended")
        }
      )
    }

    await t.test("protects the volume after a Ctrl-C in the terminal of the operator", () => {
      const database = host.state(host.postgres())
      const registry = host.state("registry")
      host.forget()
      host.watch(`  ${UP})
    ${intruder("slow")}
    ${DEAF} ;;`)
      const { stdout } = host.run(`python3 - <<'PY'
import os, pty, select
pid, terminal = pty.fork()
if pid == 0:
    os.execvp("sh", ["sh", "-c", ${JSON.stringify(`exec ${productGuard("up")}`)}])
said, pressed = b"", False
while True:
    if not pressed and os.path.exists("/root/held"):
        os.write(terminal, b"\\x03")
        pressed = True
    if select.select([terminal], [], [], 0.1)[0]:
        try:
            chunk = os.read(terminal, 4096)
        except OSError:
            break
        if not chunk:
            break
        said += chunk
print(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
print(said.decode().replace("\\r", ""))
PY`)
      const [code, ...said] = stdout.split("\n")
      assert.equal(code, String(128 + 2), stdout)
      assert.ok(
        said.some((line) =>
          line.endsWith("a signal interrupted stage start: do not repeat before a reconciliation")
        ),
        stdout
      )
      assert.equal(host.attempt()?.stage, "start")
      assert.match(host.state("slow"), / exited$/, "the one of someone else stopped")
      assert.equal(host.state(host.postgres()), database, "the database never stopped")
      assert.equal(host.state("registry"), registry, "what is not on the volume never stopped")
      host.run("docker rm slow")
      recovers("reload")
    })

    await t.test("lets only one start go on at the same time", async () => {
      host.forget()
      host.watch(`  ${UP})
    "$real" "$@" && status=0 || status=$?
    : > /root/held
    while [ ! -e /root/release ]; do sleep 0.1; done
    exit $status ;;`)
      host.run(`rm -f /root/ended
setsid sh -c '${productGuard("up")}; echo $? > /root/ended' </dev/null >/dev/null 2>&1 &`)
      await host.waitFor("/root/held")
      const asked = host.asked()
      const cursor = host.cursor()
      assert.notEqual(host.act("reload").status, 0)
      assert.equal(host.code("reload"), 75)
      await host.said(cursor, /another start or reconciliation is running: nothing was started$/)
      assert.deepEqual(host.asked(), asked, "the second one asks nothing of Docker")
      host.run(": > /root/release")
      await host.waitFor("/root/ended")
      assert.equal(host.run("cat /root/ended").stdout, "0", "the first one ends well")
      assert.equal(host.attempt(), undefined)
      host.watch()
    })

    await t.test(
      "refuses the next start while a client of a cut reload is still there",
      async () => {
        const place = "/etc/systemd/system/portfolio.service.d"
        host.run(`
mkdir ${place}
printf '[Service]\\nTimeoutStartSec=15\\n' > ${place}/cut.conf
systemctl daemon-reload`)
        host.forget()
        host.watch(`  ${UP})
    trap '' TERM INT HUP
    echo $$ > /root/orphan
    exec sleep 600 ;;`)
        try {
          assert.notEqual(host.run("systemctl reload portfolio.service", true).status, 0)
          // systemd forgets the process that it ends by itself, and keeps only why.
          assert.equal(
            host.run("systemctl show --property ReloadResult --value portfolio.service").stdout,
            "timeout"
          )
          host.run("kill -0 $(cat /root/orphan)")
          assert.equal(host.isActive(), "active")
          assert.equal(host.attempt()?.stage, "start")
          host.watch()
          await host.isRefused("reload")
          host.isNotReconciled()
        } finally {
          host.run(`
kill -9 $(cat /root/orphan) 2>/dev/null || :
rm -r ${place}
systemctl daemon-reload`)
        }
        recovers("reload")
      }
    )

    await t.test("leaves to the operator what a failed start put up", async () => {
      host.run("systemctl stop portfolio.service")
      host.watch(`  ${UP}) "$real" "$@"; echo SENTINEL-of-the-client >&2; exit 1 ;;`)
      const cursor = host.cursor()
      assert.notEqual(host.act("start").status, 0)
      await host.said(cursor, /stays pending in stage start: do not repeat before/)
      host.isQuiet(cursor, "SENTINEL")
      host.watch()
      assert.equal(host.attempt()?.stage, "start")
      assert.deepEqual(host.product(), ALL_RUNNING)
      host.run("systemctl stop portfolio.service")
      assert.deepEqual(host.product(), ALL_RUNNING, "the unit failed, so its stop does nothing")

      host.run(`${compose} stop ${PRODUCT_SERVICES.join(" ")}`)
      const stopped = PRODUCT_SERVICES.map((service) => `${service} exited`).sort()
      assert.deepEqual(host.product(), stopped)
      assert.equal(host.attempt()?.stage, "start", "a stop by hand proves nothing")
      const boot = host.cursor()
      await host.reboot()
      await host.ends()
      await host.said(boot, /nothing was started$/)
      assert.equal(host.code("start"), PENDING)
      assert.deepEqual(host.product(), stopped, "none of them comes back")
      recovers("start")
    })

    await t.test("stops two slow containers of someone else, and never the database", async (t) => {
      const database = host.state(host.postgres())
      host.forget()
      host.watch(`  ${UP})
    ${intruder("slow-a")}
    ${intruder("slow-b")} ;;`)
      const cursor = host.cursor()
      const { code, took } = host.act("reload")
      assert.equal(code, 1)
      await host.said(cursor, /unexpected container\(s\) mount \S+ and were stopped: /)
      for (const name of ["slow-a", "slow-b"]) assert.match(host.state(name), / exited$/)
      assert.equal(host.state(host.postgres()), database)
      const stops = host.calls().filter(({ text }) => text.includes(" stop "))
      assert.equal(stops.length, 2)
      for (const { began, ended, status } of stops) {
        assert.equal(status, 0)
        assert.ok(ended - began >= 9.5 && ended - began < 15, `a stop took ${ended - began} s`)
      }
      t.diagnostic(
        `two slow containers: stops of ${stops.map(({ began, ended }) => (ended - began).toFixed(2)).join(" and ")} s, the whole reload ${took.toFixed(2)} s`
      )
      // Docker answered every request, so nothing of this attempt may still act.
      assert.equal(host.attempt()?.stage, "ended")
      host.run("docker rm slow-a slow-b")
      recovers("reload", false)
    })

    await t.test(
      "gives the database its whole time after a container that does not stop",
      async (t) => {
        const database = host.run("docker inspect --format '{{.Id}}' " + host.postgres()).stdout
        // One takes its ten seconds, and the other asks for more than there is. Then the database has to
        // stop, and something in it holds the end of its last checkpoint for 25 of its 30 seconds.
        host.watch(`  ${UP})
    ${intruder("slow")}
    ${intruder("endless", "--stop-timeout 600")} ;;
  *" --context default stop ${database} "*)
    ${CHECKPOINTER("STOP")}
    : > /root/held ;;`)
        const cursor = host.cursor()
        host.begin("reload")
        await host.waitFor("/root/held", 300_000)
        host.run(`sleep 25
    ${CHECKPOINTER("CONT")}`)
        await host.ends()
        assert.equal(host.code("reload"), 1)
        const said = await host.said(cursor, /the expected container was stopped too$/)
        assert.ok(
          said.some((line) =>
            /^postgres volume: no time was left to stop: [0-9a-f]{64}$/.test(line)
          ),
          said.join("\n")
        )
        assert.match(host.state("slow"), / exited$/)
        assert.match(host.state("endless"), / running$/, "its time is never cut short")
        assert.equal(
          host.run(`docker inspect --format '{{.State.Status}} {{.State.ExitCode}}' ${database}`)
            .stdout,
          "exited 0",
          "the database ended by itself, and nobody killed it"
        )
        assert.match(
          host.run(`docker logs --tail 5 ${database} 2>&1`).stdout,
          /database system is shut down/
        )
        const stop = host.calls().find(({ text }) => text.endsWith(` stop ${database}`))
        assert.ok(stop)
        const took = stop.ended - stop.began
        assert.ok(took >= 25 && took < 35, `the stop of the database took ${took} s`)
        t.diagnostic(`held database: its stop took ${took.toFixed(2)} s`)
        host.run("docker rm --force slow endless")
        assert.equal(host.attempt()?.stage, "ended")
        recovers("reload", false)
      }
    )
  })
})
