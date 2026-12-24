import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { describe, it } from "node:test"

import { productionSource } from "../../../compose/test/helpers/compose.mts"
import { REQUIRED_UNITS, systemdInventoryErrors } from "../../validate.mts"

const SYSTEMD = resolve(import.meta.dirname, "../..")

const must = <T,>(value: T | undefined, message = "missing item"): T => {
  if (value === undefined) throw new Error(message)
  return value
}

const walk = (directory: string): string[] => {
  const files: string[] = []
  for (const name of readdirSync(directory)) {
    if (name === "test" || name === "validate.mts") continue
    const path = join(directory, name)
    if (statSync(path).isDirectory()) files.push(...walk(path))
    else files.push(path)
  }
  return files.sort()
}

const readUnits = (): Record<string, string> =>
  Object.fromEntries(
    walk(SYSTEMD).map((path) => [relative(SYSTEMD, path), readFileSync(path, "utf8")])
  )

describe("versioned systemd units and timers (T44)", () => {
  const files = readUnits()

  it("defines the stack, firewall, Nginx sanitizer, SigNoz forwarder and five boot-enabled timers", () => {
    assert.deepEqual(systemdInventoryErrors(files), [])
    assert.deepEqual(Object.keys(files).sort(), [...REQUIRED_UNITS].sort())
  })

  it("runs the stack after tmpfiles, firewall and Docker, with Nginx enabled at boot", () => {
    const stack = must(files["portfolio.service"])
    assert.match(
      stack,
      /Requires=docker\.service portfolio-firewall\.service systemd-tmpfiles-setup\.service/
    )
    assert.match(
      stack,
      /After=network-online\.target docker\.service portfolio-firewall\.service systemd-tmpfiles-setup\.service/
    )
    assert.match(
      stack,
      /ExecStart=.*docker --context \$\{PORTFOLIO_DOCKER_CONTEXT\} compose .* up -d --remove-orphans --wait/
    )
    assert.doesNotMatch(must(files["nginx.service.d/portfolio.conf"]), /portfolio\.service/)
    assert.match(must(files["portfolio-firewall.service"]), /DefaultDependencies=no/)
    assert.match(
      must(files["portfolio-firewall.service"]),
      /Before=network-pre\.target portfolio\.service nginx\.service/
    )
  })

  it("declares calendar syntax accepted by systemd calendar", () => {
    for (const [name, text] of Object.entries(files)) {
      if (!name.endsWith(".timer")) continue
      const match = /^OnCalendar=(.+)$/m.exec(text)
      assert.ok(match, `${name} must have OnCalendar`)
      const result = spawnSync("systemd-analyze", ["calendar", must(match[1]).trim()], {
        encoding: "utf8",
      })
      assert.equal(result.status, 0, `${name}: ${result.stderr}`)
    }
  })

  it("runs every timer as a one-shot Compose job, including local retention on the PostgreSQL network", () => {
    for (const service of [
      "portfolio-backup.service",
      "portfolio-erasure-export.service",
      "portfolio-backup-verify.service",
      "portfolio-local-retention.service",
      "portfolio-heartbeat.service",
    ]) {
      const text = must(files[service])
      assert.match(text, /^Type=oneshot$/m)
      assert.match(text, /--profile jobs run --rm --no-deps /)
      const execMatch = /^ExecStart=(.+)$/m.exec(text)
      assert.ok(execMatch)
      const exec = must(execMatch[1])
      assert.doesNotMatch(exec, /\bnode\b/)
      const job = must(exec.split(/\s+/).at(-1))
      assert.match(productionSource(), new RegExp(`^  ${job}:$`, "m"), `${service} job ${job}`)
    }
    assert.match(
      must(files["portfolio-local-retention.service"]),
      /--profile jobs run --rm --no-deps local-retention$/m
    )
    assert.match(must(files["portfolio-backup.timer"]), /OnCalendar=\*-\*-\* 03:00:00 UTC/)
    assert.match(
      must(files["portfolio-erasure-export.timer"]),
      /OnCalendar=\*-\*-\* \*:00\/15:00 UTC/
    )
  })

  it("fails when a required timer, ordering relation or the firewall rule is removed", () => {
    const missingTimer = { ...files }
    delete missingTimer["portfolio-local-retention.timer"]
    assert.ok(
      systemdInventoryErrors(missingTimer).some((error) => /local-retention\.timer/.test(error))
    )
    const wrongOrder = {
      ...files,
      "portfolio.service": must(files["portfolio.service"]).replace(
        " portfolio-firewall.service",
        ""
      ),
    }
    assert.ok(
      systemdInventoryErrors(wrongOrder).some((error) => /portfolio-firewall\.service/.test(error))
    )
    const directNode = {
      ...files,
      "portfolio-local-retention.service": must(files["portfolio-local-retention.service"]).replace(
        /^ExecStart=.*$/m,
        "ExecStart=/usr/bin/node /opt/portfolio/prune.js"
      ),
    }
    assert.ok(systemdInventoryErrors(directNode).some((error) => /node|one-shot/.test(error)))
    const noFirewallRule = {
      ...files,
      "portfolio-firewall.service": must(files["portfolio-firewall.service"]).replace(
        "nft -f",
        "true"
      ),
    }
    assert.ok(systemdInventoryErrors(noFirewallRule).some((error) => /nftables/.test(error)))
  })
})

