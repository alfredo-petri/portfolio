export interface RedirectRule {
  readonly source: string
  readonly destination: string
  readonly kind: "legacy" | "canonical"
}

export interface VercelRedirect {
  readonly source: string
  readonly destination: string
  readonly permanent: boolean
}

/** Status of legacy rules in 0.3.0: temporary (307) until production is stable. */
export const LEGACY_REDIRECT_PERMANENT = false

/** Order matters: Vercel applies the first matching rule. */
export const REDIRECT_RULES: readonly RedirectRule[] = []

export const toVercelRedirects = (
  rules: readonly RedirectRule[],
  legacyPermanent: boolean = LEGACY_REDIRECT_PERMANENT
): VercelRedirect[] =>
  rules.map(({ source, destination, kind }) => ({
    source,
    destination,
    permanent: kind === "canonical" ? true : legacyPermanent,
  }))
