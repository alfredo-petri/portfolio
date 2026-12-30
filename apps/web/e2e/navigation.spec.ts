import type { Page } from "@playwright/test"
import { gzipSync } from "node:zlib"

import { expect, test } from "./playwright-test"

test("switches language with a link and keeps the focus order (CA-10)", async ({ page }) => {
  await page.goto("/")
  await expect(page.locator("html")).toHaveAttribute("lang", "en")
  const toPortuguese = page.getByRole("link", { name: "Português" })
  await expect(toPortuguese).toHaveAttribute("hreflang", "pt-BR")

  const focusOrder = async () =>
    page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("a[href], button")].map((element) =>
        element.hasAttribute("hreflang") ? "language" : element.tagName
      )
    )
  const englishOrder = await focusOrder()

  await toPortuguese.click()
  await expect(page).toHaveURL(/\/pt-br$/)
  await expect(page.locator("html")).toHaveAttribute("lang", "pt-BR")
  expect(await focusOrder()).toEqual(englishOrder)

  await page.keyboard.press("Tab")
  await expect(page.getByRole("link", { name: "Pular para o conteúdo" })).toBeFocused()

  await page.getByRole("link", { name: "English" }).click()
  await expect(page).toHaveURL(/\/$/)
  await expect(page.locator("html")).toHaveAttribute("lang", "en")
})

/** Names in focus order: the language switcher is the third stop in both languages. */
const HOME_FOCUS_ORDER = [
  ["/", ["Skip to content", "Home", "Português", "Theme"]],
  ["/pt-br", ["Pular para o conteúdo", "Início", "English", "Tema"]],
] as const

const expectHomeFocusOrder = async (page: Page) => {
  for (const [path, names] of HOME_FOCUS_ORDER) {
    await page.goto(path)
    const stops = names.map((name, index) =>
      page.getByRole(index === names.length - 1 ? "button" : "link", { name, exact: true })
    )
    for (const stop of stops) {
      await page.keyboard.press("Tab")
      await expect(stop).toBeFocused()
    }
    for (const stop of stops.slice(0, -1).reverse()) {
      await page.keyboard.press("Shift+Tab")
      await expect(stop).toBeFocused()
    }
    await expect(page.locator("header [aria-current]")).toHaveText(names[1])
    await expect(page.locator("[tabindex]:not(main)")).toHaveCount(0)
  }
}

test("walks both homes forwards and backwards with the switcher in the same place (CA-02)", async ({
  page,
}) => {
  await expectHomeFocusOrder(page)
})

test("reaches every control by keyboard with a visible focus (CA-11)", async ({ page }) => {
  await page.goto("/")
  await page.keyboard.press("Tab")
  const skip = page.getByRole("link", { name: "Skip to content" })
  await expect(skip).toBeFocused()
  await expect(skip).toBeInViewport()
  await page.keyboard.press("Enter")
  await expect(page.locator("main#main")).toBeFocused()

  const reached = new Set<string>()
  for (let i = 0; i < 6; i++) {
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
    reached.add(focused.name ?? "")
  }
  expect([...reached]).toEqual(expect.arrayContaining(["Home", "Português", "Theme"]))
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
    await page.getByRole("link", { name: "Português" }).click()
    await expect(page).toHaveURL(/\/pt-br$/)
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Alfredo - Portfolio")
  })

  test("walks both homes in the same order (CA-02)", async ({ page }) => {
    await expectHomeFocusOrder(page)
  })
})

// Home JavaScript budget (Q11): 96,021 bytes gzip measured at T7 (React, the island runtime and
// the theme menu), plus the approved 10% tolerance.
const HOME_JS_BUDGET_GZIP_BYTES = 105_624

test("hydrates only the theme menu and stays within the JS budget (CA-14)", async ({ page }) => {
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
