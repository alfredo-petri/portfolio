// The underscore keeps this file out of Astro routing.
import { afterEach, describe, expect, it, vi } from "vitest"

import { LOCALES } from "@/i18n/routes"
import { seoProblems } from "@/site/seo-output"
import { unpublishedParts } from "@/test/published"
import { type RenderedPage, renderHtml, renderPage, SITE } from "@/test/render"
import { inventedSeo } from "@/test/seo"

import NotFound from "./404.astro"
import HomeEn from "./index.astro"
import HomePtBr from "./pt-br/index.astro"

// Texts that a page has to escape in each place, and that no other part of the site has.
const seo = await vi.hoisted(async () => {
  const { inventedSeo } = await import("@/test/seo")
  const { en, "pt-BR": portuguese } = inventedSeo()
  const hostile = (text: string) => `${text} "a" & 'b' <i></i></script><!-- ]]>`
  const homeOf = ({ home }: typeof en) => ({
    heading: hostile(home.heading),
    title: hostile(home.title),
    description: hostile(home.description),
  })
  return {
    en: { locale: "en", home: homeOf(en) },
    "pt-BR": { locale: "pt-BR", home: homeOf(portuguese) },
  } as const
})
vi.mock("@/site/seo-files", () => ({ seo }))

const attr = (document: RenderedPage, selector: string, name: string) =>
  document.querySelector(selector)?.getAttribute(name)

const alternates = (document: RenderedPage) =>
  [...document.querySelectorAll('link[rel="alternate"]')].map((link) => [
    link.getAttribute("hreflang"),
    link.getAttribute("href"),
  ])

const RECIPROCAL = [
  ["en", "https://alfredopetri.dev.br/"],
  ["pt-BR", "https://alfredopetri.dev.br/pt-br"],
  ["x-default", "https://alfredopetri.dev.br/"],
]

afterEach(() => {
  vi.unstubAllEnvs()
})

