import { originOf, type Request, type Run } from "./candidates.ts"
import type { Modes } from "./samples.ts"
import type { ExecutedScript, RequestedScript } from "./watch-execution.ts"
import type { DeclaredScript, ReceivedScript } from "./watch-scripts.ts"

export const isFile = (address: string): boolean => /^https?:/i.test(address)
/** The part after it is never asked for, and still makes another module. */
export const withoutHash = (address: string): string =>
  /^(?:https?|data|blob):/i.test(address) ? address.replace(/#.*$/s, "") : address

const MARKS = { "utf-8": [0xef, 0xbb, 0xbf], "utf-16be": [0xfe, 0xff], "utf-16le": [0xff, 0xfe] }

/**
 * The body of a classic script as the browser reads it: by its mark, or else as its answer says. Without
 * any of them the browser takes the charset of the tag or of the document, and this one takes UTF-8.
 */
export const textOf = (type: string | undefined, body: Buffer): string => {
  const marked = Object.entries(MARKS).find(([, mark]) =>
    mark.every((byte, at) => body[at] === byte)
  )
  const charset = marked?.[0] ?? /;\s*charset="?([^\s;"]+)/i.exec(type ?? "")?.[1]
  try {
    return new TextDecoder(charset).decode(body)
  } catch {
    return new TextDecoder().decode(body)
  }
}

/** The same body as the browser reads it in a module, which is always UTF-8, whatever anything says. */
export const moduleTextOf = (body: Buffer): string => new TextDecoder().decode(body)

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

/** All that is the same in both lists, however many times each has it, leaves nothing here. */
const without = (values: readonly string[], others: readonly string[]): string[] => {
  const rest = [...values]
  for (const other of others) {
    const index = rest.indexOf(other)
    if (index >= 0) rest.splice(index, 1)
  }
  return rest
}

/**
 * The addresses that each script surely had, one for each time that it ran, or nothing when the browser
 * does not tell. It gives the modules that share a body the fragment of the first one, even in another
 * document, and never gives one to a classic script. So:
 * - a module had the address that the browser says only if it is the single one with it in its document,
 *   which has a single module for each address, and, once any fragment is known for that file, if that
 *   document got that same body from that same address;
 * - a classic script of a file with a fragment had the ones of the tags of the page, if they are all that
 *   ran and all of them have the same body, or else the ones that its document asked for, if there is one
 *   request with the same body for each time that a body ran.
 * No order says anything: scripts with the same body share the addresses of that body. A request that
 * failed, or that only had the file ready, is of no script.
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
  const asModule = new Map(
    requested.map((request) => [request, request.body && moduleTextOf(request.body)])
  )
  // An address that is not of a file has a single body.
  const sameBody = (request: RequestedScript, { address, module, text }: ExecutedScript) => {
    const read = module ? asModule.get(request) : request.text
    return !isFile(address) || (read !== undefined && read === text)
  }
  const arrived = requested.filter(({ ahead, failed }) => !ahead && !failed)

  const isSure = (script: ExecutedScript): boolean => {
    const { address, document } = script
    const twins = executed.filter(
      (other) => other.module && other.document === document && other.address === address
    )
    return (
      timesOf(twins) === 1 &&
      (!withFragment.has(withoutHash(address)) ||
        requested.some(
          (request) =>
            !request.failed &&
            request.document === document &&
            lastOfWay(request) === address &&
            sameBody(request, script)
        ))
    )
  }

  /** The addresses for all the classic scripts of a file in one document, by their body. */
  const shared = new Map<string, Map<string, string[]> | undefined>()
  const shareOut = ({ address, document, frame }: ExecutedScript) => {
    const ran = executed.filter(
      (other) =>
        !other.module && other.times > 0 && other.document === document && other.address === address
    )
    const bodies = new Set(ran.map(({ text }) => text ?? ""))
    // Each module that ran takes its own request, and one that could be of several takes none for certain.
    let own = arrived.filter((request) => request.document === document)
    for (const script of executed) {
      if (!script.module || script.times === 0 || script.document !== document) continue
      const its = own.filter(
        (request) => lastOfWay(request) === script.address && sameBody(request, script)
      )
      if (new Set(its.map(firstOfWay)).size > 1) return undefined
      own = own.filter((request) => request !== its[0])
    }
    own = own.filter((request) => withoutHash(firstOfWay(request)) === address)
    const firsts = own.map(firstOfWay)

    const tags = declared.filter((tag) => !tag.module && withoutHash(tag.address) === address)
    const written = tags.map((tag) => tag.address)
    const only = ran[0]
    if (
      frame === null &&
      only &&
      written.length === timesOf(ran) &&
      bodies.size === 1 &&
      without(firsts, written).length === 0 &&
      own.every((request) => sameBody(request, only))
    ) {
      return new Map([[only.text ?? "", written.toSorted()]])
    }
    const pairs = new Map<string, string[]>()
    for (const text of bodies) {
      const scripts = ran.filter((script) => (script.text ?? "") === text)
      const requests = own.filter((request) => scripts.some((script) => sameBody(request, script)))
      if (requests.length !== timesOf(scripts)) return undefined
      pairs.set(text, requests.map(firstOfWay).sort())
    }
    return own.length === timesOf(ran) ? pairs : undefined
  }

  return executed.map((script) => {
    const { address, document, module, times, text } = script
    const plain = Array.from({ length: times }, () => address)
    if (times === 0 || !hasAddress(script)) return plain
    if (module) return isSure(script) ? plain : undefined
    if (!withFragment.has(address)) return plain
    const key = `${document} ${address}`
    if (!shared.has(key)) shared.set(key, shareOut(script))
    return shared
      .get(key)
      ?.get(text ?? "")
      ?.splice(0, times)
  })
}

