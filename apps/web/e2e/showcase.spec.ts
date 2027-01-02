import AxeBuilder from "@axe-core/playwright"
import type { Locator, Page } from "@playwright/test"
import { expect, test as base } from "./playwright-test"

import { createContent, PAGES, routeOf, type Locale } from "../../../scripts/showcase-fixture.mts"
import { contrastRatio, focusIndicatorContrasts } from "./contrast"
import { preferTheme, type Theme } from "./fixtures"
import { serveShowcase } from "./showcase-server"

// Temporary proof of the Vercel showcase (spec 005), without release images; it goes away with it.

const DATA = createContent("with internationalization and observability")
const SITE = DATA.pages.home.jsonLd.name
const LOCALES: Locale[] = ["en", "pt-BR"]
const THEMES: Theme[] = ["light", "dark"]

const UI = {
  en: {
    chip: "Language",
    code: "EN",
    other: "pt-BR",
    link: "PT-BR: Português (Brasil)",
    dark: "Dark mode",
  },
  "pt-BR": {
    chip: "Idioma",
    code: "PT-BR",
    other: "en",
    link: "EN: English",
    dark: "Modo escuro",
  },
} as const

/** The 44 px of the design, less what a fractional device pixel ratio can round away. */
const TARGET = 44 - 0.1

/** The exact local address: a page route comes before the context, which refuses other origins. */
const isShowcaseSheet = (url: URL, origin: string) => url.href === `${origin}/showcase.css`

const test = base.extend<
  { outside: string[] },
  { showcase: Awaited<ReturnType<typeof serveShowcase>> }
>({
  showcase: [
    // eslint-disable-next-line no-empty-pattern -- Playwright requires the destructured argument.
    async ({}, use) => {
      const showcase = await serveShowcase(DATA)
      try {
        await use(showcase)
      } finally {
        await showcase.close()
      }
    },
    { scope: "worker" },
  ],
  baseURL: async ({ showcase }, use) => use(showcase.origin),
  /** Refused requests to other origins. A test that makes one on purpose takes it out of here. */
  // eslint-disable-next-line no-empty-pattern -- Playwright requires the destructured argument.
  outside: async ({}, use) => use([]),
  context: async ({ context, outside, showcase }, use) => {
    await context.route(
      (url) => url.origin !== showcase.origin,
      (route) => {
        outside.push(route.request().url())
        return route.abort()
      }
    )
    await use(context)
    expect(outside, "requests outside the showcase").toEqual([])
  },
})

const controls = (page: Page, locale: Locale) => ({
  language: page.locator("a[hreflang]"),
  dark: page.getByRole("switch", { name: UI[locale].dark, exact: true }),
})

/** The header in its natural focus order: skip, language, switch and the menu. */
const headerStops = (page: Page, locale: Locale): Locator[] => {
  const { language, dark } = controls(page, locale)
  const menu = page.getByRole("banner").getByRole("navigation").getByRole("link")
  return [
    page.locator('a[href="#main"]'),
    language,
    dark,
    ...[0, 1, 2, 3, 4].map((index) => menu.nth(index)),
  ]
}

/** What the visitor sees, however the page stores the theme. */
const appearance = (page: Page) =>
  page.evaluate(() => {
    const canvas = document.createElement("canvas")
    canvas.width = canvas.height = 1
    const context = canvas.getContext("2d", { willReadFrequently: true })
    if (!context) throw new Error("No 2D canvas context")
    const paint = (element: Element) => {
      context.clearRect(0, 0, 1, 1)
      context.fillStyle = getComputedStyle(element).backgroundColor
      context.fillRect(0, 0, 1, 1)
      return [...context.getImageData(0, 0, 1, 1).data]
    }
    const body = paint(document.body)
    const [r = 0, g = 0, b = 0] = body[3] ? body : paint(document.documentElement)
    return {
      theme: (r + g + b) / 3 < 128 ? "dark" : "light",
      scheme: getComputedStyle(document.documentElement).colorScheme,
    }
  })

/** In Auto the page declares both schemes and the system decides; a fixed theme, only its own. */
const expectTheme = async (page: Page, theme: Theme, choice: "auto" | "fixed") => {
  await expect
    .poll(() => appearance(page))
    .toEqual({ theme, scheme: choice === "auto" ? "light dark" : theme })
}

const savedTheme = (page: Page) => page.evaluate(() => window.localStorage.getItem("theme"))