describe.each([
  {
    page: HomeEn,
    path: "/",
    lang: "en",
    canonical: "https://alfredopetri.dev.br/",
    ogLocale: "en_US",
    ogAlternate: "pt_BR",
    switchTo: ["/pt-br", "PT-BR: Português (Brasil)", "pt-BR"],
    themeSwitch: "Dark mode",
    skip: "Skip to content",
  },
  {
    page: HomePtBr,
    path: "/pt-br",
    lang: "pt-BR",
    canonical: "https://alfredopetri.dev.br/pt-br",
    ogLocale: "pt_BR",
    ogAlternate: "en_US",
    switchTo: ["/", "EN: English", "en"],
    themeSwitch: "Modo escuro",
    skip: "Pular para o conteúdo",
  },
])("home $path", (home) => {
  const { page, path, lang, canonical, ogLocale, ogAlternate, switchTo, themeSwitch, skip } = home
  const { heading, title, description } = seo[lang as keyof typeof seo].home

  it("declares language, title, description and canonical of its locale", async () => {
    const document = await renderPage(page, path)
    expect(document.documentElement.lang).toBe(lang)
    expect(document.querySelector("head > title")?.textContent).toBe(title)
    expect(attr(document, 'meta[name="description"]', "content")).toBe(description)
    expect(attr(document, 'link[rel="canonical"]', "href")).toBe(canonical)
  })

  it("lists reciprocal hreflang alternates with x-default", async () => {
    expect(alternates(await renderPage(page, path))).toEqual(RECIPROCAL)
  })

  it("describes the page for social cards and structured data", async () => {
    const document = await renderPage(page, path)
    expect(attr(document, 'meta[property="og:locale"]', "content")).toBe(ogLocale)
    expect(attr(document, 'meta[property="og:locale:alternate"]', "content")).toBe(ogAlternate)
    expect(attr(document, 'meta[property="og:url"]', "content")).toBe(canonical)
    expect(attr(document, 'meta[name="twitter:card"]', "content")).toBe("summary")
    const jsonLd = JSON.parse(
      document.querySelector('script[type="application/ld+json"]')?.textContent ?? "{}"
    )
    expect(jsonLd).toMatchObject({
      "@context": "https://schema.org",
      "@type": "WebSite",
      name: title,
      url: canonical,
      inLanguage: lang,
    })
  })

  it("shows each text of its language in its places, and none of the other one", async () => {
    const document = await renderPage(page, path)
    const metas = (selector: string) =>
      [...document.querySelectorAll(selector)].map((meta) => meta.getAttribute("content"))
    expect([...document.querySelectorAll("h1")].map((h1) => h1.textContent)).toEqual([heading])
    expect(document.querySelector("footer")?.textContent?.trim()).toBe(title)
    for (const name of ['property="og:title"', 'property="og:site_name"', 'name="twitter:title"']) {
      expect(metas(`meta[${name}]`), name).toEqual([title])
    }
    for (const name of ['property="og:description"', 'name="twitter:description"']) {
      expect(metas(`meta[${name}]`), name).toEqual([description])
    }
    const [jsonLd, ...more] = document.querySelectorAll('script[type="application/ld+json"]')
    expect(more).toEqual([])
    expect(JSON.parse(jsonLd?.textContent ?? "{}")).toMatchObject({ name: title })
    const html = document.documentElement.outerHTML
    expect(html.split(`in ${lang === "en" ? "pt-BR" : "en"} "a"`)).toHaveLength(1)
    // Ten places in all: any other one, as the props of an island, would be one more.
    expect(html.split(`in ${lang}`)).toHaveLength(11)
  })

  it("offers the other language as a link to the same route", async () => {
    const document = await renderPage(page, path)
    const [href, name, hreflang] = switchTo
    const link = [...document.querySelectorAll("header a[hreflang]")].find(
      (anchor) => anchor.getAttribute("aria-label") === name
    )
    expect(link?.getAttribute("href")).toBe(href)
    expect(link?.getAttribute("hreflang")).toBe(hreflang)
    expect(link?.getAttribute("lang")).toBe(hreflang)
  })

  it("starts with a skip link to the main landmark", async () => {
    const document = await renderPage(page, path)
    const first = document.body.querySelector("a")
    expect(first?.textContent?.trim()).toBe(skip)
    expect(first?.getAttribute("href")).toBe("#main")
    expect(document.querySelector("main#main")).not.toBeNull()
  })

  it("applies the saved theme with the first, blocking script in the head", async () => {
    const document = await renderPage(page, path)
    const first = document.head.querySelector("script")
    expect(first?.textContent).toContain('("theme")')
    for (const name of ["src", "async", "defer", "type"]) {
      expect(first?.hasAttribute(name), name).toBe(false)
    }
  })

  it("renders the theme switch as the only island", async () => {
    const document = await renderPage(page, path)
    expect(document.querySelectorAll("astro-island")).toHaveLength(1)
    expect(document.querySelector("astro-island")?.getAttribute("component-export")).toBe(
      "ThemeToggle"
    )
    // What the last check of the build expects of this island (withoutThemeMetadata).
    const props: unknown = JSON.parse(attr(document, "astro-island", "props") ?? "")
    expect(props).toEqual({ label: [0, themeSwitch] })
  })

  it("serves the switch as the only button, inside what is hidden without JavaScript", async () => {
    const document = await renderPage(page, path)
    // The head script finds it with the same attributes.
    const controls = [...document.querySelectorAll("[data-theme-controls] button")]
    expect(controls).toHaveLength(document.querySelectorAll("button").length)
    expect(
      controls.map((control) =>
        ["role", "aria-label", "aria-checked"].map((name) => control.getAttribute(name))
      )
    ).toEqual([["switch", themeSwitch, "false"]])
  })

  it("ends the opening with the scene of the home, after the title (RA7, CA-08)", async () => {
    const document = await renderPage(page, path)
    const scenes = [...document.querySelectorAll("svg[data-scene]")]
    expect(scenes.map((scene) => scene.getAttribute("data-scene"))).toEqual(["home"])
    expect(scenes[0]?.parentElement?.id).toBe("main")
    expect(scenes[0]?.previousElementSibling?.tagName).toBe("H1")
  })

  it("names the site in the footer and not in the header", async () => {
    const document = await renderPage(page, path)
    expect(document.querySelector("footer")?.textContent).toContain(title)
    expect(document.querySelector("header")?.textContent).not.toContain(title)
  })

  it("exposes the deployed version", async () => {
    vi.stubEnv("VERCEL_GIT_COMMIT_SHA", "4f2c9e1")
    const document = await renderPage(page, path)
    const versions = document.querySelectorAll('meta[name="version"]')
    expect(versions).toHaveLength(1)
    expect(versions[0]?.getAttribute("content")).toMatch(/\+4f2c9e1$/)
  })

  it("is indexable only in Vercel production", async () => {
    vi.stubEnv("VERCEL_ENV", "preview")
    expect((await renderPage(page, path)).querySelector('meta[name="robots"]')).not.toBeNull()
    vi.stubEnv("VERCEL_ENV", "production")
    expect((await renderPage(page, path)).querySelector('meta[name="robots"]')).toBeNull()
  })
})

describe("texts of the SEO in the HTML of a home (CA-48)", () => {
  it("are found as each place writes them, and missed when they are of the other language", async () => {
    for (const [page, path, own, other] of [
      [HomeEn, "/", seo.en, seo["pt-BR"]],
      [HomePtBr, "/pt-br", seo["pt-BR"], seo.en],
    ] as const) {
      const html = await renderHtml(page, path)
      expect(seoProblems(html, own, "home", SITE)).toEqual([])
      expect(seoProblems(html, other, "home", SITE)).toHaveLength(10)
      // As when a page takes a single text from the wrong file, whose import is valid.
      const mixed = { ...own, home: { ...own.home, description: other.home.description } }
      expect(seoProblems(html, mixed, "home", SITE)).toEqual([
        "the description in description",
        "the description in og:description",
        "the description in twitter:description",
      ])
    }
  })
})

