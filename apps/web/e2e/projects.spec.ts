import AxeBuilder from "@axe-core/playwright"
import type {
  BrowserContext,
  BrowserContextOptions,
  Locator,
  Page,
  Request,
  Route,
} from "@playwright/test"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { copyApp } from "../src/test/app-copy.ts"
import { projectItem } from "../src/test/content.ts"
import { contrastRatio, focusIndicatorContrasts } from "./contrast"
import { type FocusStop, languageStop, preferTheme, type Theme, walkFocus } from "./fixtures"
import { expect, test } from "./playwright-test"
import {
  BUILD_HOOK_TIMEOUT_MS,
  buildNodeWeb,
  installOriginProxy,
  ORIGIN,
  requestSocket,
  startTogether,
  startWebProcess,
  tempSocket,
} from "./rum-harness"

// Every project here is invented and lives in a disposable copy of the web, as in
// uneven-menus.spec.ts: neither the release image nor the content of the site is read by a test.
// Assertions compare numbers and booleans, so that a failure does not repeat what a page said.
// Tailwind reads this file too: a whole word of one of its classes would change the site's CSS.
const NO_WORKERS = ["blo", "ck"].join("") as NonNullable<BrowserContextOptions["serviceWorkers"]>

test.describe.configure({ mode: "default" })
test.use({ serviceWorkers: NO_WORKERS, trace: "off", screenshot: "off", video: "off" })

// Generic interface texts, apart from the content and read neither from the page nor from the
// catalogs of the web, which are expected to say exactly this.
const TEXTS = {
  en: {
    page: "Projects",
    switchTo: "Português",
    types: { web: "Web", mobile: "Mobile", api: "API", library: "Library", other: "Other" },
    featured: "Featured",
    stack: "Technologies",
    live: "Open project",
    github: "Source code",
    filter: "Technology",
    allTechnologies: "All technologies",
    count: "Projects shown: {shown} of {total}",
    noResults: "No project uses this technology.",
    clear: "Show all projects",
    onlyInOther: "Projects only in Portuguese: {count}.",
    seeOther: "See the Portuguese list",
  },
  "pt-BR": {
    page: "Projetos",
    switchTo: "English",
    types: { web: "Web", mobile: "Mobile", api: "API", library: "Biblioteca", other: "Outro" },
    featured: "Destaque",
    stack: "Tecnologias",
    live: "Abrir projeto",
    github: "Código-fonte",
    filter: "Tecnologia",
    allTechnologies: "Todas as tecnologias",
    count: "Projetos exibidos: {shown} de {total}",
    noResults: "Nenhum projeto usa esta tecnologia.",
    clear: "Mostrar todos os projetos",
    onlyInOther: "Projetos somente em inglês: {count}.",
    seeOther: "Ver a lista em inglês",
  },
}
type Lang = keyof typeof TEXTS

const fill = (label: string, values: Record<string, number>) =>
  Object.entries(values).reduce(
    (text, [name, value]) => text.replace(`{${name}}`, String(value)),
    label
  )

const DB = "Fictional DB"
const UI = "Fictional UI"
const CPP = "Fictional C++"
const ENCODED = "Fictional R&D #1"
const EN_ONLY = "Fictional EN"
const PT_ONLY = "Fictional PT"
const UNKNOWN = "Fictional unknown"
const LONG = "W".repeat(80)
const DELTA = `Fictional Delta ${LONG}`
const DELTA_PT = `Delta Fictício ${LONG}`

const versionEn = (slug: string, title: string) => ({
  slug,
  title,
  description: `${title}: invented text of a fictional project.`,
})
const versionPt = (slug: string, title: string) => ({
  slug,
  title,
  description: `${title}: texto inventado de um projeto fictício.`,
})
const both = (slug: string, en: string, pt: string) => ({
  en: versionEn(slug, en),
  "pt-BR": versionPt(`ficticio-${slug}`, pt),
})
const LIVE = "https://example.org/fictional-beta"
const CODE = "https://example.com/fictional-beta"
const GAMMA = "https://example.com/fictional-gamma"
/** The ID of the project that links of other pages lead to here, the same in both languages. */
const LINKED = "fictional-delta"

type Item = {
  id: string
  stack: string[]
  type?: keyof (typeof TEXTS)["en"]["types"]
  featured?: boolean
  links?: { live?: string; github?: string }
  text: Record<Lang, ReturnType<typeof versionEn> | null>
}

const PORTUGUESE_CONTENT: Item[] = [
  {
    id: "fictional-zeta",
    stack: [PT_ONLY],
    text: { en: null, "pt-BR": versionPt("zeta-ficticio", "Zeta Fictício") },
  },
  {
    id: "fictional-eta",
    stack: [PT_ONLY, DB],
    type: "other",
    text: { en: null, "pt-BR": versionPt("eta-ficticio", "Eta Fictício") },
  },
]

const CONTENT: Item[] = [
  {
    id: "fictional-alpha",
    stack: [DB, CPP],
    text: both("alpha", "Fictional Alpha", "Alfa Fictício"),
  },
  {
    id: "fictional-beta",
    stack: [UI],
    type: "mobile",
    featured: true,
    links: { live: LIVE, github: CODE },
    text: both("beta", "Fictional Beta", "Beta Fictício"),
  },
  {
    id: "fictional-gamma",
    stack: [DB, UI],
    type: "api",
    links: { github: GAMMA },
    text: both("gamma", "Fictional Gamma", "Gama Fictício"),
  },
  {
    id: "fictional-delta",
    stack: [ENCODED, LONG],
    type: "library",
    links: { live: "https://example.org/fictional-delta" },
    text: both("delta", DELTA, DELTA_PT),
  },
  {
    id: "fictional-epsilon",
    stack: [EN_ONLY],
    type: "other",
    text: { en: versionEn("epsilon", "Fictional Epsilon"), "pt-BR": null },
  },
  ...PORTUGUESE_CONTENT,
]

const PORTUGUESE_ONLY = PORTUGUESE_CONTENT.map((item) => projectItem(item))
const PROJECTS = CONTENT.map((item) => projectItem(item))

/** What each card of one language has to read, from top to bottom. */
const cardsOf = (lang: Lang) => {
  const texts = TEXTS[lang]
  return CONTENT.flatMap(({ text, type = "web", featured, stack, links = {} }) => {
    const localized = text[lang]
    if (!localized) return []
    return [
      [
        texts.types[type],
        ...(featured ? [texts.featured] : []),
        localized.title,
        localized.description,
        ...stack,
        ...(links.live ? [texts.live] : []),
        ...(links.github ? [texts.github] : []),
      ].join(" "),
    ]
  })
}

/** Every link of one language: the fixtures have no label of their own, so the kind gives it. */
const linksOf = (lang: Lang) =>
  CONTENT.flatMap(({ text, links = {} }) => {
    const title = text[lang]?.title
    if (!title) return []
    return (["live", "github"] as const).flatMap((kind) => {
      const href = links[kind]
      const label = TEXTS[lang][kind]
      return href ? [{ href, label, name: `${label} ${title}` }] : []
    })
  })
const linkedCards = (lang: Lang) => CONTENT.filter(({ text, links }) => text[lang] && links).length

// The cards of each list, by their place in the order of the file.
const ALL_EN = [0, 1, 2, 3, 4]
const ALL_PT = [0, 1, 2, 3, 4, 5]