/** WCAG ratio between two computed colors, whatever their notation. */
const ratio = (page: Page, first: string, second: string) =>
  page.evaluate(
    (colors) => {
      const canvas = document.createElement("canvas")
      canvas.width = canvas.height = 1
      const context = canvas.getContext("2d", { willReadFrequently: true })
      if (!context) throw new Error("No 2D canvas context")
      const [high = 0, low = 0] = colors
        .map((color) => {
          context.clearRect(0, 0, 1, 1)
          context.fillStyle = color
          context.fillRect(0, 0, 1, 1)
          const [r = 0, g = 0, b = 0] = [...context.getImageData(0, 0, 1, 1).data].map((value) => {
            const c = value / 255
            return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
          })
          return 0.2126 * r + 0.7152 * g + 0.0722 * b
        })
        .sort((a, b) => b - a)
      return (high + 0.05) / (low + 0.05)
    },
    [first, second]
  )

/** Every color painted in the scene, in document order. */
const scenePaints = (page: Page) =>
  page.locator("svg.alpine-scene").evaluate((scene) =>
    [...scene.querySelectorAll("path, circle, use, stop")]
      .map((shape) => {
        const { fill, stroke, stopColor } = getComputedStyle(shape)
        return [fill, stroke, stopColor].join()
      })
      .join(";")
  )

