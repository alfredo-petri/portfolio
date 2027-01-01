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
    auto: "Auto: use system theme",
  },
  "pt-BR": {
    chip: "Idioma",
    code: "PT-BR",
    other: "en",
    link: "EN: English",
    dark: "Modo escuro",
    auto: "Auto: usar o tema do sistema",
  },
} as const

/** The waypoints of the scenes by day and by night. */
const MARK = { light: "rgb(0, 131, 169)", dark: "rgb(71, 235, 255)" } as const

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
  auto: page.getByRole("button", { name: UI[locale].auto, exact: true }),
})

/** The header in its natural focus order: skip, Home, language, switch, Auto and the menu. */
const headerStops = (page: Page, locale: Locale): Locator[] => {
  const { language, dark, auto } = controls(page, locale)
  const banner = page.getByRole("banner")
  const menu = banner.getByRole("navigation").getByRole("link")
  return [
    page.locator('a[href="#main"]'),
    banner.getByRole("link", { name: SITE, exact: true }),
    language,
    dark,
    auto,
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

const markers = (page: Page) => page.locator("svg.alpine-scene .alpine-marker")

const markerPaints = (page: Page) =>
  markers(page).evaluateAll((elements) =>
    elements.map((marker) => {
      const shapes = "circle, ellipse, path, polygon, rect"
      return [marker, ...marker.querySelectorAll(shapes)]
        .filter((element) => element.matches(shapes))
        .flatMap((shape) => [getComputedStyle(shape).fill, getComputedStyle(shape).stroke])
        .filter((paint) => paint !== "none")
    })
  )

/** Every waypoint has the color of the theme, at 3:1 against another paint of its own. */
const expectMarks = async (page: Page, theme: Theme) => {
  await expect
    .poll(async () => {
      const paints = await markerPaints(page)
      return paints.length > 0 && paints.every((own) => own.includes(MARK[theme]))
    }, `waypoints in the ${theme} theme`)
    .toBe(true)
  for (const own of await markerPaints(page)) {
    const ratios = await Promise.all(own.map((paint) => ratio(page, MARK[theme], paint)))
    expect(Math.max(...ratios)).toBeGreaterThanOrEqual(3)
  }
}

const expectScene = async (page: Page, id: string) => {
  // The previous art was a pseudo-element of the opening; none of it may stay behind the scene.
  expect(
    await page
      .locator(".hero")
      .evaluate((hero) => getComputedStyle(hero, "::after").backgroundImage)
  ).toBe("none")
  const scene = page.locator("svg.alpine-scene")
  if (id === "about") {
    await expect(scene).toHaveCount(0)
    return
  }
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
    const { language, dark, auto } = controls(page, locale)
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
    await expect(auto).toBeVisible()
    await expect(auto).toHaveAttribute("aria-pressed", "true")
    await expect(banner.locator("select")).toHaveCount(0)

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
  test(`walks the ${locale} header with Tab and Shift+Tab, language third (CA-02)`, async ({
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

test("runs each theme control once with Space and with Enter (CA-34)", async ({ page }) => {
  await page.addInitScript(() => {
    const writes: string[] = []
    Object.assign(window, { themeWrites: writes })
    const setItem = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (key === "theme") writes.push(value)
      setItem.call(this, key, value)
    }
  })
  const written: string[] = []
  /** Each action adds exactly one write of the preference. */
  const expectWrite = async (value: string) => {
    written.push(value)
    expect(await page.evaluate((): unknown => Reflect.get(window, "themeWrites"))).toEqual(written)
  }
  await page.goto("/")
  const { dark, auto } = controls(page, "en")

  await dark.focus()
  await page.keyboard.press("Space")
  await expect(dark).toBeChecked()
  await expect(dark).toBeFocused()
  await expectWrite("dark")
  await page.keyboard.press("Enter")
  await expect(dark).not.toBeChecked()
  await expect(dark).toBeFocused()
  await expectWrite("light")

  for (const key of ["Enter", "Space"]) {
    // The system is light: the first click leaves the fixed light or Auto for dark.
    await dark.click()
    await expect(auto).toHaveAttribute("aria-pressed", "false")
    await expectWrite("dark")
    await auto.focus()
    // The second press finds Auto already on and keeps it.
    for (let press = 0; press < 2; press++) {
      await page.keyboard.press(key)
      await expect(auto).toHaveAttribute("aria-pressed", "true")
      await expect(auto).toBeFocused()
      await expectWrite("system")
    }
  }
  await expect(page.getByRole("menu")).toHaveCount(0)
})

test("fixes a theme, keeps it across pages and languages, and returns to Auto (CA-34)", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "light" })
  await page.goto("/")
  const { dark, auto, language } = controls(page, "en")
  // The check mark shows Auto without relying on color.
  const check = auto.locator(".check")

  await expectTheme(page, "light", "auto")
  await expect(check).toBeVisible()
  await page.emulateMedia({ colorScheme: "dark" })
  await expectTheme(page, "dark", "auto")
  await expect(dark).toBeChecked()
  await expect(auto).toHaveAttribute("aria-pressed", "true")

  await dark.click()
  await expect(dark).not.toBeChecked()
  await expect(auto).toHaveAttribute("aria-pressed", "false")
  await expect(check).toBeHidden()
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

  await translated.auto.click()
  await expect(translated.auto).toHaveAttribute("aria-pressed", "true")
  expect(await savedTheme(page)).toBe("system")
  await expect(translated.dark).toBeChecked()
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
  const { dark, auto } = controls(page, "en")
  await expect(auto).toHaveAttribute("aria-pressed", "true")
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
  const { dark, auto } = controls(page, "en")
  await expect(auto).toHaveAttribute("aria-pressed", "true")
  await dark.click()
  await expect(dark).toBeChecked()
  await expectTheme(page, "dark", "fixed")
  await auto.click()
  await expect(auto).toHaveAttribute("aria-pressed", "true")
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
      const { language, dark, auto } = controls(page, locale)
      await expectTheme(page, "dark", "auto")
      await expectMarks(page, "dark")
      await expect(dark).toHaveCount(0)
      await expect(auto).toHaveCount(0)
      await expect(
        page.getByRole("banner").locator("select:visible, input:visible, button:visible")
      ).toHaveCount(0)
      await expectScene(page, "home")

      for (let stop = 0; stop < 3; stop++) await page.keyboard.press("Tab")
      await expect(language).toBeFocused()
      await page.emulateMedia({ colorScheme: "light" })
      await expectTheme(page, "light", "auto")
      await expectMarks(page, "light")
      await page.keyboard.press("Enter")
      await expect(page).toHaveURL(new RegExp(`${routeOf("home", UI[locale].other)}$`))
    })
  }
})