const LISTS = [
  {
    path: "/projects",
    home: "/",
    lang: "en" as Lang,
    other: "/pt-br/projetos",
    otherLang: "pt-BR",
    exclusiveToOther: 2,
    titles: ["Fictional Alpha", "Fictional Beta", "Fictional Gamma", DELTA, "Fictional Epsilon"],
    all: ALL_EN,
    withDatabase: [0, 2],
    technologies: [CPP, DB, EN_ONLY, ENCODED, UI, LONG],
    elsewhere: PT_ONLY,
  },
  {
    path: "/pt-br/projetos",
    home: "/pt-br",
    lang: "pt-BR" as Lang,
    other: "/projects",
    otherLang: "en",
    exclusiveToOther: 1,
    titles: [
      "Alfa Fictício",
      "Beta Fictício",
      "Gama Fictício",
      DELTA_PT,
      "Zeta Fictício",
      "Eta Fictício",
    ],
    all: ALL_PT,
    withDatabase: [0, 2, 5],
    technologies: [CPP, DB, PT_ONLY, ENCODED, UI, LONG],
    elsewhere: EN_ONLY,
  },
]

const ALTERNATES = [
  `en ${ORIGIN}/projects`,
  `pt-BR ${ORIGIN}/pt-br/projetos`,
  `x-default ${ORIGIN}/projects`,
]

/** What the browser has to be loading when it asks for a file of the build. */
const ASSET_TYPES: Record<string, string[]> = {
  css: ["stylesheet"],
  ico: ["image", "other"],
  js: ["script"],
  woff2: ["font"],
}

/** Keeps a page out of the index, also after a crawler's name. `max-image-preview:none` does not. */
const BLOCKING = "(^|,)\\s*((?!max-)[\\w-]+\\s*:\\s*)?(noindex|none)\\s*(,|$)"

/** A raw error can quote an address, a page or the output of a build, so it is never passed on. */
const withoutDetail = <T>(action: Promise<T>, failure: string) =>
  action.catch(() => {
    throw new Error(failure)
  })

/** What a request can carry of an address: the fragment stays in the browser. */
const withoutFragment = (address: string) => {
  const url = new URL(address, ORIGIN)
  url.hash = ""
  return url.href
}

/** The one document that the test is about to ask for in each page. Any other is refused. */
const announced = new WeakMap<Page, string>()
const expectNavigation = (page: Page, address: string) =>
  announced.set(page, withoutFragment(address))

/** A GET for the top of a page that the test drives, at the very address that it announced. */
const isExpected = (request: Request) => {
  if (request.method() !== "GET" || !request.isNavigationRequest()) return false
  try {
    const frame = request.frame()
    const page = frame.page()
    const expected =
      frame === page.mainFrame() && announced.get(page) === withoutFragment(request.url())
    if (expected) announced.delete(page)
    return expected
  } catch {
    // The first request of a popup or of a new frame may have no frame yet: refused.
    return false
  }
}

const startProjectsSite = (projects: Record<string, unknown>[]) =>
  startTogether(async (defer) => {
    // The build goes below the copy, so it leaves with it.
    const root = mkdtempSync(join(tmpdir(), "web-projects-"))
    defer(() => rmSync(root, { recursive: true, force: true }))
    const { socket, cleanup } = tempSocket("web-projects-socket-")
    defer(cleanup)
    const app = copyApp(join(root, "copy"), { projects })
    // The RUM is measured elsewhere: without it, this copy has no request of its own to make.
    const build = await buildNodeWeb(app, { rum: false })
    /** The exact addresses of the files that the build wrote for the browser, pages apart. */
    const assets = new Set(
      readdirSync(build.clientDir, { recursive: true, encoding: "utf8" })
        .filter((file) => /\.(?:css|ico|js|woff2)$/.test(file))
        .map((file) => `${ORIGIN}/${file}`)
    )
    const web = await startWebProcess({ mode: "production", socket, build })
    defer(web.stop)
    return { socket, assets }
  })

const serveProjects = (projects: Record<string, unknown>[]) => {
  let site: Awaited<ReturnType<typeof startProjectsSite>> | undefined
  let strays = 0

  const socket = () => {
    if (!site) throw new Error("the web of the projects did not start")
    return site.socket
  }
  // A script of the build asked for by `fetch` is no asset: the way it is asked for counts too.
  const isAsset = (request: Request) =>
    request.method() === "GET" &&
    Boolean(site?.assets.has(request.url())) &&
    Boolean(ASSET_TYPES[request.url().split(".").pop() ?? ""]?.includes(request.resourceType()))
  const sealContext = async (context: BrowserContext) => {
    // The routes run from the last one: this only sees what the simulated origin does not answer.
    await context.route("**/*", (route) => route.abort())
    await context.routeWebSocket(/./, (opened) => {
      strays += 1
      return opened.close()
    })
    await installOriginProxy(context, { webSocket: socket(), posts: [] })
    // Registered last, so it answers first: only an asset or the announced page gets as far as the
    // socket. No `fetch` of a script or of a health check does, from the first load on.
    await context.route("**/*", (route) => {
      const request = route.request()
      if (isAsset(request) || isExpected(request)) return route.fallback()
      strays += 1
      return route.abort()
    })
    // A frame with no request of its own is one document too many as well.
    const countFrames = (page: Page) =>
      page.on("frameattached", () => {
        strays += 1
      })
    context.pages().forEach(countFrames)
    context.on("page", countFrames)
    // Also what never reaches a route, whether or not it gets an answer.
    context.on("request", (request) => {
      if (request.resourceType() !== "document" && !isAsset(request)) strays += 1
    })
  }
  /** While the page filters it may ask for an asset and nothing else, no page either (RP2, RX6). */
  const refuseRequests = async (page: Page) => {
    let refused = 0
    const refuse = (route: Route) => {
      if (isAsset(route.request())) return route.fallback()
      refused += 1
      return route.abort()
    }
    await page.route("**/*", refuse)
    /** Lets the server be reached again, and tells how often it was asked in the meantime. */
    return async () => {
      await page.unroute("**/*", refuse)
      return refused
    }
  }
  const receive = (path: string) =>
    withoutDetail(requestSocket(socket(), path), "the web did not answer")

  test.beforeAll(async () => {
    test.setTimeout(BUILD_HOOK_TIMEOUT_MS)
    site = await withoutDetail(
      startProjectsSite(projects),
      "the web of the projects was not built, did not start or was not undone"
    )
  })

  test.afterAll(async () => {
    if (site) await withoutDetail(site.close(), "the web of the projects was not undone")
  })

  test.beforeEach(async ({ context }) => {
    strays = 0
    await sealContext(context)
  })

  test.afterEach(() => {
    expect(strays, "unexpected documents, requests or frames").toBe(0)
  })

  return { sealContext, receive, refuseRequests }
}

const open = async (page: Page, address: string) => {
  expectNavigation(page, address)
  const response = await withoutDetail(
    page.goto(new URL(address, ORIGIN).href),
    "the page did not open"
  )
  expect(response?.status(), address.split("?")[0]).toBe(200)
}

const at = (path: string, technology: string) =>
  `${path}?${new URLSearchParams({ tech: technology })}`

/** The list and the texts come from the address, never from what the page says it is. */
const listOf = (page: Page) => {
  const { pathname } = new URL(page.url())
  const list = LISTS.find(({ path }) => path === pathname)
  if (!list) throw new Error("the page is not a list of projects")
  return list
}
const textsOf = (page: Page) => TEXTS[listOf(page).lang]