const expectScene = async (page: Page, id: string) => {
  // The previous art was a pseudo-element of the opening; none of it may stay behind the scene.
  expect(
    await page
      .locator(".hero")
      .evaluate((hero) => getComputedStyle(hero, "::after").backgroundImage)
  ).toBe("none")
  const scene = page.locator("svg.alpine-scene")
  await expect(scene).toHaveCount(1)
  await expect(scene).toHaveAttribute("data-scene", id)
  await expect(scene).toBeVisible()
  expect(
    await scene.evaluate((element) => ({
      hidden: element.closest('[aria-hidden="true"]') !== null,
      focusable: element.querySelectorAll("a, button, [tabindex]").length,
    }))
  ).toEqual({ hidden: true, focusable: 0 })
  const art = await scene.boundingBox()
  const title = await page.getByRole("heading", { level: 1 }).boundingBox()
  if (!art || !title) throw new Error("the scene and the title need a box")
  expect(
    art.x < title.x + title.width &&
      title.x < art.x + art.width &&
      art.y < title.y + title.height &&
      title.y < art.y + art.height,
    "the scene covers the title"
  ).toBe(false)
  if (id !== "contact") return

  // The Contact scene closes the page: below the channels, edge to edge and on the footer.
  const channels = await page.getByRole("main").getByRole("list").boundingBox()
  const footer = await page.getByRole("contentinfo").boundingBox()
  if (!channels || !footer) throw new Error("the channels and the footer need a box")
  const width = await page.evaluate(() => document.documentElement.clientWidth)
  expect(art.y).toBeGreaterThanOrEqual(channels.y + channels.height)
  expect(art.x).toBeLessThanOrEqual(0.5)
  expect(art.x + art.width).toBeGreaterThanOrEqual(width - 0.5)
  // The lowest strip of the drawing is only ground, trimmed below the line of the footer.
  const trimmed = await scene.evaluate((element) => {
    const [, bottom = "0"] =
      /inset\(\S+ \S+ ([\d.]+)%/.exec(getComputedStyle(element).clipPath) ?? []
    return Number(bottom) / 100
  })
  expect(Math.abs(art.y + art.height * (1 - trimmed) - footer.y)).toBeLessThanOrEqual(1.5)
}

const boxOf = async (part: Locator) => {
  const box = await part.boundingBox()
  if (!box) throw new Error("the element needs a box")
  return { ...box, right: box.x + box.width, bottom: box.y + box.height }
}

const expectApart = (boxes: Awaited<ReturnType<typeof boxOf>>[], where: string) =>
  boxes.forEach((box, index) => {
    for (const other of boxes.slice(index + 1)) {
      const apart =
        box.right <= other.x + 0.1 ||
        other.right <= box.x + 0.1 ||
        box.bottom <= other.y + 0.1 ||
        other.bottom <= box.y + 0.1
      expect(apart, `target ${index + 1} overlaps another: ${where}`).toBe(true)
    }
  })

const SHORT_MENU = {
  en: ["Home", "About", "Experience", "Projects", "Contact"],
  "pt-BR": ["Início", "Sobre", "Experiência", "Projetos", "Contato"],
} as const

/** The long titles of the fictional content always break the menu; these have the usual length. */
const shortenMenu = (page: Page, locale: Locale) =>
  page
    .getByRole("banner")
    .getByRole("navigation")
    .getByRole("link")
    .evaluateAll((links, titles) => {
      links.forEach((link, index) => {
        link.textContent = titles[index] ?? ""
      })
    }, SHORT_MENU[locale])

/** The language chip and the switch stay together at the right edge, above or beside the menu. */
const expectHeader = async (page: Page, locale: Locale, where: string) => {
  const { language, dark } = controls(page, locale)
  const banner = page.getByRole("banner")
  const rail = await boxOf(banner.getByRole("group", { name: UI[locale].chip, exact: true }))
  const track = await boxOf(dark.locator(".track"))
  const edge = await page.getByRole("main").evaluate((main) => {
    const { right } = main.getBoundingClientRect()
    return right - parseFloat(getComputedStyle(main).paddingRight)
  })
  expect(Math.abs(track.right - edge), `right edge: ${where}`).toBeLessThanOrEqual(1)
  expect(rail.right, `chip before the switch: ${where}`).toBeLessThan(track.x)
  expect(track.x - rail.right, `controls together: ${where}`).toBeLessThanOrEqual(24)
  expect(Math.abs(rail.height - track.height), `rail height: ${where}`).toBeLessThanOrEqual(1)
  expect(Math.abs(rail.y - track.y), `rail position: ${where}`).toBeLessThanOrEqual(1)

  const links = await banner.getByRole("navigation").getByRole("link").all()
  const targets = [language, dark, ...links]
  const boxes = await Promise.all(targets.map(boxOf))
  expectApart(boxes, where)
  const first = boxes[2]
  if (!first) throw new Error(`no menu: ${where}`)
  const left = await page.getByRole("main").evaluate((main) => {
    const { left: start } = main.getBoundingClientRect()
    return start + parseFloat(getComputedStyle(main).paddingLeft)
  })
  expect(Math.abs(first.x - left), `menu on the left: ${where}`).toBeLessThanOrEqual(1)
}

for (const { id, locale, route } of PAGES) {
  test(`shows the language chip, the theme controls and the scene on ${route} (CA-34)`, async ({
    page,
    showcase,
  }) => {
    const html = showcase.html(route)
    const head = html.slice(0, html.indexOf("</head>"))
    const script = head.indexOf("<script")
    expect(head.slice(script, script + "<script>".length)).toBe("<script>")
    expect(script).toBeLessThan(head.indexOf('rel="stylesheet"'))

    await page.goto(route)
    const ui = UI[locale]
    const { language, dark } = controls(page, locale)
    const banner = page.getByRole("banner")

    const chip = banner.getByRole("group", { name: ui.chip, exact: true })
    const current = chip.locator('[aria-current="true"]')
    expect(await chip.locator(":scope > *").allTextContents()).toEqual(["EN", "PT-BR"])
    await expect(current).toHaveText(ui.code)
    await expect(current).not.toHaveAttribute("href")
    await expect(language).toHaveCount(1)
    await expect(chip.locator("a[hreflang]")).toHaveCount(1)
    await expect(language).toHaveAttribute("href", routeOf(id, ui.other))
    await expect(language).toHaveAttribute("hreflang", ui.other)
    await expect(language).toHaveAttribute("lang", ui.other)
    await expect(language).toHaveAccessibleName(ui.link)
    await expect(language).toHaveCSS("text-decoration-line", "underline")
    // The current language is told apart from the link by more than its color.
    const weight = (element: Element) => Number(getComputedStyle(element).fontWeight)
    expect(await current.evaluate(weight)).toBeGreaterThan(await language.evaluate(weight))

    await expect(dark).toBeVisible()
    await expect(dark).not.toBeChecked()
    await expect(banner.locator("button, input, select")).toHaveCount(1)
    await expect(banner.getByText(SITE)).toHaveCount(0)
    await expect(page.getByRole("contentinfo")).toContainText(SITE)
    await expectHeader(page, locale, route)

    await expectScene(page, id)
    expect(
      await page.evaluate(() => {
        const ids = [...document.querySelectorAll("[id]")].map((element) => element.id)
        return ids.filter((value, index) => ids.indexOf(value) !== index)
      })
    ).toEqual([])
  })
}

for (const locale of LOCALES) {
  test(`walks the ${locale} header with Tab and Shift+Tab, language second (CA-02)`, async ({
    page,
  }) => {
    await page.goto(routeOf("home", locale))
    const stops = headerStops(page, locale)
    for (const stop of stops) {
      await page.keyboard.press("Tab")
      await expect(stop).toBeFocused()
    }
    for (const stop of stops.slice(0, -1).reverse()) {
      await page.keyboard.press("Shift+Tab")
      await expect(stop).toBeFocused()
    }
    await expect(page.locator('[tabindex]:not([tabindex="0"], [tabindex="-1"])')).toHaveCount(0)
  })
}

test("keeps a short menu and the controls on one line at 1280 px (CA-34)", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  for (const locale of LOCALES) {
    await page.goto(routeOf("home", locale))
    await shortenMenu(page, locale)
    await expectHeader(page, locale, `${locale} at 1280px`)
    const { language, dark } = controls(page, locale)
    const links = await page.getByRole("banner").getByRole("navigation").getByRole("link").all()
    const boxes = await Promise.all([language, dark, ...links].map(boxOf))
    const middles = boxes.map(({ y, height }) => y + height / 2)
    expect(Math.max(...middles) - Math.min(...middles), `one line: ${locale}`).toBeLessThan(2)
    const menuEnd = Math.max(...boxes.slice(2).map(({ right }) => right))
    const chip = page.getByRole("group", { name: UI[locale].chip, exact: true })
    expect(menuEnd, `menu before the controls: ${locale}`).toBeLessThan((await boxOf(chip)).x)
  }
})

