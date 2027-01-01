import type { Page } from "@playwright/test"
import { expect, test } from "./playwright-test"

import {
  preferTheme,
  recordThemeWrites,
  takeThemeWrites,
  themeSwitch,
  waitForThemeToggle,
} from "./fixtures"

const savedTheme = (page: Page) => page.evaluate(() => window.localStorage.getItem("theme"))

/** What the page receives when it comes back from the page cache of the browser. */
const returnFromPageCache = (page: Page) =>
  page.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))
  )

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

/** Records each layout shift with the element that moved, from where and to where. */
const recordShifts = (page: Page) =>
  page.addInitScript(() => {
    const shifts: string[] = []
    Reflect.set(window, "layoutShifts", shifts)
    const box = ({ x, y, width, height }: DOMRectReadOnly) => [x, y, width, height].join(" ")
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const sources = Reflect.get(entry, "sources") as {
          node?: Node | null
          previousRect: DOMRectReadOnly
          currentRect: DOMRectReadOnly
        }[]
        for (const { node, previousRect, currentRect } of sources) {
          const element = node instanceof Element ? node : node?.parentElement
          const name = element?.cloneNode(false) as Element | undefined
          shifts.push(
            `${String(Reflect.get(entry, "value"))}: ${name?.outerHTML ?? "removed node"} ` +
              `from ${box(previousRect)} to ${box(currentRect)}`
          )
        }
        if (sources.length === 0) shifts.push(`${String(Reflect.get(entry, "value"))}: no node`)
      }
    }).observe({ type: "layout-shift", buffered: true })
  })

