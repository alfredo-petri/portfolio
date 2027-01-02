// A start that was not confirmed suspends every other one, under a real systemd and a real Docker (Spec
// 004, 8.5, B2, T45, F7): a crash of the guard at each stage of a start and of a reload, a power cut, an
// answer that is lost and a disk that does not take the record. A container keeps the boot_id of its
// kernel, so here another one is mounted only for the command that reconciles; the real change is in
// start-guard-boot.integration.test.mts.
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { ALL_RUNNING, ORIGIN, POSTGRES_IMAGE, productGuard } from "../helpers/docker-host.mts"
import { waitFor } from "../helpers/fixture.mts"
import {
  type Action,
  BACKUP,
  CRASH,
  DEAF,
  FORWARDER,
  GuardedHost,
  HEALTH,
  PENDING,
  PROBE,
  UP,
} from "../helpers/guarded-host.mts"

// Where the guard dies, and the stage that it leaves. The client of the start takes its whole project
// before that, as one whose requests may still act.
const CRASHES = [
  ["probe", `  ${PROBE}) ${CRASH} ;;`],
  [
    "start",
    `  ${UP})
    project=$(cat)
    ${CRASH}
    # Nobody reads what it says any more, and it would end at its first word.
    printf '%s\\n' "$project" | "$real" "$@" >/dev/null 2>&1
    exit ;;`,
  ],
  ["protection", `  ${HEALTH}) ${CRASH} ;;`],
] as const

