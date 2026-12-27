import AxeBuilder from "@axe-core/playwright"
import type { Page } from "@playwright/test"
import { expect, test } from "./playwright-test"

import { contrastRatio } from "./contrast"
import { preferTheme, type Theme } from "./fixtures"

const PAGES = [
  ["home (en)", "/"],
  ["home (pt-BR)", "/pt-br"],
  ["not found", "/missing-page"],
] as const

const THEMES: Theme[] = ["light", "dark"]

/** Loads the page in a theme, once the web fonts are ready, and runs axe on the WCAG A/AA rules. */
const audit = async (page: Page, path: string, theme: Theme) => {
  await preferTheme(page, theme)
  await page.goto(path)
  await page.evaluate(async () => {
    await document.fonts.ready
  })
  await expect(page.locator("html")).toHaveClass(theme === "dark" ? /\bdark\b/ : /^(?!.*\bdark\b)/)
  return new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze()
}

for (const [name, path] of PAGES) {
  for (const theme of THEMES) {
    test(`${name} has no detectable WCAG A/AA violations in the ${theme} theme`, async ({
      page,
    }) => {
      const { violations } = await audit(page, path, theme)
      expect(
        violations.map(({ id, nodes }) => `${id}: ${nodes.map(({ target }) => target).join(" | ")}`)
      ).toEqual([])
    })
  }
}

for (const theme of THEMES) {
  test(`keeps AA text contrast on the critical text in the ${theme} theme`, async ({ page }) => {
    for (const [path, selectors] of [
      ["/", ["h1", "header nav a", "header a[hreflang]", "footer p"]],
      ["/missing-page", ["main h1", 'main a[href="/"]', 'main a[href="/pt-br"]', "main p"]],
    ] as const) {
      await preferTheme(page, theme)
      await page.goto(path)
      await expect(page.locator("html")).toHaveClass(
        theme === "dark" ? /\bdark\b/ : /^(?!.*\bdark\b)/
      )
      for (const selector of selectors) {
        for (const element of await page.locator(selector).all()) {
          expect(await contrastRatio(element), `${path} ${selector}`).toBeGreaterThanOrEqual(4.5)
        }
      }
    }
  })
}
