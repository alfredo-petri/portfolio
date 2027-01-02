import { isDeepStrictEqual } from "node:util"

import { type PageRoute, routeForPath } from "../src/rum/contract.ts"
import { MeasurementError } from "./failures.ts"
import type { PageState } from "./page-state.ts"
import type { Scenario } from "./plan.ts"
import {
  HEADING_ONLY,
  type HeadingOnly,
  isBody,
  isProof,
  type Proof,
  proofOfBody,
  proofOfText,
  type TextField,
} from "./proofs.ts"
import {
  type AddedScript,
  type ArrivedFile,
  type AskedFile,
  type DeclaredTag,
  type DocumentScripts,
  type ExternalScript,
  type FileRun,
  type InlineScript,
  type Rf1Capture,
  type Rf1Sample,
  type Rf2Capture,
  type Rf2Sample,
  type Rf2Scripts,
  type RumProof,
  type ScriptAddress,
  type ScriptBytes,
  UNMEASURED,
} from "./samples.ts"
import { publicScore } from "./scores.ts"
import { bodiesIn, conflictsOf } from "./sizes.ts"
import { INERT_TYPES, labelOf, transportOf } from "./script-names.ts"

// The only way out of the measurement: what a page, a browser or the machine says is kept if the plan
// expects it or if it has a known form, and is otherwise only told to be another one. The texts of a page
// leave only as digests, and only the right ones. `public…` takes what was captured, where every text is
// just a text, and `known…` what already left: the last job passes each file through it, with a plan of its
// own, and refuses one that changes. Which of them it is comes from who calls, never from how a value
// looks. This runs without installed packages.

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
const orNull = <T>(value: unknown, tell: (value: unknown) => T): T | null =>
  value === null || value === undefined ? null : tell(value)
const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0
const whole = (value: unknown): number => {
  if (!isCount(value)) throw new MeasurementError("a count is not a number")
  return value
}
const finite = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null

const VERSION = /^\d{1,4}(?:\.\d{1,5}){2}$/
/** `+local` is a build without a commit, which is refused and worth telling. */
const BUILD = /^\d{1,4}(?:\.\d{1,5}){2}\+(?:local|[0-9a-f]{40})$/
export const isBuild = (value: unknown): value is string =>
  typeof value === "string" && BUILD.test(value)

/** A page that was measured, without any text of its own. */
export interface PageEvidence {
  readonly url: Text
  readonly status: number
  readonly redirects: number
  readonly lang: Text
  readonly title: Proof | Other
  readonly description: Proof | Other | null
  readonly canonical: Text | null
  /** One for each heading that a person would see. */
  readonly headings: readonly (Proof | Other)[]
  /** `headingOnly` repeats that the plan asks for no body, and says nothing of the page. */
  readonly body: HeadingOnly | Proof | Other | null
  readonly theme: Text
  readonly islands: readonly { readonly name: Text; readonly hydrated: boolean }[]
  readonly contentSource: readonly Text[]
  readonly build: Text | null
  readonly rum: number
}
type Proven = "title" | "description" | "headings" | "body"

const unprovenOf = (
  page: Omit<PageEvidence, Proven>,
  { expected }: Scenario,
  url: string
): Omit<PageEvidence, Proven> => ({
  url: oneOf(page.url, [url]),
  status: whole(page.status),
  redirects: whole(page.redirects),
  lang: oneOf(page.lang, [expected.lang]),
  canonical: orNull(page.canonical, (text) => oneOf(text, [expected.canonical])),
  theme: oneOf(page.theme, ["light", "dark"]),
  islands: page.islands.map(({ name, hydrated }) => ({
    name: oneOf(name, expected.islands),
    hydrated: hydrated === true,
  })),
  contentSource: page.contentSource.map((source) => oneOf(source, ["test"])),
  build: orNull(page.build, (text) => shaped(text, BUILD)),
  rum: whole(page.rum),
})

/** The proof is made from what was read, and leaves only when it is the one of the plan. */
const provenBy = (proof: Proof, expected: Proof): Proof | Other =>
  proof.sha256 === expected.sha256 ? proof : OTHER