/**
 * The declared scripts that did not surely run. Each module needs a run of its own, with its address or
 * with the one that its request was sent to, and each tag of a classic script one with its own address:
 * what another address ran proves nothing of this one.
 */
export const unprovenOf = (
  declared: readonly DeclaredScript[],
  executed: readonly PlacedScript[],
  requested: readonly RequestedScript[]
): string[] => {
  const page = executed.filter(({ frame }) => frame === null)
  const hadBy = (module: boolean) =>
    page.filter((script) => script.module === module).flatMap(({ had }) => had ?? [])
  const ran = new Set(hadBy(true))
  const addresses = [...new Set(declared.filter(({ module }) => module).map((tag) => tag.address))]
  const proofs = addresses.map((address) => {
    const way = requested.find(
      (request) => request.frame === null && !request.failed && firstOfWay(request) === address
    )
    const last = way ? lastOfWay(way) : address
    return ran.has(last) ? last : undefined
  })
  const classic = declared.filter(({ module }) => !module).map((tag) => tag.address)
  return [
    ...addresses.filter(
      (_, index) =>
        proofs[index] === undefined || proofs.filter((proof) => proof === proofs[index]).length > 1
    ),
    ...without(classic, hadBy(false)),
  ]
}

/** A file that ran in one document, by the address that it had there, with the code that ran. */
export type AddressRuns = Modes & { readonly address: string; readonly text: string }
/** How a document asked for a file, and whether it only had it ready. */
interface WayToFile {
  readonly way: readonly string[]
  readonly ahead: boolean
  readonly file: FileOrigin
}
/** What one document ran. `frame` is the address of a frame, and nothing for the page itself. */
export interface DocumentRuns {
  readonly frame: string | null
  /** By the address and the code of the run: each mode may have read another one in the same file. */
  readonly files: Map<FileOrigin, Map<string, AddressRuns>>
  /** How it asked for each file, once for each request. */
  readonly asked: WayToFile[]
  readonly added: { readonly address: string; readonly module: boolean; readonly text: string }[]
}

