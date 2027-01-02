import { closedError } from "../content/closed-error.ts"
import {
  SCRIPT_LINE_TERMINATOR,
  styleEscapeEnd,
  unescapedHtml,
  unescapedMarkup,
  unescapedScript,
  unescapedStyle,
  writtenOffsets,
} from "../content/text-readings.ts"

export const DATA_URL_PROBLEM = "Data URLs could not be safely checked"
export const isDataUrlProblem = (error: unknown): boolean =>
  error instanceof Error && error.message === DATA_URL_PROBLEM

const LIMITS = { bytes: 24 * 1024 * 1024, count: 8192 }
const ASCII_WHITESPACE = /[ \t\n\f\r]/g

const withoutFragment = (url: string): string => {
  const fragment = url.indexOf("#")
  return fragment === -1 ? url : url.slice(0, fragment)
}

/** What a URL says out of its data: its header, and what comes after its first `#`. */
export const textsAroundData = (url: string): string[] => {
  const address = withoutFragment(url)
  const comma = address.indexOf(",")
  const header = address.slice("data:".length, comma === -1 ? address.length : comma)
  return [header, url.slice(address.length + 1)].filter((text) => text !== "")
}

export const isJsonBase64DataUrl = (url: string): boolean =>
  /^data:application\/json(?:;[^,]*)?;base64,/i.test(withoutFragment(url))

// As browsers do: padding is optional but has to be whole, and the spare bits of the last byte are ignored.
const base64Bytes = (payload: string): Buffer | undefined => {
  const signs = payload.length % 4 === 0 ? payload.replace(/={1,2}$/, "") : payload
  if (signs.length % 4 === 1 || !/^[A-Za-z0-9+/]*$/.test(signs)) return undefined
  return Buffer.from(signs, "base64")
}

/** Remove a literal fragment before interpreting the header or percent-decoding the payload. */
export const dataBytes = (url: string): Buffer | undefined => {
  const address = withoutFragment(url)
  const comma = address.indexOf(",")
  if (comma === -1 || !/^data:/i.test(address)) return undefined
  try {
    const data = decodeURIComponent(address.slice(comma + 1))
    if (!/;base64$/i.test(address.slice(0, comma))) return Buffer.from(data)
    return base64Bytes(data.replaceAll(ASCII_WHITESPACE, ""))
  } catch {
    // Neither the URL nor the decoder's error belongs in a diagnostic.
    return undefined
  }
}

