// The versioned units under a real systemd (Spec 004, 3.1, 10.2, T44): dependencies between the
// product, the telemetry and the UI forwarder, the environment that each process receives and the
// alert delivery with a full disk. systemd runs in a disposable container without network, with
// stand-ins for Docker, nftables and df; the systemd of the host is never touched. The two real
// reboots stay in the T44 drill.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"

import { ROOT } from "../helpers/compose.mts"
import {
  cleanEnv,
  docker,
  dockerContext,
  removeDirectory,
  sandbox,
  uniqueName,
  waitFor,
} from "../helpers/fixture.mts"

const FIXTURE = join(ROOT, "infra/compose/test/fixtures/systemd")
const FORWARDER = "signoz-ui-forwarder"

const MAIL_SERVER = `
import { appendFileSync } from "node:fs"
import net from "node:net"
net.createServer((socket) => {
  let buffer = "", inData = false
  socket.on("error", () => undefined)
  socket.write("220 local ESMTP\\r\\n")
  socket.on("data", (chunk) => {
    buffer += chunk
    for (;;) {
      const end = buffer.indexOf(inData ? "\\r\\n.\\r\\n" : "\\r\\n")
      if (end < 0) return
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + (inData ? 5 : 2))
      if (inData) {
        inData = false
        appendFileSync("/var/log/mails.jsonl", JSON.stringify(line) + "\\n")
        socket.write("250 queued\\r\\n")
      } else if (line.toUpperCase() === "DATA") { inData = true; socket.write("354 go\\r\\n") }
      else if (line.toUpperCase() === "QUIT") socket.end("221 bye\\r\\n")
      else socket.write("250 ok\\r\\n")
    }
  })
}).listen(2525, "127.0.0.1")
`

// Reports the variable names of each evaluator process to the journal before running it.
const PYTHON = `#!/bin/sh
echo "$* | $(env | cut -d= -f1 | sort | tr '\\n' ' ')" >&2
exec /usr/bin/python3.11 "$@"
`

const PORTFOLIO_ENV = `PORTFOLIO_DOCKER_CONTEXT=default
PORTFOLIO_POSTGRES_ADMIN_PASSWORD=synthetic-postgres-password
`
const SIGNOZ_ENV = `SIGNOZ_ADMIN_PASSWORD=synthetic-admin-password
`
const ALERTS_ENV = `ALERTS_RECIPIENT=owner@example.test
ALERTS_SMTP_HOST=127.0.0.1
ALERTS_SMTP_PORT=2525
ALERTS_SMTP_TLS=none
ALERTS_SMTP_FROM=alerts@example.test
`

class Machine {
  private readonly image = `portfolio-p3s-systemd:${process.pid}`
  private readonly name = uniqueName("systemd")
  private readonly directory = sandbox("systemd")

  start(): void {
    docker(["build", "--quiet", "--tag", this.image, FIXTURE], { timeout: 600_000 })
    docker([
      ...["run", "--detach", "--name", this.name, "--network", "none", "--cgroupns", "private"],
      ...["--cap-add", "SYS_ADMIN", "--cap-add", "NET_ADMIN"],
      ...["--security-opt", "seccomp=unconfined", "--security-opt", "apparmor=unconfined"],
      ...["--tmpfs", "/run", "--tmpfs", "/tmp", "--env", "container=docker"],
      ...["--entrypoint", "sh", this.image, "-c"],
      // Docker mounts the private cgroup tree read-only, and systemd manages its services there.
      "umount /sys/fs/cgroup && mount -t cgroup2 cgroup2 /sys/fs/cgroup && exec /lib/systemd/systemd",
    ])
  }

  run(script: string, allowFailure = false): { status: number | null; stdout: string } {
    const result = spawnSync(
      "docker",
      ["--context", dockerContext(), "exec", "--interactive", this.name, "sh", "-eu"],
      { encoding: "utf8", env: cleanEnv(), input: script, timeout: 120_000 }
    )
    if (!allowFailure && result.status !== 0) {
      const journal = this.run("journalctl --no-pager --lines 40", true).stdout
      throw new Error(`${script}\n${result.stdout}\n${result.stderr}\n${journal}`)
    }
    return { status: result.status, stdout: result.stdout.trim() }
  }

