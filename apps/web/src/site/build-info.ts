import product from "../../../../package.json"

type BuildEnv = Readonly<Record<string, string | undefined>>

/** Only Vercel production builds are indexable; previews, CI and local builds are not. */
export const isIndexable = (env: BuildEnv = process.env): boolean => env.VERCEL_ENV === "production"

/** Product version with the commit as SemVer build metadata, e.g. `0.3.0+4f2c9e1`. */
export const buildVersion = (env: BuildEnv = process.env): string => {
  const sha = env.VERCEL_GIT_COMMIT_SHA ?? env.GITHUB_SHA ?? "local"
  return `${product.version}+${sha}`
}

export const robotsTxt = (site: URL, indexable: boolean): string =>
  indexable
    ? `User-agent: *\nAllow: /\n\nSitemap: ${new URL("sitemap-index.xml", site).href}\n`
    : "User-agent: *\nDisallow: /\n"
