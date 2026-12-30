import type { ArrivedFile, DocumentScripts, FileRun, Rf2Sample, ScriptAddress } from "./samples.ts"
import { labelOf } from "./script-names.ts"

// What the judge asks of a sample again, only with what the sample itself tells: it does not take the
// word of the collector that nothing is missing. It compares what was told, and does not prove that what
// was told is what happened.

const isSame = (left: ScriptAddress | undefined, right: ScriptAddress): boolean =>
  left !== undefined && labelOf(left) === labelOf(right)
const keyOf = ({ address, from, sha256 }: ArrivedFile): string =>
  [...from, address].map(labelOf).concat(sha256).join(" ")
const waysTo = ({ moved }: DocumentScripts, { file }: FileRun) =>
  moved.filter((one) => keyOf(one.file) === keyOf(file))

/**
 * The address that a module was asked for by, or nothing when it may be more than one. The browser tells
 * where a module ended, and a document has a single one that it tells by that address.
 */
const startOf = (document: DocumentScripts, run: FileRun): ScriptAddress | undefined => {
  const twins = document.files.filter(
    ({ address, module }) => module > 0 && isSame(address, run.address)
  )
  if (twins.length !== 1 || run.module !== 1) return undefined
  if (run.file.from.length === 0) return run.address
  const [way, ...others] = waysTo(document, run).filter((one) =>
    isSame(one.way.at(-1), run.address)
  )
  return others.length === 0 ? way?.way[0] : undefined
}

/**
 * Whether the way of a classic script is known, which the browser tells by where it began: a single one
 * from there, or as many requests as runs. A tag of the page may have no request of its own when the
 * browser had the file by then, and then the file has a single way.
 */
const isClassicKnown = (
  document: DocumentScripts,
  run: FileRun,
  declared: Rf2Sample["declared"]
): boolean => {
  if (run.file.from.length === 0) return true
  const ways = waysTo(document, run)
  const own = ways.filter(({ way }) => isSame(way[0], run.address))
  if (own.length > 0) {
    return own.length === 1 || own.reduce((total, { times }) => total + times, 0) === run.classic
  }
  const isTag = declared.some(
    ({ type, address }) => type === "classic" && isSame(address, run.address)
  )
  return document.frame === null && isTag && ways.length === 1
}

/**
 * Each tag of a classic script needs a run of the page of its own, and each different address of a module
 * needs one, which all its tags share. The run is in the way and by the address that the tag says.
 */
const unrunTags = ({ declared, documents }: Rf2Sample): Rf2Sample["declared"] => {
  const page = documents.find(({ frame }) => frame === null)
  if (!page) return declared
  const added = (type: string) => page.added.filter((entry) => entry.type === type)
  // How many times each address ran, which may be more than a list can have.
  const classic = new Map<string, number>()
  for (const { address, times } of [
    ...page.files.map((run) => ({ address: run.address, times: run.classic })),
    ...added("classic").map(({ address }) => ({ address, times: 1 })),
  ]) {
    classic.set(labelOf(address), (classic.get(labelOf(address)) ?? 0) + times)
  }
  const modules = new Set([
    ...page.files.flatMap((run) => {
      const start = run.module > 0 && startOf(page, run)
      return start ? [labelOf(start)] : []
    }),
    ...added("module").map(({ address }) => labelOf(address)),
  ])
  const used = new Map<string, number>()
  return declared.filter(({ type, address }) => {
    const label = labelOf(address)
    if (type === "module") return !modules.has(label)
    const needed = (used.get(label) ?? 0) + 1
    used.set(label, needed)
    return needed > (classic.get(label) ?? 0)
  })
}

export const runProblems = (sample: Rf2Sample): string[] => [
  ...sample.documents.flatMap((document) =>
    document.files
      .filter(
        (run) =>
          (run.module > 0 && !startOf(document, run)) ||
          (run.classic > 0 && !isClassicKnown(document, run, sample.declared))
      )
      .map(({ address }) => `the way of a run (${labelOf(address)}) is not known for certain`)
  ),
  ...unrunTags(sample)
    // The collector already said the ones that it missed.
    .filter(({ address }) => !sample.missing.some((one) => isSame(one, address)))
    .map(
      ({ position, type, address }) =>
        `script tag ${position} (${type}, ${labelOf(address)}) did not run in the page by its own address`
    ),
]
