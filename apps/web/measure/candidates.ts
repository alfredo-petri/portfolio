// Which file a run is of, among all that could be it. The collector asks it with the addresses that the
// browser tells, and the judge asks it again with the digests of the evidence, so that both mean the same.

/** A file that arrived, by the addresses that led to it on the network, ending in its own. */
export interface Arrival {
  readonly addresses: readonly string[]
  /**
   * What the browser reads in it, as the text or as its digest, and never the bytes that came. It may read
   * another code in each mode: only a classic script obeys the charset of its answer.
   */
  readonly code: Readonly<Record<"classic" | "module", string>>
}
/** How one document asked for a file: each address with its fragment, and how many times. */
export interface Request<F extends Arrival> {
  readonly file: F
  readonly way: readonly string[]
  readonly times: number
  /** The ones that only had it ready, which do not say that anything ran it. */
  readonly ahead: number
}
export interface Run {
  /** As the browser names it: where a module ended, and where the way of a classic script began. */
  readonly address: string
  /** The same one without its fragment. */
  readonly transport: string
  readonly module: boolean
  readonly body: string
  readonly times: number
}
/** What one document asked for and ran, and the addresses of its tags of classic scripts. */
export interface DocumentOfRuns<F extends Arrival> {
  readonly requests: readonly Request<F>[]
  readonly runs: readonly Run[]
  readonly tags: ReadonlySet<string>
}
export interface Origin<F> {
  /** The only one that arrived and could be it, also when its way is not known. */
  readonly file?: F
  /** The address that it was asked for by. Without it, nobody knows which way the run is of. */
  readonly start?: string
}

const codeOf = ({ code }: Arrival, module: boolean): string => (module ? code.module : code.classic)
const endOf = (addresses: readonly string[], module: boolean): string | undefined =>
  module ? addresses.at(-1) : addresses[0]
const waysOf = (requests: readonly Request<Arrival>[]): number =>
  new Set(requests.map(({ way }) => way.join("\n"))).size
const sumOf = (values: readonly { readonly times: number }[]): number =>
  values.reduce((total, { times }) => total + times, 0)

/**
 * The file and the start of a run, from every request of its document that could explain it, whatever
 * file the run was given to. Either:
 * - its document proves it alone: all of those requests are of one file, none only had it ready, there is
 *   one for each run, and no run of the other mode could have used one of them. What other documents
 *   asked for then says nothing;
 * - or a single file arrived that could be it, and its document went there by a single way. One that asked
 *   for nothing had it from the browser: it has to be straight, or of a tag of the page.
 * `fragments` has the files that some address has with a fragment: the browser does not say which one it
 * gave to a run without a request. Anything else is not known, and no order says it.
 */
export const originOf = <F extends Arrival>(
  run: Run,
  { requests, runs, tags }: DocumentOfRuns<F>,
  files: readonly F[],
  fragments: ReadonlySet<string>
): Origin<F> => {
  const { address, transport, module, body, times } = run
  const possible = files.filter(
    (file) => codeOf(file, module) === body && endOf(file.addresses, module) === transport
  )
  const single = possible.length === 1 ? possible[0] : undefined
  const unknown: Origin<F> = single ? { file: single } : {}
  // A document has a single module for each address that the browser tells.
  const twins = runs.filter((other) => other.module && other.address === address)
  if (module && sumOf(twins) !== 1) return unknown

  const own = requests.filter(
    ({ file, way }) => codeOf(file, module) === body && endOf(way, module) === address
  )
  const [first] = own
  const start = module ? first?.way[0] : address
  const isShared = runs.some(
    (other) =>
      other.module !== module &&
      own.some(
        ({ file, way }) =>
          codeOf(file, other.module) === other.body && endOf(way, other.module) === other.address
      )
  )
  const isProven =
    own.every(({ file, ahead }) => file === first?.file && ahead === 0) &&
    sumOf(own) === times &&
    !isShared
  if (first && start !== undefined && isProven) return { file: first.file, start }

  if (!single) return unknown
  if (first) return waysOf(own) === 1 && start !== undefined ? { file: single, start } : unknown
  const isNamed = !fragments.has(transport) || (!module && tags.has(address))
  const isStraight = single.addresses.length === 1
  const isLed = !module && waysOf(requests.filter(({ file }) => file === single)) === 1
  return isNamed && (isStraight || isLed) ? { file: single, start: address } : unknown
}
