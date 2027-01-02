import { parseBuildMeta, routeForPath } from "../src/rum/contract.ts"
import type { PageEvidence } from "./evidence.ts"
import { runProblems } from "./page-runs.ts"
import { type Plan, rumScenarios, RUNS, type Scenario, type Surface } from "./plan.ts"
import { isProof } from "./proofs.ts"
import {
  type AddedScript,
  type ArrivedFile,
  type AskedFile,
  type DeclaredTag,
  type DocumentScripts,
  type ExternalScript,
  type FileRun,
  type InlineScript,
  RF2_BUDGETS,
  type Rf1Sample,
  type Rf2Sample,
  type Rf2Scripts,
  type RumProof,
  type ScriptAddress,
  type ScriptBytes,
  UNMEASURED,
} from "./samples.ts"
import { type Category, type CategoryScore, exactOf, isScoreOf, reachesFloor } from "./scores.ts"
import { bodiesIn, conflictsOf } from "./sizes.ts"
import { isRumClient, labelOf } from "./script-names.ts"

export const LIGHTHOUSE_VERSION = "12.8.2"
export const BROWSER = "HeadlessChrome/161."
/** For the score that Lighthouse shows and for the average that it rounds, which may be below it. */
const SCORE = 0.95

/** Where each surface is served, without the final slash. */
export type Bases = Readonly<Record<Surface, string>>

/** The version and the commit that each surface has to say, as `1.2.3+<commit>`. */
export type Builds = Readonly<Record<Surface, string>>

const urlOf = (bases: Bases, { surface, path }: Scenario): string => `${bases[surface]}${path}`

const same = (left: readonly unknown[], right: readonly unknown[]): boolean =>
  JSON.stringify(left) === JSON.stringify(right)

/** An answer of 200 proves nothing by itself: the page has to be the planned one, and ready. */
const pageProblems = (
  page: PageEvidence | null,
  scenario: Scenario,
  url: string,
  builds: Builds
): string[] => {
  if (!page) return ["the page was not read"]
  const { expected } = scenario
  // What a page says is never repeated: only its counts and its states are.
  const texts: [string, unknown, unknown][] = [
    ["address is", page.url, url],
    ["language is", page.lang, expected.lang],
    ["title is", page.title, expected.title],
    ["description is", page.description, expected.description],
    ["canonical is", page.canonical, expected.canonical],
    ["visible headings are", page.headings, [expected.heading]],
    ["islands are", page.islands.map(({ name }) => name), expected.islands],
    ["content-source is", page.contentSource, expected.contentSource],
    ["build is", page.build, builds[scenario.surface]],
    ["theme is", page.theme, scenario.theme],
  ]
  const states: [string, number, number][] = [
    ["status", page.status, 200],
    ["redirects", page.redirects, 0],
    [
      "number of islands that did not start",
      page.islands.filter((island) => !island.hydrated).length,
      0,
    ],
    ["number of RUM clients", page.rum, 1],
  ]
  return [
    ...states
      .filter(([, actual, wanted]) => actual !== wanted)
      .map(([name, actual, wanted]) => `the ${name} is ${actual} instead of ${wanted}`),
    ...texts
      .filter(([, actual, wanted]) => !same([actual], [wanted]))
      .map(([name]) => `the ${name} not the expected one${name.endsWith("are") ? "s" : ""}`),
    // No page but the home passes by its heading alone, also if a plan says so.
    ...((scenario.route === "home" || isProof(expected.body)) && same([page.body], [expected.body])
      ? []
      : ["the body is not the expected one"]),
  ]
}

const scoreProblems = (name: Category, value: CategoryScore | null): string[] => {
  if (value === null) return [`${name} was not measured`]
  if (!isScoreOf(name, value)) return [`${name} contradicts its audits`]
  if (value.score >= SCORE && reachesFloor(value)) return []
  const exact = exactOf(value)
  const shown = value.score === exact ? "" : ` (${value.score} in Lighthouse)`
  return [`${name} is ${exact}${shown}, below ${SCORE}`]
}

const rf1Problems = (
  sample: Rf1Sample,
  scenario: Scenario,
  bases: Bases,
  builds: Builds
): string[] => {
  const url = urlOf(bases, scenario)
  const { cls } = sample
  return [
    ...(sample.lighthouse === LIGHTHOUSE_VERSION
      ? []
      : [`Lighthouse is not ${LIGHTHOUSE_VERSION}`]),
    ...(typeof sample.browser === "string" && sample.browser.includes(BROWSER)
      ? []
      : [`the browser is not ${BROWSER}`]),
    ...(sample.formFactor === "mobile" ? [] : ["the form factor is not mobile"]),
    ...(sample.error === null
      ? []
      : [
          typeof sample.error === "string"
            ? `the run failed (${sample.error})`
            : "the run failed for another reason",
        ]),
    ...(sample.requestedUrl === url && sample.finalUrl === url
      ? []
      : ["it measured another address"]),
    ...scoreProblems("performance", sample.performance),
    ...scoreProblems("accessibility", sample.accessibility),
    // The raw value: the report shows a small shift as 0.
    ...(typeof cls !== "number" || !Number.isFinite(cls) || cls < 0
      ? ["CLS was not measured"]
      : cls > 0
        ? [`CLS is ${cls}, above 0`]
        : []),
    ...pageProblems(sample.page, scenario, url, builds),
  ]
}

