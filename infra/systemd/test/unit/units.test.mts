import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import { describe, it } from "node:test"

import { productionCompose, productionSource } from "../../../compose/test/helpers/compose.mts"
import { FOREIGN, install, start } from "../../../compose/test/helpers/product.mts"
import {
  PRODUCT_SERVICES,
  REQUIRED_UNITS,
  systemdInventoryErrors,
  TELEMETRY_SERVICES,
} from "../../validate.mts"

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
      /ExecStart=.*release-images\.sh up \/usr\/bin\/docker --context \$\{PORTFOLIO_DOCKER_CONTEXT\} compose .* -- postgres/
    )
    assert.doesNotMatch(must(files["nginx.service.d/portfolio.conf"]), /portfolio\.service/)
    assert.match(must(files["portfolio-firewall.service"]), /DefaultDependencies=no/)
    assert.match(
      must(files["portfolio-firewall.service"]),
      /Before=network-pre\.target docker\.service portfolio\.service nginx\.service/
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

  it("enables all five timers once their CLIs ship and rejects a disabled timer", () => {
    for (const timer of [
      "portfolio-backup.timer",
      "portfolio-erasure-export.timer",
      "portfolio-backup-verify.timer",
      "portfolio-local-retention.timer",
      "portfolio-heartbeat.timer",
    ]) {
      assert.match(must(files[timer]), /^WantedBy=timers\.target$/m)
    }
    for (const timer of [
      "portfolio-erasure-export.timer",
      "portfolio-backup-verify.timer",
      "portfolio-heartbeat.timer",
    ]) {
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
describe("systemd review round 3 invariants (P3s)", () => {
  const files = readUnits()

  it("keeps the firewall unit active after loading so ExecStop does not remove the table", () => {
    const firewall = must(files["portfolio-firewall.service"])
    assert.match(firewall, /^RemainAfterExit=yes$/m)
    const mutated = {
      ...files,
      "portfolio-firewall.service": firewall.replace(/^RemainAfterExit=yes\n/m, ""),
    }
    assert.ok(
      systemdInventoryErrors(mutated).some((error) => /RemainAfterExit/.test(error)),
      "removing RemainAfterExit=yes from the firewall unit must fail validation"
    )
  })

  it("gates the containers instead of Docker when the firewall does not load", () => {
    const firewall = must(files["portfolio-firewall.service"])
    assert.deepEqual(
      Object.keys(files).filter((name) => name.startsWith("docker.service")),
      [],
      "a broken ruleset must not stop the containers of other projects"
    )
    assert.match(firewall, /^Before=.*docker\.service/m)
    for (const [mutation, pattern] of [
      [firewall.replace(/^RuntimeDirectory=.*\n/m, ""), /container gate/],
      [firewall.replace(/^ExecStartPost=.*\n/m, ""), /container gate/],
      [firewall.replace(/^ExecReload=.*\n/m, ""), /reload/],
      [firewall.replace(" docker.service", ""), /before docker\.service/],
      [firewall.replace(" systemd-tmpfiles-setup.service", ""), /after systemd-tmpfiles-setup/],
    ] as const) {
      assert.notEqual(mutation, firewall)
      const errors = systemdInventoryErrors({ ...files, "portfolio-firewall.service": mutation })
      assert.ok(
        errors.some((error) => pattern.test(error)),
        JSON.stringify(errors)
      )
    }
    const dropIn = {
      ...files,
      "docker.service.d/portfolio.conf": "[Unit]\nRequires=portfolio-firewall.service\n",
    }
    assert.ok(systemdInventoryErrors(dropIn).some((error) => /docker\.service/.test(error)))
  })

  it("orders local retention after the daily backup and retries it after a lock collision", () => {
    const serviceText = must(files["portfolio-local-retention.service"])
    assert.match(serviceText, /^After=.*portfolio-backup\.service/m)
    assert.match(serviceText, /^Restart=on-failure$/m)
    assert.match(serviceText, /^RestartSec=\d+min$/m)
    const unordered = {
      ...files,
      "portfolio-local-retention.service": serviceText.replace(
        /^After=.*portfolio-backup\.service.*$/m,
        "After=network-online.target portfolio.service"
      ),
    }
    assert.ok(
      systemdInventoryErrors(unordered).some((error) =>
        /local-retention.*after.*backup|backup.*order/i.test(error)
      ),
      "local retention without ordering after backup must fail validation"
    )
    const withoutRetry = {
      ...files,
      "portfolio-local-retention.service": serviceText
        .replace(/^Restart=on-failure\n/m, "")
        .replace(/^RestartSec=.*\n/m, ""),
    }
    assert.ok(
      systemdInventoryErrors(withoutRetry).some((error) =>
        /local-retention.*Restart|retry/i.test(error)
      ),
      "local retention without retry policy must fail validation"
    )
  })
})
describe("systemd alerting, telemetry and heartbeat (P3s)", () => {
  const files = readUnits()
  const refused = (name: string, change: (text: string) => string, pattern: RegExp): void => {
    const original = must(files[name])
    const mutated = change(original)
    assert.notEqual(mutated, original, `${name} mutation must change the unit`)
    const errors = systemdInventoryErrors({ ...files, [name]: mutated })
    assert.ok(
      errors.some((error) => pattern.test(error)),
      `${name}: ${JSON.stringify(errors)}`
    )
  }

  it("starts every Compose service in one unit, with the telemetry apart from the product", () => {
    const { services } = productionCompose()
    const longRunning = Object.keys(services).filter((name) => !services[name]?.profiles)
    assert.deepEqual(
      [...PRODUCT_SERVICES, ...TELEMETRY_SERVICES, "signoz-ui-forwarder"].sort(),
      longRunning.sort()
    )
    refused(
      "portfolio.service",
      (text) => text.replaceAll(" -- postgres", " -- signoz-ui postgres"),
      /start only what release-images\.sh checked/
    )
    refused(
      "portfolio.service",
      (text) => text.replace(/^After=/m, "After=portfolio-telemetry.service "),
      /must not depend on the telemetry/
    )
    refused(
      "portfolio-telemetry.service",
      (text) => text.replace("TimeoutStartSec=600", "TimeoutStartSec=300"),
      /migrator limit/
    )
  })

  it("checks the database volume before every start and reload of the product", async (t) => {
    // Both checks are inside release-images.sh, so no command may start the product without it or go on
    // after its refusal.
    for (const key of ["ExecStart", "ExecReload"]) {
      const problem = new RegExp(`${key} must start only what release-images\\.sh checked`)
      const change = (from: string | RegExp, to: string) => (text: string) =>
        text.replace(new RegExp(`^${key}=.*\\n`, "m"), (found) => found.replace(from, to))
      refused("portfolio.service", change(/^.*\n/, ""), problem)
      refused("portfolio.service", change("=/bin/sh", "=-/bin/sh"), problem)
      refused(
        "portfolio.service",
        change(/\/bin\/sh \S*release-images\.sh up (.*) -- (.*)/, "$1 up -d --wait $2"),
        problem
      )
    }
    // What the commands of the unit do, in order, for each state of the volume.
    const host = install(t)
    const steps = (calls: string) =>
      calls.split("\n").flatMap((line) => {
        const step = / (volume ls|ps --all|run --rm|up -d|stop) /.exec(line)?.[1]
        return step ? [step] : []
      })
    for (const key of ["start", "reload"] as const) {
      const good = await start(host, key)
      assert.equal(good.status, 0, good.stderr)
      assert.deepEqual(steps(good.calls), [
        ...["volume ls", "ps --all", "run --rm"],
        "up -d",
        // The health of the product, all its containers, and the ones on the volume.
        ...["ps --all", "ps --all", "ps --all"],
      ])
      const missing = await start(host, key, { volumes: ["portfolio-other"] })
      assert.match(missing.stderr, /portfolio_postgres-data does not exist/)
      assert.deepEqual([missing.status, steps(missing.calls)], [1, ["volume ls"]])
      const busy = await start(host, key, { foreign: "before" })
      assert.match(
        busy.stderr,
        new RegExp(`is also used by a container to remove first: ${FOREIGN}\\n$`)
      )
      assert.deepEqual([busy.status, steps(busy.calls)], [1, ["volume ls", "ps --all"]])
      const late = await start(host, key, { foreign: "after" })
      assert.match(
        late.stderr,
        new RegExp(`unexpected container\\(s\\) mount .* were stopped: ${FOREIGN}\\n`)
      )
      assert.equal(late.status, 1)
      assert.deepEqual(steps(late.calls).slice(-5), [
        ...["up -d", "ps --all", "ps --all", "ps --all"],
        "stop",
      ])
    }
  })

  it("starts and reloads the product only by what release-images.sh checked (CA-40, T41)", () => {
    const stack = must(files["portfolio.service"])
    const line = (key: string) => new RegExp(`^${key}=(.*)$`, "m").exec(stack)?.[1]
    assert.equal(line("ExecStart"), line("ExecReload"))
    for (const key of ["ExecStart", "ExecReload"]) {
      const problem = new RegExp(`${key} must start only what release-images\\.sh checked`)
      const change = (from: string | RegExp, to: string) => (text: string) =>
        text.replace(new RegExp(`^${key}=.*\\n`, "m"), (found) => found.replace(from, to))
      for (const [from, to] of [
        [/^.*\n/, ""],
        ["=/bin/sh", "=-/bin/sh"],
        ["release-images.sh up", "release-images.sh check"],
        [/release-images\.sh up (.*) -- (.*)/, "$1 up -d --wait $2"],
        ["${PORTFOLIO_DOCKER_CONTEXT}", "default"],
        ["compose.production.yml", "other.yml"],
        [" worker", ""],
        [" rum-b", " rum-b signoz-ui"],
        [/^(.*)\n/, "$1\n$1\n"],
      ] as const) {
        refused("portfolio.service", change(from, to), problem)
      }
    }
    // A check in a command of its own reads the configuration again.
    for (const key of ["ExecStartPre", "ExecStartPost", "ExecCondition"]) {
      refused(
        "portfolio.service",
        (text) => text.replace("ExecStart=", `${key}=/bin/true\nExecStart=`),
        new RegExp(`must not have a second reading in ${key}`)
      )
    }
  })

  it("gives a start its whole time, the disk of its record, and no second try by itself (B2)", () => {
    const unit = "portfolio.service"
    const set = (key: string, value: string) => (text: string) =>
      text.replace(new RegExp(`^${key}=.*$`, "m"), `${key}=${value}`)
    const add = (line: string) => (text: string) =>
      text.replace("[Service]\n", `[Service]\n${line}\n`)
    for (const [key, right] of [
      ["TimeoutStartSec", "300"],
      ["TimeoutStopSec", "90"],
    ] as const) {
      const problem = new RegExp(`must keep ${key}=${right}`)
      for (const value of ["", "60", "299", "301", "infinity", "5min"]) {
        refused(unit, set(key, value), problem)
      }
      refused(unit, (text) => text.replace(new RegExp(`^${key}=.*\\n`, "m"), ""), problem)
      // systemd takes the last one.
      refused(unit, (text) => text.replace(/^TimeoutStopSec=.*$/m, `$&\n${key}=600`), problem)
    }
    // Each one would end the guard before its time, leave its clients, or start again by itself.
    for (const line of [
      ...[
        "TimeoutSec=600",
        "RuntimeMaxSec=60",
        "TimeoutAbortSec=5",
        "TimeoutStartFailureMode=kill",
      ],
      ...["KillMode=process", "KillSignal=SIGKILL", "SendSIGKILL=no", "Restart=on-failure"],
      ...["SuccessExitStatus=76", "SuccessExitStatus=75", "RestartForceExitStatus=1"],
    ]) {
      const key = line.slice(0, line.indexOf("="))
      refused(unit, add(line), new RegExp(`must not set ${key}:`))
    }
    const mounts = /must need the mount of \/var\/lib\/portfolio\/start-guard/
    refused(unit, (text) => text.replace(" /var/lib/portfolio/start-guard", ""), mounts)
    refused(
      unit,
      (text) => text.replace("/portfolio/start-guard", "/portfolio/start-guardian"),
      mounts
    )
    refused(unit, (text) => text.replace(/^RequiresMountsFor=/m, "WantsMountsFor="), mounts)
  })

  it("stops the stack without the guard, also while a start waits for the operator (B2)", () => {
    const problem = /must stop the stack without the guard/
    const command = "/opt/portfolio/infra/compose/release-images.sh up "
    refused(
      "portfolio.service",
      (text) => text.replace(/^ExecStop=/m, `$&/bin/sh ${command}`),
      problem
    )
    refused(
      "portfolio.service",
      (text) => text.replace(/^ExecStop=.*$/m, "$&\nExecStopPost=/usr/bin/python3 start-guard.py"),
      problem
    )
  })

  it("restarts the UI forwarder with the telemetry", () => {
    const forwarder = "portfolio-signoz-ui-forwarder.service"
    refused(
      forwarder,
      (text) => text.replace(/^PartOf=.*\n/m, ""),
      /forwarder must stop and restart/
    )
    refused(
      "portfolio-telemetry.service",
      (text) => text.replace(/^Wants=portfolio-signoz.*\n/m, ""),
      /start the SigNoz UI forwarder again/
    )
    refused(
      "portfolio-telemetry.service",
      (text) => text.replace(" stop signoz-alert-rules", " stop signoz-ui-forwarder"),
      /leave the forwarder/
    )
  })

  it("gives the observation and the delivery only what each one reads", () => {
    refused(
      "portfolio-alerting.service",
      (text) =>
        text.replace("[Service]\n", "[Service]\nEnvironmentFile=-/etc/portfolio/portfolio.env\n"),
      /only alerts\.env/
    )
    refused(
      "portfolio-alerting.service",
      (text) => text.replace("-+/usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin ", "-+"),
      /without the SMTP credentials/
    )
  })

  it("evaluates the alerts every minute without root, Docker or the stack", () => {
    refused("portfolio-alerting.service", (text) => text.replace("DynamicUser=yes\n", ""), /root/)
    refused(
      "portfolio-alerting.service",
      (text) => text.replace("[Unit]\n", "[Unit]\nRequires=docker.service\n"),
      /without Docker/
    )
    refused(
      "portfolio-alerting.service",
      (text) => text.replace(/^ExecStart=.*$/m, "ExecStart=/bin/true"),
      /evaluator/
    )
    refused(
      "portfolio-alerting.service",
      (text) => text.replace(/^ExecStartPost=.*\n/m, ""),
      /heartbeat/
    )
    refused(
      "portfolio-alerting.service",
      (text) => text.replace("TimeoutStartSec=600", "TimeoutStartSec=60"),
      /SMTP/
    )
    refused(
      "portfolio-alerting.timer",
      (text) => text.replace("WantedBy=timers.target", ""),
      /enabled at boot/
    )
  })

  it("records the job outcomes and leaves one alert per failure window to the evaluator", () => {
    for (const job of ["backup", "backup-verify", "erasure-export"]) {
      refused(
        `portfolio-${job}.service`,
        (text) => text.replace(/^ExecStart=.* -- /m, "ExecStart="),
        /record its outcome/
      )
      refused(
        `portfolio-${job}.service`,
        (text) => text.replace("[Unit]\n", "[Unit]\nOnFailure=portfolio-alert@x.service\n"),
        /OnFailure/
      )
    }
  })

  it("passes systemd-analyze verify on copies of the units", () => {
    const directory = mkdtempSync(join(tmpdir(), "portfolio-units-"))
    try {
      const paths = Object.entries(files)
        .filter(([name]) => !name.includes("/"))
        .map(([name, text]) => {
          const path = join(directory, name)
          // The programs of the host may be absent here; their paths are checked above.
          writeFileSync(path, text.replace(/^(Exec\w+=[-+]*)\/\S+/gm, "$1/bin/true"))
          return path
        })
      const result = spawnSync(
        "systemd-analyze",
        ["verify", "--recursive-errors=no", "--man=no", ...paths],
        { encoding: "utf8" }
      )
      assert.equal(result.status, 0, result.stderr)
      const own = result.stderr.split("\n").filter((line) => line.includes(directory))
      assert.deepEqual(own, [])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("loads signoz.env for Compose interpolation and enables the heartbeat timer now that its CLI ships", () => {
    for (const name of Object.keys(files)) {
      const text = must(files[name])
      if (!text.includes("/usr/bin/docker")) continue
      assert.match(text, /EnvironmentFile=-\/etc\/portfolio\/signoz\.env/, name)
    }
    const timer = must(files["portfolio-heartbeat.timer"])
    assert.match(timer, /^WantedBy=timers\.target$/m)
    assert.match(files["portfolio-heartbeat.service"] ?? "", /--no-deps heartbeat$/m)
  })
})
