import {
  LEGACY_REDIRECT_PERMANENT,
  REDIRECT_RULES,
  type RedirectRule,
  toVercelRedirects,
  type VercelRedirect,
} from "../i18n/legacy-redirects.ts"

interface VercelHeaders {
  readonly source: string
  readonly headers: { readonly key: string; readonly value: string }[]
}

export interface VercelConfig {
  readonly $schema: string
  readonly framework: "astro"
  readonly installCommand: string
  readonly buildCommand: string
  readonly outputDirectory: string
  readonly headers: VercelHeaders[]
  readonly redirects: VercelRedirect[]
}

/** The showcase fonts have a hash in their name, so a new font is always a new address. */
const FONT_CACHE: VercelHeaders = {
  source: "/fonts/(.*)\\.woff2",
  headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
}

/** Root `vercel.json`: builds only the web package and owns the legacy redirects. */
export const buildVercelConfig = (
  rules: readonly RedirectRule[] = REDIRECT_RULES,
  legacyPermanent: boolean = LEGACY_REDIRECT_PERMANENT
): VercelConfig => ({
  $schema: "https://openapi.vercel.sh/vercel.json",
  framework: "astro",
  installCommand: "pnpm install --frozen-lockfile",
  buildCommand: "pnpm --filter @portfolio/web build && node showcase/build.mjs",
  outputDirectory: "apps/web/dist",
  headers: [FONT_CACHE],
  redirects: toVercelRedirects(rules, legacyPermanent),
})

export const serializeVercelConfig = (config: VercelConfig): string =>
  `${JSON.stringify(config, null, 2)}\n`
