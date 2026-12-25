export type AlertRule = {
  readonly code: string
  readonly severity: "critical" | "warning"
  readonly signal: string
  readonly summary: string
  readonly condition: string
}

export const ALERT_RULES: readonly AlertRule[]
export const ALERT_RULE_BY_CODE: ReadonlyMap<string, AlertRule>