const provenText =
  (field: TextField, expected: Proof) =>
  (text: unknown): Proof | Other =>
    typeof text === "string" ? provenBy(proofOfText(field, text), expected) : OTHER

export const publicPage = (page: PageState, scenario: Scenario, url: string): PageEvidence => {
  const { title, description, heading, body } = scenario.expected
  return {
    ...unprovenOf(page, scenario, url),
    title: provenText("title", title)(page.title),
    description: orNull(page.description, provenText("description", description)),
    headings: page.headings.map(provenText("heading", heading)),
    body: isProof(body)
      ? orNull(page.body, (shown) => (isBody(shown) ? provenBy(proofOfBody(shown), body) : OTHER))
      : HEADING_ONLY,
  }
}

/** What already left has the very proof of the plan, or is another one. Nothing is digested again. */
const sameProof =
  (expected: Proof) =>
  (told: unknown): Proof | Other =>
    isDeepStrictEqual(told, expected) ? expected : OTHER

export const knownPage = (page: PageEvidence, scenario: Scenario, url: string): PageEvidence => {
  const { title, description, heading, body } = scenario.expected
  return {
    ...unprovenOf(page, scenario, url),
    title: sameProof(title)(page.title),
    description: orNull(page.description, sameProof(description)),
    headings: page.headings.map(sameProof(heading)),
    body: isProof(body) ? orNull(page.body, sameProof(body)) : HEADING_ONLY,
  }
}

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

const rf1With = (
  sample: Omit<Rf1Sample, "page">,
  scenario: Scenario,
  url: string,
  page: PageEvidence | null
): Rf1Sample => {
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
    performance: publicScore("performance", sample.performance),
    accessibility: publicScore("accessibility", sample.accessibility),
    cls: finite(sample.cls),
    page,
  }
}
export const publicRf1 = (sample: Rf1Capture, scenario: Scenario, url: string): Rf1Sample =>
  rf1With(sample, scenario, url, sample.page ? publicPage(sample.page, scenario, url) : null)
export const knownRf1 = (sample: Rf1Sample, scenario: Scenario, url: string): Rf1Sample =>
  rf1With(sample, scenario, url, sample.page ? knownPage(sample.page, scenario, url) : null)

const RUNNABLE = ["classic", "module"]

const SHA256 = /^[0-9a-f]{64}$/
const wrongScript = () => new MeasurementError("a script has a form that is not one")

/** The digest of no byte at all. */
const EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
/** From how many bytes on a copy takes one more bit with the fixed codes, above the 12 of the shortest ones. */
const LONGER_COPIES = [11, 19, 35, 67, 115, 131]
/**
 * Whether a size is not below what any gzip can give for so many bytes: 18 of its frame, and then the fewest bits
 * of a first letter and of copies, which give 258 bytes each at most. With the fixed codes that is 18 bits, 13 for
 * each whole copy and what the rest takes, as one or two letters or as a copy: a stream can have just that. The
 * other term, 107 bits and 2 for each copy, is not what every block with codes of its own takes: one with only
 * short copies may start with less. Only the least of the two is a floor, for any blocks together, and where it is
 * the second one some sizes at it may not be reached. The proof is in `aicontext/testes.md`. It comes from the
 * format, and not from a version of the compressor. There is no upper limit: Node promises none, and a size that is
 * too large hides nothing from the budget.
 */
const canCompressTo = (bytes: number, gzip: number): boolean => {
  if (bytes === 0) return gzip === 20
  const rest = (bytes - 1) % 258
  const whole = (bytes - 1 - rest) / 258
  const longer = LONGER_COPIES.filter((least) => rest >= least).length
  const fixed = 18 + 13 * whole + (rest < 3 ? 8 * rest : 12 + longer)
  const dynamic = 107 + 2 * (whole + (rest > 0 ? 1 : 0))
  return gzip >= 18 + Math.ceil(Math.min(fixed, dynamic) / 8)
}

