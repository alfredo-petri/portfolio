import type { Page } from "@playwright/test"
import { expect, test } from "./playwright-test"

import { focusIndicatorContrasts, type IndicatorContrast } from "./contrast"
import { holdRequest } from "./held-request"
import { preferTheme, readyThemeToggle, type Theme, waitForThemeToggle } from "./fixtures"

const THEMES: Theme[] = ["light", "dark"]

const expectVisibleIndicator = async (page: Page, name: string, container?: string) => {
  const focused = page.locator(":focus")
  await expect(focused, `${name} is focused`).toHaveCount(1)
  const indicators = await focusIndicatorContrasts(focused)
  const passing = indicators.filter(
    (indicator) =>
      indicator.width >= 2 && indicator.againstElement >= 3 && indicator.againstAncestor >= 3
  )
  expect(passing, `${name}: ${JSON.stringify(indicators)}`).not.toEqual([])

  if (container) {
    const bounds = await focused.evaluate((element, selector) => {
      const indicator = getComputedStyle(element)
      const width = parseFloat(indicator.outlineWidth) || 0
      const offset = parseFloat(indicator.outlineOffset) || 0
      const rect = element.getBoundingClientRect()
      const parent = element.closest(selector)?.getBoundingClientRect()
      return parent
        ? {
            left: rect.left - width - Math.max(0, offset),
            right: rect.right + width + Math.max(0, offset),
            top: rect.top - width - Math.max(0, offset),
            bottom: rect.bottom + width + Math.max(0, offset),
            parent: {
              left: parent.left,
              right: parent.right,
              top: parent.top,
              bottom: parent.bottom,
            },
          }
        : null
    }, container)
    if (bounds) {
      expect(bounds.left, `${name} indicator clipped on the left`).toBeGreaterThanOrEqual(
        bounds.parent.left - 0.5
      )
      expect(bounds.right, `${name} indicator clipped on the right`).toBeLessThanOrEqual(
        bounds.parent.right + 0.5
      )
      expect(bounds.top, `${name} indicator clipped on top`).toBeGreaterThanOrEqual(
        bounds.parent.top - 0.5
      )
      expect(bounds.bottom, `${name} indicator clipped at the bottom`).toBeLessThanOrEqual(
        bounds.parent.bottom + 0.5
      )
    }
  }
}

/** Holds the script of the theme menu, whose real address only the server HTML has. */
const holdThemeToggle = async (page: Page, matches?: (url: URL) => boolean) => {
  const html = await (await page.request.get("/")).text()
  const island = /<astro-island[^>]*component-export="ThemeToggle"[^>]*>/.exec(html)?.[0]
  const component = /component-url="([^"]+)"/.exec(island ?? "")?.[1]
  if (!component) throw new Error("the home has no ThemeToggle island")
  return holdRequest(page, component, matches)
}

const serverThemeToggle = (page: Page) =>
  page.locator('astro-island[component-export="ThemeToggle"][ssr]')

test("opens the theme menu with one key press when the island arrives late", async ({ page }) => {
  const island = await holdThemeToggle(page)
  const button = page.getByRole("button", { name: "Theme" })
  try {
    await page.goto("/", { waitUntil: "commit" })
    expect(await island.arrival()).toBe("held")
    await expect(serverThemeToggle(page)).toBeAttached()
    for (let stop = 0; stop < 4; stop++) await page.keyboard.press("Tab")
    await expect(button).toBeFocused()
    await expect(readyThemeToggle(page)).toHaveCount(0)
  } finally {
    island.release()
  }

  // A key sent before the island is ready is always lost, so there is only one, sent after it.
  await waitForThemeToggle(page)
  await expect(button).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(page.getByRole("menuitemradio", { name: "Light" })).toBeFocused()
})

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
      await expect(page.getByRole("link", { name: "Português" })).toBeFocused()
      await expectVisibleIndicator(page, "language link")

      await page.keyboard.press("Tab")
      await expect(page.getByRole("button", { name: "Theme" })).toBeFocused()
      await expectVisibleIndicator(page, "theme button")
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

    test("every theme menu item shows a 3:1 indicator distinct from the selection", async ({
      page,
    }) => {
      await preferTheme(page, theme)
      await page.goto("/")
      await page.keyboard.press("Tab")
      await page.keyboard.press("Tab")
      await page.keyboard.press("Tab")
      await page.keyboard.press("Tab")
      const button = page.getByRole("button", { name: "Theme" })
      await expect(button).toBeFocused()
      await waitForThemeToggle(page)
      await expect(button).toBeFocused()
      await page.keyboard.press("Enter")

      const menu = page.getByRole("menu")
      await expect(menu).toBeVisible()
      const items = page.getByRole("menuitemradio")
      await expect(items).toHaveCount(3)
      const focusedMenuItem = page.locator(':focus[role="menuitemradio"]')
      await expect(focusedMenuItem).toHaveCount(1)

      const checked = new Map<string, boolean>()
      for (let step = 0; step < 3; step++) {
        const focused = page.locator(":focus")
        await expect(focused).toHaveAttribute("role", "menuitemradio")
        const label = (await focused.textContent())?.trim() ?? ""
        checked.set(label, (await focused.getAttribute("aria-checked")) === "true")
        const indicators: IndicatorContrast[] = await focusIndicatorContrasts(focused)
        expect(
          indicators.filter(
            (indicator) =>
              indicator.width >= 2 &&
              indicator.againstElement >= 3 &&
              indicator.againstAncestor >= 3
          ),
          `theme item ${label}: ${JSON.stringify(indicators)}`
        ).not.toEqual([])
        await expectVisibleIndicator(page, `theme item ${label}`, '[role="menu"]')
        if (step < 2) {
          await page.keyboard.press("ArrowDown")
          await page.waitForFunction((previous) => {
            const active = document.activeElement
            return (
              active?.getAttribute("role") === "menuitemradio" &&
              active.textContent?.trim() !== previous
            )
          }, label)
        }
      }
      expect([...checked.keys()].sort()).toEqual(["Dark", "Light", "System"])
      expect([...checked.values()].filter(Boolean)).toHaveLength(1)

      // Selection stays visible on the saved item while another item carries the focus indicator.
      const selected = page.locator('[role="menuitemradio"][aria-checked="true"]')
      await expect(selected).toHaveCount(1)
      if ((await page.locator(":focus").getAttribute("aria-checked")) === "true") {
        const previous = (await page.locator(":focus").textContent())?.trim()
        await page.keyboard.press("ArrowDown")
        await page.waitForFunction(
          (label) => document.activeElement?.textContent?.trim() !== label,
          previous
        )
      }
      await expect(page.locator(":focus")).toHaveAttribute("aria-checked", "false")
      await expect(
        selected.locator("[data-slot='dropdown-menu-radio-item-indicator'] svg")
      ).toBeVisible()
    })
  })
}
