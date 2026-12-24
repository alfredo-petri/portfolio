type BuildEnv = Readonly<Record<string, string | undefined>>

/**
 * Browser RUM is opt-in at build time. Unset (the Vercel default) leaves the static build unchanged.
 */
export const isRumEnabled = (env: BuildEnv = process.env): boolean => {
  const value = env.WEB_RUM
  if (value === undefined) return false
  if (value === "true") return true
  throw new Error('Invalid WEB_RUM: only "true" enables browser RUM')
}
