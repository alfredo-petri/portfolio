import type { Page } from "@playwright/test"
import { expect, test } from "./playwright-test"

import { holdRequest } from "./held-request"
import {
  autoButton,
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

const SWITCH = { control: "switch", stops: 4, locate: themeSwitch } as const
const AUTO = { control: "Auto", stops: 5, locate: autoButton } as const
const AUTO_LIGHT = { state: "Auto on a light system", system: "light", saved: undefined } as const
const AUTO_DARK = { state: "Auto on a dark system", system: "dark", saved: undefined } as const
const FIXED_DARK = { state: "a fixed dark theme", system: "light", saved: "dark" } as const

/** Each case tells the real state while the island is held and then makes exactly one write. */
const LATE_CONTROLS = [
  { ...SWITCH, ...AUTO_LIGHT, written: "dark" },
  { ...SWITCH, ...AUTO_DARK, written: "light" },
  { ...SWITCH, ...FIXED_DARK, written: "light" },
  { ...AUTO, ...AUTO_DARK, written: "system" },
  { ...AUTO, ...FIXED_DARK, written: "system" },
] as const

const expectThemeState = async (page: Page, preference: Theme | "system", system: Theme) => {
  const dark = (preference === "system" ? system : preference) === "dark"
  await expect(themeSwitch(page)).toHaveAttribute("aria-checked", String(dark))
  await expect(autoButton(page)).toHaveAttribute("aria-pressed", String(preference === "system"))
  await expect(page.locator("html")).toHaveClass(dark ? /\bdark\b/ : /^(?!.*\bdark\b)/)
  await expect(page.locator("html")).toHaveCSS("color-scheme", dark ? "dark" : "light")
}

for (const { control, stops, locate, state, system, saved, written } of LATE_CONTROLS) {
  for (const key of ["Space", "Enter"]) {
    test(`acts on the ${control} with one ${key} press when the island arrives late in ${state}`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: system })
      if (saved) await preferTheme(page, saved)
      await recordThemeWrites(page)
      const island = await holdThemeToggle(page)
      const target = locate(page)
      try {
        await page.goto("/", { waitUntil: "commit" })
        expect(await island.arrival()).toBe("held")
        await expect(serverThemeToggle(page)).toBeAttached()
        for (let stop = 0; stop < stops; stop++) await page.keyboard.press("Tab")
        await expect(target).toBeFocused()
        await expectThemeState(page, saved ?? "system", system)
        await expect(readyThemeToggle(page)).toHaveCount(0)
      } finally {
        island.release()
      }

      // A key sent before the island is ready is always lost, so there is only one, sent after it.
      await waitForThemeToggle(page)
      await expect(target).toBeFocused()
      await expectThemeState(page, saved ?? "system", system)
      await takeThemeWrites(page)
      await page.keyboard.press(key)

      await expectThemeState(page, written, system)
      expect(await takeThemeWrites(page)).toEqual([written])
      await expect(page.getByRole("menu")).toHaveCount(0)
      await expect(target).toBeFocused()
    })
  }
}

const SYSTEM_CHANGES = [
  { ...SWITCH, key: "Space", saved: undefined, written: "light" },
  { ...AUTO, key: "Enter", saved: undefined, written: "system" },
  { ...SWITCH, key: "Enter", saved: "light", written: "dark" },
  { ...AUTO, key: "Space", saved: "light", written: "system" },
] as const

for (const { control, stops, locate, key, saved, written } of SYSTEM_CHANGES) {
  const preference = saved ?? "system"
  test(`tells a system change on the ${control} while the island is held with ${preference} saved`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: "light" })
    if (saved) await preferTheme(page, saved)
    await recordThemeWrites(page)
    const island = await holdThemeToggle(page)
    const target = locate(page)
    try {
      await page.goto("/", { waitUntil: "commit" })
      expect(await island.arrival()).toBe("held")
      await expect(serverThemeToggle(page)).toBeAttached()
      for (let stop = 0; stop < stops; stop++) await page.keyboard.press("Tab")
      await expect(target).toBeFocused()
      for (const system of ["light", "dark", "light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: system })
        await expectThemeState(page, preference, system)
      }
      await expect(target).toBeFocused()
      await expect(readyThemeToggle(page)).toHaveCount(0)
    } finally {
      island.release()
    }

    await waitForThemeToggle(page)
    await expect(target).toBeFocused()
    await expectThemeState(page, preference, "dark")
    await takeThemeWrites(page)
    await page.keyboard.press(key)
    await expectThemeState(page, written, "dark")
    expect(await takeThemeWrites(page)).toEqual([written])
    await expect(target).toBeFocused()

    for (const system of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: system })
      await expectThemeState(page, written, system)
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

