import { AsyncLocalStorage } from "node:async_hooks"

import type { Telemetry } from "@portfolio/telemetry"

type TraceContext = { trace_id: string; span_id: string }
const storage = new AsyncLocalStorage<TraceContext>()

export const runWithAuthTrace = <T>(trace: TraceContext, fn: () => T): T => storage.run(trace, fn)

// Better Auth messages/args can carry emails, tokens or secrets and are never logged.
export const createAuthLogger = (telemetry: Telemetry) => ({
  disabled: false,
  level: "warn" as const,
  log: (level: "debug" | "info" | "warn" | "error", _message: string, ..._args: unknown[]) => {
    const trace = storage.getStore()
    const safeLevel = level === "error" ? "error" : level === "warn" ? "warn" : "info"
    telemetry.logger
      .child({
        event: "auth.log",
        auth_level: level,
        trace_id: trace?.trace_id ?? "none",
        span_id: trace?.span_id ?? "none",
      })
      [safeLevel]("better-auth event")
  },
})