const SCENE_PAGES = PAGES.filter(({ id, locale }) => locale === "en" && id !== "about")

test("colors the waypoints by the effective theme, in Auto and fixed (RA7)", async ({ page }) => {
  test.setTimeout(90_000)
  for (const { route } of SCENE_PAGES) {
    await page.emulateMedia({ colorScheme: "light" })
    await page.goto(route)
    const { dark, auto } = controls(page, "en")
    await expectMarks(page, "light")
    await page.emulateMedia({ colorScheme: "dark" })
    await expectMarks(page, "dark")
    await dark.click()
    await expectTheme(page, "light", "fixed")
    await expectMarks(page, "light")
    await page.emulateMedia({ colorScheme: "light" })
    await dark.click()
    await expectTheme(page, "dark", "fixed")
    await expectMarks(page, "dark")
    await auto.click()
  }
})

/** Counts the animations that start inside the scene. */
const countSceneStarts = (page: Page) =>
  page.addInitScript(() => {
    Object.assign(window, { sceneStarts: 0 })
    document.addEventListener("animationstart", ({ target }) => {
      if (!(target instanceof Element) || !target.closest("svg.alpine-scene")) return
      Object.assign(window, { sceneStarts: Number(Reflect.get(window, "sceneStarts")) + 1 })
    })
  })

const sceneStarts = (page: Page) => page.evaluate(() => Number(Reflect.get(window, "sceneStarts")))

/** The animations the styles declare in the scene, which does not depend on when it is read. */
const sceneMotion = (page: Page) =>
  page.locator("svg.alpine-scene").evaluate((scene) =>
    [scene, ...scene.querySelectorAll("*")].flatMap((element) => {
      const style = getComputedStyle(element)
      if (style.animationName === "none") return []
      return [
        {
          marker: element.matches(".alpine-marker"),
          end: parseFloat(style.animationDelay) + parseFloat(style.animationDuration),
          iterations: style.animationIterationCount,
        },
      ]
    })
  )

const markerOpacities = (page: Page) =>
  markers(page).evaluateAll((elements) => elements.map((e) => getComputedStyle(e).opacity))

/** Lets the next frames deliver the animation events. */
const nextFrames = (page: Page) =>
  page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  )