  install(): void {
    const tree = join(this.directory, "root")
    const write = (path: string, text: string, mode = 0o644) => {
      mkdirSync(join(tree, path, ".."), { recursive: true })
      writeFileSync(join(tree, path), text, { mode })
    }
    for (const name of ["alerting", "compose", "signoz"]) {
      cpSync(join(ROOT, "infra", name), join(tree, "opt/portfolio/infra", name), {
        recursive: true,
        filter: (path) => !path.includes("/test"),
      })
    }
    cpSync(join(ROOT, "infra/systemd"), join(tree, "etc/systemd/system"), {
      recursive: true,
      filter: (path) => !/\/(?:test|validate\.mts|portfolio-nginx.*)$/.test(path),
    })
    cpSync(
      join(ROOT, "infra/tmpfiles.d/portfolio.conf"),
      join(tree, "etc/tmpfiles.d/portfolio.conf")
    )
    cpSync(join(FIXTURE, "docker"), join(tree, "usr/bin/docker"))
    write("etc/portfolio/firewall/portfolio.nft", "")
    write("etc/portfolio/portfolio.env", PORTFOLIO_ENV, 0o600)
    write("etc/portfolio/signoz.env", SIGNOZ_ENV, 0o600)
    write("etc/portfolio/alerts.env", ALERTS_ENV, 0o600)
    write("usr/sbin/nft", "#!/bin/sh\ntest ! -e /var/lib/nft-is-broken\n", 0o755)
    write(
      "usr/sbin/df",
      "#!/bin/sh\nprintf 'Use%% Mounted on\\n %s%% /\\n' \"$(cat /var/lib/disk-usage)\"\n",
      0o755
    )
    write("usr/bin/python3.wrapper", PYTHON, 0o755)
    write("root/mail.mjs", MAIL_SERVER)
    write(
      "etc/systemd/system/docker.service",
      "[Service]\nType=oneshot\nRemainAfterExit=yes\nExecStart=/bin/true\n"
    )
    write(
      "etc/systemd/system/mail.service",
      "[Service]\nExecStart=/usr/local/bin/node /root/mail.mjs\n"
    )
    docker(["cp", `${tree}/.`, `${this.name}:/`])
    this.run(`
chown -R root:root /etc /opt /usr/sbin/nft /usr/sbin/df /usr/bin/docker /usr/bin/python3.wrapper
chmod 755 /usr/bin/docker
mv /usr/bin/python3.wrapper /usr/bin/python3
mkdir -p /var/lib/docker-stub
echo 40 > /var/lib/disk-usage
systemd-tmpfiles --create /etc/tmpfiles.d/portfolio.conf || true
systemctl daemon-reload
systemctl start mail.service`)
  }

  container(service: string): string {
    return this.run(`cat /var/lib/docker-stub/${service} 2>/dev/null || echo missing`).stdout
  }

  // Waits for the jobs that a command left queued, such as the ones of Wants.
  async settle(): Promise<void> {
    await waitFor(
      () => this.run("systemctl list-jobs --no-legend").stdout === "" || undefined,
      60_000,
      "the systemd jobs"
    )
  }

  // Problems that the real alerting unit sees in the current state.
  problems(): string[] {
    this.run("systemctl start portfolio-alerting.service")
    const state = JSON.parse(
      this.run(
        "cat /run/portfolio-alerting/state.json 2>/dev/null || cat /var/lib/portfolio-alerting/state.json"
      ).stdout
    ) as { alerts: Record<string, { bad_since?: number; details?: Record<string, unknown> }> }
    const degraded = state.alerts["stack-degraded"]
    return degraded?.bad_since === undefined ? [] : Object.keys(degraded.details ?? {})
  }

  mails(): string[] {
    const { stdout } = this.run("cat /var/log/mails.jsonl 2>/dev/null || true")
    return stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string)
  }

  remove(): void {
    docker(["rm", "--force", "--volumes", this.name], { allowFailure: true })
    docker(["rmi", "--force", this.image], { allowFailure: true })
    removeDirectory(this.directory)
  }
}

