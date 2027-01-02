import { attributeOf, childElements, type HtmlElement, onlyText, parsePage } from "../site/html.ts"

/** Also the ones of a drawing, whose links are links too. */
const everyElement = (node: Parameters<typeof childElements>[0]): HtmlElement[] =>
  childElements(node).flatMap((element) => [element, ...everyElement(element)])

/** The attributes that lead somewhere, or that bring something from there. */
const DESTINATIONS = ["href", "src", "action", "formaction"]
/** The same, in a data script. */
const DATA_DESTINATIONS = ["url", "@id", "item", "sameAs"]

const dataDestinations = (value: unknown): [part: string, destination: unknown][] => {
  if (typeof value !== "object" || value === null) return []
  return Object.entries(value).flatMap(([key, item]: [string, unknown]) => {
    const own = Array.isArray(item) ? item : [item]
    return DATA_DESTINATIONS.includes(key)
      ? own.map((one): [string, unknown] => [`data ${key}`, one])
      : own.flatMap(dataDestinations)
  })
}
const dataOf = (script: HtmlElement): unknown => {
  try {
    return JSON.parse(onlyText(script) ?? "")
  } catch {
    return undefined
  }
}

const destinationsOf = (element: HtmlElement): [part: string, destination: unknown][] => {
  const { tagName } = element
  const content = attributeOf(element, "content") ?? ""
  if (tagName === "meta" && attributeOf(element, "property") === "og:url") {
    return [["meta og:url", content]]
  }
  if (tagName === "meta" && attributeOf(element, "http-equiv")?.toLowerCase() === "refresh") {
    return [["meta refresh", content.replace(/^[^=]*=/, "")]]
  }
  if (tagName === "script" && attributeOf(element, "type") === "application/ld+json") {
    return dataDestinations(dataOf(element))
  }
  return DESTINATIONS.flatMap((name) => {
    const destination = attributeOf(element, name)
    return destination === undefined ? [] : [[`${tagName} ${name}`, destination]]
  })
}

const undueIn = (element: HtmlElement): string[] => {
  const { tagName } = element
  if (tagName === "form" || tagName === "article") return [tagName]
  const policy = "content-security-policy"
  const isPolicy = attributeOf(element, "http-equiv")?.toLowerCase() === policy
  return tagName === "meta" && isPolicy ? [`meta ${policy}`] : []
}

/** Every path of the site that a page leads to or asks for. */
export const pathsIn = (html: string, site: string): string[] =>
  everyElement(parsePage(html))
    .flatMap(destinationsOf)
    .flatMap(([, destination]) => {
      const url = typeof destination === "string" ? URL.parse(destination, `${site}/`) : null
      return url?.origin === site ? [url.pathname] : []
    })

/**
 * What a page has that its build does not publish: a form, an article, a policy of its own, and each
 * destination that is not one of the paths of the build. Each is told by its element. Its texts may mention
 * anything, and none of them, nor a destination, is said.
 */
export const unpublishedParts = (
  html: string,
  site: string,
  isPublished: (path: string) => boolean
): string[] => {
  const leadsAway = (destination: unknown): boolean => {
    const url = typeof destination === "string" ? URL.parse(destination, `${site}/`) : null
    return url?.origin !== site || !isPublished(url.pathname)
  }
  return everyElement(parsePage(html)).flatMap((element) => [
    ...undueIn(element),
    ...destinationsOf(element)
      .filter(([, destination]) => leadsAway(destination))
      .map(([part]) => part),
  ])
}
