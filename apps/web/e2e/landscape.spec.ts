import type { Page } from "@playwright/test"

import { preferTheme, type Theme } from "./fixtures"
import { expect, test } from "./playwright-test"

const HOMES = ["/", "/pt-br"] as const
const WIDEST = 1440

const landscape = (page: Page) => page.locator("svg[data-scene]")

const boxesOf = (page: Page) =>
  page.evaluate(() => {
    const boxOf = (selector: string) => {
      const box = document.querySelector(selector)?.getBoundingClientRect()
      if (!box) throw new Error(`${selector} has no box`)
      return { x: box.x, y: box.y, width: box.width, height: box.height, bottom: box.bottom }
    }
    const root = document.documentElement
    return {
      drawing: boxOf("svg[data-scene]"),
      title: boxOf("h1"),
      footer: boxOf("footer"),
      width: root.clientWidth,
      scrollWidth: Math.max(root.scrollWidth, document.body.scrollWidth),
    }
  })

/** Every color painted in the drawing, in document order. */
const paintsOf = (page: Page) =>
  landscape(page).evaluate((drawing) =>
    [...drawing.querySelectorAll("path, use, stop")]
      .map((shape) => {
        const { fill, stopColor } = getComputedStyle(shape)
        return `${fill} ${stopColor}`
      })
      .join()
  )

/** The drawing and the page have to agree, so this also reads the background of the page. */
const openIn = async (page: Page, path: string, system: Theme) => {
  await page.emulateMedia({ colorScheme: system })
  await page.goto(path)
  await expect(landscape(page)).toBeVisible()
  const background = await page
    .locator("body")
    .evaluate((body) => getComputedStyle(body).backgroundColor)
  return { background, paints: await paintsOf(page) }
}

for (const path of HOMES) {
  test(`ends the opening of ${path} with its scene, out of the reading (RA7, CA-08)`, async ({
    page,
  }) => {
    await page.goto(path)
    await expect(landscape(page)).toHaveCount(1)
    await expect(landscape(page)).toHaveAttribute("data-scene", "home")
    await expect(landscape(page)).toBeVisible()

    const { drawing, title, footer } = await boxesOf(page)
    expect(drawing.y).toBeGreaterThanOrEqual(title.bottom)
    expect(drawing.bottom).toBeLessThanOrEqual(footer.y)

    const reading = await page.getByRole("main").ariaSnapshot()
    await landscape(page).evaluate((element) => element.remove())
    expect(await page.getByRole("main").ariaSnapshot()).toBe(reading)
  })

  test(`keeps the scene of ${path} from edge to edge without moving the page (RA5, RF1)`, async ({
    page,
  }) => {
    for (const width of [320, 479, 480, 768, 1280, 1920]) {
      await page.setViewportSize({ width, height: 800 })
      await page.goto(path)
      await page.waitForLoadState("networkidle")
      const boxes = await boxesOf(page)
      const expected = Math.min(boxes.width, WIDEST)
      const where = `${width} px`
      expect(boxes.scrollWidth, `${where}: the page scrolls sideways`).toBe(boxes.width)
      expect(Math.abs(boxes.drawing.width - expected), where).toBeLessThanOrEqual(0.5)
      expect(
        Math.abs(boxes.drawing.x - (boxes.width - expected) / 2),
        `${where}: centered`
      ).toBeLessThanOrEqual(0.5)
      const height = width < 480 ? (expected * 480) / 1206 : expected / 3
      expect(Math.abs(boxes.drawing.height - height), where).toBeLessThanOrEqual(0.5)
      const shift = await page.evaluate(
        () =>
          new Promise<number>((resolve) => {
            let total = 0
            new PerformanceObserver((list) => {
              for (const entry of list.getEntries()) total += Number(Reflect.get(entry, "value"))
            }).observe({ type: "layout-shift", buffered: true })
            setTimeout(() => resolve(total), 200)
          })
      )
      expect(shift, `${where}: layout shift`).toBe(0)
    }
  })

  test(`colors the scene of ${path} by the theme of the page (RA7)`, async ({ page }) => {
    const day = await openIn(page, path, "light")
    const night = await openIn(page, path, "dark")
    expect(night.paints).not.toBe(day.paints)
    expect(night.background).not.toBe(day.background)

    // The script of the head fails, with JavaScript on.
    await page.route(
      (url) => url.pathname === path,
      async (route) => {
        const response = await route.fetch()
        const html = await response.text()
        const body = html.replace(/<script>[\s\S]*?<\/script>/, "<script>missing()</script>")
        expect(body).not.toBe(html)
        await route.fulfill({ response, body })
      }
    )
    expect(await openIn(page, path, "dark")).toEqual(night)
    expect(await openIn(page, path, "light")).toEqual(day)
    await page.unrouteAll()

    await preferTheme(page, "dark")
    expect(await openIn(page, path, "light")).toEqual(night)
    await preferTheme(page, "light")
    expect(await openIn(page, path, "dark")).toEqual(day)

    await page.emulateMedia({ media: "print" })
    await expect(landscape(page)).toBeHidden()
  })
}

test.describe("without JavaScript", () => {
  test.use({ javaScriptEnabled: false })

  for (const path of HOMES) {
    test(`draws the scene of ${path} in the theme of the system (RA7)`, async ({ page }) => {
      const day = await openIn(page, path, "light")
      const night = await openIn(page, path, "dark")
      expect(night.paints).not.toBe(day.paints)
      expect(night.background).not.toBe(day.background)
      const { width, scrollWidth } = await boxesOf(page)
      expect(scrollWidth).toBe(width)
    })
  }
})
