import type { Text } from "./evidence.ts"

/** What a page shows when it was measured. Outside the measurement, only as evidence.ts tells it. */
export interface PageState {
  readonly url: Text
  readonly status: number
  readonly redirects: number
  readonly lang: Text
  readonly title: Text
  readonly description: Text | null
  readonly canonical: Text | null
  /** Only the headings that a person would see. */
  readonly headings: readonly Text[]
  readonly theme: Text
  readonly islands: readonly { readonly name: Text; readonly hydrated: boolean }[]
  readonly contentSource: readonly Text[]
  /** The version and the commit of the build, without which the RUM does not start. */
  readonly build: Text | null
  /** Tags of the RUM client, which the default build does not have. */
  readonly rum: number
}

/** Runs in the page, serialized, so it must not reference anything outside its own body. */
export function readPageState(): PageState {
  const [navigation] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[]
  const meta = (name: string) =>
    [...document.querySelectorAll<HTMLMetaElement>(`meta[name="${name}"]`)].map(
      ({ content }) => content
    )
  return {
    url: location.href,
    status: navigation?.responseStatus ?? 0,
    redirects: navigation?.redirectCount ?? -1,
    lang: document.documentElement.lang,
    title: document.title,
    description: meta("description")[0] ?? null,
    canonical: document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href ?? null,
    headings: [...document.querySelectorAll<HTMLElement>("main h1")]
      .filter(
        (heading) =>
          heading.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
          heading.getBoundingClientRect().height > 0
      )
      .map((heading) => heading.innerText),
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
