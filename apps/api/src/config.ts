export type RateLimit = { max: number; windowMs: number }

// Approved in Spec 003: 5 submissions every 10 minutes per client, kept in process memory.
export const CONTACT_RATE_LIMIT: RateLimit = { max: 5, windowMs: 10 * 60 * 1000 }

export const loadApiConfig = (_env: NodeJS.ProcessEnv): import("./context.ts").ApiConfig => {
  throw new Error("loadApiConfig not implemented")
}
