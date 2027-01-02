import { type DefaultTreeAdapterTypes, ErrorCodes, html as spec, parse } from "parse5"

import { isInlineJavaScript, type UrlContext, type UrlPlace, urlPage } from "./data-urls.ts"

type Node = DefaultTreeAdapterTypes.Node
export type HtmlElement = DefaultTreeAdapterTypes.Element

/** Bytes that say the encoding are not of the page, and a browser takes them away too. */
const MARK = "\uFEFF"

/** A page as a browser reads it. The places of its tags are counted after the mark, if it has one. */
export const parsePage = (html: string, duplicateAttribute?: (offset: number) => void) =>
  parse(html.startsWith(MARK) ? html.slice(MARK.length) : html, {
    sourceCodeLocationInfo: true,
    onParseError: ({ code, startOffset }) => {
      if (code === ErrorCodes.duplicateAttribute) duplicateAttribute?.(startOffset)
    },
  })

export const attributeOf = ({ attrs }: HtmlElement, name: string): string | undefined =>
  attrs.find((attribute) => attribute.name === name)?.value

const isElement = (node: Node): node is HtmlElement => "tagName" in node
/** A drawing has a `title` and a `script` of its own, which are not the ones of HTML. */
const isHtml = ({ namespaceURI }: HtmlElement): boolean => namespaceURI === spec.NS.HTML

export const childElements = (node: Node): HtmlElement[] =>
  "childNodes" in node ? node.childNodes.filter(isElement) : []

/**
 * Every element of the page. What is in an attribute, a comment, a `template`, a `noscript` or the text of a
 * script is not one.
 */
export const allElements = (node: Node): HtmlElement[] =>
  childElements(node).flatMap((element) => [
    ...(isHtml(element) ? [element] : []),
    ...allElements(element),
  ])

/** Finds tags whose attribute positions refer to the supplied string, including any initial mark. */
export const locatedTags = (html: string, tag: string) => {
  const duplicates: number[] = []
  const page = parse(html, {
    sourceCodeLocationInfo: true,
    onParseError: ({ code, startOffset }) => {
      if (code === ErrorCodes.duplicateAttribute) duplicates.push(startOffset)
    },
  })
  return allElements(page)
    .filter(({ tagName }) => tagName === tag)
    .map((element) => {
      const start = element.sourceCodeLocation?.startTag
      const duplicateAttributes =
        start !== undefined &&
        duplicates.some((at) => at >= start.startOffset && at < start.endOffset)
      return { element, duplicateAttributes }
    })
}

const NESTED_PAGE_LIMIT = 3

// These elements can split a phrase without starting a different text region.
const INLINE_TEXT = new Set([
  "a",
  "abbr",
  "b",
  "bdi",
  "bdo",
  "cite",
  "code",
  "data",
  "del",
  "dfn",
  "em",
  "i",
  "ins",
  "kbd",
  "label",
  "mark",
  "q",
  "s",
  "samp",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "time",
  "u",
  "var",
  "wbr",
])

/**
 * Reads each node and attribute as before, plus each contiguous inline text group once. Each one tells the page
 * that shows it, which is `page` for the ones of this HTML. The bytes of a page in an attribute come before what it
 * shows.
 */
export function* htmlSearchValues(
  html: string,
  page = urlPage(),
  depth = 0
): Generator<
  { text: string; rawHtml?: true; isAttribute?: true; urlContext?: UrlContext } & UrlPlace
> {
  const pending: (Node | null)[] = [parse(html, { scriptingEnabled: false })]
  const pieces: string[] = []
  const finish = (): string | undefined => {
    const value = pieces.length > 1 ? pieces.join("") : undefined
    pieces.length = 0
    return value
  }
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    const boundary =
      node === null ||
      (isElement(node) &&
        (!isHtml(node) ||
          !INLINE_TEXT.has(node.tagName) ||
          node.attrs.some(({ name }) => name === "hidden" || name === "inert")))
    if (boundary) {
      const value = finish()
      if (value !== undefined) yield { text: value, shownBy: page, urlContext: "text" }
      if (node !== null) pending.push(null)
    }
    if (node === null) continue
    if ("value" in node) {
      if (node.value) pieces.push(node.value)
      const parent = node.parentNode
      const script =
        parent !== null &&
        isElement(parent) &&
        isHtml(parent) &&
        parent.tagName === "script" &&
        isInlineJavaScript(attributeOf(parent, "src") !== undefined, (name) =>
          attributeOf(parent, name)
        )
      yield { text: node.value, shownBy: page, urlContext: script ? "script" : "text" }
    }
    if ("attrs" in node) {
      for (const attribute of node.attrs) {
        if (
          depth < NESTED_PAGE_LIMIT &&
          isHtml(node) &&
          node.tagName === "iframe" &&
          attribute.name === "srcdoc"
        ) {
          const child = urlPage()
          const place = { shownBy: page, writes: child, urlContext: "page" } as const
          yield { text: attribute.value, rawHtml: true, ...place }
          yield* htmlSearchValues(attribute.value, child, depth + 1)
        } else {
          yield { text: attribute.value, isAttribute: true, shownBy: page, urlContext: "text" }
        }
      }
    }
    if ("childNodes" in node) {
      for (let index = node.childNodes.length - 1; index >= 0; index -= 1) {
        const child = node.childNodes[index]
        if (child) pending.push(child)
      }
    }
    if ("content" in node) pending.push(null, node.content, null)
  }
  const value = finish()
  if (value !== undefined) yield { text: value, shownBy: page, urlContext: "text" }
}

export function* htmlValues(html: string): Generator<string> {
  for (const { text } of htmlSearchValues(html)) yield text
}

/** The ones that are for somebody: what is `hidden` or `inert` is there, and a script in it runs. */
export const shownElements = (node: Node): HtmlElement[] =>
  childElements(node)
    .filter(
      (element) => !["hidden", "inert"].some((name) => attributeOf(element, name) !== undefined)
    )
    .flatMap((element) => [...(isHtml(element) ? [element] : []), ...shownElements(element)])

/** The text of an element that has nothing else. */
export const onlyText = ({ childNodes }: HtmlElement): string | undefined => {
  const texts = childNodes.map((child) => ("value" in child ? child.value : undefined))
  return texts.includes(undefined) ? undefined : texts.join("")
}

/**
 * The page with a script as the last thing of its head, and every other byte as it was. There is nothing to
 * change when the head has no end written or when the script is already there.
 */
export const addHeadScript = (html: string, src: string): string | undefined => {
  const elements = allElements(parsePage(html))
  const end = elements.find(({ tagName }) => tagName === "head")?.sourceCodeLocation?.endTag
  const there = elements.some(
    (element) =>
      element.tagName === "script" &&
      attributeOf(element, "type") === "module" &&
      attributeOf(element, "src") === src
  )
  if (!end || there) return undefined
  const tag = `<script type="module" src="${src}"></script>`
  const at = end.startOffset + (html.startsWith(MARK) ? MARK.length : 0)
  return `${html.slice(0, at)}${tag}${html.slice(at)}`
}
