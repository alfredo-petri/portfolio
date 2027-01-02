// The versioned units under a real systemd (Spec 004, 3.1, 10.2, T44): dependencies between the
// product, the telemetry and the UI forwarder, the environment that each process receives and the
// alert delivery with a full disk. systemd runs in a disposable container without network, with
// stand-ins for Docker, nftables and df; the systemd of the host is never touched. The two real
// reboots stay in the T44 drill.
import assert from "node:assert/strict"
import { cpSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"

import { PRODUCT_SERVICES } from "../../../systemd/validate.mts"
import { REQUIRED_TMPFILES_DIRECTORIES } from "../../../tmpfiles.d/validate.mts"
import { ROOT } from "../helpers/compose.mts"
import { SYSTEMD_FIXTURE as FIXTURE, SystemdMachine } from "../helpers/systemd-machine.mts"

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

// Reports the variable names of each evaluator process to the journal before running it. Any other
// program stays silent, because release-images.sh refuses a reading that says something.
const PYTHON = `#!/bin/sh
case "$*" in
  *evaluator.py*) echo "$* | $(env | cut -d= -f1 | sort | tr '\\n' ' ')" >&2 ;;
esac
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

class Machine extends SystemdMachine {
  constructor() {
    super("systemd", "stand-ins", [
      ...["--cap-add", "SYS_ADMIN", "--cap-add", "NET_ADMIN"],
      ...["--security-opt", "seccomp=unconfined", "--security-opt", "apparmor=unconfined"],
    ])
  }

  install(): void {
    const { tree } = this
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
    this.write("etc/portfolio/firewall/portfolio.nft", "")
    this.write("etc/portfolio/portfolio.env", PORTFOLIO_ENV, 0o600)
    this.write("etc/portfolio/signoz.env", SIGNOZ_ENV, 0o600)
    this.write("etc/portfolio/alerts.env", ALERTS_ENV, 0o600)
    this.write("usr/sbin/nft", "#!/bin/sh\ntest ! -e /var/lib/nft-is-broken\n", 0o755)
    this.write(
      "usr/sbin/df",
      "#!/bin/sh\nprintf 'Use%% Mounted on\\n %s%% /\\n' \"$(cat /var/lib/disk-usage)\"\n",
      0o755
    )
    this.write("usr/bin/python3.wrapper", PYTHON, 0o755)
    this.write("root/mail.mjs", MAIL_SERVER)
    this.write(
      "etc/systemd/system/docker.service",
      "[Service]\nType=oneshot\nRemainAfterExit=yes\nExecStart=/bin/true\n"
    )
    this.write(
      "etc/systemd/system/mail.service",
      "[Service]\nExecStart=/usr/local/bin/node /root/mail.mjs\n"
    )
    this.copyTree()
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
}

describe("versioned units under a real systemd (T44)", { timeout: 900_000 }, () => {
  it("restarts, isolates and alerts as the guide describes", async (t) => {
    const machine = new Machine()
    t.after(() => machine.remove())
    await machine.start()
    machine.install()

    await t.test("creates the host directories with their owners and modes", () => {
      // The work of a restoration must survive the next boots.
      const work = "/var/lib/portfolio/restoration/2026-12-25"
      machine.run(`
install -d -m 0700 ${work}
touch -d '1 year ago' ${work}/backup-manifest.json ${work}
systemd-tmpfiles --create --clean --remove --boot /etc/tmpfiles.d/portfolio.conf || true
test -f ${work}/backup-manifest.json`)
      const ids: Record<string, string> = { root: "0", "www-data": "33" }
      for (const [path, mode, user, group] of REQUIRED_TMPFILES_DIRECTORIES) {
        assert.equal(
          machine.run(`stat -c '0%a %u %g' ${path}`).stdout,
          `${mode} ${ids[user] ?? user} ${ids[group] ?? group}`,
          path
        )
      }
    })

    await t.test("keeps the UI forwarder running after every restart", async () => {
      machine.run("systemctl start portfolio.service")
      await machine.settle()
      for (const service of PRODUCT_SERVICES) {
        assert.equal(machine.container(service), "running", service)
      }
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

    await t.test("refuses an omitted image in the JSON before inspection or volume probing", () => {
      const marker = "/run/docker-stub-missing-image"
      const log = "/var/log/docker-stub.log"
      machine.run(`: > ${log}\nprintf 'worker\\n' > ${marker}`)
      try {
        const result = machine.run("systemctl reload portfolio.service", true)
        assert.ok(result.status !== null && result.status !== 0)
        const calls = machine.run(`cat ${log}`).stdout
        const commands = calls.split("\n").map((line) => {
          const { arguments: args } = JSON.parse(line) as { arguments: string[] }
          assert.ok(args.includes("compose") && args.includes("config"), args.join(" "))
          return args.slice(args.indexOf("config"))
        })
        assert.deepEqual(commands, [
          ["config"],
          ["config", "--format", "json"],
          ["config", "--images", ...PRODUCT_SERVICES],
        ])
        assert.match(
          machine.run("journalctl --no-pager --output cat --unit portfolio.service").stdout,
          /Compose did not name an image for each service/
        )
        assert.equal(machine.run("systemctl is-active portfolio.service").stdout, "active")
        for (const service of PRODUCT_SERVICES) {
          assert.equal(machine.container(service), "running", service)
        }
      } finally {
        machine.run(`rm ${marker}`)
      }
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
