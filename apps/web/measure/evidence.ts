import { type PageRoute, routeForPath } from "../src/rum/contract.ts"
import { MeasurementError } from "./failures.ts"
import type { PageState } from "./page-state.ts"
import type { Scenario } from "./plan.ts"
import {
  type AddedScript,
  type ExternalScript,
  type InlineScript,
  type Rf1Sample,
  type Rf2Sample,
  type RumProof,
  type ScriptBytes,
  UNMEASURED,
} from "./samples.ts"
import { INERT_TYPES, isFileName, isScriptName } from "./script-names.ts"

// The only way out of the measurement: what a page, a browser or the machine says is kept if the plan
// expects it or if it has a known form, and is otherwise only told to be another one. The last job
// passes each file through here again, with a plan of its own, and refuses one that changes. It runs
// without installed packages.

/** What stands for any other value. It is not a text, so no expected text is equal to it. */
export interface Other {
  readonly other: true
}
export const OTHER: Other = { other: true }
export type Text = string | Other

const oneOf = (value: unknown, known: readonly string[]): Text =>
  typeof value === "string" && known.includes(value) ? value : OTHER
const shaped = (value: unknown, form: RegExp): Text =>
  typeof value === "string" && form.test(value) ? value : OTHER
const orNull = (value: unknown, text: (value: unknown) => Text): Text | null =>
  value === null || value === undefined ? null : text(value)
const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0
const whole = (value: unknown): number => {
  if (!isCount(value)) throw new MeasurementError("a count is not a number")
  return value
}
const score = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null

const VERSION = /^\d{1,4}(?:\.\d{1,5}){2}$/
/** `+local` is a build without a commit, which is refused and worth telling. */
const BUILD = /^\d{1,4}(?:\.\d{1,5}){2}\+(?:local|[0-9a-f]{40})$/
export const isBuild = (value: unknown): value is string =>
  typeof value === "string" && BUILD.test(value)

export const publicPage = (page: PageState, { expected }: Scenario, url: string): PageState => ({
  url: oneOf(page.url, [url]),
  status: whole(page.status),
  redirects: whole(page.redirects),
  lang: oneOf(page.lang, [expected.lang]),
  title: oneOf(page.title, [expected.title]),
  description: orNull(page.description, (text) => oneOf(text, [expected.description])),
  canonical: orNull(page.canonical, (text) => oneOf(text, [expected.canonical])),
  headings: page.headings.map((heading) => oneOf(heading, [expected.heading])),
  theme: oneOf(page.theme, ["light", "dark"]),
  islands: page.islands.map(({ name, hydrated }) => ({
    name: oneOf(name, expected.islands),
    hydrated: hydrated === true,
  })),
  contentSource: page.contentSource.map((source) => oneOf(source, ["test"])),
  build: orNull(page.build, (text) => shaped(text, BUILD)),
  rum: whole(page.rum),
})

/** The codes of Lighthouse 12.8.2. */
const RUN_ERRORS = [
  ...["CHROME_INTERSTITIAL_ERROR", "CRI_TIMEOUT", "DNS_FAILURE", "ERRORED_DOCUMENT_REQUEST"],
  ...["ERRORED_REQUIRED_ARTIFACT", "FAILED_DOCUMENT_REQUEST", "INSECURE_DOCUMENT_REQUEST"],
  ...["INVALID_SPEEDLINE", "INVALID_URL", "MISSING_REQUIRED_ARTIFACT", "NOT_HTML", "NO_DCL"],
  ...["NO_DOCUMENT_REQUEST", "NO_FCP", "NO_FMP", "NO_LCP", "NO_LCP_ALL_FRAMES", "NO_NAVSTART"],
  ...["NO_RESOURCE_REQUEST", "NO_SCREENSHOTS", "NO_SPEEDLINE_FRAMES", "NO_TRACING_STARTED"],
  ...["NO_TTI_CPU_IDLE_PERIOD", "NO_TTI_NETWORK_IDLE_PERIOD", "PAGE_HUNG", "PARSING_PROBLEM"],
  ...["PROTOCOL_TIMEOUT", "READ_FAILED", "SPEEDINDEX_OF_ZERO", "TARGET_CRASHED"],
  ...["TRACING_ALREADY_STARTED", "UNKNOWN_ERROR", "UNSUPPORTED_OLD_CHROME"],
]

