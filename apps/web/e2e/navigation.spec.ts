import type { Locator, Page } from "@playwright/test"
import { gzipSync } from "node:zlib"

import {
  autoButton,
  expectHeaderAt320,
  type FocusStop,
  languageStop,
  recordThemeWrites,
  takeThemeWrites,
  type Theme,
  themeSwitch,
  waitForThemeToggle,
  walkFocus,
} from "./fixtures"
import { expect, test } from "./playwright-test"

test("switches language with a link and keeps the focus order (CA-10)", async ({ page }) => {
  await page.goto("/")
  await expect(page.locator("html")).toHaveAttribute("lang", "en")
  const toPortuguese = page.getByRole("link", { name: "PT-BR, Português", exact: true })
  await expect(toPortuguese).toHaveAttribute("hreflang", "pt-BR")
  await expect(toPortuguese).toHaveAttribute("lang", "pt-BR")
  await expect(page.locator("header a[hreflang]")).toHaveCount(1)

  expect(await languageStop(page)).toBe(3)

  await toPortuguese.click()
  await expect(page).toHaveURL(/\/pt-br$/)
  await expect(page.locator("html")).toHaveAttribute("lang", "pt-BR")
  expect(await languageStop(page)).toBe(3)

  await page.keyboard.press("Tab")
  await expect(page.getByRole("link", { name: "Pular para o conteúdo" })).toBeFocused()

  await page.getByRole("link", { name: "EN, English", exact: true }).click()
  await expect(page).toHaveURL(/\/$/)
  await expect(page.locator("html")).toHaveAttribute("lang", "en")
})

/** Names in focus order: the language switcher is the third stop in both languages. */
const HOME_FOCUS_ORDER: readonly {
  path: string
  current: string
  stops: readonly FocusStop[]
}[] = [
  {
    path: "/",
    current: "Home",
    stops: [
      ["link", "Skip to content"],
      ["link", "Home"],
      ["link", "PT-BR, Português"],
      ["switch", "Dark mode"],
      ["button", "Auto"],
    ],
  },
  {
    path: "/pt-br",
    current: "Início",
    stops: [
      ["link", "Pular para o conteúdo"],
      ["link", "Início"],
      ["link", "EN, English"],
      ["switch", "Modo escuro"],
      ["button", "Auto"],
    ],
  },
]

/** Without JavaScript there is no theme control, and only the links remain. */
const expectHomeFocusOrder = async (page: Page, javaScript = true) => {
  for (const { path, current, stops } of HOME_FOCUS_ORDER) {
    await page.goto(path)
    if (javaScript) await waitForThemeToggle(page)
    else {
      await expect(page.getByRole("switch")).toHaveCount(0)
      await expect(autoButton(page)).toHaveCount(0)
    }
    await walkFocus(
      page,
      stops.filter(([role]) => javaScript || role === "link")
    )
    await expect(page.locator("header [aria-current]")).toHaveText(current)
    await expect(page.locator("[tabindex]:not(main)")).toHaveCount(0)
  }
}

test("walks both homes forwards and backwards with the switcher in the same place (CA-02)", async ({
  page,
}) => {
  await expectHomeFocusOrder(page)
})

const THEMES: Theme[] = ["light", "dark"]

for (const theme of THEMES) {
  test(`fits the header of both homes in 320 px on a ${theme} system (CA-34)`, async ({
    page,
    hasTouch,
  }) => {
    test.slow()
    for (const { path } of HOME_FOCUS_ORDER)
      await expectHeaderAt320(page, path, theme, { touch: hasTouch })
  })
}

/** Taps just inside one edge of the target, as its whole size has to answer. */
const tapEdge = async (page: Page, target: Locator, [x, y]: readonly [number, number]) => {
  const box = await target.boundingBox()
  if (!box) throw new Error("the target is not on the page")
  await page.touchscreen.tap(box.x + 2 + x * (box.width - 4), box.y + 2 + y * (box.height - 4))
}

const EDGES = [
  [0, 0.5],
  [1, 0.5],
  [0.5, 0],
  [0.5, 1],
] as const

/** Real touch events in every project: the context has a touch screen, also in the desktop one. */
test.describe("by touch in 320 px", () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 640 } })

  test("acts once for each tap on any edge of the header controls (CA-34)", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "light" })
    await recordThemeWrites(page)
    await page.addInitScript(() => {
      const pointers: string[] = []
      Reflect.set(window, "clickPointers", pointers)
      const record = (event: Event) =>
        pointers.push(event instanceof PointerEvent ? event.pointerType : event.type)
      document.addEventListener("click", record, true)
    })
    await page.goto("/")
    for (const [name, language, next] of [
      ["Dark mode", "pt-BR", /\/pt-br$/],
      ["Modo escuro", "en", /\/$/],
    ] as const) {
      await waitForThemeToggle(page)
      const toggle = themeSwitch(page, name)
      const auto = autoButton(page)
      for (const [index, edge] of EDGES.entries()) {
        const dark = index % 2 === 0
        await tapEdge(page, toggle, edge)
        await expect(toggle).toHaveAttribute("aria-checked", String(dark))
        await expect(auto).toHaveAttribute("aria-pressed", "false")
        expect(await takeThemeWrites(page)).toEqual([dark ? "dark" : "light"])
      }
      for (const edge of EDGES) {
        await tapEdge(page, auto, edge)
        await expect(auto).toHaveAttribute("aria-pressed", "true")
        await expect(toggle).toHaveAttribute("aria-checked", "false")
        expect(await takeThemeWrites(page)).toEqual(["system"])
      }
      const pointers = await page.evaluate(() => Reflect.get(window, "clickPointers"))
      expect(pointers).toEqual(Array.from({ length: 2 * EDGES.length }, () => "touch"))

      await tapEdge(page, page.locator(`header a[hreflang="${language}"]`), EDGES[1])
      await expect(page).toHaveURL(next)
      await expect(page.locator("html")).toHaveAttribute("lang", language)
    }
  })
})

