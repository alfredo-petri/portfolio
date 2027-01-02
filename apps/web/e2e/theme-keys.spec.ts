import type { Page } from "@playwright/test"
import { expect, test } from "./playwright-test"

import { autoButton, preferTheme, themeSwitch, type Theme, waitForThemeToggle } from "./fixtures"

const THEMES: readonly Theme[] = ["light", "dark"]

const LOCALES = [
  { path: "/", language: "PT-BR, Português", switchName: "Dark mode", next: "/about" },
  {
    path: "/pt-br",
    language: "EN, English",
    switchName: "Modo escuro",
    next: "/pt-br/sobre",
  },
]

const expectTheme = async (
  page: Page,
  switchName: string,
  system: Theme,
  preference: Theme | "system"
) => {
  const dark = (preference === "system" ? system : preference) === "dark"
  await expect(themeSwitch(page, switchName)).toHaveAttribute("aria-checked", String(dark))
  await expect(autoButton(page)).toHaveAttribute("aria-pressed", String(preference === "system"))
  await expect(page.locator("html")).toHaveClass(dark ? /\bdark\b/ : /^(?!.*\bdark\b)/)
  await expect(page.locator("html")).toHaveCSS("color-scheme", dark ? "dark" : "light")
}

for (const theme of THEMES) {
  for (const locale of LOCALES) {
    test.describe(`${locale.path} in the ${theme} theme`, () => {
      test("walks language, switch, Auto and next stop (CA-02, CA-34)", async ({ page }) => {
        await page.emulateMedia({ colorScheme: theme })
        await preferTheme(page, theme)
        await page.goto(locale.path)
        await waitForThemeToggle(page)
        await expectTheme(page, locale.switchName, theme, theme)

        // The language chip is the third native stop.
        for (let stop = 0; stop < 3; stop++) await page.keyboard.press("Tab")
        const language = page.getByRole("link", { name: locale.language, exact: true })
        await expect(language).toBeFocused()

        const toggle = themeSwitch(page, locale.switchName)
        const auto = autoButton(page)
        const opposite: Theme = theme === "dark" ? "light" : "dark"

        await page.keyboard.press("Tab")
        await expect(toggle).toBeFocused()
        await page.keyboard.press("Space")
        await expectTheme(page, locale.switchName, theme, opposite)
        await expect(toggle).toBeFocused()

        await page.keyboard.press("Tab")
        await expect(auto).toBeFocused()
        await page.keyboard.press("Enter")
        await expectTheme(page, locale.switchName, theme, "system")
        await expect(auto).toBeFocused()

        // P4b publishes About in both languages; it is the first variable link after Auto.
        const next = page.locator(`header a[href="${locale.next}"]`)
        await page.keyboard.press("Tab")
        await expect(next).toBeFocused()

        await page.keyboard.press("Shift+Tab")
        await expect(auto).toBeFocused()
        await page.keyboard.press("Shift+Tab")
        await expect(toggle).toBeFocused()
        await page.keyboard.press("Shift+Tab")
        await expect(language).toBeFocused()
      })
    })
  }
}