describe("versioned units under a real systemd (T44)", { timeout: 900_000 }, () => {
  it("restarts, isolates and alerts as the guide describes", async (t) => {
    const machine = new Machine()
    t.after(() => machine.remove())
    machine.start()
    await waitFor(
      () =>
        /running|degraded/.test(machine.run("systemctl is-system-running", true).stdout) ||
        undefined,
      60_000,
      "systemd"
    )
    machine.install()

    await t.test("keeps the UI forwarder running after every restart", async () => {
      machine.run("systemctl start portfolio.service")
      await machine.settle()
      assert.equal(machine.container(FORWARDER), "running", "the boot starts the forwarder")
      assert.deepEqual(machine.problems(), [])
      for (const unit of ["portfolio-telemetry.service", "portfolio.service"]) {
        for (const actions of [["restart"], ["stop", "start"]]) {
          for (const action of actions) {
            machine.run(`systemctl ${action} ${unit}`)
            await machine.settle()
            if (action === "stop") assert.notEqual(machine.container(FORWARDER), "running")
          }
          const label = `${actions.join(" and ")} of ${unit}`
          assert.equal(machine.container(FORWARDER), "running", label)
          assert.equal(
            machine.run(
              "systemctl is-active portfolio portfolio-telemetry portfolio-signoz-ui-forwarder | sort -u"
            ).stdout,
            "active",
            label
          )
          assert.deepEqual(machine.problems(), [], label)
        }
      }
      machine.run("systemctl reload portfolio-firewall.service")
      assert.equal(machine.container("api-a"), "running", "a reload keeps the stack running")
    })

    await t.test("gives each alerting process only the variables that it reads", () => {
      machine.run(": > /var/log/docker-stub.log")
      machine.problems()
      const lines = machine
        .run("journalctl --no-pager --output cat --unit portfolio-alerting.service")
        .stdout.split("\n")
      const names = (command: string): string[] => {
        const line = lines.find((entry) => entry.includes(command))
        assert.ok(line, `no ${command} process`)
        return line.split(" | ")[1]?.trim().split(" ") ?? []
      }
      assert.deepEqual(
        names("evaluator.py observe").filter((name) => !["PATH", "PWD"].includes(name)),
        []
      )
      const evaluation = names("evaluator.py evaluate")
      assert.ok(evaluation.includes("ALERTS_RECIPIENT"))
      assert.deepEqual(
        evaluation.filter((name) => /^(?:PORTFOLIO|SIGNOZ)_|PASSWORD/.test(name)),
        []
      )
      const calls = machine.run("cat /var/log/docker-stub.log").stdout
      assert.doesNotMatch(calls, /PASSWORD|ALERTS_/)
    })

    await t.test("delivers the disk alert once while the disk is full", () => {
      machine.run(`
mount -t tmpfs -o size=16k,mode=700 tmpfs /var/lib/private/portfolio-alerting
dd if=/dev/zero of=/var/lib/private/portfolio-alerting/filler bs=1k 2>/dev/null || true
echo 97 > /var/lib/disk-usage`)
      const before = machine.mails().length
      for (let run = 0; run < 3; run += 1) machine.problems()
      const mails = machine.mails().slice(before)
      assert.equal(mails.filter((mail) => /detail: \/ at 97%/.test(mail)).length, 1)
      assert.match(
        machine.run("journalctl --no-pager --unit portfolio-alerting.service").stdout,
        /the state was not saved \(No space left on device\)/
      )
      assert.equal(
        machine.run("find /run/portfolio/evidence -name evaluator.ok -mmin -1 | wc -l").stdout,
        "1",
        "the heartbeat still sees the evaluator"
      )
      machine.run(`
umount /var/lib/private/portfolio-alerting
echo 40 > /var/lib/disk-usage`)
    })

    await t.test("stops only the Portfolio when the ruleset does not load", async () => {
      machine.run("touch /var/lib/nft-is-broken")
      machine.run("systemctl restart portfolio-firewall.service", true)
      await machine.settle()
      assert.equal(machine.run("ls /run/portfolio-firewall", true).stdout, "")
      assert.equal(machine.run("systemctl is-active docker.service").stdout, "active")
      assert.equal(machine.container("api-a"), "missing")
      assert.ok(machine.problems().includes("unit portfolio-firewall.service is not active"))
    })
  })
})
