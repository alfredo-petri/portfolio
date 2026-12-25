import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, it } from "node:test"

import { productionCompose } from "../../../compose/test/helpers/compose.mts"
import {
  EGRESS_POLICY,
  FIREWALL_SUBNETS,
  cidrContains,
  egressAllowed,
  firewallSourceErrors,
} from "../../validate.mts"

const SOURCE = resolve(import.meta.dirname, "../../portfolio.nft")

describe("host firewall rules and destinations (T02/T07/T44)", () => {
  const source = readFileSync(SOURCE, "utf8")

  it("matches the Compose subnets and passes the static rule contract", () => {
    const compose = productionCompose()
    for (const [name, subnet] of Object.entries(FIREWALL_SUBNETS)) {
      assert.deepEqual(
        (compose.networks?.[name] as { ipam?: { config?: { subnet?: string }[] } } | undefined)
          ?.ipam?.config?.[0]?.subnet,
        subnet,
        `${name} subnet must match the firewall`
      )
    }
    assert.deepEqual(firewallSourceErrors(source), [])
    assert.match(source, /table inet portfolio/)
    assert.match(source, /ip saddr @net_api_pg ip daddr @net_signoz drop/)
  })

  it("allows only the intended destination and port for each egress network", () => {
    // net-egress-api: GitHub OAuth only.
    assert.equal(egressAllowed("net-egress-api", "140.82.113.4", 443), true)
    assert.equal(egressAllowed("net-egress-api", "192.30.255.1", 443), true)
    assert.equal(egressAllowed("net-egress-api", "1.1.1.1", 443), false)
    assert.equal(egressAllowed("net-egress-api", "140.82.113.4", 80), false)
    // net-egress-r2: Cloudflare R2 ranges only.
    assert.equal(egressAllowed("net-egress-r2", "104.18.0.1", 443), true)
    assert.equal(egressAllowed("net-egress-r2", "8.8.8.8", 443), false)
    assert.equal(egressAllowed("net-egress-r2", "104.18.0.1", 22), false)
    // net-egress-heartbeat: configured heartbeat provider only.
    assert.equal(egressAllowed("net-egress-heartbeat", "159.69.66.229", 443), true)
    assert.equal(egressAllowed("net-egress-heartbeat", "1.1.1.1", 443), false)
    // net-egress-alerts: SMTP/relay ports only; other ports and internal networks denied.
    assert.equal(egressAllowed("net-egress-alerts", "203.0.113.25", 587), true)
    assert.equal(egressAllowed("net-egress-alerts", "203.0.113.25", 443), false)
    assert.equal(egressAllowed("net-api-pg", "140.82.113.4", 443), false)
    assert.equal(egressAllowed("net-signoz", "1.1.1.1", 443), false)
  })

  it("uses exact CIDR containment and keeps every egress policy non-empty", () => {
    assert.equal(cidrContains("140.82.112.0/20", "140.82.127.255"), true)
    assert.equal(cidrContains("140.82.112.0/20", "140.82.128.0"), false)
    assert.equal(cidrContains("0.0.0.0/0", "8.8.8.8"), true)
    assert.equal(cidrContains("bad", "8.8.8.8"), false)
    for (const [network, policy] of Object.entries(EGRESS_POLICY)) {
      assert.ok(policy.ports.length > 0, `${network} ports`)
    }
  })

  it("fails closed when a critical rule or destination disappears", () => {
    assert.ok(
      firewallSourceErrors(
        source.replace("ip saddr @net_api_pg ip daddr @net_signoz drop", "counter")
      ).some((error) => /API|net_signoz|missing rule/.test(error))
    )
    assert.ok(
      firewallSourceErrors(source.replace("ip saddr @net_egress_api drop", "counter")).some(
        (error) => /net_egress_api/.test(error)
      )
    )
    assert.ok(
      firewallSourceErrors(source.replace("140.82.112.0/20", "140.82.112.1/32")).some((error) =>
        /140\.82\.112\.0\/20/.test(error)
      )
    )
  })
})

