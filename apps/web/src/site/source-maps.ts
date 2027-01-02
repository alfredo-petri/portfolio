import { closedError } from "../content/closed-error.ts"
import { unescaped, unescapedMarkup, writtenOffsets } from "../content/text-readings.ts"
import {
  attributeFragmentsIn,
  bareStyleUrlAt,
  dataBytes,
  occurrenceOf,
  textsAroundData,
  writtenDataUrlsIn,
} from "./data-urls.ts"

export const SOURCE_MAP_PROBLEM = "Source maps could not be safely checked"

// Shared across the roots of one inspection, including decoded text and empty entries.
const LIMITS = { depth: 12, bytes: 24 * 1024 * 1024, branches: 8192 }
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const DIRECTIVE = /[#@][ \t]*sourceMappingURL[ \t]*=[ \t]*/.source
const MAP_START = new RegExp(`${DIRECTIVE}(?=[dD][aA][tT][aA]:)`, "y")
/** How a directive opens its comment, which tells whether the first "*" and "/" close it. */
type Comment = "//" | "/*"
const URL_ENDS: Readonly<Record<Comment, RegExp>> = {
  "//": /[\0 \t\n\f\r\u2028\u2029"'`\\<>]/g,
  "/*": /[\0 \t\n\f\r\u2028\u2029"'`\\<>]|\*\//g,
}
const mapUrlEnd = (text: string, start: number, comment: Comment): number => {
  URL_ENDS[comment].lastIndex = start
  return URL_ENDS[comment].exec(text)?.index ?? text.length
}
const LINE_END = /[\r\n\u2028\u2029]/g
const PATTERN_END = /[\r\n\u2028\u2029]/
const COMMENT_OPEN = new RegExp(String.raw`\/([/*])${DIRECTIVE}(?=[dD][aA][tT][aA]:)`, "g")
const CONTROL = new Set(["if", "for", "while", "with"])
const WORD = /[$\u200c\u200d\p{ID_Continue}]+/uy
const MODIFIERS = new Set(["export", "default", "async"])
const BEFORE_STATEMENT = new Set(["else", "do"])
const BEFORE_OPERAND = new Set([
  ...["return", "throw", "case", "default", "typeof", "void", "delete", "new"],
  ...["in", "instanceof", "await", "yield"],
])
const OPERATORS = ",[&|?:=+-*/%<>~^"
const CSS_WEB_URL = /^(?:https?:\/\/|data:)/i

type InlineMap = { readonly url: string; readonly comment: Comment }
type InlineMaps = { urls: readonly InlineMap[]; residue: string }
type Brace = "block" | "value" | "interpolation"
type Paren = "control" | "function" | "call"
/** What the next token can be. A slash starts a regex unless an operator is expected. */
type Position = "statement" | "operand" | "operator"

const afterEscape = (text: string, at: number): number =>
  text[at + 1] === "\r" && text[at + 2] === "\n" ? at + 3 : at + 2

const afterQuote = (text: string, at: number, quote: string): number => {
  for (let pos = at + 1; pos < text.length; ) {
    const char = text.charAt(pos)
    if (char === quote || char === "\n" || char === "\r") return pos + 1
    pos = char === "\\" ? afterEscape(text, pos) : pos + 1
  }
  return text.length
}

const afterSign = (text: string, at: number, position: Position): Position => {
  const sign = text.charAt(at)
  if (sign === ";") return "statement"
  // A TypeScript source can have "!" after a value, where it does not negate what follows.
  if (sign === "!") return position === "operator" ? "operator" : "operand"
  // A percentage of CSS is a value, and "</" closes a tag of JSX.
  if (sign === "%" && /\d/.test(text.charAt(at - 1))) return "operator"
  if (sign === "<" && text[at + 1] === "/") return "operator"
  return OPERATORS.includes(sign) ? "operand" : "operator"
}

const afterWord = (word: string, position: Position): Position => {
  if (BEFORE_STATEMENT.has(word)) return "statement"
  // Right after a value, "of" is the one of a loop. In any other place it is a name.
  const isLoop = word === "of" && position === "operator"
  return isLoop || BEFORE_OPERAND.has(word) ? "operand" : "operator"
}

// In an expression that starts with a regex, its punctuation does not open a string.
const afterPattern = (text: string, at: number): number => {
  let inClass = false
  for (let pos = at + 1; pos < text.length; pos += 1) {
    const char = text.charAt(pos)
    if (PATTERN_END.test(char)) return pos
    if (char === "\\") pos += 1
    else if (char === "[") inClass = true
    else if (char === "]") inClass = false
    else if (char === "/" && !inClass) return pos + 1
  }
  return text.length
}

/** Read comment openings outside strings and template text. NUL ends every lexical context. */
export const inlineMapsIn = (text: string): InlineMaps => {
  if (!text.includes("sourceMappingURL")) return { urls: [], residue: text }
  const urls: InlineMap[] = []
  const residues: string[] = []
  for (const file of text.split("\0")) {
    const braces: Brace[] = []
    const parens: Paren[] = []
    let template = false
    let previous = 0
    let last = -1
    let position: Position = "statement"
    let startsStatement = false
    let declaration = false
    let declarationEnd: number | undefined
    let word = ""
    let cssValue = false
    const residue: string[] = []
    for (let at = 0; at < file.length; ) {
      const char = file.charAt(at)
      const next = file.charAt(at + 1)
      if (char === "\\") {
        at = afterEscape(file, at)
        continue
      }
      if (template) {
        if (char === "`") {
          template = false
          position = "operator"
          last = at
        } else if (char === "$" && next === "{") {
          braces.push("interpolation")
          template = false
          position = "operand"
          at += 1
          last = at
        }
        at += 1
        continue
      }
      if (/\s/.test(char)) {
        at += 1
        continue
      }
      if (char === '"' || char === "'") {
        at = afterQuote(file, at, char)
        last = at - 1
        word = ""
        position = "operator"
        continue
      } else if (char === "`") {
        template = true
      } else if (char === "(") {
        if (last === at - 1 && word.length === 3 && word.toLowerCase() === "url") {
          const url = bareStyleUrlAt(file, at)
          // A leading "//" can be an actual JS line comment in a call named url.
          if (url && (CSS_WEB_URL.test(url.value) || (cssValue && url.value.startsWith("/")))) {
            at = url.after
            last = at - 1
            word = ""
            position = "operator"
            continue
          }
        }
        parens.push(CONTROL.has(word) ? "control" : declaration ? "function" : "call")
        declaration = false
        position = "operand"
      } else if (char === ")") {
        const closed = parens.pop()
        if (closed === "function") declarationEnd = at
        position = closed === "control" ? "statement" : "operator"
      } else if (char === "{") {
        // The body of a function expression has statements, but is a value when it closes.
        const block: boolean = position === "statement" || last === declarationEnd
        const body = file[last] === ")" || file.slice(last - 1, last + 1) === "=>"
        braces.push(block ? "block" : "value")
        position = block || body ? "statement" : "operand"
      } else if (char === "}") {
        const closed = braces.pop()
        if (closed === "interpolation") template = true
        position = closed === "block" ? "statement" : "operator"
      } else if (char === "/" && (next === "/" || next === "*")) {
        const start = at + 2
        MAP_START.lastIndex = start
        if (MAP_START.test(file)) {
          const comment = next === "/" ? "//" : "/*"
          const urlStart = MAP_START.lastIndex
          const urlEnd = mapUrlEnd(file, urlStart, comment)
          urls.push({ url: file.slice(urlStart, urlEnd), comment })
          residue.push(file.slice(previous, at), " ")
          previous = urlEnd
        }
        if (next === "*") {
          const end = file.indexOf("*/", start)
          at = end === -1 ? file.length : end + 2
        } else {
          LINE_END.lastIndex = start
          at = LINE_END.exec(file)?.index ?? file.length
        }
        continue
      } else if (char === "/" && position !== "operator") {
        at = afterPattern(file, at)
        last = at - 1
        word = ""
        position = "operator"
        continue
      } else if ((char === "+" || char === "-") && next === char) {
        // After a value it is a postfix, and a slash still divides.
        if (position === "statement") position = "operand"
        at += 1
      } else {
        WORD.lastIndex = at
        const token = WORD.exec(file)?.[0]
        if (token !== undefined) {
          if (file[last] === "@" && token === "import") cssValue = true
          startsStatement = position === "statement" || (startsStatement && MODIFIERS.has(word))
          // A property can have the name of a keyword.
          word = file[last] === "." || file[last] === "#" ? "" : token
          if (word === "function" && startsStatement) declaration = true
          position = afterWord(word, position)
          at = WORD.lastIndex
          last = at - 1
          continue
        }
        position = afterSign(file, at, position)
      }
      if (char === ":" && braces.at(-1) !== "block") cssValue = true
      if (char === ";" || char === "{" || char === "}") cssValue = false
      last = at
      word = ""
      at += 1
    }
    residue.push(file.slice(previous))
    residues.push(residue.join(""))
  }
  return { urls, residue: residues.join("\0") }
}

type Directive = { readonly start: number; readonly comment: Comment }
/** Where the URL of each directive starts, in order, with the comment that opens it. Escapes may write all before it. */
const directivesIn = (text: string): Directive[] => {
  if (!text.includes("sourceMappingURL")) return []
  const found: Directive[] = []
  for (const { 0: opening, 1: sign, index } of unescaped(text).matchAll(COMMENT_OPEN)) {
    found.push({ start: index + opening.length, comment: sign === "/" ? "//" : "/*" })
  }
  if (found.length === 0) return []
  const starts = writtenOffsets(
    text,
    found.map(({ start }) => start),
    unescaped
  )
  return found.map(({ comment }, index) => ({ start: starts[index] ?? text.length, comment }))
}

type Range = readonly [start: number, end: number]
/** In order, and a single one for the ones that have a byte in common. */
const joined = (ranges: readonly Range[]): Range[] => {
  const result: Range[] = []
  for (const [start, end] of ranges.toSorted((one, other) => one[0] - other[0])) {
    const last = result.at(-1)
    if (last && start < last[1]) result[result.length - 1] = [last[0], Math.max(last[1], end)]
    else result.push([start, end])
  }
  return result
}

export const isSourceMapProblem = (error: unknown): boolean =>
  error instanceof Error && error.message === SOURCE_MAP_PROBLEM

// JSON can write a letter of a key only as it is or by its number.
const withPlainLetters = (text: string): string =>
  text.includes("\\u00")
    ? text.replaceAll(/\\u00([4-7][\da-fA-F])/g, (_, code: string) =>
        String.fromCharCode(Number.parseInt(code, 16))
      )
    : text
const hasSources = (text: string): boolean => /"(?:sourcesContent|sections)"\s*:/.test(text)
export const looksLikeSourceMap = (text: string): boolean =>
  /^\s*\{/.test(text) && hasSources(withPlainLetters(text))
/** Also a map without its sources. It holds no directive, so its refusal does not stop the general search. */
const mayBeMap = (text: string): boolean => {
  if (!/^\s*\{/.test(text)) return false
  const plain = withPlainLetters(text)
  // A number has many spellings, which only the parser tells apart.
  return hasSources(plain) || (/"version"\s*:\s*\d/.test(plain) && /"mappings"\s*:\s*"/.test(plain))
}

export const inspectSourceMaps = (
  check: (source: string, bytes?: Buffer) => void,
  limits = LIMITS,
  checkedInlineMap?: (bytes: Buffer) => void,
  checkMapText?: (text: string) => void
) => {
  let bytes = 0
  let branches = 0
  const inlineUrls: Readonly<Record<Comment, Set<string>>> = { "//": new Set(), "/*": new Set() }
  const inlineLengths = new Set<number>()
  const refuse = (): never => {
    throw closedError(SOURCE_MAP_PROBLEM)
  }
  const fits = (size: number, depth: number, count = 1): boolean => {
    bytes += size
    branches += count
    return bytes <= limits.bytes && depth <= limits.depth && branches <= limits.branches
  }
  const spend = (size: number, depth: number, count = 1) => {
    if (!fits(size, depth, count)) refuse()
  }
  const jsonOf = (text: string): unknown => {
    try {
      return JSON.parse(text.replace(/^\uFEFF/, ""))
    } catch {
      return undefined
    }
  }
  const visitInline = ({ urls }: InlineMaps, depth: number, inspect = true) => {
    for (const { url, comment } of urls) {
      inlineUrls[comment].add(url)
      inlineLengths.add(url.length)
    }
    let isOpen = inspect
    for (const { url } of urls) {
      // The charge of the URL has its header and its fragment: no data of the map, but texts that are delivered.
      if (!fits(Buffer.byteLength(url), depth)) {
        isOpen = false
        break
      }
      for (const text of textsAroundData(url)) checkMapText?.(text)
      // A refusal closes this map and the next ones.
      if (isOpen) isOpen = opens(url, depth)
    }
    if (inspect && !isOpen) refuse()
  }
  const opens = (url: string, depth: number): boolean => {
    const decoded = dataBytes(url)
    if (decoded === undefined) return false
    try {
      serialized(decoded, depth)
    } catch (error) {
      if (!isSourceMapProblem(error)) throw error
      return false
    }
    checkedInlineMap?.(decoded)
    // Its directive leaves the file, so a field that is not of a map would be seen nowhere else.
    checkMapText?.(decoded.toString("utf8"))
    return true
  }
  const sourceText = (text: string, depth: number) => {
    spend(Buffer.byteLength(text), depth, 0)
    const inline = inlineMapsIn(text)
    check(inline.residue, inline.urls.length > 0 ? Buffer.from(text) : undefined)
    visitInline(inline, depth + 1)
    const readOf = new Map<object, Set<string>>()
    for (const written of writtenDataUrlsIn(inline.residue, true)) {
      if (written.readings.length === 0) continue
      // Each place has its own cost here, also when it says the same, and all its readings have a single one.
      const place = occurrenceOf(written)
      const read = readOf.get(place) ?? new Set<string>()
      if (!readOf.has(place)) spend(Buffer.byteLength(place.cost), depth)
      readOf.set(place, read)
      for (const url of written.readings) {
        if (read.has(url)) continue
        read.add(url)
        const decoded = dataBytes(url)
        if (decoded === undefined) continue
        spend(decoded.byteLength, depth, 0)
        check(decoded.toString("utf8"), decoded)
      }
    }
  }
  const slotsOf = (values: unknown, depth: number): readonly unknown[] => {
    if (!Array.isArray(values)) return []
    spend(0, depth, values.length)
    return values
  }
  // A name or an address is only a text here: nothing is opened, decoded or read as code.
  const metadata = (value: unknown, depth: number) => {
    if (typeof value !== "string") return
    spend(Buffer.byteLength(value), depth, 0)
    check(value)
  }
  const map = (value: unknown, depth = 1) => {
    spend(0, depth)
    if (!record(value)) return refuse()
    const { file, sourceRoot, sources, names, sourcesContent, sections } = value
    metadata(file, depth)
    metadata(sourceRoot, depth)
    for (const source of slotsOf(sources, depth)) metadata(source, depth)
    for (const name of slotsOf(names, depth)) metadata(name, depth)
    for (const source of slotsOf(sourcesContent, depth)) {
      if (typeof source === "string") sourceText(source, depth)
    }
    for (const section of slotsOf(sections, depth)) {
      if (!record(section)) continue
      metadata(section.url, depth)
      if ("map" in section) map(section.map, depth + 1)
    }
  }
  const serialized = (source: string | Uint8Array, depth = 1) => {
    spend(typeof source === "string" ? Buffer.byteLength(source) : source.byteLength, depth, 0)
    const text = typeof source === "string" ? source : Buffer.from(source).toString("utf8")
    map(jsonOf(text), depth)
  }
  const possibleMap = (text: string) => {
    // The CI also sees logs and batches of unrelated files. Infer only a standalone JSON map.
    if (!mayBeMap(text)) return false
    const size = Buffer.byteLength(text)
    if (size > limits.bytes) return refuse()
    const value = jsonOf(text)
    if (!record(value)) return false
    const { version, sources, mappings } = value
    const isVersion3 =
      version === 3 &&
      ("sections" in value || (typeof mappings === "string" && Array.isArray(sources)))
    if (!("sourcesContent" in value) && !isVersion3) return false
    // Only what is a map spends the budget of the maps.
    spend(size, 1, 0)
    map(value)
    return true
  }
  const aliasesIn = (text: string): Range[] => {
    const aliases: Range[] = []
    let previous = 0
    const ends: Record<Comment, number> = { "//": 0, "/*": 0 }
    for (const { start, comment } of directivesIn(text)) {
      if (start < previous) continue
      // What is before the last end has no other one, so no byte is searched twice.
      if (start >= ends[comment]) ends[comment] = mapUrlEnd(text, start, comment)
      const end = ends[comment]
      if (!inlineLengths.has(end - start)) continue
      if (!inlineUrls[comment].has(text.slice(start, end))) continue
      aliases.push([start, end])
      previous = end
    }
    return aliases
  }
  // In raw HTML or JSON, escapes can spell even the URL scheme differently from the inspected view. Each reading
  // only tells where the directives are: the text keeps every other byte as it was written. Only who reads a page
  // knows that it is one: a file, or the JSON of a map, can write the same letters in a string.
  const withoutRepresentedMaps = (text: string, context?: "page"): string => {
    if (inlineLengths.size === 0) return text
    const views = [text]
    for (let depth = 0, view = text; depth < 4; depth += 1) {
      const markup = unescapedMarkup(view)
      if (markup === view) break
      views.push(markup)
      view = markup
    }
    // From the last reading to the text, the places of each one go to the one that wrote it.
    let found: Range[] = []
    for (const view of views.toReversed()) {
      const places = found.length > 0 ? writtenOffsets(view, found.flat(), unescapedMarkup) : []
      const written = found.map(
        (_, index): Range => [
          places[index * 2] ?? view.length,
          places[index * 2 + 1] ?? view.length,
        ]
      )
      found = joined([...written, ...aliasesIn(view)])
    }
    if (found.length === 0) return text
    // These stay as they are: the fragment of a URL has no directive, nor does what a page never reads.
    const fragments = attributeFragmentsIn(text, context)
    const pieces: string[] = []
    let previous = 0
    let next = 0
    for (const [start, end] of found) {
      while (next < fragments.length && (fragments[next]?.[1] ?? 0) <= start) next += 1
      if ((fragments[next]?.[0] ?? text.length) < start) continue
      pieces.push(text.slice(previous, start), " ")
      previous = end
    }
    return pieces.join("") + text.slice(previous)
  }
  return {
    map,
    serialized,
    inline: (found: InlineMaps, inspect = true) => visitInline(found, 1, inspect),
    possibleMap,
    withoutRepresentedMaps,
  }
}
