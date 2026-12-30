import type { Runs } from "./samples.ts"
import type { ExecutedScript } from "./watch-execution.ts"
import type { ReceivedScript } from "./watch-scripts.ts"

export const isFile = (address: string): boolean => /^https?:/i.test(address)
/** The part after it is never asked for. */
export const withoutHash = (address: string): string =>
  isFile(address) ? address.replace(/#.*$/, "") : address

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
/** A script that ran, with the one of the document that is in its place. */
export type PlacedScript = ExecutedScript & { readonly place: number | undefined }

export interface FileOrigin {
  readonly url: string
  readonly addresses: ReadonlySet<string>
  readonly text: string
  readonly body: Buffer
  /** Bodies that came for it, and not the ones that the browser had kept. */
  received: number
  runs: Runs
}

export const runsOf = (module: boolean, times: number): Runs => ({
  classic: module ? 0 : times,
  module: module ? times : 0,
})

/**
 * Gives each script that ran to a single origin: a file, by its address and what was received there; a
 * script written in the page, by its place; or the page itself, which added it. One that has none of the
 * three for certain is only counted in `untraced`, and one that was read and never evaluated in `idle`,
 * as the modules of a graph that failed. Both refuse the sample.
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
  const files: (FileOrigin & { addresses: Set<string> })[] = []
  for (const { url, addresses, text, body, kept } of received) {
    let file = files.find((known) => known.url === withoutHash(url) && known.body.equals(body))
    if (!file) {
      file = {
        url: withoutHash(url),
        addresses: new Set(),
        text,
        body,
        received: 0,
        runs: runsOf(false, 0),
      }
      files.push(file)
    }
    for (const address of addresses) file.addresses.add(withoutHash(address))
    if (!kept) file.received += 1
  }
  // A browser without a history cannot keep what it never received.
  untraced += files.filter((file) => file.received === 0).length

  const runs = new Map(written.map(({ position }) => [position, 0]))
  const added: ExecutedScript[] = []
  for (const script of executed) {
    const address = withoutHash(script.address)
    const { module, times } = script
    if (times === 0) {
      idle += 1
    } else if (script.text === undefined) {
      untraced += 1
    } else if (asked(address)) {
      const found = files.filter((file) => file.addresses.has(address) && file.text === script.text)
      const [file] = found
      if (file && found.length === 1) {
        const { classic, module: asModule } = runsOf(module, times)
        file.runs = { classic: file.runs.classic + classic, module: file.runs.module + asModule }
      } else untraced += 1
    } else if (script.main && isFile(address)) {
      // The parser of the page ran it, whatever address the page has by then.
      const own = written.find(({ position }) => position === script.place)
      const first = own && runs.get(own.position) === 0 && times === 1
      if (own?.text === script.text && first) runs.set(own.position, 1)
      else untraced += 1
    } else added.push(...Array.from({ length: times }, () => script))
  }
  return { files, added, untraced, idle, runsAt: (position: number) => runs.get(position) ?? 0 }
}
