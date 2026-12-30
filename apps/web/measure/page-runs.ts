import { type Arrival, type DocumentOfRuns, originOf, type Run } from "./candidates.ts"
import type { ArrivedFile, DocumentScripts, Rf2Sample, ScriptAddress } from "./samples.ts"
import { labelOf, transportOf } from "./script-names.ts"

// What the judge asks of a sample again, only with what the sample itself tells: it does not take the
// word of the collector that nothing is missing, nor the file that it gave to each run. It compares what
// was told, and does not prove that what was told is what happened.

const keyOf = ({ address, from, sha256, textSha256 }: ArrivedFile): string =>
  [...from, address].map(labelOf).concat(sha256, textSha256).join(" ")

interface Told extends Arrival {
  readonly key: string
}
/** The runs of a document with what they could be of, and the address that each module was asked for by. */
const readDocuments = ({ external, declared, documents }: Rf2Sample) => {
  const files = external.map(
    (file): Told => ({
      key: keyOf(file),
      addresses: [...file.from, file.address].map(labelOf),
      // By the code, as the browser tells what ran: its bytes only say which file it is.
      code: { classic: file.textSha256, module: file.moduleTextSha256 },
    })
  )
  const fragments = new Set(
    [
      ...declared.map(({ address }) => address),
      ...documents.flatMap(({ files: ran, asked }) => [
        ...ran.map(({ address }) => address),
        ...asked.flatMap(({ way }) => way),
      ]),
    ]
      .filter(({ transport }) => transport !== undefined)
      .map((address) => labelOf(transportOf(address)))
  )
  const tagsOfPage = new Set(
    declared.filter(({ type }) => type === "classic").map(({ address }) => labelOf(address))
  )
  return documents.map((document) => {
    const { frame, files: ran, asked, added } = document
    const runs = new Map<string, { run: Run; address: ScriptAddress; keys: Set<string> }>()
    for (const { address, file, textSha256, classic, module } of ran) {
      for (const [times, isModule] of [
        [classic, false],
        [module, true],
      ] as const) {
        if (times === 0) continue
        const name = labelOf(address)
        const id = JSON.stringify([name, isModule, textSha256])
        const known = runs.get(id)
        // Whatever file each of them says.
        runs.set(id, {
          address,
          keys: new Set([...(known?.keys ?? []), keyOf(file)]),
          run: {
            ...{ address: name, transport: labelOf(transportOf(address)), module: isModule },
            ...{ body: textSha256, times: (known?.run.times ?? 0) + times },
          },
        })
      }
    }
    const context: DocumentOfRuns<Told> = {
      requests: asked.flatMap(({ way, file, times, ahead }) => {
        const arrived = files.find(({ key }) => key === keyOf(file))
        return arrived ? [{ file: arrived, way: way.map(labelOf), times, ahead }] : []
      }),
      runs: [...runs.values()].map(({ run }) => run),
      tags: frame === null ? tagsOfPage : new Set(),
    }
    return {
      frame,
      added,
      runs: [...runs.values()].map(({ run, address, keys }) => {
        const { file, start } = originOf(run, context, files, fragments)
        const isKnown = start !== undefined && keys.size === 1 && keys.has(file?.key ?? "")
        return { ...run, label: labelOf(address), start: isKnown ? start : undefined }
      }),
    }
  })
}
type ReadDocument = ReturnType<typeof readDocuments>[number]

/**
 * Each tag of a classic script needs a run of the page of its own, and each different address of a module
 * needs one, which all its tags share. The run is in the way and by the address that the tag says.
 */
const unrunTags = (
  declared: Rf2Sample["declared"],
  page: ReadDocument | undefined
): Rf2Sample["declared"] => {
  const added = (type: DocumentScripts["added"][number]["type"]) =>
    (page?.added ?? [])
      .filter((entry) => entry.type === type)
      .map(({ address }) => labelOf(address))
  const runs = page?.runs ?? []
  // How many times each address ran, which may be more than a list can have.
  const classic = new Map<string, number>()
  for (const { address, times } of [
    ...runs.filter(({ module }) => !module),
    ...added("classic").map((address) => ({ address, times: 1 })),
  ]) {
    classic.set(address, (classic.get(address) ?? 0) + times)
  }
  const modules = new Set([
    ...runs.flatMap(({ module, start }) => (module && start !== undefined ? [start] : [])),
    ...added("module"),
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

export const runProblems = (sample: Rf2Sample): string[] => {
  const documents = readDocuments(sample)
  const missing = new Set(sample.missing.map(labelOf))
  return [
    ...documents.flatMap(({ runs }) =>
      runs
        .filter(({ start }) => start === undefined)
        .map(({ label }) => `the way of a run (${label}) is not known for certain`)
    ),
    ...unrunTags(
      sample.declared,
      documents.find(({ frame }) => frame === null)
    )
      // The collector already said the ones that it missed.
      .filter(({ address }) => !missing.has(labelOf(address)))
      .map(
        ({ position, type, address }) =>
          `script tag ${position} (${type}, ${labelOf(address)}) did not run in the page by its own address`
      ),
  ]
}
