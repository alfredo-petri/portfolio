import type { RuntimeEnv } from "@portfolio/runtime-config"

import type { Listen } from "../config.ts"

const LOOPBACK = new Set<string | undefined>(["127.0.0.1", "::1"])

// Only the immediate peer may set X-Forwarded-*. A Unix peer has no address; which socket it came
// from is guaranteed by the listener validated on startup (Spec 004, 3.1).
export const createTrustProxy =
  (listen: Listen, runtimeEnv: RuntimeEnv) =>
  (address: string | undefined, hop: number): boolean => {
    if (hop !== 0) return false
    if (listen.kind === "socket") return address === undefined
    return runtimeEnv === "development" && LOOPBACK.has(address)
  }