for (const path of ["/", "/pt-br"]) {
  test(`never moves the header of ${path} when the font and the island come late (CA-09)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 412, height: 823 })
    await recordShifts(page)
    const font = Promise.withResolvers<undefined>()
    const parser = Promise.withResolvers<undefined>()
    await page.route(/\.woff2$/, async (route) => {
      await font.promise
      await route.continue()
    })
    // The browser may paint before the scripts that Astro writes next to the island. A script that
    // does not arrive stops the parser at the same place, now in every run.
    await page.route(/\/parser-stop\.js$/, async (route) => {
      await parser.promise
      await route.fulfill({ contentType: "text/javascript", body: "" })
    })
    await page.route(
      (url) => url.pathname === path,
      async (route) => {
        const response = await route.fetch()
        const [before, after, ...rest] = (await response.text()).split("<astro-island")
        expect(rest, "one island").toEqual([])
        const body = `${before}<script src="/parser-stop.js"></script><astro-island${after}`
        await route.fulfill({ response, body })
      }
    )
    try {
      await page.goto(path, { waitUntil: "commit" })
      await page.waitForFunction(() => performance.getEntriesByType("paint").length > 0)
      await expect(page.locator("header [role=group]")).toBeVisible()
      await expect(page.locator("header [role=switch]")).toHaveCount(0)
      parser.resolve(undefined)
      await waitForThemeToggle(page)
      await expect(page.locator("header [role=switch]")).toBeVisible()
    } finally {
      parser.resolve(undefined)
      font.resolve(undefined)
    }
    await page.evaluate(async () => {
      await document.fonts.ready
      // Two frames: the shifts of one are only told after it.
      for (let frame = 0; frame < 2; frame++) await new Promise(requestAnimationFrame)
    })
    expect(await page.evaluate(() => Reflect.get(window, "layoutShifts"))).toEqual([])
  })
}

test("keeps the chosen theme after a reload", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" })
  await page.goto("/")
  await waitForThemeToggle(page)
  await themeSwitch(page).click()
  await expect(page.locator("html")).toHaveClass(/dark/)
  await page.reload()
  await expect(page.locator("html")).toHaveClass(/dark/)
  await waitForThemeToggle(page)
  await expect(themeSwitch(page)).toHaveAttribute("aria-checked", "true")
  expect(await savedTheme(page)).toBe("dark")

  // Back to the theme of the system, which the page follows again.
  await themeSwitch(page).click()
  await expect(themeSwitch(page)).toHaveAttribute("aria-checked", "false")
  expect(await savedTheme(page)).toBeNull()
  await page.emulateMedia({ colorScheme: "dark" })
  await expect(themeSwitch(page)).toHaveAttribute("aria-checked", "true")
  await expect(page.locator("html")).toHaveClass(/dark/)
})

for (const { saved, system, dark } of [
  { saved: "dark", system: "light", dark: true },
  { saved: "light", system: "dark", dark: false },
  { saved: "system", system: "dark", dark: true },
  { saved: "sepia", system: "dark", dark: true },
] as const) {
  test(`still understands ${saved} saved by an earlier visit on a ${system} system`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: system })
    await page.addInitScript((value) => window.localStorage.setItem("theme", value), saved)
    await recordThemeWrites(page)
    await page.goto("/")
    await waitForThemeToggle(page)
    await expect(themeSwitch(page)).toHaveAttribute("aria-checked", String(dark))
    expect(await takeThemeWrites(page)).toEqual([])
    expect(await savedTheme(page)).toBe(saved)
  })
}

test("switches with the storage blocked and keeps the theme in the page cache", async ({
  page,
}) => {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.emulateMedia({ colorScheme: "light" })
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get: () => {
        throw new DOMException("blocked", "SecurityError")
      },
    })
  })
  await page.goto("/")
  await waitForThemeToggle(page)
  for (const dark of [true, false, true]) {
    await themeSwitch(page).click()
    await expect(themeSwitch(page)).toHaveAttribute("aria-checked", String(dark))
    await returnFromPageCache(page)
    await expect(themeSwitch(page)).toHaveAttribute("aria-checked", String(dark))
  }
  expect(errors).toEqual([])
})

test("reads the choice of another page when it comes back from the page cache", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "light" })
  await page.goto("/")
  await waitForThemeToggle(page)
  await page.evaluate(() => window.localStorage.setItem("theme", "dark"))
  await returnFromPageCache(page)
  await expect(themeSwitch(page)).toHaveAttribute("aria-checked", "true")
  await expect(page.locator("html")).toHaveClass(/dark/)
  await page.evaluate(() => window.localStorage.removeItem("theme"))
  await returnFromPageCache(page)
  await expect(themeSwitch(page)).toHaveAttribute("aria-checked", "false")
})

test("applies the saved theme on the not-found page", async ({ page }) => {
  await preferTheme(page, "dark")
  await page.goto("/missing-page")
  await expect(page.locator("html")).toHaveClass(/dark/)
})

test("changes the theme without animation when reduced motion is requested", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.goto("/")
  await waitForThemeToggle(page)
  await themeSwitch(page).click()
  const longest = await themeSwitch(page).evaluate((element) => {
    const seconds = (list: string) =>
      list.split(",").map((value) => parseFloat(value) * (value.trim().endsWith("ms") ? 0.001 : 1))
    return Math.max(
      ...[element, ...element.querySelectorAll("*")].flatMap((node) =>
        [null, "::before", "::after"].flatMap((pseudo) => {
          const style = getComputedStyle(node, pseudo)
          return [
            ...(style.animationName === "none" ? [0] : seconds(style.animationDuration)),
            ...(style.transitionProperty === "none" ? [0] : seconds(style.transitionDuration)),
          ]
        })
      )
    )
  })
  expect(longest).toBeLessThanOrEqual(0.001)
})

test.describe("without JavaScript", () => {
  test.use({ javaScriptEnabled: false })

  test("follows the system and shows no theme switch", async ({ page }) => {
    const backgrounds: string[] = []
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme })
      await page.goto("/")
      await expect(themeSwitch(page)).toHaveCount(0)
      backgrounds.push(await page.evaluate(() => getComputedStyle(document.body).backgroundColor))
    }
    expect(backgrounds[0]).not.toBe(backgrounds[1])
  })
})
