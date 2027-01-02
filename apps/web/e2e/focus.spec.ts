import type { Page } from "@playwright/test"
import { expect, test } from "./playwright-test"

import { holdRequest } from "./held-request"
import {
  expectVisibleIndicator,
  preferTheme,
  readyThemeToggle,
  recordThemeWrites,
  takeThemeWrites,
  type Theme,
  themeSwitch,
  waitForThemeToggle,
} from "./fixtures"

const THEMES: Theme[] = ["light", "dark"]

/** Holds the script of the theme switch, whose real address only the server HTML has. */
const holdThemeToggle = async (page: Page, matches?: (url: URL) => boolean) => {
  const html = await (await page.request.get("/")).text()
  const island = /<astro-island[^>]*component-export="ThemeToggle"[^>]*>/.exec(html)?.[0]
  const component = /component-url="([^"]+)"/.exec(island ?? "")?.[1]
  if (!component) throw new Error("the home has no ThemeToggle island")
  return holdRequest(page, component, matches)
}

const serverThemeToggle = (page: Page) =>
  page.locator('astro-island[component-export="ThemeToggle"][ssr]')

/** Stops of the switch in the focus order, after the skip link and the language. */
const SWITCH_STOPS = 3

/** A press saves a theme that differs from the system and removes the choice that matches it. */
const LATE_SWITCH = [
  { state: "no choice on a light system", system: "light", saved: undefined, written: "dark" },
  { state: "no choice on a dark system", system: "dark", saved: undefined, written: "light" },
  { state: "dark saved on a light system", system: "light", saved: "dark", written: "removed" },
  { state: "light saved on a dark system", system: "dark", saved: "light", written: "removed" },
  { state: "dark saved on a dark system", system: "dark", saved: "dark", written: "light" },
] as const

const expectThemeState = async (page: Page, preference: Theme | "system", system: Theme) => {
  const dark = (preference === "system" ? system : preference) === "dark"
  const html = page.locator("html")
  await expect(themeSwitch(page)).toHaveAttribute("aria-checked", String(dark))
  await expect(html).toHaveClass(dark ? /\bdark\b/ : /^(?!.*\bdark\b)/)
  await expect(html).toHaveCSS("color-scheme", dark ? "dark" : "light")
  await expect(html).toHaveAttribute("data-theme-preference", preference)
}

const focusSwitch = async (page: Page) => {
  for (let stop = 0; stop < SWITCH_STOPS; stop++) await page.keyboard.press("Tab")
  await expect(themeSwitch(page)).toBeFocused()
}