/**
 * A script is told by its address, its size and its digest, which the comparison needs whole. One that
 * has another form is not a measurement, so it ends the sample instead of being told as another one.
 */
const script = <T extends ScriptBytes>(entry: T, valid: boolean): ScriptBytes => {
  const { bytes, gzip, sha256 } = entry
  // A size that is too small would hide a part of the script from the budget, and a negative one a part of
  // another script.
  const sized =
    isCount(bytes) &&
    isCount(gzip) &&
    canCompressTo(bytes, gzip) &&
    (bytes === 0) === (sha256 === EMPTY)
  if (!valid || !sized || typeof sha256 !== "string" || !SHA256.test(sha256)) throw wrongScript()
  return { bytes, gzip, sha256 }
}

const FILES = ["own", "foreign"] as const
const DOCUMENTS = [...FILES, "data", "blob", "other"] as const
/** Only a kind and digests: whatever the address is, nothing of it is here. */
const publicAddress = (
  { kind, sha256, transport }: ScriptAddress,
  kinds: readonly ScriptAddress["kind"][]
): ScriptAddress => {
  const known = kind === "none" ? sha256 === null : typeof sha256 === "string"
  if (!kinds.includes(kind) || !known || (sha256 !== null && !SHA256.test(sha256))) {
    throw wrongScript()
  }
  if (transport === undefined) return { kind, sha256 }
  // Only a file goes to the network.
  const isFile = FILES.some((one) => one === kind)
  if (typeof transport !== "string" || !SHA256.test(transport)) throw wrongScript()
  if (!isFile) throw wrongScript()
  return { kind, sha256, transport }
}
/** The address of what arrived, which has no fragment. */
const arrivalOf = (address: ScriptAddress): ScriptAddress => {
  if (address.transport !== undefined) throw wrongScript()
  return publicAddress(address, FILES)
}
/** Whether what goes to the network for the first one is the second one. */
const isSentTo = (address: ScriptAddress, arrival: ScriptAddress | undefined): boolean =>
  isDeepStrictEqual(transportOf(address), arrival)
const digest = (value: unknown): string => {
  if (typeof value !== "string" || !SHA256.test(value)) throw wrongScript()
  return value
}
const externalOf = (
  entry: ExternalScript,
  _: number,
  every: readonly ExternalScript[]
): ExternalScript => {
  const { received } = entry
  const address = arrivalOf(entry.address)
  // One that the browser had kept came before, maybe by another way: the same body at the same end.
  const came = every.some(
    (other) =>
      other.received > 0 &&
      isDeepStrictEqual(arrivalOf(other.address), address) &&
      other.sha256 === entry.sha256 &&
      other.textSha256 === entry.textSha256 &&
      other.bytes === entry.bytes &&
      other.gzip === entry.gzip
  )
  // Nothing but the bytes says what a module reads.
  const isRead = every.every(
    (other) => other.sha256 !== entry.sha256 || other.moduleTextSha256 === entry.moduleTextSha256
  )
  return {
    address,
    from: entry.from.map(arrivalOf),
    received,
    textSha256: digest(entry.textSha256),
    moduleTextSha256: digest(entry.moduleTextSha256),
    ...script(entry, isCount(received) && came && isRead),
  }
}
const declaredOf = ({ position, type, address }: DeclaredTag): DeclaredTag => {
  if (!isCount(position) || !RUNNABLE.includes(type)) throw wrongScript()
  return { position, type, address: publicAddress(address, [...DOCUMENTS, "bare"]) }
}
/** One of the files that arrived, and a single one: by its address, its way, its body and its code. */
const arrivedOf = (
  external: readonly ExternalScript[],
  file: ArrivedFile
): { readonly told: ArrivedFile; readonly arrival: ExternalScript } => {
  const told = {
    address: arrivalOf(file.address),
    from: file.from.map(arrivalOf),
    sha256: file.sha256,
    textSha256: file.textSha256,
  }
  const same = external.filter(({ address, from, sha256, textSha256 }) =>
    isDeepStrictEqual({ address, from, sha256, textSha256 }, told)
  )
  const [arrival] = same
  if (!arrival || same.length !== 1) throw wrongScript()
  return { told, arrival }
}
const runOf =
  (external: readonly ExternalScript[]) =>
  ({ address, file, textSha256, classic, module }: FileRun): FileRun => {
    if (!isCount(classic) || !isCount(module) || classic + module === 0) throw wrongScript()
    const { told: ran, arrival } = arrivedOf(external, file)
    const told = { address: publicAddress(address, FILES), file: ran }
    // The browser names a classic script by where its way began, and a module by where it ended.
    const { address: end, from } = told.file
    if (classic > 0 && !isSentTo(told.address, from[0] ?? end)) throw wrongScript()
    if (module > 0 && !isSentTo(told.address, end)) throw wrongScript()
    // What ran is told apart from the file, and has to be the code of that file in each mode that it ran.
    if (classic > 0 && textSha256 !== arrival.textSha256) throw wrongScript()
    if (module > 0 && textSha256 !== arrival.moduleTextSha256) throw wrongScript()
    return { ...told, textSha256, classic, module }
  }
