import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import { describe, it } from "node:test"

import { productionCompose, productionSource } from "../../../compose/test/helpers/compose.mts"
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
      /ExecStart=.*docker --context \$\{PORTFOLIO_DOCKER_CONTEXT\} compose .* up -d --pull never --remove-orphans --wait postgres/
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
      (text) => text.replaceAll(" --wait postgres", " --wait signoz-ui postgres"),
      /exactly the product services/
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

  it("checks the database volume before every start and reload of the product", () => {
    refused(
      "portfolio.service",
      (text) => text.replace(/^ExecStartPre=.*postgres-volume.*\n/m, ""),
      /ExecStart must check the PostgreSQL volume before the stack/
    )
    refused(
      "portfolio.service",
      (text) => text.replace(/^ExecStartPost=.*\n/m, ""),
      /ExecStart must check the PostgreSQL volume again after/
    )
    refused(
      "portfolio.service",
      (text) => text.replace(/^ExecReload=.*postgres-volume.*\n/m, ""),
      /ExecReload must check the PostgreSQL volume before the stack/
    )
    refused(
      "portfolio.service",
      (text) => text.replace(/^ExecStartPre=(.*postgres-volume)/m, "ExecStartPre=-$1"),
      /ExecStart must check the PostgreSQL volume before the stack/
    )
    refused(
      "portfolio.service",
      (text) => text.replace("postgres-volume.sh reload ", ""),
      /ExecReload must check the PostgreSQL volume before the stack/
    )
    refused(
      "portfolio.service",
      (text) => text.replace("postgres-volume.sh after", "postgres-volume.sh"),
      /ExecStart must check the PostgreSQL volume again after/
    )
  })

  it("checks the images before the volume and the stack, on the command of the unit, and never downloads (CA-40)", () => {
    const lines = must(files["portfolio.service"]).split("\n")
    const commands = (key: string) =>
      lines.flatMap((line) => (line.startsWith(`${key}=`) ? [line.slice(key.length + 1)] : []))
    const [images = "", volume] = commands("ExecStartPre")
    assert.match(images, /^\/bin\/sh \/opt\/portfolio\/infra\/compose\/release-images\.sh /)
    assert.match(volume ?? "", /postgres-volume\.sh$/)
    assert.equal(commands("ExecReload")[0], images)
    const [start = ""] = commands("ExecStart")
    assert.equal(
      images
        .replace(/^\/bin\/sh \S+ /, "")
        .replace(" -- ", " up -d --pull never --remove-orphans --wait "),
      start,
      "the same context, files and services as the start"
    )

    const problem = /must check the images of the product first, on its own Compose command/
    const image = /^(ExecStartPre|ExecReload)=.*release-images\.sh.*\n/m
    for (const key of ["ExecStartPre", "ExecReload"]) {
      const line = new RegExp(`^${key}=(.*release-images\\.sh .*)\\n`, "m")
      const change = (from: string | RegExp, to: string) => (text: string) =>
        text.replace(line, (found) => found.replace(from, to))
      for (const [from, to] of [
        [/^.*\n/, ""],
        ["=/bin/sh", "=-/bin/sh"],
        ["${PORTFOLIO_DOCKER_CONTEXT}", "default"],
        ["compose.production.yml", "other.yml"],
        [" worker", ""],
        [" rum-b", " rum-b signoz-ui"],
      ] as const) {
        refused("portfolio.service", change(from, to), problem)
      }
      // After the volume check, or after the reload, it would be late.
      refused(
        "portfolio.service",
        (text) => {
          const [found = ""] = line.exec(text) ?? []
          const rest = text.replace(found, "")
          return rest.replace(new RegExp(`^${key}=.*\\n`, "m"), (next) => next + found)
        },
        problem
      )
    }
    assert.match(must(files["portfolio.service"]), image)
    for (const key of ["ExecStart", "ExecReload"]) {
      for (const pull of ["", " --pull missing", " --pull always"]) {
        refused(
          "portfolio.service",
          (text) =>
            text.replace(new RegExp(`^${key}=.* up .*$`, "m"), (line) =>
              line.replace(" --pull never", pull)
            ),
          new RegExp(`${key} must not download images`)
        )
      }
    }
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
