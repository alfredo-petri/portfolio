import { isDeepStrictEqual } from "node:util"

// The final job of the CI reads this without installed packages.
import { CANONICAL_ORIGIN } from "../../../scripts/release-descriptor.mts"
import {
  LOCALES,
  type Locale,
  ROUTE_IDS,
  type RouteId,
  type SitePages,
} from "../src/i18n/routes.ts"
import type { SeoTexts, SiteSeo } from "../src/site/seo-texts.ts"
import { MeasurementError } from "./failures.ts"
import type { PageBody } from "./page-state.ts"
import {
  HEADING_ONLY,
  type HeadingOnly,
  isBlank,
  isBody,
  isProof,
  type Proof,
  proofOfBody,
  proofOfText,
  type TextField,
} from "./proofs.ts"

/** The build without an adapter, and the two images. */
export type Surface = "static" | "real" | "test"
export type Theme = "light" | "dark"
/** The phone of RF1, which Lighthouse emulates, and the screen that the browser of RF2 has by itself. */
export type Profile = "mobile" | "desktop"

/** Every one has to pass: none is discarded, repeated or averaged. */
export const RUNS = 3

/** The static build and the real image have the content of the site. */
type Source = "real" | "test"

interface Expectation {
  /** The texts of its own in the SEO of a content and a language. */
  readonly texts: (seo: SeoTexts) => {
    readonly title: string
    readonly description: string
    readonly heading?: string
  }
  /** The name of the message that is its heading, when it is one of the interface. */
  readonly heading?: string
  readonly islands: readonly string[]
  /** Only the home may have nothing but its heading. Any other page says what it shows of each content. */
  readonly body: HeadingOnly | ((source: Source, locale: Locale) => PageBody)
}

export interface Scenario {
  readonly id: string
  readonly surface: Surface
  readonly route: RouteId
  readonly locale: Locale
  readonly path: string
  readonly theme: Theme
  readonly expected: {
    readonly lang: Locale
    readonly title: Proof
    readonly description: Proof
    readonly canonical: string
    readonly heading: Proof
    readonly body: Proof | HeadingOnly
    readonly islands: readonly string[]
    readonly contentSource: readonly string[]
  }
}

/** A visit that proves the RUM, with a name of its own. */
export interface RumVisit extends Scenario {
  readonly profile: Profile
}

export interface Absence {
  readonly surface: Surface
  readonly route: RouteId
  readonly locale: Locale
  readonly reason: string
}

export interface Plan {
  readonly rf1: readonly Scenario[]
  readonly rf2: readonly Scenario[]
  readonly absences: readonly Absence[]
}

/** The texts of the interface in each language, as they were read. Only the ones of the plan are looked at. */
export type Messages = Readonly<Record<Locale, unknown>>
export interface PlanTexts {
  readonly seo: Readonly<Record<Source, SiteSeo>>
  readonly messages: Messages
}

const message = (messages: Messages, locale: Locale, key: string): string => {
  const text = key
    .split(".")
    .reduce<unknown>(
      (value, name) =>
        typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined,
      messages[locale]
    )
  if (typeof text !== "string" || isBlank(text)) {
    throw new MeasurementError(`no message ${key} in ${locale}`)
  }
  return text
}

const textsOf = (
  route: RouteId,
  expectation: Expectation,
  { seo, messages }: PlanTexts,
  source: Source,
  locale: Locale
) => {
  const own = expectation.texts(seo[source][locale])
  const heading =
    expectation.heading === undefined ? own.heading : message(messages, locale, expectation.heading)
  const proof = (field: TextField, text: string | undefined): Proof => {
    if (text === undefined || isBlank(text)) {
      throw new MeasurementError(`the page ${route} has no ${field} in ${locale}`)
    }
    // HTML has a single kind of line break, and it is the only thing that it changes in a text.
    return proofOfText(field, text.replaceAll(/\r\n?/g, "\n"))
  }
  return {
    title: proof("title", own.title),
    description: proof("description", own.description),
    heading: proof("heading", heading),
  }
}

const bodyOf = (
  route: RouteId,
  { body }: Expectation,
  source: Source,
  locale: Locale
): Proof | HeadingOnly => {
  if (typeof body !== "function") {
    if (route === "home" && !isProof(body)) return body
    throw new MeasurementError(`the page ${route} has no body in the plan`)
  }
  const shown = body(source, locale)
  if (!isBody(shown)) throw new MeasurementError(`the page ${route} has no body in ${locale}`)
  return proofOfBody(shown)
}

