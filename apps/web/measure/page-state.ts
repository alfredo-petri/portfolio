/**
 * What a page shows besides its heading, as a person sees it: each part in its place, with its kind first and
 * its texts after it, so that no two bodies are the same once they are written.
 */
export type PageBody = readonly (readonly string[])[]

/**
 * What a page shows when it was measured, as the browser read it: each text is only a text, whatever it looks
 * like. Outside the measurement, only as evidence.ts tells it.
 */
export interface PageState {
  readonly url: string
  readonly status: number
  readonly redirects: number
  readonly lang: string
  readonly title: string
  readonly description: string | null
  readonly canonical: string | null
  /**
   * Only the headings that a person would see, as they were built. `null` is one that is shown in another way,
   * or with a part that nobody sees: it has no text to prove.
   */
  readonly headings: readonly (string | null)[]
  /** `null` when nothing read it, which refuses any page that has to show one. */
  readonly body: PageBody | null
  readonly theme: string
  readonly islands: readonly { readonly name: string; readonly hydrated: boolean }[]
  readonly contentSource: readonly string[]
  /** The version and the commit of the build, without which the RUM does not start. */
  readonly build: string | null
  /** Tags of the RUM client, which the default build does not have. */
  readonly rum: number
}

/** Runs in the page, serialized, so it must not reference anything outside its own body. */
export function readPageState(): PageState {
  const [navigation] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[]
  const isSeen = (element: Element) =>
    element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    element.getBoundingClientRect().height > 0
  // What is shown has the spaces together, and no other difference is taken: a style could make a wrong
  // heading look like the right one.
  const together = (text: string) => text.replaceAll(/[ \t\n\f\r]+/g, " ").replaceAll(/^ | $/g, "")
  const headingText = (heading: HTMLElement) => {
    const { textContent, innerText } = heading
    const parts = [...heading.querySelectorAll("*")]
    return together(textContent) === together(innerText) &&
      parts.every((part) => together(part.textContent) === "" || isSeen(part))
      ? textContent
      : null
  }
  const meta = (name: string) =>
    [...document.querySelectorAll<HTMLMetaElement>(`meta[name="${name}"]`)].map(
      ({ content }) => content
    )
  return {
    url: location.href,
    status: navigation?.responseStatus ?? 0,
    redirects: navigation?.redirectCount ?? -1,
    lang: document.documentElement.lang,
    // As it was written: `document.title` takes spaces out, and the plan keeps them.
    title: document.querySelector("head > title")?.textContent ?? "",
    description: meta("description")[0] ?? null,
    canonical: document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href ?? null,
    headings: [...document.querySelectorAll<HTMLElement>("main h1")]
      .filter(isSeen)
      .map(headingText),
    // The home has none yet. The first page with a body has to be read here, in this same visit.
    body: null,
    theme: document.documentElement.classList.contains("dark") ? "dark" : "light",
    islands: [...document.querySelectorAll("astro-island")].map((island) => ({
      name: island.getAttribute("component-export") ?? "",
      hydrated: !island.hasAttribute("ssr"),
    })),
    contentSource: meta("content-source"),
    build: meta("version")[0] ?? null,
    rum: document.querySelectorAll('script[src^="/_astro/rum-client."]').length,
  }
}