/** Adds up every layout shift of the page, from its start. */
const watchShifts = (page: Page) =>
  page.addInitScript(() => {
    Object.assign(window, { layoutShifts: 0 })
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const total = Number(Reflect.get(window, "layoutShifts"))
        Object.assign(window, { layoutShifts: total + Number(Reflect.get(entry, "value")) })
      }
    }).observe({ type: "layout-shift", buffered: true })
  })

/** Lets the page paint again, so that a late change can still count. */
const layoutShifts = async (page: Page) => {
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 100)))
  )
  return page.evaluate(() => Number(Reflect.get(window, "layoutShifts")))
}

/** The fonts Chromium really used for the text of an element, and whether the page supplied them. */
const usedFonts = async (page: Page, selector: string) => {
  const session = await page.context().newCDPSession(page)
  try {
    await session.send("DOM.enable")
    await session.send("CSS.enable")
    const { root } = await session.send("DOM.getDocument")
    const { nodeId } = await session.send("DOM.querySelector", { nodeId: root.nodeId, selector })
    const { fonts } = await session.send("CSS.getPlatformFontsForNode", { nodeId })
    return fonts.map(({ familyName, isCustomFont }) => `${familyName}${isCustomFont ? "" : "*"}`)
  } finally {
    await session.detach()
  }
}

const isFont = (url: URL) => url.pathname.endsWith(".woff2")

/** The preloaded font. The Mono comes later, and the one of the previous page may still arrive. */
const isSans = (url: URL) => isFont(url) && url.pathname.startsWith("/fonts/geist-latin-")

/** Opens pages whose stylesheet waits for the preloaded font, so the first paint always finds it. */
const withGeist = async (page: Page, origin: string) => {
  let fontArrived = Promise.resolve()
  await page.route(
    (url) => isShowcaseSheet(url, origin),
    async (route) => {
      await fontArrived
      await route.fallback()
    }
  )
  return async (path: string) => {
    const response = page.waitForResponse((answer) => isSans(new URL(answer.url())))
    fontArrived = response.then(async (answer) => {
      await answer.finished()
    })
    await page.goto(path)
    return response
  }
}

test("paints with the Geist of its own origin, without moving the text (RF1)", async ({
  page,
  showcase,
}) => {
  test.setTimeout(90_000)
  await watchShifts(page)
  const open = await withGeist(page, showcase.origin)
  for (const { route } of PAGES) {
    const font = await open(route)
    expect(font.status(), route).toBe(200)
    expect(font.headers()["content-type"], route).toBe("font/woff2")
    const url = new URL(font.url())
    expect(url.origin, route).toBe(showcase.origin)
    expect(
      await page
        .locator('link[rel="preload"]')
        .evaluateAll((links) => links.map((link) => link.getAttribute("href"))),
      "only the Sans is preloaded"
    ).toEqual([url.pathname])
    for (const selector of ["h1", "header nav a", "footer .wrap"]) {
      const used = await usedFonts(page, selector)
      expect(used, `${selector} on ${route}`).toEqual([expect.stringMatching(/^Geist[^*]*$/)])
    }
    expect(await layoutShifts(page), route).toBe(0)
  }

  // The reading column has a fixed width, whatever the font. Tailwind scans this file, so naming the
  // class of the column here would add its rules to the Astro stylesheet.
  await page.setViewportSize({ width: 1280, height: 800 })
  for (const locale of LOCALES) {
    await open(routeOf("about", locale))
    const { width } = await boxOf(page.locator("main > div > p").first())
    expect(Math.abs(width - 648), `reading column in ${locale}`).toBeLessThanOrEqual(1)
  }
})