const showcase = (page: Page) => page.locator("[data-project-showcase]")
const dropdown = (page: Page) => showcase(page).locator("select")
const clear = (page: Page) =>
  showcase(page).getByRole("button", { name: textsOf(page).clear, exact: true })
const region = (page: Page) => showcase(page).locator("[data-project-count]")
const link = (page: Page, href: string) => showcase(page).locator(`a[href="${href}"]`)
const art = (page: Page) => page.locator('[data-project-showcase] > [aria-hidden="true"]:has(svg)')
const technologyOf = (page: Page) => new URL(page.url()).searchParams.get("tech")

/** The filter is out of reach until its script runs. */
const ready = (page: Page) =>
  expect(
    showcase(page).getByRole("combobox", { name: textsOf(page).filter, exact: true })
  ).toHaveCount(1)

const expectVisible = (target: Locator, name: string) =>
  expect.poll(() => target.isVisible(), name).toBe(true)

const isFocused = (target: Locator) =>
  target.evaluateAll(([element]) => element !== undefined && element === document.activeElement)

const expectFocused = (target: Locator, name: string) =>
  expect.poll(() => isFocused(target), name).toBe(true)

const hasAttribute = (target: Locator, name: string, value: string | null) =>
  target.evaluateAll(
    (elements, expected) =>
      elements.length === 1 && elements[0]?.getAttribute(expected.name) === expected.value,
    { name, value }
  )

const hasValue = (page: Page, value: string) =>
  dropdown(page).evaluateAll(
    ([select], expected) => (select as HTMLSelectElement | undefined)?.value === expected,
    value
  )

const choose = (page: Page, value: string) =>
  withoutDetail(
    dropdown(page).selectOption({ value }, { timeout: 5_000 }),
    "the technology could not be chosen"
  )

const click = (target: Locator) =>
  withoutDetail(target.click({ timeout: 5_000 }), "the control could not be clicked")

const expectPath = (page: Page, path: string) =>
  expect
    .poll(() => {
      const { pathname, search } = new URL(page.url())
      return pathname === path && search === ""
    }, path)
    .toBe(true)

/** Places of the cards on screen. One that takes room with a text out of sight is `-1 - place`. */
const shownPositions = (page: Page) =>
  showcase(page)
    .locator("[data-project]")
    .evaluateAll((items) =>
      items.flatMap((item, place) => {
        if (!item.checkVisibility()) return []
        const written = [...item.querySelectorAll("*")].filter((element) =>
          [...element.childNodes].some(
            (node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim()
          )
        )
        const seen =
          written.length > 0 &&
          written.every(
            (element) =>
              element.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
              [...element.getClientRects()].some(({ width, height }) => width > 1 && height > 1)
          )
        return [seen ? place : -1 - place]
      })
    )

const cardsRead = (page: Page, lang: Lang) =>
  showcase(page)
    .locator("[data-project] article")
    .evaluateAll(
      (cards, expected) =>
        JSON.stringify(
          cards.map((card) => (card as HTMLElement).innerText.replace(/\s+/g, " ").trim())
        ) === JSON.stringify(expected),
      cardsOf(lang)
    )

/** The line about the other language, as the address of the page says that it should read. */
const otherLineIs = (page: Page) => {
  const { lang, exclusiveToOther } = listOf(page)
  const { onlyInOther, seeOther } = TEXTS[lang]
  // Read all at once: with two matches, the error of a single read would quote what they say.
  return showcase(page)
    .locator("a[hreflang]")
    .evaluateAll(
      (found, line) =>
        found.length === 1 &&
        found[0]?.parentElement?.innerText.replace(/\s+/g, " ").trim() === line,
      `${fill(onlyInOther, { count: exclusiveToOther })} ${seeOther}`
    )
}

const headingsAre = (page: Page, titles: readonly string[]) =>
  showcase(page)
    .locator("[data-project] h2")
    .evaluateAll(
      (headings, expected) =>
        JSON.stringify(headings.map((heading) => heading.textContent?.trim())) ===
        JSON.stringify(expected),
      [...titles]
    )

/** One heading of level 1, the name of the page, in `main` and before those of the cards (RA1). */
const expectTitle = async (page: Page) => {
  await expect(page.locator('h1, [role="heading"][aria-level="1"]')).toHaveCount(1)
  const title = page
    .getByRole("main")
    .getByRole("heading", { level: 1, name: textsOf(page).page, exact: true })
  await expect(title).toHaveCount(1)
  expect(
    await title.evaluate((heading) => {
      const { width, height } = heading.getBoundingClientRect()
      const card = document.querySelector("[data-project] h2")
      return (
        heading.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
        width > 1 &&
        height > 1 &&
        card !== null &&
        Boolean(heading.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING)
      )
    })
  ).toBe(true)
}

/** A technology with an option is named, so that equal numbers still make a new announcement. */
const countText = (page: Page, shown: number, technology?: string) => {
  const { all, technologies } = listOf(page)
  const numbers = fill(textsOf(page).count, { shown, total: all.length })
  return technology && technologies.includes(technology) ? `${numbers} · ${technology}` : numbers
}

const regionSays = (page: Page, text: string) =>
  region(page).evaluateAll(([element], expected) => element?.textContent?.trim() === expected, text)

const announcementCount = (page: Page) =>
  page.evaluate(() => (Reflect.get(window, "announcements") as string[] | undefined)?.length ?? 0)

/** The last text written into the region that the page arrived with, still the one in the page. */
const lastAnnouncementIs = (page: Page, text: string) =>
  page.evaluate((expected) => {
    const written = Reflect.get(window, "announcements") as string[] | undefined
    return (
      Reflect.get(window, "watched") === document.querySelector("[data-project-count]") &&
      written?.at(-1)?.trim() === expected
    )
  }, text)

/** Keeps every text written into the count, by new nodes or into the same text node. */
const watchAnnouncements = (page: Page) =>
  page.addInitScript(() => {
    const announcements: string[] = []
    Reflect.set(window, "announcements", announcements)
    // Module scripts run after this state: what the parser wrote is never taken for a change.
    document.addEventListener("readystatechange", () => {
      if (document.readyState !== "interactive") return
      const count = document.querySelector("[data-project-count]")
      if (!count) return
      Reflect.set(window, "watched", count)
      new MutationObserver((records) => {
        for (const { type, target, addedNodes } of records) {
          if (type === "characterData") announcements.push((target as Text).data)
          else announcements.push(...[...addedNodes].map((node) => node.textContent ?? ""))
        }
      }).observe(count, { childList: true, characterData: true, subtree: true })
    })
  })

/** The headings of the cards on screen, and no other, as the accessibility tree offers them. */
const expectHeadings = async (page: Page, positions: readonly number[]) => {
  const { titles } = listOf(page)
  const headings = showcase(page).getByRole("heading", { level: 2 })
  // Only numbers reach the errors.
  await expect.poll(() => headings.count(), "headings").toBe(positions.length)
  for (const place of positions) {
    const name = titles[place] ?? ""
    const named = showcase(page).getByRole("heading", { level: 2, name, exact: true })
    expect(await named.count(), `heading ${place}`).toBe(1)
  }
}

/** Every state keeps the polite region, and the accessibility tree still offers it (RP2). */
const expectShown = async (page: Page, positions: readonly number[], technology?: string) => {
  expect(await hasAttribute(region(page), "aria-live", "polite")).toBe(true)
  await expect(showcase(page).getByRole("paragraph").and(region(page))).toHaveCount(1)
  await expect.poll(() => shownPositions(page)).toEqual([...positions])
  await expectHeadings(page, positions)
  await expect
    .poll(() => regionSays(page, countText(page, positions.length, technology)), "count")
    .toBe(true)
  await expect.poll(() => technologyOf(page) === (technology ?? null)).toBe(true)
}

/** The filter decides what is shown, also when it leaves out the project that the address names. */
const expectShownWithFragment = async (...state: Parameters<typeof expectShown>) => {
  await expectShown(...state)
  const [page] = state
  await expect.poll(() => new URL(page.url()).hash === `#${LINKED}`, "fragment").toBe(true)
}

/** Each card is the only owner of the ID of its project, and `main` is left to the skip link. */
const ownsIds = (page: Page, lang: Lang) =>
  page.evaluate(
    (ids) => {
      const only = (id: string) => {
        const owners = document.querySelectorAll(`[id="${id}"]`)
        return owners.length === 1 ? owners[0] : undefined
      }
      const cards = [...document.querySelectorAll("[data-project]")]
      return (
        only("main")?.tagName === "MAIN" &&
        cards.length === ids.length &&
        ids.every((id, place) => {
          const owner = only(id)
          return owner?.tagName === "ARTICLE" && cards[place]?.contains(owner) === true
        })
      )
    },
    CONTENT.filter(({ text }) => text[lang]).map(({ id }) => id)
  )

/** The browser itself took the reader to the card: its title is on screen with nothing over it. */
const expectLanded = (page: Page, path: string) =>
  expect
    .poll(
      () =>
        page.evaluate((id) => {
          const card = document.querySelector(":target")
          const title = card?.querySelector("h2")
          if (card?.tagName !== "ARTICLE" || card.id !== id || !title) return false
          const { left, top, bottom, width, height } = title.getBoundingClientRect()
          return (
            title.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
            top >= 0 &&
            bottom <= window.innerHeight &&
            title.contains(document.elementFromPoint(left + width / 2, top + height / 2))
          )
        }, LINKED),
      `${path} by fragment`
    )
    .toBe(true)

const countPageErrors = (page: Page) => {
  let count = 0
  page.on("pageerror", () => {
    count += 1
  })
  return () => count
}

const tabTo = async (page: Page, target: Locator) => {
  for (let stop = 0; stop < 30; stop++) {
    await page.keyboard.press("Tab")
    if (await isFocused(target)) return
  }
  throw new Error("Tab never reached the control")
}

const expectFocusIndicator = async (page: Page, name: string) => {
  const indicators = await focusIndicatorContrasts(page.locator(":focus"))
  const passing = indicators.filter(
    ({ width, againstElement, againstAncestor }) =>
      width >= 2 && againstElement >= 3 && againstAncestor >= 3
  )
  expect(passing.length, `${name}: ${JSON.stringify(indicators)}`).toBeGreaterThan(0)
}

/** The saved preference is not enough: the class and the painted background must follow it. */
const expectTheme = async (page: Page, theme: Theme) => {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const canvas = document.createElement("canvas")
        canvas.width = canvas.height = 1
        const paint = canvas.getContext("2d")
        if (!paint) return null
        paint.fillStyle = getComputedStyle(document.body).backgroundColor
        paint.fillRect(0, 0, 1, 1)
        const [red = 0, green = 0, blue = 0] = paint.getImageData(0, 0, 1, 1).data
        return {
          class: document.documentElement.classList.contains("dark"),
          background: (red + green + blue) / 3 < 128,
        }
      })
    )
    .toEqual({ class: theme === "dark", background: theme === "dark" })
}

