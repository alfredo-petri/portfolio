import type { Modes } from "./samples.ts"
import type { ExecutedScript, RequestedScript } from "./watch-execution.ts"
import type { DeclaredScript, ReceivedScript } from "./watch-scripts.ts"

export const isFile = (address: string): boolean => /^https?:/i.test(address)
/** The part after it is never asked for, and still makes another module. */
export const withoutHash = (address: string): string =>
  /^(?:https?|data|blob):/i.test(address) ? address.replace(/#.*$/s, "") : address

/** The document as its parser reads it, which is how the browser counts lines and columns. */
export const parsedText = (html: string): string =>
  html.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")

/** Where in the document a place told by its line and column is, if there is one. */
export const offsetOf = (html: string, line: number, column: number): number | undefined => {
  let start = 0
  for (let left = line; left > 0; left--) {
    start = html.indexOf("\n", start) + 1
    if (start === 0) return undefined
  }
  return start + column <= html.length ? start + column : undefined
}

export interface WrittenScript {
  /** Among all the scripts of the document. */
  readonly position: number
  readonly text: string
}
/**
 * A script that ran, with the one of the document that is in its place and the addresses that it surely
 * had, one for each time.
 */
export type PlacedScript = ExecutedScript & {
  readonly place: number | undefined
  readonly had: readonly string[] | undefined
}

const lastOfWay = ({ way }: RequestedScript): string => way.at(-1) ?? ""
const firstOfWay = ({ way }: RequestedScript): string => way[0] ?? ""

/**
 * The addresses that each script surely had, one for each time that it ran, or nothing when the browser
 * does not tell. It gives the modules that share a body the fragment of the first one, even in another
 * document, and never gives one to a classic script. So:
 * - a module had the address that the browser says only if it is the single one with it in its document,
 *   which has a single module for each address, and, once any fragment is known for that file, if that
 *   document asked for that same address;
 * - a classic script of a file with a fragment had the ones that its document asked for, if there is one
 *   request for each time. The ones of the tags of the page are in `declared`, and here have none.
 */
export const surelyHad = (
  executed: readonly ExecutedScript[],
  requested: readonly RequestedScript[],
  declared: readonly DeclaredScript[]
): (readonly string[] | undefined)[] => {
  const said = [
    ...requested.flatMap(({ way }) => way),
    ...declared.map(({ address }) => address),
    ...executed.map(({ address }) => address),
  ]
  const withFragment = new Set(said.filter((one) => one !== withoutHash(one)).map(withoutHash))
  const asked = new Set(requested.flatMap(({ way }) => way.map(withoutHash)))
  const hasAddress = ({ address }: ExecutedScript) =>
    asked.has(withoutHash(address)) || /^(?:data|blob):/i.test(address)
  const timesOf = (scripts: readonly ExecutedScript[]) =>
    scripts.reduce((total, { times }) => total + times, 0)

  const same = (left: ExecutedScript, right: ExecutedScript) =>
    left.document === right.document && left.module === right.module
  const isSure = (script: ExecutedScript): boolean => {
    const { address, document } = script
    const twins = executed.filter((other) => same(script, other) && other.address === address)
    return (
      timesOf(twins) === 1 &&
      (!withFragment.has(withoutHash(address)) ||
        requested.some(
          (request) => request.document === document && lastOfWay(request) === address
        ))
    )
  }
  const given = new Map<string, string[]>()
  return executed.map((script) => {
    const { address, document, frame, module, times } = script
    const plain = Array.from({ length: times }, () => address)
    if (times === 0 || !hasAddress(script)) return plain
    if (module) return isSure(script) ? plain : undefined
    if (!withFragment.has(address)) return plain
    const twins = executed.filter((other) => same(script, other) && other.address === address)
    const tags = declared.filter((tag) => !tag.module && withoutHash(tag.address) === address)
    if (frame === null && tags.length === timesOf(twins)) return plain
    // The requests of its document for that address, without the ones of its modules.
    const modules = executed.filter((other) => other.document === document && other.module)
    const own = requested.filter(
      (request) =>
        request.document === document &&
        withoutHash(firstOfWay(request)) === address &&
        !modules.some((other) => other.times > 0 && other.address === lastOfWay(request))
    )
    if (own.length !== timesOf(twins)) return undefined
    const key = `${document} ${address}`
    const left = given.get(key) ?? own.map(firstOfWay).sort()
    given.set(key, left)
    return left.splice(0, times)
  })
}

/**
 * The declared modules that did not surely run. Each one needs a run of its own, with its address or with
 * the one that its request was sent to: what another address ran proves nothing of this one.
 */
export const unprovenOf = (
  declared: readonly DeclaredScript[],
  executed: readonly PlacedScript[],
  requested: readonly RequestedScript[]
): string[] => {
  const page = executed.filter(({ frame, module }) => frame === null && module)
  const ran = new Set(page.flatMap(({ had }) => had ?? []))
  const document = page[0]?.document
  const addresses = [...new Set(declared.filter(({ module }) => module).map((tag) => tag.address))]
  const proofs = addresses.map((address) => {
    const way = requested.find(
      (request) => request.document === document && firstOfWay(request) === address
    )
    const last = way ? lastOfWay(way) : address
    return ran.has(last) ? last : undefined
  })
  return addresses.filter(
    (_, index) =>
      proofs[index] === undefined || proofs.filter((proof) => proof === proofs[index]).length > 1
  )
}

/** A file that ran in one document, by the address that it had there. */
export type AddressRuns = Modes & { readonly address: string }
/** What one document ran. `frame` is the address of a frame, and nothing for the page itself. */
export interface DocumentRuns {
  readonly frame: string | null
  readonly files: Map<FileOrigin, Map<string, AddressRuns>>
  readonly added: { readonly address: string; readonly module: boolean; readonly text: string }[]
}

export interface FileOrigin {
  /** The one that was asked for and the ones that it was sent to, ending in the one of the file. */
  readonly addresses: readonly string[]
  readonly text: string
  readonly body: Buffer
  /** Bodies that came for it, and not the ones that the browser had kept. */
  received: number
  /** Whether the page itself asked for it, and not only a frame. */
  inPage: boolean
}

export const runsOf = (module: boolean, times: number): Modes => ({
  classic: module ? 0 : times,
  module: module ? times : 0,
})
/** What a document ran of a file, by any of its addresses. */
export const runsIn = ({ files }: DocumentRuns, file: FileOrigin): Modes =>
  [...(files.get(file)?.values() ?? [])].reduce<Modes>(
    (total, { classic, module }) => ({
      classic: total.classic + classic,
      module: total.module + module,
    }),
    runsOf(false, 0)
  )

const lastOf = ({ addresses }: FileOrigin): string => addresses.at(-1) ?? ""

/**
 * Gives each script that ran to a single origin: a file, by its address and what was received there; a
 * script written in the page, by its place; or the document itself, which added it. One that has none of
 * the three for certain, or whose address is not sure, is only counted in `untraced`, and one that was
 * read and never evaluated in `idle`, as the modules of a graph that failed. Both refuse the sample.
 */
export const originsOf = ({
  executed,
  received,
  asked,
  written,
}: {
  readonly executed: readonly PlacedScript[]
  readonly received: readonly ReceivedScript[]
  readonly asked: (address: string) => boolean
  readonly written: readonly WrittenScript[]
}) => {
  let untraced = 0
  let idle = 0
  const files: FileOrigin[] = []
  for (const { addresses: way, text, body, kept, inPage } of received) {
    const addresses = way.map(withoutHash)
    // Another way to the same file is another one.
    let file = files.find(
      (known) => known.addresses.join("\n") === addresses.join("\n") && known.body.equals(body)
    )
    if (!file) {
      file = { addresses, text, body, received: 0, inPage: false }
      files.push(file)
    }
    if (!kept) file.received += 1
    if (inPage) file.inPage = true
  }
  // A browser without a history cannot keep what it never received.
  untraced += files.filter(
    (file) =>
      !files.some(
        (other) =>
          other.received > 0 && lastOf(other) === lastOf(file) && other.body.equals(file.body)
      )
  ).length

  const runs = new Map(written.map(({ position }) => [position, 0]))
  // The page is always there, even if it ran nothing.
  const page: DocumentRuns = { frame: null, files: new Map(), added: [] }
  const documents = new Map<string, DocumentRuns>()
  const documentOf = ({ frame, document }: ExecutedScript): DocumentRuns => {
    if (frame === null) return page
    const known = documents.get(document) ?? { frame, files: new Map(), added: [] }
    documents.set(document, known)
    return known
  }
  for (const script of executed) {
    const address = withoutHash(script.address)
    const { module, times, had, text } = script
    if (times === 0) {
      idle += 1
    } else if (text === undefined || had === undefined) {
      untraced += 1
    } else if (asked(address)) {
      const found = files.filter((file) => file.addresses.includes(address) && file.text === text)
      const [file] = found
      if (file && found.length === 1) {
        const { files: ran } = documentOf(script)
        const runs = ran.get(file) ?? new Map<string, AddressRuns>()
        ran.set(file, runs)
        for (const one of had) {
          const before = runs.get(one) ?? runsOf(false, 0)
          const { classic, module: asModule } = runsOf(module, 1)
          runs.set(one, {
            address: one,
            classic: before.classic + classic,
            module: before.module + asModule,
          })
        }
      } else untraced += 1
    } else if (script.frame === null && isFile(address)) {
      // The parser of the page ran it, whatever address the page has by then.
      const own = written.find(({ position }) => position === script.place)
      const first = own && runs.get(own.position) === 0 && times === 1
      if (own?.text === text && first) runs.set(own.position, 1)
      else untraced += 1
    } else documentOf(script).added.push(...had.map((one) => ({ address: one, module, text })))
  }
  return {
    files,
    page,
    frames: [...documents.values()],
    untraced,
    idle,
    runsAt: (position: number) => runs.get(position) ?? 0,
  }
}