describe("systemd review round 1 invariants", () => {
  const files = readUnits()

  it("uses AssertPathExists instead of ConditionPathExists in the firewall unit", () => {
    const firewall = must(files["portfolio-firewall.service"])
    assert.match(firewall, /^AssertPathExists=\/etc\/portfolio\/firewall\/portfolio\.nft$/m)
    assert.doesNotMatch(firewall, /^ConditionPathExists=/m)
    const skipped = {
      ...files,
      "portfolio-firewall.service": firewall.replace(
        /^AssertPathExists=.*$/m,
        "ConditionPathExists=/etc/portfolio/firewall/portfolio.nft"
      ),
    }
    assert.ok(
      systemdInventoryErrors(skipped).some((error) => /ConditionPathExists/.test(error)),
      "the validator must refuse ConditionPathExists in the firewall unit"
    )
  })

  it("keeps the five timers active across stop/start without Requires=portfolio.service", () => {
    for (const timer of [
      "portfolio-backup.timer",
      "portfolio-erasure-export.timer",
      "portfolio-backup-verify.timer",
      "portfolio-local-retention.timer",
      "portfolio-heartbeat.timer",
    ]) {
      const text = must(files[timer])
      assert.doesNotMatch(text, /^Requires=portfolio\.service$/m, timer)
      const reloaded = {
        ...files,
        [timer]: text.replace("[Timer]", "Requires=portfolio.service\n\n[Timer]"),
      }
      assert.ok(
        systemdInventoryErrors(reloaded).some((error) => /Requires/.test(error)),
        `${timer} mutation with Requires must fail`
      )
    }
  })

  it("leaves timers whose CLIs are not shipped yet explicitly disabled", () => {
    for (const timer of ["portfolio-heartbeat.timer"]) {
      const text = must(files[timer])
      assert.doesNotMatch(text, /^WantedBy=timers\.target$/m, `${timer} must not be enabled`)
      assert.doesNotMatch(text, /^\[Install\]$/m, `${timer} must not be installed yet`)
      const enabled = {
        ...files,
        [timer]: `${text}\n[Install]\nWantedBy=timers.target\n`,
      }
      assert.ok(
        systemdInventoryErrors(enabled).some((error) =>
          /disabled|not enabled|timers\.target/.test(error)
        ),
        `${timer} enabled mutation must fail`
      )
      assert.match(text, /P3q|P3s|disabled/i, `${timer} must document why it is disabled`)
    }
    for (const timer of [
      "portfolio-backup.timer",
      "portfolio-erasure-export.timer",
      "portfolio-backup-verify.timer",
      "portfolio-local-retention.timer",
    ]) {
      assert.match(must(files[timer]), /^WantedBy=timers\.target$/m)
    }
    for (const timer of ["portfolio-erasure-export.timer", "portfolio-backup-verify.timer"]) {
      const disabled = {
        ...files,
        [timer]: must(files[timer]).replace(/\n\[Install\]\nWantedBy=timers\.target\n/, "\n"),
      }
      assert.ok(
        systemdInventoryErrors(disabled).some((error) =>
          new RegExp(`${timer.replace(".", "\\.")}`).test(error)
        ),
        `disabling the shipped ${timer} must fail`
      )
    }
  })

  it("does not make the shared Nginx wait for or start the Portfolio stack", () => {
    const dropIn = must(files["nginx.service.d/portfolio.conf"])
    assert.doesNotMatch(dropIn, /^.*portfolio\.service\s*$/m)
    for (const directive of [
      "[Unit]\nAfter=portfolio.service\nDescription=x",
      "[Unit]\nWants=portfolio.service\nDescription=x",
      "[Unit]\nRequires=portfolio.service\nDescription=x",
    ]) {
      const mutated = { ...files, "nginx.service.d/portfolio.conf": directive }
      assert.ok(
        systemdInventoryErrors(mutated).some((error) =>
          /Nginx|nginx|portfolio\.service/.test(error)
        ),
        `mutation ${directive.split("\n")[1]} must fail`
      )
    }
  })
})

