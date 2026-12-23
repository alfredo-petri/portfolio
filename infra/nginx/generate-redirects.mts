// Generates the Nginx redirect maps from the single redirect source shared with Vercel
// (apps/web/src/i18n/legacy-redirects.ts). Run `pnpm nginx:redirects` after changing the rules.
import { writeFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

import {
  LEGACY_REDIRECT_PERMANENT,
  REDIRECT_RULES,
  type RedirectRule,
} from "../../apps/web/src/i18n/legacy-redirects.ts"

const CAPTURE = "portfolio_path"
const QUERY_CAPTURE = "portfolio_query"

interface GeneratedRule {
  readonly pattern: string
  readonly location: string
  readonly status: 307 | 308
}

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const escapeQuoted = (value: string): string => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')

/** Translates one Vercel source/destination pair into a case-sensitive anchored Nginx regex. */
export const sourceToRegex = (
  source: string,
  destination: string
): { readonly pattern: string; readonly location: string } => {
  if (
    typeof source !== "string" ||
    !source.startsWith("/") ||
    source.includes("?") ||
    source.includes("#") ||
    source.includes("\\")
  ) {
    throw new Error(`unsupported source pattern: ${JSON.stringify(source)}`)
  }
  if (source.includes("**")) throw new Error("unsupported wildcard source pattern")

  const trailingSlash = source.length > 1 && source.endsWith("/")
  const base = trailingSlash ? source.slice(0, -1) : source
  const segments = base === "/" ? [] : base.slice(1).split("/")
  const parameters = segments
    .map((segment, index) => ({ segment, index }))
    .filter(({ segment }) => segment.startsWith(":"))
  const queryCapture = `(?<${QUERY_CAPTURE}>\\?.*)?`
  if (parameters.length > 0) {
    if (parameters.length > 1) {
      throw new Error(
        "unsupported wildcard source pattern: only one trailing parameter is supported"
      )
    }
    const [{ segment: parameter, index }] = parameters as [
      { segment: string; index: number },
      ...Array<{ segment: string; index: number }>,
    ]
    const parsed = /^:([A-Za-z_]\w*)([+*])$/.exec(parameter)
    if (!parsed) throw new Error("unsupported wildcard source pattern")
    if (index !== segments.length - 1) {
      throw new Error("unsupported wildcard source pattern: parameter must be the last segment")
    }
    const [, name, quantifier] = parsed
    const prefixSegments = segments.slice(0, -1)
    const literalPrefix =
      prefixSegments.length === 0 ? "" : `/${prefixSegments.map(escapeRegex).join("/")}`
    let pattern: string
    if (quantifier === "+") {
      pattern = `^${literalPrefix}/(?<${CAPTURE}>[^?]+)${trailingSlash ? "/" : ""}${queryCapture}$`
    } else {
      pattern = `^${literalPrefix}(?:/(?<${CAPTURE}>[^?]*))?${trailingSlash ? "/" : ""}${queryCapture}$`
    }
    const parameterToken = new RegExp(`:${name}[+*]`, "g")
    if (!parameterToken.test(destination)) {
      throw new Error("unsupported wildcard destination: parameter is missing")
    }
    const location = destination.replace(new RegExp(`:${name}[+*]`, "g"), `$${CAPTURE}`)
    if (/:[A-Za-z_]\w*[+*]?/.test(location)) {
      throw new Error("unsupported wildcard destination")
    }
    return { pattern, location: `${location}$${QUERY_CAPTURE}` }
  }

  if (destination.includes(":")) {
    throw new Error("unsupported wildcard destination without a source parameter")
  }
  const literal = segments.map(escapeRegex).join("/")
  const path = base === "/" ? "/" : `/${literal}${trailingSlash ? "/" : ""}`
  return { pattern: `^${path}${queryCapture}$`, location: `${destination}$${QUERY_CAPTURE}` }
}

export const renderRedirects = (
  rules: readonly RedirectRule[] = REDIRECT_RULES,
  legacyPermanent: boolean = LEGACY_REDIRECT_PERMANENT
): string => {
  const generated: GeneratedRule[] = rules.map((rule) => {
    const { pattern, location } = sourceToRegex(rule.source, rule.destination)
    const permanent = rule.kind === "canonical" || legacyPermanent
    return { pattern, location, status: permanent ? 308 : 307 }
  })
  return [
    "# Generated from apps/web/src/i18n/legacy-redirects.ts; do not edit by hand.",
    "# Regenerate with `pnpm nginx:redirects` (infra/nginx/generate-redirects.mts).",
    "",
    "map $request_uri $portfolio_redirect_location {",
    '    default "";',
    ...generated.map((rule) => `    "~${rule.pattern}" "${escapeQuoted(rule.location)}";`),
    "}",
    "",
    "map $request_uri $portfolio_redirect_status {",
    '    default "";',
    ...generated.map((rule) => `    "~${rule.pattern}" ${rule.status};`),
    "}",
    "",
  ].join("\n")
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  const target = new URL("./snippets/redirects.conf", import.meta.url)
  writeFileSync(target, renderRedirects())
  console.log(`wrote ${target.pathname}`)
}