test("fits a short menu in Geist on one line at 375 px, on every page (RA5)", async ({
  page,
  showcase,
}) => {
  test.setTimeout(90_000)
  await page.setViewportSize({ width: 375, height: 667 })
  const open = await withGeist(page, showcase.origin)
  for (const { locale, route } of PAGES) {
    await open(route)
    await shortenMenu(page, locale)
    const menu = page.getByRole("banner").getByRole("navigation")
    const links = await Promise.all((await menu.getByRole("link").all()).map(boxOf))
    expect(new Set(links.map(({ y }) => Math.round(y))).size, route).toBe(1)
    // Room to spare, so that it does not fit only by rounding.
    const free = (await boxOf(menu)).right - Math.max(...links.map(({ right }) => right))
    expect(free, `free space on ${route}`).toBeGreaterThanOrEqual(2)
  }
})

test("keeps the text in place when the Geist arrives late (RF1)", async ({ page }) => {
  await watchShifts(page)
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(isFont, async (route) => {
    await held
    await route.fallback()
  })
  const title = page.getByRole("heading", { level: 1 })
  try {
    await page.goto("/", { waitUntil: "domcontentloaded" })
    await expect
      .poll(() =>
        page.evaluate(() => performance.getEntriesByName("first-contentful-paint").length)
      )
      .toBe(1)
    // A drawing can be the first paint: also wait until the text gives up on the font (100 ms).
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 200)))
    const before = await title.boundingBox()
    expect(await usedFonts(page, "h1")).toEqual([expect.stringMatching(/\*$/)])
    const arrived = page.waitForResponse((answer) => isSans(new URL(answer.url())))
    release()
    await (await arrived).finished()
    await page.evaluate(() => document.fonts.ready.then(() => undefined))
    expect(await usedFonts(page, "h1")).toEqual([expect.stringMatching(/\*$/)])
    expect(await layoutShifts(page)).toBe(0)
    expect(await title.boundingBox()).toEqual(before)
  } finally {
    release()
  }
})

test("runs each theme control once with Space and with Enter (CA-34)", async ({ page }) => {
  await page.addInitScript(() => {
    const writes: string[] = []
    Object.assign(window, { themeWrites: writes })
    const setItem = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (key === "theme") writes.push(value)
      setItem.call(this, key, value)
    }
    const removeItem = Storage.prototype.removeItem
    Storage.prototype.removeItem = function (key) {
      if (key === "theme") writes.push("removed")
      removeItem.call(this, key)
    }
  })
  const written: string[] = []
  /** Each action saves or removes the choice exactly once. */
  const expectWrite = async (value: string) => {
    written.push(value)
    expect(await page.evaluate((): unknown => Reflect.get(window, "themeWrites"))).toEqual(written)
  }
  await page.goto("/")
  const { dark } = controls(page, "en")

  // The system is light: dark is saved, and light goes back to the system.
  await dark.focus()
  for (const key of ["Space", "Enter"]) {
    await page.keyboard.press(key)
    await expect(dark).toBeChecked()
    await expect(dark).toBeFocused()
    await expectWrite("dark")
    await page.keyboard.press(key)
    await expect(dark).not.toBeChecked()
    await expect(dark).toBeFocused()
    await expectWrite("removed")
  }
  await expect(page.getByRole("menu")).toHaveCount(0)
})