/**
 * What a delivered page shows. A new page adds itself here, or the plan stops. Nothing is read here: the
 * commands that only need the list of the tests load this file too.
 */
export const EXPECTATIONS: Readonly<Partial<Record<RouteId, Expectation>>> = {
  home: { texts: ({ home }) => home, islands: ["ThemeToggle"], body: HEADING_ONLY },
}

/**
 * Everything that has to be measured, from the content and before any response, so that a page that
 * does not answer is a failure and never an absence. The test content has every delivered page in
 * both languages; the site may not have one of them.
 */
export const planOf = (
  pages: { readonly real: SitePages; readonly test: SitePages },
  texts: PlanTexts,
  expectations: Readonly<Partial<Record<RouteId, Expectation>>> = EXPECTATIONS
): Plan => {
  const delivered = ROUTE_IDS.filter(
    (route) => Object.keys({ ...pages.real[route], ...pages.test[route] }).length > 0
  )
  const pagesOf = { static: pages.real, real: pages.real, test: pages.test }
  const absences: Absence[] = []

  const scenarios = (surface: Surface, themes: readonly Theme[]): Scenario[] => {
    const source = surface === "test" ? "test" : "real"
    return delivered.flatMap((route) => {
      const expectation = expectations[route]
      if (!expectation)
        throw new MeasurementError(`the page ${route} has no expectation in the plan`)
      return LOCALES.flatMap((locale) => {
        const path = pagesOf[surface][route][locale]
        if (path === undefined) return []
        return themes.map((theme) => ({
          id: `${surface} ${route} ${locale} ${theme}`,
          surface,
          route,
          locale,
          path,
          theme,
          expected: {
            lang: locale,
            ...textsOf(route, expectation, texts, source, locale),
            canonical: new URL(path, CANONICAL_ORIGIN).href,
            body: bodyOf(route, expectation, source, locale),
            islands: expectation.islands,
            contentSource: source === "test" ? ["test"] : [],
          },
        }))
      })
    })
  }

  for (const locale of LOCALES) {
    if (pages.real.home[locale] === undefined)
      throw new MeasurementError(`home ${locale} is missing`)
  }
  for (const route of delivered) {
    for (const locale of LOCALES) {
      if (pages.test[route][locale] === undefined) {
        throw new MeasurementError(`the test content has no ${route} in ${locale}`)
      }
    }
  }
  for (const surface of ["static", "real"] as const) {
    for (const route of delivered) {
      for (const locale of LOCALES) {
        if (pages.real[route][locale] !== undefined) continue
        absences.push({ surface, route, locale, reason: "no content in this language" })
      }
    }
  }
  return {
    rf1: (["static", "real", "test"] as const).flatMap((surface) => scenarios(surface, ["light"])),
    rf2: (["real", "test"] as const).flatMap((surface) => scenarios(surface, ["light", "dark"])),
    absences,
  }
}

/**
 * Each state that RF1 or RF2 measures, once on the screen of RF2, and the ones of RF1 once more on its phone,
 * however many runs it has. The RUM has to start in all of them, because the same file may be there and do
 * nothing in one.
 */
export const rumScenarios = ({ rf1, rf2 }: Pick<Plan, "rf1" | "rf2">): readonly RumVisit[] => {
  const states = new Map<string, Scenario>()
  for (const scenario of [...rf1, ...rf2]) {
    const known = states.get(scenario.id) ?? scenario
    if (!isDeepStrictEqual(known, scenario)) {
      throw new MeasurementError(`the plan has another page with the name ${scenario.id}`)
    }
    states.set(scenario.id, scenario)
  }
  const visitOf = (profile: Profile) => (scenario: Scenario) => ({
    ...{ ...scenario, id: `${scenario.id} ${profile}`, profile },
  })
  const measured = new Set(rf1.map(({ id }) => id))
  const every = [...states.values()]
  return [
    ...every.map(visitOf("desktop")),
    ...every.filter(({ id }) => measured.has(id)).map(visitOf("mobile")),
  ]
}

/** The part of a plan that one job measures. */
export const surfacePlan = (plan: Plan, surface: Surface): Plan => ({
  rf1: plan.rf1.filter((scenario) => scenario.surface === surface),
  rf2: plan.rf2.filter((scenario) => scenario.surface === surface),
  absences: plan.absences.filter((absence) => absence.surface === surface),
})