for (const { state, system, saved, written } of LATE_SWITCH) {
  for (const key of ["Space", "Enter"]) {
    test(`acts once with ${key} when the island arrives late with ${state}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: system })
      if (saved) await preferTheme(page, saved)
      await recordThemeWrites(page)
      const island = await holdThemeToggle(page)
      try {
        await page.goto("/", { waitUntil: "commit" })
        expect(await island.arrival()).toBe("held")
        await expect(serverThemeToggle(page)).toBeAttached()
        await focusSwitch(page)
        await expectThemeState(page, saved ?? "system", system)
        await expect(readyThemeToggle(page)).toHaveCount(0)
      } finally {
        island.release()
      }

      // A key sent before the island is ready is always lost, so there is only one, sent after it.
      await waitForThemeToggle(page)
      await expect(themeSwitch(page)).toBeFocused()
      await expectThemeState(page, saved ?? "system", system)
      await takeThemeWrites(page)
      await page.keyboard.press(key)

      await expectThemeState(page, written === "removed" ? "system" : written, system)
      expect(await takeThemeWrites(page)).toEqual([written])
      await expect(page.getByRole("menu")).toHaveCount(0)
      await expect(themeSwitch(page)).toBeFocused()
    })
  }
}

for (const { key, saved, written } of [
  { key: "Space", saved: undefined, written: "light" },
  { key: "Enter", saved: "light", written: "removed" },
] as const) {
  const preference = saved ?? "system"
  test(`tells a system change while the island is held with ${preference} in use`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: "light" })
    if (saved) await preferTheme(page, saved)
    await recordThemeWrites(page)
    const island = await holdThemeToggle(page)
    try {
      await page.goto("/", { waitUntil: "commit" })
      expect(await island.arrival()).toBe("held")
      await expect(serverThemeToggle(page)).toBeAttached()
      await focusSwitch(page)
      for (const system of ["light", "dark", "light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: system })
        await expectThemeState(page, preference, system)
      }
      await expect(themeSwitch(page)).toBeFocused()
      await expect(readyThemeToggle(page)).toHaveCount(0)
    } finally {
      island.release()
    }

    await waitForThemeToggle(page)
    await expect(themeSwitch(page)).toBeFocused()
    await expectThemeState(page, preference, "dark")
    await takeThemeWrites(page)
    await page.keyboard.press(key)
    const chosen = written === "removed" ? "system" : written
    await expectThemeState(page, chosen, "dark")
    expect(await takeThemeWrites(page)).toEqual([written])
    await expect(themeSwitch(page)).toBeFocused()

    for (const system of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: system })
      await expectThemeState(page, chosen, system)
    }
  })
}

/**
 * Gives the page a system theme that it changes by itself, as the browser cannot be told from
 * outside to do it between two steps of the hydration: three times as soon as Astro removes `ssr`.
 */
const changeSystemDuringHydration = (page: Page) =>
  page.addInitScript(() => {
    const system = new EventTarget()
    let dark = false
    Object.defineProperty(system, "matches", { get: () => dark })
    const change = (next: boolean) => {
      dark = next
      system.dispatchEvent(new Event("change"))
    }
    const matchMedia = window.matchMedia.bind(window)
    Reflect.set(window, "matchMedia", (query: string) =>
      query === "(prefers-color-scheme: dark)" ? system : matchMedia(query)
    )
    const steps: string[] = []
    Reflect.set(window, "changeSystem", change)
    Reflect.set(window, "hydrationSteps", steps)
    document.addEventListener("theme:hydrated", () => steps.push("island took over"))
    new MutationObserver((_records, observer) => {
      const island = document.querySelector('astro-island[component-export="ThemeToggle"]')
      if (!island || island.hasAttribute("ssr")) return
      observer.disconnect()
      for (const next of [true, false, true]) change(next)
      steps.push("system changed")
    }).observe(document, { attributes: true, attributeFilter: ["ssr"], subtree: true })
  })

const changeSystem = (page: Page, dark: boolean) =>
  page.evaluate((next) => {
    const change = Reflect.get(window, "changeSystem") as (dark: boolean) => void
    change(next)
  }, dark)

for (const key of ["Space", "Enter"]) {
  test(`tells a system change between Astro and React and acts once with ${key}`, async ({
    page,
  }) => {
    await changeSystemDuringHydration(page)
    await recordThemeWrites(page)
    const island = await holdThemeToggle(page)
    try {
      await page.goto("/", { waitUntil: "commit" })
      expect(await island.arrival()).toBe("held")
      await expect(serverThemeToggle(page)).toBeAttached()
      await focusSwitch(page)
      await expectThemeState(page, "system", "light")
    } finally {
      island.release()
    }

    // The order is the proof: in any other one, this would not be the gap between the two.
    await expect
      .poll(() => page.evaluate(() => Reflect.get(window, "hydrationSteps")))
      .toEqual(["system changed", "island took over"])
    await expectThemeState(page, "system", "dark")
    await expect(themeSwitch(page)).toBeFocused()
    for (const dark of [false, true]) {
      await changeSystem(page, dark)
      await expectThemeState(page, "system", dark ? "dark" : "light")
    }

    expect(await takeThemeWrites(page)).toEqual([])
    await page.keyboard.press(key)
    await expectThemeState(page, "light", "dark")
    expect(await takeThemeWrites(page)).toEqual(["light"])
    await expect(themeSwitch(page)).toBeFocused()
  })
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
      await expect(page.getByRole("link", { name: "PT-BR: Português (Brasil)" })).toBeFocused()
      await expectVisibleIndicator(page, "language link", "header")

      await page.keyboard.press("Tab")
      await expect(themeSwitch(page)).toBeFocused()
      await expectVisibleIndicator(page, "theme switch", "header")

      await page.keyboard.press("Tab")
      await expect(page.getByRole("link", { name: "Home", exact: true })).toBeFocused()
      await expectVisibleIndicator(page, "home link", "header")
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

    test("the theme switch shows a 3:1 indicator in both states", async ({ page }) => {
      await page.emulateMedia({ colorScheme: theme })
      await page.goto("/")
      await waitForThemeToggle(page)
      await focusSwitch(page)
      for (const checked of [theme === "dark", theme !== "dark"]) {
        await expect(themeSwitch(page)).toHaveAttribute("aria-checked", String(checked))
        await expectVisibleIndicator(page, `switch checked=${String(checked)}`, "header")
        await page.keyboard.press("Space")
      }
      await expectThemeState(page, "system", theme)
    })
  })
}