// Read the whole URL in quotes or a DOM value. A closing parenthesis is a delimiter in CSS url().
const HEADER = /data:[^, \t\n\f\r"'`\\<>()]*,/.source
const QUOTATION = /(?<!\\)(\\*)(["'`])/.source
const CSS_VALUE = /[^) \t\n\f\r"'`<>]*/.source
const BARE_VALUE = /[^ \t\n\f\r"'`<>]*/.source
const ADDRESSES = new RegExp(
  [
    `${QUOTATION}(${HEADER}.*?)\\1\\2`,
    `\\burl\\([ \\t\\n\\f\\r]*(${HEADER}${CSS_VALUE})[ \\t\\n\\f\\r]*\\)`,
    `(?<![\\w$"'\`-])(${HEADER}${BARE_VALUE})`,
  ].join("|"),
  "gis"
)
// In a carrier that an escape opened, a backslash can still keep a quote in the value.
const INNER_ADDRESSES = new RegExp(
  ADDRESSES.source.replace("\\1\\2", String.raw`\1\2(?<=(?<!\\)(?:\\\\)*\1\2)`),
  "gis"
)
const START_VALUE = new RegExp(`^[ \\t\\n\\f\\r]*(?=${HEADER})`, "i")

type Attribute = { readonly start: number; readonly end: number; readonly isQuoted: boolean }
// NameStartChar and NameChar of XML 1.0, which has no property of Unicode for them.
const NAME_START =
  ":A-Z_a-z\\u{C0}-\\u{D6}\\u{D8}-\\u{F6}\\u{F8}-\\u{2FF}\\u{370}-\\u{37D}\\u{37F}-\\u{1FFF}" +
  "\\u{200C}-\\u{200D}\\u{2070}-\\u{218F}\\u{2C00}-\\u{2FEF}\\u{3001}-\\u{D7FF}" +
  "\\u{F900}-\\u{FDCF}\\u{FDF0}-\\u{FFFD}\\u{10000}-\\u{EFFFF}"
// The combining marks come first, so that none of them follows a letter in the class.
const NAME_PART = `\\u{300}-\\u{36F}${NAME_START}\\-.0-9\\u{B7}\\u{203F}-\\u{2040}`
const NAME = new RegExp(`[${NAME_START}][${NAME_PART}]*`, "uy")
const SPACES = /[ \t\n\f\r]*/y
const UNQUOTED = /[^ \t\n\f\r"'`<>]+/y
const NO_TAGS = [
  ["<!--", "-->"],
  ["<![CDATA[", "]]>"],
] as const
const endOf = (pattern: RegExp, text: string, at: number): number => {
  pattern.lastIndex = at
  return pattern.test(text) ? pattern.lastIndex : at
}

/**
 * The attributes of the tag that starts here, if it is a whole one before the limit, and where to look for the next
 * tag.
 */
const tagAt = (text: string, at: number, find: Find, limit: number) => {
  const none = (end: number) => ({ isWhole: false, attributes: [] as Attribute[], end })
  const attributes: Attribute[] = []
  let previous = endOf(NAME, text, at + 1)
  if (previous === at + 1) return none(previous)
  for (;;) {
    const next = endOf(SPACES, text, previous)
    if (text[next] === ">") return { isWhole: true, attributes, end: next + 1 }
    if (text[next] === "/") {
      previous = next + 1
      continue
    }
    const nameEnd = endOf(NAME, text, next)
    // Without a space and a name, as in "a<b&&c", it is no tag.
    if (next === previous || nameEnd === next) return none(next)
    const equals = endOf(SPACES, text, nameEnd)
    previous = nameEnd
    if (text[equals] !== "=") continue
    const value = endOf(SPACES, text, equals + 1)
    const quote = text.charAt(value)
    const isQuoted = quote === '"' || quote === "'"
    const start = isQuoted ? value + 1 : value
    const end = isQuoted ? find(quote, start) : endOf(UNQUOTED, text, start)
    if (end === -1 || end >= limit || (!isQuoted && end === start)) return none(start)
    attributes.push({ start, end, isQuoted })
    previous = isQuoted ? end + 1 : end
  }
}

type Range = readonly [start: number, end: number]
type Markup = {
  readonly attributes: readonly Attribute[]
  readonly tags: readonly Range[]
  /** The comments and the CDATA, where a tag is only a text. */
  readonly comments: readonly Range[]
  /** What a quote that opens inside cannot leave: each comment and each value of an attribute, in order. */
  readonly closed: readonly Range[]
  /** In a file that is markup: what its scripts and styles say, and each tag and comment that is out of them. */
  readonly scripts: readonly Range[]
  readonly marks: readonly Range[]
}
// A script never starts like this, and a page or a drawing always does.
const MARKUP_START = /^\uFEFF?[ \t\n\f\r]*<[!?\p{L}_:]/u
const CLOSING_TAG = new RegExp(`/${NAME.source}[ \\t\\n\\f\\r]*>`, "uy")
// A longer name, as in "</script-example>", closes nothing. In XML, a name can have a prefix.
const SCRIPT_END = {
  script: /<\/(?:[^ \t\n\f\r<>/"']*:)?script(?=[ \t\n\f\r/>])/gi,
  style: /<\/(?:[^ \t\n\f\r<>/"']*:)?style(?=[ \t\n\f\r/>])/gi,
}
const HTML_STYLE_END = /<\/style(?=[ \t\n\f\r/>])/gi
const SCRIPT_PARTS = /<!--(-?>)?|-->|<(\/?)script(?=[ \t\n\f\r/>])/gi
const XML_START = /^\uFEFF?<\?xml[ \t\n\f\r]/
const XML_NAMESPACE = /[ \t\n\f\r]xmlns(?::[^ \t\n\f\r=]+)?[ \t\n\f\r]*=/
// In a page, a drawing and a formula are read as XML, but for the places of a drawing that have HTML again.
const FOREIGN = new Set(["svg", "math"])
const HTML_POINTS: Readonly<Record<string, RegExp>> = {
  svg: /^(?:desc|foreignobject|title)$/,
  math: /^(?:mi|mn|mo|ms|mtext)$/,
}
const HTML_ANNOTATION = /^(?:application\/xhtml\+xml|text\/html)$/i
// The tags of HTML that end a drawing where they are. A `font` only does it with an attribute of HTML.
const ENDS_FOREIGN = new RegExp(
  "^(?:b|big|blockquote|body|br|center|code|dd|div|dl|dt|em|embed|h[1-6]|head|hr|i|img|li|listing|menu|meta|" +
    "nobr|ol|p|pre|ruby|s|small|span|strike|strong|sub|sup|table|tt|u|ul|var)$"
)
// A select ignores every other tag but the ones that end it, as parse5 8 does: none opens a text or a drawing in it.
const IN_SELECT = /^(?:script|template)$/
const ENDS_SELECT = /^(?:input|keygen|select|textarea)$/
const ENDS_SELECT_IN_TABLE = /^(?:caption|table|tbody|td|tfoot|th|thead|tr)$/
type Opened = {
  readonly name: string
  readonly isForeign: boolean
  /** What is around it, without looking at the others: a table up to the nearest template, and any template. */
  readonly isInTable: boolean
  readonly isInTemplate: boolean
}
const pushOpened = (open: Opened[], name: string, isForeign = false) => {
  const top = open.at(-1)
  open.push({
    ...{ name, isForeign },
    isInTable: name === "table" || (name !== "template" && top?.isInTable === true),
    isInTemplate: name === "template" || top?.isInTemplate === true,
  })
}
const leaveForeign = (open: Opened[]) => {
  while (open.at(-1)?.isForeign) open.pop()
}
/** Follows a tag that opens, and tells if it is an element of HTML: not one of a drawing, nor one that is ignored. */
const opensHtml = (
  open: Opened[],
  name: string,
  isEmpty: boolean,
  attribute: (name: string) => string | undefined
): boolean => {
  const around = open.at(-1)
  if (around?.name === "select") {
    if (IN_SELECT.test(name)) {
      if (name === "template") pushOpened(open, name)
      return true
    }
    const isEnd = ENDS_SELECT.test(name) || (around.isInTable && ENDS_SELECT_IN_TABLE.test(name))
    if (!isEnd) return false
    open.pop()
    if (name === "select") return false
  }
  const isHtmlFont = () => ["color", "face", "size"].some((one) => attribute(one) !== undefined)
  if (around?.isForeign && (name === "font" ? isHtmlFont() : ENDS_FOREIGN.test(name))) {
    leaveForeign(open)
  }
  const top = open.at(-1)
  if (top?.isForeign) {
    if (isEmpty) return false
    if (name === top.name) pushOpened(open, name, true)
    else if (
      name === "annotation-xml"
        ? top.name === "math" && HTML_ANNOTATION.test(attribute("encoding") ?? "")
        : HTML_POINTS[top.name]?.test(name)
    ) {
      pushOpened(open, name)
    }
    return false
  }
  if (FOREIGN.has(name)) {
    if (!isEmpty) pushOpened(open, name, true)
    return false
  }
  if (name === "select" || name === "table" || name === "template") pushOpened(open, name)
  return true
}
/** Follows a tag that closes. */
const closeOpened = (open: Opened[], name: string) => {
  const top = open.at(-1)
  if (top?.isForeign && (name === "br" || name === "p")) leaveForeign(open)
  if (top?.name === "select" && top.isInTable && ENDS_SELECT_IN_TABLE.test(name)) open.pop()
  const around = open.at(-1)
  if (name === "template" ? around?.isInTemplate : name === "table" && around?.isInTable) {
    // It also closes what is still open in it.
    let last = open.pop()
    while (last && last.name !== name) last = open.pop()
  } else if (around?.name === name) open.pop()
}

const JAVASCRIPT_MIME_TYPES = new Set([
  "application/ecmascript",
  "application/javascript",
  "application/x-ecmascript",
  "application/x-javascript",
  "text/ecmascript",
  "text/javascript",
  "text/javascript1.0",
  "text/javascript1.1",
  "text/javascript1.2",
  "text/javascript1.3",
  "text/javascript1.4",
  "text/javascript1.5",
  "text/jscript",
  "text/livescript",
  "text/x-ecmascript",
  "text/x-javascript",
])

/** The HTML script type uses the first interpreted attribute of each name, including empty values. */
export const isInlineJavaScript = (
  hasSrc: boolean,
  attribute: (name: "type" | "language") => string | undefined
): boolean => {
  if (hasSrc) return false
  const value = attribute("type")
  if (value !== undefined) {
    const start = endOf(SPACES, value, 0)
    let end = value.length
    while (end > start && " \t\n\f\r".includes(value.charAt(end - 1))) end -= 1
    const declared = value.slice(start, end).toLowerCase()
    return declared === "" || declared === "module" || JAVASCRIPT_MIME_TYPES.has(declared)
  }
  const language = attribute("language") ?? ""
  return language === "" || JAVASCRIPT_MIME_TYPES.has(`text/${language.toLowerCase()}`)
}

type Find = (sign: string, from: number) => number
/** Reuses a delimiter for later places that are still in the part already searched. */
const finderIn = (text: string): Find => {
  const known = new Map<string, Range>()
  return (sign, from) => {
    const last = known.get(sign)
    if (last && from >= last[0] && (last[1] === -1 || last[1] >= from)) return last[1]
    const found = text.indexOf(sign, from)
    known.set(sign, [from, found])
    return found
  }
}

/**
 * Where HTML ends what a script or a style says: at its first closing tag, and nothing else counts. Only a script
 * that is written in a comment of another one has a closing tag of its own.
 */
const htmlScriptEnd = (text: string, start: number, name: "script" | "style"): number => {
  const pattern = name === "style" ? HTML_STYLE_END : SCRIPT_PARTS
  let state: "text" | "comment" | "script" = "text"
  pattern.lastIndex = start
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const [part, short, slash] = match
    if (name === "style") return match.index
    if (part === "-->" || short !== undefined) state = "text"
    else if (part === "<!--") state = state === "text" ? "comment" : state
    else if (slash === "") state = state === "comment" ? "script" : state
    else if (state === "script") state = "comment"
    else return match.index
  }
  return text.length
}

/** Where XML does: a closing tag in a section of CDATA or in a comment is a part of the text. */
const xmlScriptEnd = (
  text: string,
  start: number,
  name: "script" | "style",
  find: Find
): number => {
  const pattern = SCRIPT_END[name]
  let at = start
  let closing = -1
  for (;;) {
    if (closing < at) {
      pattern.lastIndex = at
      closing = pattern.exec(text)?.index ?? text.length
    }
    let end = -1
    let first = closing
    for (const [open, close] of NO_TAGS) {
      const from = find(open, at)
      if (from === -1 || from >= first) continue
      first = from
      const last = find(close, from + open.length)
      end = last === -1 ? -1 : last + close.length
    }
    if (end === -1) return closing
    at = end
  }
}

// What they have is only a text, up to their own closing tag.
const HTML_TEXTS = new Map(
  ["iframe", "noembed", "noframes", "style", "textarea", "title", "xmp"].map((name) => [
    name,
    new RegExp(`</${name}(?=[ \\t\\n\\f\\r/>])`, "gi"),
  ])
)
const HTML_EMPTY_COMMENT = /-?>/y
// What starts like this is a comment of HTML, and each kind has its own end.
const HTML_COMMENT = /<(?:[!?]|\/[^a-z])/iy
const htmlCommentEnd = (
  text: string,
  at: number,
  isForeign: boolean,
  find: Find
): number | undefined => {
  if (text.startsWith("<!--", at)) {
    const start = at + 4
    const empty = endOf(HTML_EMPTY_COMMENT, text, start)
    if (empty > start) return empty
    const [right, wrong] = [find("-->", start), find("--!>", start)]
    if (wrong !== -1 && (right === -1 || wrong < right)) return wrong + 4
    return right === -1 ? undefined : right + 3
  }
  // Only a drawing has sections.
  const sign = isForeign && text.startsWith("<![CDATA[", at) ? "]]>" : ">"
  const end = find(sign, at)
  return end === -1 ? undefined : end + sign.length
}

/**
 * The whole tags and the comments of a file. Each character is read a fixed number of times. The ones that are
 * written in a text of HTML are there too, so that all of it is read, but none of them leaves that text.
 */
const markupIn = (text: string, depth: number, isPage: boolean): Markup => {
  const isMarkup = isPage || MARKUP_START.test(text)
  const scripts: Range[] = []
  const marks: Range[] = []
  const attributes: Attribute[] = []
  const tags: Range[] = []
  const comments: Range[] = []
  const closed: Range[] = []
  const [find, findAhead] = [finderIn(text), finderIn(text)]
  const nameAt = (place: number) => text.slice(place, endOf(NAME, text, place)).toLowerCase()
  // What an attribute writes is always HTML.
  const canBeXml = depth === 0 && !isPage
  let isXml = canBeXml && XML_START.test(text)
  let hasRoot = false
  let scriptEnd = 0
  let textEnd = 0
  const open: Opened[] = []
  /** A tag of the markup, which can open a script, a text or another format. */
  const openTag = (start: number, end: number) => {
    const name = nameAt(start + 1)
    const isInText = start < textEnd
    if (!hasRoot) {
      hasRoot = true
      const isOther = name === "svg" || XML_NAMESPACE.test(text.slice(start, end))
      if (canBeXml && name !== "html" && isOther) isXml = true
    }
    const isForeign = isXml || open.at(-1)?.isForeign === true
    const isEmpty = text[end - 2] === "/"
    const local = isXml ? name.slice(name.lastIndexOf(":") + 1) : name
    if (local === "script" || local === "style") {
      if (isForeign && isEmpty) return
      if (local === "style" && open.at(-1)?.name === "select") return
      if (isInText) scriptEnd = end + htmlScriptEnd(text.slice(end, textEnd), 0, local)
      else if (isForeign) scriptEnd = xmlScriptEnd(text, end, local, findAhead)
      else scriptEnd = htmlScriptEnd(text, end, local)
      scripts.push([end, scriptEnd])
      return
    }
    if (isXml || isInText) return
    const attribute = (one: string) => {
      const value = htmlTagAt(text, start + 1, findAhead)?.attributes.get(one)
      return value && unescapedHtml(text.slice(...value))
    }
    if (!opensHtml(open, name, isEmpty, attribute)) return
    const closing = HTML_TEXTS.get(name)
    if (closing) {
      closing.lastIndex = end
      textEnd = closing.exec(text)?.index ?? text.length
    } else if (name === "plaintext") {
      textEnd = text.length
    }
  }
  /** Where what starts here ends, if no tag of it counts, or -1 if it has no end. */
  const commentEndAt = (at: number): number | undefined => {
    const isInText = at < textEnd
    if (isPage && !isInText) {
      if (endOf(HTML_COMMENT, text, at) === at) return undefined
      return htmlCommentEnd(text, at, open.at(-1)?.isForeign === true, find) ?? -1
    }
    const signs = NO_TAGS.find(([sign]) => text.startsWith(sign, at))
    if (!signs) return undefined
    const [sign, close] = signs
    const closing = find(close, at + sign.length)
    return closing === -1 || (isInText && closing >= textEnd) ? -1 : closing + close.length
  }
  for (let at = text.indexOf("<"); at !== -1; ) {
    // In a script, a comment and a section of CDATA are only signs, and what it opens ends with it.
    const isInScript = at < scriptEnd
    const isOutside = isMarkup && !isInScript
    const limit = isInScript ? scriptEnd : text.length
    const commentEnd = isInScript ? undefined : commentEndAt(at)
    let end = at + 1
    if (commentEnd !== undefined) {
      if (commentEnd !== -1) {
        end = commentEnd
        comments.push([at, end])
        closed.push([at, end])
        if (isOutside) marks.push([at, end])
      }
    } else if (text[at + 1] === "/") {
      end = endOf(CLOSING_TAG, text, at + 1)
      if (isOutside && end > at + 1) {
        marks.push([at, end])
        // The one that ends a text closes nothing else.
        if (at > textEnd) closeOpened(open, nameAt(at + 2))
      }
    } else {
      const tag = tagAt(text, at, find, at < textEnd ? textEnd : text.length)
      end = Math.min(tag.end, limit)
      if (tag.isWhole && tag.end <= limit) {
        tags.push([at, end])
        for (const one of tag.attributes) {
          attributes.push(one)
          closed.push([one.start, one.end])
        }
        if (isOutside) {
          marks.push([at, end])
          openTag(at, end)
        }
      }
    }
    at = text.indexOf("<", end)
  }
  return { attributes, tags, comments, closed, scripts, marks }
}

const HTML_TAG_NAME = /[a-z][^ \t\n\f\r/>]*/iy
const HTML_GAP = /[ \t\n\f\r/]*/y
const HTML_NAME = /[^ \t\n\f\r/>][^ \t\n\f\r/>=]*/y
const HTML_UNQUOTED = /[^ \t\n\f\r>]*/y

/** A tag of HTML from its name, where a wrong attribute is still one. Without an end, the file ends in it. */
const htmlTagAt = (text: string, at: number, find: Find) => {
  const nameEnd = endOf(HTML_TAG_NAME, text, at)
  const name = text.slice(at, nameEnd).toLowerCase()
  const attributes = new Map<string, Range>()
  let previous = nameEnd
  while (previous < text.length) {
    const next = endOf(HTML_GAP, text, previous)
    if (text[next] === ">") {
      const isEmpty = next > previous && text[next - 1] === "/"
      return { name, attributes, isEmpty, end: next + 1 }
    }
    previous = endOf(HTML_NAME, text, next)
    const attribute = text.slice(next, previous).toLowerCase()
    const equals = endOf(SPACES, text, previous)
    let value: Range = [previous, previous]
    if (text[equals] === "=") {
      const start = endOf(SPACES, text, equals + 1)
      const quote = text.charAt(start)
      if (quote === '"' || quote === "'") {
        const end = find(quote, start + 1)
        if (end === -1) return undefined
        value = [start + 1, end]
        previous = end + 1
      } else {
        previous = endOf(HTML_UNQUOTED, text, start)
        value = [start, previous]
      }
    }
    // The first one of a name is the one that counts.
    if (!attributes.has(attribute)) attributes.set(attribute, value)
  }
  return undefined
}

type HtmlParts = {
  /** What the inline scripts of JavaScript say. */
  readonly scripts: readonly Range[]
  /** Where the value of each `srcdoc` that writes a page starts. */
  readonly pages: ReadonlySet<number>
  /** Where HTML reads entities: the attributes of its elements and each text, but not the raw ones. None for XML. */
  readonly entities?: readonly Range[]
  /** The texts that a page shows as they are written. */
  readonly raws: readonly Range[]
}

/** The attributes of an XML file but for the ones that a comment or a section of CDATA writes, also in a script. */
const xmlAttributesIn = (text: string, attributes: readonly Attribute[]): Range[] => {
  const sections: Range[] = []
  const find = finderIn(text)
  for (let at = text.indexOf("<!"); at !== -1; at = text.indexOf("<!", at)) {
    const signs = NO_TAGS.find(([sign]) => text.startsWith(sign, at))
    if (!signs) {
      at += 2
      continue
    }
    const closing = find(signs[1], at + signs[0].length)
    const end = closing === -1 ? text.length : closing + signs[1].length
    sections.push([at, end])
    at = end
  }
  return attributes.flatMap(({ start, end }): Range[] =>
    start < (sections[lastAt(sections, start)]?.[1] ?? 0) ? [] : [[start, end]]
  )
}

/**
 * The elements of a page that prove how their text is read. markupIn() only cuts a file, and also cuts at the tags
 * that are written in a text. Here, as in HTML, they are none in a comment, in a wrong tag or in a block of text.
 * It reads each character a fixed number of times.
 */
const htmlPartsIn = (text: string, isPage: boolean): HtmlParts => {
  const scripts: Range[] = []
  const pages = new Set<number>()
  const entities: Range[] = []
  const raws: Range[] = []
  const parts = { scripts, pages, entities, raws }
  // Without knowing that it is a page, a file can be XML, which has no script of HTML.
  if (!isPage && XML_START.test(text)) return { scripts, pages, raws }
  let hasRoot = isPage
  const find = finderIn(text)
  const open: Opened[] = []
  let textStart = 0
  const endText = (end: number) => {
    if (end > textStart) entities.push([textStart, end])
  }
  for (let at = text.indexOf("<"); at !== -1; at = text.indexOf("<", at)) {
    if (endOf(HTML_COMMENT, text, at) > at) {
      endText(at)
      const isForeign = open.at(-1)?.isForeign === true
      const end = htmlCommentEnd(text, at, isForeign, find)
      if (end === undefined) return parts
      // In a drawing, a section of CDATA is a text.
      const [sign, close] = NO_TAGS[1]
      if (isForeign && text.startsWith(sign, at)) raws.push([at + sign.length, end - close.length])
      textStart = at = end
      continue
    }
    const isClosing = text[at + 1] === "/"
    const nameStart = at + (isClosing ? 2 : 1)
    if (!/[a-z]/i.test(text.charAt(nameStart))) {
      at += 1
      continue
    }
    endText(at)
    const tag = htmlTagAt(text, nameStart, find)
    if (!tag) return parts
    const { name, attributes, isEmpty } = tag
    textStart = at = tag.end
    if (isClosing) {
      closeOpened(open, name)
      continue
    }
    if (!hasRoot) {
      hasRoot = true
      const isXml =
        name !== "html" && [...attributes.keys()].some((one) => /^xmlns(?::|$)/.test(one))
      if (isXml || name === "svg") return { scripts, pages, raws }
    }
    const attribute = (one: string) => {
      const value = attributes.get(one)
      return value && unescapedHtml(text.slice(...value))
    }
    const isInSelect = open.at(-1)?.name === "select"
    const isHtml = opensHtml(open, name, isEmpty, attribute)
    // What a select ignores is no element.
    if (isHtml || !isInSelect) entities.push(...attributes.values())
    if (!isHtml) continue
    if (name === "plaintext") {
      raws.push([at, text.length])
      return parts
    }
    if (name === "script") {
      const end = htmlScriptEnd(text, at, name)
      raws.push([at, end])
      if (isInlineJavaScript(attributes.has("src"), attribute)) scripts.push([at, end])
      textStart = at = end
      continue
    }
    const srcdoc = name === "iframe" ? attributes.get("srcdoc") : undefined
    if (srcdoc) pages.add(srcdoc[0])
    const closing = HTML_TEXTS.get(name)
    if (!closing) continue
    closing.lastIndex = at
    const close = closing.exec(text)
    const texts = name === "textarea" || name === "title" ? entities : raws
    texts.push([at, close?.index ?? text.length])
    const end = close ? htmlTagAt(text, closing.lastIndex - name.length, find) : undefined
    if (!end) return parts
    textStart = at = end.end
  }
  endText(text.length)
  return parts
}

/** The index of the last range that starts here or before, or -1. */
const lastAt = (ranges: readonly Range[], place: number): number => {
  let [low, high] = [0, ranges.length]
  while (low < high) {
    const middle = (low + high) >>> 1
    if ((ranges[middle]?.[0] ?? 0) <= place) low = middle + 1
    else high = middle
  }
  return low - 1
}

// What can start the scheme of a URL in a string: a space, its first letter, or an escape of some language.
const OPENING_QUOTE = new RegExp(`${QUOTATION}(?=[ \\t\\n\\f\\r]*[d\\\\&])`, "gi")
// One sign as unescapedMarkup() reads it, with its escape.
const SIGN = new RegExp(
  String.raw`\\u\{[\da-f]{1,6}\}|\\u[\da-f]{4}|\\x[\da-f]{2}|\\(?:${SCRIPT_LINE_TERMINATOR}|[^ux])|&#\d+;?|&#x[\da-f]+;?|&[a-z]+;|[^]`,
  "iy"
)
/**
 * Where the data URL of a string starts, after its spaces, if a whole header is there by the escapes it has. No
 * header has a quote, so this does not need the end of the string.
 */
const stringUrlStart = (
  text: string,
  start: number,
  decode: typeof unescapedStyle
): number | undefined => {
  const scheme = "data:"
  let first: number | undefined
  let matched = 0
  for (let at = start; at < text.length; ) {
    const next =
      decode === unescapedStyle && text[at] === "\\"
        ? styleEscapeEnd(text, at)
        : endOf(SIGN, text, at)
    const sign = decode(text.slice(at, next))
    const isSpace = /^[ \t\n\f\r]$/.test(sign)
    if (sign !== "" && !(isSpace && first === undefined)) {
      first ??= at
      if (matched < scheme.length) {
        if (sign.toLowerCase() !== scheme[matched]) return undefined
        matched += 1
      } else if (sign === ",") return first
      else if (isSpace || /["'`\\<>()]/.test(sign)) return undefined
    }
    at = next
  }
  return undefined
}
const styleUrlBefore = (text: string, quote: number): number | undefined => {
  let at = quote
  while (at > 0 && /[ \t\n\f\r]/.test(text.charAt(at - 1))) at -= 1
  return /\burl\($/i.test(text.slice(Math.max(0, at - 5), at)) ? at - 4 : undefined
}
/** Whether a quote after these backslashes ends the string that one after the others opens, at the same level. */
const isClosing = (slashes: number, opening: number): boolean =>
  opening % 2 === 0
    ? slashes % 2 === 0
    : slashes % 2 === 1 && isClosing((slashes - 1) / 2, (opening - 1) / 2)
/** Where the string of a script that starts here ends, after every quote that has an escape of its own. */
const stringEnd = (text: string, start: number, quote: string, opening: number): number => {
  for (let at = text.indexOf(quote, start); at !== -1; at = text.indexOf(quote, at + 1)) {
    let first = at
    while (first > start && text[first - 1] === "\\") first -= 1
    if (isClosing(at - first, opening)) return opening % 2 === 0 ? at : at - opening
  }
  return -1
}

/**
 * The strings that are a URL, by the escapes of their own language, and that can have whole tags. A quote
 * that leaves the comment or the attribute where it opens, or that closes inside of a later tag, is none of them:
 * then the text before that end has to be read apart from the one after it. In the texts of a markup file, a quote
 * is only a sign, so it does not even reach the next tag. The ones with spaces before the URL have it apart.
 */
const quotedUrlsIn = (text: string, { tags, closed, scripts, marks }: Markup) => {
  const urls: Range[] = []
  const apart: Carrier[] = []
  const cuts: number[] = []
  const open = new Set<string>()
  const styleEnd = styleEndIn(text)
  OPENING_QUOTE.lastIndex = 0
  for (let match = OPENING_QUOTE.exec(text); match; match = OPENING_QUOTE.exec(text)) {
    const [opening, slashes = "", quote = ""] = match
    const start = match.index + opening.length
    const around = closed[lastAt(closed, start)]
    // In a tag, the quote that opens an attribute ends at the next one, also after a backslash.
    const isAttribute = around !== undefined && around[0] === start
    if (!isAttribute && open.has(opening)) continue
    const style = quote === '"' || quote === "'" ? styleUrlBefore(text, match.index) : undefined
    const urlStart =
      stringUrlStart(text, start, unescapedMarkup) ??
      (style === undefined ? undefined : stringUrlStart(text, start, unescapedStyle))
    if (urlStart === undefined) continue
    const end = isAttribute ? around[1] : stringEnd(text, start, quote, slashes.length)
    if (end === -1) {
      // No later one has an end either.
      open.add(opening)
      continue
    }
    const last = tags[lastAt(tags, end)]
    const script = scripts[lastAt(scripts, start)]
    const isInScript = script !== undefined && start < script[1]
    const mark = isInScript ? undefined : marks[lastAt(marks, start) + 1]
    let cut: number | undefined
    if (around && start < around[1] && end > around[1]) cut = around[1]
    else if (isInScript && end > script[1]) cut = script[1]
    else if (mark && end > mark[0]) cut = mark[0]
    else if (last && start < last[0] && end < last[1]) cut = tags[lastAt(tags, start) + 1]?.[0]
    // After a wrong one, the next quote can open a right one.
    if (cut !== undefined) cuts.push(cut)
    else {
      const to = end + (slashes.length % 2 === 0 ? 0 : slashes.length) + 1
      urls.push([start, end])
      OPENING_QUOTE.lastIndex = to
      const after = style !== undefined && slashes === "" ? styleEnd(to, true) : undefined
      if (isAttribute || urlStart === start) continue
      // A script call can have the same name but take more arguments.
      if (style !== undefined && (slashes !== "" || after !== undefined)) continue
      const value = text.slice(urlStart, end)
      const sign = unescapedMarkup(value).indexOf("#")
      const fragment = sign === -1 ? undefined : writtenOffsets(value, [sign], unescapedMarkup)[0]
      apart.push({
        ...{ from: match.index, start: urlStart, fragment: urlStart + (fragment ?? value.length) },
        ...{ end, to },
      })
    }
  }
  return { urls, cuts, apart }
}

type Address = {
  readonly url: string
  readonly start: number
  readonly end: number
  readonly fragment?: Range | undefined
  /** What tells where the URL ends. Without any, it is in a longer text. */
  readonly carrier?: "quotes" | "style" | undefined
  /** Where the quoted CSS value starts, including the spaces and continuations before this URL. */
  readonly afterQuote?: number | undefined
  readonly style?: StyleCall | undefined
}

type StyleCall = {
  readonly from: number
  readonly to: number
  readonly after: number
  readonly hasComment: boolean
}

const fragmentOf = (url: string, start: number): Range | undefined => {
  const sign = url.indexOf("#")
  return sign === -1 ? undefined : [start + sign, start + url.length]
}

export function* dataUrlsIn(
  text: string,
  wholeValue = false,
  addresses = ADDRESSES
): Generator<Address> {
  if (!/data:/i.test(text)) return
  if (wholeValue && !text.includes("\0")) {
    const leading = START_VALUE.exec(text)?.[0]
    if (leading !== undefined) {
      const [url, start] = [text.slice(leading.length), leading.length]
      const fragment = fragmentOf(url, start)
      yield { url, start, end: text.length, fragment, carrier: "quotes" }
      return
    }
  }
  let offset = 0
  for (const file of text.split("\0")) {
    for (const match of file.matchAll(addresses)) {
      const [whole = "", , , quoted, css, bare] = match
      const url = quoted ?? css ?? bare
      if (url === undefined) continue
      const start = offset + match.index + whole.indexOf(url)
      const end = start + url.length
      const carrier = quoted !== undefined ? "quotes" : css !== undefined ? "style" : undefined
      yield { url, start, end, fragment: fragmentOf(url, start), carrier }
    }
    // NUL separates files, even when the first file opened a quote.
    offset += file.length + 1
  }
}

const STYLE_URL = /\burl\([ \t\n\f\r]*(["']?)/gi
const STYLE_READINGS = [
  ["&", unescapedHtml],
  ["\\", unescapedScript],
] as const

/** After a quoted CSS value, only spaces and complete CSS comments may precede the parenthesis. */
const styleEndIn = (text: string) => {
  const find = finderIn(text)
  const ends = new Map<number, number>()
  return (from: number, quoted: boolean): number | undefined => {
    let at = endOf(SPACES, text, from)
    if (!quoted || !text.startsWith("/*", at)) return text[at] === ")" ? at + 1 : undefined
    const passed: number[] = []
    do {
      const known = ends.get(at)
      if (known !== undefined) {
        at = known
        break
      }
      passed.push(at)
      const start = at + 2
      const closing = find("*/", start)
      const boundary = find("\0", start)
      if (closing === -1 || (boundary !== -1 && boundary < closing)) {
        at = -1
        break
      }
      // Openers inside the same comment can reach this position before the same run of spaces.
      const suffix = closing + 2
      const knownSuffix = ends.get(suffix)
      if (knownSuffix !== undefined) {
        at = knownSuffix
        break
      }
      passed.push(suffix)
      at = endOf(SPACES, text, suffix)
    } while (text.startsWith("/*", at))
    const closing = text[at] === ")" ? at : -1
    // Distinct openers can reach the same tail, including a tail with no valid closing.
    for (const opener of passed) ends.set(opener, closing)
    return closing === -1 ? undefined : closing + 1
  }
}

/** The value of a `url()` and where it ends. An escaped delimiter is a part of it, and NUL ends the file. */
const styleValueAt = (
  text: string,
  start: number,
  quote: string,
  styleEnd: ReturnType<typeof styleEndIn>
) => {
  let at = start
  while (at < text.length) {
    const char = text.charAt(at)
    if (char === "\0" || (char === "\\" && text[at + 1] === "\0")) return undefined
    if (char === "\\") {
      at = styleEscapeEnd(text, at)
      continue
    }
    if (quote ? char === quote : /[) \t\n\f\r]/.test(char)) break
    if (quote ? /[\n\f\r]/.test(char) : /["'(]/.test(char)) return undefined
    at += 1
  }
  const after = styleEnd(at + quote.length, quote !== "")
  if (after === undefined) return undefined
  const written = text.slice(start, at)
  const value = written.includes("\\") ? unescapedStyle(written) : written
  return { value, isEscaped: value !== written, end: at, after }
}

const BARE_STYLE_URL = /\([ \t\n\f\r]*/y
/** What CSS reads in an unquoted `url` from its parenthesis, and where the text goes on after it. */
export const bareStyleUrlAt = (text: string, parenthesis: number) => {
  BARE_STYLE_URL.lastIndex = parenthesis
  return BARE_STYLE_URL.test(text)
    ? styleValueAt(text, BARE_STYLE_URL.lastIndex, "", styleEndIn(text))
    : undefined
}

/** The fragment of a value of CSS, whose "#" can be an escape too. */
const styledFragmentAt = (text: string, start: number, end: number): Range | undefined => {
  for (let at = start; at < end; ) {
    const next = text.charAt(at) === "\\" ? styleEscapeEnd(text, at) : at + 1
    const sign = text.slice(at, next)
    if (sign === "#" || (next > at + 1 && unescapedStyle(sign) === "#")) return [at, end]
    at = next
  }
  return undefined
}

/** The data URLs in `url()` that need CSS's escapes or the bounds of its quotes. */
function* styledUrlsIn(text: string, styleClosed?: true): Generator<Address> {
  if (!text.includes("\\") && !/data:/i.test(text)) return
  const styleEnd = styleEndIn(text)
  let previous = 0
  for (const match of text.matchAll(STYLE_URL)) {
    const valueStart = match.index + match[0].length
    if (valueStart < previous) continue
    const quote = match[1] ?? ""
    const found = styleValueAt(text, valueStart, quote, styleEnd)
    if (!found) continue
    const leading = START_VALUE.exec(found.value)?.[0]
    if (leading === undefined) continue
    let start = valueStart + leading.length
    if (found.isEscaped) {
      // A continuation writes nothing, even when there is no decoded space before the URL.
      start = valueStart
      while (start < found.end) {
        const next = text[start] === "\\" ? styleEscapeEnd(text, start) : start + 1
        if (!/^[ \t\n\f\r]?$/.test(unescapedStyle(text.slice(start, next)))) break
        start = next
      }
    }
    const afterQuote = quote !== "" && (styleClosed || start > valueStart) ? valueStart : undefined
    if (!found.isEscaped && afterQuote === undefined) continue
    const fragment = styledFragmentAt(text, start, found.end)
    const url = found.value.slice(leading.length)
    const to = found.end + quote.length
    const style = quote
      ? {
          from: match.index,
          to,
          after: found.after,
          hasComment: text.startsWith("/*", endOf(SPACES, text, to)),
        }
      : undefined
    yield { url, start, end: found.end, fragment, carrier: "style", afterQuote, style }
    previous = found.end
  }
}

type Sign = "\\" | "&"
const DELIMITER = /^["'`<>() \t\n\f\r]$/

/**
 * The URLs of a text without one level of its escapes. A delimiter that an escape wrote is a part of the value,
 * as the carrier has it, unless the same kind of escape also opened that value.
 */
function* unescapedUrlsIn(text: string, wholeValue: boolean): Generator<Address> {
  const escaped = new Map<number, Sign>()
  let moved = 0
  const view = unescapedMarkup(text, (start, length, decoded) => {
    if (DELIMITER.test(decoded)) escaped.set(start - moved, text[start] === "&" ? "&" : "\\")
    moved += length - decoded.length
  })
  if (view === text || !/data:/i.test(view)) return
  // Each of them gives its place to a sign that ends nothing. Only after a space can a URL still start.
  const carried = (opener?: Sign): string => {
    const pieces: string[] = []
    let previous = 0
    for (const [at, sign] of escaped) {
      const isSpace = view.charAt(at).trim() === ""
      // The space of a script is one for the text that the script writes.
      if (sign === opener || (isSpace && sign === "\\")) continue
      pieces.push(view.slice(previous, at), isSpace ? "." : "-")
      previous = at + 1
    }
    return pieces.join("") + view.slice(previous)
  }
  const urlOf = (found: Address): Address => ({ ...found, url: view.slice(found.start, found.end) })
  // In a style, the string of a script around the URL can also end at the next one that has an escape.
  const ends = [...escaped].flatMap(([at, sign]) => (sign === "\\" ? [at] : []))
  let next = 0
  for (const found of dataUrlsIn(carried(), wholeValue)) {
    const { fragment, carrier } = found
    while (next < ends.length && (ends[next] ?? 0) < found.start) next += 1
    const end = Math.min(fragment?.[1] ?? 0, ends[next] ?? Number.POSITIVE_INFINITY)
    const isLimited = fragment !== undefined && carrier !== "quotes"
    yield { ...urlOf(found), fragment: isLimited ? [fragment[0], end] : fragment }
  }
  for (const opener of new Set(escaped.values())) {
    for (const found of dataUrlsIn(carried(opener), false, INNER_ADDRESSES)) {
      if (escaped.get(found.start - 1) === opener) yield urlOf(found)
    }
  }
}

export type WrittenUrl = {
  /** As the text has it, which is what the budget counts, unless the page shows a longer one in the same place. */
  readonly original: string
  /**
   * What its place says as it is written, and without one level of the escapes of who wrote it. Without any, it is
   * the fragment of a URL that has more levels: a place that nobody has to read, and that costs nothing.
   */
  readonly readings: readonly string[]
  readonly start: number
  readonly end: number
}

/**
 * Where the URL of an attribute starts, after the spaces that an entity can write too, and where its fragment does,
 * if all its value is one. Without a fragment, that is where the value ends.
 */
const urlIn = (value: string): Range | undefined => {
  if (!/^[ \t\n\f\r]*[d&]/i.test(value)) return undefined
  const view = unescapedHtml(value)
  const spaces = START_VALUE.exec(view)?.[0]
  if (spaces === undefined) return undefined
  const sign = view.indexOf("#")
  const places = [spaces.length, sign === -1 ? view.length : sign]
  const [start = 0, fragment = value.length] =
    view === value ? places : writtenOffsets(value, places, unescapedHtml)
  return [start, fragment]
}

/**
 * A value that is read by itself, with the place of its quotes and the one of its fragment, or its end if it has
 * none. An empty one is only a place that no URL can cross.
 */
type Carrier = {
  readonly from: number
  readonly start: number
  readonly fragment: number
  readonly end: number
  readonly to: number
  /** The original offset of the chosen CSS closing quote, which need not have been literal. */
  readonly styleEnd?: number | undefined
  /**
   * In the page of an attribute: where the URL of this style starts, and what that page reads in it. The bytes around
   * can have more levels of entities than the ones that they undo, and then they cannot find its end again.
   */
  readonly inner?: Pick<WrittenUrl, "start" | "readings"> | undefined
}
const cutAt = (place: number): Carrier => ({
  ...{ from: place, start: place, fragment: place, end: place, to: place },
})

/** Maps places from a decoded view, including spans that overlap, back to its original spelling. */
const writtenPlaces = (text: string, all: readonly number[], decode: typeof unescapedMarkup) => {
  const places = [...new Set(all)].sort((a, b) => a - b)
  const offsets = writtenOffsets(text, places, decode)
  const placeOf = new Map(places.map((place, index) => [place, offsets[index] ?? text.length]))
  return (place: number): number => placeOf.get(place) ?? text.length
}

const JS_TOKEN =
  /\/[/*]?|(\r\n|[\r\n\u2028\u2029])|([$_\p{ID_Start}][$\p{ID_Continue}]*)|(\d+)|[^\s]/gu
const JS_LINE_END = /[\r\n\u2028\u2029]/
const JS_OPERAND_SIGN = /^[([:,=?!]$/
// Contextual words such as await and yield can be the tag before a template.
const JS_OPERAND_WORDS = new Set(["return", "throw"])
const JS_DECLARATION = new Set(["const", "let", "var"])
const JS_INFIX_WORDS = new Set(["in", "instanceof", "of", "extends", "as", "satisfies"])
const JS_PREFIX_WORDS = new Set(["new", "typeof", "void", "delete", "case", "else", "do"])

// The local introductions we accept: a direct assignment, a declaration or the first argument of a call.
type JsIntro = "start" | "binding" | "bound" | "name" | "dot" | "member" | "literal" | "other"
const jsIntroAfter = (intro: JsIntro, token: string, name: string | undefined): JsIntro => {
  if (token === ";") return "start"
  if (name) {
    if (intro === "start") return JS_DECLARATION.has(name) ? "binding" : "name"
    if (intro === "binding") return "bound"
    if (intro === "dot") return "member"
  }
  if (token === "=" && (intro === "name" || intro === "bound")) return "literal"
  if (intro === "name" || intro === "member") {
    if (token === ".") return "dot"
    if (token === "(") return "literal"
  }
  return "other"
}

/** Static string text only. Interpolation or an uncertain slash ends this local proof. */
const staticJsLiteralsIn = (
  text: string,
  context: UrlContext | undefined,
  scripts?: readonly Range[]
): Range[] => {
  if (context === "text") return []
  const ranges = scripts ?? [[0, text.length] as const]
  const script = scripts !== undefined || context === "script"
  const found: Range[] = []
  const find = finderIn(text)
  for (const [start, end] of ranges) {
    JS_TOKEN.lastIndex = start
    let intro: JsIntro = "start"
    let previous = ""
    let operand = false
    let canEnd = false
    let lineBreak = false
    let groups = 0
    let blocks = 0
    let sawAssignment = false
    for (let match = JS_TOKEN.exec(text); match && match.index < end; match = JS_TOKEN.exec(text)) {
      const [token, line, name, number] = match
      if (line) {
        lineBreak = true
        continue
      }
      if (token === "/*") {
        const close = find("*/", JS_TOKEN.lastIndex)
        if (close === -1 || close + 2 > end) break
        lineBreak ||= JS_LINE_END.test(text.slice(JS_TOKEN.lastIndex, close))
        JS_TOKEN.lastIndex = close + 2
        continue
      }
      if (token === "//") {
        let at = JS_TOKEN.lastIndex
        while (at < end && !JS_LINE_END.test(text.charAt(at))) at += 1
        JS_TOKEN.lastIndex = at
        continue
      }
      if (token === "/") break
      const property = previous === "." || previous === "#"
      // A reserved declaration introducer can prove its own local prefix without parsing the prior line.
      // Other introductions still need the conservative ASI boundary. A quote alone proves neither.
      if (lineBreak && groups === 0 && (script || blocks === 0) && !property && name) {
        const declaration = name === "const" || name === "var"
        const asi =
          canEnd &&
          !JS_INFIX_WORDS.has(name) &&
          (script || sawAssignment || JS_DECLARATION.has(name))
        if (declaration || asi) intro = "start"
      }
      const literal = token === '"' || token === "'" || token === "`"
      if (literal) {
        const first = JS_TOKEN.lastIndex
        let at = first
        for (; at < end; at += 1) {
          const sign = text[at]
          if (sign === token) break
          if (sign === "\\") at += text.startsWith("\r\n", at + 1) ? 2 : 1
          else if (token === "`" ? text.startsWith("${", at) : sign === "\r" || sign === "\n") break
        }
        if (at >= end || text[at] !== token) break
        if (intro === "start" || intro === "literal" || (script && operand)) {
          found.push([first, at])
        }
        JS_TOKEN.lastIndex = at + 1
      }
      if (token === "(" || token === "[") groups += 1
      if (token === ")" || token === "]") groups = Math.max(0, groups - 1)
      if (token === "{") blocks += 1
      if (token === "}") blocks = Math.max(0, blocks - 1)
      const keywordOperand = !property && name !== undefined && JS_OPERAND_WORDS.has(name)
      const endsName =
        name !== undefined &&
        (property ||
          (!keywordOperand &&
            !JS_DECLARATION.has(name) &&
            !JS_INFIX_WORDS.has(name) &&
            !JS_PREFIX_WORDS.has(name)))
      canEnd =
        literal ||
        number !== undefined ||
        endsName ||
        token === ")" ||
        token === "]" ||
        token === "}"
      operand = JS_OPERAND_SIGN.test(token) || keywordOperand
      intro = jsIntroAfter(intro, token, name)
      sawAssignment ||= intro === "literal" && token === "="
      previous = token
      lineBreak = false
    }
  }
  return found
}

type StyleReading = "literal" | "html" | "script"
type QuotedStyle = Address & { readonly style: StyleCall; readonly afterQuote: number }

/** Select a closure while all its readings still have their original trailing context. */
function* styleCarriersIn(
  text: string,
  markup: Markup,
  literalsIn: () => Range[],
  entitiesIn: () => readonly Range[]
): Generator<QuotedStyle> {
  const { closed, scripts, marks } = markup
  const byCall = new Map<number, Partial<Record<StyleReading, QuotedStyle>>>()
  const add = (urls: Iterable<Address>, reading: StyleReading) => {
    for (const url of urls) {
      if (!url.style || url.afterQuote === undefined) continue
      const { from, after } = url.style
      const around = closed[lastAt(closed, from)]
      const script = scripts[lastAt(scripts, from)]
      const edge = script && from < script[1] ? script[1] : marks[lastAt(marks, from) + 1]?.[0]
      if (around && from < around[1] && after > around[1]) continue
      if (edge !== undefined && after > edge) continue
      const known = byCall.get(from) ?? {}
      known[reading] = { ...url, style: url.style, afterQuote: url.afterQuote }
      byCall.set(from, known)
    }
  }
  const hasEscapes = text.includes("\\") || text.includes("&")
  if (!hasEscapes && !text.includes("/*")) return
  add(styledUrlsIn(text, true), "literal")
  for (const [sign, decode] of STYLE_READINGS) {
    const view = decode(text)
    if (view !== text) {
      add(
        atWrittenOffsets(text, decode, styledUrlsIn(view, true)),
        sign === "&" ? "html" : "script"
      )
    }
  }
  let literals: Range[] | undefined
  let entities: readonly Range[] | undefined
  for (const { literal, html, script } of byCall.values()) {
    const ends = [literal?.end, html?.end, script?.end].filter((end) => end !== undefined)
    const conflict = ends.some((end) => end !== ends[0])
    let chosen = literal ?? html ?? script
    if (conflict) {
      if (html) {
        entities ??= entitiesIn()
        const region = entities[lastAt(entities, html.style.from)]
        if (region && html.style.after <= region[1]) {
          yield html
          continue
        }
      }
      if (script) {
        literals ??= literalsIn()
        const region = literals[lastAt(literals, script.style.from)]
        if (region && script.style.after <= region[1]) chosen = script
        else if (!literal) continue
      }
    }
    if (chosen && (chosen.style.hasComment || conflict)) yield chosen
  }
}

// As many as the pages in attributes that are read.
const PAGE_DEPTH = 3

/** The URL of a style whose end is already known, as the text that has it reads it. */
const styleUrlIn = (text: string, { from, to, styleEnd, inner }: Carrier): Carrier["inner"] => {
  if (inner || styleEnd === undefined) return inner
  const urls = urlsIn(text.slice(from, to), true, styleEnd - from)
  const url = urls.find(({ end }) => from + end === styleEnd)
  return url && { start: from + url.start, readings: url.readings }
}

/** The ones of a file: each URL that is a whole attribute, also in the pages that other attributes write. */
const fileCarriersIn = (text: string, depth: number, context?: UrlContext): Carrier[] => {
  const isPage = context === "page"
  const markup = markupIn(text, depth, isPage)
  const isHtml = isPage || (context === undefined && MARKUP_START.test(text))
  // Only a doubt about a script or a page in an attribute needs the elements.
  let known: HtmlParts | undefined
  const parts = () => (known ??= htmlPartsIn(text, isPage))
  const literalsIn = () => staticJsLiteralsIn(text, context, isHtml ? parts().scripts : undefined)
  // A script reads no entity, and a value has none left.
  const entitiesIn = () =>
    isHtml ? (parts().entities ?? xmlAttributesIn(text, markup.attributes)) : []
  const found: Carrier[] = []
  for (const [start, end] of markup.comments) found.push(cutAt(start), cutAt(end))
  // Each text and each attribute of a markup file is read by itself, also when a reference writes its quotes.
  for (const [start, end] of markup.marks) found.push(cutAt(start), cutAt(end))
  for (const { start, end, isQuoted } of markup.attributes) {
    if (markup.marks.length > 0) found.push(cutAt(isQuoted ? end + 1 : end))
    const value = text.slice(start, end)
    const url = urlIn(value)
    // In a tag, a backslash does not keep the quote in the value.
    if (url || (isQuoted && value.endsWith("\\"))) {
      const quote = isQuoted ? 1 : 0
      const [urlStart, fragment] = url ?? [0, value.length]
      found.push({
        ...{ from: start - quote, start: start + urlStart, fragment: start + fragment },
        ...{ end, to: end + quote },
      })
      continue
    }
    const view = depth < PAGE_DEPTH && /[<&]/.test(value) ? unescapedHtml(value) : ""
    // A page can also be only a text.
    const isInner = /[<&]/.test(view) && isHtml && parts().pages.has(start)
    const inside =
      isInner || view.includes("<") ? carriersIn(view, depth + 1, isInner ? "page" : "text") : []
    if (inside.length === 0) continue
    const inners = inside.map((one) => styleUrlIn(view, one))
    const places = inside.flatMap((one, index) => [
      one.from,
      one.start,
      inners[index]?.start ?? one.start,
      one.styleEnd ?? inners[index]?.start ?? one.start,
      one.fragment,
      one.end,
      one.to,
    ])
    const offsets = writtenOffsets(value, places, unescapedHtml)
    for (const [index, one] of inside.entries()) {
      const at = (place: number) => start + (offsets[index * 7 + place] ?? value.length)
      const inner = inners[index]
      found.push({
        from: at(0),
        start: at(1),
        inner: inner && { start: at(2), readings: inner.readings },
        styleEnd: one.styleEnd === undefined ? undefined : at(3),
        fragment: at(4),
        end: at(5),
        to: at(6),
      })
    }
  }
  const { urls, cuts, apart } = quotedUrlsIn(text, markup)
  for (const place of cuts) found.push(cutAt(place))
  for (const one of apart) found.push(one)
  const quoteEnds = new Map<number, number>()
  for (const {
    style: { from, to },
    end,
    afterQuote,
  } of styleCarriersIn(text, markup, literalsIn, entitiesIn)) {
    found.push({ from, start: from, fragment: to, end: to, to, styleEnd: end })
    quoteEnds.set(afterQuote, to)
  }
  const carriers: Carrier[] = []
  let previous = 0
  for (const one of found.toSorted((first, second) => first.from - second.from)) {
    // A tag that is written in a URL between quotes is a text of that URL.
    const outer = urls[lastAt(urls, one.from)]
    const isInUrl = outer && one.from < Math.min(outer[1], quoteEnds.get(outer[0]) ?? outer[1])
    if (isInUrl || one.from < previous) continue
    carriers.push(one)
    previous = one.to
  }
  return carriers
}

/** In order, and none of them inside of another one. NUL ends every tag, comment and quote. */
const carriersIn = (text: string, depth = 0, context?: UrlContext): Carrier[] => {
  const found: Carrier[] = []
  let offset = 0
  for (const file of text.split("\0")) {
    for (const one of fileCarriersIn(file, depth, context)) {
      const { from, start, fragment, end, to, inner } = one
      found.push({
        ...one,
        ...{ from: offset + from, start: offset + start, fragment: offset + fragment },
        ...{ end: offset + end, to: offset + to },
        inner: inner && { ...inner, start: offset + inner.start },
        styleEnd: one.styleEnd === undefined ? undefined : offset + one.styleEnd,
      })
    }
    offset += file.length + 1
  }
  return found
}

/**
 * The fragments of the URLs that are whole attributes, by their places in the text. An attribute that writes a page
 * with markup is no URL for that page, so it only has the ones of the attributes inside. A page also has what it never
 * reads as a value, as a comment: a directive there is only a text of its bytes.
 */
export const attributeFragmentsIn = (text: string, context?: "page"): Range[] => {
  const found: Range[] = []
  let offset = 0
  for (const file of text.split("\0")) {
    const isPage = context === "page" || isUrlPage(file)
    for (const [start, end] of fragmentsIn(file, 0, isPage, context)) {
      found.push([offset + start, offset + end])
    }
    offset += file.length + 1
  }
  return found
}
/** In a known page, a loose quote of a text opens nothing that crosses its elements. */
const fragmentsIn = (text: string, depth: number, isPage: boolean, context?: "page"): Range[] => {
  const fragments = carriersIn(text, depth, context).flatMap(({ fragment, end }): Range[] =>
    fragment < end ? [[fragment, end]] : []
  )
  // A page can also start as XML does, and a frame in a drawing is still no page.
  const { pages, entities = [], raws } = htmlPartsIn(text, true)
  const found: Range[][] = []
  let previous = 0
  for (const [start, end] of depth < PAGE_DEPTH ? entities : []) {
    if (!pages.has(start)) continue
    const first = lastAt(fragments, start - 1) + 1
    const next = lastAt(fragments, end - 1) + 1
    const value = text.slice(start, end)
    const view = unescapedHtml(value)
    const isInnerPage = isPage || START_VALUE.test(view)
    if ((first === next && !isInnerPage) || isOnlyText(view)) continue
    const inner = fragmentsIn(view, depth + 1, isInnerPage, "page")
    const places = writtenOffsets(value, inner.flat(), unescapedHtml)
    const written = inner.map(
      (_, index): Range => [
        start + (places[index * 2] ?? value.length),
        start + (places[index * 2 + 1] ?? value.length),
      ]
    )
    found.push(fragments.slice(previous, first), written)
    previous = next
  }
  const all = [...found, fragments.slice(previous)].flat()
  if (!isPage) return all
  let read = 0
  for (const [start, end] of inRangeOrder([...entities, ...raws])) {
    if (start > read) all.push([read, start])
    read = Math.max(read, end)
  }
  if (read < text.length) all.push([read, text.length])
  return inRangeOrder(all)
}
const inRangeOrder = (ranges: readonly Range[]): Range[] =>
  ranges.toSorted((first, second) => first[0] - second[0])
/** A page without any markup. */
const isOnlyText = (page: string): boolean =>
  (htmlPartsIn(page, true).entities ?? []).some(
    ([start, end]) => start === 0 && end === page.length
  )
/** A page with markup that is also all a URL, as an attribute can write it. */
const isUrlPage = (text: string): boolean => START_VALUE.test(text) && !isOnlyText(text)

/** Where the fragment of an interpreted attribute starts, if all of it is a URL, or else where the value ends. */
export const fragmentStartIn = (value: string): number => {
  const sign = START_VALUE.test(value) ? value.indexOf("#") : -1
  return sign === -1 ? value.length : sign
}

const atWrittenOffsets = (
  text: string,
  decode: typeof unescapedMarkup,
  found: Iterable<Address>
): Address[] => {
  const urls = [...found]
  if (urls.length === 0) return []
  // A URL can be inside of another one, so their places are only in order once they are sorted.
  const all = urls.flatMap(({ start, end, fragment = [], afterQuote = start, style }) => [
    afterQuote,
    start,
    end,
    ...fragment,
    ...(style ? [style.from, style.to, style.after] : []),
  ])
  const written = writtenPlaces(text, all, decode)
  return urls.map(
    (url): Address => ({
      ...url,
      start: written(url.start),
      end: written(url.end),
      afterQuote: url.afterQuote === undefined ? undefined : written(url.afterQuote),
      fragment: url.fragment && [written(url.fragment[0]), written(url.fragment[1])],
      style: url.style && {
        ...url.style,
        from: written(url.style.from),
        to: written(url.style.to),
        after: written(url.style.after),
      },
    })
  )
}

/** The ones of a text whose quotes can all have an escape. */
const urlsIn = (text: string, wholeValue: boolean, styleEnd?: number): WrittenUrl[] => {
  const found = new Map<number, Omit<WrittenUrl, "original">>()
  const fragments = new Map<number, Range[]>()
  // Each reading of CSS gets its offsets from the text that wrote it.
  // A proven parenthesis closes the style without bringing its trailing comments into the value.
  const styleClosed = styleEnd === undefined ? undefined : true
  const styleText = styleClosed ? `${text})` : text
  const styled = [...styledUrlsIn(styleText, styleClosed)]
  for (const [, decode] of STYLE_READINGS) {
    const view = decode(styleText)
    if (view === styleText) continue
    for (const url of atWrittenOffsets(text, decode, styledUrlsIn(view, styleClosed)))
      styled.push(url)
  }
  const byQuote = new Map<number, Address>()
  const fits = (url: Address): boolean =>
    styleEnd === undefined || url.style?.from !== 0 || url.end === styleEnd
  for (const url of styled) {
    const { afterQuote, end, start } = url
    if (afterQuote === undefined || !fits(url)) continue
    const known = byQuote.get(afterQuote)
    if (!known || end > known.end || (end === known.end && start > known.start)) {
      byQuote.set(afterQuote, url)
    }
  }
  const cssStarts = [...byQuote.entries()]
    .map(([afterQuote, { start }]): Range => [afterQuote, start])
    .sort((a, b) => a[0] - b[0])
  const add = (urls: Iterable<Address>) => {
    for (const { url, start, end, fragment, carrier } of urls) {
      const prefix = cssStarts[lastAt(cssStarts, start)]
      const style = prefix && start <= prefix[1] ? byQuote.get(prefix[0]) : undefined
      // Readings of the whole value share its written place. A bare prefix is not another URL.
      if (style && end !== style.end) continue
      const written = style?.start ?? start
      if (fragment && carrier) {
        fragments.set(written, [...(fragments.get(written) ?? []), fragment])
      }
      const known = found.get(written)?.readings ?? []
      // Another fragment is no other data.
      const isKnown = known.some((one) => withoutFragment(one) === withoutFragment(url))
      found.set(written, { readings: isKnown ? known : [...known, url], start: written, end })
    }
  }
  add(dataUrlsIn(text, wholeValue))
  add(atWrittenOffsets(text, unescapedMarkup, unescapedUrlsIn(text, wholeValue)))
  add(styled.filter(fits))
  const urls: WrittenUrl[] = []
  let open: Range[] = []
  for (const one of [...found.values()].toSorted((first, second) => first.start - second.start)) {
    open = open.filter(([, end]) => end > one.start)
    if (open.some(([start]) => start < one.start)) continue
    open.push(...(fragments.get(one.start) ?? []))
    urls.push({ ...one, original: text.slice(one.start, one.end) })
  }
  return urls
}

/** What a text is: the bytes of an HTML page, or a value that one shows. Absent for a file, which tells it itself. */
export type UrlContext = "page" | "script" | "text"

const urlsOf = (
  text: string,
  wholeValue: boolean,
  context: UrlContext | undefined,
  depth: number
): WrittenUrl[] => {
  const isUrl = wholeValue && !text.includes("\0") && START_VALUE.test(text)
  const urls: WrittenUrl[] = []
  const addFrom = (
    from: number,
    to: number,
    isWhole: boolean,
    fragment = to,
    styleEnd?: number
  ): boolean => {
    let isRead = false
    const closing = styleEnd === undefined ? undefined : styleEnd - from
    for (const one of from === to ? [] : urlsIn(text.slice(from, to), isWhole, closing)) {
      if (one.start === 0) isRead = true
      if (from + one.start >= fragment) continue
      urls.push({ ...one, start: from + one.start, end: from + one.end })
    }
    return isRead
  }
  let previous = 0
  const carriers = isUrl ? [] : carriersIn(text, 0, context)
  for (const { from, start, fragment, end, to, styleEnd, inner } of carriers) {
    addFrom(previous, from, false)
    previous = to
    if (inner && styleEnd !== undefined) {
      // The place is the one that the page inside gives, and these bytes read it when they find the same one.
      const own = urlsIn(text.slice(from, to), true, styleEnd - from).find(
        (one) => from + one.start === inner.start && from + one.end === styleEnd
      )
      const { readings } = own ?? inner
      urls.push({
        original: text.slice(inner.start, styleEnd),
        readings,
        start: inner.start,
        end: styleEnd,
      })
      continue
    }
    // The page below may be the one that reads this URL. Its fragment is already no other URL, nor a loose Base64.
    if (!addFrom(start, end, true, fragment, styleEnd) && fragment < end) {
      urls.push({ original: text.slice(fragment, end), readings: [], start: fragment, end })
    }
  }
  addFrom(previous, text.length, wholeValue && previous === 0)
  const inner = context === "page" ? noteShown(text, urls, depth) : []
  noteEscaped(text, urls)
  const all = inner.length > 0 ? inOrder([...urls, ...inner]) : urls
  return isUrl && context === "page" ? withPageUrls(text, all, depth) : all
}
const inOrder = (urls: readonly WrittenUrl[]): WrittenUrl[] =>
  urls.toSorted((first, second) => first.start - second.start)

/**
 * An attribute that starts as a URL can also write a page with markup. It is still read as a single URL, which has the
 * cost of all of it and is the same place as the first URL of that page. Each other URL of the page has its own cost.
 */
const withPageUrls = (text: string, urls: WrittenUrl[], depth: number): WrittenUrl[] => {
  const [whole, ...others] = urls
  if (!whole || isOnlyText(text)) return urls
  const items = urlsOf(text, false, "page", depth).filter(({ readings }) => readings.length > 0)
  const first = items.find(({ start }) => start === whole.start)
  if (!first) return urls
  const shown = occurrenceOf(first)
  const place = { ...occurrenceOf(whole), shown: [...shownIn(whole.original), ...shown.shown] }
  const known = new Set(whole.readings.map(withoutFragment))
  const readings = first.readings.filter((url) => !known.has(withoutFragment(url)))
  const joined = { ...whole, readings: [...whole.readings, ...readings] }
  occurrences.set(joined, place)
  for (const one of items) {
    // What is in the fragment of the first one has no other cost.
    const { start, end } = occurrenceOf(one)
    if (start === shown.start && end === shown.end) occurrences.set(one, place)
  }
  wholePages.add(joined)
  // The attribute and the page can read two URLs from the same place, which is charged once.
  const byStart = new Map(items.map((one) => [one.start, one]))
  const further = others.filter((one) => {
    const same = byStart.get(one.start)
    return same?.end !== one.end || one.readings.some((url) => !same.readings.includes(url))
  })
  for (const one of further) {
    const same = byStart.get(one.start)
    if (!same || one.readings.length === 0) continue
    const before = occurrenceOf(same)
    joinReadings(text, one, same)
    // The other reading of an escape stays with it.
    for (const at of [one.start - 1, one.start + 1]) {
      const pair = byStart.get(at)
      if (pair && occurrences.get(pair) === before) occurrences.set(pair, occurrenceOf(same))
    }
  }
  return inOrder([joined, ...items.filter((one) => one !== first), ...further])
}
/** The attributes that are read as a single URL and that also write a page with others. */
const wholePages = new WeakSet<object>()

/**
 * Every explicit URL by its place in the text, before any of them is taken out. An escape of a script, of HTML or
 * of a CSS `url()` can write the scheme, the payload or the `#`. Its end is the one of what carries it. A
 * script or a page can also write a style, and that is the only case with two levels. What starts in the
 * fragment of another URL is only a text of it.
 */
export const writtenDataUrlsIn = (
  text: string,
  wholeValue = false,
  context?: UrlContext
): WrittenUrl[] => urlsOf(text, wholeValue, context, 0)

/** A page reads each line break as LF before anything else, so only a reference can still write a CR. */
const withLineFeeds = (text: string): string => text.replaceAll(/\r\n?/g, "\n")

type Occurrence = {
  /** The longest that the bytes write of it, which is what the budget counts, and where that is. */
  readonly cost: string
  readonly start: number
  readonly end: number
  /** Where its fragment starts, when the page shows it. */
  readonly fragment?: number | undefined
  /** How the page can show it. */
  readonly shown: readonly string[]
}
/** What is known of the place of a URL besides its reading, by the very object of that place. */
const occurrences = new WeakMap<object, Occurrence>()
/** What a URL costs. All the readings of a single place give the same object, and two places never do. */
export const occurrenceOf = (one: WrittenUrl): Occurrence =>
  occurrences.get(one) ?? {
    ...{ cost: one.original, start: one.start, end: one.end },
    shown: shownIn(one.original),
  }

/**
 * In `\data:`, a script reads the backslash and the letter as that letter, and any other text only the letter. Both
 * readings are of a single URL when they end in the same place: then it has the cost of all that they write.
 */
const noteEscaped = (text: string, urls: readonly WrittenUrl[]) => {
  if (!text.includes("\\")) return
  const byStart = new Map(
    urls.flatMap((one) => (one.readings.length > 0 ? [[one.start, one] as const] : []))
  )
  for (const [start, escaped] of byStart) {
    const plain = byStart.get(start + 1)
    if (plain?.end !== escaped.end || !/^\\d$/i.test(text.slice(start, start + 2))) continue
    joinReadings(text, escaped, plain)
  }
}
/** Both readings are of one place, with the longest that they write. */
const joinReadings = (text: string, escaped: WrittenUrl, plain: WrittenUrl) => {
  const [one, other] = [occurrenceOf(escaped), occurrenceOf(plain)]
  const [start, end] = [Math.min(one.start, other.start), Math.max(one.end, other.end)]
  const shown = [...one.shown, ...other.shown]
  const fragment = one.fragment ?? other.fragment
  const both = { cost: text.slice(start, end), start, end, fragment, shown }
  occurrences.set(escaped, both)
  occurrences.set(plain, both)
}

/**
 * Whether a reading of this URL keeps the first `#` that it writes, after a whole header. Its escapes can be of a script
 * or of a style, but a reading that decodes an entity takes the sign of a numeric one too.
 */
const keepsSign = ({ original, readings }: WrittenUrl): boolean => {
  const address = withoutFragment(original)
  const views = address.includes("\\")
    ? [address, unescapedScript(address), unescapedStyle(address)]
    : [address]
  return views.some(
    (view) => START_VALUE.test(view) && readings.some((url) => withoutFragment(url) === view)
  )
}

/**
 * The bytes and the value of a same text can end a URL in two places: at a quote that an entity writes, or where the
 * whole value does. Both are read, and are a single URL if they start in the same place. Each text of the page is
 * read once as its value is, and the page of an attribute as its own bytes are.
 */
const noteShown = (text: string, urls: readonly WrittenUrl[], depth: number): WrittenUrl[] => {
  const written = urls.filter(({ readings }) => readings.length > 0)
  const inner: WrittenUrl[] = []
  if (written.length === 0 || text.includes("\0")) return inner
  const { entities = [], raws, pages, scripts } = htmlPartsIn(text, true)
  const byText = new Map<Range, WrittenUrl[]>()
  for (const one of written) {
    const around = [entities, raws].map((ranges) => ranges[lastAt(ranges, one.start)])
    const range = around.find((each) => each && one.start < each[1] && one.end <= each[1])
    if (!range) continue
    const others = byText.get(range)
    if (others) others.push(one)
    else byText.set(range, [one])
  }
  const rawTexts = new Set(raws)
  const scriptStarts = new Set(scripts.map(([start]) => start))
  for (const [range, ones] of byText) {
    const [from, to] = range
    const [first] = ones
    const isPage = pages.has(from) && depth < PAGE_DEPTH
    // A whole value is already the same URL in both, unless an escape of a script can end it before.
    const isWhole = first?.end === to && /^[ \t\n\f\r]*$/.test(text.slice(from, first.start))
    if (isWhole && ones.length === 1 && !isPage && !/[\\#&]/.test(first.original)) continue
    const isRaw = rawTexts.has(range)
    const decode = isRaw ? (raw: string) => raw : unescapedHtml
    const context = isPage ? "page" : isRaw && scriptStarts.has(from) ? "script" : "text"
    const part = text.slice(from, to)
    const shownUrls = urlsOf(decode(part), true, context, depth + 1).filter(
      ({ readings }) => readings.length > 0
    )
    const values = shownUrls.map((one): readonly [number, Occurrence] => {
      const value = occurrenceOf(one)
      // HTML decodes this text no more, so its first `#` starts the fragment. Only when the URL itself needs one
      // more decoding, as in `&#100;ata:,`, the sign of a numeric entity does not.
      const signs = keepsSign(one) ? /#/ : /(?<!&(?=#(?:\d|x[\da-f])))#/i
      const sign = isPage ? -1 : one.original.search(signs)
      return [one.start, sign === -1 ? value : { ...value, fragment: one.start + sign }]
    })
    const places = values.flatMap(([at, value]) => [
      ...[at, value.start, value.end],
      value.fragment ?? at,
    ])
    if (isPage) for (const { end } of shownUrls) places.push(end)
    const placeOf = writtenPlaces(part, places, decode)
    const shownFrom = new Map(values.map(([at, value]) => [from + placeOf(at), value]))
    const starts = new Set(ones.map(({ start }) => start))
    const joined = new Map<Occurrence, WrittenUrl>()
    // What starts in the fragment of a URL that the page shows is a text of it, and has no other cost.
    // The page inside may know one only from what its own page shows, and then that one starts before this text.
    const isOuter = ([at, { fragment = at }]: readonly [number, Occurrence]) => at <= fragment
    const outers = [...values.filter((each) => !isOuter(each)), ...values.filter(isOuter)].flatMap(
      ([at, value]) =>
        value.fragment === undefined
          ? []
          : [{ value, at: from + placeOf(at > value.fragment ? value.start : at) }]
    )
    const fragmentAt = ({ fragment = 0 }: Occurrence) => from + placeOf(fragment)
    const fragments = outers
      .map(({ value }): Range => [fragmentAt(value), from + placeOf(value.end)])
      .sort((a, b) => a[0] - b[0])
    const outerOf = new Map(outers.map((outer) => [fragmentAt(outer.value), outer]))
    const inside: WrittenUrl[] = []
    for (const one of ones) {
      const value = shownFrom.get(one.start)
      const isInside = value?.fragment !== undefined && one.start > from + placeOf(value.fragment)
      if (!value || isInside) {
        inside.push(one)
        continue
      }
      const shownAt = [from + placeOf(value.start), from + placeOf(value.end)] as const
      // The backslash before it can be of an entity, unless these bytes already have a URL there.
      const start = starts.has(shownAt[0]) ? one.start : Math.min(one.start, shownAt[0])
      const end = Math.max(one.end, shownAt[1])
      const shown = decode(withLineFeeds(text.slice(...shownAt)))
      const isLonger = start < one.start || end > one.end
      occurrences.set(one, {
        ...{ cost: text.slice(start, end), start, end },
        fragment: value.fragment === undefined ? undefined : from + placeOf(value.fragment),
        shown: isLonger ? [shown] : [...shownIn(one.original), shown],
      })
      // The bytes of the page inside can prove that two readings of these ones are of a single place.
      const other = joined.get(value)
      if (isPage && other) joinReadings(text, other, one)
      joined.set(value, one)
    }
    const byStart = new Map(ones.map((one) => [one.start, one]))
    const unfound = new Map<Occurrence, Occurrence>()
    for (const one of inside) {
      const fragment = fragments[lastAt(fragments, one.start)]
      const outer = fragment && one.start < fragment[1] ? outerOf.get(fragment[0]) : undefined
      if (!fragment || !outer) continue
      const { at, value } = outer
      // These bytes may not find the one around it, when they write its scheme with more levels.
      const known = byStart.get(at)
      let place = known ? occurrenceOf(known) : unfound.get(value)
      if (!place) {
        const [start, end] = [from + placeOf(value.start), from + placeOf(value.end)]
        const cost = text.slice(start, end)
        const shown = [decode(withLineFeeds(cost))]
        place = { ...{ cost, start, end, shown }, fragment: fragment[0] }
        unfound.set(value, place)
      }
      occurrences.set(one, place)
    }
    if (!isPage) continue
    // These bytes can read a whole attribute as a single URL too, and then they have no other one of its page.
    let singleEnd = from
    for (const one of shownUrls) {
      const [start, end] = [from + placeOf(one.start), from + placeOf(one.end)]
      if (start < singleEnd && !starts.has(start)) {
        const url = { original: text.slice(start, end), readings: one.readings, start, end }
        const value = occurrenceOf(one)
        const place = { start: from + placeOf(value.start), end: from + placeOf(value.end) }
        const cost = text.slice(place.start, place.end)
        // These bytes can already have another reading of the same place.
        const known = joined.get(value)
        const shown = [decode(withLineFeeds(cost))]
        occurrences.set(url, known ? occurrenceOf(known) : { ...place, cost, shown })
        inner.push(url)
      }
      const same = wholePages.has(one) ? byStart.get(start) : undefined
      if (same?.end !== end) continue
      wholePages.add(same)
      singleEnd = Math.max(singleEnd, end)
    }
  }
  return inner
}
/** Without knowing where a page has it: a script shows it as it is, and an attribute without its entities. */
const shownIn = (original: string): string[] => {
  const read = withLineFeeds(original)
  return [read, unescapedHtml(read)]
}

/** A page, by the spellings that its bytes explain and the ones that it shows and they still do not. */
export type UrlPage = { readonly written: Set<string>; readonly shown: Set<string> }
export const urlPage = (): UrlPage => ({ written: new Set(), shown: new Set() })

/**
 * Where a text comes from: the page that shows it, as a browser reads it, and the page that its own bytes write.
 * A `srcdoc` has both. Without any of them, it is only a text of a file.
 */
export type UrlPlace = { readonly shownBy?: UrlPage; readonly writes?: UrlPage }

/**
 * Share one encoded-size and distinct-URL budget across the surfaces of an inspection. Each spelling of the bytes
 * counts. What a page shows only counts while the bytes of that same page do not explain it, in any order. When they
 * come first, as in every reader of a page, no cost is ever given back.
 */
export const inspectDataUrls = (limits = LIMITS) => {
  let volume = 0
  let count = 0
  const seen = new Set<string>()
  const holders = new Map<string, Set<UrlPage | "bytes">>()
  const hold = (original: string, holder: UrlPage | "bytes") => {
    const known = holders.get(original)
    if (known) {
      known.add(holder)
      return
    }
    holders.set(original, new Set([holder]))
    volume += Buffer.byteLength(original)
    count += 1
  }
  const release = (original: string, page: UrlPage) => {
    const known = holders.get(original)
    if (!known?.delete(page) || known.size > 0) return
    holders.delete(original)
    volume -= Buffer.byteLength(original)
    count -= 1
  }
  const charge = (original: string, { shownBy, writes }: UrlPlace, one?: Occurrence) => {
    const cost = one?.cost ?? original
    if (!shownBy) hold(cost, "bytes")
    else if (!shownBy.written.has(cost)) {
      shownBy.shown.add(cost)
      hold(cost, shownBy)
    }
    if (writes) {
      for (const value of one?.shown ?? shownIn(original)) {
        writes.written.add(value)
        if (writes.shown.delete(value)) release(value, writes)
      }
    }
    if (volume > limits.bytes || count > limits.count) throw closedError(DATA_URL_PROBLEM)
  }
  return (written: Pick<WrittenUrl, "original" | "readings">, place: UrlPlace = {}): Buffer[] => {
    const { original, readings } = written
    if (readings.length === 0) return []
    charge(original, place, occurrences.get(written))
    const decoded: Buffer[] = []
    for (const url of readings) {
      if (seen.has(url)) continue
      seen.add(url)
      const bytes = dataBytes(url)
      if (bytes) decoded.push(bytes)
    }
    return decoded
  }
}