describe("systemd review round 2 invariants", () => {
  const files = readUnits()

  it("keeps job units on Requisite=portfolio.service and never starts the stack when it is stopped", () => {
    for (const service of [
      "portfolio-backup.service",
      "portfolio-erasure-export.service",
      "portfolio-backup-verify.service",
      "portfolio-local-retention.service",
      "portfolio-heartbeat.service",
    ]) {
      const text = must(files[service])
      assert.match(text, /^Requisite=portfolio\.service$/m, service)
      assert.doesNotMatch(text, /^(?:Requires|Wants|BindsTo)=.*portfolio\.service/m, service)
      assert.match(text, /^After=.*portfolio\.service/m, service)
      const started = {
        ...files,
        [service]: text.replace(/^Requisite=portfolio\.service$/m, "Requires=portfolio.service"),
      }
      assert.ok(
        systemdInventoryErrors(started).some((error) =>
          /Requires|start the stack|Requisite/.test(error)
        ),
        `${service} mutation from Requisite to Requires must fail`
      )
      const missing = {
        ...files,
        [service]: text.replace(/^Requisite=portfolio\.service\n/m, ""),
      }
      assert.ok(
        systemdInventoryErrors(missing).some((error) => /Requisite|portfolio\.service/.test(error)),
        `${service} without Requisite must fail`
      )
    }
  })

  it("describes the daily backup as an external R2 backup", () => {
    const timerText = must(files["portfolio-backup.timer"])
    const serviceText = must(files["portfolio-backup.service"])
    assert.match(timerText, /Description=.*\bexternal\b.*R2/i)
    assert.match(serviceText, /Description=.*\bexternal\b.*R2/i)
    assert.doesNotMatch(timerText, /Description=.*\blocal\b/i)
    assert.doesNotMatch(serviceText, /Description=.*\blocal\b/i)
    for (const unit of ["portfolio-backup.timer", "portfolio-backup.service"]) {
      const mutated = {
        ...files,
        [unit]: must(files[unit]).replace(
          /^Description=.*$/m,
          "Description=Daily local Portfolio backup at 03:00 UTC"
        ),
      }
      assert.ok(
        systemdInventoryErrors(mutated).some((error) => /external R2 backup|local/i.test(error)),
        `${unit} with a local description must fail`
      )
    }
  })

  it("retries a failed daily backup automatically within the same UTC day", () => {
    const serviceText = must(files["portfolio-backup.service"])
    assert.match(serviceText, /^Restart=on-failure$/m)
    assert.match(serviceText, /^RestartSec=15min$/m)
    const withoutRestart = {
      ...files,
      "portfolio-backup.service": serviceText.replace(/^Restart=on-failure\n/m, ""),
    }
    assert.ok(
      systemdInventoryErrors(withoutRestart).some((error) => /backup.*Restart|retry/i.test(error)),
      "the validator must refuse the daily backup unit without a retry policy"
    )
    const permanentRestart = {
      ...files,
      "portfolio-backup.service": serviceText.replace(/^Restart=on-failure$/m, "Restart=always"),
    }
    assert.ok(
      systemdInventoryErrors(permanentRestart).some((error) =>
        /backup.*Restart=on-failure/i.test(error)
      ),
      "the backup unit must use Restart=on-failure, not a restart loop on success"
    )
  })
})