test("fixes a theme, keeps it across pages and languages, and returns to Auto (CA-34)", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "light" })
  await page.goto("/")
  const { dark, language } = controls(page, "en")

  await expectTheme(page, "light", "auto")
  expect(await savedTheme(page)).toBeNull()
  await page.emulateMedia({ colorScheme: "dark" })
  await expectTheme(page, "dark", "auto")
  await expect(dark).toBeChecked()

  await dark.click()
  await expect(dark).not.toBeChecked()
  await expectTheme(page, "light", "fixed")
  expect(await savedTheme(page)).toBe("light")

  await page.emulateMedia({ colorScheme: "light" })
  await page.emulateMedia({ colorScheme: "dark" })
  await expectTheme(page, "light", "fixed")
  await page.reload()
  await expectTheme(page, "light", "fixed")
  await expect(dark).not.toBeChecked()

  await language.click()
  await expect(page).toHaveURL(/\/pt-br$/)
  const translated = controls(page, "pt-BR")
  await expect(translated.dark).not.toBeChecked()
  await page.getByRole("navigation").getByRole("link").nth(2).click()
  await expect(page).toHaveURL(/\/pt-br\/experiencia$/)
  await expectTheme(page, "light", "fixed")

  await translated.dark.click()
  await expect(translated.dark).toBeChecked()
  expect(await savedTheme(page)).toBeNull()
  await expectTheme(page, "dark", "auto")
  await page.emulateMedia({ colorScheme: "light" })
  await expect(translated.dark).not.toBeChecked()
  await expectTheme(page, "light", "auto")
})

for (const theme of THEMES) {
  test(`applies a saved ${theme} theme before the stylesheet arrives (CA-34)`, async ({
    outside,
    page,
    showcase,
  }) => {
    await preferTheme(page, theme)
    await page.emulateMedia({ colorScheme: theme === "dark" ? "light" : "dark" })
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let holding = 0
    await page.route(
      (url) => isShowcaseSheet(url, showcase.origin),
      async (route) => {
        holding++
        await held
        await route.fallback()
      }
    )
    try {
      // Without the stylesheet nothing is painted yet.
      await page.goto("/", { waitUntil: "commit" })
      await expect
        .poll(() =>
          page.evaluate(() => {
            const root = document.documentElement as HTMLElement | null
            return [root?.dataset["theme"], root?.style.colorScheme]
          })
        )
        .toEqual([theme, theme])
      await expect.poll(() => holding, "the stylesheet is held").toBe(1)

      // The same file in another origin is refused at once. Both names are this machine.
      const foreign = `${showcase.origin.replace("127.0.0.1", "localhost")}/showcase.css`
      await Promise.all([
        page.waitForEvent("requestfailed", {
          predicate: (request) => request.url() === foreign,
          timeout: 5_000,
        }),
        page.evaluate((href) => {
          const link = document.createElement("link")
          link.rel = "stylesheet"
          link.href = href
          document.head.append(link)
        }, foreign),
      ])
      expect(outside.splice(0)).toEqual([foreign])

      expect(holding, "only the local stylesheet is held").toBe(1)
      expect(
        await page
          .locator('link[href="/showcase.css"]')
          .evaluate((link) => link instanceof HTMLLinkElement && link.sheet === null),
        "the stylesheet is still missing"
      ).toBe(true)
    } finally {
      release()
    }
    await page.waitForLoadState()
    await expectTheme(page, theme, "fixed")
  })
}

test("starts in Auto when the saved theme is invalid", async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem("theme", "sepia"))
  await page.emulateMedia({ colorScheme: "dark" })
  await page.goto("/")
  const { dark } = controls(page, "en")
  await expect(dark).toBeChecked()
  await expectTheme(page, "dark", "auto")
})

test("applies a choice on the page when storage is blocked", async ({ page }) => {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get: () => {
        throw new DOMException("blocked", "SecurityError")
      },
    })
  })
  await page.goto("/")
  const { dark } = controls(page, "en")
  await expectTheme(page, "light", "auto")
  await dark.click()
  await expect(dark).toBeChecked()
  await expectTheme(page, "dark", "fixed")
  // What the page does when it comes back from the back/forward cache.
  await page.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))
  )
  await expect(dark).toBeChecked()
  await expectTheme(page, "dark", "fixed")
  await dark.click()
  await expect(dark).not.toBeChecked()
  await expectTheme(page, "light", "auto")
  expect(errors).toEqual([])
})

