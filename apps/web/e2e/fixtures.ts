import type { Page } from "@playwright/test"

import { expect } from "./playwright-test"

export type Theme = "light" | "dark"

/** Saves the theme preference before any page script runs, as a returning visitor would have. */
export const preferTheme = (page: Page, theme: Theme) =>
  page.addInitScript((value) => window.localStorage.setItem("theme", value), theme)

/** The theme menu once Astro has handed the server markup to React, which then handles its events. */
export const readyThemeToggle = (page: Page) =>
  page.locator('astro-island[component-export="ThemeToggle"]:not([ssr])')

/**
 * The button is in the server HTML, so it takes the focus before it can answer, and the `load`
 * event does not wait for the island. Astro removes `ssr` right after React adds its listeners: the
 * menu may still be hydrating, but it no longer loses a key press or a click.
 */
export const waitForThemeToggle = async (page: Page) => {
  await expect(readyThemeToggle(page)).toBeAttached()
}
