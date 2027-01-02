import type { Page } from "@playwright/test"
import { expect, test } from "./playwright-test"

import { focusIndicatorContrasts } from "./contrast"
import { holdRequest } from "./held-request"
import {
  autoButton,
  preferTheme,
  readyThemeToggle,
  type Theme,
  themeSwitch,
  waitForThemeToggle,
} from "./fixtures"

const THEMES: Theme[] = ["light", "dark"]

const expectVisibleIndicator = async (page: Page, name: string) => {
  const focused = page.locator(":focus")
  await expect(focused, `${name} is focused`).toHaveCount(1)
  const indicators = await focusIndicatorContrasts(focused)
  const passing = indicators.filter(
    (indicator) =>
      indicator.width >= 2 && indicator.againstElement >= 3 && indicator.againstAncestor >= 3
  )
  expect(passing, `${name}: ${JSON.stringify(indicators)}`).not.toEqual([])
}

/** Holds the script of the theme controls, whose real address only the server HTML has. */
const holdThemeToggle = async (page: Page, matches?: (url: URL) => boolean) => {
  const html = await (await page.request.get("/")).text()
  const island = /<astro-island[^>]*component-export="ThemeToggle"[^>]*>/.exec(html)?.[0]
  const component = /component-url="([^"]+)"/.exec(island ?? "")?.[1]
  if (!component) throw new Error("the home has no ThemeToggle island")
  return holdRequest(page, component, matches)
}

const serverThemeToggle = (page: Page) =>
  page.locator('astro-island[component-export="ThemeToggle"][ssr]')

/** With a light system, each case has one visible outcome and exactly one write. */
const LATE_CONTROLS = [
  { control: "switch", stops: 4, locate: themeSwitch, saved: undefined, written: "dark" },
  { control: "Auto", stops: 5, locate: autoButton, saved: "dark", written: "system" },
] as const

for (const { control, stops, locate, saved, written } of LATE_CONTROLS) {
  for (const key of ["Space", "Enter"]) {
    test(`acts on the ${control} with one ${key} press when the island arrives late`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: "light" })
      if (saved) await preferTheme(page, saved)
      await page.addInitScript(() => {
        const writes: string[] = []
        const setItem = Storage.prototype.setItem
        Reflect.set(window, "themeWrites", writes)
        Storage.prototype.setItem = function (name: string, value: string) {
          if (name === "theme") writes.push(value)
          setItem.call(this, name, value)
        }
      })
      const island = await holdThemeToggle(page)
      const target = locate(page)
      try {
        await page.goto("/", { waitUntil: "commit" })
        expect(await island.arrival()).toBe("held")
        await expect(serverThemeToggle(page)).toBeAttached()
        for (let stop = 0; stop < stops; stop++) await page.keyboard.press("Tab")
        await expect(target).toBeFocused()
        await expect(readyThemeToggle(page)).toHaveCount(0)
      } finally {
        island.release()
      }

      // A key sent before the island is ready is always lost, so there is only one, sent after it.
      await waitForThemeToggle(page)
      await expect(target).toBeFocused()
      await page.evaluate(() => (Reflect.get(window, "themeWrites") as string[]).splice(0))
      await page.keyboard.press(key)

      await expect(themeSwitch(page)).toHaveAttribute("aria-checked", String(written === "dark"))
      await expect(autoButton(page)).toHaveAttribute("aria-pressed", String(written === "system"))
      await expect(page.locator("html")).toHaveClass(
        written === "dark" ? /\bdark\b/ : /^(?!.*\bdark\b)/
      )
      expect(await page.evaluate(() => Reflect.get(window, "themeWrites"))).toEqual([written])
      await expect(page.getByRole("menu")).toHaveCount(0)
      await expect(target).toBeFocused()
    })
  }
}

test("says that the island was not intercepted, although it still looks late", async ({ page }) => {
  const island = await holdThemeToggle(page, ({ pathname }) => pathname === "/another-script.js")
  try {
    await page.goto("/", { waitUntil: "commit" })
    expect(await island.arrival()).toBe("not intercepted")
    // What the page shows is the same as in the test above, so it cannot be the proof.
    await expect(serverThemeToggle(page)).toBeAttached()
    await expect(readyThemeToggle(page)).toHaveCount(0)
  } finally {
    island.release()
  }
})

for (const theme of THEMES) {
  test.describe(`focus visibility in the ${theme} theme`, () => {
    test("skip link, home, language and theme button show a 3:1 indicator", async ({ page }) => {
      await preferTheme(page, theme)
      await page.goto("/")
      await waitForThemeToggle(page)
      await page.evaluate(async () => {
        await document.fonts.ready
      })

      await page.keyboard.press("Tab")
      await expect(page.getByRole("link", { name: "Skip to content" })).toBeFocused()
      await expectVisibleIndicator(page, "skip link")

      await page.keyboard.press("Tab")
      await expect(page.getByRole("link", { name: "Home" })).toBeFocused()
      await expectVisibleIndicator(page, "home link")

      await page.keyboard.press("Tab")
      await expect(page.getByRole("link", { name: "PT-BR, Português" })).toBeFocused()
      await expectVisibleIndicator(page, "language link")

      await page.keyboard.press("Tab")
      await expect(themeSwitch(page)).toBeFocused()
      await expectVisibleIndicator(page, "theme switch")

      await page.keyboard.press("Tab")
      await expect(autoButton(page)).toBeFocused()
      await expectVisibleIndicator(page, "Auto button")
    })

    test("both not-found links show a 3:1 indicator", async ({ page }) => {
      await preferTheme(page, theme)
      await page.goto("/missing-page")
      for (const name of ["Go to the home page", "Ir para a página inicial"]) {
        await page.keyboard.press("Tab")
        await expect(page.getByRole("link", { name })).toBeFocused()
        await expectVisibleIndicator(page, `not-found link ${name}`)
      }
    })

    test("every theme control shows a 3:1 indicator distinct from the selection", async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: theme })
      await preferTheme(page, theme)
      await page.goto("/")
      await waitForThemeToggle(page)
      const toggle = themeSwitch(page)
      const auto = autoButton(page)
      await expect(auto).toHaveAttribute("aria-pressed", "false")
      const fixed = await auto.screenshot({ animations: "disabled" })

      for (let stop = 0; stop < 5; stop++) await page.keyboard.press("Tab")
      await expect(auto).toBeFocused()
      await expectVisibleIndicator(page, "Auto off")
      await page.keyboard.press("Enter")
      await expect(auto).toHaveAttribute("aria-pressed", "true")
      await expectVisibleIndicator(page, "Auto on")

      // Same effective theme and no focus: only the selection can make the button look different.
      await auto.blur()
      const followed = await auto.screenshot({ animations: "disabled" })
      expect(followed.equals(fixed)).toBe(false)

      await auto.focus()
      await page.keyboard.press("Shift+Tab")
      await expect(toggle).toBeFocused()
      for (const checked of [theme === "dark", theme !== "dark"]) {
        await expect(toggle).toHaveAttribute("aria-checked", String(checked))
        await expectVisibleIndicator(page, `switch checked=${String(checked)}`)
        if (checked === (theme === "dark")) await page.keyboard.press("Space")
      }
      await expect(auto).toHaveAttribute("aria-pressed", "false")
    })
  })
}