test.describe("without JavaScript", () => {
  test.use({ javaScriptEnabled: false })

  for (const locale of LOCALES) {
    test(`keeps the ${locale} language link, the art and the system theme (CA-02)`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: "dark" })
      await page.goto(routeOf("home", locale))
      const { language, dark } = controls(page, locale)
      await expectTheme(page, "dark", "auto")
      const night = await scenePaints(page)
      await expect(dark).toHaveCount(0)
      await expect(
        page.getByRole("banner").locator("select:visible, input:visible, button:visible")
      ).toHaveCount(0)
      await expectScene(page, "home")

      for (let stop = 0; stop < 2; stop++) await page.keyboard.press("Tab")
      await expect(language).toBeFocused()
      await page.emulateMedia({ colorScheme: "light" })
      await expectTheme(page, "light", "auto")
      expect(await scenePaints(page)).not.toBe(night)
      await page.keyboard.press("Enter")
      await expect(page).toHaveURL(new RegExp(`${routeOf("home", UI[locale].other)}$`))
    })

    test(`keeps the ${locale} language target clear of the menu at 320 px (CA-02)`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 320, height: 568 })
      await page.goto(routeOf("home", locale))
      const { language } = controls(page, locale)
      const menu = page.getByRole("banner").getByRole("navigation").getByRole("link")
      for (const titles of ["long", "short"]) {
        if (titles === "short") await shortenMenu(page, locale)
        const target = await boxOf(language)
        expect(target.width, titles).toBeGreaterThanOrEqual(TARGET)
        expect(target.height, titles).toBeGreaterThanOrEqual(TARGET)
        expectApart([target, ...(await Promise.all((await menu.all()).map(boxOf)))], titles)
      }
    })
  }
})

const SCENES = PAGES.filter(({ locale }) => locale === "en")

test("colors the scenes by the effective theme, chosen or from the system (RA7)", async ({
  page,
}) => {
  test.setTimeout(90_000)
  for (const { route } of SCENES) {
    await page.emulateMedia({ colorScheme: "light" })
    await page.goto(route)
    const { dark } = controls(page, "en")
    await expectTheme(page, "light", "auto")
    const day = await scenePaints(page)
    await page.emulateMedia({ colorScheme: "dark" })
    await expectTheme(page, "dark", "auto")
    const night = await scenePaints(page)
    expect(night, route).not.toBe(day)

    await dark.click()
    await expectTheme(page, "light", "fixed")
    expect(await scenePaints(page), route).toBe(day)
    await dark.click()
    await page.emulateMedia({ colorScheme: "light" })
    await dark.click()
    await expectTheme(page, "dark", "fixed")
    expect(await scenePaints(page), route).toBe(night)
    await dark.click()
  }
})

test("keeps every scene static, whatever the motion preference (RA7)", async ({ page }) => {
  for (const reducedMotion of ["no-preference", "reduce"] as const) {
    await page.emulateMedia({ reducedMotion })
    for (const { id, route } of SCENES) {
      await page.goto(route)
      await expectScene(page, id)
      const moving = await page.locator("svg.alpine-scene").evaluate(
        (scene) =>
          [scene, ...scene.querySelectorAll("*")].filter((element) => {
            const { animationName, transitionDuration } = getComputedStyle(element)
            return animationName !== "none" || parseFloat(transitionDuration) > 0
          }).length
      )
      expect(moving, `${route} with ${reducedMotion}`).toBe(0)
    }
  }
})

test("reflows at 320 px and at 200% zoom without losing the controls (RA5)", async ({ page }) => {
  test.setTimeout(90_000)
  // 640 px is what 1280 px becomes at 200% browser zoom.
  for (const viewport of [
    { width: 320, height: 640 },
    { width: 640, height: 400 },
  ]) {
    await page.setViewportSize(viewport)
    for (const { id, locale, route } of PAGES) {
      const where = `${route} at ${viewport.width}px`
      await page.goto(route)
      const { language, dark } = controls(page, locale)
      for (const control of [language, dark, page.getByRole("heading", { level: 1 })]) {
        await expect(control, where).toBeVisible()
        const box = await control.boundingBox()
        expect(box?.x, where).toBeGreaterThanOrEqual(0)
        expect((box?.x ?? 0) + (box?.width ?? 0), where).toBeLessThanOrEqual(viewport.width)
      }
      await expectHeader(page, locale, where)
      await expectScene(page, id)
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth
        ),
        where
      ).toBeLessThanOrEqual(0)
    }
  }
})