export interface FileOrigin {
  /** The one that was asked for and the ones that it was sent to, ending in the one of the file. */
  readonly addresses: readonly string[]
  /** As a classic script reads it, and as a module does. */
  readonly text: string
  readonly moduleText: string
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
 * A file is only known by all that could be it (candidates.ts), and one that arrived has its request.
 */
export const originsOf = ({
  declared,
  executed,
  requested,
  received,
  asked,
  written,
}: {
  readonly declared: readonly DeclaredScript[]
  readonly executed: readonly PlacedScript[]
  readonly requested: readonly RequestedScript[]
  readonly received: readonly ReceivedScript[]
  readonly asked: (address: string) => boolean
  readonly written: readonly WrittenScript[]
}) => {
  let untraced = 0
  let idle = 0
  const files: FileOrigin[] = []
  for (const { addresses: way, text, body, kept, inPage } of received) {
    const addresses = way.map(withoutHash)
    // Another way to the same file is another one, and so is another code of the same bytes.
    let file = files.find(
      (known) =>
        known.addresses.join("\n") === addresses.join("\n") &&
        known.text === text &&
        known.body.equals(body)
    )
    if (!file) {
      file = { addresses, text, moduleText: moduleTextOf(body), body, received: 0, inPage: false }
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
          other.received > 0 &&
          lastOf(other) === lastOf(file) &&
          other.text === file.text &&
          other.body.equals(file.body)
      )
  ).length

  const runs = new Map(written.map(({ position }) => [position, 0]))
  // The page is always there, even if it ran nothing.
  const page: DocumentRuns = { frame: null, files: new Map(), asked: [], added: [] }
  const documents = new Map<string, DocumentRuns>()
  const documentOf = ({
    frame,
    document,
  }: Pick<ExecutedScript, "frame" | "document">): DocumentRuns => {
    if (frame === null) return page
    const known = documents.get(document) ?? { frame, files: new Map(), asked: [], added: [] }
    documents.set(document, known)
    return known
  }
  for (const { way, body, text, failed, ahead, ...request } of requested) {
    if (failed || !isFile(way[0] ?? "")) continue
    const addresses = way.map(withoutHash).join("\n")
    const same = files.filter((file) => file.addresses.join("\n") === addresses)
    // The browser may only say that what it had before is still good.
    const found = body ? same.filter((file) => file.text === text && file.body.equals(body)) : same
    const [file] = found
    if (file && found.length === 1) documentOf(request).asked.push({ way, ahead, file })
    // One that did not move and that nothing arrived for is already missing.
    else if (way.length > 1 || same.length > 0) untraced += 1
  }
  // Something arrived, and the browser did not say who asked for it.
  const every = [page, ...documents.values()].flatMap(({ asked: own }) => own)
  untraced += files.filter(
    (file) => every.filter((request) => request.file === file).length < file.received
  ).length

  /** What ran of a file, by its document and by each address that it had there. */
  const ofFiles = new Map<DocumentRuns, Map<string, Run>>()
  for (const script of executed) {
    const address = withoutHash(script.address)
    const { module, times, had, text } = script
    if (times === 0) {
      idle += 1
    } else if (text === undefined || had === undefined) {
      untraced += 1
    } else if (asked(address)) {
      const document = documentOf(script)
      const runs = ofFiles.get(document) ?? new Map<string, Run>()
      ofFiles.set(document, runs)
      for (const one of had) {
        const key = JSON.stringify([one, module, text])
        const before = runs.get(key)?.times ?? 0
        runs.set(key, {
          ...{ address: one, transport: address, module, body: text },
          times: before + 1,
        })
      }
    } else if (script.frame === null && isFile(address)) {
      // The parser of the page ran it, whatever address the page has by then.
      const own = written.find(({ position }) => position === script.place)
      const first = own && runs.get(own.position) === 0 && times === 1
      if (own?.text === text && first) runs.set(own.position, 1)
      else untraced += 1
    } else documentOf(script).added.push(...had.map((one) => ({ address: one, module, text })))
  }

  const arrivals = files.map((origin) => ({
    ...{ origin, addresses: origin.addresses },
    code: { classic: origin.text, module: origin.moduleText },
  }))
  const arrivalOf = new Map(arrivals.map((arrival) => [arrival.origin, arrival]))
  const fragments = new Set(
    [
      ...requested.flatMap(({ way }) => way),
      ...declared.map((tag) => tag.address),
      ...executed.map((script) => script.address),
    ]
      .filter((one) => one !== withoutHash(one))
      .map(withoutHash)
  )
  const tags = new Set(declared.filter(({ module }) => !module).map((tag) => tag.address))
  for (const [document, byAddress] of ofFiles) {
    const requests = document.asked.flatMap(
      ({ way, ahead, file }): Request<(typeof arrivals)[number]>[] => {
        const arrival = arrivalOf.get(file)
        return arrival ? [{ file: arrival, way, times: ahead ? 0 : 1, ahead: ahead ? 1 : 0 }] : []
      }
    )
    const context = {
      ...{ requests, runs: [...byAddress.values()] },
      tags: document === page ? tags : new Set<string>(),
    }
    for (const run of byAddress.values()) {
      const { file, start } = originOf(run, context, arrivals, fragments)
      if (start === undefined) untraced += 1
      // The only one that could be it is still told, although its way is not known.
      if (!file) continue
      const ran = document.files.get(file.origin) ?? new Map<string, AddressRuns>()
      document.files.set(file.origin, ran)
      const key = JSON.stringify([run.address, run.body])
      const before = ran.get(key) ?? runsOf(false, 0)
      const { classic, module } = runsOf(run.module, run.times)
      ran.set(key, {
        address: run.address,
        text: run.body,
        classic: before.classic + classic,
        module: before.module + module,
      })
    }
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