export const addedIn = ({ documents }: Pick<Rf2Scripts, "documents">): AddedScript[] =>
  documents.flatMap(({ added }) => added)

export const gzipTotal = ({ external, inline, documents }: Rf2Scripts): number =>
  [...inline, ...addedIn({ documents })].reduce(
    (total, { gzip }) => total + gzip,
    external.reduce((total, { gzip, received }) => total + gzip * received, 0)
  )

const rf2Problems = (
  sample: Rf2Sample,
  scenario: Scenario,
  bases: Bases,
  builds: Builds
): string[] => {
  const url = urlOf(bases, scenario)
  const total = gzipTotal(sample)
  const budget = RF2_BUDGETS[scenario.route]
  const rum = sample.external
    .filter(({ address, sha256 }) => isRumClient(address, sha256))
    .reduce((times, { received }) => times + received, 0)
  return [
    ...(sample.requestedUrl === url ? [] : ["it measured another address"]),
    ...sample.missing.map((address) => `script (${labelOf(address)}) did not load or run`),
    ...runProblems(sample),
    ...sample.unmeasured.map((kind) => UNMEASURED[kind]),
    ...(rum === 1 ? [] : [`the RUM was loaded ${rum} times instead of 1`]),
    ...(total <= budget ? [] : [`${total} bytes of JavaScript, above the budget of ${budget}`]),
    ...pageProblems(sample.page, scenario, url, builds),
  ]
}

// With the whole digest, because these are compared and not only shown.
const sizeOf = ({ bytes, gzip }: ScriptBytes): string => `${bytes} bytes, ${gzip} with gzip`
const inlineKey = ({ position, type, runs, ...script }: InlineScript): string =>
  `inline script ${position} (${type}, ${sizeOf(script)}, ${script.sha256}, ran ${runs} times)`
const wayOf = (from: readonly ScriptAddress[]): string =>
  from.map((before) => `moved from ${labelOf(before)}, `).join("")
/** The bytes that came, and the code that the browser reads in them, in a classic script and in a module. */
const bodyOf = ({ sha256, textSha256 }: ArrivedFile): string => `${sha256}, read as ${textSha256}`
const externalKey = ({ received, ...file }: ExternalScript): string =>
  `file (${labelOf(file.address)}, ${wayOf(file.from)}${sizeOf(file)}, ${bodyOf(file)} and in a module as ${file.moduleTextSha256}, received ${received} times)`
const declaredKey = ({ position, type, address }: DeclaredTag): string =>
  `script tag ${position} (${type}, ${labelOf(address)})`
const addedKey = ({ type, address, ...script }: AddedScript): string =>
  `script added by the page (${type}, ${sizeOf(script)}, ${script.sha256}, address ${labelOf(address)})`
const runKey = ({ address, file, textSha256, classic, module }: FileRun): string =>
  `run of a file (${labelOf(file.address)}, ${wayOf(file.from)}${bodyOf(file)}, as ${labelOf(address)}, with the code ${textSha256}, ran ${classic} times and ${module} as a module)`
const movedKey = ({ way, file, times, ahead }: AskedFile): string =>
  `way to a file (${way.map(labelOf).join(", then ")}, ${bodyOf(file)}, asked ${times + ahead} times)`
/** A frame is compared whole: another one may have its address, and what each one ran together counts. */
const documentKeys = ({ frame, files, asked, added }: DocumentScripts): string[] => {
  // The ones that did not move are only there to know who could have run a file.
  const moved = asked.filter(({ way }) => way.length > 1)
  const keys = [...files.map(runKey), ...moved.map(movedKey), ...added.map(addedKey)].sort()
  if (frame && keys.length === 0) return []
  return frame ? [`frame (${labelOf(frame)}) with ${keys.join(" and ")}`] : keys
}
const scriptKeys = ({ external, inline, declared, documents }: Rf2Sample): string[] => [
  ...external.map(externalKey),
  ...inline.map(inlineKey),
  ...declared.map(declaredKey),
  ...documents.flatMap(documentKeys),
]

/** What `left` has and `right` does not, counting how many times. */
const difference = (left: readonly string[], right: readonly string[]): string[] => {
  const rest = [...right]
  return left.filter((key) => {
    const index = rest.indexOf(key)
    if (index >= 0) rest.splice(index, 1)
    return index < 0
  })
}

/** Page, language and theme, which are the same state in both images. */
const stateOf = ({ route, locale, theme }: Scenario): string => `${route} ${locale} ${theme}`

