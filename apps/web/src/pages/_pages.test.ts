// The underscore keeps this file out of Astro routing.
import { afterEach, describe, expect, it, vi } from "vitest"

import { type RenderedPage, renderPage } from "@/test/render"

import NotFound from "./404.astro"
import HomeEn from "./index.astro"
import HomePtBr from "./pt-br/index.astro"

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
    description: "Personal technical portfolio",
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
    description: "Portfolio técnico pessoal",
    ogLocale: "pt_BR",
    ogAlternate: "en_US",
    switchTo: ["/", "EN: English", "en"],
    themeSwitch: "Modo escuro",
    skip: "Pular para o conteúdo",
  },
])(
  "home $path",
  ({
    page,
    path,
    lang,
    canonical,
    description,
    ogLocale,
    ogAlternate,
    switchTo,
    themeSwitch,
    skip,
  }) => {
    it("declares language, title, description and canonical of its locale", async () => {
      const document = await renderPage(page, path)
      expect(document.documentElement.lang).toBe(lang)
      expect(document.title).toBe("Alfredo Petri — Portfolio")
      expect(attr(document, 'meta[name="description"]', "content")).toContain(description)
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
      expect(jsonLd).toMatchObject({ "@type": "WebSite", url: canonical, inLanguage: lang })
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
      expect(document.querySelector("footer")?.textContent).toContain("Alfredo Petri")
      expect(document.querySelector("header")?.textContent).not.toContain("Alfredo")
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
  }
)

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
