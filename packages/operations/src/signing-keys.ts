import type { SigningPublicKeys } from "./local-retention.ts"

// Reads the public-key history by keyRef from the job environment. Keys are public, never secrets.
export const readSigningPublicKeys = (env: NodeJS.ProcessEnv): SigningPublicKeys | null => {
  if (env.PORTFOLIO_SIGNING_PUBLIC_KEYS) {
    try {
      const parsed = JSON.parse(env.PORTFOLIO_SIGNING_PUBLIC_KEYS) as unknown
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null
      const keys: Record<string, string> = {}
      for (const [ref, value] of Object.entries(parsed)) {
        if (typeof value !== "string" || !value) return null
        keys[ref] = value
      }
      return Object.keys(keys).length > 0 ? keys : null
    } catch {
      return null
    }
  }
  if (env.PORTFOLIO_SIGNING_KEY_REF && env.PORTFOLIO_SIGNING_PUBLIC_KEY) {
    return { [env.PORTFOLIO_SIGNING_KEY_REF]: env.PORTFOLIO_SIGNING_PUBLIC_KEY }
  }
  return null
}