describe("firewall review round 1 invariants (T44)", () => {
  const source = readFileSync(SOURCE, "utf8")

  it("atomically replaces the table and denies container traffic to the host and bridge gateways", () => {
    const directives = source
      .split("\n")
      .map((line) => line.replace(/#.*$/, "").trim())
      .filter((line) => line.length > 0)
    assert.equal(directives[0], "add table inet portfolio")
    assert.equal(directives[1], "delete table inet portfolio")
    assert.match(
      source,
      /chain input \{[\s\S]*?type filter hook input priority 0; policy accept;[\s\S]*?ip saddr @container_networks drop[\s\S]*?\}/
    )
  })

  it("rejects the five reviewed mutations and an absent destination", () => {
    const mutations: Array<[string, string, RegExp]> = [
      [
        "commented egress drop",
        source.replace("ip saddr @net_egress_api drop", "# ip saddr @net_egress_api drop"),
        /net_egress_api|egress|missing rule/i,
      ],
      [
        "commented output drop",
        source.replace(
          'oifname "br-*" ip daddr @container_networks drop',
          '# oifname "br-*" ip daddr @container_networks drop'
        ),
        /output|host/i,
      ],
      [
        "broad accept before drops",
        source.replace(
          "chain forward {\n    type filter hook forward priority 0; policy accept;",
          "chain forward {\n    type filter hook forward priority 0; policy accept;\n    ip saddr @container_networks accept"
        ),
        /unconstrained bail|accept|broad/i,
      ],
      [
        "missing same-subnet accept",
        source.replace("    ip saddr @net_api_pg ip daddr @net_api_pg accept\n", ""),
        /net_api_pg|same-subnet/i,
      ],
      [
        "wrong hook",
        source.replace(
          "chain output {\n    type filter hook output priority 0; policy accept;",
          "chain output {\n    type filter hook input priority 0; policy accept;"
        ),
        /hook|output/i,
      ],
      [
        "commented input drop",
        source.replace(
          "    ip saddr @container_networks drop\n  }\n\n  chain output",
          "    # ip saddr @container_networks drop\n  }\n\n  chain output"
        ),
        /input|host\/gateways/i,
      ],
      [
        "removed destination",
        source.replace("      159.69.66.229/32, ", ""),
        /159\.69\.66\.229\/32|heartbeat/i,
      ],
    ]
    for (const [name, mutated, pattern] of mutations) {
      const errors = firewallSourceErrors(mutated)
      assert.ok(
        errors.some((error) => pattern.test(error)),
        `${name} must fail, got: ${JSON.stringify(errors)}`
      )
    }
  })
})

describe("firewall review round 2 invariants (T44)", () => {
  const source = readFileSync(SOURCE, "utf8")
  const guide = readFileSync(
    resolve(import.meta.dirname, "../../../../aicontext/infraestrutura.md"),
    "utf8"
  )

  const dnsPrerequisiteErrors = (rules: string, documentation: string): string[] => {
    const errors: string[] = []
    if (!/127\.0\.0\.53/.test(rules) || !/T0\/T44/.test(rules)) {
      errors.push(
        "firewall ruleset must document the loopback host resolver prerequisite (T0/T44 127.0.0.53)"
      )
    }
    if (
      !/127\.0\.0\.53/.test(documentation) ||
      !/T0/.test(documentation) ||
      !/T44/.test(documentation)
    ) {
      errors.push("infrastructure guide must document the T0/T44 loopback resolver prerequisite")
    }
    if (!/(resolvedor|resolver)/i.test(documentation) || !/privacidade/i.test(documentation)) {
      errors.push("infrastructure guide must explain the resolver privacy prerequisite")
    }
    return errors
  }

  it("compares the exact input, output and forward rule lists and refuses earlier accepts/returns", () => {
    assert.deepEqual(firewallSourceErrors(source), [])
    const inputAccept = source.replace(
      "    ip saddr @container_networks drop\n  }\n\n  chain output",
      "    ip saddr @container_networks accept\n    ip saddr @container_networks drop\n  }\n\n  chain output"
    )
    assert.notEqual(inputAccept, source)
    assert.ok(
      firewallSourceErrors(inputAccept).some((error) =>
        /input.*(rule|accept|unexpected)/i.test(error)
      ),
      "an accept before the input drop must be refused"
    )
    const outputAccept = source.replace(
      '    oifname "br-*" ip daddr @container_networks drop',
      '    oifname "br-*" ip daddr @container_networks accept\n    oifname "br-*" ip daddr @container_networks drop'
    )
    assert.notEqual(outputAccept, source)
    assert.ok(
      firewallSourceErrors(outputAccept).some((error) =>
        /output.*(rule|accept|unexpected)/i.test(error)
      ),
      "an accept before the output drop must be refused"
    )
    const forwardReturn = source.replace(
      "    ct state established,related accept\n",
      "    ct state established,related accept\n    return\n"
    )
    assert.notEqual(forwardReturn, source)
    assert.ok(
      firewallSourceErrors(forwardReturn).some((error) =>
        /forward.*(rule|return|unexpected)/i.test(error)
      ),
      "a return in the forward chain must be refused"
    )
  })

  it("verifies Debian snapshot package signatures with the base keyring", () => {
    const dockerfile = readFileSync(
      resolve(import.meta.dirname, "../../../compose/test/fixtures/nft/Dockerfile"),
      "utf8"
    )
    assert.doesNotMatch(dockerfile, /trusted=yes/)
    assert.match(
      dockerfile,
      /deb \[signed-by=\/usr\/share\/keyrings\/debian-archive-keyring\.gpg\] http:\/\/snapshot\.debian\.org\/archive\/debian\/20250101T000000Z bookworm main/
    )
    assert.match(
      dockerfile,
      /deb \[signed-by=\/usr\/share\/keyrings\/debian-archive-keyring\.gpg\] http:\/\/snapshot\.debian\.org\/archive\/debian-security\/20250101T000000Z bookworm-security main/
    )
    assert.match(dockerfile, /Acquire::Check-Valid-Until=false/)
  })

  it("documents the loopback DNS resolver prerequisite for T0/T44", () => {
    assert.deepEqual(dnsPrerequisiteErrors(source, guide), [])
    assert.ok(
      dnsPrerequisiteErrors(source.replaceAll("127.0.0.53", "127.0.0.1"), guide).some((error) =>
        /resolver prerequisite/.test(error)
      )
    )
    assert.ok(
      dnsPrerequisiteErrors(source, guide.replace("127.0.0.53", "127.0.0.1")).some((error) =>
        /resolver prerequisite/.test(error)
      )
    )
    assert.ok(
      dnsPrerequisiteErrors(source, guide.replace(/privacidade/gi, "operacao")).some((error) =>
        /privacy prerequisite/.test(error)
      )
    )
  })
})