/** Contrast of each text, measured apart from axe, and links told by more than their color. */
const expectReadable = async (page: Page) => {
  const texts = await page
    .locator(":is(header, main, footer) :is(h1, h2, p, span, li, a, button, label, select)")
    .filter({ visible: true, hasText: /\S/ })
    .all()
  expect(texts.length).toBeGreaterThan(0)
  const faint: number[] = []
  for (const [place, text] of texts.entries()) {
    if ((await contrastRatio(text)) < 4.5) faint.push(place)
  }
  expect(faint).toEqual([])
  expect(
    await page
      .locator("main a")
      .evaluateAll(
        (links) =>
          links.length > 0 &&
          links.every((item) => getComputedStyle(item).textDecorationLine.includes("underline"))
      )
  ).toBe(true)
}

/**
 * What hides any part of a control, and whether it is under 24 × 24. Each of these counts as
 * covered: one of nine points that something else answers, a control that is not painted (also
 * by `opacity: 0`) and a focus indicator that the page or a box around the control cuts off.
 */
const measureTarget = (control: Element) => {
  const { left, top, right, bottom, width, height } = control.getBoundingClientRect()
  const along = (start: number, size: number) => [start + 4, start + size / 2, start + size - 4]
  const points = along(left, width).flatMap((x) =>
    along(top, height).filter((y) => !control.contains(document.elementFromPoint(x, y)))
  )
  const painted = control.checkVisibility({ visibilityProperty: true, opacityProperty: true })
  const { outlineStyle, outlineWidth, outlineOffset } = getComputedStyle(control)
  const reach = outlineStyle === "none" ? 0 : parseFloat(outlineWidth) + parseFloat(outlineOffset)
  const { scrollWidth, scrollHeight } = document.documentElement
  const limits = [new DOMRect(-window.scrollX, -window.scrollY, scrollWidth, scrollHeight)]
  for (let up = control.parentElement; up && up !== document.body; up = up.parentElement) {
    if (getComputedStyle(up).overflow !== "visible") limits.push(up.getBoundingClientRect())
  }
  const cut = limits.some(
    (limit) =>
      left - reach < limit.left - 0.5 ||
      right + reach > limit.right + 0.5 ||
      top - reach < limit.top - 0.5 ||
      bottom + reach > limit.bottom + 0.5
  )
  return {
    covered: points.length + (painted ? 0 : 1) + (cut ? 1 : 0),
    small: width < 23.99 || height < 23.99 ? 1 : 0,
  }
}

/** What a pointer can hit, with each visible control brought to the middle of the screen. */
const pointerTargets = async (page: Page) => {
  const found = { checked: 0, covered: 0, small: 0 }
  for (const control of await showcase(page).locator("select, button, a").all()) {
    const visible = await control.evaluate((element) => {
      if (!element.checkVisibility({ visibilityProperty: true })) return false
      const { top, height } = element.getBoundingClientRect()
      window.scrollBy({ top: top + height / 2 - window.innerHeight / 2, behavior: "instant" })
      return true
    })
    if (!visible) continue
    const { covered, small } = await control.evaluate(measureTarget)
    found.checked += 1
    found.covered += covered
    found.small += small
  }
  return found
}

/** Measures each control of the list where the focus itself left it: nothing here scrolls. */
const walkControls = async (page: Page, key: "Tab" | "Shift+Tab", end: Locator) => {
  const walked = { reached: 0, covered: 0, small: 0 }
  for (let stop = 0; stop < 30; stop++) {
    await page.keyboard.press(key)
    const focused = showcase(page).locator(":focus")
    if ((await focused.count()) === 1) {
      const { covered, small } = await focused.evaluate(measureTarget)
      walked.reached += 1
      walked.covered += covered
      walked.small += small
    }
    if (await isFocused(end)) return walked
  }
  throw new Error("the keyboard never reached the end of the list")
}

