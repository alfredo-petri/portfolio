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

// A captured path is only ever emitted right after a "/", so it must not start with another slash
// or contain a backslash: browsers read "//host" and "/\\host" as another origin.
const SAFE_PATH = "[^/?\\x5c][^?\\x5c]*"
const ANY_PATH = "[^?]+"

type RedirectStatus = 307 | 308
type GeneratedRule =
  | { readonly pattern: string; readonly location: string; readonly status: RedirectStatus }
  | { readonly pattern: string; readonly location: ""; readonly status: 400 }

export interface TranslatedRule {
  readonly pattern: string
  readonly location: string
  /** Only for rules with a parameter: slash runs to collapse and the remaining forms to refuse. */
  readonly unsafe?: {
    readonly slashRun: string
    readonly slashRunLocation: string
    readonly refused: string
  }
}

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const escapeQuoted = (value: string): string => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')

/** Translates one Vercel source/destination pair into a case-sensitive anchored Nginx regex. */
export const sourceToRegex = (source: string, destination: string): TranslatedRule => {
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
    const end = trailingSlash ? "/" : ""
    const patternFor = (path: string): string =>
      quantifier === "+"
        ? `^${literalPrefix}/(?<${CAPTURE}>${path})${end}${queryCapture}$`
        : `^${literalPrefix}(?:/(?<${CAPTURE}>(?:${path})?))?${end}${queryCapture}$`
    const parameterToken = new RegExp(`:${name}[+*]`, "g")
    if (!parameterToken.test(destination)) {
      throw new Error("unsupported wildcard destination: parameter is missing")
    }
    const location = destination.replace(new RegExp(`:${name}[+*]`, "g"), `$${CAPTURE}`)
    if (/:[A-Za-z_]\w*[+*]?/.test(location)) {
      throw new Error("unsupported wildcard destination")
    }
    if (!/^\/(?![/\\])/.test(location)) {
      throw new Error("unsupported destination: it must be a path of the same origin")
    }
    return {
      pattern: patternFor(SAFE_PATH),
      location: `${location}$${QUERY_CAPTURE}`,
      unsafe: {
        slashRun: `^${literalPrefix}/{2,}(?<${CAPTURE}>(?:${SAFE_PATH}${end})?)${queryCapture}$`,
        slashRunLocation: `/${[...prefixSegments, ""].join("/")}$${CAPTURE}$${QUERY_CAPTURE}`,
        refused: patternFor(ANY_PATH),
      },
    }
  }

  if (destination.includes(":")) {
    throw new Error("unsupported wildcard destination without a source parameter")
  }
  if (!/^\/(?![/\\])/.test(destination)) {
    throw new Error("unsupported destination: it must be a path of the same origin")
  }
  const literal = segments.map(escapeRegex).join("/")
  const path = base === "/" ? "/" : `/${literal}${trailingSlash ? "/" : ""}`
  return { pattern: `^${path}${queryCapture}$`, location: `${destination}$${QUERY_CAPTURE}` }
}

export const renderRedirects = (
  rules: readonly RedirectRule[] = REDIRECT_RULES,
  legacyPermanent: boolean = LEGACY_REDIRECT_PERMANENT
): string => {
  const generated: GeneratedRule[] = rules.flatMap((rule) => {
    const { pattern, location, unsafe } = sourceToRegex(rule.source, rule.destination)
    const permanent = rule.kind === "canonical" || legacyPermanent
    const redirect: GeneratedRule = { pattern, location, status: permanent ? 308 : 307 }
    if (unsafe === undefined) return [redirect]
    return [
      redirect,
      { pattern: unsafe.slashRun, location: unsafe.slashRunLocation, status: 308 },
      { pattern: unsafe.refused, location: "", status: 400 },
    ]
  })
  return [
    "# Generated from apps/web/src/i18n/legacy-redirects.ts; do not edit by hand.",
    "# Regenerate with `pnpm nginx:redirects` (infra/nginx/generate-redirects.mts).",
    "# Each rule with a path emits three lines: the redirect, for paths that stay on this origin; the",
    "# collapse of a repeated slash, like Vercel; and 400 for whatever is left (e.g. a backslash).",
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