test("reaches every control by keyboard with a visible focus (CA-11)", async ({ page }) => {
  await page.goto("/")
  await page.keyboard.press("Tab")
  const skip = page.getByRole("link", { name: "Skip to content" })
  await expect(skip).toBeFocused()
  await expect(skip).toBeInViewport()
  await page.keyboard.press("Enter")
  await expect(page.locator("main#main")).toBeFocused()
  await waitForThemeToggle(page)

  const controls = {
    home: page.getByRole("link", { name: "Home", exact: true }),
    language: page.getByRole("link", { name: "PT-BR, Português", exact: true }),
    theme: themeSwitch(page),
    auto: autoButton(page),
  }
  const reached = new Set<string>()
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press("Tab")
    const focused = await page.evaluate(() => {
      const element = document.activeElement as HTMLElement | null
      if (!element || element === document.body) return null
      const style = getComputedStyle(element)
      const visible = style.outlineStyle !== "none" || style.boxShadow !== "none"
      return { name: element.getAttribute("aria-label") ?? element.textContent?.trim(), visible }
    })
    if (!focused) continue
    expect(focused.visible, `${focused.name} shows focus`).toBe(true)
    for (const [key, control] of Object.entries(controls)) {
      if (await control.evaluate((element) => element === document.activeElement)) reached.add(key)
    }
  }
  expect([...reached].sort()).toEqual(Object.keys(controls).sort())
})

test("answers unknown paths with the bilingual 404 page (CA-13)", async ({ page }) => {
  const response = await page.goto("/missing-page")
  expect(response?.status()).toBe(404)
  await expect(page.getByRole("link", { name: "Go to the home page" })).toHaveAttribute("href", "/")
  await expect(page.getByRole("link", { name: "Ir para a página inicial" })).toHaveAttribute(
    "href",
    "/pt-br"
  )
})

test.describe("without JavaScript", () => {
  test.use({ javaScriptEnabled: false })

  test("still switches language (CA-14)", async ({ page }) => {
    await page.goto("/")
    await page.getByRole("link", { name: "PT-BR, Português", exact: true }).click()
    await expect(page).toHaveURL(/\/pt-br$/)
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Alfredo - Portfolio")
  })

  test("walks both homes in the same order (CA-02)", async ({ page }) => {
    await expectHomeFocusOrder(page, false)
  })

  for (const theme of THEMES) {
    test(`fits the header of both homes in 320 px on a ${theme} system (CA-34)`, async ({
      page,
    }) => {
      for (const { path } of HOME_FOCUS_ORDER)
        await expectHeaderAt320(page, path, theme, { javaScript: false })
    })
  }

  test.describe("by touch in 320 px", () => {
    test.use({ hasTouch: true, viewport: { width: 320, height: 640 } })

    test("switches language with a tap on any edge of the link (CA-34)", async ({ page }) => {
      for (const edge of EDGES) {
        await page.goto("/")
        await tapEdge(page, page.locator('header a[hreflang="pt-BR"]'), edge)
        await expect(page).toHaveURL(/\/pt-br$/)
        await tapEdge(page, page.locator('header a[hreflang="en"]'), edge)
        await expect(page).toHaveURL(/\/$/)
      }
    })
  })
})

// Home JavaScript budget (Q11): 96,021 bytes gzip measured at T7 (React, the island runtime and
// the menu that came before the switch and Auto), plus the approved 10% tolerance.
const HOME_JS_BUDGET_GZIP_BYTES = 105_624

test("hydrates only the theme controls and stays within the JS budget (CA-14)", async ({
  page,
}) => {
  const scripts: string[] = []
  page.on("response", (response) => {
    if (response.request().resourceType() === "script") scripts.push(response.url())
  })
  await page.goto("/")
  await page.waitForLoadState("networkidle")
  await expect(page.locator("astro-island")).toHaveCount(1)
  await expect(page.locator("astro-island")).toHaveAttribute("component-export", "ThemeToggle")

  let total = 0
  for (const url of scripts) total += gzipSync(await (await page.request.get(url)).body()).length
  test.info().annotations.push({ type: "home-js-gzip-bytes", description: String(total) })
  console.log(`home JS (gzip): ${total} bytes in ${scripts.length} files`)
  expect(total).toBeLessThanOrEqual(HOME_JS_BUDGET_GZIP_BYTES)
})
