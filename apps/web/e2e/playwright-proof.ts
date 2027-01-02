import { LOCALES, localizePath, ROUTE_IDS } from "../src/i18n/routes.ts"

// Shared marker used by the automatic Playwright fixture and the suite evidence reporter.
export const PLAYWRIGHT_EFFECTIVE_BROWSER_ANNOTATION = "portfolio.e2e.effective-browser"
// The page where a test failed, for the diagnosis of the CI.
export const PLAYWRIGHT_PAGE_ANNOTATION = "portfolio.e2e.page"

const ROUTES = ROUTE_IDS.flatMap((id) => LOCALES.map((locale) => localizePath(id, locale)))

/** The route, the language and the theme of a page, only with words of these lists: nothing that the page says. */
export const describePage = (page: { url: string; language: string; theme: string }): string => {
  const path = URL.parse(page.url)?.pathname
  const route = path === undefined ? undefined : (ROUTES.find((one) => one === path) ?? "other")
  const language = LOCALES.find((one) => one === page.language)
  const theme = ["light", "dark"].find((one) => one === page.theme)
  return [route, language, theme].map((word) => word ?? "unknown").join(" ")
}
