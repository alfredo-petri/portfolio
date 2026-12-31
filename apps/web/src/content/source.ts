type BuildEnv = Readonly<Record<string, string | undefined>>

/** `site` is `apps/web/content`; `test` is the invented content of the image that is never released. */
export type ContentSource = "site" | "test"

/**
 * What the build was asked for. The files are always read from the same place: the isolated build
 * mounts the others there. Vercel publishes what it builds, so it refuses the request in any mode.
 */
export const contentSource = (env: BuildEnv = process.env): ContentSource => {
  const value = env.WEB_CONTENT
  if (value === undefined) return "site"
  if (value !== "test") throw new Error('Invalid WEB_CONTENT: only "test" selects other content')
  if (env.VERCEL !== undefined || env.VERCEL_ENV !== undefined) {
    throw new Error("Invalid WEB_CONTENT: test content is never built on Vercel")
  }
  if (env.WEB_ADAPTER !== "node") {
    throw new Error("Invalid WEB_CONTENT: test content needs WEB_ADAPTER=node")
  }
  return "test"
}