/** Forwards and backwards by key alone, on a screen short enough to make the browser scroll. */
const expectKeyboardReach = async (page: Page, controls: number, state: string) => {
  const address = page.url()
  const viewport = page.viewportSize() ?? { width: 1280, height: 800 }
  await page.setViewportSize({ width: viewport.width, height: 400 })
  await open(page, address)
  await ready(page)
  // Art that lets the pointer through still hides a control: every box answers the hit tests here.
  await page.evaluate(() => {
    const sheet = new CSSStyleSheet()
    sheet.replaceSync("*, *::before, *::after { pointer-events: auto !important; }")
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
  })
  const whole = { reached: controls, covered: 0, small: 0 }
  const last = showcase(page).locator("a[hreflang]")
  expect(await walkControls(page, "Tab", last), state).toEqual(whole)
  expect(await walkControls(page, "Shift+Tab", dropdown(page)), state).toEqual({
    ...whole,
    reached: controls - 1,
  })
  await page.setViewportSize(viewport)
  await open(page, address)
  await ready(page)
}

/**
 * Elements of the list past either side edge, texts that leave the screen, their own box or one
 * that cuts them off, even far from the edge (RA5), and one more if the page scrolls sideways.
 */
const overflowing = (page: Page) =>
  page.evaluate(() => {
    const { clientWidth, scrollWidth } = document.documentElement
    const outside = [
      ...document.querySelectorAll("[data-project-showcase] :not(svg, svg *)"),
    ].filter((element) => {
      const { left, right } = element.getBoundingClientRect()
      return element.checkVisibility() && (left < -0.5 || right > clientWidth + 0.5)
    })
    const texts = document.createTreeWalker(
      document.querySelector("[data-project-showcase]") ?? document.body,
      NodeFilter.SHOW_TEXT
    )
    let cut = 0
    while (texts.nextNode()) {
      const node = texts.currentNode
      const parent = node.parentElement
      // The system cuts what a select shows: the count names the chosen technology in full.
      if (!parent || !node.textContent?.trim() || parent.closest("select")) continue
      if (!parent.checkVisibility({ visibilityProperty: true })) continue
      // The nearest element with a width of its own, then each one above that clips.
      let own: Element = parent
      while (own.clientWidth === 0 && own.parentElement) own = own.parentElement
      const limits = [own.getBoundingClientRect()]
      for (let up: Element | null = parent; up && up !== document.body; up = up.parentElement) {
        if (getComputedStyle(up).overflow !== "visible") limits.push(up.getBoundingClientRect())
      }
      const range = document.createRange()
      range.selectNodeContents(node)
      const leaves = [...range.getClientRects()].some(
        (line) =>
          line.left < -1 ||
          line.right > clientWidth + 1 ||
          limits.some(
            (limit) =>
              line.left < limit.left - 1 ||
              line.right > limit.right + 1 ||
              line.top < limit.top - 2 ||
              line.bottom > limit.bottom + 2
          )
      )
      if (leaves) cut += 1
    }
    return outside.length + cut + (scrollWidth > clientWidth ? 1 : 0)
  })

/** The head of the page on screen, or of an HTML that no script has touched. */
const headOf = (page: Page, html: string | null) =>
  page.evaluate((received) => {
    const source =
      received === null ? document : new DOMParser().parseFromString(received, "text/html")
    const all = (selector: string) => [...source.querySelectorAll(selector)]
    const canonical = 'link[rel~="canonical" i]'
    const alternate = 'link[rel~="alternate" i][hreflang]'
    // What speaks to crawlers: robots, any bot and the names of Google, such as googlebot-news.
    // The description is not one of them, and may say anything.
    const crawlers = 'meta[name*="bot" i], meta[name^="google" i], meta[name="slurp" i]'
    return {
      canonicals: all(canonical).map((element) => element.getAttribute("href")),
      canonicalsInHead: source.head.querySelectorAll(canonical).length,
      metas: all(crawlers).map((element) => element.getAttribute("content") ?? ""),
      alternates: all(alternate)
        .map((element) => `${element.getAttribute("hreflang")} ${element.getAttribute("href")}`)
        .sort(),
      alternatesInHead: source.head.querySelectorAll(alternate).length,
    }
  }, html)

const blocks = (directives: string) => new RegExp(BLOCKING, "i").test(directives)

const expectListHead = (
  head: Awaited<ReturnType<typeof headOf>>,
  path: string,
  alternates = ALTERNATES
) => {
  // Only one in the whole document, and that one in the head.
  expect(head.canonicals.length, path).toBe(1)
  expect(head.canonicalsInHead, path).toBe(1)
  expect(head.canonicals[0] === `${ORIGIN}${path}`, path).toBe(true)
  expect(head.metas.some(blocks), path).toBe(false)
  expect(head.alternates.length, path).toBe(alternates.length)
  expect(head.alternatesInHead, path).toBe(alternates.length)
  expect(JSON.stringify(head.alternates) === JSON.stringify(alternates), path).toBe(true)
}