describe("a single text of the SEO that changes (CA-48)", () => {
  const PLACES = {
    heading: ["h1"],
    title: ["title", "og:site_name", "og:title", "twitter:title", "WebSite", "the footer"],
    description: ["description", "og:description", "twitter:description"],
  }
  const CHANGE = "Invented change"
  // The pages read their texts each time that they are made.
  const original = { ...seo }
  afterEach(() => {
    Object.assign(seo, original)
  })
  const pagesWith = async (texts: ReturnType<typeof inventedSeo>) => {
    Object.assign(seo, texts)
    return {
      en: await renderHtml(HomeEn, "/"),
      "pt-BR": await renderHtml(HomePtBr, "/pt-br"),
      missing: await renderHtml(NotFound, "/missing"),
    }
  }

  // Only whether they are equal: a failure does not write a page.
  it("changes its own places in the home of its language, and no other byte of any page", async () => {
    const texts = inventedSeo()
    const before = await pagesWith(texts)
    const again = await pagesWith(texts)
    for (const name of [...LOCALES, "missing"] as const) {
      expect(again[name] === before[name], `${name} is made twice`).toBe(true)
      expect(before[name].includes(CHANGE), `${name} has the change before it`).toBe(false)
    }
    for (const locale of LOCALES) {
      for (const field of ["heading", "title", "description"] as const) {
        const name = `${locale} ${field}`
        const own = texts[locale]
        const home = { ...own.home, [field]: CHANGE }
        const after = await pagesWith({ ...texts, [locale]: { ...own, home } })
        const places = PLACES[field]
        expect(after[locale].split(CHANGE).length - 1, name).toBe(places.length)
        expect(seoProblems(after[locale], own, "home", SITE), name).toEqual(
          places.map((place) => `the ${field} in ${place}`)
        )
        const undone = after[locale].replaceAll(CHANGE, own.home[field])
        expect(undone === before[locale], `${name}: the rest of its page`).toBe(true)
        for (const other of ["en", "pt-BR", "missing"] as const) {
          if (other === locale) continue
          expect(after[other] === before[other], `${name}: the page ${other}`).toBe(true)
        }
      }
    }
  })
})

describe("destinations of the pages while there is no content (CA-05)", () => {
  it.each([
    ["the English home", HomeEn, "/"],
    ["the Portuguese home", HomePtBr, "/pt-br"],
    ["the not-found page", NotFound, "/missing"],
  ])("are only the homes and files in %s", async (_name, page, path) => {
    const html = await renderHtml(page, path)
    const isFile = (to: string) => /\.[a-z0-9]+$/.test(to)
    const parts = (published: readonly string[]) =>
      unpublishedParts(html, SITE, (to) => published.includes(to) || isFile(to))
    expect(parts(["/", "/pt-br"])).toEqual([])
    expect(parts(["/"])).toContain("a href")
  })
})

describe("mark of the test content (CA-40)", () => {
  const marks = async (page: typeof HomeEn, path: string) =>
    [...(await renderPage(page, path)).querySelectorAll('meta[name="content-source"]')].map(
      (meta) => meta.getAttribute("content")
    )

  it.each([
    ["the English home", HomeEn, "/"],
    ["the Portuguese home", HomePtBr, "/pt-br"],
    ["the not-found page", NotFound, "/missing"],
  ])("is in %s once, only when the build was asked for it", async (_name, page, path) => {
    expect(await marks(page, path)).toEqual([])
    vi.stubEnv("WEB_ADAPTER", "node")
    vi.stubEnv("SERVICE_VERSION", "1.2.3")
    vi.stubEnv("SERVICE_COMMIT_SHA", "a".repeat(40))
    expect(await marks(page, path)).toEqual([])
    vi.stubEnv("WEB_CONTENT", "test")
    expect(await marks(page, path)).toEqual(["test"])
  })
})

describe("not found page", () => {
  it("has no text of the home of any language", async () => {
    const document = await renderPage(NotFound, "/missing")
    expect(document.documentElement.outerHTML).not.toContain("Invented")
  })

  it("exposes the deployed version in a single meta tag", async () => {
    vi.stubEnv("VERCEL_GIT_COMMIT_SHA", "4f2c9e1")
    const document = await renderPage(NotFound, "/missing")
    const versions = document.querySelectorAll('meta[name="version"]')
    expect(versions).toHaveLength(1)
    expect(versions[0]?.getAttribute("content")).toMatch(/\+4f2c9e1$/)
  })

  it("links to both home pages and is never indexed", async () => {
    const document = await renderPage(NotFound, "/missing")
    const links = [...document.querySelectorAll("main a")].map((anchor) => [
      anchor.closest("[lang]")?.getAttribute("lang"),
      anchor.getAttribute("href"),
    ])
    expect(links).toEqual([
      ["en", "/"],
      ["pt-BR", "/pt-br"],
    ])
    expect(attr(document, 'meta[name="robots"]', "content")).toBe("noindex")
  })
})
