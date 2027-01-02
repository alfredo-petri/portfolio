import { expect, test } from "./playwright-test"

import { preferTheme, type Theme, waitForThemeToggle } from "./fixtures"

const THEMES: readonly Theme[] = ["light", "dark"]

const LOCALES = [
  {
    path: "/",
    button: "Theme",
    language: "Português",
    items: ["Light", "Dark", "System"],
  },
  {
    path: "/pt-br",
    button: "Tema",
    language: "English",
    items: ["Claro", "Escuro", "Sistema"],
  },
]

for (const theme of THEMES) {
  for (const locale of LOCALES) {
    test.describe(`${locale.path} in the ${theme} theme`, () => {
      test("operates the theme menu by keyboard and keeps the page order (CA-02, CA-34)", async ({
        page,
      }) => {
        await preferTheme(page, theme)
        await page.goto(locale.path)
        await expect(page.locator("html")).toHaveClass(
          theme === "dark" ? /\bdark\b/ : /^(?!.*\bdark\b)/
        )
        await waitForThemeToggle(page)

        for (let stop = 0; stop < 4; stop++) await page.keyboard.press("Tab")
        const button = page.getByRole("button", { name: locale.button, exact: true })
        await expect(button).toBeFocused()
        await page.keyboard.press("Enter")

        const menu = page.getByRole("menu")
        await expect(menu).toBeVisible()
        const items = page.getByRole("menuitemradio")
        await expect(items).toHaveText(locale.items)
        const enabledItems = page.locator('[role="menuitemradio"]:not([data-disabled])')
        await expect(enabledItems).toHaveCount(locale.items.length)
        await expect(enabledItems.first()).toBeFocused()

        await page.keyboard.press("ArrowDown")
        await expect(items.nth(1)).toBeFocused()
        await page.keyboard.press("ArrowUp")
        await expect(items.first()).toBeFocused()

        await page.keyboard.press("Escape")
        await expect(menu).toHaveCount(0)
        await expect(button).toBeFocused()

        // The language link precedes the theme button in both languages.
        const language = page.getByRole("link", { name: locale.language, exact: true })
        await page.keyboard.press("Shift+Tab")
        await expect(language).toBeFocused()
        await page.keyboard.press("Tab")
        await expect(button).toBeFocused()

        // Not a criterion of the specification: this records what Radix does with Tab in an open
        // menu, a follow-up of #46.
        await page.keyboard.press("Enter")
        await expect(enabledItems.first()).toBeFocused()
        await page.keyboard.press("ArrowDown")
        await expect(items.nth(1)).toBeFocused()

        for (const key of ["Tab", "Shift+Tab"]) {
          await page.keyboard.press(key)
          // A closing menu stays in the page while it animates, so its presence would not tell.
          await expect(menu).toHaveAttribute("data-state", "open")
          await expect(items.nth(1)).toBeFocused()
        }

        await page.keyboard.press("Escape")
        await expect(menu).toHaveCount(0)
        await expect(button).toBeFocused()
      })
    })
  }
}