/** With the steps of the way of its file, in their order, each of them with what only the document knows. */
const askedOf =
  (external: readonly ExternalScript[]) =>
  ({ way, file, times, ahead }: AskedFile): AskedFile => {
    const { told } = arrivedOf(external, file)
    const arrivals = [...told.from, told.address]
    if (way.length !== arrivals.length) throw wrongScript()
    if (!isCount(times) || !isCount(ahead) || times + ahead === 0) throw wrongScript()
    const steps = way.map((address) => publicAddress(address, FILES))
    if (!steps.every((step, index) => isSentTo(step, arrivals[index]))) throw wrongScript()
    return { way: steps, file: told, times, ahead }
  }
const writtenOf =
  (types: readonly string[], most: number) =>
  (entry: InlineScript): InlineScript => {
    const { position, type, runs } = entry
    // A script of the document runs once, or not at all, and a data block never.
    const valid = isCount(position) && types.includes(type) && isCount(runs) && runs <= most
    return { position, type, runs, ...script(entry, valid) }
  }
const addedOf =
  (inFrame: boolean) =>
  (entry: AddedScript): AddedScript => {
    const { type } = entry
    // The page itself has a place for what is in its document. A frame has only its address.
    const kinds = [...(inFrame ? FILES : []), "data", "blob", "other", "none"] as const
    const address = publicAddress(entry.address, kinds)
    return { type, address, ...script(entry, RUNNABLE.includes(type)) }
  }
const documentsOf = (
  documents: readonly DocumentScripts[],
  external: readonly ExternalScript[]
): DocumentScripts[] => {
  const told = documents.map(({ frame, files, asked, added }) => ({
    frame: frame === null ? null : publicAddress(frame, DOCUMENTS),
    files: files.map(runOf(external)),
    asked: asked.map(askedOf(external)),
    added: added.map(addedOf(frame !== null)),
  }))
  const requests = told.flatMap(({ asked }) => asked)
  const isTold = (file: ArrivedFile) => (one: AskedFile) => isDeepStrictEqual(one.file, file)
  if (
    // There is a single page, and a frame is only here for what it has.
    told.filter(({ frame }) => frame === null).length !== 1 ||
    told.some(
      ({ frame, files, asked, added }) =>
        frame !== null && files.length + asked.length + added.length === 0
    ) ||
    told.some(
      ({ files, asked }) =>
        files.some((run, index) => files.slice(0, index).some(sameRun(run))) ||
        asked.some((one, index) => asked.slice(0, index).some(sameWay(one))) ||
        // A document that ran a file that moved went there, and its modules say where they ended.
        files.some(({ address, file, module }) => {
          const own = asked.filter(isTold(file))
          const ended = own.some(({ way }) => isDeepStrictEqual(way.at(-1), address))
          return file.from.length > 0 && (own.length === 0 || (module > 0 && !ended))
        })
    ) ||
    // Somebody asked for each body that came, as many times as it did.
    external.some(({ address, from, sha256, textSha256, received }) => {
      const own = requests.filter(isTold({ address, from, sha256, textSha256 }))
      return own.reduce((total, { times, ahead }) => total + times + ahead, 0) < received
    })
  ) {
    throw wrongScript()
  }
  return told
}
/** A document tells each file once for each address and code that it had there. */
const sameRun = (left: FileRun) => (right: FileRun) =>
  isDeepStrictEqual(
    [left.address, left.file, left.textSha256],
    [right.address, right.file, right.textSha256]
  )