test.describe("project list in both languages", () => {
  const { sealContext, receive, refuseRequests } = serveProjects(PROJECTS)

  test("lists each project with its own links, and nothing where there is none (RP1, CA-10)", async ({
    page,
  }) => {
    for (const { path, lang, titles, all } of LISTS) {
      await open(page, path)
      await ready(page)
      await expectTitle(page)
      expect(await headingsAre(page, titles), path).toBe(true)
      expect(await shownPositions(page), path).toEqual(all)
      expect(await cardsRead(page, lang), path).toBe(true)
      await expect(
        showcase(page).getByRole("list", { name: TEXTS[lang].stack, exact: true })
      ).toHaveCount(all.length)

      const links = linksOf(lang)
      for (const { href, label, name } of links) {
        const target = showcase(page).getByRole("link", { name, exact: true })
        await expect(target).toHaveCount(1)
        expect(
          await target.evaluate(
            (element, expected) =>
              element.getAttribute("href") === expected.href &&
              element.textContent?.trim() === expected.label,
            { href, label }
          ),
          name
        ).toBe(true)
      }
      // No other control in any card, and no room kept where a card has no link.
      const cards = showcase(page).locator("[data-project]")
      await expect(cards.locator("a, button")).toHaveCount(links.length)
      await expect(cards.locator("[data-project-links]")).toHaveCount(linkedCards(lang))
      await expect(cards.locator("article > ul:last-child")).toHaveCount(
        all.length - linkedCards(lang)
      )
    }
  })

  // The menu of a select is drawn by the system, so no choice by pointer is claimed here:
  // `selectOption` only sets the value. Keys choose after clearing, and the pointer clicks to clear.
  test("filters, announces the count and clears (RP2, RP3, CA-10)", async ({ page }) => {
    const pageErrors = countPageErrors(page)
    await watchAnnouncements(page)
    const expectAnnounced = (shown: number, technology?: string) =>
      expect
        .poll(() => lastAnnouncementIs(page, countText(page, shown, technology)), "announcement")
        .toBe(true)

    await open(page, "/projects")
    await ready(page)
    expect(await hasValue(page, "")).toBe(true)
    await expect(showcase(page).getByRole("button")).toHaveCount(0)
    await expectShown(page, ALL_EN)
    // Arriving writes nothing into the count, which could announce it.
    expect(await announcementCount(page)).toBe(0)

    let lift = await refuseRequests(page)
    await choose(page, DB)
    await expectShown(page, [0, 2], DB)
    await expectAnnounced(2, DB)
    // Both have two projects, and the change still has to be announced.
    await choose(page, UI)
    await expectShown(page, [1, 2], UI)
    await expectAnnounced(2, UI)
    await choose(page, "")
    await expectShown(page, ALL_EN)
    await expectAnnounced(ALL_EN.length)
    expect(await lift()).toBe(0)

    await open(page, "/pt-br/projetos")
    await ready(page)
    lift = await refuseRequests(page)
    await choose(page, DB)
    await expectShown(page, [0, 2, 5], DB)
    await expectAnnounced(3, DB)
    expect(await lift()).toBe(0)

    // No result, in each language: a technology of the other list only, and one of neither.
    const empty = LISTS.flatMap((list) =>
      [list.elsewhere, UNKNOWN].map((technology) => ({ ...list, technology }))
    )
    for (const { path, technology, all, withDatabase } of empty) {
      await open(page, at(path, technology))
      await ready(page)
      lift = await refuseRequests(page)
      await expect(clear(page)).toHaveCount(1)
      const reason = showcase(page).locator("[data-project-empty] p")
      await expectVisible(reason, "reason")
      expect(
        await reason.evaluate(
          (element, text) => element.textContent?.trim() === text,
          textsOf(page).noResults
        )
      ).toBe(true)
      await expectShown(page, [], technology)
      await expectAnnounced(0, technology)
      // No option may name a technology that was not asked for.
      expect(
        await dropdown(page).evaluate((select: HTMLSelectElement) => select.selectedIndex)
      ).toBe(-1)

      await tabTo(page, dropdown(page))
      await page.keyboard.press("Tab")
      await expectFocused(clear(page), "clear")
      await page.keyboard.press("Shift+Tab")
      await expectFocused(dropdown(page), "filter")
      await page.keyboard.press("Tab")
      await expectFocused(clear(page), "clear")
      await page.keyboard.press("Enter")
      await expectShown(page, all)
      await expectAnnounced(all.length)
      await expectPath(page, path)
      await expect(showcase(page).getByRole("button")).toHaveCount(0)
      expect(await hasValue(page, "")).toBe(true)
      await expectFocused(dropdown(page), "filter")
      await withoutDetail(page.goBack(), "going back failed")
      await expectShown(page, [], technology)
      await expectAnnounced(0, technology)
      await withoutDetail(page.goForward(), "going forward failed")
      await expectShown(page, all)
      await expectAnnounced(all.length)

      await withoutDetail(page.goBack(), "going back failed")
      await expectShown(page, [], technology)
      await expectAnnounced(0, technology)
      await click(clear(page))
      await expectShown(page, all)
      await expectAnnounced(all.length)
      await expectPath(page, path)
      await expectFocused(dropdown(page), "filter")

      // By key alone. How many events and history entries a key makes depends on the platform.
      await page.keyboard.press("ArrowDown")
      await expectShown(page, [0], CPP)
      await page.keyboard.press("ArrowDown")
      await expectShown(page, withDatabase, DB)
      await expectAnnounced(withDatabase.length, DB)
      await expectFocused(dropdown(page), "filter")
      expect(await lift()).toBe(0)
    }
    expect(pageErrors()).toBe(0)
  })

  test("keeps the filter in an address that history and others can open (RP2)", async ({
    page,
    browser,
  }) => {
    // From the link to one project, which the first filter leaves out and the second one shows.
    await open(page, `/projects#${LINKED}`)
    await ready(page)
    await expectLanded(page, "/projects")
    await expectShownWithFragment(page, ALL_EN)
    const lift = await refuseRequests(page)
    await choose(page, CPP)
    await expectShownWithFragment(page, [0], CPP)
    await choose(page, ENCODED)
    await expectShownWithFragment(page, [3], ENCODED)
    expect(new URL(page.url()).pathname === "/projects").toBe(true)

    await withoutDetail(page.goBack(), "going back failed")
    await expectShownWithFragment(page, [0], CPP)
    expect(await hasValue(page, CPP)).toBe(true)
    await withoutDetail(page.goBack(), "going back failed")
    await expectShownWithFragment(page, ALL_EN)
    expect(await hasValue(page, "")).toBe(true)
    await withoutDetail(page.goForward(), "going forward failed")
    await expectShownWithFragment(page, [0], CPP)
    await withoutDetail(page.goForward(), "going forward failed")
    await expectShownWithFragment(page, [3], ENCODED)
    expect(await lift()).toBe(0)
    // Opening the address itself does go to the server, here and in another context.
    expectNavigation(page, page.url())
    await withoutDetail(page.reload(), "the page did not reload")
    await expectShownWithFragment(page, [3], ENCODED)
    expect(await hasValue(page, ENCODED)).toBe(true)

    await test.step("a clean context opens the shared address", async () => {
      const stored = () =>
        window.localStorage.getItem("fictional-mark") !== null ||
        document.cookie.includes("fictional-mark")
      await page.evaluate(() => {
        window.localStorage.setItem("fictional-mark", "1")
        document.cookie = "fictional-mark=1"
      })
      expect(await page.evaluate(stored)).toBe(true)

      const clean = await browser.newContext({ serviceWorkers: NO_WORKERS })
      try {
        await sealContext(clean)
        const other = await clean.newPage()
        const pageErrors = countPageErrors(other)
        await open(other, page.url())
        await ready(other)
        await expectShownWithFragment(other, [3], ENCODED)
        expect(await hasValue(other, ENCODED)).toBe(true)
        expect(await other.evaluate(stored)).toBe(false)
        expect((await clean.cookies()).length).toBe(0)
        expect(pageErrors()).toBe(0)
      } finally {
        await clean.close()
      }
    })

    await test.step("one step back from a shared address reaches the home", async () => {
      for (const { path, home, all, withDatabase } of LISTS) {
        await open(page, home)
        // The address names a project that its own filter leaves out.
        await open(page, `${at(path, DB)}#${LINKED}`)
        await ready(page)
        await expectShownWithFragment(page, withDatabase, DB)
        await choose(page, "")
        await expectShownWithFragment(page, all)
        await withoutDetail(page.goBack(), "going back failed")
        await expectShownWithFragment(page, withDatabase, DB)
        expectNavigation(page, home)
        await withoutDetail(page.goBack(), "going back failed")
        await expectPath(page, home)
      }
    })
  })

  test("keeps the keyboard focus on what is shown (RA2, CA-34)", async ({ page }) => {
    await open(page, "/projects")
    await ready(page)
    await tabTo(page, dropdown(page))
    await choose(page, UI)
    await expectFocused(dropdown(page), "filter")
    for (const href of [LIVE, CODE, GAMMA, "/pt-br/projetos"]) {
      await page.keyboard.press("Tab")
      await expectFocused(link(page, href), href)
    }
    await page.keyboard.press("Shift+Tab")
    await expectFocused(link(page, GAMMA), "gamma")

    await choose(page, CPP)
    await withoutDetail(page.goBack(), "going back failed")
    await expectShown(page, [1, 2], UI)
    await tabTo(page, link(page, LIVE))
    await withoutDetail(page.goForward(), "going forward failed")
    await expectShown(page, [0], CPP)
    await expectFocused(dropdown(page), "filter")

    await choose(page, UI)
    await choose(page, DB)
    await tabTo(page, link(page, GAMMA))
    await withoutDetail(page.goBack(), "going back failed")
    await expectShown(page, [1, 2], UI)
    await expectFocused(link(page, GAMMA), "gamma")
  })

  // One test for each theme and language, and one visit for each state that it proves.
  for (const theme of ["light", "dark"] as const satisfies readonly Theme[]) {
    for (const { path, lang, all, withDatabase } of LISTS) {
      test(`keeps ${path} clear by eye and by key in the ${theme} theme (RA2, RA4)`, async ({
        page,
      }) => {
        await preferTheme(page, theme)
        // Skip link, home, language, theme, menu, filter and the other list are 7 stops of Tab.
        // Then come every link, the one link of the filtered cards, or the button to clear.
        for (const [technology, shown, stops] of [
          [undefined, all, 7 + linksOf(lang).length],
          [DB, withDatabase, 8],
          [UNKNOWN, [], 8],
        ] as const) {
          await open(page, technology ? at(path, technology) : path)
          await expectTheme(page, theme)
          await ready(page)
          await expectShown(page, shown, technology)
          await page.evaluate(async () => {
            await document.fonts.ready
          })
          const { violations } = await new AxeBuilder({ page })
            .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
            .analyze()
          expect(violations.map(({ id, nodes }) => `${id}: ${nodes.length}`)).toEqual([])
          await expectReadable(page)

          const controls = await page
            .locator("a[href], button, select")
            .filter({ visible: true })
            .all()
          const state = `${path} with ${shown.length}`
          expect(controls.length, state).toBe(stops)
          for (const [place, control] of controls.entries()) {
            const stop = `${state}, stop ${place}`
            await page.keyboard.press("Tab")
            await expectFocused(control, stop)
            await expectFocusIndicator(page, stop)
            expect(await control.evaluate(measureTarget), stop).toEqual({ covered: 0, small: 0 })
          }
        }
      })
    }
  }

  test("answers each address with the head of the list, before and after scripts (RX6)", async ({
    page,
  }) => {
    const addresses = LISTS.flatMap(({ path }) =>
      [path, at(path, DB), at(path, UNKNOWN)].map((address) => ({ path, address }))
    )
    for (const { path, address } of addresses) {
      const { status, headers, body } = await receive(address)
      expect(status, path).toBe(200)
      expect(headers.location === undefined, path).toBe(true)
      expect(blocks(String(headers["x-robots-tag"] ?? "")), path).toBe(false)
      expect(body.includes("rum-client"), path).toBe(false)
      expectListHead(await headOf(page, body.toString("utf8")), path)
    }
    for (const { path, address } of addresses) {
      await open(page, address)
      await ready(page)
      expectListHead(await headOf(page, null), path)
      const lift = await refuseRequests(page)
      await choose(page, DB)
      await expect.poll(() => technologyOf(page) === DB).toBe(true)
      expectListHead(await headOf(page, null), path)
      expect(await lift(), path).toBe(0)
    }
  })

  test("links both languages and tells what exists only in the other (RG3, RP4, CA-02)", async ({
    page,
  }) => {
    for (const list of LISTS) {
      const { path, lang, other, otherLang, technologies } = list
      const texts = TEXTS[lang]
      await open(page, path)
      await ready(page)
      expect(await hasAttribute(page.locator("html"), "lang", lang)).toBe(true)
      expect(await languageStop(page), path).toBe(3)
      const current = page.locator("header [aria-current]")
      expect(await hasAttribute(current, "href", path), path).toBe(true)
      expect(await hasAttribute(current, "aria-current", "page"), path).toBe(true)
      const switcher = page.locator("header a[hreflang]")
      const toOther = showcase(page).locator("a[hreflang]")
      for (const [target, name] of [
        [switcher, texts.switchTo],
        [toOther, texts.seeOther],
      ] as const) {
        expect(await hasAttribute(target, "href", other), path).toBe(true)
        expect(await hasAttribute(target, "hreflang", otherLang), path).toBe(true)
        await expectVisible(target, path)
        expect(
          await target.evaluate((element, text) => element.textContent?.trim() === text, name),
          path
        ).toBe(true)
      }
      expect(await hasAttribute(switcher, "lang", otherLang), path).toBe(true)
      expect(
        await dropdown(page)
          .locator("option")
          .evaluateAll(
            (options, expected) =>
              JSON.stringify(
                options
                  .map((option) => [
                    (option as HTMLOptionElement).value,
                    option.textContent?.trim(),
                  ])
                  .sort()
              ) === JSON.stringify(expected),
            [["", texts.allTechnologies], ...technologies.map((tech) => [tech, tech])].sort()
          ),
        path
      ).toBe(true)
      expect(await otherLineIs(page), path).toBe(true)
    }

    await open(page, "/projects")
    expectNavigation(page, "/pt-br/projetos")
    await click(showcase(page).locator("a[hreflang]"))
    await expectPath(page, "/pt-br/projetos")
    await expect.poll(() => headingsAre(page, LISTS[1]?.titles ?? [])).toBe(true)
    expectNavigation(page, "/projects")
    await click(page.locator("header a[hreflang]"))
    await expectPath(page, "/projects")

    await open(page, "/")
    const entry = page.locator('header a[href="/projects"]')
    expect(await hasAttribute(entry, "aria-current", null)).toBe(true)
    expect(
      await entry.evaluate((element, text) => element.textContent?.trim() === text, TEXTS.en.page)
    ).toBe(true)
    expectNavigation(page, "/projects")
    await click(entry)
    await expectPath(page, "/projects")
  })

  test("lays out cards and art without covering controls or overflowing (RP1, RA7, CA-10)", async ({
    page,
  }) => {
    await open(page, "/projects")
    await ready(page)
    await expectVisible(art(page), "art")
    await expect(
      art(page).locator("a, button, input, select, [tabindex], text, title")
    ).toHaveCount(0)
    // Heights are told from the top of the grid, which moves if the count takes one more line.
    const boxes = () =>
      showcase(page)
        .locator("[data-project]")
        .evaluateAll((items) =>
          items
            .filter((item) => item.checkVisibility())
            .map((item) => {
              const { left, right, top, bottom } = item.getBoundingClientRect()
              const grid = item.parentElement?.getBoundingClientRect().top ?? 0
              return {
                left: Math.round(left),
                right: Math.round(right),
                top: top - grid,
                bottom: bottom - grid,
              }
            })
        )
    const columns = async () => new Set((await boxes()).map(({ left }) => left)).size

    for (const [width, expected] of [
      [320, 1],
      [375, 1],
      [768, 2],
      [1280, 3],
    ] as const) {
      await page.setViewportSize({ width, height: 800 })
      // The whole list first: geometry says nothing about a card that is not there.
      await expectShown(page, ALL_EN)
      await expect.poll(columns, `${width}px`).toBe(expected)
      await expect.poll(() => overflowing(page), `${width}px`).toBe(0)
      if (expected > 1) {
        const [first, second] = await boxes()
        expect((second?.left ?? 0) - (first?.right ?? 0), `${width}px gap`).toBe(16)
      }
      // The filter, four project links and the line to the other list.
      expect(await pointerTargets(page), `${width}px`).toEqual({
        checked: 6,
        covered: 0,
        small: 0,
      })
      await expectKeyboardReach(page, 6, `${width}px keyboard`)
    }

    // The cards that stay close up: no hole and no empty row where the hidden ones were.
    for (const width of [1280, 320]) {
      await page.setViewportSize({ width, height: 800 })
      await open(page, "/projects")
      await ready(page)
      await expectShown(page, ALL_EN)
      const [start] = await boxes()
      // The first card leaves, then one between two others.
      await choose(page, UI)
      await expectShown(page, [1, 2], UI)
      const [first] = await boxes()
      expect([first?.left, first?.top], `${width}px first`).toEqual([start?.left, 0])
      await choose(page, DB)
      await expectShown(page, [0, 2], DB)
      const [one, two] = await boxes()
      const between =
        width === 320 ? (two?.top ?? 0) - (one?.bottom ?? 0) : (two?.left ?? 0) - (one?.right ?? 0)
      expect(Math.round(between), `${width}px between`).toBe(16)
    }

    // At 320 px in both languages: the whole list, the long technology alone and no result.
    for (const { path, all } of LISTS) {
      await open(page, path)
      await ready(page)
      await expectShown(page, all)
      await expect.poll(() => overflowing(page), path).toBe(0)
      for (const [technology, shown] of [
        [LONG, [3]],
        [UNKNOWN, []],
      ] as const) {
        await open(page, at(path, technology))
        await ready(page)
        await expectShown(page, shown, technology)
        const state = `${path} with ${shown.length}`
        await expect.poll(() => overflowing(page), state).toBe(0)
        // The filter, one link or the button to clear, and the line to the other list.
        expect(await pointerTargets(page), state).toEqual({ checked: 3, covered: 0, small: 0 })
        await expectKeyboardReach(page, 3, `${state} by keyboard`)
      }
    }
    await page.setViewportSize({ width: 1280, height: 800 })
    await expect.poll(() => overflowing(page), "1280px empty").toBe(0)
  })

  test.describe("without JavaScript", () => {
    test.use({ javaScriptEnabled: false })

    test("shows every project and keeps the filter out of the focus order (RP2, RA7, CA-10)", async ({
      page,
    }) => {
      for (const { path, lang, other, titles, all } of LISTS) {
        for (const address of [path, at(path, DB), at(path, UNKNOWN)]) {
          await open(page, address)
          await expectTitle(page)
          expect(await headingsAre(page, titles), path).toBe(true)
          expect(await shownPositions(page), path).toEqual(all)
          expect(await cardsRead(page, lang), path).toBe(true)
          expect(await dropdown(page).isVisible(), path).toBe(false)
          expect(await showcase(page).locator("button").isVisible(), path).toBe(false)
          expect(await regionSays(page, countText(page, all.length)), path).toBe(true)
          // Polite already in what arrives, and the head and the line do not wait for a script.
          expect(await hasAttribute(region(page), "aria-live", "polite"), path).toBe(true)
          expect(await otherLineIs(page), path).toBe(true)
          expectListHead(await headOf(page, null), path)
          await expectVisible(art(page), "art")

          // Down to the last link of the page and back to the first, without wrapping around.
          const stops = await page.locator("a[href], button, select").count()
          const walk = async (key: "Tab" | "Shift+Tab", end: Locator) => {
            let onControls = 0
            for (let stop = 0; stop < stops; stop++) {
              await page.keyboard.press(key)
              const onControl = await page.evaluate(
                () =>
                  document.activeElement?.matches(
                    "[data-project-showcase] select, [data-project-showcase] button"
                  ) ?? false
              )
              if (onControl) onControls += 1
              if (await isFocused(end)) return { onControls, arrived: true }
            }
            return { onControls, arrived: false }
          }
          const clean = { onControls: 0, arrived: true }
          expect(await walk("Tab", link(page, other)), path).toEqual(clean)
          expect(await walk("Shift+Tab", page.locator('a[href="#main"]')), path).toEqual(clean)
        }

        // The link to one project, with nothing but the browser to follow it.
        await open(page, `${path}#${LINKED}`)
        expect(await ownsIds(page, lang), path).toBe(true)
        await expectLanded(page, path)
      }
    })
  })
})

