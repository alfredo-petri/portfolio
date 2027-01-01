import type { Locator, Page } from "@playwright/test"

import { contrastRatio, focusIndicatorContrasts } from "./contrast"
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

export const autoButton = (page: Page) => page.getByRole("button", { name: "Auto", exact: true })

export type FocusStop = readonly [role: "link" | "button" | "switch", name: string]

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

export const recordThemeWrites = (page: Page) =>
  page.addInitScript(() => {
    const writes: string[] = []
    const setItem = Storage.prototype.setItem
    Reflect.set(window, "themeWrites", writes)
    Storage.prototype.setItem = function (name: string, value: string) {
      if (name === "theme") writes.push(value)
      setItem.call(this, name, value)
    }
  })

/** The writes since the last call. */
export const takeThemeWrites = (page: Page) =>
  page.evaluate(() => (Reflect.get(window, "themeWrites") as string[]).splice(0))

/** The focused element has a 3:1 outline of 2 px that fits in the container. */
export const expectVisibleIndicator = async (page: Page, name: string, container?: string) => {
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
    if (!bounds) throw new Error(`${name} is not inside ${container}`)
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

const NARROW_WIDTH = 320
const MIN_TARGET = 44

/** Nothing of the header leaves the page, and its targets are large enough and do not overlap. */
const expectNarrowHeader = async (page: Page, state: string, controls: number) => {
  const { width, scrollWidth, left, right, links, targets } = await page.evaluate(async () => {
    await document.fonts.ready
    const root = document.documentElement
    const edges = [...document.querySelectorAll("header *")]
      .filter((element) => element.getClientRects().length > 0)
      .map((element) => element.getBoundingClientRect())
    return {
      width: root.clientWidth,
      scrollWidth: Math.max(root.scrollWidth, document.body.scrollWidth),
      left: Math.min(...edges.map((edge) => edge.left)),
      right: Math.max(...edges.map((edge) => edge.right)),
      links: document.querySelectorAll("header a[href]").length,
      targets: [...document.querySelectorAll("header a[href], header button")]
        .filter((element) => element.getClientRects().length > 0)
        .map((element) => {
          const box = element.getBoundingClientRect()
          return {
            name: element.getAttribute("aria-label") ?? element.textContent?.trim(),
            left: box.left,
            right: box.right,
            top: box.top,
            bottom: box.bottom,
            // One pixel, as both values are rounded.
            cut: element.scrollWidth > element.clientWidth + 1,
          }
        }),
    }
  })
  expect(width, state).toBe(NARROW_WIDTH)
  expect(scrollWidth, `${state}: the page scrolls sideways`).toBeLessThanOrEqual(NARROW_WIDTH)
  expect(left, `${state}: left edge`).toBeGreaterThanOrEqual(0)
  expect(right, `${state}: right edge`).toBeLessThanOrEqual(NARROW_WIDTH)
  expect(targets, state).toHaveLength(links + controls)
  for (const [index, target] of targets.entries()) {
    const name = `${state}: ${target.name}`
    expect(target.right - target.left, `${name} width`).toBeGreaterThanOrEqual(MIN_TARGET - 0.01)
    expect(target.bottom - target.top, `${name} height`).toBeGreaterThanOrEqual(MIN_TARGET - 0.01)
    expect(target.cut, `${name} is cut`).toBe(false)
    for (const other of targets.slice(index + 1)) {
      const apart =
        target.right <= other.left + 0.5 ||
        other.right <= target.left + 0.5 ||
        target.bottom <= other.top + 0.5 ||
        other.bottom <= target.top + 0.5
      expect(apart, `${name} overlaps ${other.name}`).toBe(true)
    }
  }
}

/** Rendered contrast: 4.5:1 for the texts and 3:1 for the parts that tell a state. */
const expectHeaderContrast = async (page: Page, state: string, controls: number) => {
  const part = (selector: string) => page.locator(`header ${selector}`)
  const texts = ["[role=group] > a", "[role=group] > span"]
  const surfaces = ["[role=group] > span"]
  const icons: string[] = []
  if (controls > 0) {
    texts.push("[aria-pressed] > span")
    surfaces.push("[role=switch] > span", "[role=switch] > span > span")
    icons.push("[role=switch] svg:visible")
    const following = (await part("[aria-pressed]").getAttribute("aria-pressed")) === "true"
    await expect(part("[aria-pressed] svg:visible"), state).toHaveCount(following ? 1 : 0)
    if (following) icons.push("[aria-pressed] svg:visible")
  }
  for (const selector of texts)
    expect(await contrastRatio(part(selector)), `${state}: ${selector}`).toBeGreaterThanOrEqual(4.5)
  for (const selector of icons)
    expect(await contrastRatio(part(selector)), `${state}: ${selector}`).toBeGreaterThanOrEqual(3)
  for (const selector of surfaces)
    expect(
      await contrastRatio(part(selector), true),
      `${state}: surface of ${selector}`
    ).toBeGreaterThanOrEqual(3)
}

const LONG_TEXT = `Destino fictício com um nome bem comprido ${"semespaço".repeat(8)}`

/** Walks the header from the skip link on: each stop is whole, outlined and on top. */
const expectFocusAt320 = async (page: Page, state: string, controls: number) => {
  const stops = page.locator("body > a[href], header a[href]:visible, header button:visible")
  const links = await page.locator("header a[href]").count()
  await expect(stops, state).toHaveCount(1 + links + controls)
  for (let index = 0; index <= links + controls; index++) {
    const name = `${state}: stop ${index + 1}`
    await page.keyboard.press("Tab")
    await expect(stops.nth(index), name).toBeFocused()
    await expectVisibleIndicator(page, name, index === 0 ? "html" : "header")
    const covered = await page.locator(":focus").evaluate((element) => {
      const { left, right, top, bottom } = element.getBoundingClientRect()
      const [x, y] = [(left + right) / 2, (top + bottom) / 2]
      const points = [
        [x, y],
        [left + 2, y],
        [right - 2, y],
        [x, top + 2],
        [x, bottom - 2],
      ] as const
      return points.filter((point) => !element.contains(document.elementFromPoint(...point)))
    })
    expect(covered, `${name} is covered or out of the screen`).toEqual([])
  }
}

/**
 * Measures the header of a page at 320 px in every state of its controls, with the focus on each
 * stop and with long texts. `touch` needs a context with touch.
 */
export const expectHeaderAt320 = async (
  page: Page,
  url: string,
  system: Theme,
  { javaScript = true, touch = false } = {}
) => {
  const controls = javaScript ? 2 : 0
  const dark = system === "dark"
  const toggle = page.locator("header [role=switch]")
  const auto = page.locator("header [aria-pressed]")
  const press = (control: Locator) => (touch ? control.tap() : control.click())
  const measure = async (state: string) => {
    await expectNarrowHeader(page, `${url}, ${state}`, controls)
    await expectHeaderContrast(page, `${url}, ${state}`, controls)
  }
  const expectState = async (isDark: boolean, following: boolean) => {
    await expect(toggle).toHaveAttribute("aria-checked", String(isDark))
    await expect(auto).toHaveAttribute("aria-pressed", String(following))
    await measure(`${following ? "Auto" : "fixed"} ${isDark ? "dark" : "light"}`)
  }
  const open = async () => {
    await page.goto(url)
    if (javaScript) await waitForThemeToggle(page)
    else await expect(page.locator("[data-theme-controls]")).toBeHidden()
  }
  await page.setViewportSize({ width: NARROW_WIDTH, height: 640 })
  await page.emulateMedia({ colorScheme: system })

  await open()
  await expectFocusAt320(page, `${url}, ${system} system`, controls)
  if (javaScript) {
    await expectState(dark, true)
    await press(toggle)
    await expectState(!dark, false)
    await press(toggle)
    await expectState(dark, false)
    await press(auto)
    await expectState(dark, true)
  } else await measure(`without JavaScript, ${system}`)

  // A new visit, as the focus has to start from the top again.
  await open()
  await page.locator("header a[href]").evaluateAll((links, text) => {
    for (const link of links) link.textContent = text
  }, LONG_TEXT)
  await expectNarrowHeader(page, `${url}, long texts`, controls)
  await expectFocusAt320(page, `${url}, long texts`, controls)
}
