// Firewall policy and static validation (Spec 004, 3.1 and T02/T07/T44). The nftables ruleset is
// loaded by portfolio-firewall.service before the stack; these helpers keep the allowed/denied
// destinations explicit so unit tests and the T44 heavy drill agree on the same policy.

export const FIREWALL_SUBNETS: Record<string, string> = {
  "net-api-pg": "172.30.1.0/24",
  "net-worker-pg": "172.30.2.0/24",
  "net-migration-pg": "172.30.3.0/24",
  "net-gateway-collector": "172.30.4.0/24",
  "net-signoz": "172.30.5.0/24",
  "net-egress-api": "172.30.11.0/24",
  "net-egress-alerts": "172.30.12.0/24",
  "net-egress-r2": "172.30.13.0/24",
  "net-egress-heartbeat": "172.30.14.0/24",
}

export const GITHUB_OAUTH_CIDRS = [
  "192.30.252.0/22",
  "185.199.108.0/22",
  "140.82.112.0/20",
  "143.55.64.0/20",
  "20.205.243.160/32",
  "20.205.243.166/32",
  "20.205.243.168/32",
  "20.87.245.0/31",
  "20.87.245.4/31",
  "20.87.245.6/32",
  "20.87.245.8/31",
  "4.237.22.32/29",
  "4.228.31.144/29",
  "20.207.73.80/30",
  "20.207.73.84/31",
  "20.27.177.112/29",
  "20.200.245.240/29",
  "20.175.192.144/30",
  "20.233.83.144/30",
  "20.29.134.16/29",
  "20.199.39.224/29",
  "20.217.135.0/30",
  "4.225.11.192/29",
  "20.250.119.64/29",
  "4.208.26.192/29",
  "20.26.156.208/29",
  "172.182.252.128/29",
  "4.249.131.160/29",
  "48.202.248.32/29",
  "48.204.201.0/29",
] as const

export const CLOUDFLARE_R2_CIDRS = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
] as const

export const HEARTBEAT_PROVIDER_CIDRS = [
  "159.69.66.229/32",
  "176.9.71.146/32",
  "178.63.26.145/32",
  "188.40.122.95/32",
] as const

export const EGRESS_NETWORKS: Record<string, string> = {
  "net-egress-api": "github-oauth",
  "net-egress-alerts": "smtp-relay",
  "net-egress-r2": "cloudflare-r2",
  "net-egress-heartbeat": "heartbeat",
}

export const SMTP_PORTS = [25, 465, 587] as const

type EgressPolicy = {
  ports: readonly number[]
  cidrs?: readonly string[]
}

export const EGRESS_POLICY: Record<string, EgressPolicy> = {
  "net-egress-api": { ports: [443], cidrs: GITHUB_OAUTH_CIDRS },
  "net-egress-alerts": { ports: SMTP_PORTS },
  "net-egress-r2": { ports: [443], cidrs: CLOUDFLARE_R2_CIDRS },
  "net-egress-heartbeat": { ports: [443], cidrs: HEARTBEAT_PROVIDER_CIDRS },
}

const ipv4ToNumber = (address: string): number | undefined => {
  const parts = address.split(".")
  if (parts.length !== 4) return undefined
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined
    const number = Number(part)
    if (number > 255) return undefined
    value = value * 256 + number
  }
  return value
}

export const cidrContains = (cidr: string, address: string): boolean => {
  const [network, prefixText] = cidr.split("/")
  const prefix = Number(prefixText)
  const base = network === undefined ? undefined : ipv4ToNumber(network)
  const candidate = ipv4ToNumber(address)
  if (base === undefined || candidate === undefined || !Number.isInteger(prefix)) return false
  if (prefix < 0 || prefix > 32) return false
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  return (base & mask) === (candidate & mask)
}

// Pure policy evaluation mirroring the nftables forward chain: allowed only on the network's own
// destination set (except SMTP, which is restricted by its service ports for a configurable relay)
// and port. Cross-network traffic is denied separately.
export const egressAllowed = (network: string, destination: string, port: number): boolean => {
  const policy = EGRESS_POLICY[network]
  if (!policy) return false
  if (!policy.ports.includes(port)) return false
  if (!policy.cidrs) return true
  return policy.cidrs.some((cidr) => cidrContains(cidr, destination))
}

