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
