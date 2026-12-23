import { commitSha, isReleaseVersion } from "@portfolio/runtime-config"
import product from "../../../../package.json"

type BuildEnv = Readonly<Record<string, string | undefined>>

/**
 * Vercel builds (without WEB_ADAPTER) keep P1 behavior. Node adapter builds are decoupled from
 * the platform and keep indexable pages free of environment-specific meta tags: runtime decides.
 */
const isNodeBuild = (env: BuildEnv): boolean => env.WEB_ADAPTER === "node"

/** Only Vercel production builds are indexable; previews, CI and local builds are not. */
export const isIndexable = (env: BuildEnv = process.env): boolean =>
  isNodeBuild(env) ? true : env.VERCEL_ENV === "production"

/** Product version with the commit as SemVer build metadata, e.g. `0.3.0+4f2c9e1`. */
export const buildVersion = (env: BuildEnv = process.env): string => {
  if (isNodeBuild(env)) {
    const version = env.SERVICE_VERSION
    const sha = env.SERVICE_COMMIT_SHA
    if (!version || !isReleaseVersion(version)) {
      throw new Error(
        "Invalid build metadata: SERVICE_VERSION: must be a release version without suffix"
      )
    }
    if (!sha || !commitSha.safeParse(sha).success) {
      throw new Error(
        "Invalid build metadata: SERVICE_COMMIT_SHA: must be a full lowercase 40-character commit SHA"
      )
    }
    return `${version}+${sha}`
  }
  const sha = env.VERCEL_GIT_COMMIT_SHA ?? env.GITHUB_SHA ?? "local"
  return `${product.version}+${sha}`
}

export const robotsTxt = (site: URL, indexable: boolean): string =>
  indexable
    ? `User-agent: *\nAllow: /\n\nSitemap: ${new URL("sitemap-index.xml", site).href}\n`
    : "User-agent: *\nDisallow: /\n"