/** Every state planned for the two images has to load the same scripts in both. */
const comparisonProblems = (plan: Plan, samples: ReadonlyMap<string, Rf2Sample>): string[] =>
  plan.rf2
    .filter(({ surface }) => surface === "real")
    .flatMap((real) => {
      const test = plan.rf2.find(
        (scenario) => scenario.surface === "test" && stateOf(scenario) === stateOf(real)
      )
      const left = samples.get(real.id)
      const right = test && samples.get(test.id)
      // The missing sample was already reported, on its own side.
      if (!left || !right) return []
      return [
        ...difference(scriptKeys(left), scriptKeys(right)).map(
          (key) => `${key} only in the real image`
        ),
        ...difference(scriptKeys(right), scriptKeys(left)).map(
          (key) => `${key} only in the test image`
        ),
      ].map((problem) => `RF2 ${stateOf(real)}: ${problem}`)
    })

/**
 * The tag of the RUM says nothing about it: without a valid build, in one of the themes or on one of
 * the devices, it may stay there and do nothing. So it is proven in each state that is measured, as it is.
 */
const rumProblems = (
  plan: Plan,
  bases: Bases,
  builds: Builds,
  proofs: readonly RumProof[]
): string[] => {
  const scenarios = rumScenarios(plan)
  return [
    ...[...new Set(scenarios.map(({ surface }) => surface))]
      .filter((surface) => !parseBuildMeta(builds[surface]))
      .map((surface) => `RUM ${surface}: its build does not start it`),
    ...scenarios.flatMap((scenario) => {
      const found = proofs.filter(({ id }) => id === scenario.id)
      const [proof] = found
      if (!proof || found.length > 1) {
        return [`RUM ${scenario.id}: ${found.length} proofs instead of 1`]
      }
      // Any of them refuses it, also with a good one before or after.
      const broken =
        proof.refused === 0
          ? []
          : [
              `RUM ${scenario.id}: ${proof.refused} requests are neither a read nor a message that its endpoint accepts`,
            ]
      if (!(proof.sent >= 1)) return [...broken, `RUM ${scenario.id}: it did not start`]
      const checks: [string, unknown, string][] = [
        ["address", proof.requestedUrl, urlOf(bases, scenario)],
        ["build", proof.build, builds[scenario.surface]],
        ["route", proof.route, routeForPath(scenario.path)],
        ["theme", proof.theme, scenario.theme],
        ["profile", proof.profile, scenario.profile],
      ]
      return [
        ...broken,
        ...checks
          .filter(([, actual, wanted]) => actual !== wanted)
          .map(([name]) => `RUM ${scenario.id}: the ${name} is not the expected one`),
      ]
    }),
    ...proofs
      .filter(({ id }) => !scenarios.some((scenario) => scenario.id === id))
      .map(() => "RUM: a proof was not planned"),
  ]
}

/**
 * Everything wrong with the samples; an empty list approves them. Each planned sample has to be there
 * once and to pass alone: there is no average, and none is repeated or discarded.
 */
export const problemsOf = ({
  plan,
  bases,
  builds,
  rf1,
  rf2,
  rum,
}: {
  readonly plan: Plan
  readonly bases: Bases
  readonly builds: Builds
  readonly rf1: readonly Rf1Sample[]
  readonly rf2: readonly Rf2Sample[]
  readonly rum: readonly RumProof[]
}): string[] => {
  const runs = Array.from({ length: RUNS }, (_, index) => index + 1)
  const isPlanned = (scenarios: readonly Scenario[], id: string) =>
    scenarios.some((scenario) => scenario.id === id)
  const samples = new Map(rf2.map((sample) => [sample.id, sample]))
  return [
    ...plan.rf1.flatMap((scenario) =>
      runs.flatMap((run) => {
        const found = rf1.filter((sample) => sample.id === scenario.id && sample.run === run)
        if (found.length !== 1) {
          return [`RF1 ${scenario.id}: ${found.length} samples of run ${run} instead of 1`]
        }
        return found
          .flatMap((sample) => rf1Problems(sample, scenario, bases, builds))
          .map((problem) => `RF1 ${scenario.id} run ${run}: ${problem}`)
      })
    ),
    ...rf1
      .filter(({ id, run }) => !isPlanned(plan.rf1, id) || !runs.includes(run))
      .map(({ id }) =>
        isPlanned(plan.rf1, id)
          ? `RF1 ${id}: a run was not planned`
          : "RF1: a sample was not planned"
      ),
    ...plan.rf2.flatMap((scenario) => {
      const found = rf2.filter(({ id }) => id === scenario.id)
      if (found.length !== 1) return [`RF2 ${scenario.id}: ${found.length} samples instead of 1`]
      return found
        .flatMap((sample) => rf2Problems(sample, scenario, bases, builds))
        .map((problem) => `RF2 ${scenario.id}: ${problem}`)
    }),
    ...rf2.filter(({ id }) => !isPlanned(plan.rf2, id)).map(() => "RF2: a sample was not planned"),
    ...comparisonProblems(plan, samples),
    ...[...conflictsOf(rf2.flatMap(bodiesIn))].map(
      ([digest, sizes]) =>
        `RF2: the same bytes (sha256:${digest}) have ${sizes} pairs of sizes, so both images have to be measured again`
    ),
    ...rumProblems(plan, bases, builds, rum),
  ]
}