const sameWay = (left: AskedFile) => (right: AskedFile) =>
  isDeepStrictEqual([left.way, left.file], [right.way, right.file])

/** An address goes to the network in a single way, and what goes there has no fragment of its own. */
const isCoherent = (addresses: readonly ScriptAddress[]): boolean => {
  const transports = new Map<string, string | undefined>()
  for (const address of addresses) {
    const key = labelOf(address)
    if (transports.has(key) && transports.get(key) !== address.transport) return false
    transports.set(key, address.transport)
  }
  return addresses.every((address) => transports.get(labelOf(transportOf(address))) === undefined)
}

const rf2With = (
  sample: Rf2Scripts,
  scenario: Scenario,
  url: string,
  page: PageEvidence | null
): Rf2Sample => {
  const { missing, unmeasured } = sample
  if (!unmeasured.every((kind) => typeof kind === "string" && Object.hasOwn(UNMEASURED, kind))) {
    throw wrongScript()
  }
  const external = sample.external.map(externalOf)
  const inline = sample.inline.map(writtenOf(RUNNABLE, 1))
  const declared = sample.declared.map(declaredOf)
  const documents = documentsOf(sample.documents, external)
  const inert = sample.inert.map(writtenOf(INERT_TYPES, 0))
  const absent = missing.map((address) => publicAddress(address, [...DOCUMENTS, "bare"]))
  // Every script of the document has a place of its own, whatever it is.
  const places = [...inline, ...declared, ...inert].map(({ position }) => position)
  const addresses = [
    ...external.flatMap(({ address, from }) => [address, ...from]),
    ...declared.map(({ address }) => address),
    ...documents.flatMap(({ frame, files, asked, added }) => [
      ...(frame ? [frame] : []),
      ...[...files, ...added].map(({ address }) => address),
      ...asked.flatMap(({ way }) => way),
    ]),
    ...absent,
  ]
  if (new Set(places).size !== places.length || !isCoherent(addresses)) throw wrongScript()
  const bodies = bodiesIn({ external, inline, documents, inert })
  if (conflictsOf(bodies).size > 0) throw wrongScript()
  return {
    id: scenario.id,
    requestedUrl: oneOf(sample.requestedUrl, [url]),
    ...{ external, inline, declared, documents, inert },
    missing: absent,
    unmeasured: [...unmeasured],
    page,
  }
}
export const publicRf2 = (sample: Rf2Capture, scenario: Scenario, url: string): Rf2Sample =>
  rf2With(sample, scenario, url, sample.page ? publicPage(sample.page, scenario, url) : null)
export const knownRf2 = (sample: Rf2Sample, scenario: Scenario, url: string): Rf2Sample =>
  rf2With(sample, scenario, url, sample.page ? knownPage(sample.page, scenario, url) : null)

const ROUTES = ["home_en", "home_pt_br", "not_found"] satisfies readonly PageRoute[]

export const publicRum = (proof: RumProof, scenario: Scenario, url: string): RumProof => ({
  id: scenario.id,
  requestedUrl: oneOf(proof.requestedUrl, [url]),
  sent: whole(proof.sent),
  refused: whole(proof.refused),
  build: shaped(proof.build, BUILD),
  route: oneOf(proof.route, [routeForPath(scenario.path), ...ROUTES]),
  theme: oneOf(proof.theme, ["light", "dark"]),
  profile: oneOf(proof.profile, ["mobile", "desktop"]),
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