export const publicRf1 = (sample: Rf1Sample, scenario: Scenario, url: string): Rf1Sample => {
  const browser = typeof sample.browser === "string" ? sample.browser : ""
  return {
    id: scenario.id,
    run: whole(sample.run),
    lighthouse: shaped(sample.lighthouse, VERSION),
    browser: /\bHeadlessChrome\/\d{1,4}(?:\.\d{1,6}){3}(?![\w.])/.exec(browser)?.[0] ?? OTHER,
    formFactor: oneOf(sample.formFactor, ["mobile", "desktop"]),
    requestedUrl: oneOf(sample.requestedUrl, [url]),
    finalUrl: oneOf(sample.finalUrl, [url]),
    error: orNull(sample.error, (code) => oneOf(code, RUN_ERRORS)),
    performance: score(sample.performance),
    accessibility: score(sample.accessibility),
    cls: score(sample.cls),
    page: sample.page ? publicPage(sample.page, scenario, url) : null,
  }
}

const RUNNABLE = ["classic", "module"]

/**
 * A script is told by its name, its size and its digest, which the comparison needs whole. One that has
 * another form is not a measurement, so it ends the sample instead of being told as another one.
 */
const script = <T extends ScriptBytes>(entry: T, valid: boolean): ScriptBytes => {
  const { bytes, gzip, sha256 } = entry
  // Nothing compresses to nothing: an empty script still has the frame of gzip. A negative size would
  // take from the total what another script adds to it.
  const sized = isCount(bytes) && isCount(gzip) && gzip > 0
  if (!valid || !sized || typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new MeasurementError("a script has a form that is not one")
  }
  return { bytes, gzip, sha256 }
}
const externalOf = (entry: ExternalScript): ExternalScript => {
  const { name, received, runs } = entry
  const valid =
    isFileName(name) &&
    isCount(received) &&
    received > 0 &&
    isCount(runs.classic) &&
    isCount(runs.module)
  const size = script(entry, valid)
  return { name, received, runs: { classic: runs.classic, module: runs.module }, ...size }
}
const writtenOf =
  (types: readonly string[], most: number) =>
  (entry: InlineScript): InlineScript => {
    const { position, type, runs } = entry
    // A script of the document runs once, or not at all, and a data block never.
    const valid = isCount(position) && types.includes(type) && isCount(runs) && runs <= most
    return { position, type, runs, ...script(entry, valid) }
  }
const addedOf = (entry: AddedScript): AddedScript => {
  const { type } = entry
  return { type, ...script(entry, RUNNABLE.includes(type)) }
}

export const publicRf2 = (sample: Rf2Sample, scenario: Scenario, url: string): Rf2Sample => {
  const { missing, unmeasured } = sample
  if (
    !missing.every((name) => typeof name === "string" && isScriptName(name)) ||
    !unmeasured.every((kind) => typeof kind === "string" && Object.hasOwn(UNMEASURED, kind))
  ) {
    throw new MeasurementError("a script has a form that is not one")
  }
  return {
    id: scenario.id,
    requestedUrl: oneOf(sample.requestedUrl, [url]),
    external: sample.external.map(externalOf),
    inline: sample.inline.map(writtenOf(RUNNABLE, 1)),
    added: sample.added.map(addedOf),
    inert: sample.inert.map(writtenOf(INERT_TYPES, 0)),
    missing: [...missing],
    unmeasured: [...unmeasured],
    page: sample.page ? publicPage(sample.page, scenario, url) : null,
  }
}

const ROUTES = ["home_en", "home_pt_br", "not_found"] satisfies readonly PageRoute[]

export const publicRum = (proof: RumProof, scenario: Scenario, url: string): RumProof => ({
  id: scenario.id,
  requestedUrl: oneOf(proof.requestedUrl, [url]),
  sent: whole(proof.sent),
  build: shaped(proof.build, BUILD),
  route: oneOf(proof.route, [routeForPath(scenario.path), ...ROUTES]),
})

export const METHOD = "mobile, simulated network, a new browser for each run"
const PROCESSORS = {
  "AMD EPYC": /\bAMD EPYC\b/,
  "Intel Xeon": /\bXeon\b/,
  "Arm Neoverse": /\bNeoverse\b/,
} as const
/** The family of the processor, which the numbers depend on. The machine may give it any name. */
export const processorOf = (model: string | undefined): string =>
  Object.entries(PROCESSORS).find(([, form]) => form.test(model ?? ""))?.[0] ?? "another processor"
const MACHINE = new RegExp(
  `^(?:linux|darwin|win32) (?:x64|arm64), \\d{1,4} × (?:${[...Object.keys(PROCESSORS), "another processor"].join("|")}), \\d{1,5} GiB, Node v\\d{1,4}(?:\\.\\d{1,4}){2}$`
)

export type Environment = Readonly<Record<string, Text>>
export const publicEnvironment = (environment: Readonly<Record<string, unknown>>): Environment => ({
  Lighthouse: shaped(environment.Lighthouse, VERSION),
  Chromium: shaped(environment.Chromium, /^\d{1,4}(?:\.\d{1,6}){3}$/),
  Method: oneOf(environment.Method, [METHOD]),
  Machine: shaped(environment.Machine, MACHINE),
})
