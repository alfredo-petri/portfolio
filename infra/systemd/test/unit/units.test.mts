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
    assert.match(must(files["nginx.service.d/portfolio.conf"]), /After=portfolio\.service/)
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