test("keeps the Contact channels readable and large enough in both themes (CA-34)", async ({
  page,
}) => {
  await page.goto(routeOf("contact", "en"))
  for (const theme of THEMES) {
    await page.emulateMedia({ colorScheme: theme })
    await expectTheme(page, theme, "auto")
    const title = page.getByRole("heading", { level: 1 })
    const question = page.getByRole("heading", { level: 2 })
    const size = (element: Element) => parseFloat(getComputedStyle(element).fontSize)
    expect(await question.evaluate(size)).toBeGreaterThan(1.5 * (await title.evaluate(size)))

    const channels = page.getByRole("main").getByRole("listitem").getByRole("link")
    await expect(channels).toHaveCount(2)
    await expect(channels.first()).toHaveAttribute("href", /\/profile\?/)
    for (const channel of await channels.all()) {
      const box = await channel.boundingBox()
      expect(box?.height).toBeGreaterThanOrEqual(TARGET)
      for (const hovered of [false, true]) {
        if (hovered) await channel.hover()
        for (const text of [channel.locator("strong"), channel.locator("small")]) {
          await expect.poll(() => contrastRatio(text)).toBeGreaterThanOrEqual(4.5)
        }
      }
      await channel.focus()
      const indicators = await focusIndicatorContrasts(channel)
      expect(
        indicators.filter(({ width, againstAncestor }) => width >= 2 && againstAncestor >= 3)
      ).not.toEqual([])
    }
  }
})

for (const theme of THEMES) {
  test(`has no detectable WCAG A/AA violations in the ${theme} theme (CA-34)`, async ({ page }) => {
    test.setTimeout(90_000)
    await preferTheme(page, theme)
    for (const { route } of PAGES) {
      await page.goto(route)
      const { violations } = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
        .analyze()
      expect(
        violations.map(
          ({ id, nodes }) => `${id}: ${nodes.map(({ target }) => target).join(" | ")}`
        ),
        route
      ).toEqual([])
    }
  })

  test(`keeps contrast, focus and target sizes in the ${theme} theme (CA-34)`, async ({ page }) => {
    await preferTheme(page, theme)
    await page.goto("/")
    await expectTheme(page, theme, "fixed")
    const { language, dark } = controls(page, "en")
    for (const text of [
      page.getByRole("heading", { level: 1 }),
      page.getByRole("banner").locator('[aria-current="true"]'),
      language,
      page.getByRole("navigation").getByRole("link").first(),
      page.getByRole("contentinfo"),
    ]) {
      expect(await contrastRatio(text)).toBeGreaterThanOrEqual(4.5)
    }

    // The switch shows its state by the side of the thumb, and both stand out without text.
    const track = await dark.locator(".track").boundingBox()
    const thumb = await dark.locator(".thumb").boundingBox()
    if (!track || !thumb) throw new Error("the switch needs a track and a thumb")
    expect(thumb.x + thumb.width / 2 > track.x + track.width / 2).toBe(theme === "dark")
    const paints = await dark.evaluate((element) => {
      const style = (selector: string) => {
        const part = element.querySelector(selector)
        if (!part) throw new Error(`the switch has no ${selector}`)
        return getComputedStyle(part)
      }
      return {
        page: getComputedStyle(document.documentElement).backgroundColor,
        track: style(".track").backgroundColor,
        thumb: style(".thumb").backgroundColor,
        icon: style(".thumb").color,
      }
    })
    expect(await ratio(page, paints.track, paints.page)).toBeGreaterThanOrEqual(3)
    expect(await ratio(page, paints.thumb, paints.track)).toBeGreaterThanOrEqual(3)
    expect(await ratio(page, paints.icon, paints.thumb)).toBeGreaterThanOrEqual(3)

    for (const [index, stop] of headerStops(page, "en").entries()) {
      await page.keyboard.press("Tab")
      await expect(stop).toBeFocused()
      // The outline is drawn outside the control, so it is measured against what surrounds it.
      const indicators = await focusIndicatorContrasts(stop)
      expect(
        indicators.filter(({ width, againstAncestor }) => width >= 2 && againstAncestor >= 3),
        `stop ${index + 1}: ${JSON.stringify(indicators)}`
      ).not.toEqual([])
      const placed = await stop.evaluate((element) => {
        const box = element.getBoundingClientRect()
        const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
        return {
          offset: parseFloat(getComputedStyle(element).outlineOffset),
          uncovered: top !== null && element.contains(top),
        }
      })
      expect(placed.offset, `stop ${index + 1}`).toBeGreaterThanOrEqual(0)
      expect(placed.uncovered, `stop ${index + 1} is covered`).toBe(true)
      // The language and the switch follow the 44 px of the design; the others, the WCAG minimum.
      const minimum = index === 1 || index === 2 ? TARGET : 24
      const box = await stop.boundingBox()
      expect(box?.width, `stop ${index + 1}`).toBeGreaterThanOrEqual(minimum)
      expect(box?.height, `stop ${index + 1}`).toBeGreaterThanOrEqual(minimum)
    }
  })
}