for (const { control, stops, locate, key, written } of [
  { ...SWITCH, key: "Space", written: "light" },
  { ...SWITCH, key: "Enter", written: "light" },
  { ...AUTO, key: "Space", written: "system" },
  { ...AUTO, key: "Enter", written: "system" },
] as const) {
  test(`tells a system change between Astro and React and acts on the ${control} with one ${key} press`, async ({
    page,
  }) => {
    await changeSystemDuringHydration(page)
    await recordThemeWrites(page)
    const island = await holdThemeToggle(page)
    const target = locate(page)
    try {
      await page.goto("/", { waitUntil: "commit" })
      expect(await island.arrival()).toBe("held")
      await expect(serverThemeToggle(page)).toBeAttached()
      for (let stop = 0; stop < stops; stop++) await page.keyboard.press("Tab")
      await expect(target).toBeFocused()
      await expectThemeState(page, "system", "light")
    } finally {
      island.release()
    }

    // The order is the proof: in any other one, this would not be the gap between the two.
    await expect
      .poll(() => page.evaluate(() => Reflect.get(window, "hydrationSteps")))
      .toEqual(["system changed", "island took over"])
    await expectThemeState(page, "system", "dark")
    await expect(target).toBeFocused()
    for (const dark of [false, true]) {
      await changeSystem(page, dark)
      await expectThemeState(page, "system", dark ? "dark" : "light")
    }

    expect(await takeThemeWrites(page)).toEqual([])
    await page.keyboard.press(key)
    await expectThemeState(page, written, "dark")
    expect(await takeThemeWrites(page)).toEqual([written])
    await expect(target).toBeFocused()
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
      await expect(page.getByRole("link", { name: "Home" })).toBeFocused()
      await expectVisibleIndicator(page, "home link", "header")

      await page.keyboard.press("Tab")
      await expect(page.getByRole("link", { name: "PT-BR, Português" })).toBeFocused()
      await expectVisibleIndicator(page, "language link", "header")

      await page.keyboard.press("Tab")
      await expect(themeSwitch(page)).toBeFocused()
      await expectVisibleIndicator(page, "theme switch", "header")

      await page.keyboard.press("Tab")
      await expect(autoButton(page)).toBeFocused()
      await expectVisibleIndicator(page, "Auto button", "header")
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
      await expect(auto.locator("svg")).toBeHidden()
      const fixed = await auto.screenshot({ animations: "disabled" })

      for (let stop = 0; stop < 5; stop++) await page.keyboard.press("Tab")
      await expect(auto).toBeFocused()
      await expectVisibleIndicator(page, "Auto off", "header")
      await page.keyboard.press("Enter")
      await expect(auto).toHaveAttribute("aria-pressed", "true")
      await expectVisibleIndicator(page, "Auto on", "header")
      await expect(auto.locator("svg")).toBeVisible()

      // Same effective theme and no focus: only the selection can make the button look different.
      await auto.blur()
      const followed = await auto.screenshot({ animations: "disabled" })
      expect(followed.equals(fixed)).toBe(false)

      await auto.focus()
      await page.keyboard.press("Shift+Tab")
      await expect(toggle).toBeFocused()
      for (const checked of [theme === "dark", theme !== "dark"]) {
        await expect(toggle).toHaveAttribute("aria-checked", String(checked))
        await expectVisibleIndicator(page, `switch checked=${String(checked)}`, "header")
        if (checked === (theme === "dark")) await page.keyboard.press("Space")
      }
      await expect(auto).toHaveAttribute("aria-pressed", "false")
    })
  })
}