/** Toggles every theme control and system preference. */
const changeThemes = async (page: Page) => {
  const { dark, auto } = controls(page, "en")
  await dark.click()
  await dark.click()
  await page.emulateMedia({ colorScheme: "dark" })
  await auto.click()
  await page.emulateMedia({ colorScheme: "light" })
  await nextFrames(page)
}

test("highlights the Home waypoints once, within 1.5 s (RA7)", async ({ page }) => {
  await countSceneStarts(page)
  await page.goto("/")
  await expect(markers(page).first()).toBeAttached()
  const count = await markers(page).count()
  const motion = await sceneMotion(page)
  expect(motion.map(({ marker, iterations }) => [marker, iterations])).toEqual(
    Array.from({ length: count }, () => [true, "1"])
  )
  expect(Math.max(...motion.map(({ end }) => end))).toBeLessThanOrEqual(1.5)

  await expect.poll(() => sceneStarts(page)).toBe(count)
  await page.waitForFunction(() =>
    document.getAnimations().every((animation) => animation.playState === "finished")
  )
  await changeThemes(page)
  expect(await sceneStarts(page), "the highlight starts again").toBe(count)

  const scene = page.locator("svg.alpine-scene")
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
  await expect(scene).not.toBeInViewport()
  await nextFrames(page)
  await page.evaluate(() => window.scrollTo(0, 0))
  await expect(scene).toBeInViewport()
  await nextFrames(page)
  expect(await sceneStarts(page), "the highlight starts again on scroll").toBe(count)
})

test("keeps the scenes of the other pages static (RA7)", async ({ page }) => {
  await countSceneStarts(page)
  for (const { route } of SCENE_PAGES.filter(({ id }) => id !== "home")) {
    await page.goto(route)
    await expect(markers(page).first()).toBeAttached()
    expect(await sceneMotion(page), route).toEqual([])
    await changeThemes(page)
    expect(await sceneStarts(page), route).toBe(0)
  }
})

test("shows the final scene at once with reduced motion (RA7)", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  await countSceneStarts(page)
  for (const { id, route } of SCENE_PAGES) {
    await page.goto(route)
    await expectScene(page, id)
    expect(await sceneMotion(page), route).toEqual([])
    const opacities = await markerOpacities(page)
    expect(opacities, route).not.toEqual([])
    expect(
      opacities.filter((opacity) => opacity !== "1"),
      route
    ).toEqual([])
    expect(await sceneStarts(page), route).toBe(0)
  }
})

test("shows the final Home scene when animations are disabled (RA7)", async ({ page }) => {
  await page.goto("/")
  await page.addStyleTag({ content: "*, *::before, *::after { animation: none !important }" })
  expect(await sceneMotion(page)).toEqual([])
  const opacities = await markerOpacities(page)
  expect(opacities).not.toEqual([])
  expect(opacities.filter((opacity) => opacity !== "1")).toEqual([])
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
      const { language, dark, auto } = controls(page, locale)
      for (const control of [language, dark, auto, page.getByRole("heading", { level: 1 })]) {
        await expect(control, where).toBeVisible()
        const box = await control.boundingBox()
        expect(box?.x, where).toBeGreaterThanOrEqual(0)
        expect((box?.x ?? 0) + (box?.width ?? 0), where).toBeLessThanOrEqual(viewport.width)
      }
      if (id !== "about") {
        await expect(markers(page).first(), where).toBeVisible()
        for (const marker of await markers(page).all()) {
          const box = await marker.boundingBox()
          expect(box?.x, where).toBeGreaterThanOrEqual(0)
          expect((box?.x ?? 0) + (box?.width ?? 0), where).toBeLessThanOrEqual(viewport.width)
        }
      }
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth
        ),
        where
      ).toBeLessThanOrEqual(0)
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
    const { language, dark, auto } = controls(page, "en")
    for (const text of [
      page.getByRole("heading", { level: 1 }),
      page.getByRole("banner").locator('[aria-current="true"]'),
      language,
      auto,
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
      // Language, switch and Auto follow the 44 px of the design; the others, the WCAG minimum.
      const minimum = index >= 2 && index <= 4 ? 44 : 24
      const box = await stop.boundingBox()
      expect(box?.width, `stop ${index + 1}`).toBeGreaterThanOrEqual(minimum)
      expect(box?.height, `stop ${index + 1}`).toBeGreaterThanOrEqual(minimum)
    }
  })
}