/** The menus of these pages differ: only the home in Portuguese has a page to list. */
const walkUnevenHeaders = async (page: Page) => {
  // Up to the last stop of the header, which in Portuguese is the link that the menu gained.
  const english: FocusStop[] = [
    ["link", "Skip to content"],
    ["link", "Home"],
    ["link", "Português"],
    ["button", "Theme"],
  ]
  const portuguese = (language: string): FocusStop[] => [
    ["link", "Pular para o conteúdo"],
    ["link", "Início"],
    ["link", language],
    ["button", "Tema"],
    ["link", "Projetos"],
  ]
  for (const [path, menus, stops] of [
    ["/", 1, english],
    ["/pt-br", 2, portuguese("English")],
    ["/pt-br/projetos", 2, portuguese("English: home page")],
  ] as const) {
    await open(page, path)
    await expect(page.locator("header nav")).toHaveCount(menus)
    expect(await languageStop(page), path).toBe(3)
    const current = page.locator("header [aria-current]")
    expect(await hasAttribute(current, "href", path), path).toBe(true)
    expect(await hasAttribute(current, "aria-current", "page"), path).toBe(true)
    await walkFocus(page, stops)
    await expect(page.locator("[tabindex]:not(main)")).toHaveCount(0)
  }

  // The last page has no English version: said on screen and to the switcher, claimed nowhere.
  const switcher = page.locator("header a[hreflang]")
  expect(await hasAttribute(switcher, "href", "/")).toBe(true)
  expect(await hasAttribute(switcher, "hreflang", "en")).toBe(true)
  expect(await hasAttribute(switcher, "lang", "en")).toBe(true)
  await expect(switcher).toHaveAccessibleDescription(/\S/)
  expect(
    await switcher.evaluate((element) => {
      const id = element.getAttribute("aria-describedby") ?? ""
      const warning = document.getElementById(id)
      return (
        warning?.textContent?.trim() === "Esta página não está disponível em inglês." &&
        warning.checkVisibility({ visibilityProperty: true, opacityProperty: true })
      )
    })
  ).toBe(true)
  const path = "/pt-br/projetos"
  expectListHead(await headOf(page, null), path, [`pt-BR ${ORIGIN}${path}`])
}