const stripComments = (source: string): string =>
  source
    .split("\n")
    .map((line) => line.replace(/#.*$/, ""))
    .join("\n")

type Block = { name: string; body: string }

const blocksOf = (source: string, kind: "set" | "chain"): Block[] => {
  const pattern = new RegExp(`^\\s*${kind}\\s+([a-z0-9_]+)\\s*\\{`, "gm")
  const result: Block[] = []
  for (let match = pattern.exec(source); match !== null; match = pattern.exec(source)) {
    const open = source.indexOf("{", match.index)
    let depth = 0
    let index = open
    for (; index < source.length; index++) {
      if (source[index] === "{") depth++
      else if (source[index] === "}") {
        depth--
        if (depth === 0) break
      }
    }
    if (depth !== 0) throw new Error(`unterminated ${kind} ${match[1]}`)
    result.push({ name: match[1] ?? "", body: source.slice(open + 1, index) })
    pattern.lastIndex = index + 1
  }
  return result
}

const elementsOf = (body: string): string[] => {
  const match = /elements\s*=\s*\{([\s\S]*?)\}/.exec(body)
  if (!match) return []
  return (match[1] ?? "")
    .split(/[,\n]/)
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
}

const normalized = (value: string): string => value.replace(/\s+/g, " ").trim()

const SAME_SUBNET_SETS = [
  "net_api_pg",
  "net_worker_pg",
  "net_migration_pg",
  "net_gateway_collector",
  "net_signoz",
  "net_egress_api",
  "net_egress_alerts",
  "net_egress_r2",
  "net_egress_heartbeat",
] as const

const EGRESS_RULES: Array<{
  set: string
  allow: string
  drop: string
}> = [
  {
    set: "net_egress_api",
    allow: "ip saddr @net_egress_api ip daddr @github_oauth tcp dport 443 accept",
    drop: "ip saddr @net_egress_api drop",
  },
  {
    set: "net_egress_alerts",
    allow: "ip saddr @net_egress_alerts tcp dport { 25, 465, 587 } accept",
    drop: "ip saddr @net_egress_alerts drop",
  },
  {
    set: "net_egress_r2",
    allow: "ip saddr @net_egress_r2 ip daddr @cloudflare_r2 tcp dport 443 accept",
    drop: "ip saddr @net_egress_r2 drop",
  },
  {
    set: "net_egress_heartbeat",
    allow: "ip saddr @net_egress_heartbeat ip daddr @heartbeat_providers tcp dport 443 accept",
    drop: "ip saddr @net_egress_heartbeat drop",
  },
]

const EXPECTED_SETS = (): Record<string, readonly string[]> => {
  const entries = Object.entries(FIREWALL_SUBNETS)
  const setOf = (name: string): string[] => {
    const subnet = FIREWALL_SUBNETS[name]
    if (!subnet) throw new Error(`missing subnet ${name}`)
    return [subnet]
  }
  return {
    container_networks: entries.map(([, subnet]) => subnet),
    internal_networks: Object.entries(FIREWALL_SUBNETS)
      .filter(([name]) => name in INTERNAL_NETWORKS_FOR_SETS)
      .map(([, subnet]) => subnet),
    net_api_pg: setOf("net-api-pg"),
    net_worker_pg: setOf("net-worker-pg"),
    net_migration_pg: setOf("net-migration-pg"),
    net_gateway_collector: setOf("net-gateway-collector"),
    net_signoz: setOf("net-signoz"),
    net_egress_api: setOf("net-egress-api"),
    net_egress_alerts: setOf("net-egress-alerts"),
    net_egress_r2: setOf("net-egress-r2"),
    net_egress_heartbeat: setOf("net-egress-heartbeat"),
    github_oauth: GITHUB_OAUTH_CIDRS,
    cloudflare_r2: CLOUDFLARE_R2_CIDRS,
    heartbeat_providers: HEARTBEAT_PROVIDER_CIDRS,
  }
}

const INTERNAL_NETWORKS_FOR_SETS: Record<string, true> = {
  "net-api-pg": true,
  "net-worker-pg": true,
  "net-migration-pg": true,
  "net-gateway-collector": true,
  "net-signoz": true,
}

const same = (left: readonly string[], right: readonly string[]): boolean => {
  const sort = (values: readonly string[]): string[] => [...values].sort()
  return JSON.stringify(sort(left)) === JSON.stringify(sort(right))
}

const expectedForwardRules = (): string[] => [
  "ct state established,related accept",
  ...SAME_SUBNET_SETS.map((name) => `ip saddr @${name} ip daddr @${name} accept`),
  "ip saddr @net_api_pg ip daddr @net_signoz drop",
  "ip saddr @container_networks ip daddr @container_networks drop",
  ...EGRESS_RULES.flatMap(({ allow, drop }) => [allow, drop]),
  "ip saddr @internal_networks drop",
]

const exactRuleListErrors = (
  chain: string,
  rules: readonly string[],
  expected: readonly string[],
  errors: string[]
): void => {
  const missing = expected.filter((rule) => !rules.includes(rule))
  const unexpected = rules.filter((rule) => !expected.includes(rule))
  const orderDiverges = rules.some((rule, index) => rule !== expected[index])
  if (
    missing.length > 0 ||
    unexpected.length > 0 ||
    orderDiverges ||
    rules.length !== expected.length
  ) {
    errors.push(
      `${chain} chain must match the exact approved rule list and order (missing rule: ${missing.join("; ") || "none"}; unexpected rule: ${unexpected.join("; ") || "none"})`
    )
  }
}

export const firewallSourceErrors = (source: string): string[] => {
  const errors: string[] = []
  const clean = stripComments(source)
  const directives = clean
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (directives[0] !== "add table inet portfolio") {
    errors.push("ruleset must start with add table inet portfolio for atomic replacement")
  }
  if (directives[1] !== "delete table inet portfolio") {
    errors.push("ruleset must delete the previous inet portfolio table before redefining it")
  }
  if (!/^\s*table inet portfolio \{/m.test(clean)) {
    errors.push("missing table inet portfolio declaration")
  }

  const sets = blocksOf(clean, "set")
  const setByName = new Map(sets.map((block) => [block.name, block]))
  for (const [name, expected] of Object.entries(EXPECTED_SETS())) {
    const block = setByName.get(name)
    if (!block) {
      errors.push(`missing set ${name}`)
      continue
    }
    const actual = elementsOf(block.body)
    if (new Set(actual).size !== actual.length) errors.push(`set ${name} has duplicate elements`)
    if (!same(actual, expected)) {
      const missing = expected.filter((value) => !actual.includes(value))
      const extra = actual.filter((value) => !expected.includes(value))
      errors.push(
        `set ${name} does not match the approved destinations (missing: ${missing.join(", ") || "none"}; unexpected: ${extra.join(", ") || "none"})`
      )
    }
  }
  for (const [name, subnet] of Object.entries(FIREWALL_SUBNETS)) {
    if (!clean.includes(subnet)) errors.push(`missing subnet ${subnet} for ${name}`)
  }

  const chains = Object.fromEntries(
    blocksOf(clean, "chain").map((block) => [block.name, block.body])
  )
  const expectedHooks: Record<string, string> = {
    input: "input",
    output: "output",
    forward: "forward",
  }
  for (const [name, hook] of Object.entries(expectedHooks)) {
    const body = chains[name]
    if (body === undefined) {
      errors.push(`missing chain ${name}`)
      continue
    }
    const header = body
      .split("\n")
      .map((line) => normalized(line))
      .filter((line) => line.length > 0)[0]
    if (header !== `type filter hook ${hook} priority 0; policy accept;`) {
      errors.push(`${name} chain must use hook ${hook} priority 0 policy accept`)
    }
  }
  for (const name of Object.keys(chains)) {
    if (!(name in expectedHooks)) errors.push(`unexpected chain ${name}`)
  }

  const output = chains["output"]
  if (output !== undefined) {
    const rules = output
      .split("\n")
      .map((line) => normalized(line))
      .filter((line) => line.length > 0 && !line.startsWith("type "))
    if (!rules.includes('oifname "br-*" ip daddr @container_networks drop')) {
      errors.push("output chain must block host access to every container network")
    }
    exactRuleListErrors(
      "output",
      rules,
      ['oifname "br-*" ip daddr @container_networks drop'],
      errors
    )
  }

  const input = chains["input"]
  if (input !== undefined) {
    const rules = input
      .split("\n")
      .map((line) => normalized(line))
      .filter((line) => line.length > 0 && !line.startsWith("type "))
    if (!rules.includes("ip saddr @container_networks drop")) {
      errors.push("input chain must drop traffic from container networks to the host/gateways")
    }
    exactRuleListErrors("input", rules, ["ip saddr @container_networks drop"], errors)
  }

  const forward = chains["forward"]
  if (forward !== undefined) {
    const rules = forward
      .split("\n")
      .map((line) => normalized(line))
      .filter((line) => line.length > 0 && !line.startsWith("type "))
    if (new Set(rules).size !== rules.length) errors.push("forward chain contains duplicate rules")
    const indexOf = (rule: string): number => rules.indexOf(rule)
    const allowList = new Set<string>([
      "ct state established,related accept",
      ...SAME_SUBNET_SETS.map((name) => `ip saddr @${name} ip daddr @${name} accept`),
      ...EGRESS_RULES.map((rule) => rule.allow),
    ])
    for (const rule of rules) {
      if (rule.endsWith(" accept") && !allowList.has(rule)) {
        errors.push(`forward chain has an unconstrained/broad accept rule: ${rule}`)
      }
    }
    if (rules[0] !== "ct state established,related accept") {
      errors.push("forward chain must begin with the established/related state accept")
    }
    const crossDrop = "ip saddr @container_networks ip daddr @container_networks drop"
    const crossIndex = indexOf(crossDrop)
    if (crossIndex < 0) errors.push("forward chain must drop cross-network container traffic")
    const sameSubnetIndices: number[] = []
    for (const name of SAME_SUBNET_SETS) {
      const rule = `ip saddr @${name} ip daddr @${name} accept`
      const index = indexOf(rule)
      if (index < 0) {
        errors.push(`forward chain missing same-subnet accept rule for ${name}`)
      } else {
        sameSubnetIndices.push(index)
        if (crossIndex >= 0 && index > crossIndex) {
          errors.push(`same-subnet accept rule for ${name} must precede the cross-network drop`)
        }
      }
    }
    if (
      sameSubnetIndices.length > 0 &&
      Math.min(...sameSubnetIndices) > (crossIndex < 0 ? Infinity : crossIndex)
    ) {
      errors.push("same-subnet accepts must precede the cross-network drop")
    }
    const apiAdminDrop = "ip saddr @net_api_pg ip daddr @net_signoz drop"
    if (indexOf(apiAdminDrop) < 0) {
      errors.push(
        "forward chain missing API-to-SigNoz administrative drop rule (net_api_pg -> net_signoz)"
      )
    }
    const egressDropIndices: number[] = []
    for (const { set, allow, drop } of EGRESS_RULES) {
      const allowIndex = indexOf(allow)
      const dropIndex = indexOf(drop)
      if (allowIndex < 0) errors.push(`forward chain missing constrained egress allow for ${set}`)
      if (dropIndex < 0) errors.push(`forward chain missing egress drop rule for ${set}`)
      if (allowIndex >= 0 && dropIndex >= 0 && allowIndex > dropIndex) {
        errors.push(`egress allow for ${set} must precede its drop rule`)
      }
      if (dropIndex >= 0) egressDropIndices.push(dropIndex)
    }
    const internalDropRule = "ip saddr @internal_networks drop"
    const internalDropIndex = indexOf(internalDropRule)
    if (internalDropIndex < 0) {
      errors.push("forward chain must drop internet egress from internal networks")
    } else {
      if (egressDropIndices.some((index) => internalDropIndex < index)) {
        errors.push("internal network drop must follow the egress drops")
      }
    }
    exactRuleListErrors("forward", rules, expectedForwardRules(), errors)
  }

  return errors
}

// The egress services cannot share a network; ensure only the intended job/API carries each
// egress network (verified by the per-service matrix above). Keep a helper for callers that need
// to assert the destination labels of a single network.
export const expectedEgressDestination = (network: string): string | undefined =>
  EGRESS_NETWORKS[network]
