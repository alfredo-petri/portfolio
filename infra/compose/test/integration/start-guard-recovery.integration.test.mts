// A recovery of PostgreSQL that does not fit in a start (Spec 004, 8.5, B2, T45, F7). The start gives up, the
// data stays whole and the operator reconciles. One recovery does not advance, so the server answers that
// it is starting and Compose gives up by the healthcheck. The other one is in a container that does not
// run at all, as on a disk that stopped: nobody says that it is not healthy, and the guard cuts the start.
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { ALL_RUNNING } from "../helpers/docker-host.mts"
import { GuardedHost } from "../helpers/guarded-host.mts"
import { waitFor } from "../helpers/fixture.mts"

const ROWS = 1_000_000
// Acts as soon as the process of the recovery is there. It only ends its first work after that.
const atRecovery = (action: string): string => `
rm -f /root/held
setsid sh -c '
while :; do
  for own in /proc/[0-9]*; do
    if grep -aqs "postgres: [s]tartup" "$own/cmdline"; then
      ${action}
      : > /root/held
      exit
    fi
  done
done' </dev/null >/dev/null 2>&1 &`

describe("recovery that does not fit in a start (T45, B2)", { timeout: 1_200_000 }, () => {
  it("gives up without losing data", async (t) => {
    const host = new GuardedHost()
    t.after(() => host.remove())
    await host.start()
    host.install()
    host.succeeds("start")
    host.sql("create table filler (number bigint, text text);")

    for (const { name, hold, release, code, says, limits } of [
      {
        name: "gives up when the recovery does not advance",
        hold: 'kill -STOP "${own#/proc/}"; echo "${own#/proc/}" > /root/process',
        release: "kill -CONT $(cat /root/process)",
        code: 1,
        says: /^release images: the start failed, and containers may have changed: /,
        limits: [0, 195],
      },
      {
        name: "cuts the start when nobody knows of the recovery",
        hold: "docker pause $(docker ps --quiet --filter label=com.docker.compose.service=postgres)",
        release:
          "docker unpause $(docker ps --quiet --filter label=com.docker.compose.service=postgres)",
        code: 124,
        says: /^start guard: the time of stage start ended and its effects are unknown: /,
        limits: [185, 290],
      },
    ] as const) {
      await t.test(name, async (t) => {
        host.sql(`truncate filler;
checkpoint;
insert into filler select number, md5(number::text) from generate_series(1, ${ROWS}) as number;`)
        host.run(`docker kill --signal KILL ${host.postgres()}`)
        host.run("systemctl stop portfolio.service")
        host.forget()
        host.run(atRecovery(hold))
        const cursor = host.cursor()
        const ended = host.act("start")
        assert.notEqual(ended.status, 0)
        await host.waitFor("/root/held", 1_000)
        assert.equal(ended.code, code)
        await host.said(cursor, says)
        const [least, most] = limits
        assert.ok(ended.took >= least && ended.took < most, `it took ${ended.took} s`)
        t.diagnostic(`${name}: the start ended in ${ended.took.toFixed(2)} s, with status ${code}`)
        assert.equal(host.attempt()?.stage, "start")
        assert.ok(
          !host.asked().some((call) => call.includes(" stop ")),
          "the database is not stopped"
        )

        const log = () => host.run(`docker logs ${host.postgres()} 2>&1`).stdout
        assert.match(log(), /automatic recovery in progress/)
        assert.doesNotMatch(log(), /ready to accept connections/, "it was held in the recovery")

        // The server goes on by itself, and no other start does.
        host.run(release)
        await waitFor(
          () =>
            host.sql("select count(*) from filler;") === String(ROWS) &&
            host.database() === "origin"
              ? true
              : undefined,
          180_000,
          "every row of the database"
        )
        await host.isRefused("start")
        host.isNotReconciled()
        host.reconcile(true)
        host.succeeds("start")
        assert.deepEqual(host.product(), ALL_RUNNING)
        assert.equal(host.sql("select count(*) from filler;"), String(ROWS), "no row is lost")
      })
    }
  })
})
