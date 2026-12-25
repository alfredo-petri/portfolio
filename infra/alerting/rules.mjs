// Versioned alert catalog (Spec 004, 10.1, DP-04/D-036 and T18). Codes are stable identifiers
// used by the email transport and failure hooks; no recipient address is stored here.
export const ALERT_RULES = [
  {
    code: "availability",
    severity: "critical",
    signal: "availability",
    summary: "Public availability failure or missing external heartbeat",
    condition: "health endpoint unavailable for 2 consecutive probes or external heartbeat overdue",
  },
  {
    code: "http-5xx",
    severity: "critical",
    signal: "errors",
    summary: "HTTP 5xx error rate above threshold",
    condition: "5xx response ratio > 5% over a 5 minute window",
  },
  {
    code: "latency",
    severity: "warning",
    signal: "latency",
    summary: "Request latency above threshold",
    condition: "p95 latency > 1000 ms or p99 latency > 2500 ms over 5 minutes",
  },
  {
    code: "queue-error-delay",
    severity: "warning",
    signal: "queue",
    summary: "Queue errors or delivery delay",
    condition: "failed or dead-letter jobs > 0 or oldest ready job age > 300 s",
  },
  {
    code: "backup-failed",
    severity: "critical",
    signal: "backup",
    summary: "Backup job failed or delayed",
    condition: "backup failure alert or no successful daily backup within 36 hours",
  },
  {
    code: "backup-set-invalid",
    severity: "critical",
    signal: "backup",
    summary: "Backup set corrupted or diverging",
    condition:
      "manifest signature, hash or set validation failure with action before the lock expires",
  },
  {
    code: "disk-usage",
    severity: "warning",
    signal: "resources",
    summary: "Disk usage reached warning or critical threshold",
    condition:
      "filesystem usage >= 70% warning and >= 85% critical; retention enforced before full",
  },
  {
    code: "cpu-usage",
    severity: "warning",
    signal: "resources",
    summary: "CPU usage above threshold",
    condition: "CPU utilization > 85% over 5 minutes",
  },
  {
    code: "memory-usage",
    severity: "warning",
    signal: "resources",
    summary: "RAM usage above threshold",
    condition: "memory utilization > 85% over 5 minutes",
  },
  {
    code: "container-restart",
    severity: "warning",
    signal: "restarts",
    summary: "Container restarted unexpectedly",
    condition: "container restart count increases in the observed window",
  },
  {
    code: "certificate-expiry",
    severity: "warning",
    signal: "certificate",
    summary: "TLS certificate is nearing expiry",
    condition: "certificate expires in <= 14 days or renewal check fails",
  },
  {
    code: "rum-limits",
    severity: "warning",
    signal: "rum",
    summary: "RUM limits or Web Vitals degraded",
    condition: "p75 CLS > 0.1, poor Web Vitals share or RUM gateway rejection/rate limit breach",
  },
  {
    code: "erasure-origin-expiry",
    severity: "warning",
    signal: "erasure",
    summary: "Isolated restored origin nearing its retention deadline",
    condition: "isolated origin due for discard; owner confirmation still required",
  },
  {
    code: "erasure-coverage-delay",
    severity: "critical",
    signal: "erasure",
    summary: "Erasure export coverage delayed or missing",
    condition: "coverageAt behind snapshotAt or coverage delay above configured limit",
  },
  {
    code: "stack-degraded",
    severity: "critical",
    signal: "availability",
    summary: "Production stack boot or service degraded",
    condition: "portfolio.service failed, for example a non-core container failed during boot",
  },
]

export const ALERT_RULE_BY_CODE = new Map(ALERT_RULES.map((rule) => [rule.code, rule]))