test.describe("projects in one language only", () => {
  const { receive } = serveProjects(PORTUGUESE_ONLY)

  test("leaves no page, menu link or version for the other language (RP4, RG5, CA-02, CA-10)", async ({
    page,
  }) => {
    await open(page, "/pt-br/projetos")
    await expect.poll(() => headingsAre(page, ["Zeta Fictício", "Eta Fictício"])).toBe(true)
    await expect(showcase(page).locator("a[hreflang]")).toHaveCount(0)

    const sitemap = await receive("/sitemap-0.xml")
    expect(sitemap.status).toBe(200)
    const xml = sitemap.body.toString("utf8")
    // One entry, without alternates, and nothing at the address of the other language.
    expect(xml.split(`${ORIGIN}/pt-br/projetos<`).length - 1).toBe(1)
    expect(xml.includes(`<url><loc>${ORIGIN}/pt-br/projetos</loc></url>`)).toBe(true)
    expect(xml.includes(`${ORIGIN}/projects`)).toBe(false)

    expect((await receive("/projects")).status).toBe(404)
    await open(page, "/")
    await expect(page.locator('a[href="/projects"]')).toHaveCount(0)
    await open(page, "/pt-br")
    await expect(page.locator('header a[href="/pt-br/projetos"]')).toHaveCount(1)
    await walkUnevenHeaders(page)
  })

  test.describe("without JavaScript", () => {
    test.use({ javaScriptEnabled: false })

    test("walks the uneven menus forwards and backwards (CA-02)", async ({ page }) => {
      await walkUnevenHeaders(page)
    })
  })
})
