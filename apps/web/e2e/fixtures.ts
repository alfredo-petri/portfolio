import type { Page } from "@playwright/test"

import { expect } from "./playwright-test"

export type Theme = "light" | "dark"

/** Saves the theme preference before any page script runs, as a returning visitor would have. */
export const preferTheme = (page: Page, theme: Theme) =>
  page.addInitScript((value) => window.localStorage.setItem("theme", value), theme)

/** The theme controls once Astro has handed the server markup to React, which handles events. */
export const readyThemeToggle = (page: Page) =>
  page.locator('astro-island[component-export="ThemeToggle"]:not([ssr])')

/**
 * The button is in the server HTML, so it takes the focus before it can answer, and the `load`
 * event does not wait for the island. Astro removes `ssr` right after React adds its listeners: the
 * controls may still be hydrating, but they no longer lose a key press or a click.
 */
export const waitForThemeToggle = async (page: Page) => {
  await expect(readyThemeToggle(page)).toBeAttached()
}

export const themeSwitch = (page: Page, name = "Dark mode") =>
  page.getByRole("switch", { name, exact: true })

export const autoButton = (page: Page) => page.getByRole("button", { name: /Auto/ })

export type FocusStop = readonly [role: "link" | "button" | "switch", name: string | RegExp]

/** Walks the whole header with Tab and back with Shift+Tab, from the start of the document. */
export const walkFocus = async (page: Page, names: readonly FocusStop[]) => {
  const stops = names.map(([role, name]) => page.getByRole(role, { name, exact: true }))
  for (const stop of stops) {
    await page.keyboard.press("Tab")
    await expect(stop).toBeFocused()
  }
  for (const stop of stops.slice(0, -1).reverse()) {
    await page.keyboard.press("Shift+Tab")
    await expect(stop).toBeFocused()
  }
}

/** Place of the language link in the focus order. The menus may differ, but not this (RG3). */
export const languageStop = (page: Page) =>
  page.evaluate(
    () =>
      [...document.querySelectorAll("a[href], button")].findIndex((element) =>
        element.hasAttribute("hreflang")
      ) + 1
  )
