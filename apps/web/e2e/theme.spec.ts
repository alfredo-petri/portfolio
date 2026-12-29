import { expect, test } from "./playwright-test"

import { preferTheme, waitForThemeToggle } from "./fixtures"

test("applies a saved dark theme before any island script runs (CA-09)", async ({ page }) => {
  await preferTheme(page, "dark")
  await page.route(/\/_astro\/.*\.js$/, (route) => route.abort())
  await page.addInitScript(() => {
    document.addEventListener("DOMContentLoaded", () => {
      const root = document.documentElement
      Object.assign(window, {
        themeAtDomReady: { dark: root.classList.contains("dark"), scheme: root.style.colorScheme },
      })
    })
  })
  await page.goto("/")
  expect(await page.evaluate(() => Reflect.get(window, "themeAtDomReady"))).toEqual({
    dark: true,
    scheme: "dark",
  })
})

test("served HTML runs the theme script first and before any stylesheet (CA-09)", async ({
  request,
}) => {
  const html = await (await request.get("/")).text()
  const head = html.slice(0, html.indexOf("</head>"))
  const firstScript = head.indexOf("<script")
  expect(firstScript).toBeGreaterThan(-1)
  expect(head.slice(firstScript, head.indexOf(">", firstScript) + 1)).toBe("<script>")
  const stylesheet = head.indexOf('rel="stylesheet"')
  expect(stylesheet === -1 || firstScript < stylesheet).toBe(true)
})

test("loads without layout shift (CA-09)", async ({ page }) => {
  await preferTheme(page, "dark")
  await page.goto("/")
  await page.waitForLoadState("networkidle")
  const shifts = await page.evaluate(
    () =>
      new Promise<{ value: number; sources: string[] }[]>((resolve) => {
        const entries: { value: number; sources: string[] }[] = []
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            const sources = (Reflect.get(entry, "sources") as { node?: Node | null }[]).map(
              ({ node }) =>
                node instanceof Element
                  ? `${node.tagName.toLowerCase()}.${node.className}`.slice(0, 80)
                  : String(node?.nodeName)
            )
            entries.push({ value: Reflect.get(entry, "value") as number, sources })
          }
        }).observe({ type: "layout-shift", buffered: true })
        setTimeout(() => resolve(entries), 500)
      })
  )
  const total = shifts.reduce((sum, { value }) => sum + value, 0)
  expect(total, JSON.stringify(shifts)).toBe(0)
})

test("keeps the chosen theme after a reload", async ({ page }) => {
  await page.goto("/")
  await waitForThemeToggle(page)
  await page.getByRole("button", { name: "Theme" }).click()
  await page.getByRole("menuitemradio", { name: "Dark" }).click()
  await expect(page.locator("html")).toHaveClass(/dark/)
  await page.reload()
  await expect(page.locator("html")).toHaveClass(/dark/)
})

test("applies the saved theme on the not-found page", async ({ page }) => {
  await preferTheme(page, "dark")
  await page.goto("/missing-page")
  await expect(page.locator("html")).toHaveClass(/dark/)
})

test("opens the theme menu without animation when reduced motion is requested", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.goto("/")
  await waitForThemeToggle(page)
  await page.getByRole("button", { name: "Theme" }).click()
  const menu = page.getByRole("menu")
  await expect(menu).toBeVisible()
  const longest = await menu.evaluate((element) =>
    Math.max(
      ...getComputedStyle(element)
        .animationDuration.split(",")
        .map((value) => parseFloat(value) * (value.trim().endsWith("ms") ? 0.001 : 1))
    )
  )
  expect(longest).toBeLessThanOrEqual(0.001)
})