describe("start that was not confirmed (T45, B2)", { timeout: 1_200_000 }, () => {
  it("lets nothing start until the operator reconciles it", async (t) => {
    const host = new GuardedHost()
    t.after(() => host.remove())
    await host.start()
    host.install()
    host.run("systemctl enable portfolio.service")
    host.succeeds("start")
    host.succeeds("reload")

    // The only way back: another boot, the command of the operator and a new start, with the same data.
    const recovers = (action: Action) => {
      host.watch()
      host.reconcile(true)
      host.succeeds(action)
      assert.deepEqual(host.product(), ALL_RUNNING)
      assert.equal(host.database(), "origin", "the data is the same")
    }

    for (const action of ["start", "reload"] as const) {
      for (const [stage, cases] of CRASHES) {
        await t.test(
          `keeps the record of a crash at the stage ${stage} of a ${action}`,
          async () => {
            if (action === "start") host.run("systemctl stop portfolio.service")
            const late = host.reference("portfolio-next")
            if (action === "reload" && stage === "start") {
              host.configure({ PORTFOLIO_WEB_IMAGE: late })
            }
            host.forget()
            host.watch(cases)
            const { status, code } = host.act(action)
            assert.notEqual(status, 0)
            assert.equal(code, 128 + 9, "the guard was killed, and not its client")
            assert.deepEqual(
              [host.attempt()?.stage, host.attempt()?.boot],
              [stage, "same"],
              "the record says how far it went"
            )
            if (stage === "probe") {
              assert.ok(!host.asked().some((call) => call.includes(" up ")), "no start")
            }
            assert.equal(host.isActive(), action === "reload" ? "active" : "failed")
            if (action === "reload" && stage === "start") {
              // systemd leaves the client of a reload alone, and its requests act after the guard is gone.
              await waitFor(
                () =>
                  host
                    .run(
                      "docker inspect --format '{{.Config.Image}} {{.State.Status}}' $(docker ps --quiet)"
                    )
                    .stdout.split("\n")
                    .filter((line) => line === `${late} running`).length === 2 || undefined,
                60_000,
                "the late effect of the start"
              )
              await waitFor(() => host.product().join() === ALL_RUNNING.join() || undefined, 60_000)
            }
            host.watch()
            await host.isRefused(action)
            host.isNotReconciled()
            recovers(action)
            host.configure({})
          }
        )
      }
    }

    await t.test("suspends every way to start, and lets a stop work", async () => {
      host.watch(`  ${HEALTH}) ${CRASH} ;;`)
      assert.notEqual(host.act("reload").status, 0)
      host.watch()
      await host.isRefused("reload")
      assert.equal(host.isActive(), "active", "a refused reload leaves the unit as it was")

      host.run("systemctl stop portfolio.service")
      assert.deepEqual(host.product().filter(Boolean), [], "the stop took the stack down")
      await host.isRefused("start")
      assert.equal(host.isActive(), "failed")

      // Another unit that needs the stack asks for its start too.
      host.forget()
      host.run("systemctl reset-failed portfolio.service")
      const cursor = host.cursor()
      assert.notEqual(host.run(`systemctl start ${FORWARDER}`, true).status, 0)
      await host.said(cursor, /nothing was started$/)
      assert.equal(host.code("start"), PENDING)
      assert.deepEqual(host.asked(), [])
      assert.notEqual(host.isActive(FORWARDER), "active")

      host.forget()
      const boot = host.cursor()
      await host.reboot()
      await host.ends()
      await host.said(boot, /nothing was started$/)
      assert.equal(host.code("start"), PENDING)
      assert.deepEqual(host.asked(), [], "the boot asks nothing of Docker")
      assert.deepEqual(host.product().filter(Boolean), [], "the boot starts nothing")
      recovers("start")
    })

    await t.test("does not repeat a start after a power cut in the middle of it", async () => {
      host.watch(`  ${UP}) ${DEAF} ;;`)
      host.begin("reload")
      await host.waitFor("/root/held")
      host.watch()
      host.forget()
      const boot = host.cursor()
      await host.powerCut()
      await host.ends()
      await host.said(boot, /nothing was started$/)
      assert.equal(host.code("start"), PENDING)
      assert.equal(host.attempt()?.stage, "start")
      assert.deepEqual(host.asked(), [], "the boot asks nothing of Docker")
      // Docker brings back by itself what was running, and nothing of the guard takes part in it.
      await waitFor(
        () => host.product().join() === ALL_RUNNING.join() || undefined,
        120_000,
        "the containers that Docker starts again"
      )
      assert.equal(host.isActive(), "failed")
      assert.notEqual(host.run(`systemctl start ${BACKUP}`, true).status, 0)
      assert.equal(
        host.run(`systemctl show --property ExecMainStartTimestampMonotonic --value ${BACKUP}`)
          .stdout,
        "0",
        "a job that requires the unit does not run"
      )
      assert.deepEqual(host.asked(), [])
      await waitFor(() => host.database() === "origin" || undefined, 60_000, "the database")
      recovers("start")
    })

    await t.test("does not start after a check of the volume whose answer was lost", async () => {
      // Docker took the request, and the client left without the identifier of its container.
      host.forget()
      host.watch(`  ${PROBE})
    $real run --detach --name late --network none --entrypoint sleep \\
      --mount type=volume,src=${ORIGIN},dst=/data,readonly,volume-nocopy \\
      ${POSTGRES_IMAGE} 3600 >/dev/null
    echo SENTINEL-of-the-client >&2
    exit 1 ;;`)
      const database = host.state(host.postgres())
      const cursor = host.cursor()
      const { status, code } = host.act("reload")
      assert.notEqual(status, 0)
      assert.equal(code, 1)
      await host.said(cursor, /has no certain end: the product was not started$/)
      host.isQuiet(cursor, "SENTINEL")
      assert.equal(host.attempt()?.stage, "probe")
      assert.match(host.state("late"), / running$/, "the late effect is there")
      assert.ok(
        !host.asked().some((call) => / (?:up|stop) /.test(call)),
        "it starts and stops nothing"
      )
      assert.equal(host.state(host.postgres()), database)
      host.watch()
      await host.isRefused("reload")
      host.isNotReconciled()
      host.run("docker rm --force late")
      // The same view as after a request that ended, and still no proof.
      host.isNotReconciled()
      recovers("reload")
    })

    await t.test("asks nothing of Docker when the disk does not take the record", () => {
      const directory = "/var/lib/portfolio/start-guard"
      for (const [name, broken] of [
        ["full", `dd if=/dev/zero of=${directory}/filler bs=1k 2>/dev/null || :`],
        ["read-only", `mount -o remount,ro ${directory}`],
      ] as const) {
        host.run(`
mount -t tmpfs -o size=16k,mode=700 tmpfs ${directory}
${broken}`)
        try {
          const before = host.containers()
          host.forget()
          const { status, stdout, stderr } = host.run(productGuard("up"), true)
          assert.deepEqual(
            [status, stdout, stderr],
            [1, "", "start guard: the record was not confirmed on disk: nothing was started"],
            name
          )
          assert.ok(!host.asked().some((call) => / (?:run|up|stop) /.test(call)), name)
          assert.equal(host.containers(), before, name)
        } finally {
          host.run(`umount ${directory}`)
        }
      }
      host.succeeds("reload")
    })
  })
})
