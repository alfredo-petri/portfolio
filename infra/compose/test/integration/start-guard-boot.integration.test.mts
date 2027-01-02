// The proof by another boot, with the boot_id that a kernel really changes (Spec 004, 8.5, B2, T44, T45, F7):
// one ordinary reboot and one power cut of a virtual machine, each with a start that was not confirmed.
// systemd, the units, the scripts and the disk are real; Docker is the stand-in of the units, because its
// own proofs are in the other tests of the guard. The complete T44, with Nginx, the firewall and the
// images of a release, stays in the drill before a release.
import assert from "node:assert/strict"
import { cpSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"

import { PRODUCT_SERVICES } from "../../../systemd/validate.mts"
import { ROOT } from "../helpers/compose.mts"
import { GUARD, RECORD } from "../helpers/docker-host.mts"
import { SYSTEMD_FIXTURE } from "../helpers/systemd-machine.mts"
import { VirtualMachine } from "../helpers/virtual-machine.mts"

// Ends the guard at the request that the test names, as a crash does. What it writes is in memory, so after
// a boot there is only what came with that boot.
const CLIENT = `#!/bin/sh
echo "$*" >> /run/asked
case " $* " in
  *" run --rm "*) [ ! -e /run/crash-at-probe ] || kill -9 $PPID ;;
  *" up -d "*) [ ! -e /run/crash-at-start ] || kill -9 $PPID ;;
esac
exec /usr/bin/docker.stand-in "$@"
`

class Machine extends VirtualMachine {
  install(): void {
    const { tree } = this
    for (const name of [
      ...["compose.production.yml", "release-images.sh", "start-guard.py", "frozen-config.py"],
      ...["postgres-volume.sh", "postgres-lock.sh"],
    ]) {
      cpSync(join(ROOT, "infra/compose", name), join(tree, "opt/portfolio/infra/compose", name))
    }
    for (const name of ["portfolio.service", "portfolio-firewall.service"]) {
      cpSync(join(ROOT, "infra/systemd", name), join(tree, "etc/systemd/system", name))
    }
    cpSync(
      join(ROOT, "infra/tmpfiles.d/portfolio.conf"),
      join(tree, "etc/tmpfiles.d/portfolio.conf")
    )
    cpSync(join(SYSTEMD_FIXTURE, "docker"), join(tree, "usr/bin/docker.stand-in"))
    this.write("usr/bin/docker", CLIENT, 0o755)
    this.write("usr/sbin/nft", "#!/bin/sh\n", 0o755)
    this.write("etc/portfolio/firewall/portfolio.nft", "")
    this.write(
      "etc/portfolio/portfolio.env",
      "PORTFOLIO_DOCKER_CONTEXT=default\nPORTFOLIO_POSTGRES_ADMIN_PASSWORD=synthetic\n",
      0o600
    )
    this.write(
      "etc/systemd/system/docker.service",
      "[Service]\nType=oneshot\nRemainAfterExit=yes\nExecStart=/bin/true\n"
    )
    this.copyTree()
    this.run(`
chmod 755 /usr/bin/docker.stand-in
mkdir -p /var/lib/docker-stub
systemd-tmpfiles --create /etc/tmpfiles.d/portfolio.conf || :
systemctl daemon-reload
systemctl enable portfolio.service portfolio-firewall.service`)
  }

  act(action: "start" | "reload"): { status: number | null; code: number } {
    const { status } = this.run(
      `systemctl reset-failed portfolio.service; systemctl ${action} portfolio.service`,
      true
    )
    return { status, code: this.code(action) }
  }

  code(action: "start" | "reload"): number {
    const property = action === "start" ? "ExecStart" : "ExecReload"
    const { stdout } = this.run(`systemctl show --property ${property} portfolio.service`)
    const [, how, status] = / code=(\w+) ; status=(\d+)/.exec(stdout) ?? []
    assert.ok(how && status, stdout)
    return how === "exited" ? Number(status) : 128 + Number(status)
  }

  // What the guard tells of its record, and the whole text of the record.
  pending(): { attempt: string; stage: string; boot: string; record: string } {
    const { status, stdout } = this.run(`/usr/bin/python3 -I -B ${GUARD} status`, true)
    assert.equal(status, 76, stdout)
    const told = (name: string) => new RegExp(`^${name}: (.+)$`, "m").exec(stdout)?.[1] ?? ""
    return {
      ...{ attempt: told("attempt"), stage: told("stage"), boot: told("boot") },
      record: this.run(`cat ${RECORD}`).stdout,
    }
  }

  reconcile(attempt: string) {
    return this.run(`/usr/bin/python3 -I -B ${GUARD} reconcile ${attempt}`, true)
  }

  starts(action: "start" | "reload"): void {
    // What the stand-in knew before a power cut would pass for what this one starts.
    this.run("rm -f /var/lib/docker-stub/*")
    const { status, code } = this.act(action)
    const journal = this.run("journalctl --no-pager --lines 30 --unit portfolio.service").stdout
    assert.deepEqual([status, code], [0, 0], journal)
    assert.equal(
      this.run(`/usr/bin/python3 -I -B ${GUARD} status`).stdout,
      "no pending start",
      "a start that was confirmed leaves no record"
    )
    for (const service of PRODUCT_SERVICES) {
      assert.equal(this.run(`cat /var/lib/docker-stub/${service}`).stdout, "running", service)
    }
  }
}

describe("start that was not confirmed, in another boot (T44, T45, B2)", () => {
  it("is reconciled only after the kernel changed its boot_id", async (t) => {
    const began = Date.now()
    const machine = new Machine("machine", process.env.PORTFOLIO_MACHINE === "emulation")
    t.after(() => machine.remove())
    await machine.start()
    t.diagnostic(`the virtual machine runs by ${machine.acceleration}`)
    machine.install()
    machine.starts("start")

    const boots = [machine.bootId()]
    const attempts: string[] = []
    for (const [stage, name] of [
      ["start", "reboot"],
      ["probe", "powerCut"],
    ] as const) {
      await t.test(`after a crash at the stage ${stage} and a ${name}`, async (t) => {
        const boot = boots.at(-1)
        machine.run(`touch /run/crash-at-${stage}`)
        const crash = machine.act("reload")
        assert.notEqual(crash.status, 0)
        assert.equal(crash.code, 128 + 9)
        const left = machine.pending()
        assert.deepEqual([left.stage, left.boot], [stage, "same"])
        assert.equal((JSON.parse(left.record) as { boot: string }).boot, boot)

        // In the same boot nothing starts, and the operator has no proof.
        machine.run(`rm /run/crash-at-${stage}; : > /run/asked`)
        assert.equal(machine.act("reload").code, 76)
        assert.equal(machine.run("cat /run/asked").stdout, "")
        const early = machine.reconcile(left.attempt)
        assert.equal(early.status, 76)
        assert.match(early.stderr, /may still have a request in this boot/)
        assert.equal(machine.pending().record, left.record)

        const { boot: next, took } = await machine[name]()
        t.diagnostic(`${name} by ${machine.acceleration}: ${took.toFixed(1)} s`)
        assert.match(next, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
        assert.ok(!boots.includes(next), "the kernel gave another identifier")
        boots.push(next)

        // The unit asks for its start by itself in the boot, and it is refused.
        assert.equal(machine.code("start"), 76)
        assert.equal(machine.run("systemctl is-active portfolio.service", true).stdout, "failed")
        assert.equal(machine.run("cat /run/asked 2>/dev/null", true).stdout, "")
        const now = machine.pending()
        assert.deepEqual([now.record, now.boot], [left.record, "another"], "the record is whole")

        const { status, stdout } = machine.reconcile(left.attempt)
        assert.equal(status, 0)
        assert.match(stdout, /was reconciled by a new boot: nothing was started$/)
        assert.equal(machine.run("cat /run/asked 2>/dev/null", true).stdout, "")
        machine.starts("start")
        attempts.push(left.attempt)
      })
    }

    assert.equal(new Set(boots).size, 3)
    for (const attempt of attempts) {
      const audit = machine.run(`cat /var/lib/portfolio/start-guard/reconciled-${attempt}.json`)
      assert.equal((JSON.parse(audit.stdout) as { proof: string }).proof, "a new boot")
    }
    t.diagnostic(
      `two boots proved by ${machine.acceleration} in ${((Date.now() - began) / 1_000).toFixed(0)} s, with the build of the machine`
    )
  })
})
