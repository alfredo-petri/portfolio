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

export const firewallSourceErrors = (source: string): string[] => {
  const errors: string[] = []
  if (!/^table inet portfolio \{/m.test(source)) errors.push("missing table inet portfolio")
  for (const [name, subnet] of Object.entries(FIREWALL_SUBNETS)) {
    const set = name.replaceAll("-", "_")
    if (!new RegExp(`set ${set} \\{[\\s\\S]*${subnet.replace(".", "\\.")}`).test(source)) {
      errors.push(`missing subnet ${subnet} for ${name} in set ${set}`)
    }
    if (!source.includes(subnet)) errors.push(`missing subnet ${subnet}`)
  }
  for (const cidr of [...GITHUB_OAUTH_CIDRS, ...CLOUDFLARE_R2_CIDRS, ...HEARTBEAT_PROVIDER_CIDRS]) {
    if (!source.includes(cidr)) errors.push(`missing destination ${cidr}`)
  }
  if (!/chain output \{[\s\S]*oifname "br-\*" ip daddr @container_networks drop/.test(source)) {
    errors.push("output chain must block host access to every container network")
  }
  const forward = source.split(/chain forward \{/)[1]?.split(/\n {2}\}/)[0] ?? ""
  for (const required of [
    "ct state established,related accept",
    "ip saddr @net_api_pg ip daddr @net_signoz drop",
    "ip saddr @container_networks ip daddr @container_networks drop",
    "ip saddr @net_egress_api ip daddr @github_oauth tcp dport 443 accept",
    "ip saddr @net_egress_api drop",
    "ip saddr @net_egress_alerts tcp dport { 25, 465, 587 } accept",
    "ip saddr @net_egress_alerts drop",
    "ip saddr @net_egress_r2 ip daddr @cloudflare_r2 tcp dport 443 accept",
    "ip saddr @net_egress_r2 drop",
    "ip saddr @net_egress_heartbeat ip daddr @heartbeat_providers tcp dport 443 accept",
    "ip saddr @net_egress_heartbeat drop",
    "ip saddr @internal_networks drop",
  ]) {
    if (!forward.includes(required)) errors.push(`forward chain missing rule: ${required}`)
  }
  // The only broad accepts are those constrained by the same-subnet rules and established state;
  // no egress network may accept an unrestricted `accept` before its drop rule.
  if (/ip saddr @net_egress_[a-z]+ accept/.test(forward)) {
    errors.push("an egress rule accepts without destination/port constraints")
  }
  return errors
}
